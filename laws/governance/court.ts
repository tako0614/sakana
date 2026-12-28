import { publicPetitions } from './petition-visibility.js';
import type { ProposalSandboxSession } from '../../host/watchdog/sandbox.js';
import { charterText } from '../shared/charter-text.js';
import type { AiToolDefinition, AmendmentTier, LawExecutionContext } from '../../constitution/types.js';
import { UNTRUSTED_DATA_SYSTEM_RULE, wrapUntrustedData } from '../../host/physics/prompt-guard.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import { runAgentLoop } from '../shared/agent-loop.js';
import {
  safeListPublicRepoFiles,
  safeReadPublicRepoFile,
  safeSearchPublicRepoCode,
} from '../shared/investigate-tools.js';
import { executeJapanLawTool, isJapanLawToolName, JAPAN_LAW_TOOLS } from '../shared/japan-law-tools.js';
import { parseJsonFromLlm } from '../shared/polity-utils.js';
import { readPublicDeliberationMessages } from './discussion-read.js';
import { PUBLIC_EVIDENCE_TOOLS, publicEvidence } from './review-evidence.js';

export function recentCourtRulings(storage: PolityStorage | null | undefined, guildId: string, lim: number, excludeId: string) {
  const recentProps = storage?.polityDb
    ? (storage.polityDb
        .prepare(
          `SELECT proposal_id, tier, status, title, court_approved, court_notes, created_at_ms
           FROM proposals WHERE guild_id = ? AND proposal_id != ? AND status != 'review_pending' ORDER BY created_at_ms DESC, proposal_id DESC LIMIT ?`,
        )
        .all(guildId, excludeId, lim) as Array<Record<string, unknown>>)
    : [];
  const petitions = storage ? publicPetitions(storage, guildId) : [];
  return {
    recentProposalReviews: recentProps.map((r) => ({
      proposalId: String(r.proposal_id),
      tier: String(r.tier),
      status: String(r.status),
      title: String(r.title),
      courtApproved: Boolean(r.court_approved),
      courtNotes: String(r.court_notes ?? '').slice(0, 220),
    })),
    recentCitizenPetitions: petitions.slice(-lim).map(({ subject, verdict, rulingSummary, petitionId }) => ({ subject, verdict, rulingSummary, petitionId })),
  };
}

export interface JudicialConstitutionalVerdict {
  readonly incomplete?: boolean;
  readonly approved: boolean;
  readonly notes: string;
  readonly constitutionalRisk?: 'none' | 'caution' | 'severe';
  readonly technicalRisk?: 'none' | 'caution' | 'severe';
}

/**
 * Independent Judicial Constitutional Review Agent (`laws/governance/court.ts`).
 *
 * Runs as an isolated read-only Agent Loop (`runAgentLoop`) completely separated from Parliament:
 * - Can autonomously read surrounding code, callers, `LAW.md`, `CONSTITUTION.md`, past rulings,
 *   and public archive evidence before delivering a ruling.
 * - Enforces full inspection of all diff chunks (zero silent tail truncation; fail-closed on error).
 */
const COURT_MAX_DIFF_CHUNK_CHARS = 14_000;
const COURT_MAX_CHUNKS = 8;
const MAX_COURT_TURNS = 24;

export function chunkDiffForCourt(diffText: string, maxChunkChars = COURT_MAX_DIFF_CHUNK_CHARS): string[] {
  const full = String(diffText ?? '');
  if (full.length <= maxChunkChars) return [full];

  const fileSections = full.split(/(?=^diff --git )/m).filter((s) => s.length > 0);
  const chunks: string[] = [];
  let current = '';

  const pushOversized = (section: string) => {
    let offset = 0;
    while (offset < section.length) {
      let end = Math.min(section.length, offset + Math.max(2, maxChunkChars));
      if (end < section.length && /[\uD800-\uDBFF]/.test(section[end - 1]!)) end--;
      chunks.push(section.slice(offset, end));
      offset = end;
    }
  };

  for (const section of fileSections) {
    if (section.length > maxChunkChars) {
      if (current) {
        chunks.push(current);
        current = '';
      }
      pushOversized(section);
      continue;
    }
    if (current.length + section.length > maxChunkChars) {
      if (current) chunks.push(current);
      current = section;
    } else {
      current += section;
    }
  }
  if (current) chunks.push(current);
  return chunks.length > 0 ? chunks : [''];
}

const COURT_PATCH_TOOLS: readonly AiToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'read_diff_chunk',
      description: '候補パッチの指定チャンク（0始まり）の Git diff を読む。複数チャンクある場合は承認前に全チャンクを確認すること。',
      parameters: {
        type: 'object',
        properties: { index: { type: 'integer' } },
        required: ['index'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: '審査する改正案のソース一覧。host/ と engines/ も指定できる。',
      parameters: { type: 'object', properties: { dir: { type: 'string' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_code',
      description: '改正案のファイルを読み、差分の前後や関連実装を確かめる。',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, startLine: { type: 'integer' }, endLine: { type: 'integer' } },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_code',
      description: '改正案のソースから呼び出し元や定数を検索する。',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' }, dir: { type: 'string' } },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_past_rulings',
      description: '直近の裁判所判決・過去の改正審査履歴を確認し、法解釈の一貫性を確認する。',
      parameters: { type: 'object', properties: { limit: { type: 'integer' } } },
    },
  },
  {
    type: 'function', function: {
      name: 'read_proposal_discussion',
      description: 'この提案に紐づく公開スレッドで賛否・条件・訂正を確認する。次のページは nextBefore を before に渡す。',
      parameters: { type: 'object', properties: { before: { type: 'string' } } },
    },
  },
  ...PUBLIC_EVIDENCE_TOOLS,
  ...JAPAN_LAW_TOOLS,
  {
    type: 'function',
    function: {
      name: 'deliver_patch_verdict',
      description: '採決前の独立評価を記録する。',
      parameters: {
        type: 'object',
        properties: {
          approved: { type: 'boolean', description: '採決に進む場合は true、差し戻す場合は false。' },
          constitutionalRisk: {
            type: 'string',
            enum: ['none', 'caution', 'severe'],
            description: '憲法との整合性',
          },
          technicalRisk: {
            type: 'string',
            enum: ['none', 'caution', 'severe'],
            description: '実装の品質と安全性',
          },
          notes: { type: 'string', description: '判断の根拠と懸念をメンバー向けに平易な日本語で説明する（180文字以内）。' },
        },
        required: ['approved', 'notes'],
      },
    },
  },
];

/**
 * Independent Pre-Ballot Bill Evaluation (`laws/governance/court.ts`).
 *
 * Strictly separated from the Judicial Court (`#裁判所` never intervenes before a bill is voted on).
 * Evaluates BOTH constitutional alignment (違憲リスク) AND technical/security quality,
 * supplying a judicial report to Observer voting cards. The independent ballot excludes this report.
 * Only severe constitutional destruction or blocking technical/security defects bounce back to Parliament's sandbox.
 */
export async function reviewPatchConstitutionality(
  ctx: LawExecutionContext,
  input: {
    readonly proposalId: string;
    readonly guildId: string;
    readonly tier: AmendmentTier;
    readonly title: string;
    readonly summary: string;
    readonly readDiscussion?: typeof readPublicDeliberationMessages;
    readonly onRulings?: (limit: number, data: unknown) => void;
    readonly candidate?: Pick<ProposalSandboxSession, 'listFiles' | 'readFile' | 'searchCode'>;
    readonly changedFiles: readonly string[];
    readonly diffText: string;
    readonly testPassed: boolean;
    readonly testSummary: string;
    readonly evidenceSummary?: string;
    readonly policyContext?: Record<string, unknown>;
    readonly discussion?: { id: string; threadId: string; title: string; topic: string; outcome?: string | null };
    readonly ruling?: { id: string; subject: string; verdict: string; summary: string; paths: readonly string[] };
  },
): Promise<JudicialConstitutionalVerdict> {
  if (!input.testPassed) {
    return {
      approved: false,
      constitutionalRisk: 'none',
      technicalRisk: 'severe',
      notes: '自動テスト未通過のため独立評価で差戻し。',
    };
  }

  let approved = false;
  let incomplete = false;
  let notes = '独立評価に接続できないため、再審査が必要です。';
  let finalConstitutionalRisk: JudicialConstitutionalVerdict['constitutionalRisk'];
  let finalTechnicalRisk: JudicialConstitutionalVerdict['technicalRisk'];

  if (typeof ctx.host.canonicalAi === 'function') {
    const chunks = chunkDiffForCourt(input.diffText);
    if (chunks.length > COURT_MAX_CHUNKS) {
      approved = false;
      notes = `パッチ差分が大きすぎるため安全側で差戻し（${chunks.length}分割 > 上限${COURT_MAX_CHUNKS}）。より小さな改正単位に分割してください。`;
    } else {
      const storage = ctx.host.storage as PolityStorage | null | undefined;
      const systemPrompt = [
        UNTRUSTED_DATA_SYSTEM_RULE,
        '改正案の全差分と関連実装を確認し、憲法との整合性と実装の安全性を deliver_patch_verdict で評価する。',
        input.tier === 'constitutional'
          ? '憲法改正審査機関（Tier 3）として、現行の権限分離、改正手続、憲法本文と実装の一致を確認する。外部依存を禁止する閉包検証は constitution/ に適用する。host/ と engines/ は基盤としての権限、秘密の保護、復旧への影響を確認する。'
          : '市民の要望や是正判決に根拠がなく、内部の保守だけを目的とする改正は差し戻す。',
        '明白な違憲、情報漏洩や機能停止などの重大な欠陥は severe として差し戻す。判断が分かれる点は caution として採決に委ねる。',
        '引用された法令は原文と照合する。',
        charterText(),
      ].join('\n\n');

      // Show chunk 0 upfront; if multi-chunk, require explicit inspection of all chunks before approving
      const seenChunks = new Set<number>([0]);
      const brief = wrapUntrustedData('PROPOSAL_BRIEF', JSON.stringify({
        title: input.title, summary: input.summary, changedFiles: input.changedFiles,
        evidence: input.evidenceSummary || '提案者からの根拠説明なし',
        discussion: input.discussion, ruling: input.ruling, policyContext: input.policyContext,
        tests: input.testSummary.slice(0, 1600), testsTruncated: input.testSummary.length > 1600,
      }), Infinity);
      const wrappedChunk0 = wrapUntrustedData('CANDIDATE_DIFF', chunks[0] ?? '', Infinity);

      const evaluate = (args: Record<string, unknown>): JudicialConstitutionalVerdict | undefined => {
        const risk = (x: unknown) => x === 'none' || x === 'caution' || x === 'severe' ? x : undefined;
        const constitutionalRisk = risk(args.constitutionalRisk);
        const technicalRisk = risk(args.technicalRisk);
        if (typeof args.approved !== 'boolean' || typeof args.notes !== 'string' || !args.notes.trim() ||
            (args.constitutionalRisk !== undefined && !constitutionalRisk) ||
            (args.technicalRisk !== undefined && !technicalRisk)) return undefined;
        const pass = args.approved && constitutionalRisk !== 'severe' && technicalRisk !== 'severe';
        if (pass && seenChunks.size !== chunks.length) return undefined;
        const caution = pass && (constitutionalRisk === 'caution' || technicalRisk === 'caution');
        const prefix = caution && !args.notes.includes('要注意') ? '要注意：' : '';
        return { approved: pass, notes: (prefix + args.notes.trim()).slice(0, 500), constitutionalRisk, technicalRisk };
      };

      try {
        const outcome = await runAgentLoop<JudicialConstitutionalVerdict>({
          ctx,
          guildId: input.guildId,
          domain: 'governance',
          role: 'constitutional_patch_review',
          systemPrompt,
          userPrompt: `改正区分: ${input.tier}\n${brief.block}\n差分 0（全${chunks.length}件、続きは read_diff_chunk）\n${wrappedChunk0.block}`,
          decisionTools: ['deliver_patch_verdict'],
          maxToolOutputChars: 32_000,
          tools: COURT_PATCH_TOOLS,
          maxTurns: MAX_COURT_TURNS,
          maxOutputTokens: 3200,
          executeTool: async (name, args) => {
            switch (name) {
              case 'read_diff_chunk': {
                const idx = Number(args.index);
                if (!Number.isInteger(idx) || idx < 0 || idx >= chunks.length) {
                  return { output: { ok: false, error: `index は 0..${chunks.length - 1} の範囲で指定してください。` } };
                }
                const wrapped = wrapUntrustedData('CANDIDATE_DIFF_CHUNK', chunks[idx] ?? '', Infinity);
                return { output: `差分 ${idx}（全${chunks.length}件）\n${wrapped.block}`, onPresented: () => { seenChunks.add(idx); } };
              }
              case 'list_files': {
                const dir = typeof args.dir === 'string' ? args.dir : '.';
                return { output: { files: input.candidate?.listFiles(dir) ?? safeListPublicRepoFiles(ctx.host.repoDir, dir) } };
              }
              case 'read_code': {
                const path = String(args.path ?? '');
                const start = typeof args.startLine === 'number' ? args.startLine : 1;
                const end = typeof args.endLine === 'number' ? args.endLine : 260;
                return { output: input.candidate?.readFile(path, start, end)
                  ?? safeReadPublicRepoFile(ctx.host.repoDir, path, start, end) };
              }
              case 'search_code': {
                const query = String(args.query ?? '');
                const dir = typeof args.dir === 'string' ? args.dir : '.';
                return { output: input.candidate?.searchCode(query, dir)
                  ?? safeSearchPublicRepoCode(ctx.host.repoDir, query, dir) };
              }
              case 'list_past_rulings': {
                const lim = Math.max(1, Math.min(20, typeof args.limit === 'number' ? args.limit : 10));
                const data = recentCourtRulings(storage, input.guildId, lim, input.proposalId);
                input.onRulings?.(lim, data);
                return { output: wrapUntrustedData('PAST_RULINGS', JSON.stringify(data), Infinity).block };
              }
              case 'read_proposal_discussion': {
                if (!input.discussion) return { output: { ok: false, error: '公開スレッドとの紐づけがありません。' } };
                const page = await (input.readDiscussion ?? readPublicDeliberationMessages)(ctx, input.discussion.threadId, 12,
                  typeof args.before === 'string' ? args.before : undefined);
                if (!page.ok) return { output: { ok: false, error: page.error } };
                const speakers = new Map<string, number>();
                const entries = page.messages.map(({ authorId, ...message }) => {
                  if (!speakers.has(authorId)) speakers.set(authorId, speakers.size + 1);
                  return { ...message, speaker: speakers.get(authorId) };
                });
                return { output: wrapUntrustedData('PROPOSAL_DISCUSSION',
                  JSON.stringify({ entries, nextBefore: page.nextBefore ?? null }), Infinity).block };
              }
              case 'search_archive':
              case 'read_message_context':
                return { output: publicEvidence(ctx, input.guildId, name, args) };
              case 'deliver_patch_verdict': {
                const result = evaluate(args);
                if (result) return { output: { ok: true }, done: true, result };
                const missing = chunks.map((_, i) => i).filter(i => !seenChunks.has(i));
                return { output: { ok: false, error: missing.length
                  ? `未確認の差分 ${missing.join(', ')} を read_diff_chunk で確認してください。`
                  : '判定・リスク区分・理由を確認してください。' } };
              }
              default:
                if (isJapanLawToolName(name)) {
                  return { output: await executeJapanLawTool(ctx, name, args) };
                }
                return { output: { ok: false, error: `Unknown tool: ${name}` } };
            }
          },
          onNoToolCalls: (text) => {
            const parsed = parseJsonFromLlm<Record<string, unknown>>(text);
            return parsed ? evaluate(parsed) : undefined;
          },
        });

        if (outcome.result) {
          approved = outcome.result.approved;
          notes = outcome.result.notes;
          finalConstitutionalRisk = outcome.result.constitutionalRisk;
          finalTechnicalRisk = outcome.result.technicalRisk;
        } else {
          approved = false;
          incomplete = true;
          notes = '評価結果を取得できなかったため安全側で差し戻しました。';
        }
      } catch (error) {
        ctx.log('warn', 'Independent bill evaluation error; rejecting fail-closed', { error: String(error) });
        approved = false;
        incomplete = true;
        notes = '評価中にエラーが発生したため安全側で差し戻しました。';
      }
    }
  }

  ctx.host.auditAppend?.({
    eventType: 'court_patch_review',
    guildId: input.guildId,
    payload: {
      proposalId: input.proposalId,
      approved,
      notes,
      ...(finalConstitutionalRisk ? { constitutionalRisk: finalConstitutionalRisk } : {}),
      ...(finalTechnicalRisk ? { technicalRisk: finalTechnicalRisk } : {}),
    },
  });

  return {
    approved,
    notes,
    ...(incomplete ? { incomplete: true } : {}),
    ...(finalConstitutionalRisk ? { constitutionalRisk: finalConstitutionalRisk } : {}),
    ...(finalTechnicalRisk ? { technicalRisk: finalTechnicalRisk } : {}),
  };
}

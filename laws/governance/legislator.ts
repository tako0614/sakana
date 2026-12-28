import { POLICY_RECORD_TOOL, readPolicyRecordTool } from './policy-record-tool.js';
import { buildPolicyContext, policyContextPrompt, policyRationaleField, resolvePolicySources, sourceMessageIds, sourceMessagesField, validatePolicyRationale, type PolicyContext } from './policy-context.js';
import { randomUUID } from 'node:crypto';
import { ballotChange, MAX_CHANGE_CHARS } from '../../constitution/assessment-change.js';
import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import { PROPOSAL_FILES, PROPOSAL_ROOTS } from '../../constitution/source-scope.js';
import type { AiToolDefinition, LawExecutionContext } from '../../constitution/types.js';
import { detectPromptInjection, UNTRUSTED_DATA_SYSTEM_RULE, wrapUntrustedData } from '../../host/physics/prompt-guard.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import { SANDBOX_DEV_CHECK_NAMES, type SandboxDevCheckName } from '../../host/watchdog/dev-env.js';
import {
  ProposalSandboxSession,
  type SandboxVerifyCommand,
} from '../../host/watchdog/sandbox.js';
import type { DemocracyLawApi } from '../democracy/api.js';
import { runAgentLoop } from '../shared/agent-loop.js';
import { executeJapanLawTool, isJapanLawToolName, JAPAN_LAW_TOOLS } from '../shared/japan-law-tools.js';
import { quarantineReadUntrustedItems } from '../shared/quarantine-reader.js';
import type { AmendmentPlan, ProposalRecord } from './api.js';
import {
  evaluateAndFinalizeSandboxSubmission,
  MAX_PROPOSAL_SUBMIT_ATTEMPTS,
  persistRejectedDraftSnapshot,
  type RejectedDraftSnapshot, type PreparedDraft,
} from './submission-gate.js';

// Runaway infinite-loop fuse only (practically uncapped; physical daily AI budget is the real economic brake)
const MAX_LEGISLATOR_TURNS = 1000;

export const PROPOSAL_SCOPE_PROMPT = 'リポジトリ全体を法として見直す。host/ と engines/ の変更には憲法改正の承認が必要。秘密情報・運用設定・ローカルデータは対象外。';

export const SANDBOX_CODING_TOOLS: readonly AiToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: `改正対象のソースを一覧する。範囲は ${[...PROPOSAL_ROOTS, ...PROPOSAL_FILES].join('、')}。一覧が長い場合は dir で絞る。`,
      parameters: { type: 'object', properties: { dir: { type: 'string' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'ファイルを行番号付きで読む（最大300行）。',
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
      description: 'コード内を文字列検索する。',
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
      name: 'edit_file',
      description: '既存ファイルを正確に部分置換する（全置換時のみ replaceAll: true）。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          target: { type: 'string' },
          replacement: { type: 'string' },
          replaceAll: { type: 'boolean' },
        },
        required: ['path', 'target', 'replacement'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: '改正可能領域へファイルを新規作成・上書きする。',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, content: { type: 'string' } },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'delete_file',
      description: '改正対象のうち削除が許可された不要ファイルを削除する。',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'git_diff',
      description: '差分と安全検査、変更全体を採決資料にできるかの目安を確認する。長い差分は read_tool_result で続きを読める。',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_check',
      description: '型検査・閉包・セキュリティ・個別テストを実行する。',
      parameters: {
        type: 'object',
        properties: {
          check: { type: 'string', enum: [...SANDBOX_DEV_CHECK_NAMES] },
        },
        required: ['check'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_test_file',
      description: 'tests/ または scripts/ 配下の任意のテストファイル（自分が新しく書いた回帰テスト含む）を秘密情報遮断環境で直接実行する（TDD用）。',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_verify',
      description: '変更範囲に応じたフル検証ゲート（型検査・Worker型検査・閉包検査・静的セキュリティ・起動確認・関連テスト一式）を実行する。失敗したらエラーを読んで自己修正する。',
      parameters: { type: 'object', properties: {} },
    },
  },
];

// Use the same visibility in both drafting tools. This is only a preview:
// the independent reviewer always recomputes it on the frozen candidate.
export function inspectDraft(session: ProposalSandboxSession, path?: string) {
  const { diffText: _preview, ...checks } = session.getStatusAndDiff(path);
  const full = session.getLiveDiff();
  const material = ballotChange(full);
  return {
    assessmentPreview: {
      readable: !!material, changeChars: material?.length ?? null, limit: MAX_CHANGE_CHARS,
      ...(!material && checks.changedFiles.length ? {
        note: '変更全体を採決資料にできません。大きすぎる変更、実質的な変更のない差分、解釈の曖昧な箇所を確認してください。',
      } : {}),
    },
    ...checks,
    // Let runAgentLoop page the original result instead of losing the tail.
    diffText: path ? session.getLiveDiff(path) : full,
  };
}

export const proposalTextFields = {
  sourceMessageIds: sourceMessagesField,
  rationale: policyRationaleField,
  title: { type: 'string', description: 'メンバー向けの平易な日本語の題名（32文字以内）' },
  summary: { type: 'string', description: '誰に何が変わるか、対象外は何かを平易な日本語で説明する（140文字以内）' },
};

const LEGISLATOR_TOOLS: readonly AiToolDefinition[] = [
  POLICY_RECORD_TOOL,
  ...SANDBOX_CODING_TOOLS,
  ...JAPAN_LAW_TOOLS,
  {
    type: 'function',
    function: {
      name: 'browse_will_tree',
      description: 'Layer 2 民意トピック木を俯瞰・ズームする（追加コスト0）。',
      parameters: { type: 'object', properties: { nodeId: { type: 'string' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_will',
      description: '任意の話題で市民の生のコンテキスト C(u) 全文を検索する（追加コスト0）。',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' }, limit: { type: 'integer' } },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'submit_proposal',
      description: '検証した変更と政策理由を提出する。修正できるのは技術上の失敗と司法審査の指摘です。',
      parameters: {
        type: 'object',
        properties: {
          ...proposalTextFields,
          evidenceSummary: { type: 'string', description: '根拠資料の要点と未確認範囲（1200文字以内）' },
        },
        required: ['title', 'summary', 'rationale'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'abort_proposal',
      description: '安全なコード変更が不要または困難な場合に中止する。',
      parameters: { type: 'object', properties: { reason: { type: 'string' } } },
    },
  },
];

/**
 * Isolated Sandbox Coding & Live-Feedback Submission Agent (`laws/governance/legislator.ts`).
 *
 * Technical failures and judicial findings can be corrected in the sandbox.
 * A citizen assessment ends the draft even when the proposal did not pass.
 */
export async function legislatePlanInSandbox(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
  plan: AmendmentPlan,
  options: { readonly verifyCommand?: SandboxVerifyCommand; readonly proposalId?: string; readonly frame?: PolicyContext;
    readonly defer?: (draft: PreparedDraft) => void; readonly prepared?: PreparedDraft } = {},
): Promise<ProposalRecord | null> {
  const now = ctx.now();
  const proposalId = options.proposalId ?? `p-${now}-${randomUUID().slice(0, 6)}`;
  const baseCommit = ctx.host.activeCommit;
  const cached = options.prepared;
  if (cached?.baseCommit === baseCommit && cached.files?.length) {
    const session = new ProposalSandboxSession({ repoDir: ctx.host.gitRepoDir ?? ctx.host.repoDir, baseCommit, proposalId });
    try {
      for (const file of cached.files) {
        const edit = file.content === null ? session.deleteFile(file.path) : session.writeFile(file.path, file.content);
        if (!edit.ok) throw new Error('Cannot restore draft');
      }
      const gate = await evaluateAndFinalizeSandboxSubmission(ctx, storage, {
        session, proposalId, guildId, baseCommit, title: cached.title, summary: cached.summary,
        rationale: cached.rationale, evidenceSummary: cached.evidenceSummary, sourceMessageIds: cached.sourceMessageIds,
        deliberationId: plan.deliberationId, petitionId: plan.petitionId, planningFrameId: plan.planningFrameId,
        verifyCommand: options.verifyCommand, attemptNumber: MAX_PROPOSAL_SUBMIT_ATTEMPTS,
        defer: options.defer, expectedTree: cached.tree,
      });
      if (gate.deferred || gate.record) return gate.record ?? null;
      throw new Error('Prepared draft requires fresh verification');
    } finally { session.close(); }
  }
  const democracy = ctx.services.get<DemocracyLawApi>('democracy');
  const willRoot = democracy ? await democracy.browseWillTree(guildId).catch(() => null) : null;

  const frame = options.frame ?? buildPolicyContext(ctx, storage, guildId);
  const sources = resolvePolicySources(ctx, storage, guildId, plan.sourceMessageIds ?? []);
  const session = new ProposalSandboxSession({ repoDir: ctx.host.gitRepoDir ?? ctx.host.repoDir, baseCommit, proposalId });
  const runVerificationGate = (): { ok: boolean; summary: string } =>
    options.verifyCommand ? session.runVerify(options.verifyCommand) : session.runSmartVerify();

  try {
    const snapshots: string[] = [];
    for (const rel of plan.targetPaths.slice(0, 6)) {
      const file = session.readFile(rel);
      if (file.ok && file.content) snapshots.push(file.content.slice(0, 5000));
    }
    const devEnvInfo = session.describeDevEnv();
    const wrappedPlan = wrapUntrustedData(
      'AMENDMENT_PLAN',
      `種別: ${plan.kind}\n題名: ${plan.title}\n課題: ${plan.problemStatement}\n根拠: ${plan.evidenceSummary}\n政策理由: ${JSON.stringify(plan.rationale ?? null)}\n対象パス: ${plan.targetPaths.join(', ')}`,
      2600,
    );
    const willOverview = willRoot
      ? willRoot.entries.length > 0
        ? willRoot.entries
            .filter((e) => !detectPromptInjection(e.text).flagged)
            .map((e, i) => `#${i + 1}: ${e.text.slice(0, 240)}`)
            .join('\n')
        : willRoot.children
            .map((c) => {
              const cleanSnippets = c.sampleSnippets
                .filter((s) => !detectPromptInjection(s.text).flagged)
                .map((s) => s.text.slice(0, 120))
                .join(' / ');
              return `[${c.nodeId}] ${c.citizenCount}人(${c.sharePercent}%): ${cleanSnippets || '（隔離済み）'}`;
            })
            .join('\n')
      : '（未登録）';
    const wrappedWill = wrapUntrustedData('CITIZEN_WILL_MAP', willOverview || '（なし）', 5500);

    let submitAttempts = 0;
    let lastRejected: RejectedDraftSnapshot | null = null;
    let aborted = false;
    let abortReason = '';

    type LoopResult =
      | { kind: 'saved' }
      | { kind: 'finalized'; record: ProposalRecord }
      | { kind: 'json_fallback'; title: string; summary: string }
      | { kind: 'aborted'; reason: string };

    const outcome = await runAgentLoop<LoopResult>({
      ctx,
      guildId,
      domain: 'governance',
      role: 'draft_code_patch',
      tools: LEGISLATOR_TOOLS,
      maxTurns: MAX_LEGISLATOR_TURNS,
      maxOutputTokens: 8000,
      maxToolOutputChars: 12_000,
      systemPrompt: [
        UNTRUSTED_DATA_SYSTEM_RULE,
        '今回の改正計画を実装し、テストと解説を更新する。過去の施行記録は効果を検討するための背景資料として使う。',
        PROPOSAL_SCOPE_PROMPT,
        '- `constitution/**` は外部 import 禁止（閉包厳守）＋ `CONSTITUTION.md` 同期。`laws/<domain>/**` の仕様変更は同ドメインの `LAW.md` も同時更新。`worker/src/polity/**` はインライン `style="` 禁止。',
        '法令を引用する場合は原文を確認する。git_diff と run_verify で検証後に submit_proposal を呼ぶ。差し戻しの理由を解消できない場合は abort_proposal で中止する。',
      ].join('\n'),
      userPrompt: [
        `【隔離開発環境】\n${JSON.stringify(devEnvInfo)}`,
        policyContextPrompt(frame),
        ...(plan.draftChange ? [
          '先行する議案の決着前に作った未審査の変更です。現行の法と照らし合わせ、今も必要な範囲だけを実装してください。',
          wrapUntrustedData('DRAFT_CHANGE', plan.draftChange, Infinity).block,
        ] : []),
        wrapUntrustedData('PUBLIC_SOURCES', JSON.stringify(sources), Infinity).block,
        `【改正計画】\n${wrappedPlan.block}`,
        `【民意地図 (${willRoot?.totalCitizens ?? 0}名・詳細検索は browse_will_tree / search_will を使用)】\n${wrappedWill.block}`,
        `【初期コード参照】\n${snapshots.join('\n\n') || '（list_files / read_file で確認してください）'}`,
      ].join('\n\n'),
      executeTool: async (name, args) => {
        switch (name) {
          case 'read_policy_record':
            return { output: readPolicyRecordTool(ctx, storage, guildId, args, frame) };
          case 'list_files':
            return { output: { files: session.listFiles(typeof args.dir === 'string' ? args.dir : '.') } };
          case 'read_file':
            return {
              output: session.readFile(
                String(args.path ?? ''),
                typeof args.startLine === 'number' ? args.startLine : 1,
                typeof args.endLine === 'number' ? args.endLine : 300,
              ),
            };
          case 'search_code':
            return { output: session.searchCode(String(args.query ?? ''), typeof args.dir === 'string' ? args.dir : '.') };
          case 'browse_will_tree': {
            const nodeId = typeof args.nodeId === 'string' ? args.nodeId : undefined;
            const res = democracy ? await democracy.browseWillTree(guildId, nodeId) : null;
            const rawItems = !res
              ? []
              : res.entries.length > 0
                ? res.entries.map((e) => ({ sourceId: e.userId, text: e.text }))
                : res.children.flatMap((c) =>
                    c.sampleSnippets.map((s) => ({
                      sourceId: s.userId,
                      meta: `cluster:${c.nodeId}(${c.citizenCount}人/${c.sharePercent}%)`,
                      text: s.text,
                    })),
                  );
            return {
              output: await quarantineReadUntrustedItems({
                ctx,
                guildId,
                label: 'WILL_TREE',
                topicHint: nodeId ?? 'root',
                items: rawItems,
                maxOutputChars: 6000,
              }),
            };
          }
          case 'search_will': {
            const query = String(args.query ?? '');
            const hits = democracy ? await democracy.searchWill(guildId, query, typeof args.limit === 'number' ? args.limit : 20) : [];
            return {
              output: await quarantineReadUntrustedItems({
                ctx,
                guildId,
                label: 'WILL_SEARCH',
                topicHint: query.slice(0, 80),
                items: hits.map((h) => ({ sourceId: h.userId, text: h.text })),
                maxOutputChars: 6000,
              }),
            };
          }
          case 'write_file':
            return { output: session.writeFile(String(args.path ?? ''), String(args.content ?? '')) };
          case 'edit_file':
            return {
              output: session.editFile(
                String(args.path ?? ''),
                String(args.target ?? ''),
                String(args.replacement ?? ''),
                Boolean(args.replaceAll),
              ),
            };
          case 'delete_file':
            return { output: session.deleteFile(String(args.path ?? '')) };
          case 'git_diff':
            return { output: inspectDraft(session, typeof args.path === 'string' ? args.path : undefined) };
          case 'run_check': {
            const checkName = String(args.check ?? 'full_verify') as SandboxDevCheckName;
            return {
              output:
                checkName === 'full_verify' && options.verifyCommand
                  ? session.runVerify(options.verifyCommand)
                  : session.runDevCheck(checkName),
            };
          }
          case 'run_test_file':
            return { output: session.runTestFile(String(args.path ?? '')) };
          case 'run_verify':
            return { output: runVerificationGate() };
          case 'submit_proposal': {
            submitAttempts += 1;
            const rationale = plan.rationale ?? validatePolicyRationale(args.rationale);
            if (!rationale) return { output: { ok: false, error: 'rationale に5項目を各500字以内で指定してください。' } };
            const title = String(args.title ?? plan.title).slice(0, 120);
            const summary = String(args.summary ?? plan.problemStatement).slice(0, 600);
            const gate = await evaluateAndFinalizeSandboxSubmission(ctx, storage, {
              session,
              proposalId,
              guildId,
              title,
              summary,
              evidenceSummary: String(args.evidenceSummary ?? plan.evidenceSummary ?? '').trim().slice(0, 1200) || undefined,
              rationale,
              baseCommit,
              verifyCommand: options.verifyCommand,
              frame, planningFrameId: plan.planningFrameId,
              sourceMessageIds: sourceMessageIds(args.sourceMessageIds ?? plan.sourceMessageIds),
              deliberationId: plan.deliberationId,
              petitionId: plan.petitionId,
              attemptNumber: submitAttempts, defer: options.defer,
              maxAttempts: MAX_PROPOSAL_SUBMIT_ATTEMPTS,
            });
            if (gate.deferred) return { output: gate.feedback, done: true, result: { kind: 'saved' } };
            if (gate.rejectedSnapshot) lastRejected = gate.rejectedSnapshot;
            if (gate.finalized && gate.record) {
              return { output: gate.feedback, done: true, result: { kind: 'finalized', record: gate.record } };
            }
            return { output: gate.feedback };
          }
          case 'abort_proposal':
            aborted = true;
            abortReason = String(args.reason ?? 'aborted by legislator').slice(0, 260);
            return { output: { ok: true, aborted: true, reason: abortReason }, done: true, result: { kind: 'aborted', reason: abortReason } };
          default:
            if (isJapanLawToolName(name)) {
              return { output: await executeJapanLawTool(ctx, name, args) };
            }
            return { output: { ok: false, error: `Unknown tool: ${name}` } };
        }
      },
      onNoToolCalls: (text) => {
        try {
          const parsed = JSON.parse(text) as {
            shouldPropose?: boolean;
            title?: string;
            summary?: string;
            edits?: unknown[];
          };
          if (parsed.shouldPropose && Array.isArray(parsed.edits) && parsed.edits.length > 0) {
            for (const rawEdit of parsed.edits) {
              if (!rawEdit || typeof rawEdit !== 'object') continue;
              const e = rawEdit as Record<string, unknown>;
              if (typeof e.path !== 'string') continue;
              if (e.op === 'delete') session.deleteFile(e.path);
              else session.writeFile(e.path, typeof e.content === 'string' ? e.content : '');
            }
            return {
              kind: 'json_fallback',
              title: String(parsed.title ?? plan.title).slice(0, 120),
              summary: String(parsed.summary ?? plan.problemStatement).slice(0, 600),
            };
          }
        } catch {
          // Non-JSON text -> treat as no submission
        }
        return undefined;
      },
    });

    if (outcome.result?.kind === 'saved') return null;
    if (outcome.result?.kind === 'finalized') {
      return outcome.result.record;
    }

    if (outcome.result?.kind === 'json_fallback') {
      // Single-shot JSON compatibility fallback (used by minimal E2E / unit test stubs)
      const gate = await evaluateAndFinalizeSandboxSubmission(ctx, storage, {
        session,
        proposalId,
        guildId,
        title: outcome.result.title,
        summary: outcome.result.summary,
        evidenceSummary: plan.evidenceSummary,
        rationale: plan.rationale,
        baseCommit,
        verifyCommand: options.verifyCommand,
        frame, planningFrameId: plan.planningFrameId, sourceMessageIds: plan.sourceMessageIds,
        deliberationId: plan.deliberationId,
        petitionId: plan.petitionId,
        attemptNumber: MAX_PROPOSAL_SUBMIT_ATTEMPTS, defer: options.defer,
        maxAttempts: MAX_PROPOSAL_SUBMIT_ATTEMPTS,
      });
      if (gate.deferred) return null;
      if (gate.record) return gate.record;
      if (gate.rejectedSnapshot) {
        return await persistRejectedDraftSnapshot(ctx, storage, gate.rejectedSnapshot);
      }
      if (options.proposalId) throw new Error('Queued amendment submission did not finish');
      return null;
    }

    // If the agent got rejected by the court and then chose to abort/stop, record the final rejected attempt transparently.
    if (lastRejected) {
      return await persistRejectedDraftSnapshot(ctx, storage, lastRejected);
    }

    const finalReason = aborted
      ? abortReason || 'legislator called abort_proposal'
      : `turn limit (${MAX_LEGISLATOR_TURNS}) reached before submit_proposal`;
    if (options.proposalId && !aborted) throw new Error('Queued amendment stopped before submission');
    ctx.log('warn', 'Legislator exited without submitting proposal', { proposalId, title: plan.title, reason: finalReason });
    ctx.host.auditAppend?.({
      eventType: 'proposal_draft_aborted',
      guildId,
      payload: { proposalId, title: plan.title, reason: finalReason },
    });
    return null;
  } finally {
    session.close();
  }
}

import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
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
import type { ArchiveLawApi } from '../society/archive/api.js';

export interface JudicialConstitutionalVerdict {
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
    for (let offset = 0; offset < section.length; offset += maxChunkChars) {
      chunks.push(section.slice(offset, offset + maxChunkChars));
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
      description: '公開法リポジトリ（constitution, laws, worker/src/polity, tests）のファイル一覧を取得する（読み取り専用）。',
      parameters: { type: 'object', properties: { dir: { type: 'string' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_code',
      description: '既存の憲法・法・Web UI・LAW.md・テストファイルを読み、変更パッチとの整合性や副作用を裏取りする（読み取り専用）。',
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
      description: '公開コード全体からシンボル・呼び出し元・定数を検索する（読み取り専用）。',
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
    type: 'function',
    function: {
      name: 'search_archive',
      description: '公開ログアーカイブをキーワード検索して事実関係を確認する。',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' }, limit: { type: 'integer' } },
        required: ['query'],
      },
    },
  },
  ...JAPAN_LAW_TOOLS,
  {
    type: 'function',
    function: {
      name: 'deliver_patch_verdict',
      description: '全差分チャンクと関連コードを精査した上で、独立法案評価（憲法整合性＋実装品質）を確定する。致命的バグや明白な憲法破壊のみ approved: false で議会サンドボックスへ差し戻し、それ以外は approved: true で市民開票（Jev）へ通しつつ、違憲リスクや技術的注意点を notes に客観的に記すこと。',
      parameters: {
        type: 'object',
        properties: {
          approved: { type: 'boolean', description: '採決（市民開票）へ通すなら true。明白な憲法破壊または致命的バグ・セキュリティ欠陥がある場合のみ false。' },
          constitutionalRisk: {
            type: 'string',
            enum: ['none', 'caution', 'severe'],
            description: '憲法条文との整合性（none: 問題なし / caution: 議論・注意すべき憲法上の緊張あり→採決へ通し評価に明記 / severe: 明白な憲法破壊→差戻し）',
          },
          technicalRisk: {
            type: 'string',
            enum: ['none', 'caution', 'severe'],
            description: '実装品質・安全性（none: 問題なし / caution: 軽微な注意点あり→採決へ通し評価に明記 / severe: 実害バグ・デッドロック・セキュリティ欠陥→差戻し）',
          },
          notes: { type: 'string', description: '市民開票（Jev）・#投票・Web 議会に添付される客観的な独立評価レポート（憲法整合性＋技術・副作用所見、最大500文字）' },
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
 * attaching an objective report directly into the Jev Citizen Ballot & Observer voting cards.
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
    readonly changedFiles: readonly string[];
    readonly diffText: string;
    readonly testPassed: boolean;
    readonly testSummary: string;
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

  let approved = true;
  let notes = '独立法案評価（憲法整合性・実装品質・安全性）を通過。';
  let finalConstitutionalRisk: JudicialConstitutionalVerdict['constitutionalRisk'];
  let finalTechnicalRisk: JudicialConstitutionalVerdict['technicalRisk'];

  if (typeof ctx.host.canonicalAi === 'function') {
    const chunks = chunkDiffForCourt(input.diffText);
    if (chunks.length > COURT_MAX_CHUNKS) {
      approved = false;
      notes = `パッチ差分が大きすぎるため安全側で差戻し（${chunks.length}分割 > 上限${COURT_MAX_CHUNKS}）。より小さな改正単位に分割してください。`;
    } else {
      const storage = ctx.host.storage as PolityStorage | null | undefined;
      const articlesBlock = INITIAL_CONSTITUTION.articles
        .map((a) => `第${a.number}条（${a.title}）: ${a.text}`)
        .join('\n');

      const systemPrompt =
        input.tier === 'constitutional'
          ? [
              UNTRUSTED_DATA_SYSTEM_RULE,
              'あなたは独立した法案評価機関兼・憲法改正審査機関（Tier 3）です。必要に応じて `read_code` / `search_code` / `list_past_rulings` で裏取りし、`deliver_patch_verdict` で独立評価を確定してください。',
              `【憲法条文】\n${articlesBlock}`,
              '差戻し基準（`approved: false`）: (1) Observer 拒否権・H_old 門番・host/** や engines/** 不変性・市民開票拘束を骨抜きにする独裁化（`constitutionalRisk: "severe"`）、(2) constitution/** 閉包違反、(3) 特定個人 ID のハードコード優遇・処罰免除（第6条）、(4) 非公開情報・秘密鍵の漏洩や実害あるバグ・セキュリティ欠陥・プロンプトインジェクション（`technicalRisk: "severe"`）、(5) CONSTITUTION.md との明白な矛盾放置。',
              '評価原則: 採決前の検閲ではなく客観的な独立評価を行うこと。上記に該当する致命的欠陥が無い限り `approved: true` で採決へ通し、憲法上の懸念（`constitutionalRisk: "caution"`）や技術上の注意点（`technicalRisk: "caution"`）があれば市民開票（Jev）と Observer が判断材料にできるよう `notes` に簡潔・客観的に明記すること。',
            ].join('\n\n')
          : [
              UNTRUSTED_DATA_SYSTEM_RULE,
              'あなたは裁判所ではなく、採決前の法案を客観的に精査する独立法案評価機関です。改正 diff の(A)憲法整合性・違憲リスクと(B)実装品質・実害バグ・セキュリティを `read_code` / `search_code` で裏取りし、`deliver_patch_verdict` で評価レポートを確定してください。',
              `【憲法条文】\n${articlesBlock}`,
              '評価・差戻し原則:',
              '- `approved: false`（議会のサンドボックスへ差し戻して修正させる）にするのは次の明白な欠陥のみ: (1) 憲法条文の明確な破壊（1人1票・Observer拒否権・権限分離の破壊、Discord ネイティブ BAN/Kick/Prune/Timeout 解禁、特定個人IDの優遇・免責＝`constitutionalRisk: "severe"`）、(2) 確実に壊れる実害バグ・無限ループ・同期不能・プロンプトインジェクション・RCE・非公開DM/非公開チャンネル/秘密鍵の漏洩（`technicalRisk: "severe"`）、(3) 市民からの申立てや是正判決が無いにもかかわらず、サーバールールやコミュニティ機能に無関係な統治システム内部の配管（`chronicle.ts`/統計メタデータ/キャッシュ/同期細部）だけを自己目的的にいじるデバッグ改正（`technicalRisk: "severe"`）。',
              '- サーバールール整備・安全保護（日本国法令参照を含む）・新しい社会機能（`laws/society/`）は議会の本来責務であり、実害バグや明白な憲法破壊が無い限り `approved: true` で採決へ通すこと。日本国法令の条文が引用されている場合は必要に応じて `search_japan_laws` / `read_japan_law_article` で正確性を裏取りすること。',
              '- それ以外の通常改正や議論の余地がある憲法上の緊張・軽微なトレードオフは、採決前に封殺せず `approved: true` で市民開票（Jev）へ通し、`constitutionalRisk: "caution"` / `technicalRisk: "caution"` と具体的な懸念点を `notes` に明記すること（市民開票と Observer 拒否権がそれを加味して採否を決め、施行後も `#裁判所` への事後違憲申立てが可能です）。',
              '- `notes` は一般メンバーが見る `#投票` や Jev 開票にそのまま載るため、専門用語を避け、憲法整合性と懸念点だけを平易な日本語1〜2文（最大180文字目安・最大500文字）で超簡潔に書くこと。',
            ].join('\n\n');

      // Show chunk 0 upfront; if multi-chunk, require explicit inspection of all chunks before approving
      const seenChunks = new Set<number>([0]);
      const wrappedChunk0 = wrapUntrustedData(
        'CANDIDATE_DIFF',
        `題名: ${input.title}\n要約: ${input.summary}\n変更ファイル: ${input.changedFiles.join(', ')}\nGit diff${chunks.length > 1 ? ` (チャンク 0/${chunks.length} — 残りチャンクは read_diff_chunk で確認すること)` : ''}:\n${chunks[0] ?? ''}`,
        COURT_MAX_DIFF_CHUNK_CHARS + 1800,
      );

      try {
        const outcome = await runAgentLoop<JudicialConstitutionalVerdict>({
          ctx,
          guildId: input.guildId,
          domain: 'governance',
          role: 'constitutional_patch_review',
          systemPrompt,
          userPrompt: `改正区分: ${input.tier}\n総差分チャンク数: ${chunks.length}\n${wrappedChunk0.block}`,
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
                seenChunks.add(idx);
                const wrapped = wrapUntrustedData('CANDIDATE_DIFF_CHUNK', chunks[idx] ?? '', COURT_MAX_DIFF_CHUNK_CHARS + 400);
                return { output: { ok: true, index: idx, totalChunks: chunks.length, diff: wrapped.block } };
              }
              case 'list_files':
                return { output: { files: safeListPublicRepoFiles(ctx.host.repoDir, typeof args.dir === 'string' ? args.dir : '.') } };
              case 'read_code':
                return {
                  output: safeReadPublicRepoFile(
                    ctx.host.repoDir,
                    String(args.path ?? ''),
                    typeof args.startLine === 'number' ? args.startLine : 1,
                    typeof args.endLine === 'number' ? args.endLine : 260,
                  ),
                };
              case 'search_code':
                return {
                  output: safeSearchPublicRepoCode(
                    ctx.host.repoDir,
                    String(args.query ?? ''),
                    typeof args.dir === 'string' ? args.dir : '.',
                  ),
                };
              case 'list_past_rulings': {
                const lim = Math.max(1, Math.min(20, typeof args.limit === 'number' ? args.limit : 10));
                const recentProps = storage?.polityDb
                  ? (storage.polityDb
                      .prepare(
                        `SELECT proposal_id, tier, status, title, court_approved, court_notes, created_at_ms
                         FROM proposals WHERE guild_id = ? ORDER BY created_at_ms DESC LIMIT ?`,
                      )
                      .all(input.guildId, lim) as Array<Record<string, unknown>>)
                  : [];
                const petitions = storage?.getLawKv<unknown[]>('governance', `court_petitions:${input.guildId}`) ?? [];
                return {
                  output: wrapUntrustedData(
                    'PAST_RULINGS',
                    JSON.stringify({
                      recentProposalReviews: recentProps.map((r) => ({
                        proposalId: String(r.proposal_id),
                        tier: String(r.tier),
                        status: String(r.status),
                        title: String(r.title),
                        courtApproved: Boolean(r.court_approved),
                        courtNotes: String(r.court_notes ?? '').slice(0, 220),
                      })),
                      recentCitizenPetitions: Array.isArray(petitions) ? petitions.slice(-lim) : [],
                    }),
                    7000,
                  ).block,
                };
              }
              case 'search_archive': {
                const archive = ctx.services.get<ArchiveLawApi>('society/archive');
                const hits = archive
                  ? archive.searchPublicMessages(input.guildId, String(args.query ?? ''), Math.min(20, typeof args.limit === 'number' ? args.limit : 10))
                  : [];
                return {
                  output: wrapUntrustedData(
                    'ARCHIVE_SEARCH',
                    JSON.stringify(
                      hits.map((m) => ({
                        channelId: m.channelId,
                        createdAt: new Date(m.createdAtMs).toISOString().slice(0, 10),
                        content: m.content.replace(/\s+/g, ' ').slice(0, 200),
                      })),
                    ),
                    5000,
                  ).block,
                };
              }
              case 'deliver_patch_verdict': {
                const constitutionalRisk =
                  args.constitutionalRisk === 'none' || args.constitutionalRisk === 'caution' || args.constitutionalRisk === 'severe'
                    ? args.constitutionalRisk
                    : undefined;
                const technicalRisk =
                  args.technicalRisk === 'none' || args.technicalRisk === 'caution' || args.technicalRisk === 'severe'
                    ? args.technicalRisk
                    : undefined;
                const verdictApproved =
                  args.approved === true && constitutionalRisk !== 'severe' && technicalRisk !== 'severe';
                if (verdictApproved && seenChunks.size < chunks.length) {
                  const missing = Array.from({ length: chunks.length }, (_, i) => i).filter((i) => !seenChunks.has(i));
                  return {
                    output: {
                      ok: false,
                      error: `未確認の差分チャンクがあります (${missing.join(', ')})。read_diff_chunk で全チャンクを確認してから評価を確定してください。`,
                    },
                  };
                }
                const rawNotes =
                  typeof args.notes === 'string' && args.notes.trim()
                    ? args.notes.trim()
                    : verdictApproved
                      ? '独立法案評価を通過しました。'
                      : '独立法案評価で差戻しとなりました。';
                const cautionPrefix =
                  verdictApproved && constitutionalRisk === 'caution' && !rawNotes.includes('要注意')
                    ? '【憲法整合性・要注意】'
                    : '';
                const verdictNotes = `${cautionPrefix}${rawNotes}`.slice(0, 500);
                return {
                  output: { ok: true, recorded: true },
                  done: true,
                  result: {
                    approved: verdictApproved,
                    notes: verdictNotes,
                    ...(constitutionalRisk ? { constitutionalRisk } : {}),
                    ...(technicalRisk ? { technicalRisk } : {}),
                  },
                };
              }
              default:
                if (isJapanLawToolName(name)) {
                  return { output: await executeJapanLawTool(ctx, name, args) };
                }
                return { output: { ok: false, error: `Unknown tool: ${name}` } };
            }
          },
          onNoToolCalls: (text) => {
            const parsed = parseJsonFromLlm<{ approved?: unknown; notes?: unknown }>(text);
            if (!parsed || typeof parsed.approved !== 'boolean') return undefined;
            if (parsed.approved && seenChunks.size < chunks.length) return undefined;
            const note = typeof parsed.notes === 'string' && parsed.notes.trim() ? parsed.notes.trim().slice(0, 500) : notes;
            return { approved: parsed.approved, notes: note };
          },
        });

        if (outcome.result) {
          approved = outcome.result.approved;
          notes = outcome.result.notes;
          finalConstitutionalRisk = outcome.result.constitutionalRisk;
          finalTechnicalRisk = outcome.result.technicalRisk;
        } else {
          approved = false;
          notes = '独立法案評価エージェントが明確な評価を返さなかったため安全側で差戻しとしました。';
        }
      } catch (error) {
        ctx.log('warn', 'Independent bill evaluation error; rejecting fail-closed', { error: String(error) });
        approved = false;
        notes = `独立法案評価AIエラー（安全側で差戻し）: ${error instanceof Error ? error.message : String(error)}`;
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
    ...(finalConstitutionalRisk ? { constitutionalRisk: finalConstitutionalRisk } : {}),
    ...(finalTechnicalRisk ? { technicalRisk: finalTechnicalRisk } : {}),
  };
}

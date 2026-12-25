import { randomUUID } from 'node:crypto';
import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import type { AiToolDefinition, LawExecutionContext } from '../../constitution/types.js';
import { detectPromptInjection, UNTRUSTED_DATA_SYSTEM_RULE, wrapUntrustedData } from '../../host/physics/prompt-guard.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import { SANDBOX_DEV_CHECK_NAMES, type SandboxDevCheckName } from '../../host/watchdog/dev-env.js';
import {
  ProposalSandboxSession,
  readFileAtCommit,
  type SandboxPatchResult,
  type SandboxVerifyCommand,
} from '../../host/watchdog/sandbox.js';
import type { DemocracyLawApi } from '../democracy/api.js';
import { runAgentLoop } from '../shared/agent-loop.js';
import { quarantineReadUntrustedItems } from '../shared/quarantine-reader.js';
import type { AmendmentPlan, ProposalRecord } from './api.js';
import {
  evaluateAndFinalizeSandboxSubmission,
  MAX_PROPOSAL_SUBMIT_ATTEMPTS,
  persistRejectedDraftSnapshot,
  type RejectedDraftSnapshot,
} from './submission-gate.js';

// Runaway infinite-loop fuse only (practically uncapped; physical daily AI budget is the real economic brake)
const MAX_LEGISLATOR_TURNS = 1000;

export const SANDBOX_CODING_TOOLS: readonly AiToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: '隔離開発環境内のファイル一覧を取得する（"constitution", "laws", "worker/src/polity", "tests", "." 等。host/**・秘密ファイルは除外）。',
      parameters: { type: 'object', properties: { dir: { type: 'string' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: '隔離開発環境内のファイルを行番号付きで読む（最大300行ずつ）。',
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
      description: '隔離開発環境内のコードを文字列検索する。',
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
      description: 'constitution/・laws/・worker/src/polity/・tests/ の既存ファイルを正確に部分置換する（複数箇所に一致した場合はエラーで教えてくれる。全置換したいときのみ replaceAll: true）。',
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
      description: 'constitution/・laws/・worker/src/polity/・tests/ にファイルを新規作成または上書きする（host/**・.env・wrangler.jsonc は物理禁止）。新規回帰テストを tests/ に書くことも可能。',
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
      description: '不要になったファイルを laws/・tests/ から削除する（constitution/・host/・設定ファイルは削除不可）。',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'git_diff',
      description: '現在の変更ファイル一覧・判定される改正Tier（ordinary/restricted/constitutional）・静的セキュリティ検査・憲法閉包チェック・実際の unified diff を確認する。提出前に必ず確認する。',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_check',
      description: '秘密情報を完全に遮断した隔離開発環境で個別チェックまたはスマート全体検証を実行する（typecheck / typecheck_worker / health_check / closure_check / security_scan / test_constitution / test_security / test_democracy / test_e2e / test_complete / test_gaps / test_lawsite / test_agent / full_verify）。',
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

const LEGISLATOR_TOOLS: readonly AiToolDefinition[] = [
  ...SANDBOX_CODING_TOOLS,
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
      description: '検証済みの変更を正式提出する（内部で自動検証 → 独立司法の違憲審査 → Jev 市民開票が即座に実行される。却下された場合は指摘内容が返るため、同じ開発環境で修正して再提出できる）。',
      parameters: {
        type: 'object',
        properties: { title: { type: 'string' }, summary: { type: 'string' } },
        required: ['title', 'summary'],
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

export interface DraftedSandboxPatch {
  readonly proposalId: string;
  readonly title: string;
  readonly summary: string;
  readonly baseCommit: string;
  readonly sandbox: SandboxPatchResult;
}

/**
 * Isolated Sandbox Coding & Live-Feedback Submission Agent (`laws/governance/legislator.ts`).
 *
 * When `storage` is supplied (standard execution via `legislatePlanInSandbox`), `submit_proposal`
 * runs the live Court Agent + Design X Jev Ballot INSIDE the agent loop so rejections return
 * concrete feedback and the agent can revise & re-verify in the same sandbox (up to 3 attempts).
 */
export async function legislatePlanInSandbox(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
  plan: AmendmentPlan,
  options: { readonly verifyCommand?: SandboxVerifyCommand } = {},
): Promise<ProposalRecord | null> {
  const now = ctx.now();
  const proposalId = `p-${now}-${randomUUID().slice(0, 6)}`;
  const baseCommit = ctx.host.activeCommit;
  const democracy = ctx.services.get<DemocracyLawApi>('democracy');
  const willRoot = democracy ? await democracy.browseWillTree(guildId).catch(() => null) : null;

  const snapshots: string[] = [];
  for (const rel of plan.targetPaths.slice(0, 6)) {
    const text = readFileAtCommit(ctx.host.repoDir, baseCommit, rel);
    if (text !== null) snapshots.push(`=== FILE: ${rel} ===\n${text.slice(0, 5000)}`);
  }

  const session = new ProposalSandboxSession({ repoDir: ctx.host.repoDir, baseCommit, proposalId });
  const runVerificationGate = (): { ok: boolean; summary: string } =>
    options.verifyCommand ? session.runVerify(options.verifyCommand) : session.runSmartVerify();

  try {
    const devEnvInfo = session.describeDevEnv();
    const wrappedPlan = wrapUntrustedData(
      'AMENDMENT_PLAN',
      `種別: ${plan.kind}\n題名: ${plan.title}\n課題: ${plan.problemStatement}\n根拠: ${plan.evidenceSummary}\n対象パス: ${plan.targetPaths.join(', ')}`,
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
        'あなたは Sakana Polity OS の隔離開発環境（Sandbox Dev Environment）内で動く熟練エンジニア兼立法起草機関です。',
        '憲法（constitution/**）・法および社会実装（laws/**）・Web UI（worker/src/polity/**）・テスト（tests/**）のすべてを実行可能コードとして一元的に開発・改正できます（host/**・.env・wrangler.jsonc は物理禁止）。',
        '開発・提出プロセス:',
        '1. 編集前に対象コードと関連テストを read_file / search_code で十分に理解する。',
        '2. 市民の条件を丁寧に満たす、最小限でクリーンな TypeScript 実装を書く。',
        '   - `constitution/**` を変える Tier 3 改正では「閉包制約（node:* と同階層の ./* のみ import 可）」を絶対厳守し、条文・重要定数を変えた場合は `constitution/CONSTITUTION.md` も同時に更新する。',
        '   - `laws/<domain>/**` のルールやユーザー向け仕様を変えた場合は、同ドメインの `LAW.md` も同一パッチ内で最新化し、コードと解説の乖離を防ぐ。',
        '   - `worker/src/polity/**` を変えるときはインライン `style="` を一切使わず厳格 CSP を守る。',
        '3. ロジックを追加・変更したら、関連テストを更新するか `tests/` に簡潔な検証テストを書いて `run_test_file` / `run_check` で TDD 確認する。',
        '4. 提出前に必ず `git_diff` で差分・改正Tier・閉包・セキュリティ診断を確認し、`run_verify` が完全に PASS してから `submit_proposal` を呼ぶ。',
        '5. `submit_proposal` は内部で独立司法の違憲審査と市民開票を即座に実行します。差し戻された場合は返却された理由を読んで同じ開発環境内で修正・再テスト・再提出するか、根本的に不要・困難なら `abort_proposal` で潔く中止してください。',
      ].join('\n'),
      userPrompt: [
        `【隔離開発環境】\n${JSON.stringify(devEnvInfo)}`,
        `【改正計画】\n${wrappedPlan.block}`,
        `【民意地図 (${willRoot?.totalCitizens ?? 0}名・詳細検索は browse_will_tree / search_will を使用)】\n${wrappedWill.block}`,
        `【初期コード参照】\n${snapshots.join('\n\n') || '（list_files / read_file で確認してください）'}`,
      ].join('\n\n'),
      executeTool: async (name, args) => {
        switch (name) {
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
            return { output: session.getStatusAndDiff(typeof args.path === 'string' ? args.path : undefined) };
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
            const title = String(args.title ?? plan.title).slice(0, 120);
            const summary = String(args.summary ?? plan.problemStatement).slice(0, 600);
            const gate = await evaluateAndFinalizeSandboxSubmission(ctx, storage, {
              session,
              proposalId,
              guildId,
              title,
              summary,
              baseCommit,
              verifyCommand: options.verifyCommand,
              deliberationId: plan.deliberationId,
              petitionId: plan.petitionId,
              attemptNumber: submitAttempts,
              maxAttempts: MAX_PROPOSAL_SUBMIT_ATTEMPTS,
            });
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
        baseCommit,
        verifyCommand: options.verifyCommand,
        deliberationId: plan.deliberationId,
        petitionId: plan.petitionId,
        attemptNumber: MAX_PROPOSAL_SUBMIT_ATTEMPTS,
        maxAttempts: MAX_PROPOSAL_SUBMIT_ATTEMPTS,
      });
      if (gate.record) return gate.record;
      if (gate.rejectedSnapshot) {
        return await persistRejectedDraftSnapshot(ctx, storage, gate.rejectedSnapshot);
      }
      return null;
    }

    // If the agent got rejected by Court/Ballot and then chose to abort/stop, record the final rejected attempt transparently.
    if (lastRejected) {
      return await persistRejectedDraftSnapshot(ctx, storage, lastRejected);
    }

    const finalReason = aborted
      ? abortReason || 'legislator called abort_proposal'
      : `turn limit (${MAX_LEGISLATOR_TURNS}) reached before submit_proposal`;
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

/**
 * Legacy helper returning raw `DraftedSandboxPatch` (kept for backward compatibility with direct callers).
 */
export async function draftPatchInSandbox(
  ctx: LawExecutionContext,
  guildId: string,
  plan: AmendmentPlan,
  options: { readonly verifyCommand?: SandboxVerifyCommand } = {},
): Promise<DraftedSandboxPatch | null> {
  const now = ctx.now();
  const proposalId = `p-${now}-${randomUUID().slice(0, 6)}`;
  const baseCommit = ctx.host.activeCommit;
  const session = new ProposalSandboxSession({ repoDir: ctx.host.repoDir, baseCommit, proposalId });
  const runVerificationGate = (): { ok: boolean; summary: string } =>
    options.verifyCommand ? session.runVerify(options.verifyCommand) : session.runSmartVerify();

  try {
    let submittedMeta: { title: string; summary: string } | null = null;
    const outcome = await runAgentLoop<{ title: string; summary: string }>({
      ctx,
      guildId,
      domain: 'governance',
      role: 'draft_code_patch',
      tools: LEGISLATOR_TOOLS,
      maxTurns: MAX_LEGISLATOR_TURNS,
      maxOutputTokens: 8000,
      systemPrompt: 'あなたは Sakana Polity OS の隔離開発環境内で動く立法起草機関です。編集・検証後に submit_proposal を呼んでください。',
      userPrompt: `題名: ${plan.title}\n課題: ${plan.problemStatement}\n対象パス: ${plan.targetPaths.join(', ')}`,
      executeTool: async (name, args) => {
        switch (name) {
          case 'list_files':
            return { output: { files: session.listFiles(typeof args.dir === 'string' ? args.dir : '.') } };
          case 'read_file':
            return { output: session.readFile(String(args.path ?? ''), typeof args.startLine === 'number' ? args.startLine : 1, typeof args.endLine === 'number' ? args.endLine : 300) };
          case 'search_code':
            return { output: session.searchCode(String(args.query ?? ''), typeof args.dir === 'string' ? args.dir : '.') };
          case 'write_file':
            return { output: session.writeFile(String(args.path ?? ''), String(args.content ?? '')) };
          case 'edit_file':
            return { output: session.editFile(String(args.path ?? ''), String(args.target ?? ''), String(args.replacement ?? ''), Boolean(args.replaceAll)) };
          case 'delete_file':
            return { output: session.deleteFile(String(args.path ?? '')) };
          case 'git_diff':
            return { output: session.getStatusAndDiff(typeof args.path === 'string' ? args.path : undefined) };
          case 'run_verify':
            return { output: runVerificationGate() };
          case 'submit_proposal': {
            if (session.needsVerification()) {
              const check = runVerificationGate();
              if (!check.ok) return { output: { ok: false, error: 'Verification failed', summary: check.summary } };
            }
            submittedMeta = { title: String(args.title ?? plan.title).slice(0, 120), summary: String(args.summary ?? plan.problemStatement).slice(0, 600) };
            return { output: { ok: true, submitted: true }, done: true, result: submittedMeta };
          }
          case 'abort_proposal':
            return { output: { ok: true, aborted: true }, done: true, result: undefined };
          default:
            return { output: { ok: false, error: `Unknown tool: ${name}` } };
        }
      },
    });
    const meta = outcome.result ?? submittedMeta;
    if (!meta) return null;
    if (session.needsVerification()) runVerificationGate();
    const sandbox = session.commitAndFinalize({ commitMessage: `law(${proposalId}): ${meta.title}`, verifyCommand: options.verifyCommand });
    return { proposalId, title: meta.title, summary: meta.summary, baseCommit, sandbox };
  } finally {
    session.close();
  }
}

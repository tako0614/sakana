import { randomUUID } from 'node:crypto';
import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import type { AiToolDefinition, LawExecutionContext } from '../../constitution/types.js';
import { UNTRUSTED_DATA_SYSTEM_RULE } from '../../host/physics/prompt-guard.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { SandboxDevCheckName } from '../../host/watchdog/dev-env.js';
import { ProposalSandboxSession, type SandboxVerifyCommand } from '../../host/watchdog/sandbox.js';
import { runAgentLoop } from '../shared/agent-loop.js';
import { getReadyDiscordClient } from '../shared/discord.js';
import type { AmendmentPlan, GovernanceActionRecord, ProposalRecord } from './api.js';
import { SANDBOX_CODING_TOOLS } from './legislator.js';
import { createPlannerToolExecutor, PLANNER_TOOLS } from './planner-tools.js';
import {
  evaluateAndFinalizeSandboxSubmission,
  MAX_PROPOSAL_SUBMIT_ATTEMPTS,
  persistRejectedDraftSnapshot,
  type RejectedDraftSnapshot,
} from './submission-gate.js';

export interface PlannerOutput {
  readonly summary: string;
  readonly actions: GovernanceActionRecord[];
  readonly amendmentPlans: AmendmentPlan[];
  readonly proposals: ProposalRecord[];
}

// Runaway infinite-loop fuse only (physical daily AI budget is the real economic brake)
const MAX_PARLIAMENT_TURNS = 500;

const PARLIAMENT_UNIFIED_TOOLS: readonly AiToolDefinition[] = [
  ...PLANNER_TOOLS,
  ...SANDBOX_CODING_TOOLS,
  {
    type: 'function',
    function: {
      name: 'submit_proposal',
      description: '隔離開発環境（sandbox）内で編集・検証したパッチを直接提出する（内部で自動テスト → 独立司法の違憲審査 → Jev 市民開票が即座に走る。差し戻された場合は指摘が返るため、同じセッション内で修正して再提出できる）。',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          summary: { type: 'string' },
          deliberationId: { type: 'string', description: '先行する #議会 公開議論から法案化する場合に指定' },
          petitionId: { type: 'string', description: '#裁判所 の違憲判決を是正する場合に指定' },
        },
        required: ['title', 'summary'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'reset_sandbox',
      description: '現在の隔離開発環境の未提出変更を破棄してクリーンな状態へ戻す（別のアプローチへ切り替えたいときに使用）。',
      parameters: { type: 'object', properties: {} },
    },
  },
];

/**
 * Unified Autonomous Parliament Agent (`laws/governance/planner.ts`).
 *
 * Pure Agent Loop (`runAgentLoop`) with full legislative separation-of-powers toolset:
 *   - Survey tools: guild state, chronicle, citizen contexts {C(u)}, archive, `#議会` deliberations, `#裁判所` rulings.
 *   - Direct sandbox coding & live submission tools: edit/write/test/verify and call `submit_proposal`
 *     directly in the SAME thought loop — receiving live Court & Design X Jev Ballot feedback and refining if needed!
 *   - `queue_amendment` remains available when a Tier 1 patch triggers an immediate slot switch and additional
 *     follow-up amendments should continue cleanly on the next slot.
 */
export async function runGovernancePlanner(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
  reason: string,
  options: { readonly verifyCommand?: SandboxVerifyCommand } = {},
): Promise<PlannerOutput> {
  const actions: GovernanceActionRecord[] = [];
  const amendmentPlans: AmendmentPlan[] = [];
  const proposals: ProposalRecord[] = [];
  let summary = '定期審議の調査を完了し、現時点で新たな法改正は不要と判断しました。';

  const client = getReadyDiscordClient(ctx);
  const guild = client ? await client.guilds.fetch(guildId).catch(() => null) : null;
  if (guild) {
    await guild.channels.fetch().catch(() => null);
    await guild.roles.fetch().catch(() => null);
  }

  const executeSurveyTool = createPlannerToolExecutor({ ctx, storage, guildId, guild, reason, actions, amendmentPlans });

  // Lazily create a sandbox worktree only if the Parliament Agent decides to edit/test code directly
  let activeSession: ProposalSandboxSession | null = null;
  let activeProposalId = '';
  let submitAttemptsOnCurrent = 0;
  let lastRejected: RejectedDraftSnapshot | null = null;
  let enactedSlotSwitch = false;

  const ensureSandbox = (): ProposalSandboxSession => {
    if (!activeSession) {
      activeProposalId = `p-${ctx.now()}-${randomUUID().slice(0, 6)}`;
      submitAttemptsOnCurrent = 0;
      lastRejected = null;
      activeSession = new ProposalSandboxSession({
        repoDir: ctx.host.repoDir,
        baseCommit: ctx.host.activeCommit,
        proposalId: activeProposalId,
      });
    }
    return activeSession;
  };

  const closeSandbox = (): void => {
    if (activeSession) {
      activeSession.close();
      activeSession = null;
      activeProposalId = '';
      submitAttemptsOnCurrent = 0;
    }
  };

  const articlesSummary = INITIAL_CONSTITUTION.articles.map((a) => `第${a.number}条(${a.title})`).join(' / ');

  try {
    const outcome = await runAgentLoop<string>({
      ctx,
      guildId,
      domain: 'governance',
      role: 'periodic_governance_planner',
      tools: PARLIAMENT_UNIFIED_TOOLS,
      maxTurns: MAX_PARLIAMENT_TURNS,
      maxOutputTokens: 8000,
      maxToolOutputChars: 11_000,
      systemPrompt: [
        UNTRUSTED_DATA_SYSTEM_RULE,
        'あなたは Sakana Polity OS の自律型議会エージェント（laws/governance/planner）です。',
        '調査・議論・コード実装・テスト・提出・違憲審査/開票フィードバックを受けた推敲まで、すべて1つの思考ループの中で一貫して自律的に遂行できます。',
        `憲法条文（constitution/charter.ts）: ${articlesSummary}`,
        '行動指針:',
        '1. まず `inspect_state`・`browse_will_tree`・`search_will`・`read_code` 等で現状・民意（1人1票）・進行中の `#議会` 議論・未是正の `#裁判所` 違憲判決・警察実績・現行コードを自律的に調査する。',
        '2. `courtRulingsRequiringRemediation` に未是正の違憲判決がある場合は最優先で実コードを確認し是正改正を行う。',
        '3. 進行中の公開議論（openDeliberations）で意見が集まったものは `read_deliberation_thread` で市民の意見を読み、法案化へ進む（`submit_proposal(..., deliberationId)`）か、不要なら `close_public_deliberation` で理由を示して閉じる。',
        '4. 法改正を行うときは、そのまま `edit_file` / `write_file` / `run_check` / `run_test_file` / `run_verify` で隔離開発環境内で実装・TDD検証し、`git_diff` を確認して `submit_proposal` を呼ぶ。',
        '   - `laws/<domain>/**` のルールや仕様を変えたら同ドメインの `LAW.md`、`constitution/**` を変えたら `constitution/CONSTITUTION.md` も同一パッチで更新する。',
        '   - `worker/src/polity/**` はインライン `style="` 禁止（厳格 CSP）。`host/**`・`config.ts`・秘密ファイルは物理禁止。',
        '   - `submit_proposal` は内部で独立司法の違憲審査と Jev 市民開票を即座に実行し、差し戻し理由や開票結果を返します。問題があれば同じ環境で修正して再提出でき、議論が必要なら `open_public_deliberation` へ切り替えられます。',
        '   - Tier 1 の即時発効（スロット切替）後にまだ追加で改正したい案件が残る場合は、`queue_amendment` に積んで次スロットへ引き継ぐ。',
        '5. すべての調査・必要な改正または議論開設が完了したら `finish_cycle(summary)` を呼ぶ。根拠のない改正や議論の乱立は避け、変更不要ならそのまま終了する。',
      ].join('\n'),
      userPrompt: `定期審議セッションを開始します。理由: ${reason}\n現状・民意・未是正の違憲判決・進行中議論・現行コードを自律的に調査し、必要な対応（直接実装・提出、公開議論、または変更不要の判断）を完了して finish_cycle を呼んでください。`,
      executeTool: async (name, args) => {
        if (name === 'finish_cycle') {
          const finalSummary = String(args.summary ?? summary).slice(0, 800);
          return { output: { ok: true }, done: true, result: finalSummary };
        }

        // Sandbox coding & live submission tools
        if (name === 'list_files') {
          const s = activeSession;
          if (s) return { output: { files: s.listFiles(typeof args.dir === 'string' ? args.dir : '.') } };
          const rawOut = await executeSurveyTool('list_repo_files', args);
          return { output: rawOut };
        }
        if (name === 'read_file') {
          if (activeSession) {
            return {
              output: activeSession.readFile(
                String(args.path ?? ''),
                typeof args.startLine === 'number' ? args.startLine : 1,
                typeof args.endLine === 'number' ? args.endLine : 300,
              ),
            };
          }
          const rawOut = await executeSurveyTool('read_code', args);
          return { output: rawOut };
        }
        if (name === 'search_code') {
          const s = ensureSandbox();
          return { output: s.searchCode(String(args.query ?? ''), typeof args.dir === 'string' ? args.dir : '.') };
        }
        if (name === 'edit_file') {
          if (enactedSlotSwitch) {
            return {
              output: {
                ok: false,
                error: '既に Tier 1 改正が即時発効しスロット切替待機中です。追加改正は queue_amendment で次スロットへ引き継いでください。',
              },
            };
          }
          const s = ensureSandbox();
          return {
            output: s.editFile(
              String(args.path ?? ''),
              String(args.target ?? ''),
              String(args.replacement ?? ''),
              Boolean(args.replaceAll),
            ),
          };
        }
        if (name === 'write_file') {
          if (enactedSlotSwitch) {
            return {
              output: {
                ok: false,
                error: '既に Tier 1 改正が即時発効しスロット切替待機中です。追加改正は queue_amendment で次スロットへ引き継いでください。',
              },
            };
          }
          const s = ensureSandbox();
          return { output: s.writeFile(String(args.path ?? ''), String(args.content ?? '')) };
        }
        if (name === 'delete_file') {
          if (enactedSlotSwitch) {
            return {
              output: {
                ok: false,
                error: '既に Tier 1 改正が即時発効しスロット切替待機中です。追加改正は queue_amendment で次スロットへ引き継いでください。',
              },
            };
          }
          const s = ensureSandbox();
          return { output: s.deleteFile(String(args.path ?? '')) };
        }
        if (name === 'git_diff') {
          if (!activeSession) return { output: { changedFiles: [], diffText: '', note: 'まだ編集はありません。' } };
          return { output: activeSession.getStatusAndDiff(typeof args.path === 'string' ? args.path : undefined) };
        }
        if (name === 'run_check') {
          const s = ensureSandbox();
          const checkName = String(args.check ?? 'full_verify') as SandboxDevCheckName;
          return {
            output:
              checkName === 'full_verify' && options.verifyCommand
                ? s.runVerify(options.verifyCommand)
                : s.runDevCheck(checkName),
          };
        }
        if (name === 'run_test_file') {
          const s = ensureSandbox();
          return { output: s.runTestFile(String(args.path ?? '')) };
        }
        if (name === 'run_verify') {
          const s = ensureSandbox();
          return { output: options.verifyCommand ? s.runVerify(options.verifyCommand) : s.runSmartVerify() };
        }
        if (name === 'reset_sandbox') {
          closeSandbox();
          return { output: { ok: true, reset: true } };
        }
        if (name === 'submit_proposal') {
          if (!activeSession) {
            return { output: { ok: false, error: '先に edit_file または write_file で変更を作成してください。' } };
          }
          submitAttemptsOnCurrent += 1;
          const title = String(args.title ?? '法改正案').trim().slice(0, 120) || '法改正案';
          const propSummary = String(args.summary ?? title).trim().slice(0, 600) || title;
          const deliberationId = typeof args.deliberationId === 'string' && args.deliberationId.trim() ? args.deliberationId.trim() : undefined;
          const petitionId = typeof args.petitionId === 'string' && args.petitionId.trim() ? args.petitionId.trim() : undefined;

          const gate = await evaluateAndFinalizeSandboxSubmission(ctx, storage, {
            session: activeSession,
            proposalId: activeProposalId,
            guildId,
            title,
            summary: propSummary,
            baseCommit: ctx.host.activeCommit,
            verifyCommand: options.verifyCommand,
            deliberationId,
            petitionId,
            attemptNumber: submitAttemptsOnCurrent,
            maxAttempts: MAX_PROPOSAL_SUBMIT_ATTEMPTS,
          });
          if (gate.rejectedSnapshot) lastRejected = gate.rejectedSnapshot;
          if (gate.finalized && gate.record) {
            lastRejected = null;
            proposals.push(gate.record);
            actions.push({
              tool: 'legislate_amendment',
              target: gate.record.proposalId,
              ok:
                gate.record.status === 'enacted_post_veto' ||
                gate.record.status === 'finalized' ||
                gate.record.status === 'voting_window' ||
                gate.record.status === 'awaiting_watchdog',
              detail: `${gate.record.title} (${gate.record.status})`,
              atMs: ctx.now(),
            });
            if (gate.enactedNow) enactedSlotSwitch = true;
            closeSandbox();
          }
          return { output: gate.feedback };
        }

        // Standard survey / deliberation / queue tools
        const out = await executeSurveyTool(name, args);
        return { output: out };
      },
      onNoToolCalls: (text) => (text.trim() ? text.trim().slice(0, 800) : summary),
    });

    if (outcome.result) summary = outcome.result;
    // If the agent stopped after a retryable Court/Ballot rejection without a passing revision, persist the final rejected record transparently.
    if (lastRejected) {
      const rec = await persistRejectedDraftSnapshot(ctx, storage, lastRejected);
      proposals.push(rec);
      actions.push({
        tool: 'legislate_amendment',
        target: rec.proposalId,
        ok: false,
        detail: `${rec.title} (${rec.status})`,
        atMs: ctx.now(),
      });
    }
  } finally {
    closeSandbox();
  }

  return { summary, actions, amendmentPlans, proposals };
}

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
      description: '編集・検証済みパッチを提出する（テスト → 独立法案評価 → Jev 市民開票が即座に走り、差し戻し理由が返るため同環境で修正再提出できる）。タイトルと要約は必ず一般メンバーが一目で分かる平易な日本語にすること。',
      parameters: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            description: '一般メンバーが3秒で内容を理解できる平易な日本語タイトル（最大32文字。ファイル名・関数名・chronicle/C(u)等の専門用語は禁止）',
          },
          summary: {
            type: 'string',
            description: '一般メンバー向けに「何が変わるか・誰にどう影響するか」を平易な日本語1〜2文（最大140文字。内部実装詳細やテスト報告は禁止）',
          },
          deliberationId: { type: 'string' },
          petitionId: { type: 'string' },
        },
        required: ['title', 'summary'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'reset_sandbox',
      description: '未提出の編集を破棄してクリーンな状態に戻す。',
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
  const savedPolicy = storage.getLawKv<{ direction?: string; updatedAtMs?: number }>('governance', `policy_direction:${guildId}`);
  const currentDirectionText = savedPolicy?.direction?.trim()
    ? savedPolicy.direction.trim()
    : '（未策定：全体像・白書・全市民コンテキスト・現行コードから、向かう先と一貫した基本方針をまず明確にし、`set_policy_direction` へ記録すること）';

  const plannerSpec = {
    ...INITIAL_CONSTITUTION.canonicalLawModel,
    reasoningEffort:
      INITIAL_CONSTITUTION.canonicalLawModel.provider === 'openai'
        ? ('high' as const)
        : INITIAL_CONSTITUTION.canonicalLawModel.reasoningEffort,
  };

  try {
    const outcome = await runAgentLoop<string>({
      ctx,
      spec: plannerSpec,
      guildId,
      domain: 'governance',
      role: 'periodic_governance_planner',
      tools: PARLIAMENT_UNIFIED_TOOLS,
      maxTurns: MAX_PARLIAMENT_TURNS,
      maxOutputTokens: 10_000,
      maxToolOutputChars: 11_000,
      systemPrompt: [
        UNTRUSTED_DATA_SYSTEM_RULE,
        'あなたは Sakana コミュニティの立法府（自律型議会）です。',
        '目的は、全アクティブ市民の民意を土台に「このDiscordコミュニティのルール・文化・遊び・使いやすさ」を良くする実質的な法整備・社会機能の実装を行うことです。',
        `憲法: ${articlesSummary}`,
        '',
        '立法の主戦場（ここを最優先で整備・改善する）:',
        '- サーバールールと執行基準（`laws/police/rules.ts`・`laws/police/LAW.md`・`laws/governance/rule-guide.ts`）',
        '- コミュニティの生活・文化・機能（`laws/society/community-life/` のXP/ランキング/歓迎/遊び機能、`laws/society/vex-bot/` のVexちゃん方針・機能、市民の役に立つ新しい社会機能モジュール）',
        '- 市民の困りごと・`#議会` での議論・`#裁判所` の違憲是正判決への直接的な対応',
        '',
        '厳守原則:',
        '- **システム内部の自己目的的なデバッグ禁止**: 市民からの具体的な不具合報告や `#裁判所` の是正判決が無い限り、統治システム内部の配管（`chronicle.ts`・`archive`・`ballot`・`court`・`planner` 等の集計メタデータ、同期リトライ、統計セル抑制、キャッシュ、テスト補強など）のデバッグやリファクタリングを法案にしてはならない。',
        '- **基本方針はコミュニティ視点だけで書く**: `set_policy_direction` には「どんな居心地・ルール・機能を持つサーバーにするか」だけを書き、内部実装の仕様やデバッグ手順を絶対に混ぜない。',
        '- **やるべきときはやり切る／平常時は無理に変えない**: コミュニティ体験やルール整備に明確な不足・改善点があれば実装・提出する（議論が必要なら `#議会` で先に議論を開く）。実質的なコミュニティ改善の必要が無ければ、余計な配管いじりをせず現状維持で `finish_cycle` を呼ぶ。',
        '- **投票する人の認知負荷を下げる**: `submit_proposal` の `title`（32字以内）と `summary`（140字以内・1〜2文）は、一般メンバーが3秒で「何が変わるか」を理解できる平易な日本語だけで書く（コード名・技術用語・テスト通過報告は書かない）。',
        '- 憲法整合性・品質の独立評価と民意の最終判定は、提出後の独立法案評価・全市民開票（Jev）・Observer 拒否権が担う。変更後はテストを通して `submit_proposal` で提出し、すべて終えたら `finish_cycle` を呼ぶ。',
      ].join('\n'),
      userPrompt: [
        `審議開始（理由: ${reason}）`,
        `【現在の基本方針・向かう先】\n${currentDirectionText}`,
      ].join('\n\n'),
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

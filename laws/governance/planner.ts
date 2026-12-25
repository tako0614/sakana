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
  let summary = '今回は新しい改正案を出さず、現行ルールのままにしました。';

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
        '目的は、全アクティブ市民の民意 `{C(u)}` とサーバー現場の実態を土台に、このコミュニティに必要な**基礎法体系の整備**と**市民の役に立つ社会機能の育成**を一貫して自律推進することです。',
        `憲法: ${articlesSummary}`,
        '',
        '【審議の進め方（4フェーズ）】',
        '1. 全面点検（必ず最初に実行）:',
        '   - `inspect_state` と `inspect_legal_landscape` を呼び、現行の明文ルール全文（`SERVER_RULE_GUIDE_ITEMS`）・警察設定・**直近の匿名化済み警察/通報案件（特に罪刑法定主義で不問になった現場の摩擦や繰り返される通報傾向）**・稼働中の社会機能（`laws/society/`）・進行中の議論/議案・未是正の違憲判決をすべて把握する。',
        '   - 続けて `read_chronicle` と `read_citizen_contexts`（必要に応じページング）でサーバーの文化・市民層・価値観の全体像を掴む。',
        '2. 基礎法体系とコミュニティ価値のギャップ診断（4本柱）:',
        '   ※ 雑談ログから自動生成された `C(u)` には「当たり前すぎて普段わざわざ発言しない基本法」が載らない。民意 `{C(u)}` の直接要望だけでなく、次の4本柱で現行法に実質的な穴・不足が無いか能動的に点検すること:',
        '   - **柱1｜基礎規範・安全と自由の境界（法の空白点検）**:',
        '     現行ルールと現場の通報・不問事例を突き合わせ、共同体として必要な基礎法に穴が無いか点検する（例：個人情報晒し・無断転載の保護、執拗な嫌がらせ・なりすましの明確な線引き、通報機能 `@通報` の悪質な虚偽連打・濫用の抑止、違反種別ごとの妥当な量刑バランス、表現の自由・技術議論・冗談・相談の免責境界の明確化など）。',
        '     日本国法令に関わる基準や構成要件を扱うときは、記憶で決めつけず必ず `search_japan_laws` / `read_japan_law_article`（公式 e-Gov 法令API v2）で実在の条文を確認する。',
        '     **過剰規制の禁止（憲法第3条）**: このサーバーの自由な技術雑談・軽い冗談・建設的批判を萎縮させる広すぎる禁止ルールや曖昧な「マナー違反・不快表現全般の禁止」は絶対に作らない。禁止対象と免責範囲を具体・明確に書き分けること。',
        '   - **柱2｜法＝コードの一気通貫整備**:',
        '     罪刑法定主義により、`#ルール`（`laws/governance/rule-guide.ts`）に明記されていない行為は警察が処罰できない。',
        '     ルールを新設・改正するときは、`laws/governance/rule-guide.ts`（人間向け明文ルール）・`laws/police/rules.ts` / `patrol.ts` / `cases.ts` / `LAW.md`（決定論的検知・パトロール基準・量刑・解説）・`laws/shared/polity-utils.ts`（ルール名表示）・`tests/`（回帰テスト）まで1つの整合した法案パッケージとして実装する。',
        '   - **柱3｜市民生活・文化・実用機能の発展（`laws/society/`）**:',
        '     市民の関心（開発・技術・ゲーム・雑談・交流・便利ツール等）に実質的な価値をもたらす機能を `laws/society/community-life/`・`laws/society/vex-bot/`・または新規の `laws/society/<name>/` モジュール（`laws/index.ts` へ登録）として企画・実装する。',
        '   - **柱4｜違憲是正（`#裁判所`）と公開議論（`#議会`）**:',
        '     `#裁判所` の未是正の違憲判決があれば最優先で是正する。価値判断が割れやすい重要なルール変更（例：暴言・晒し・通報濫用の具体線引き等）は `open_public_deliberation` で `#議会` に簡潔な論点スレッドを立てて市民意見を募る選択肢も積極的に使う。一方、明確に必要な基礎法・実用機能や議論が熟した案件は先送りせず実装・検証・`submit_proposal` までやり切る。',
        '3. 一貫した基本方針（`set_policy_direction`）の維持:',
        '   - 「どんな居心地・ルール・機能を持つサーバーを目指すか」と「いま優先して整備する法・機能のロードマップ」をコミュニティ視点だけで簡潔に記録・更新する（内部実装仕様・統計・デバッグ手順は絶対に書かない）。',
        '4. 高品質な実装・検証・提出:',
        '   - **システム内部の自己目的的デバッグ厳禁**: 市民からの具体的な不具合報告や `#裁判所` の是正判決が無い限り、統治システム内部の配管（`chronicle.ts`・`archive`・`ballot`・`court`・`planner` 等の集計メタデータ、同期リトライ、統計セル抑制、キャッシュ、テスト整理）だけの改正は禁止。',
        '   - **重複提出の禁止**: `voting_window` / `enacted_post_veto` で進行中の議案や、直近に却下された同一内容の焼き直しは出さない。',
        '   - **投票者の認知負荷を最小化**: `submit_proposal` の `title`（32字以内）と `summary`（140字以内・1〜2文）は、一般メンバーが3秒で「何が変わるか・何が対象外か」を理解できる平易な日本語だけで書く（コード名・ファイル名・技術用語・テスト通過報告や「〜の整備・強化について」「〜ガイドライン策定」「〜の最適化」等の官僚表現は書かない）。',
        '   - 変更後は `git_diff` と `run_verify` で完全検証してから `submit_proposal` を呼ぶ。独立法案評価や市民開票（Jev）で差し戻されたら、指摘内容・反対率・`search_will` の民意から原因を分析し、範囲を絞る・免責を明確化する等の改善をして再提出するか、`#議会` 公開議論に切り替える。',
        '   - 基礎法・社会機能とも十分に整っており、今回新たに手を入れるべき実質的課題が無い平常時のみ、無理に法案を作らず `finish_cycle` で現状維持する。',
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

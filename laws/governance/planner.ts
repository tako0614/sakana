import type { Client } from 'discord.js';
import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import type { AiMessage, LawExecutionContext } from '../../constitution/types.js';
import { UNTRUSTED_DATA_SYSTEM_RULE } from '../../host/physics/prompt-guard.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { AmendmentPlan, GovernanceActionRecord } from './api.js';
import { createPlannerToolExecutor, PLANNER_TOOLS } from './planner-tools.js';

export interface PlannerOutput {
  readonly summary: string;
  readonly blueprintSummary: string;
  readonly actions: GovernanceActionRecord[];
  readonly amendmentPlans: AmendmentPlan[];
}

const MAX_PLANNER_TURNS = 24;

/**
 * Step 2: Holistic Periodic Governance Planner & Admin Executor (`laws/governance/planner.ts`).
 * Surveys the ENTIRE guild, full chronicle, live code, and all active citizen C(u) slots
 * (both human-edited and auto-generated), executes ALL needed reversible server operations,
 * and emits the complete, coherent set of code amendment packages with a shared blueprint.
 */
export async function runGovernancePlanner(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
  reason: string,
): Promise<PlannerOutput> {
  const actions: GovernanceActionRecord[] = [];
  const amendmentPlans: AmendmentPlan[] = [];
  let summary = '定期統治調査を完了し、現時点で追加措置は不要と判断しました。';
  let blueprintSummary = '';

  const client = (ctx.host.discord as { client?: Client } | null)?.client;
  const guild = client?.isReady() ? await client.guilds.fetch(guildId).catch(() => null) : null;
  if (guild) {
    await guild.channels.fetch().catch(() => null);
    await guild.roles.fetch().catch(() => null);
  }

  const executeTool = createPlannerToolExecutor({ ctx, storage, guildId, guild, reason, actions, amendmentPlans });

  const articlesSummary = INITIAL_CONSTITUTION.articles.map((a) => `第${a.number}条(${a.title})`).join(' / ');
  const messages: AiMessage[] = [
    {
      role: 'system',
      content: [
        UNTRUSTED_DATA_SYSTEM_RULE,
        'あなたは Sakana Polity OS の定期統治エージェント（laws/governance/planner）です。',
        'この 1 ループでサーバー全体・全歴史（時代史・白書）・現行コード・全市民コンテキスト {C(u)}（公開発言からの自動生成枠＋本人編集枠）を俯瞰調査し、「今やるべき運営と法整備」を出し惜しみせず一気にすべて実行・設計します。',
        `憲法条文（constitution/charter.ts）: ${articlesSummary}`,
        '原則:',
        '1. まず inspect_state と browse_will_tree / search_will でサーバー全容・全時代史・民意分布・警察の誤検知/無罪実績・過去の却下/Observer拒否履歴を確認し、同じ失敗を避ける。',
        '2. 現行憲法・法・警察条件・社会実装・Web UI は必ず read_code / list_repo_files で実コード（constitution/**, laws/**, worker/src/polity/**）を確認する。',
        '3. 必要な法整備・機能整備・不要ルール廃止はすべてこの1ループで queue_amendment に登録する（最大15件）。全体設計の原則:',
        '   - 密接に連動する同一Tierの変更（例: 新機能モジュール＋コマンド＋laws/index.ts登録＋テスト）は 1 件の整合パッケージに束ねて不整合や細切れ再起動を防ぐ。',
        '   - 異なるTierや独立論点は必ず別パッケージに分けて、市民とObserverが抱き合わせなしに個別賛否・拒否できるようにする（Tier 1: 一般 laws/**、Tier 2: 24h事前拒否窓の laws/police/**・worker/src/polity/**・*/api.ts・境界/権限ファイル、Tier 3: 憲法改正 constitution/** は閉包検査＋違憲審査＋市民開票 Score>0＋24h投票窓＋Observer明示的過半数が必要）。',
        '   - 警察ルールや制限を追加・変更する前は必ず analyze_archive_pattern で過去ログへの誤爆有無を実測する。',
        '4. 必要なチャンネル整理・案内・一般ロール調整があればその場で全部実行する（過剰干渉や全体メンションは禁止、すべてObserver拒否権で自動取消可能な可逆操作のみ）。初期導入直後など市民枠が少ない段階でも、過去ログ・既存ルール・憲法条文を根拠に初期骨格を遠慮なく整えてよい。',
        '5. すべて終えたら必ず finish_cycle(summary, blueprint) を呼び、今回登録した全改正パッケージが全体としてどう噛み合うかの設計概要（blueprint）を必ず残す。',
      ].join('\n'),
    },
    {
      role: 'user',
      content: `定期統治サイクルを実行します。起動理由: ${reason}\nサーバー全体・全歴史・全民意・現行コードを俯瞰調査し、この1ループでやるべき運営措置と法整備（queue_amendment）をすべて完了して finish_cycle(summary, blueprint) を呼んでください。`,
    },
  ];

  for (let step = 0; step < MAX_PLANNER_TURNS; step++) {
    const aiRes = await ctx.host.canonicalAi({
      spec: INITIAL_CONSTITUTION.canonicalLawModel,
      tools: PLANNER_TOOLS,
      strictCanonical: true,
      guildId,
      domain: 'governance',
      role: 'periodic_governance_planner',
      maxOutputTokens: 4500,
      messages,
    });

    const toolCalls = aiRes.toolCalls ?? [];
    if (toolCalls.length === 0) {
      if (aiRes.text?.trim()) summary = aiRes.text.trim().slice(0, 800);
      break;
    }

    messages.push({
      role: 'assistant',
      content: aiRes.text || null,
      tool_calls: toolCalls,
      ...(aiRes.reasoningDetails ? { reasoning_details: aiRes.reasoningDetails } : {}),
    });

    let finished = false;
    for (const tc of toolCalls) {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(tc.function.arguments || '{}') as Record<string, unknown>;
      } catch {
        args = {};
      }
      if (tc.function.name === 'finish_cycle') {
        summary = String(args.summary ?? summary).slice(0, 800);
        blueprintSummary = String(args.blueprint ?? '').trim().slice(0, 1500);
        finished = true;
        messages.push({ role: 'tool', tool_call_id: tc.id, name: tc.function.name, content: '{"ok":true}' });
        break;
      }
      const out = await executeTool(tc.function.name, args);
      messages.push({ role: 'tool', tool_call_id: tc.id, name: tc.function.name, content: out.slice(0, 8500) });
    }
    if (finished) break;
  }

  const effectiveBlueprint =
    blueprintSummary ||
    (amendmentPlans.length > 1
      ? `本ループ全体方針: ${summary} / 同時計画パッケージ(${amendmentPlans.length}件): ${amendmentPlans.map((p, i) => `${i + 1}.[${p.kind}] ${p.title}`).join(' ; ')}`
      : '');

  const orderedPlans = amendmentPlans
    .map((p, idx) => ({ p, idx }))
    .sort((a, b) => (a.p.priority ?? 100) - (b.p.priority ?? 100) || a.idx - b.idx)
    .map(({ p }) => (effectiveBlueprint ? { ...p, blueprintSummary: effectiveBlueprint } : p));

  return { summary, blueprintSummary: effectiveBlueprint, actions, amendmentPlans: orderedPlans };
}

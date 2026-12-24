import type { Client } from 'discord.js';
import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import type { AiMessage, LawExecutionContext } from '../../constitution/types.js';
import { UNTRUSTED_DATA_SYSTEM_RULE } from '../../host/physics/prompt-guard.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { AmendmentPlan, GovernanceActionRecord } from './api.js';
import { createPlannerToolExecutor, PLANNER_TOOLS } from './planner-tools.js';

export interface PlannerOutput {
  readonly summary: string;
  readonly actions: GovernanceActionRecord[];
  readonly amendmentPlans: AmendmentPlan[];
}

const MAX_PLANNER_TURNS = 24;

/**
 * Step 2: Uniform Governance Planner & Admin Executor (`laws/governance/planner.ts`).
 * Every single loop runs the exact same simple process:
 *   1. Inspect guild state, history, citizen will {C(u)}, and live code.
 *   2. Execute all needed reversible Discord operations.
 *   3. Queue all needed code amendments for Step 3, then finish.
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
        'どのループでも毎回同じ手順で、サーバーの現状・歴史・全市民コンテキスト {C(u)}・現行コードを確認し、今やるべき運営と法整備をこの 1 ループですべて実行・登録します。',
        `憲法条文（constitution/charter.ts）: ${articlesSummary}`,
        '手順:',
        '1. inspect_state・browse_will_tree・search_will・read_code で現状・民意・警察実績・過去の却下/拒否履歴・現行コードを確認する。',
        '2. 必要なチャンネル整理・案内・一般ロール調整はその場で実行する（すべて Observer 拒否権で自動取消可能な可逆操作のみ）。',
        '3. 必要なコード改正・ルール整備・不要ルール廃止はすべて queue_amendment で登録する（連動する同一 Tier の変更は 1 件にまとめ、Tier や論点が異なるものは別々に登録。警察ルール追加・変更の前は analyze_archive_pattern で過去ログ誤爆を実測する）。',
        '4. 終えたら finish_cycle(summary) を呼ぶ。',
      ].join('\n'),
    },
    {
      role: 'user',
      content: `定期統治ループを実行します。理由: ${reason}\n現状を確認し、今やるべき運営措置と必要なコード改正（queue_amendment）をすべて完了して finish_cycle を呼んでください。`,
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
        finished = true;
        messages.push({ role: 'tool', tool_call_id: tc.id, name: tc.function.name, content: '{"ok":true}' });
        break;
      }
      let out: string;
      try {
        out = await executeTool(tc.function.name, args);
      } catch (toolErr) {
        const msg = toolErr instanceof Error ? toolErr.message : String(toolErr);
        actions.push({ tool: tc.function.name, ok: false, detail: `ツール実行エラー: ${msg.slice(0, 180)}`, atMs: ctx.now() });
        out = JSON.stringify({ ok: false, error: msg.slice(0, 300) });
      }
      messages.push({ role: 'tool', tool_call_id: tc.id, name: tc.function.name, content: out.slice(0, 8500) });
    }
    if (finished) break;
  }

  return { summary, actions, amendmentPlans };
}

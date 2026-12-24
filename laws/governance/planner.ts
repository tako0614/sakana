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

// Runaway infinite-loop fuse only (practically uncapped; physical daily AI budget is the real economic brake)
const MAX_PLANNER_TURNS = 500;

/**
 * Step 2: Uniform Legislative Planner (`laws/governance/planner.ts`).
 * Pure legislative role (separation of powers — no ad-hoc channel/role/notice meddling):
 *   1. Inspect guild state, history, citizen will {C(u)}, police stats, and live code.
 *   2. Queue all needed code/rule amendments (`queue_amendment`) for Step 3, then finish.
 * Direct patrol/moderation operations belong strictly to `laws/police`, never to Parliament.
 */
export async function runGovernancePlanner(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
  reason: string,
): Promise<PlannerOutput> {
  const actions: GovernanceActionRecord[] = [];
  const amendmentPlans: AmendmentPlan[] = [];
  let summary = '定期審議調査を完了し、現時点で新たな法改正は不要と判断しました。';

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
        'あなたは Sakana Polity OS の立法審議エージェント（laws/governance/planner）です。',
        '国会の役割は「現状・歴史・全市民コンテキスト {C(u)}・警察実績・現行コードの調査」と「必要なコード・ルール改正案（queue_amendment）の登録」のみです。チャンネルへの勝手な告知投稿やチャンネル・ロール改変は行いません（現場監視・パトロール対処は警察法 `laws/police/**` の責務です）。',
        `憲法条文（constitution/charter.ts）: ${articlesSummary}`,
        '手順:',
        '1. inspect_state・browse_will_tree・search_will・read_code で現状・民意・進行中の #議会 公開議論（openDeliberations / openProposalThreads）・警察実績・過去の却下履歴・現行コードを確認する。市民の意思はコンテキスト民主主義 {C(u)}（自動更新・手動編集を問わず等しく1人1票）と #議会 の公開議論に統一されており、「自動生成だから無視する」といった過剰な自己検閲はしない。',
        '2. 進行中の公開議論（openDeliberations）で期限到達または意見が集まったものは read_deliberation_thread で市民の意見を読み、議論を踏まえて queue_amendment(..., deliberationId) で法案化へ進む（同一スレッドがそのまま投票中へ移行する）か、不要なら close_public_deliberation で理由を示して閉じる。',
        '3. 明確なバグ修正・緊急の安全是正・民意の方向性が明確な改善はそのまま queue_amendment で起案する一方、賛否が割れやすい大きな制度変更・新規規制・Tier 3 憲法改正・具体仕様を市民と詰めたい論点は、いきなり起案せず open_public_deliberation で #議会 に公開議論スレッド（議論中）を立てて先に議論を通すことができる（最終可決はいずれも市民最終開票 > 50% と Observer 確認を経る）。警察ルール追加・変更の前は analyze_archive_pattern で過去ログ誤爆を実測し、根拠のない不要な改正・議論乱立は避ける。',
        '4. 終えたら finish_cycle(summary) を呼ぶ。',
      ].join('\n'),
    },
    {
      role: 'user',
      content: `定期審議サイクルを実行します。理由: ${reason}\n現状・民意・現行コードを確認し、必要な法改正（queue_amendment）をすべて登録して finish_cycle を呼んでください。`,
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
      maxOutputTokens: 6000,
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

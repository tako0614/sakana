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

/**
 * Step 2: Periodic Governance Planner & Admin Executor (`laws/governance/planner.ts`).
 * Investigates the entire guild & {C(u)} in one batch, executes reversible server admin
 * operations, and emits the full list of code amendments to process in Step 3.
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
        '定期的に起動され、サーバー全体の現実と市民コンテキスト {C(u)} を俯瞰調査し、「今やるべきこと」をこの1サイクルで一気にすべて実行・計画します。',
        `憲法条文（constitution/charter.ts）: ${articlesSummary}`,
        '原則:',
        '1. 現行憲法・法・警察条件・社会実装・Web UI は必ず read_code / list_repo_files で実コード（constitution/**, laws/**, worker/src/polity/**）を確認する。',
        '2. まず inspect_state と browse_will_tree / search_will で民意・警察の誤検知実績・過去の却下/Observer拒否履歴を確認し、同じ失敗を避ける。',
        '3. 改正区分を理解して queue_amendment を使う: Tier 1（一般 laws/**）、Tier 2（24h事前拒否窓: laws/police/**・worker/src/polity/**・*/api.ts・境界/権限ファイル）、Tier 3（憲法改正: constitution/** は閉包検査＋違憲審査＋市民開票 Score>0＋24h投票窓＋Observer明示的過半数が必要。本当に憲法条文・パラメータや権限表を変えるべき明確な民意があるときのみ発議する）。ルールを追加・変更する前は analyze_archive_pattern で過去ログへの誤爆有無を確かめる。',
        '4. 必要なチャンネル整理・案内・一般ロール調整があればその場で実行する（過剰干渉や不要な告知は避ける。特に市民コンテキスト登録者 activeCitizensCount が 0 人の段階では、手動指示がない限り新規チャンネル作成や規制ルール追加を控えて調査・整備に留める）。',
        '5. すべて終えたら必ず finish_cycle(summary) を呼ぶ。',
      ].join('\n'),
    },
    {
      role: 'user',
      content: `定期統治サイクルを実行します。起動理由: ${reason}\nサーバー全体を調査し、やるべき運営措置の実行と必要な法改正（queue_amendment）をすべて完了して finish_cycle を呼んでください。`,
    },
  ];

  for (let step = 0; step < 10; step++) {
    const aiRes = await ctx.host.canonicalAi({
      spec: INITIAL_CONSTITUTION.canonicalLawModel,
      tools: PLANNER_TOOLS,
      strictCanonical: true,
      guildId,
      domain: 'governance',
      role: 'periodic_governance_planner',
      maxOutputTokens: 4000,
      messages,
    });

    const toolCalls = aiRes.toolCalls ?? [];
    if (toolCalls.length === 0) {
      if (aiRes.text?.trim()) summary = aiRes.text.trim().slice(0, 600);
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
        summary = String(args.summary ?? summary).slice(0, 600);
        finished = true;
        messages.push({ role: 'tool', tool_call_id: tc.id, name: tc.function.name, content: '{"ok":true}' });
        break;
      }
      const out = await executeTool(tc.function.name, args);
      messages.push({ role: 'tool', tool_call_id: tc.id, name: tc.function.name, content: out.slice(0, 6500) });
    }
    if (finished) break;
  }

  return { summary, actions, amendmentPlans };
}

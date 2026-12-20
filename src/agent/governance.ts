import { isChannelAllowed } from '../archive/search.js';
import { runV3GovernanceInfo } from '../governance-v3/index.js';
import { GovernanceHistoryReader, historyProperties } from './boundary.js';
import type { AgentContext, ToolArgs, ToolDefinition } from './types.js';

type GovernanceContext = Pick<AgentContext, 'guild' | 'member' | 'viewer' | 'channelScope'>;

export function chatGovernanceHistory(ctx: GovernanceContext): GovernanceHistoryReader {
  return new GovernanceHistoryReader(ctx.guild.id, {
    guild: ctx.guild,
    viewer: ctx.viewer ?? ctx.member,
    allowed: (id) =>
      ctx.channelScope?.mode === 'include'
        ? ctx.channelScope.ids.includes(id)
        : isChannelAllowed(id, ctx.channelScope),
  });
}

export const governanceDefinition: ToolDefinition = {
  type: 'function',
  function: {
    name: 'governance',
    description:
      'サーバーの憲法・法律・議案・事件・執行記録を読む。過去の履歴は action=history と kind を指定。書込み・投票不可。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'status',
            'constitution',
            'institutions',
            'procedures',
            'laws',
            'law',
            'proposals',
            'proposal',
            'cases',
            'case',
            'administration',
            'administrative_act',
            'history',
          ],
        },
        ...historyProperties,
        offset: { type: 'integer', description: 'history の長い結果は他の引数を変えず nextOffset から続きを読む' },
        title: { type: 'string', description: '人が読める法律名・議案名・事件概要' },
      },
      required: ['action'],
    },
  },
};

export function runGovernanceInfo(
  ctx: GovernanceContext,
  args: ToolArgs,
  history?: GovernanceHistoryReader,
): string {
  return runV3GovernanceInfo(ctx, args, history);
}

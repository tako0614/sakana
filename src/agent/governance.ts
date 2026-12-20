import { isChannelAllowed } from '../archive/search.js';
import { GovernanceHistoryReader, historyProperties, queryPolityGovernanceInfo } from './boundary.js';
import type { AgentContext, ToolArgs, ToolDefinition } from './types.js';

type GovernanceContext = Pick<AgentContext, 'guild' | 'member' | 'viewer' | 'channelScope'>;

export function chatGovernanceHistory(ctx: GovernanceContext): GovernanceHistoryReader {
  return new GovernanceHistoryReader(ctx.guild.id, {
    guild: ctx.guild,
    viewer: ctx.viewer ?? ctx.member,
    allowed: (id: string) =>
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
      'Sakana Polity OS の憲法・法律モジュール・改正パッチ・全ログ歴史白書・公開監査連鎖を読む。書込み・投票不可。',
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
        offset: { type: 'integer', description: '長い結果の継続読み取りオフセット' },
        title: { type: 'string', description: '検索したい法令名・改正パッチ名' },
      },
      required: ['action'],
    },
  },
};

export function runGovernanceInfo(
  ctx: GovernanceContext,
  args: ToolArgs,
  _history?: GovernanceHistoryReader,
): string {
  return queryPolityGovernanceInfo(ctx.guild.id, args as Record<string, unknown>);
}

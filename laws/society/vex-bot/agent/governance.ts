import { isChannelAllowed } from '../../archive/lib/search.js';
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
      'Sakana Polity OS の稼働中コード（constitution/**・laws/**・worker/src/polity/**）・改正パッチPR・全ログ歴史白書・監査連鎖を調べる読取専用ツール。憲法や法・仕組みの質問に実コード根拠付きで答えるときに使う。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'status',
            'constitution',
            'rules',
            'rule',
            'laws',
            'law',
            'code',
            'proposals',
            'proposal',
            'chronicle',
            'audit',
            'subpolities',
            'cases',
            'search',
            'institutions',
            'procedures',
            'history',
          ],
        },
        ...historyProperties,
        offset: { type: 'integer', description: '長いコードや結果の続き開始文字オフセット' },
        title: { type: 'string', description: '検索したい法令名・ルール名・改正パッチ名' },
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

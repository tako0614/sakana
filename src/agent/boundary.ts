// エージェントが読む統治v3の入口。記録の型も関数も src/governance-v3 から直接使う。

import {
  store,
  reserveV3AgentAttempt,
  V3GovernanceHistoryReader,
  v3HistoryProperties,
  type V3AgentReservation,
} from '../governance-v3/index.js';

export type GovernanceReservation = V3AgentReservation;
export { V3GovernanceHistoryReader as GovernanceHistoryReader, v3HistoryProperties as historyProperties };

export const governance = {
  getGovernanceGuild: (guildId: string) => store.getGuild(guildId),
  reserveGovernanceAgentAttempt: reserveV3AgentAttempt,
};

import type { TriggerFiredEvent } from '../triggers/api.js';

export interface ExecutiveActionRecord {
  readonly tool: string;
  readonly target?: string;
  readonly ok: boolean;
  readonly detail: string;
  readonly atMs: number;
}

export interface ExecutiveRunRecord {
  readonly runId: string;
  readonly guildId: string;
  readonly triggerId: string;
  readonly triggerReason: string;
  readonly status: 'running' | 'completed' | 'failed';
  readonly summary: string;
  readonly actions: readonly ExecutiveActionRecord[];
  readonly initiatedProposalId: string | null;
  readonly startedAtMs: number;
  readonly finishedAtMs: number | null;
}

export interface CommunityPollRecord {
  readonly pollId: string;
  readonly guildId: string;
  readonly channelId: string | null;
  readonly messageId: string | null;
  readonly question: string;
  readonly options: readonly string[];
  readonly tally: readonly number[];
  readonly totalVotes: number;
  readonly status: 'open' | 'closed';
  readonly createdBy: string;
  readonly createdAtMs: number;
  readonly closesAtMs: number;
}

export interface ExecutiveLawApi {
  handleTrigger(trigger: TriggerFiredEvent): Promise<ExecutiveRunRecord>;
  createCommunityPoll(input: {
    readonly guildId: string;
    readonly channelId?: string | null;
    readonly question: string;
    readonly options: readonly string[];
    readonly durationHours?: number;
    readonly createdBy: string;
  }): Promise<CommunityPollRecord>;
  castPollVote(input: {
    readonly guildId: string;
    readonly pollId: string;
    readonly userId: string;
    readonly optionIndex: number;
    readonly source: 'discord' | 'web_oauth';
  }): Promise<CommunityPollRecord | null>;
  closeExpiredPolls(guildId: string): Promise<CommunityPollRecord[]>;
  listCommunityPolls(guildId: string, limit?: number): CommunityPollRecord[];
  listExecutiveRuns(guildId: string, limit?: number): ExecutiveRunRecord[];
}

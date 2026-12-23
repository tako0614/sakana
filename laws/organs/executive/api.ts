import type { TriggerFiredEvent } from '../triggers/api.js';

export type ExecutiveUndoPayload =
  | { readonly kind: 'delete_message'; readonly channelId: string; readonly messageId: string }
  | { readonly kind: 'restore_topic'; readonly channelId: string; readonly previousTopic: string }
  | { readonly kind: 'restore_name'; readonly channelId: string; readonly previousName: string }
  | { readonly kind: 'revert_role'; readonly userId: string; readonly roleId: string; readonly undoAction: 'add' | 'remove' };

export interface ExecutiveActionRecord {
  readonly tool: string;
  readonly target?: string;
  readonly ok: boolean;
  readonly detail: string;
  readonly atMs: number;
  readonly undo?: ExecutiveUndoPayload;
  readonly reverted?: boolean;
}

export interface ExecutiveVetoTally {
  readonly approve: number;
  readonly reject: number;
}

export interface ExecutiveRunRecord {
  readonly runId: string;
  readonly guildId: string;
  readonly triggerId: string;
  readonly triggerReason: string;
  readonly status: 'running' | 'completed' | 'vetoed_reverted' | 'failed';
  readonly summary: string;
  readonly actions: readonly ExecutiveActionRecord[];
  readonly initiatedProposalId: string | null;
  readonly discordChannelId?: string | null;
  readonly discordMessageId?: string | null;
  readonly vetoTally: ExecutiveVetoTally;
  readonly startedAtMs: number;
  readonly finishedAtMs: number | null;
}

export interface GovernanceIssueRecord {
  readonly issueId: string;
  readonly guildId: string;
  readonly fingerprint: string;
  readonly source: 'trigger' | 'will_shift' | 'veto_feedback' | 'court_false_positive' | 'chronicle_gap' | 'sunset';
  readonly priority: number;
  readonly status: 'open' | 'resolved' | 'cooldown';
  readonly title: string;
  readonly summary: string;
  readonly evidence: Record<string, unknown>;
  readonly targetDomains: readonly string[];
  readonly cooldownUntilMs: number;
  readonly linkedProposalId: string | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface ExecutiveLawApi {
  handleTrigger(trigger: TriggerFiredEvent): Promise<ExecutiveRunRecord>;
  recordObserverVetoVote(input: {
    readonly guildId: string;
    readonly runId: string;
    readonly actorUserId: string;
    readonly actorRoleIds: readonly string[];
    readonly choice: 'approve' | 'veto';
    readonly source: 'discord' | 'web_oauth';
  }): Promise<{ readonly ok: boolean; readonly reverted: boolean; readonly tally: ExecutiveVetoTally; readonly message: string }>;
  listExecutiveRuns(guildId: string, limit?: number): ExecutiveRunRecord[];
  enqueueIssue(input: {
    readonly guildId: string;
    readonly fingerprint: string;
    readonly source: GovernanceIssueRecord['source'];
    readonly priority?: number;
    readonly title: string;
    readonly summary: string;
    readonly evidence?: Record<string, unknown>;
    readonly targetDomains?: readonly string[];
  }): GovernanceIssueRecord;
  listOpenIssues(guildId: string, limit?: number): GovernanceIssueRecord[];
  resolveIssue(guildId: string, issueId: string, linkedProposalId?: string | null): void;
}

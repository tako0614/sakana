export type AiProviderKind = 'openai' | 'deepseek' | 'openrouter' | 'openrouter-decisions' | 'local-mimic';

export interface DecisionChoiceQuestion {
  readonly type: 'choice';
  readonly instructions: string;
  readonly criteria: Record<string, string>;
}

export interface DecisionNoulQuestion {
  readonly type: 'noul';
  readonly instructions: string;
  readonly criteria: { readonly true: string; readonly false: string };
}

export type DecisionQuestion = DecisionChoiceQuestion | DecisionNoulQuestion;

export interface DecisionRequest {
  readonly spec: AiModelSpec;
  readonly state: Record<string, unknown>;
  readonly questions: Record<string, DecisionQuestion>;
  readonly guildId?: string | null;
  readonly domain: string;
  readonly role: string;
  readonly timeoutMs?: number;
}

export interface DecisionAnswer {
  readonly type: 'choice' | 'noul';
  readonly choice?: string;
  readonly probabilities?: Record<string, number>;
  readonly noul?: number;
}

export interface DecisionResponse {
  readonly provider: AiProviderKind;
  readonly model: string;
  readonly answers: Record<string, DecisionAnswer>;
  readonly usage: AiUsage;
}

export interface AiModelSpec {
  readonly provider: AiProviderKind;
  readonly model: string;
  readonly reasoningEffort?: 'none' | 'low' | 'medium' | 'high';
  readonly baseUrl?: string;
}

export interface AiToolDefinition {
  readonly type: 'function';
  readonly function: {
    readonly name: string;
    readonly description?: string;
    readonly parameters: Record<string, unknown>;
  };
}

export interface AiToolCall {
  readonly id: string;
  readonly type: 'function';
  readonly function: {
    readonly name: string;
    readonly arguments: string;
  };
}

export interface AiMessage {
  readonly role: 'system' | 'user' | 'assistant' | 'tool';
  readonly content: string | null;
  readonly tool_calls?: readonly AiToolCall[];
  readonly tool_call_id?: string;
  readonly name?: string;
  readonly reasoning_details?: readonly unknown[];
}

export interface AiUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cachedTokens: number;
  readonly estimatedUsd: number;
}

export interface AiRequest {
  readonly spec: AiModelSpec;
  readonly messages: readonly AiMessage[];
  readonly tools?: readonly AiToolDefinition[];
  readonly jsonOnly?: boolean;
  readonly maxOutputTokens?: number;
  readonly timeoutMs?: number;
  readonly temperature?: number;
  readonly guildId?: string | null;
  readonly domain: string;
  readonly role: string;
  /**
   * When true (default for all legal/constitutional organs), the physical layer
   * MUST execute exclusively on `spec` and NEVER silently fall back to another model.
   */
  readonly strictCanonical?: boolean;
  readonly fallbackSpecs?: readonly AiModelSpec[];
  readonly retries?: number;
  readonly signal?: AbortSignal;
}

export interface AiResponse {
  readonly id?: string;
  readonly provider: AiProviderKind;
  readonly model: string;
  readonly text: string;
  readonly toolCalls: readonly AiToolCall[];
  readonly finishReason: 'stop' | 'tool_calls' | 'length' | 'unknown';
  readonly usage: AiUsage;
  readonly reasoningDetails?: readonly unknown[];
}

export type HumanActionKind =
  | 'observer_vote_approve'
  | 'observer_vote_reject'
  | 'observer_rollback'
  | 'observer_executive_approve'
  | 'observer_executive_veto'
  | 'citizen_context_edit'
  | 'citizen_context_delete'
  | 'citizen_proposal_override'
  | 'citizen_case_defense';

export interface HumanActionPayload {
  readonly actionId: string;
  readonly kind: HumanActionKind;
  readonly guildId: string;
  readonly actorUserId: string;
  readonly actorRoleIds: readonly string[];
  readonly targetId: string;
  readonly source: 'discord' | 'web_oauth';
  readonly timestampMs: number;
  readonly data: Record<string, unknown>;
}

export interface SignedHumanAction extends HumanActionPayload {
  readonly signature: string;
}

export type AmendmentTier = 'forbidden' | 'constitutional' | 'restricted' | 'ordinary';

export interface ObserverVoteTally {
  readonly approve: number;
  readonly reject: number;
  readonly voterIds: readonly string[];
}

export interface BallotGateSummary {
  readonly totalActiveCitizens: number;
  readonly evaluatedCitizens: number;
  readonly netScore: number;
  readonly supportCount: number;
  readonly opposeCount: number;
  readonly neutralCount: number;
  readonly earlyStopped?: boolean;
}

export interface GateEvidence {
  readonly proposalId: string;
  readonly guildId: string;
  readonly proposerDomain: string;
  readonly title: string;
  readonly summary: string;
  readonly proposedAtMs: number;
  readonly evaluatedAtMs: number;
  readonly testsPassed: boolean;
  readonly testSummary: string;
  readonly courtApproved: boolean;
  readonly courtNotes: string;
  readonly observerRoleId: string | null;
  readonly signedActions: readonly SignedHumanAction[];
  readonly mode: 'enact' | 'post_veto_check';
  /** Optional enacted commit targeted by `post_veto_check` (enables exact `git revert` if newer commits landed). */
  readonly targetCommit?: string;
  readonly socialBallot?: BallotGateSummary;
}

export interface GateRequest {
  readonly repoDir: string;
  readonly oldCommit: string;
  readonly newCommit: string;
  readonly evidence: GateEvidence;
}

export interface GateCheckResult {
  readonly name: string;
  readonly passed: boolean;
  readonly detail: string;
}

export interface GateVerdict {
  readonly approved: boolean;
  readonly tier: AmendmentTier;
  readonly reason: string;
  readonly changedFiles: readonly string[];
  readonly tally: ObserverVoteTally;
  readonly checks: readonly GateCheckResult[];
  readonly requiresPostVetoWindowMs: number;
  readonly rollbackTriggered?: boolean;
}

export interface WatchdogSlotState {
  readonly activeSlot: 'slot-a' | 'slot-b';
  readonly activeCommit: string;
  readonly previousCommit: string | null;
  readonly commitHistory?: readonly string[];
  readonly enactedAtMs: number;
  readonly activeProposalId: string | null;
  readonly postVetoDeadlineMs: number | null;
  readonly lastRollbackReason: string | null;
}

export interface PhysicalMessageSnapshot {
  readonly id: string;
  readonly guildId: string;
  readonly channelId: string;
  readonly authorId: string;
  readonly authorUsername: string;
  readonly authorIsBot: boolean;
  readonly content: string;
  readonly createdAtMs: number;
  readonly referenceMessageId: string | null;
  readonly isThreadStarter: boolean;
  readonly raw: unknown;
}

export type PhysicalEvent =
  | { readonly type: 'ready'; readonly botUserId: string; readonly botTag: string; readonly guildIds: readonly string[]; readonly rawClient: unknown }
  | { readonly type: 'disconnect'; readonly guildIds: readonly string[] }
  | { readonly type: 'messageCreate'; readonly message: PhysicalMessageSnapshot }
  | { readonly type: 'messageUpdate'; readonly message: PhysicalMessageSnapshot }
  | { readonly type: 'messageDelete'; readonly guildId: string; readonly channelId: string; readonly messageId: string; readonly raw: unknown }
  | { readonly type: 'messageBulkDelete'; readonly guildId: string; readonly channelId: string; readonly messageIds: readonly string[]; readonly raw: unknown }
  | { readonly type: 'reactionChange'; readonly guildId: string; readonly channelId: string; readonly messageId: string; readonly raw: unknown }
  | { readonly type: 'voiceStateUpdate'; readonly guildId: string; readonly userId: string; readonly isBot: boolean; readonly oldChannelId: string | null; readonly newChannelId: string | null; readonly raw: unknown }
  | { readonly type: 'guildMemberAdd'; readonly guildId: string; readonly userId: string; readonly isBot: boolean; readonly raw: unknown }
  | { readonly type: 'interaction'; readonly guildId: string | null; readonly userId: string; readonly roleIds: readonly string[]; readonly kind: 'command' | 'autocomplete' | 'button' | 'select' | 'modal'; readonly nameOrId: string; readonly signedAction?: SignedHumanAction; readonly raw: unknown }
  | { readonly type: 'directMessage'; readonly messageId: string; readonly userId: string; readonly username: string; readonly content: string; readonly createdAtMs: number; readonly raw: unknown }
  | { readonly type: 'webAction'; readonly action: SignedHumanAction };

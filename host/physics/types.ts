/**
 * Host Physics Types (`host/physics/types.ts`).
 * Re-exports canonical AI/Gate/Action contracts from `constitution/types.ts` (zero duplicate definitions)
 * and declares host-only physical Discord gateway event snapshots.
 */

export type {
  AiMessage,
  AiModelSpec,
  AiProviderKind,
  AiRequest,
  AiResponse,
  AiToolCall,
  AiToolDefinition,
  AiUsage,
  AmendmentTier,
  BallotGateSummary,
  DecisionAnswer,
  DecisionChoiceQuestion,
  DecisionNoulQuestion,
  DecisionQuestion,
  DecisionRequest,
  DecisionResponse,
  GateCheckResult,
  GateEvidence,
  GateRequest,
  GateVerdict,
  HumanActionKind,
  HumanActionPayload,
  ObserverVoteTally,
  PendingMirrorSync,
  SignedHumanAction,
  WatchdogSlotState,
} from '../../constitution/types.js';

import type { SignedHumanAction } from '../../constitution/types.js';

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
  | { readonly type: 'guildMemberRemove'; readonly guildId: string; readonly userId: string; readonly isBot: boolean; readonly raw: unknown }
  | { readonly type: 'channelUpdate'; readonly guildId: string; readonly channelId: string; readonly raw: unknown }
  | { readonly type: 'channelDelete'; readonly guildId: string; readonly channelId: string; readonly raw: unknown }
  | { readonly type: 'interaction'; readonly guildId: string | null; readonly userId: string; readonly roleIds: readonly string[]; readonly kind: 'command' | 'autocomplete' | 'button' | 'select' | 'modal'; readonly nameOrId: string; readonly signedAction?: SignedHumanAction; readonly raw: unknown }
  | { readonly type: 'directMessage'; readonly messageId: string; readonly userId: string; readonly username: string; readonly content: string; readonly createdAtMs: number; readonly raw: unknown }
  | { readonly type: 'webAction'; readonly action: SignedHumanAction };

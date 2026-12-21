export type TriggerPriority = 'urgent' | 'normal' | 'routine';

export interface TriggerFiredEvent {
  readonly triggerId: string;
  readonly guildId: string;
  readonly priority: TriggerPriority;
  readonly reason: string;
  readonly evidence: Record<string, unknown>;
  readonly firedAtMs: number;
}

export interface MessageTriggerContext {
  readonly guildId: string;
  readonly channelId: string;
  readonly messageId: string;
  readonly authorId: string;
  readonly content: string;
  readonly nowMs: number;
}

export interface HeartbeatTriggerContext {
  readonly guildId: string;
  readonly nowMs: number;
  readonly unreadHumanMessages: number;
  readonly lastFiredAtMs: number;
}

export interface CodeTriggerRule {
  readonly id: string;
  readonly title: string;
  readonly kind: 'message' | 'heartbeat' | 'signal';
  readonly priority: TriggerPriority;
  readonly cooldownMs: number;
  evaluateMessage?(ctx: MessageTriggerContext): { readonly reason: string; readonly evidence?: Record<string, unknown> } | null;
  evaluateHeartbeat?(ctx: HeartbeatTriggerContext): { readonly reason: string; readonly evidence?: Record<string, unknown> } | null;
}

export interface TriggerStatusSummary {
  readonly id: string;
  readonly title: string;
  readonly kind: CodeTriggerRule['kind'];
  readonly priority: TriggerPriority;
  readonly cooldownMs: number;
  readonly lastFiredAtMs: number;
}

export interface TriggerEngineApi {
  registerTrigger(rule: CodeTriggerRule): void;
  listTriggers(guildId: string): TriggerStatusSummary[];
  notifySignal(guildId: string, signalId: string, reason: string, evidence?: Record<string, unknown>): Promise<boolean>;
  runHeartbeat(guildId: string): Promise<TriggerFiredEvent[]>;
  getPersistedTimestamp(key: string): number;
  setPersistedTimestamp(key: string, tsMs: number): void;
}

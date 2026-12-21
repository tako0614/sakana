/**
 * Self-contained Constitutional Types.
 * INVARIANT: `constitution/` MUST NOT import anything from `laws/`, `host/`, or `src/`.
 * Everything in this directory is extractable & runnable in complete isolation by the Watchdog gate.
 */

export type ConstitutionalAiProvider = 'openai' | 'deepseek' | 'openrouter' | 'local-mimic';

export interface CanonicalModelSpec {
  readonly provider: ConstitutionalAiProvider;
  readonly model: string;
  readonly reasoningEffort?: 'none' | 'low' | 'medium' | 'high';
  readonly baseUrl?: string;
}

export type CapabilityPermission =
  | 'discord.read'
  | 'discord.send'
  | 'discord.moderate'
  | 'discord.roles'
  | 'discord.commands'
  | 'ai.canonical'
  | 'ai.society'
  | 'db.polity.read'
  | 'db.polity.write'
  | 'db.xp'
  | 'db.archive.read'
  | 'db.archive.write'
  | 'db.memory'
  | 'git.sandbox'
  | 'watchdog.propose'
  | 'watchdog.rollback'
  | 'web.sync'
  | 'audit.append';

export type AmendmentTier = 'forbidden' | 'constitutional' | 'restricted' | 'ordinary';

export interface ConstitutionalHumanAction {
  readonly actionId: string;
  readonly kind:
    | 'observer_vote_approve'
    | 'observer_vote_reject'
    | 'observer_rollback'
    | 'citizen_context_edit'
    | 'citizen_context_delete'
    | 'citizen_proposal_override'
    | 'citizen_case_defense';
  readonly guildId: string;
  readonly actorUserId: string;
  readonly actorRoleIds: readonly string[];
  readonly targetId: string;
  readonly source: 'discord' | 'web_oauth';
  readonly timestampMs: number;
  readonly data: Record<string, unknown>;
  readonly signature: string;
}

export interface ObserverTally {
  readonly approve: number;
  readonly reject: number;
  readonly voterIds: readonly string[];
}

export interface ConstitutionalGateEvidence {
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
  readonly signedActions: readonly ConstitutionalHumanAction[];
  readonly mode: 'enact' | 'post_veto_check';
}

export interface ConstitutionalGateRequest {
  readonly repoDir: string;
  readonly oldCommit: string;
  readonly newCommit: string;
  readonly evidence: ConstitutionalGateEvidence;
}

export interface ConstitutionalGateCheck {
  readonly name: string;
  readonly passed: boolean;
  readonly detail: string;
}

export interface ConstitutionalGateVerdict {
  readonly approved: boolean;
  readonly tier: AmendmentTier;
  readonly reason: string;
  readonly changedFiles: readonly string[];
  readonly tally: ObserverTally;
  readonly checks: readonly ConstitutionalGateCheck[];
  readonly requiresPostVetoWindowMs: number;
  readonly rollbackTriggered?: boolean;
}

export interface LawScheduleSpec {
  readonly id: string;
  readonly intervalMs: number;
  readonly runOnBoot?: boolean;
  readonly timeoutMs?: number;
}

export interface LawCommandSpec {
  readonly name: string;
  readonly dataJson: Record<string, unknown>;
  readonly execute: (interaction: unknown, ctx: LawExecutionContext) => Promise<void>;
  readonly autocomplete?: (interaction: unknown, ctx: LawExecutionContext) => Promise<void>;
}

export interface RuleStatuteSpec {
  readonly ruleCode: string;
  readonly domain: string;
  readonly title: string;
  readonly summary: string;
  readonly severity: 'low' | 'medium' | 'high';
  readonly detectionMode: 'deterministic' | 'deterministic+court_ai';
  readonly prohibitedBehaviors: readonly string[];
  readonly protectedBoundaries: readonly string[];
  readonly enforcementLadder: readonly string[];
  readonly liveParameters: Record<string, string | number | boolean>;
}

export interface LawModuleManifest {
  readonly domain: string;
  readonly category: 'organ' | 'society' | 'rule';
  readonly title: string;
  readonly version: string;
  readonly statuteSummary: string;
  readonly capabilities: readonly CapabilityPermission[];
  readonly dependsOn?: readonly string[];
  readonly schedules?: readonly LawScheduleSpec[];
  readonly eventTimeoutMs?: number;
  readonly ruleSpec?: RuleStatuteSpec;
}

export interface RuntimeEvent {
  readonly type: string;
  readonly [key: string]: unknown;
}

export interface LawServiceRegistry {
  get<T = unknown>(domain: string): T | undefined;
  listDomains(): readonly string[];
}

export interface LawExecutionContext {
  readonly domain: string;
  readonly capabilities: ReadonlySet<CapabilityPermission>;
  readonly services: LawServiceRegistry;
  readonly host: HostRuntimeBridge;
  readonly now: () => number;
  readonly log: (level: 'info' | 'warn' | 'error', message: string, meta?: Record<string, unknown>) => void;
}

export interface HostRuntimeBridge {
  readonly repoDir: string;
  readonly activeCommit: string;
  readonly canonicalAi: (req: Record<string, unknown>) => Promise<Record<string, unknown>>;
  readonly societyAi?: (req: Record<string, unknown>) => Promise<Record<string, unknown>>;
  readonly storage: unknown;
  readonly discord: unknown;
  readonly cloudflare?: unknown;
  readonly watchdog?: unknown;
  readonly auditAppend?: (entry: {
    eventType: string;
    guildId?: string | null;
    oldCommit?: string | null;
    newCommit?: string | null;
    payload: Record<string, unknown>;
  }) => unknown;
}

export interface LawModule<TApi = unknown> {
  readonly manifest: LawModuleManifest;
  readonly api?: TApi;
  readonly commands?: readonly LawCommandSpec[];
  onReconcile?(ctx: LawExecutionContext): Promise<void> | void;
  onEvent?(event: RuntimeEvent, ctx: LawExecutionContext): Promise<void> | void;
  onSchedule?(scheduleId: string, ctx: LawExecutionContext): Promise<void> | void;
  onShutdown?(ctx: LawExecutionContext): Promise<void> | void;
}

export interface SubPolityGrant {
  readonly subPolityId: string;
  readonly title: string;
  readonly scopeGuildId: string;
  readonly scopeChannelIds: readonly string[];
  readonly grantedCapabilities: readonly CapabilityPermission[];
  readonly parentCharterVersion: string;
}

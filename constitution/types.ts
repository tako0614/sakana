/**
 * Self-contained Constitutional Types.
 * INVARIANT: `constitution/` MUST NOT import anything from `laws/`, `host/`, or `src/`.
 * Everything in this directory is extractable & runnable in complete isolation by the Watchdog gate.
 */

export type ConstitutionalAiProvider = 'openai' | 'deepseek' | 'openrouter' | 'openrouter-decisions' | 'local-mimic';

export interface CanonicalModelSpec {
  readonly provider: ConstitutionalAiProvider;
  readonly model: string;
  readonly reasoningEffort?: 'none' | 'low' | 'medium' | 'high';
  readonly baseUrl?: string;
}

export type CapabilityPermission =
  | 'discord.read'
  | 'discord.send'
  | 'discord.channels'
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
    | 'observer_executive_approve'
    | 'observer_executive_veto'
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

/**
 * Deterministic High-Information Ballot Summary verified by the isolated `H_old`
 * Constitutional Gatekeeper (`constitution/amendment.ts`).
 * - Every citizen has strictly equal weight = 1 intact `C(u)` slot.
 * - `netScore = Σ v(u, Δ)` where `v(u, Δ) ∈ [-2, +2]` relative to Status Quo (`0`).
 * - Enactment requires zero skipped citizens (unless mathematically locked by early stop)
 *   and `netScore > 0` whenever `totalActiveCitizens > 0`.
 */
export interface ConstitutionalBallotSummary {
  readonly totalActiveCitizens: number;
  readonly evaluatedCitizens: number;
  readonly netScore: number;
  readonly supportCount: number;
  readonly opposeCount: number;
  readonly neutralCount: number;
  readonly earlyStopped?: boolean;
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
  /** Optional enacted commit targeted by `post_veto_check` (enables exact `git revert` if newer commits landed). */
  readonly targetCommit?: string;
  readonly socialBallot?: ConstitutionalBallotSummary;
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

export interface LawModuleManifest {
  readonly domain: string;
  readonly title: string;
  readonly version: string;
  readonly summary: string;
  readonly capabilities: readonly CapabilityPermission[];
  readonly dependsOn?: readonly string[];
  readonly schedules?: readonly LawScheduleSpec[];
  readonly eventTimeoutMs?: number;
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
  /** Fixed-model embedding bridge for Layer 2 Topic Index (topic locality ONLY). */
  readonly embedTexts?: (texts: readonly string[], model?: string) => Promise<number[][]>;
  /** Single canonical Decision Oracle (Jev OpenRouter Decisions API or structured LLM) for final ballots & >20 slicing. */
  readonly ballotDecide?: (req: Record<string, unknown>) => Promise<Record<string, unknown>>;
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

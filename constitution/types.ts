/**
 * Self-contained Canonical Constitutional Types (`constitution/types.ts`).
 *
 * SINGLE SOURCE OF TRUTH for all Constitutional, AI, Ballot, Gate, and Law-Runtime contracts.
 * INVARIANT: `constitution/` MUST NOT import anything from `laws/` or `host/`.
 * Everything in this directory is extractable & runnable in complete isolation by the Watchdog gate.
 */

export type AiProviderKind = 'openai' | 'deepseek' | 'openrouter' | 'openrouter-decisions' | 'local-mimic';
export type ConstitutionalAiProvider = AiProviderKind;

export interface AiModelSpec {
  readonly provider: AiProviderKind;
  readonly model: string;
  readonly reasoningEffort?: 'none' | 'low' | 'medium' | 'high';
  /** Only non-interactive, explicitly opted-in OpenAI work may request Flex. */
  readonly serviceTier?: 'flex';
  readonly baseUrl?: string;
}
export type CanonicalModelSpec = AiModelSpec;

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
  /** In-memory Discord report previews. No URLs or image bytes in case storage. */
  readonly reportImages?: readonly string[];
  readonly role: 'system' | 'user' | 'assistant' | 'tool';
  /** Only the first N UTF-16 units are shared. All subsequent content is private to this input. */
  readonly cachePrefixChars?: number;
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
  readonly parallelToolCalls?: boolean;
  /** Pick a declared function while keeping the shared tool schema unchanged. */
  readonly requiredTool?: string;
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
  | 'git.sandbox'
  | 'watchdog.propose'
  | 'watchdog.rollback'
  | 'web.sync'
  | 'audit.append'
  | 'japan_law.read';

export type AmendmentTier = 'forbidden' | 'constitutional' | 'restricted' | 'ordinary';

export type HumanActionKind =
  | 'observer_vote_approve'
  | 'observer_vote_reject'
  | 'observer_rollback'
  | 'observer_ban_executed'
  | 'citizen_context_edit'
  | 'citizen_context_auto'
  | 'citizen_context_delete'
  | 'citizen_case_defense'
  | 'citizen_court_petition';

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
export type ConstitutionalHumanAction = SignedHumanAction;

export interface ObserverVoteTally {
  readonly approve: number;
  readonly reject: number;
  readonly voterIds: readonly string[];
}
export type ObserverTally = ObserverVoteTally;

/**
 * Deterministic High-Information Ballot Summary verified by the isolated `H_old`
 * Constitutional Gatekeeper (`constitution/amendment.ts`).
 * Arithmetic mean of all active members’ percentages.
 */
export interface BallotGateSummary {
  readonly stability?: import('./stability.js').StabilitySummary;
  readonly totalActiveCitizens: number;
  readonly evaluatedCitizens: number;
  readonly approvalRatePct: number;
  readonly weightedMargin: number;
  readonly consistencyChecksPassed: boolean;
}
export type ConstitutionalBallotSummary = BallotGateSummary;

export interface GateEvidence {
  /** Watchdog-owned binding; these fields alone never qualify a candidate. */
  readonly reviewId?: string;
  readonly reviewRevision?: number;
  readonly reviewScoreDigest?: string;
  readonly reviewDiffDigest?: string;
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
  /** Optional deadline timestamp for `post_veto_check` (votes cast after deadline are ignored). */
  readonly postVetoDeadlineMs?: number;
  readonly socialBallot?: BallotGateSummary;
}
export type ConstitutionalGateEvidence = GateEvidence;

export interface GateRequest {
  /** Only a Watchdog that can preserve pre-activation votes can offer this protocol. */
  readonly earlyApplicationBase?: string;
  readonly earlyTier?: 'restricted' | 'constitutional';
  readonly repoDir: string;
  readonly oldCommit: string;
  readonly newCommit: string;
  readonly evidence: GateEvidence;
}
export type ConstitutionalGateRequest = GateRequest;

export interface GateCheckResult {
  readonly name: string;
  readonly passed: boolean;
  readonly detail: string;
}
export type ConstitutionalGateCheck = GateCheckResult;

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
export type ConstitutionalGateVerdict = GateVerdict;

export interface PendingMirrorSync {
  readonly commit: string;
  readonly version: string;
  readonly tagMessage: string;
  readonly archivedCommit?: string | null;
  readonly archiveTagName?: string | null;
  readonly attempts: number;
  readonly lastAttemptAtMs?: number;
  readonly lastError?: string | null;
}

export interface EnactmentRecord {
  /** Unique ledger position, even when a rollback restores an earlier commit. */
  readonly sequence: number;
  readonly kind: 'genesis' | 'enact' | 'post_veto_rollback' | 'partial_revert' | 'crash_rollback' | 'manual_rollback' | 'legacy_snapshot';
  /** Durable recording time; null only for an imported legacy snapshot. */
  readonly atMs: number | null;
  /** Legal effective/evaluation time, if known. */
  readonly effectiveAtMs: number | null;
  readonly commit: string;
  readonly previousCommit: string | null;
  readonly version: string | null;
  readonly reasonType: string;
  readonly reason: string;
  readonly proposalId?: string;
  readonly reviewId?: string;
  readonly reviewRevision?: number;
  readonly reviewScoreDigest?: string;
  /** Commit cancelled or reverted by this event. */
  readonly targetCommit?: string;
  /** Older state supplied these rollback candidates, but no event details. */
  readonly knownPriorCommits?: readonly string[];
}

export interface WatchdogSlotState {
  readonly activeSlot: 'slot-a' | 'slot-b';
  readonly activeCommit: string;
  readonly activeVersion?: string;
  readonly previousCommit: string | null;
  readonly commitHistory?: readonly string[];
  readonly enactmentHistory?: readonly EnactmentRecord[];
  readonly enactedAtMs: number;
  readonly activeProposalId: string | null;
  readonly postVetoDeadlineMs: number | null;
  readonly lastRollbackReason: string | null;
  readonly startupRollback?: { readonly proposalId: string; readonly commit: string };
  readonly pendingMirrorSync?: PendingMirrorSync | null;
  readonly workerDeployment?: {
    readonly commit: string;
    readonly status: 'pending' | 'manual' | 'deployed' | 'failed';
  };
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

export interface JapanLawSearchRequest {
  readonly title?: string;
  readonly keyword?: string;
  readonly lawType?: 'Act' | 'CabinetOrder' | 'MinisterialOrdinance' | 'All';
  readonly limit?: number;
}

export interface JapanLawSearchHit {
  readonly lawId: string;
  readonly lawNum: string;
  readonly lawTitle: string;
  readonly lawType: string;
  readonly category: string;
  readonly promulgationDate: string;
  readonly snippet?: string;
}

export interface JapanLawSearchResponse {
  readonly source: 'e-gov-v2';
  readonly totalCount: number;
  readonly hits: readonly JapanLawSearchHit[];
}

export interface JapanLawArticleRequest {
  readonly lawIdOrTitle: string;
  readonly article?: string;
  readonly keyword?: string;
  readonly maxChars?: number;
}

export interface JapanLawArticleEntry {
  readonly articleNum: string;
  readonly articleTitle: string;
  readonly caption: string;
  readonly text: string;
}

export interface JapanLawArticleResponse {
  readonly source: 'e-gov-v2';
  readonly lawId: string;
  readonly lawTitle: string;
  readonly lawNum: string;
  readonly promulgationDate: string;
  readonly matchedBy: 'article' | 'keyword' | 'toc';
  readonly totalArticles: number;
  readonly tocPreview?: readonly string[];
  readonly articles: readonly JapanLawArticleEntry[];
}

export interface JapanLawHostService {
  searchLaws(req: JapanLawSearchRequest): Promise<JapanLawSearchResponse>;
  readLawArticle(req: JapanLawArticleRequest): Promise<JapanLawArticleResponse>;
}

export interface HostRuntimeBridge {
  /** Materialized source of activeCommit. All law and UI file reads use this tree. */
  readonly repoDir: string;
  /** Git object store used for history and cloning a proposal at activeCommit. */
  readonly gitRepoDir?: string;
  readonly startupRollback?: WatchdogSlotState['startupRollback'];
  readonly activeCommit: string;
  readonly canonicalAi: (req: AiRequest) => Promise<AiResponse>;
  readonly societyAi?: (req: AiRequest) => Promise<AiResponse>;
  /** Fixed-model embedding bridge for Layer 2 Topic Index (topic locality ONLY). */
  readonly embedTexts?: (texts: readonly string[], model?: string) => Promise<number[][]>;
  /** Decision Oracle for topic classification. The binding ballot uses canonicalAi. */
  readonly ballotDecide?: (req: DecisionRequest) => Promise<DecisionResponse>;
  /** Read-only Japanese Statute Lookup Bridge (official Digital Agency e-Gov Law API v2, host-pinned). */
  readonly japanLaw?: JapanLawHostService;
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

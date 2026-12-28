import type { PolicyRationale } from '../../constitution/policy-rationale.js';
import type { AmendmentTier } from '../../constitution/types.js';
import type { SandboxVerifyCommand } from '../../host/watchdog/sandbox.js';
import type { DeterministicSocialScore } from '../democracy/api.js';

export interface GovernanceActionRecord {
  readonly tool: string;
  readonly target?: string;
  readonly ok: boolean;
  readonly detail: string;
  readonly atMs: number;
}

export interface PublicDeliberationRecord {
  readonly deliberationId: string;
  readonly guildId: string;
  readonly threadId: string;
  readonly starterMessageId?: string | null;
  readonly title: string;
  readonly topicSummary: string;
  readonly questions: readonly string[];
  readonly targetPaths: readonly string[];
  readonly status: 'open' | 'drafting' | 'closed';
  readonly openedAtMs: number;
  readonly closesAtMs: number;
  readonly linkedProposalId?: string | null;
  readonly closingSummary?: string | null;
}

export type { PolicyRationale } from '../../constitution/policy-rationale.js';

export interface AmendmentPlan {
  readonly kind: 'build' | 'coordinate' | 'protect' | 'repeal';
  readonly title: string;
  readonly problemStatement: string;
  readonly evidenceSummary: string;
  readonly rationale?: PolicyRationale;
  readonly sourceMessageIds?: readonly string[];
  readonly planningFrameId?: string;
  /** Unapproved material from a draft made while another review held its base. */
  readonly draftChange?: string;
  readonly targetPaths: readonly string[];
  /** Originating GovernanceCycleRecord runId so post-slot-switch resumes append to the same cycle record. */
  readonly cycleRunId?: string;
  /** Optional `#話し合い` public deliberation ID that preceded this amendment (reuses the same Forum thread!). */
  readonly deliberationId?: string;
  /** Optional `#話し合い` Forum thread ID for the preceding deliberation. */
  readonly deliberationThreadId?: string;
  /** Optional `#裁判所` unconstitutional petition ID remediated by this amendment. */
  readonly petitionId?: string;
}

export interface ProposalRecord {
  readonly proposalId: string;
  readonly guildId: string;
  readonly tier: AmendmentTier;
  readonly status: string;
  readonly title: string;
  readonly summary: string;
  readonly baseCommit: string;
  readonly candidateCommit: string | null;
  readonly branchName: string | null;
  readonly diffText: string;
  readonly changedFiles: readonly string[];
  readonly testPassed: boolean;
  readonly testSummary: string;
  readonly courtApproved: boolean;
  readonly courtNotes: string;
  readonly socialScore?: DeterministicSocialScore;
  readonly createdAtMs: number;
}

export interface BrakeOutcome {
  readonly proposalId: string;
  readonly status: string;
  readonly enacted: boolean;
  readonly rolledBack: boolean;
  readonly reason: string;
}

export interface ChronicleDocument {
  readonly docKey: string;
  readonly guildId: string;
  readonly kind: 'whitepaper' | 'epoch' | 'dossier';
  readonly title: string;
  readonly contentMd: string;
  readonly version: number;
  readonly sourceCursorMs: number;
  readonly updatedAtMs: number;
}

export interface GovernanceCycleRecord {
  readonly runId: string;
  readonly guildId: string;
  readonly triggerId: string;
  readonly triggerReason: string;
  readonly status: 'running' | 'completed' | 'failed';
  readonly summary: string;
  readonly actions: readonly GovernanceActionRecord[];
  readonly initiatedProposalId: string | null;
  readonly initiatedProposalIds: readonly string[];
  readonly startedAtMs: number;
  readonly finishedAtMs: number | null;
}

export interface GovernanceLawApi {
  /** Starts a review or continues it after an activation. */
  runGovernanceCycle(
    guildId: string,
    options?: {
      readonly reason?: string;
      readonly triggerId?: string;
      readonly verifyCommand?: SandboxVerifyCommand;
      readonly skipChronicle?: boolean;
    },
  ): Promise<GovernanceCycleRecord>;
  /** Drafts a single amendment plan in an isolated sandbox and sends it through Court -> Final Ballot -> Brake. */
  legislateAmendmentPlan(
    guildId: string,
    plan: AmendmentPlan,
    options?: { readonly verifyCommand?: SandboxVerifyCommand },
  ): Promise<ProposalRecord | null>;
  /** Lists or drains persisted pending amendment plans (crash-safe resume across Watchdog slot restarts). */
  listPendingAmendments(guildId: string): AmendmentPlan[];
  drainPendingAmendments(
    guildId: string,
    options?: { readonly verifyCommand?: SandboxVerifyCommand },
  ): Promise<{ readonly proposals: ProposalRecord[]; readonly pausedForSlotSwitch: boolean }>;
  /** Advances open proposal pre-veto / post-veto windows via Watchdog H_old gate. */
  advanceOpenProposals(guildId?: string): Promise<BrakeOutcome[]>;
  publishAndAdvanceProposal(proposalId: string): Promise<BrakeOutcome>;
  compileChronicle(guildId: string): Promise<{ readonly whitepaper: ChronicleDocument; readonly dossiers: readonly ChronicleDocument[] }>;
  listChronicleDocuments(guildId: string, kind?: ChronicleDocument['kind']): ChronicleDocument[];
  listCycleRuns(guildId: string, limit?: number): GovernanceCycleRecord[];
  getLastCycleTimestamp(guildId: string): number;
  setLastCycleTimestamp(guildId: string, tsMs: number): void;
}

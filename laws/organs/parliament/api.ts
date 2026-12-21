import type { SandboxFileEdit, SandboxVerifyCommand } from '../../../host/watchdog/sandbox.js';
import type { DirectionRealityGap } from '../chronicle/api.js';

export interface ProposedPatchRecord {
  readonly proposalId: string;
  readonly guildId: string;
  readonly tier: string;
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
  readonly createdAtMs: number;
}

export interface MultiOptionComparisonRecord {
  readonly winner: ProposedPatchRecord | null;
  readonly candidatesConsidered: number;
  readonly comparisonRationale: string;
}

export interface ParliamentLawApi {
  proposePatchFromEdits(input: {
    readonly guildId: string;
    readonly title: string;
    readonly summary: string;
    readonly edits: readonly SandboxFileEdit[];
    readonly verifyCommand?: SandboxVerifyCommand;
  }): Promise<ProposedPatchRecord>;
  draftProposalForGap(
    guildId: string,
    gap: DirectionRealityGap,
    options?: {
      readonly readablePaths?: readonly string[];
      readonly verifyCommand?: SandboxVerifyCommand;
      readonly strategyHint?: string;
    },
  ): Promise<ProposedPatchRecord | null>;
  draftAndCompareCandidatesForGap(
    guildId: string,
    gap: DirectionRealityGap,
    options?: {
      readonly readablePaths?: readonly string[];
      readonly verifyCommand?: SandboxVerifyCommand;
      readonly strategies?: readonly string[];
    },
  ): Promise<MultiOptionComparisonRecord>;
}

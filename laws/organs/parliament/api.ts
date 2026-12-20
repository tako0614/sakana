import type { SandboxFileEdit } from '../../../host/watchdog/sandbox.js';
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

export interface ParliamentLawApi {
  proposePatchFromEdits(input: {
    readonly guildId: string;
    readonly title: string;
    readonly summary: string;
    readonly edits: readonly SandboxFileEdit[];
    readonly verifyCommand?: { readonly cmd: string; readonly args: readonly string[]; readonly timeoutMs?: number };
  }): Promise<ProposedPatchRecord>;
  draftProposalForGap(
    guildId: string,
    gap: DirectionRealityGap,
    options?: { readonly readablePaths?: readonly string[]; readonly verifyCommand?: { readonly cmd: string; readonly args: readonly string[]; readonly timeoutMs?: number } },
  ): Promise<ProposedPatchRecord | null>;
}

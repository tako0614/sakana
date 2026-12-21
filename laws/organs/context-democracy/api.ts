export interface CitizenContextSlot {
  readonly guildId: string;
  readonly userId: string;
  readonly humanText: string;
  readonly autoDraft: string;
  readonly effectiveText: string;
  readonly source: 'human' | 'auto_draft' | 'unknown';
  readonly maxChars: number;
  readonly updatedAtMs: number | null;
}

export interface CitizenEvaluationEntry {
  readonly userId: string;
  readonly score: -2 | -1 | 0 | 1 | 2;
  readonly reason: string;
  readonly overriddenByHuman: boolean;
}

export interface DeterministicSocialScore {
  readonly totalActiveCitizens: number;
  readonly meanScore: number;
  readonly supportCount: number;
  readonly opposeCount: number;
  readonly neutralCount: number;
  readonly severeHarmCount: number;
  readonly recommended: boolean;
  readonly batchesExecuted?: number;
  readonly entries: readonly CitizenEvaluationEntry[];
}

export interface CandidateComparisonInput {
  readonly candidateId: string;
  readonly title: string;
  readonly summary: string;
  readonly diffText: string;
}

export interface CandidateComparisonResult {
  readonly winnerId: string | null;
  readonly ranked: readonly {
    readonly candidateId: string;
    readonly title: string;
    readonly diffLines: number;
    readonly score: DeterministicSocialScore;
  }[];
  readonly rationale: string;
}

export interface ContextDemocracyLawApi {
  getCitizenContext(guildId: string, userId: string): CitizenContextSlot;
  setHumanContext(guildId: string, userId: string, text: string): CitizenContextSlot;
  deleteHumanContext(guildId: string, userId: string): CitizenContextSlot;
  updateAutoDraftHelper(guildId: string, userId: string, draft: string): void;
  runAutoDraftBatch(guildId: string, maxUsers?: number): Promise<number>;
  listActiveContexts(guildId: string, limit?: number): CitizenContextSlot[];
  setHumanProposalOverride(guildId: string, proposalId: string, userId: string, score: -2 | -1 | 0 | 1 | 2, reason?: string): void;
  evaluateProposal(
    guildId: string,
    proposal: { readonly proposalId: string; readonly title: string; readonly summary: string; readonly diffText: string },
  ): Promise<DeterministicSocialScore>;
  compareCandidates(guildId: string, candidates: readonly CandidateComparisonInput[]): Promise<CandidateComparisonResult>;
}

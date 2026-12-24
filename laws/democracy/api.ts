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
  /** Equal-weight bounded vote v(u, Δ) ∈ [-2, +2] relative to Status Quo (0). */
  readonly score: number;
  readonly reason: string;
  readonly overriddenByHuman: boolean;
}

export interface DeterministicSocialScore {
  readonly totalActiveCitizens: number;
  readonly evaluatedCitizens: number;
  /** Generalized majority sum: Score(Δ) = Σ v(u, Δ). Passes iff > 0 when active citizens > 0. */
  readonly netScore: number;
  readonly meanScore: number;
  readonly supportCount: number;
  readonly opposeCount: number;
  readonly neutralCount: number;
  readonly severeHarmCount: number;
  readonly recommended: boolean;
  readonly earlyStopped?: boolean;
  readonly consistencyChecksPassed?: boolean;
  readonly batchesExecuted?: number;
  readonly entries: readonly CitizenEvaluationEntry[];
}

export interface WillTopicNode {
  readonly nodeId: string;
  readonly parentId: string | null;
  readonly depth: number;
  readonly citizenCount: number;
  readonly sharePercent: number;
  readonly sampleSnippets: readonly { readonly userId: string; readonly text: string }[];
  readonly childNodeIds: readonly string[];
  readonly userIds: readonly string[];
}

export interface WillTreeBrowseResult {
  readonly totalCitizens: number;
  readonly node: WillTopicNode | null;
  readonly children: readonly WillTopicNode[];
  readonly entries: readonly { readonly userId: string; readonly source: string; readonly text: string }[];
}

export interface WillSearchHit {
  readonly userId: string;
  readonly source: 'human' | 'auto_draft';
  readonly text: string;
  readonly relevanceScore: number;
  readonly matchedVia: 'fts' | 'vector' | 'hybrid';
}

export interface WillSliceBucket {
  readonly category: string;
  readonly citizenCount: number;
  readonly sharePercent: number;
  readonly sampleContexts: readonly { readonly userId: string; readonly text: string }[];
}

export interface WillSliceResult {
  readonly query: string;
  readonly totalHits: number;
  readonly usedOracle: boolean;
  readonly buckets: readonly WillSliceBucket[];
  readonly rawEntries?: readonly { readonly userId: string; readonly text: string }[];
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

export interface DemocracyLawApi {
  // Layer 1: Sovereign Store (intact whole C(u))
  getCitizenContext(guildId: string, userId: string): CitizenContextSlot;
  setHumanContext(guildId: string, userId: string, text: string): CitizenContextSlot;
  enableAutoContextAndRefresh(guildId: string, userId: string): Promise<CitizenContextSlot>;
  deleteHumanContext(guildId: string, userId: string): CitizenContextSlot;
  updateAutoDraftHelper(guildId: string, userId: string, draft: string): void;
  runAutoDraftBatch(guildId: string, maxUsers?: number): Promise<number>;
  listActiveContexts(guildId: string, limit?: number): CitizenContextSlot[];
  setHumanProposalOverride(guildId: string, proposalId: string, userId: string, score: -2 | -1 | 0 | 1 | 2, reason?: string): void;

  // Layer 2: Topic Index (pure topic locality, zero stance judgment)
  syncWillTopicIndex(guildId: string): Promise<{ indexedCitizens: number; embeddedChunks: number }>;
  browseWillTree(guildId: string, nodeId?: string): Promise<WillTreeBrowseResult>;
  searchWill(guildId: string, query: string, limit?: number): Promise<WillSearchHit[]>;

  // Layer 3: Agentic Slicer (>20 hits only) & Final Approval Ballot Oracle
  sliceWill(guildId: string, query: string, categories: readonly string[], options?: { readonly maxHits?: number }): Promise<WillSliceResult>;
  evaluateProposal(
    guildId: string,
    proposal: { readonly proposalId: string; readonly title: string; readonly summary: string; readonly diffText: string },
  ): Promise<DeterministicSocialScore>;
  /** Zero-cost live recalculation of a proposal's persisted ballot when a citizen overrides their score. */
  recalculateProposalFromOverrides(guildId: string, proposalId: string): DeterministicSocialScore | null;
  compareCandidates(guildId: string, candidates: readonly CandidateComparisonInput[]): Promise<CandidateComparisonResult>;
}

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
  /** Bounded equal-weight vote v(u, Δ) ∈ [-2, +2] relative to Status Quo (0). Supports discrete or Jev expected value. */
  readonly score: number;
  readonly reason: string;
  readonly overriddenByHuman: boolean;
}

export interface DeterministicSocialScore {
  readonly totalActiveCitizens: number;
  readonly evaluatedCitizens: number;
  /** Generalized majority sum: Score(Δ) = Σ v(u, Δ). Passes iff > 0 (beats Status Quo) when active citizens > 0. */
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
  /** Pure topic preview: intact excerpts of central C(u) slots in this topic group (zero AI summaries or stance judgment). */
  readonly sampleSnippets: readonly { readonly userId: string; readonly text: string }[];
  readonly childNodeIds: readonly string[];
  readonly userIds: readonly string[];
}

export interface WillTreeBrowseResult {
  readonly totalCitizens: number;
  readonly node: WillTopicNode | null;
  readonly children: readonly WillTopicNode[];
  /** Populated with intact raw C(u) entries when at a leaf node or small community (<= 20 citizens). */
  readonly entries: readonly { readonly userId: string; readonly source: string; readonly text: string }[];
}

export interface WillSearchHit {
  readonly userId: string;
  readonly source: 'human' | 'auto_draft';
  /** Always the intact whole C(u) text (never split). */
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
  /** False when totalHits <= willSliceMinHits (<= 20): raw entries are returned directly for $0 Layer-3 cost. */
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

export interface ContextDemocracyLawApi {
  getCitizenContext(guildId: string, userId: string): CitizenContextSlot;
  setHumanContext(guildId: string, userId: string, text: string): CitizenContextSlot;
  deleteHumanContext(guildId: string, userId: string): CitizenContextSlot;
  updateAutoDraftHelper(guildId: string, userId: string, draft: string): void;
  runAutoDraftBatch(guildId: string, maxUsers?: number): Promise<number>;
  listActiveContexts(guildId: string, limit?: number): CitizenContextSlot[];
  setHumanProposalOverride(guildId: string, proposalId: string, userId: string, score: -2 | -1 | 0 | 1 | 2, reason?: string): void;
  /** Layer 2: Incrementally syncs topic embeddings + FTS5 index from Layer 1 Sovereign Store. */
  syncWillTopicIndex(guildId: string): Promise<{ indexedCitizens: number; embeddedChunks: number }>;
  /** Layer 2: Agentic topic-tree navigation (pure topic locality, zero LLM calls). */
  browseWillTree(guildId: string, nodeId?: string): Promise<WillTreeBrowseResult>;
  /** Layer 2 -> 1: Hybrid keyword + paragraph-pointer topic search returning intact whole C(u) deduplicated by user. */
  searchWill(guildId: string, query: string, limit?: number): Promise<WillSearchHit[]>;
  /** Layer 2 -> 3: Agentic stance slicer (0-cost raw read when hits <= 20; uses canonicalBallotModel only when > 20). */
  sliceWill(guildId: string, query: string, categories: readonly string[], options?: { readonly maxHits?: number }): Promise<WillSliceResult>;
  /** Layer 1 -> 3: Final high-information ballot tally over all active intact C(u) slots. */
  evaluateProposal(
    guildId: string,
    proposal: { readonly proposalId: string; readonly title: string; readonly summary: string; readonly diffText: string },
  ): Promise<DeterministicSocialScore>;
  compareCandidates(guildId: string, candidates: readonly CandidateComparisonInput[]): Promise<CandidateComparisonResult>;
}

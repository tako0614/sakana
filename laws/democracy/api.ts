export interface CitizenContextSlot {
  readonly guildId: string;
  readonly userId: string;
  readonly humanText: string;
  readonly autoDraft: string;
  readonly effectiveText: string;
  readonly source: 'human' | 'auto_draft' | 'unknown';
  /** When true (default), periodic & on-demand auto-updates merge new public speech while preserving human edits. */
  readonly autoUpdateEnabled: boolean;
  readonly maxChars: number;
  readonly updatedAtMs: number | null;
}

export interface CitizenEvaluationEntry {
  readonly userId: string;
  /** Whether the proposal touches anything in this citizen's C(u); false = abstention. */
  readonly relevant: boolean;
  /** Approval percentage in [0, 100] (50 = neutral, >50 = support, <50 = oppose), or null when irrelevant/abstain. */
  readonly approvalPct: number | null;
  /** Equal ballot weight: 1.0 for every active citizen regardless of auto/manual source. */
  readonly weight: number;
  readonly reason: string;
}

export interface DeterministicSocialScore {
  readonly totalActiveCitizens: number;
  readonly evaluatedCitizens: number;
  /** Weighted approval rate across relevant active citizens (0..100%). Passes iff > 50% when active citizens > 0. */
  readonly approvalRatePct: number;
  readonly relevantCount: number;
  readonly supportCount: number;
  readonly opposeCount: number;
  readonly abstainCount: number;
  readonly strongOpposeCount: number;
  readonly relevantWeight: number;
  /** Σ weight(u) * (approvalPct(u) - 50) over relevant citizens. Strictly > 0 iff approvalRatePct > 50%. */
  readonly weightedMargin: number;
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
  setHumanContext(
    guildId: string,
    userId: string,
    text: string,
    options?: { readonly autoUpdateEnabled?: boolean },
  ): CitizenContextSlot;
  enableAutoContextAndRefresh(
    guildId: string,
    userId: string,
    options?: { readonly baseTextOverride?: string },
  ): Promise<CitizenContextSlot>;
  deleteHumanContext(guildId: string, userId: string): CitizenContextSlot;
  updateAutoDraftHelper(guildId: string, userId: string, draft: string): void;
  runAutoDraftBatch(guildId: string, maxUsers?: number): Promise<number>;
  listActiveContexts(guildId: string, limit?: number): CitizenContextSlot[];

  // Layer 2: Topic Index (pure topic locality, zero stance judgment)
  syncWillTopicIndex(guildId: string): Promise<{ indexedCitizens: number; embeddedChunks: number }>;
  browseWillTree(guildId: string, nodeId?: string): Promise<WillTreeBrowseResult>;
  searchWill(guildId: string, query: string, limit?: number): Promise<WillSearchHit[]>;

  // Layer 3: Agentic Slicer (>20 hits only) & Final Approval Ballot Oracle (0%–100%, >50% passes)
  sliceWill(guildId: string, query: string, categories: readonly string[], options?: { readonly maxHits?: number }): Promise<WillSliceResult>;
  evaluateProposal(
    guildId: string,
    proposal: { readonly proposalId: string; readonly title: string; readonly summary: string; readonly diffText: string },
  ): Promise<DeterministicSocialScore>;
  compareCandidates(guildId: string, candidates: readonly CandidateComparisonInput[]): Promise<CandidateComparisonResult>;
}

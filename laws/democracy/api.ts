export interface MemoryCoverage {
  readonly totalMessages: number;
  readonly selectedIds: readonly string[];
}

export interface CitizenContextSlot {
  readonly guildId: string;
  readonly userId: string;
  readonly effectiveText: string;
  /** Each block pairs one public original with its attributed reply context. Never persisted in a score. */
  readonly originalBlocks?: readonly string[];
  readonly source: 'public';
  readonly updatedAtMs: number;
  readonly memory: MemoryCoverage;
}

export interface CitizenEvaluationEntry {
  readonly memory?: MemoryCoverage;
  readonly userId: string;
  readonly approvalPct: number;
  readonly reason: string;
}

export interface DeterministicSocialScore {
  readonly totalActiveCitizens: number;
  readonly evaluatedCitizens: number;
  readonly approvalRatePct: number;
  /** Sum of percentage points above or below neutral. */
  readonly weightedMargin: number;
  readonly recommended: boolean;
  readonly consistencyChecksPassed: boolean;
  readonly batchesExecuted?: number;
  /** Present only when capacity stopped the current attempt. */
  readonly retryAfterMs?: number;
  /** Independent plain-Japanese neutral impact brief (4 sections) generated once per proposal for ballot transparency. */
  readonly impactBrief?: string;
  readonly stability?: import('../../constitution/stability.js').StabilitySummary;
  readonly decision?: 'pass' | 'reject' | 'hold' | 'incomplete';
  readonly assessment?: {
    readonly electorateDigest: string;
    readonly inputDigest: string;
    readonly impactDigest: string;
    readonly model: string;
    readonly rulesVersion: string;
    readonly stabilityMode: import('../../constitution/stability.js').StabilityMode;
    readonly asOfMs: number;
  };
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
  readonly source: 'public';
  readonly text: string;
  readonly relevanceScore: number;
  readonly matchedVia: 'fts' | 'vector' | 'hybrid';
}

export interface WillSliceBucket {
  readonly category: string;
  readonly citizenCount: number;
  readonly shareOfHitsPercent: number;
  readonly shareOfClassifiedPercent: number;
  readonly sampleContexts: readonly { readonly userId: string; readonly text: string }[];
}

export interface WillSliceResult {
  readonly query: string;
  /** This is a topic-search cohort, not a census of all active citizens. */
  readonly scope: 'topic_search_hits';
  readonly eligibleCitizens: number;
  readonly totalHits: number;
  readonly hitCap: number;
  /** Equal to the cap means more matching citizens may have been omitted. */
  readonly mayBeTruncated: boolean;
  readonly classifiedHits: number;
  readonly unclassifiedHits: number;
  readonly classificationComplete: boolean;
  readonly usedOracle: boolean;
  readonly buckets: readonly WillSliceBucket[];
  readonly rawEntries?: readonly { readonly userId: string; readonly text: string }[];
}

export interface DemocracyLawApi {
  // Recent public originals for policy discovery.
  listActiveContexts(guildId: string, limit?: number): CitizenContextSlot[];

  // Layer 2: Topic Index (pure topic locality, zero stance judgment)
  syncWillTopicIndex(guildId: string): Promise<{ indexedCitizens: number; embeddedChunks: number }>;
  browseWillTree(guildId: string, nodeId?: string): Promise<WillTreeBrowseResult>;
  searchWill(guildId: string, query: string, limit?: number): Promise<WillSearchHit[]>;

  // Layer 3: Agentic Slicer (>20 hits only) & Final Approval Ballot Oracle (0%–100%, >50% passes)
  sliceWill(guildId: string, query: string, categories: readonly string[], options?: { readonly maxHits?: number }): Promise<WillSliceResult>;
  evaluateProposal(
    guildId: string,
    proposal: {
      readonly proposalId: string;
      readonly title: string;
      readonly summary: string;
      readonly diffText: string;
      readonly evaluationAtMs?: number;
      readonly baseCommit?: string;
      readonly candidateTree?: string;
    },
    options?: {
      readonly savedProgress?: import('./ballot-evaluation.js').BallotProgress;
      /** Per-reading durable progress. Already restored readings are not repeated. */
      readonly onCheckpoint?: (event: import('./ballot-evaluation.js').BallotCheckpoint) => void | Promise<void>;
      /** One complete or partial snapshot when the attempt finishes. */
      readonly onProgress?: (progress: import('./ballot-evaluation.js').BallotProgress) => void | Promise<void>;
    },
  ): Promise<DeterministicSocialScore>;
}

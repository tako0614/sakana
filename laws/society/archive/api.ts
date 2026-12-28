export interface ArchivedPublicMessage {
  readonly id: string;
  readonly guildId: string;
  readonly channelId: string;
  readonly authorId: string;
  readonly content: string;
  readonly createdAtMs: number;
  readonly replyToMessageId?: string | null;
}

export interface ChannelActivityBucket {
  readonly channelId: string;
  readonly messageCount: number;
  readonly uniqueAuthors: number;
  readonly latestAtMs: number;
}

export interface ArchiveAtlas {
  readonly guildId: string;
  readonly totalMessages: number;
  readonly uniqueAuthors: number;
  readonly earliestAtMs: number;
  readonly latestAtMs: number;
  readonly topChannelsAllTime: readonly ChannelActivityBucket[];
  readonly topChannelsLast30d: readonly ChannelActivityBucket[];
}

export interface PublicHistoryCoverageBucket {
  readonly startMs: number;
  readonly endMs: number;
  readonly messageCount: number;
  readonly uniqueAuthors: number;
}

/** Aggregate coverage for every nonbot, undeleted message in public channels. */
export interface PublicHistoryCoverage {
  readonly messageCount: number;
  readonly uniqueAuthors: number;
  readonly earliestAtMs: number | null;
  readonly latestAtMs: number | null;
  /** Chronological, contiguous buckets covering the complete history, capped at 120. */
  readonly buckets: readonly PublicHistoryCoverageBucket[];
}

export interface HistoricalStratumSample {
  readonly epochIndex: number;
  readonly totalEpochs: number;
  readonly startMs: number;
  readonly endMs: number;
  readonly messageCountInEpoch: number;
  readonly uniqueAuthorsInEpoch: number;
  readonly sampledMessages: readonly ArchivedPublicMessage[];
}

export interface AuthorPublicMessageSample {
  readonly authorId: string;
  readonly totalMessages: number;
  readonly latestAtMs: number;
  readonly messages: readonly ArchivedPublicMessage[];
}

export interface ActivePublicAuthorSummary {
  readonly authorId: string;
  readonly messageCount: number;
  readonly latestAtMs: number;
}

export interface PublicSearch {
  readonly query?: string;
  readonly channelId?: string;
  readonly authorId?: string;
  readonly replyToMessageId?: string;
  readonly sinceMs?: number;
  readonly untilMs?: number;
  readonly before?: { readonly createdAtMs: number; readonly messageId: string };
  readonly limit: number;
}

export interface PublicSearchPage {
  readonly messages: readonly ArchivedPublicMessage[];
  readonly nextBefore: PublicSearch['before'] | null;
}

export interface ArchiveLawApi {
  /** Current public evidence, newest first. An unavailable archive must not appear to be an empty search. */
  searchPublicEvidence?(guildId: string, options: PublicSearch): PublicSearchPage;
  getArchiveDbPath(): string;
  /** Chronological iterator over nonempty human-authored messages currently public in this guild. */
  streamPublicMemory?(guildId: string, options: { readonly sinceMs: number; readonly untilMs: number }): Iterable<ArchivedPublicMessage>;
  /** Batch re-read of the requesting member's assessment evidence, in current public scope. */
  getAssessmentOriginals?(guildId: string, userId: string, ids: readonly string[], asOfMs?: number): ArchivedPublicMessage[];
  /** null means the archive or required schema/ACL evidence is unavailable; zero counts mean readable empty history. */
  getPublicHistoryCoverage?(guildId: string): PublicHistoryCoverage | null;
  getRecentPublicMessages(
    guildId: string,
    options?: { readonly sinceMs?: number; readonly limit?: number; readonly excludeBots?: boolean },
  ): ArchivedPublicMessage[];
  /** Exact, live-public anchor neighborhood; empty when the anchor is unavailable. */
  getPublicMessagesAround?(
    guildId: string,
    messageId: string,
    options?: { readonly before?: number; readonly after?: number; readonly includeReplyParent?: boolean; readonly excludeBots?: boolean },
  ): ArchivedPublicMessage[];
  /** Chronological public-message page. `afterId` is an exclusive (created_at,id) cursor. */
  getPublicMessagesAfter?(
    guildId: string,
    options: { readonly sinceMs: number; readonly afterId?: string; readonly untilMs?: number; readonly limit: number; readonly excludeBots: boolean },
  ): ArchivedPublicMessage[];
  getMessagesInWindow(
    guildId: string,
    startMs: number,
    endMs: number,
    options?: { readonly limit?: number; readonly excludeBots?: boolean },
  ): ArchivedPublicMessage[];
  searchPublicMessages(guildId: string, keyword: string, limit?: number): ArchivedPublicMessage[];
  getChannelActivity(guildId: string, sinceMs: number, limit?: number): ChannelActivityBucket[];
  getArchiveAtlas(guildId: string, nowMs?: number): ArchiveAtlas;
  sampleHistoricalStrata(
    guildId: string,
    options?: { readonly epochCount?: number; readonly samplesPerEpoch?: number; readonly epochIndex?: number },
  ): HistoricalStratumSample[];
  listActivePublicAuthors?(
    guildId: string,
    options: { readonly sinceMs: number; readonly minMessages?: number; readonly maxAuthors?: number | 'all' },
  ): ActivePublicAuthorSummary[];
  countAuthorPublicMessagesSince?(guildId: string, authorId: string, sinceMs: number): number;
  sampleActiveAuthorMessages?(
    guildId: string,
    options?: {
      readonly sinceMs?: number;
      readonly minMessages?: number;
      readonly maxAuthors?: number;
      readonly samplesPerAuthor?: number;
      readonly excludeAuthorIds?: readonly string[];
    },
  ): AuthorPublicMessageSample[];
  getAuthorPublicMessages?(guildId: string, authorId: string, limit?: number, sinceMs?: number): ArchivedPublicMessage[];
  /** Deep stratified + substantive + recent public history sample for rich initial citizen context synthesis. */
  sampleAuthorDeepHistory?(
    guildId: string,
    authorId: string,
    options?: { readonly maxMessages?: number },
  ): ArchivedPublicMessage[];
  /** Live list of public text channel IDs visible to `@everyone` (empty when Discord client is offline). */
  listPublicChannelIds?(guildId: string): string[];
}

export interface ArchivedPublicMessage {
  readonly id: string;
  readonly guildId: string;
  readonly channelId: string;
  readonly authorId: string;
  readonly content: string;
  readonly createdAtMs: number;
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

export interface ArchiveLawApi {
  getArchiveDbPath(): string;
  getRecentPublicMessages(
    guildId: string,
    options?: { readonly sinceMs?: number; readonly limit?: number; readonly excludeBots?: boolean },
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
    options: { readonly sinceMs: number; readonly minMessages?: number; readonly maxAuthors?: number },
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

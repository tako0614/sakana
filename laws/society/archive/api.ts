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

export interface ArchiveLawApi {
  getArchiveDbPath(): string;
  getRecentPublicMessages(
    guildId: string,
    options?: { readonly sinceMs?: number; readonly limit?: number; readonly excludeBots?: boolean },
  ): ArchivedPublicMessage[];
  searchPublicMessages(guildId: string, keyword: string, limit?: number): ArchivedPublicMessage[];
  getChannelActivity(guildId: string, sinceMs: number, limit?: number): ChannelActivityBucket[];
}

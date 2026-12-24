export interface XpLeaderboardEntry {
  readonly userId: string;
  readonly xp: number;
}

export interface CommunityLifePolicy {
  readonly textXpCooldownMs: number;
  readonly textXpMin: number;
  readonly textXpMax: number;
  readonly voiceXpMinPerMin: number;
  readonly voiceXpMaxPerMin: number;
  readonly welcomeGuildId: string;
  readonly welcomeChannelId: string;
  readonly welcomeIntroChannelUrl: string;
  readonly welcomeMessage: string;
  readonly ossTargetUsername: string;
  readonly ossTriggerText: string;
  readonly ossResponseText: string;
}

export interface CommunityLifeLawApi {
  getPolicy(): CommunityLifePolicy;
  getTopXp(guildId: string, type: 'text' | 'voice', period: 'day' | 'week' | 'month' | 'all', limit?: number): XpLeaderboardEntry[];
}

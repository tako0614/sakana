export function articleRecallConfigured(guildId: string): boolean {
  return Boolean(process.env.MEMORY_ARTICLE_TREE_DB_PATH?.trim()
    && process.env.MEMORY_ARTICLE_TREE_GUILD_ID?.trim() === guildId);
}

export function legacyMemoryEnabled(): boolean {
  return process.env.MEMORY_V3_ONLY !== '1';
}

export function articleBuilderPath(): string {
  return process.env.MEMORY_ARTICLE_TREE_BUILD_DB_PATH?.trim() || process.env.MEMORY_ARTICLE_TREE_DB_PATH?.trim() || '';
}

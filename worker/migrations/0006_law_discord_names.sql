-- Display metadata only. Never rewrite a statute or its content hash.
CREATE TABLE IF NOT EXISTS law_discord_names (
  guild_id TEXT PRIMARY KEY,
  names_json TEXT NOT NULL,
  synced_at INTEGER NOT NULL
);

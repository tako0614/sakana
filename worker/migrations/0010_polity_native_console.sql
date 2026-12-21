-- Polity OS Native Console tables: 2B live code snapshot (`constitution/**` & `laws/**` only) + per-citizen private eval feedback

CREATE TABLE IF NOT EXISTS polity_code_files (
  guild_id TEXT NOT NULL,
  path TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  tier TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  content TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (guild_id, path)
);
CREATE INDEX IF NOT EXISTS idx_polity_code_files_guild_tier ON polity_code_files(guild_id, tier, path);

CREATE TABLE IF NOT EXISTS polity_proposal_citizen_evals (
  guild_id TEXT NOT NULL,
  proposal_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  score INTEGER NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  overridden_by_human INTEGER NOT NULL DEFAULT 0,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (guild_id, proposal_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_polity_citizen_evals_user ON polity_proposal_citizen_evals(guild_id, user_id, updated_at_ms);

-- Structured Governance Reference Documents (Whitepaper Charter, Topic Dossiers, Anonymized Precedents)
-- Strictly de-identified, non-verbatim institutional documents (APPI & Copyright Art. 30-4 compliant).

CREATE TABLE IF NOT EXISTS governance_charters (
  guild_id TEXT PRIMARY KEY,
  version INTEGER NOT NULL DEFAULT 1,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS governance_dossiers (
  guild_id TEXT NOT NULL,
  topic_key TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  background TEXT NOT NULL,
  pro_points_json TEXT NOT NULL DEFAULT '[]',
  con_points_json TEXT NOT NULL DEFAULT '[]',
  history_json TEXT NOT NULL DEFAULT '[]',
  assessment TEXT NOT NULL DEFAULT '',
  observation_count INTEGER NOT NULL DEFAULT 1,
  content_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (guild_id, topic_key)
);
CREATE INDEX IF NOT EXISTS idx_gov_dossiers_guild_status ON governance_dossiers(guild_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS governance_precedents (
  guild_id TEXT NOT NULL,
  precedent_id INTEGER NOT NULL,
  statute_id INTEGER,
  case_id INTEGER,
  title TEXT NOT NULL,
  outcome TEXT NOT NULL,
  violation_pattern TEXT NOT NULL,
  protected_boundary TEXT NOT NULL,
  takeaway TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (guild_id, precedent_id)
);
CREATE INDEX IF NOT EXISTS idx_gov_precedents_guild ON governance_precedents(guild_id, statute_id, created_at DESC);

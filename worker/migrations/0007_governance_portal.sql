-- Unified Governance Portal tables for sakana.takos.jp (bills & judicial cases)
-- Stores only public, anonymized governance records (no private user IDs or PII).

CREATE TABLE IF NOT EXISTS governance_bills (
  guild_id TEXT NOT NULL,
  bill_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  target_statute_id INTEGER,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  rationale TEXT NOT NULL,
  status TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  spec_json TEXT,
  rendered_text TEXT,
  reviews_json TEXT NOT NULL DEFAULT '[]',
  thread_id TEXT,
  ballot_message_id TEXT,
  deliberation_ends_at INTEGER,
  ballot_ends_at INTEGER,
  roster_count INTEGER NOT NULL DEFAULT 0,
  approvals INTEGER NOT NULL DEFAULT 0,
  vetoes INTEGER NOT NULL DEFAULT 0,
  enacted_statute_id INTEGER,
  content_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (guild_id, bill_id)
);
CREATE INDEX IF NOT EXISTS idx_gov_bills_guild_status ON governance_bills(guild_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS governance_cases (
  guild_id TEXT NOT NULL,
  case_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  statute_id INTEGER,
  statute_title TEXT,
  summary TEXT NOT NULL,
  chosen_sanction_json TEXT,
  verdicts_json TEXT NOT NULL DEFAULT '[]',
  thread_id TEXT,
  stage_ends_at INTEGER,
  finalized_at INTEGER,
  content_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (guild_id, case_id)
);
CREATE INDEX IF NOT EXISTS idx_gov_cases_guild_status ON governance_cases(guild_id, status, updated_at DESC);

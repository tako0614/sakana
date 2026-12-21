-- Autonomous Governance tables: Executive Agent activity feed & Community Polls

CREATE TABLE IF NOT EXISTS polity_executive_runs (
  guild_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  trigger_id TEXT NOT NULL,
  trigger_reason TEXT NOT NULL,
  status TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  actions_json TEXT NOT NULL DEFAULT '[]',
  initiated_proposal_id TEXT,
  started_at_ms INTEGER NOT NULL,
  finished_at_ms INTEGER,
  PRIMARY KEY (guild_id, run_id)
);
CREATE INDEX IF NOT EXISTS idx_polity_exec_runs_guild ON polity_executive_runs(guild_id, started_at_ms);

CREATE TABLE IF NOT EXISTS polity_community_polls (
  guild_id TEXT NOT NULL,
  poll_id TEXT NOT NULL,
  channel_id TEXT,
  message_id TEXT,
  question TEXT NOT NULL,
  options_json TEXT NOT NULL,
  tally_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'open',
  created_by TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  closes_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (guild_id, poll_id)
);
CREATE INDEX IF NOT EXISTS idx_polity_polls_guild ON polity_community_polls(guild_id, status, created_at_ms);

CREATE TABLE IF NOT EXISTS polity_community_poll_votes (
  guild_id TEXT NOT NULL,
  poll_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  option_index INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (guild_id, poll_id, user_id)
);

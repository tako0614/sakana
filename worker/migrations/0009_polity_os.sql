-- Polity OS Web Portal tables (Context Democracy C(u), Git Diff Proposals, Chronicles, Audit Chain, Signed Web Actions)

CREATE TABLE IF NOT EXISTS polity_proposals (
  guild_id TEXT NOT NULL,
  proposal_id TEXT NOT NULL,
  tier TEXT NOT NULL,
  status TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  base_commit TEXT NOT NULL,
  candidate_commit TEXT,
  diff_text TEXT NOT NULL DEFAULT '',
  changed_files_json TEXT NOT NULL DEFAULT '[]',
  test_passed INTEGER NOT NULL DEFAULT 0,
  test_summary TEXT NOT NULL DEFAULT '',
  court_approved INTEGER NOT NULL DEFAULT 0,
  court_notes TEXT NOT NULL DEFAULT '',
  social_score_json TEXT NOT NULL DEFAULT '{}',
  tally_json TEXT NOT NULL DEFAULT '{}',
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (guild_id, proposal_id)
);

CREATE TABLE IF NOT EXISTS polity_chronicles (
  guild_id TEXT NOT NULL,
  doc_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  content_md TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (guild_id, doc_key)
);

CREATE TABLE IF NOT EXISTS polity_audit_chain (
  seq INTEGER NOT NULL,
  guild_id TEXT,
  created_at_ms INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  old_commit TEXT,
  new_commit TEXT,
  payload_json TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  entry_hash TEXT PRIMARY KEY
);

CREATE TABLE IF NOT EXISTS polity_citizen_contexts (
  guild_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  human_text TEXT NOT NULL DEFAULT '',
  auto_draft TEXT NOT NULL DEFAULT '',
  max_chars INTEGER NOT NULL DEFAULT 2000,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (guild_id, user_id)
);

CREATE TABLE IF NOT EXISTS polity_signed_web_actions (
  action_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  guild_id TEXT NOT NULL,
  actor_user_id TEXT NOT NULL,
  actor_role_ids_json TEXT NOT NULL,
  target_id TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'web_oauth',
  timestamp_ms INTEGER NOT NULL,
  data_json TEXT NOT NULL,
  signature TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_polity_web_actions_guild_ts ON polity_signed_web_actions(guild_id, timestamp_ms);

CREATE TABLE IF NOT EXISTS polity_meta (
  guild_id TEXT NOT NULL,
  meta_key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (guild_id, meta_key)
);

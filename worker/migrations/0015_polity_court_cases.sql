-- Court (裁判所) private police cases & sanctions sync table.
-- Individual rows are NEVER publicly listed; only queried for `target_user_id = session.uid`,
-- while public Court transparency reads ONLY aggregate counts grouped by (rule_id, status).
CREATE TABLE IF NOT EXISTS polity_police_cases (
  guild_id TEXT NOT NULL,
  case_id TEXT NOT NULL,
  rule_id TEXT NOT NULL,
  target_user_id TEXT NOT NULL,
  status TEXT NOT NULL,
  severity TEXT NOT NULL,
  evidence_summary TEXT NOT NULL DEFAULT '',
  defense_text TEXT,
  verdict_reason TEXT NOT NULL DEFAULT '',
  active_sanction_summary TEXT NOT NULL DEFAULT '',
  active_sanction_expires_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (guild_id, case_id)
);

CREATE INDEX IF NOT EXISTS idx_polity_police_cases_user
  ON polity_police_cases(guild_id, target_user_id, created_at_ms DESC);

CREATE INDEX IF NOT EXISTS idx_polity_police_cases_stats
  ON polity_police_cases(guild_id, rule_id, status);

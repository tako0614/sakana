-- Web UI Craft & Git-Native Law Portal Migration (`0016_polity_web_craft.sql`).
-- Adds proposal deadlines & Discord thread links, Git commit history/diffs,
-- public citizen constitutional petitions, police case court thread links,
-- and active-voter eligibility metadata for Context Democracy.

ALTER TABLE polity_proposals ADD COLUMN window_ends_at_ms INTEGER;
ALTER TABLE polity_proposals ADD COLUMN discord_links_json TEXT NOT NULL DEFAULT '{}';

ALTER TABLE polity_police_cases ADD COLUMN court_thread_url TEXT;

ALTER TABLE polity_citizen_contexts ADD COLUMN is_active_voter INTEGER NOT NULL DEFAULT 1;
ALTER TABLE polity_citizen_contexts ADD COLUMN active_voter_reason TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS polity_git_commits (
  guild_id TEXT NOT NULL,
  sha TEXT NOT NULL,
  parent_sha TEXT,
  tag_name TEXT,
  subject TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  author_name TEXT NOT NULL DEFAULT '',
  committed_at_ms INTEGER NOT NULL,
  files_json TEXT NOT NULL DEFAULT '[]',
  diff_text TEXT NOT NULL DEFAULT '',
  proposal_id TEXT,
  PRIMARY KEY (guild_id, sha)
);

CREATE INDEX IF NOT EXISTS idx_polity_git_commits_guild_time
  ON polity_git_commits(guild_id, committed_at_ms DESC);

CREATE TABLE IF NOT EXISTS polity_court_petitions (
  guild_id TEXT NOT NULL,
  petition_id TEXT NOT NULL,
  petitioner_user_id TEXT NOT NULL,
  subject TEXT NOT NULL,
  reason TEXT NOT NULL,
  verdict TEXT NOT NULL,
  tag_name TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  remediation_paths_json TEXT NOT NULL DEFAULT '[]',
  remediation_pending INTEGER NOT NULL DEFAULT 0,
  thread_url TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (guild_id, petition_id)
);

CREATE INDEX IF NOT EXISTS idx_polity_court_petitions_guild_time
  ON polity_court_petitions(guild_id, created_at_ms DESC);

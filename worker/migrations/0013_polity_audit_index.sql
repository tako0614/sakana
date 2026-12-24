-- Optimize guild-scoped and paginated audit chain queries & enforce unique sequence numbers.
CREATE UNIQUE INDEX IF NOT EXISTS idx_polity_audit_seq ON polity_audit_chain(seq);
CREATE INDEX IF NOT EXISTS idx_polity_audit_guild_seq ON polity_audit_chain(guild_id, seq);

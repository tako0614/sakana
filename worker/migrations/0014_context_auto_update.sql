-- Hybrid Context Democracy: persist effective_text and per-user auto_update_enabled toggle
-- so citizens can combine manual editing with ongoing public-speech auto-updates (equal 1.0 weight).
ALTER TABLE polity_citizen_contexts ADD COLUMN effective_text TEXT NOT NULL DEFAULT '';
ALTER TABLE polity_citizen_contexts ADD COLUMN auto_update_enabled INTEGER NOT NULL DEFAULT 1;

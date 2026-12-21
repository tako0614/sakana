-- Add Observer Veto tally to polity_executive_runs (pure Veto Brake, no community polls)
ALTER TABLE polity_executive_runs ADD COLUMN veto_tally_json TEXT NOT NULL DEFAULT '{"approve":0,"reject":0}';

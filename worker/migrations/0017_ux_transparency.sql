-- UX & Transparency Overhaul (`0017_ux_transparency.sql`)
-- 1. Persist Jev ballot relevance weight (`weight`, 0..1) per citizen evaluation so low-relevance
--    votes (`w < 0.20`) render clearly as `関連薄` instead of misleading green `賛成`.
-- 2. Persist pre-trial defense deadline (`defense_deadline_ms`) on police cases so Web `/court`
--    renders accurate live countdowns before default trials.

ALTER TABLE polity_proposal_citizen_evals ADD COLUMN weight REAL;
ALTER TABLE polity_police_cases ADD COLUMN defense_deadline_ms INTEGER;

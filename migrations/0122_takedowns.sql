-- Takedowns and unlisting (owner decisions 2026-12-13).
-- A game taken offline that players have bought stops being sold, but its buyers keep playing it: its live Worker stays
-- and only owners may start it (owners_only, meaningful only while status = 'offline').
ALTER TABLE projects ADD COLUMN owners_only INTEGER NOT NULL DEFAULT 0;
-- A removal for infringing, illegal or fraudulent content refunds the buyers of the last 60 days: purchases made at or
-- after this time (NULL: every purchase, as before).
ALTER TABLE projects ADD COLUMN removal_refund_since INTEGER;
-- A game taken offline for a minor, fixable violation: this version and older ones never go live again; a fixed, newer
-- version can.
ALTER TABLE projects ADD COLUMN violation_version INTEGER;

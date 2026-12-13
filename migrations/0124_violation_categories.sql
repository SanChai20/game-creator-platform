-- Violation categories (owner decision 2026-12-13, src/takedown.ts VIOLATIONS): what a takedown was for and when, so the
-- refund job charges the creator the payment fees the refunds do not get back.
ALTER TABLE projects ADD COLUMN takedown_category TEXT;
ALTER TABLE projects ADD COLUMN takedown_at INTEGER;

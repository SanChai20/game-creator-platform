-- A first violation holds only what is left of each sale (owner decision 2026-12-13): the part of a held sale's share
-- that was already withdrawn stays counted as paid from it, so the hold does not press on the creator's other earnings.
-- Set with the hold (src/earnings.ts holdSale); only counts while the hold is active.
ALTER TABLE purchases ADD COLUMN hold_free_pence INTEGER NOT NULL DEFAULT 0;
ALTER TABLE skill_purchases ADD COLUMN hold_free_pence INTEGER NOT NULL DEFAULT 0;

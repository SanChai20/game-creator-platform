-- Daily payment check (2026-12-13) and audit R17 re-review: whether the page showing the game said goodbye. The page's
-- last check-in (pagehide, or leaving the game) carries final: true and sets closed = 1. A session that just stopped
-- reporting (both the page's check-ins and the game's heartbeats blocked) has an unknown tail, so a refund that its
-- length could decide goes to a person instead of being automatic (src/refunds.ts).
ALTER TABLE plays ADD COLUMN closed INTEGER NOT NULL DEFAULT 0;

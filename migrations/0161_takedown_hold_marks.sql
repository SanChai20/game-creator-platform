-- What a takedown's hold on a sale remembers (src/risk-admin.ts holdGameEarnings, src/earnings.ts releaseTakedownHold).
-- hold_in_window: 1 when the sale was inside the refund window of the takedown that held it. A later takedown's release
--   (its own, later window) never gives such a sale back: it was due a refund that has not happened (set aside for an
--   admin, an open dispute), so it stays held (GitHub #678a).
-- hold_penalty: 1 when that takedown followed a confirmed risk finding. Releasing the sale keeps 20% of the released
--   creator share as a penalty (owner decision, sanchai 2026-12-21; creator_ledger kind 'risk_penalty').
-- projects.takedown_finding: the confirmed risk finding behind the current takedown (NULL for a direct admin takedown),
--   so a hold finished later by the scheduled job (finishTakedownHolds) marks its sales the same way.
ALTER TABLE purchases ADD COLUMN hold_in_window INTEGER;
ALTER TABLE purchases ADD COLUMN hold_penalty INTEGER NOT NULL DEFAULT 0;
ALTER TABLE projects ADD COLUMN takedown_finding TEXT;

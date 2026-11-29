-- Fixes from the audit of 2026-11-29 (each line names its finding).

-- H3: a second payment given back at once is marked, so the refund rules never read it as "this buyer refunded before".
ALTER TABLE purchases ADD COLUMN duplicate INTEGER NOT NULL DEFAULT 0;
UPDATE purchases SET duplicate = 1
  WHERE status = 'refunded' AND provider = 'stripe' AND fee_cents = 0 AND net_cents = 0 AND price_cents > 0
    AND refunded_at IS NOT NULL AND ABS(refunded_at - created_at) < 60000;

-- H6: a game the platform removed refunds its buyers (1 while refunds are still being made by the scheduled job).
ALTER TABLE projects ADD COLUMN removal_refunds INTEGER NOT NULL DEFAULT 0;

-- M1: a discount code's use is held for the buyer while their checkout is open, so a code with max_uses N is never paid
-- for more than N times.
CREATE TABLE IF NOT EXISTS coupon_holds (
  coupon_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (coupon_id, user_id)
) WITHOUT ROWID;

-- M6: when a pending Stripe withdrawal was last tried, so retries go to the longest untried first.
ALTER TABLE withdrawals ADD COLUMN tried_at INTEGER;

-- M11: a match from a private lobby or a code (friends who chose each other) is played for fun, never rated.
ALTER TABLE matches ADD COLUMN lobby INTEGER NOT NULL DEFAULT 0;

-- M7: every admin change, on record.
CREATE TABLE IF NOT EXISTS admin_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_id TEXT NOT NULL,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  body TEXT,                                     -- the request body, at most 4000 characters
  status INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS admin_log_admin ON admin_log(admin_id, id);

-- D4: a game lists the player's friends only after the player shared them with that game.
CREATE TABLE IF NOT EXISTS friend_shares (
  user_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, project_id)
) WITHOUT ROWID;

-- Cash moving between Stripe and Wise (2026-12-12 payments review, W10). A Stripe payout that was paid is cash in transit
-- until the matching credit arrives on the Wise GBP balance; a dispute fee is a provider expense.
CREATE TABLE stripe_payouts (
  id TEXT PRIMARY KEY,                       -- po_...
  amount INTEGER NOT NULL,                   -- pence
  currency TEXT NOT NULL,
  status TEXT NOT NULL,                      -- paid | failed | arrived
  paid_at INTEGER NOT NULL,                  -- when payout.paid was handled
  arrival_date INTEGER,                      -- Stripe's expected arrival (ms)
  arrived_at INTEGER,
  wise_credit TEXT,                          -- the wise_credits row it was matched to
  alerted_at INTEGER                         -- an admin was told it has not arrived
);
CREATE INDEX stripe_payouts_open ON stripe_payouts(status, amount);
CREATE TABLE wise_credits (
  id TEXT PRIMARY KEY,                       -- the webhook delivery id
  amount INTEGER NOT NULL,                   -- pence
  currency TEXT NOT NULL,
  occurred_at TEXT,
  channel TEXT,
  reference TEXT,
  settlement INTEGER NOT NULL DEFAULT 1,     -- 0: one of the platform's own transfers coming back (never matched)
  payout_id TEXT,                            -- the Stripe payout it was matched to, if any
  received_at INTEGER NOT NULL
);

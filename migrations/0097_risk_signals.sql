-- Sale risk checks look for abnormal patterns instead of counting sales (src/earnings.ts). A failed card payment is kept
-- against the buyer of its order, so card testing (many cards or failed payments from one buyer) can be told apart from
-- a game that simply sells well.
CREATE TABLE payment_failures (
  id TEXT PRIMARY KEY,              -- the Stripe event id: one row per failed attempt
  buyer_id TEXT NOT NULL,           -- the order's buyer (the payer of a gift)
  order_id TEXT NOT NULL,
  payment_intent TEXT NOT NULL,
  card_fp TEXT,                     -- the card's fingerprint, when Stripe gave one
  code TEXT,                        -- Stripe's decline or error code
  created_at INTEGER NOT NULL
);
CREATE INDEX payment_failures_buyer ON payment_failures(buyer_id, created_at);

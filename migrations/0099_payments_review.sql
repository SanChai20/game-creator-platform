-- Fixes from the 2026-12-12 payments review (docs/payments-gbp.md, payments v7.5 §6, §7, §9).

-- What had been refunded on a sale when its dispute or inquiry opened. A refund that succeeds while the dispute is open
-- (an inquiry stays refundable) is recorded on the sale without taking the creator's share again, because the dispute
-- already holds all of it. When the dispute closes in the seller's favour, only what was not refunded meanwhile comes back.
ALTER TABLE purchases ADD COLUMN dispute_refunded_cents INTEGER;
ALTER TABLE skill_purchases ADD COLUMN dispute_refunded_cents INTEGER;
-- The disputed amount Stripe reported (in the dispute's currency), kept as evidence; a partial dispute is sent to an admin.
ALTER TABLE purchases ADD COLUMN dispute_amount INTEGER;
ALTER TABLE skill_purchases ADD COLUMN dispute_amount INTEGER;

-- Every Stripe event, stored before it is worked on (a durable inbox, v7.5 §9). An event that failed is retried by the
-- scheduled job, read back from Stripe by its id; a duplicate delivery of a processed event does nothing.
CREATE TABLE IF NOT EXISTS stripe_events (
  id TEXT PRIMARY KEY,                      -- evt_…
  type TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  processed_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT
);
CREATE INDEX IF NOT EXISTS stripe_events_open ON stripe_events(received_at) WHERE processed_at IS NULL;

-- Sent and delivered withdrawals are looked at again on a decaying schedule (hourly for 3 days, daily to 30 days, then
-- no more), so a bounce-back is seen without polling every old transfer on every run.
ALTER TABLE payouts ADD COLUMN next_check_at INTEGER;
-- What Wise actually gave back for a returned transfer (GBP pence), from its transfers#refund event; a shortfall (bank
-- fees on a bounce-back) is the creator's (the owner's decision, 2026-12-12).
ALTER TABLE payouts ADD COLUMN returned_pence INTEGER;
ALTER TABLE wise_events ADD COLUMN event_type TEXT;
ALTER TABLE wise_events ADD COLUMN refund_amount INTEGER;
ALTER TABLE wise_events ADD COLUMN refund_currency TEXT;

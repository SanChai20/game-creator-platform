-- Money safety fixes from the 2026-12-11 payments check (payments v7.5 §6, §7).

-- One holder at a time for jobs that move money (the payout run, removal refunds): a lease that expires, so a Worker
-- killed mid-run never blocks the next one for longer than the lease.
CREATE TABLE IF NOT EXISTS job_locks (
  name TEXT PRIMARY KEY,
  holder TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

-- A Stripe refund's amount is in the charge's own currency (the buyer's currency under Adaptive Pricing, for example
-- USD cents for a £10 game paid as $12.70). The currency is kept with it, so every comparison is in one currency.
ALTER TABLE stripe_refunds ADD COLUMN currency TEXT;
-- the GBP Stripe actually took for a refund in another currency, and the exchange difference booked as a platform expense
ALTER TABLE stripe_refunds ADD COLUMN gbp_debit INTEGER;
ALTER TABLE stripe_refunds ADD COLUMN fx_cents INTEGER;

-- Each attempt at a refund has its own Stripe idempotency key (refund:<purchase>:<attempt>), so trying again after a
-- failure makes a new refund instead of replaying the first answer. The attempt is claimed before Stripe is called.
ALTER TABLE refund_requests ADD COLUMN refund_attempts INTEGER NOT NULL DEFAULT 0;

-- A Wise webhook that arrives while a payout run holds the queue waits here and is followed by the run (one consumer).
ALTER TABLE wise_events ADD COLUMN processed_at INTEGER;
UPDATE wise_events SET processed_at = received_at;

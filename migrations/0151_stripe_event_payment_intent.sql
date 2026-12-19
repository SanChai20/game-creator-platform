-- The payment an inboxed Stripe event is about (review 2026-12-19): a dispute or early fraud warning that arrived before
-- its Checkout was recorded waits in the inbox, and confirming that Checkout replays only the events of its own payment,
-- found by this column, instead of reading back every recent unprocessed event from Stripe.
ALTER TABLE stripe_events ADD COLUMN payment_intent TEXT;
CREATE INDEX IF NOT EXISTS stripe_events_pi ON stripe_events(payment_intent) WHERE payment_intent IS NOT NULL AND processed_at IS NULL;

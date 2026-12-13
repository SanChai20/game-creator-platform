-- A violation takedown's hold of the game's earnings, done or not yet (review v1 P1-19): until the hold has run, the
-- game's sales do not count towards any withdrawal, so a takedown whose hold failed half way cannot be paid out.
ALTER TABLE projects ADD COLUMN takedown_held_at INTEGER;
UPDATE projects SET takedown_held_at = COALESCE(takedown_at, 0) WHERE takedown_category IS NOT NULL;

-- A stored Stripe event the payment service could not answer for waits its own, growing time before it is read again
-- (review v1 P1-23), instead of being first in line on every run.
ALTER TABLE stripe_events ADD COLUMN retry_at INTEGER;
ALTER TABLE stripe_events ADD COLUMN unknown_tries INTEGER NOT NULL DEFAULT 0;

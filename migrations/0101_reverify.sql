-- 2026-12-12 re-verification follow-ups.
-- N1: a Stripe event that keeps failing is given up after a few attempts (one admin alert) instead of blocking the rest.
ALTER TABLE stripe_events ADD COLUMN failed_at INTEGER;
-- N2: the transfer purpose (and other select fields) declared to Wise for a payout, for audit.
ALTER TABLE payouts ADD COLUMN transfer_details TEXT;
-- N4/N9: the hold reason an admin was last told about, so a payout held on every run is reported once.
ALTER TABLE payouts ADD COLUMN alerted_reason TEXT;

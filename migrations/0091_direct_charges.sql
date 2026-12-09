-- Creators sell directly (docs/stripe.md). Paid games, gifts and build skills are Stripe direct charges on the creator's
-- own connected account (Accounts v2, Express Dashboard, Stripe collects its fees from the creator and carries negative
-- balances under Managed Risk); HearthCade takes its cut as an application fee. The platform no longer holds creators'
-- money, so the ledger, withdrawals, transfer retries and payout jobs go. Creator licenses are still sold by the platform.
-- There were no real creators with earnings when this ran, so nothing is carried over.

-- Which Stripe account each Checkout Session was created on: NULL for the platform's own (creator licenses), acct_… for
-- a creator's. The return from Checkout (/billing/confirm) finds the session through this, never through the browser.
CREATE TABLE checkout_sessions (
  id TEXT PRIMARY KEY,                          -- cs_…
  stripe_account TEXT,                          -- NULL: the platform; acct_…: the creator who sells
  user_id TEXT NOT NULL,                        -- the buyer (or the payer of a gift)
  kind TEXT NOT NULL,                           -- creator_fee | game | gift | skill
  consent_at INTEGER,                           -- when the buyer asked for immediate access (EU/UK withdrawal waiver)
  created_at INTEGER NOT NULL
);
CREATE INDEX checkout_sessions_created ON checkout_sessions(created_at);

-- The account a sale was paid to, so a refund goes to the same account even if the creator later changes theirs.
-- NULL on sales made before this (they were paid to the platform, and are refunded from it).
ALTER TABLE purchases ADD COLUMN stripe_account TEXT;
ALTER TABLE skill_purchases ADD COLUMN stripe_account TEXT;
CREATE INDEX purchases_stripe_account ON purchases(stripe_account) WHERE stripe_account IS NOT NULL;
CREATE INDEX skill_purchases_stripe_account ON skill_purchases(stripe_account) WHERE stripe_account IS NOT NULL;
-- Stripe now takes its processing fee from the creator's own account: fee_cents is the platform's cut alone.
UPDATE purchases SET fee_cents = fee_cents - processing_cents, net_cents = net_cents + processing_cents WHERE processing_cents > 0;
UPDATE skill_purchases SET fee_cents = fee_cents - processing_cents, net_cents = net_cents + processing_cents WHERE processing_cents > 0;
ALTER TABLE purchases DROP COLUMN processing_cents;
ALTER TABLE skill_purchases DROP COLUMN processing_cents;

-- A refund on a creator's account can wait for their balance (pending) and, rarely, fail. Its state follows Stripe's
-- refund.updated and refund.failed events. The platform no longer reverses transfers or bears the creator's fees.
ALTER TABLE refund_requests ADD COLUMN stripe_refund_status TEXT;    -- succeeded | pending | requires_action | failed | canceled
ALTER TABLE refund_requests ADD COLUMN failure_reason TEXT;          -- Stripe's failure_reason when it failed
CREATE INDEX refund_requests_ref ON refund_requests(refund_ref) WHERE refund_ref IS NOT NULL;
ALTER TABLE refund_requests DROP COLUMN stripe_fee_cents;
ALTER TABLE refund_requests DROP COLUMN fee_bearer;
ALTER TABLE refund_requests DROP COLUMN transfer_ref;
ALTER TABLE refund_requests DROP COLUMN transfer_reversal_cents;

-- Money the platform used to hold for creators.
DROP TABLE IF EXISTS ledger;
DROP TABLE IF EXISTS withdrawals;

-- A creator's selling account. The old payout accounts (recipient configuration, platform liable) cannot become selling
-- accounts, because responsibilities are fixed when an account is created: creators set up a new one from Sales.
ALTER TABLE users RENAME COLUMN stripe_payouts_enabled TO stripe_charges_enabled;   -- card_payments is active
ALTER TABLE users RENAME COLUMN payout_country TO stripe_country;
UPDATE users SET stripe_account = NULL, stripe_country = NULL, stripe_charges_enabled = 0 WHERE stripe_account IS NOT NULL;

-- Settings that only made sense while the platform held and paid out creators' money.
DELETE FROM settings WHERE key IN ('auto_payouts', 'withdraw_min_cents', 'platform_payouts', 'platform_payout_reserve_cents',
  'stripe_balance_floor_cents', 'allow_manual_withdrawals', 'sale_processing_percent', 'sale_processing_fixed_cents',
  'refund_fee_bearer', 'earnings_hold_days', 'new_creator_days', 'new_creator_hold_days');
-- Jobs that no longer run (transfer retries, creator payouts, the platform's own payout).
DELETE FROM job_runs WHERE job IN ('transfers', 'payouts', 'platform payout');

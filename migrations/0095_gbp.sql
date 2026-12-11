-- Payments v7.3 (docs/payments-gbp.md): GBP is HearthCade's only business currency. Every *_cents column that holds a
-- price, an order amount, a share, a balance or a withdrawal now holds minor units of the row's own currency, and every
-- new row is GBP pence (£10.00 = 1000). Rows written before this keep their currency ('usd') and their original rules;
-- nothing is relabelled. One platform commission (15% standard, 8% Open Implementation, locked on the order) comes off
-- the discounted pre-tax GBP sale and covers Stripe and Wise fees; nothing else comes off a creator's share.
--
-- There are no real players or creators yet (owner, 2026-12-11), so the payout tables are rebuilt rather than migrated.
-- Every provider record (purchases, payments, refunds, checkout sessions) is kept as it was, marked with its currency.

-- ----- what was there, kept for the record before anything is reset ------------------------------------------------------
CREATE TABLE gbp_cutover_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,             -- setting | project_price
  ref TEXT NOT NULL,              -- the setting key or the project id
  field TEXT NOT NULL,
  old_value TEXT,
  old_currency TEXT NOT NULL DEFAULT 'usd',
  at INTEGER NOT NULL
);
-- Admin-set USD prices and the v5/v6 commission rates: recorded, then removed, so the GBP defaults apply until an admin
-- confirms GBP prices (setting gbp_prices_confirmed). A USD number never becomes the same number of pence.
INSERT INTO gbp_cutover_log (kind, ref, field, old_value, at)
  SELECT 'setting', key, 'value', value, CAST(strftime('%s', 'now') AS INTEGER) * 1000 FROM settings
  WHERE key IN ('license_term_cents', 'license_lifetime_cents', 'game_price_min_cents', 'game_price_max_cents', 'sale_price_min_cents',
    'skill_price_min_cents', 'skill_price_max_cents', 'payout_min_cents', 'platform_fee_percent', 'platform_fee_open_percent', 'skill_fee_percent', 'creator_fee_cents');
DELETE FROM settings WHERE key IN ('license_term_cents', 'license_lifetime_cents', 'game_price_min_cents', 'game_price_max_cents', 'sale_price_min_cents',
  'skill_price_min_cents', 'skill_price_max_cents', 'payout_min_cents', 'platform_fee_percent', 'platform_fee_open_percent', 'skill_fee_percent', 'creator_fee_cents');
-- Creators' USD prices: recorded, then cleared. A game or build skill is sold again once its creator sets a GBP price.
INSERT INTO gbp_cutover_log (kind, ref, field, old_value, at)
  SELECT 'project_price', id, 'price_cents', price_cents, CAST(strftime('%s', 'now') AS INTEGER) * 1000 FROM projects WHERE price_cents > 0;
INSERT INTO gbp_cutover_log (kind, ref, field, old_value, at)
  SELECT 'project_price', id, 'sale_price_cents', sale_price_cents, CAST(strftime('%s', 'now') AS INTEGER) * 1000 FROM projects WHERE sale_price_cents > 0;
INSERT INTO gbp_cutover_log (kind, ref, field, old_value, at)
  SELECT 'project_price', id, 'skill_price_cents', skill_price_cents, CAST(strftime('%s', 'now') AS INTEGER) * 1000 FROM projects WHERE skill_price_cents > 0;
UPDATE projects SET price_cents = 0, sale_price_cents = 0, sale_starts_at = NULL, sale_ends_at = NULL WHERE price_cents > 0 OR sale_price_cents > 0;
UPDATE projects SET skill_price_cents = 0 WHERE skill_price_cents > 0;

-- ----- orders: written before Stripe is called, with everything the sale's books depend on, locked ------------------------
CREATE TABLE orders (
  id TEXT PRIMARY KEY,                      -- ord_…, also the Checkout idempotency key and metadata.order_id
  user_id TEXT NOT NULL,                    -- the buyer (or the payer of a gift)
  kind TEXT NOT NULL,                       -- game | gift | skill | license
  project_id TEXT,                          -- the game (game, gift, skill)
  beneficiary_id TEXT,                      -- who gets it (the friend of a gift; else the buyer)
  owner_id TEXT,                            -- the creator owed a share (NULL for a license)
  currency TEXT NOT NULL DEFAULT 'gbp',
  list_pence INTEGER NOT NULL,              -- the regular price
  amount_pence INTEGER NOT NULL,            -- what the buyer is charged before tax: after sale, coupon or bundle discount
  tax_pence INTEGER NOT NULL DEFAULT 0,     -- transaction tax on the order (outside the split base)
  discount TEXT,                            -- JSON: {sale|coupon|bundle, funded_by: creator|platform}
  creator_discount_pence INTEGER NOT NULL DEFAULT 0,   -- discount the creator funds: lowers the split base
  platform_subsidy_pence INTEGER NOT NULL DEFAULT 0,   -- discount HearthCade funds: the split base keeps it (v7.3 §5)
  commission_bps INTEGER NOT NULL,          -- the platform commission locked for this order
  open_implementation INTEGER NOT NULL DEFAULT 0,
  fee_policy TEXT NOT NULL,                 -- the commission policy version (v7.3)
  platform_pence INTEGER NOT NULL,          -- split of the split base (amount_pence + platform_subsidy_pence): commission
  creator_pence INTEGER NOT NULL,           -- split of the split base: creator earnings
  consent_at INTEGER,                       -- immediate access asked for (EU/UK withdrawal waiver)
  session_id TEXT UNIQUE,                   -- the Stripe Checkout Session
  status TEXT NOT NULL DEFAULT 'open',      -- open | paid | expired | refunded | partially_refunded | disputed
  created_at INTEGER NOT NULL,
  paid_at INTEGER
);
CREATE INDEX orders_user ON orders(user_id, created_at);

ALTER TABLE checkout_sessions ADD COLUMN order_id TEXT;
ALTER TABLE checkout_sessions ADD COLUMN currency TEXT NOT NULL DEFAULT 'usd';

-- ----- sales: currency, locked commission and the buyer's actual payment -------------------------------------------------
ALTER TABLE purchases ADD COLUMN currency TEXT NOT NULL DEFAULT 'usd';
ALTER TABLE purchases ADD COLUMN order_id TEXT;
ALTER TABLE purchases ADD COLUMN commission_bps INTEGER;
ALTER TABLE purchases ADD COLUMN fee_policy TEXT NOT NULL DEFAULT 'v5';
ALTER TABLE purchases ADD COLUMN tax_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE purchases ADD COLUMN presentment_currency TEXT;       -- what Stripe actually charged the buyer (Adaptive Pricing)
ALTER TABLE purchases ADD COLUMN presentment_amount INTEGER;
ALTER TABLE purchases ADD COLUMN refunded_cents INTEGER NOT NULL DEFAULT 0;   -- refunded so far, in the order's currency
ALTER TABLE skill_purchases ADD COLUMN currency TEXT NOT NULL DEFAULT 'usd';
ALTER TABLE skill_purchases ADD COLUMN order_id TEXT;
ALTER TABLE skill_purchases ADD COLUMN commission_bps INTEGER;
ALTER TABLE skill_purchases ADD COLUMN fee_policy TEXT NOT NULL DEFAULT 'v5';
ALTER TABLE skill_purchases ADD COLUMN tax_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE skill_purchases ADD COLUMN presentment_currency TEXT;
ALTER TABLE skill_purchases ADD COLUMN presentment_amount INTEGER;
ALTER TABLE skill_purchases ADD COLUMN refunded_cents INTEGER NOT NULL DEFAULT 0;
-- processing_cents on a v7.3 sale: Stripe's fee in GBP pence, a platform expense only (it never touches net_cents)

-- creator licenses (payments): their currency already has a column; old rows are USD
ALTER TABLE payments ADD COLUMN order_id TEXT;
ALTER TABLE payments ADD COLUMN presentment_currency TEXT;
ALTER TABLE payments ADD COLUMN presentment_amount INTEGER;

ALTER TABLE refund_requests ADD COLUMN currency TEXT NOT NULL DEFAULT 'usd';
-- a refund sent to Stripe that has not succeeded yet keeps the request at 'refunding': the buyer keeps access and the
-- creator's earnings from that sale stay on hold until Stripe says it succeeded (or failed)

-- ----- creator ledger, in GBP --------------------------------------------------------------------------------------------
ALTER TABLE creator_ledger ADD COLUMN currency TEXT NOT NULL DEFAULT 'gbp';
UPDATE creator_ledger SET currency = 'usd';

-- ----- the platform's books: balanced journal entries in GBP, one per (ref, kind) ----------------------------------------
-- account: stripe_clearing | creator_payable | platform_commission | provider_expense | tax_payable | wise_cash |
--          payout_in_transit | withholding | adjustment
CREATE TABLE finance_journal (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entry TEXT NOT NULL,            -- '<ref>:<kind>', the same for every line of one entry
  ref TEXT NOT NULL,              -- pur_… / spur_… / pay_… / po_…
  kind TEXT NOT NULL,             -- sale | refund | partial_refund:<n> | dispute | dispute_won | stripe_fee | payout_reserve | payout_funded | wise_fee | payout_returned
  account TEXT NOT NULL,
  amount INTEGER NOT NULL,        -- debit positive, credit negative; the lines of an entry add up to 0
  currency TEXT NOT NULL DEFAULT 'gbp',
  evidence TEXT,                  -- provider ids (pi_, ch_, txn_, re_, Wise transfer id)
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX finance_journal_line ON finance_journal(entry, account);
CREATE INDEX finance_journal_ref ON finance_journal(ref);

-- ----- creator payout eligibility and recipient (rebuilt: no real creators yet) -----------------------------------------
DROP TABLE payout_profiles;
CREATE TABLE payout_profiles (
  user_id TEXT PRIMARY KEY,
  legal_name TEXT NOT NULL,
  entity TEXT NOT NULL,                     -- individual | company
  country TEXT NOT NULL,                    -- ISO 3166-1 alpha-2, tax residency
  tax_form TEXT NOT NULL,                   -- W-9 | W-8BEN | W-8BEN-E
  currency TEXT NOT NULL,                   -- the currency the creator wants to receive (Wise converts from GBP)
  agreement_version TEXT,                   -- Creator Distribution Agreement + Earnings and Payout Policy version accepted
  agreement_accepted_at INTEGER,
  -- eligibility: one decision used by both phases. 'fixture' is a pre-approved test creator, only in sandbox; 'review' is
  -- a recorded identity, tax and payee review (phase 2). Live payouts accept 'review' only.
  eligibility TEXT NOT NULL DEFAULT 'pending',   -- pending | approved | rejected
  eligibility_source TEXT,                  -- fixture | review
  identity_status TEXT NOT NULL DEFAULT 'pending',
  tax_status TEXT NOT NULL DEFAULT 'pending',
  reviewed_by TEXT,
  reviewed_at INTEGER,
  -- the Wise recipient, bound once eligibility passed
  wise_recipient_id TEXT,
  recipient_currency TEXT,
  recipient_type TEXT,                      -- Wise account type (sort_code, iban, email, alipay…)
  recipient_summary TEXT,                   -- masked, for display
  recipient_verified_at INTEGER,
  recipient_usable_at INTEGER,              -- a changed recipient is used only 48 hours after the change (v7.3 §7)
  submitted_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

DROP TABLE payouts;
CREATE TABLE payouts (
  id TEXT PRIMARY KEY,                      -- po_…
  user_id TEXT NOT NULL,
  amount_pence INTEGER NOT NULL,            -- the GBP the creator asked for (their principal)
  withholding_pence INTEGER NOT NULL DEFAULT 0,  -- tax withheld by law, shown apart
  net_pence INTEGER NOT NULL,               -- GBP sent: amount - withholding
  status TEXT NOT NULL,
  -- quoted: a Wise quote waits for the creator's authorisation
  -- authorized: authorised and reserved; the scheduled job funds it
  -- reauth: a refreshed quote fell outside the authorisation; waits for the creator again (still reserved)
  -- funding: transfer created, funding sent; outcome being confirmed
  -- unknown: a provider call gave no clear answer; resolved by looking the transfer up before anything is retried
  -- sent: Wise has dispatched the transfer
  -- delivered: receipt confirmed
  -- returned | failed | canceled: the amount came back to the creator's available earnings (once)
  -- held: paused by a refund, dispute, missing check or insufficient cash; retried by the job
  recipient_id TEXT NOT NULL,               -- the Wise recipient the payout was authorised for
  target_currency TEXT NOT NULL,
  quote_id TEXT,
  quote_expires_at INTEGER,
  rate REAL,
  wise_fee_pence INTEGER,                   -- Wise's fee, billed to Horylo (never to the creator)
  source_debit_pence INTEGER,               -- the GBP Wise takes from Horylo's balance: net + fee
  target_estimate INTEGER,                  -- estimated receipt, target minor units
  min_receipt INTEGER,                      -- the lowest receipt the creator authorised, target minor units
  customer_transaction_id TEXT UNIQUE,      -- Wise idempotency key, fixed before the transfer is created
  wise_transfer_id TEXT,
  wise_status TEXT,
  target_sent INTEGER,                      -- target amount sent/credited, from Wise
  hold_reason TEXT,
  action_due_at INTEGER,                    -- a step the creator (or Horylo) must take by then, or an unfunded attempt is cancelled
  final INTEGER NOT NULL DEFAULT 0,         -- a final settlement when an account or agreement ends: may be below the minimum
  attempts INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  requested_at INTEGER NOT NULL,
  authorized_at INTEGER,
  funded_at INTEGER,
  sent_at INTEGER,
  delivered_at INTEGER,
  closed_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE INDEX payouts_user ON payouts(user_id, requested_at);
CREATE INDEX payouts_work ON payouts(status, updated_at) WHERE status IN ('authorized', 'funding', 'unknown', 'sent', 'held');

-- Wise webhook deliveries, deduplicated
CREATE TABLE wise_events (
  id TEXT PRIMARY KEY,                      -- the delivery id (X-Delivery-Id) or a hash of the body
  transfer_id TEXT,
  state TEXT,
  received_at INTEGER NOT NULL
);

-- a token written with each change to a sale's refunded amount or status, so every row of the same change is posted once
-- even when a webhook and an admin act at the same moment
ALTER TABLE purchases ADD COLUMN refund_token TEXT;
ALTER TABLE skill_purchases ADD COLUMN refund_token TEXT;
-- one withdrawal in progress per creator at a time
CREATE UNIQUE INDEX payouts_one_open ON payouts(user_id) WHERE status IN ('quoted', 'reauth', 'authorized', 'funding', 'unknown', 'held');

-- Settlement evidence (v7.3 §4): a sale whose Stripe balance transaction did not settle in GBP is investigated before its
-- earnings become available; its ledger credit carries the hold until an admin releases it.
ALTER TABLE purchases ADD COLUMN settlement_issue TEXT;
ALTER TABLE skill_purchases ADD COLUMN settlement_issue TEXT;
ALTER TABLE creator_ledger ADD COLUMN evidence_hold INTEGER NOT NULL DEFAULT 0;
CREATE INDEX payouts_queue ON payouts(requested_at, id) WHERE status IN ('authorized', 'held');

-- Ledger rows are deduplicated by the event that caused them (a sale, a Stripe dispute id, a refunded total, a payout),
-- not by (ref, kind): a sale can be disputed, won, and disputed again, and each of those moves money once.
DROP INDEX IF EXISTS creator_ledger_once;
ALTER TABLE creator_ledger ADD COLUMN event_key TEXT;
CREATE UNIQUE INDEX creator_ledger_event ON creator_ledger(event_key);
-- the Stripe dispute open on a sale, so its outcome reverses that dispute's own entries
ALTER TABLE purchases ADD COLUMN dispute_ref TEXT;
ALTER TABLE skill_purchases ADD COLUMN dispute_ref TEXT;

-- Every Stripe refund and its state, in the order Stripe moves it: requested (pending or requires_action), then succeeded,
-- or failed / canceled. Earnings are reversed and access ends only for the amount that has succeeded; a refund that
-- fails after succeeding gives the sale back, and every failure is listed for an admin (payments v7.3 §6).
CREATE TABLE stripe_refunds (
  id TEXT PRIMARY KEY,                 -- Stripe's refund id
  payment_intent TEXT NOT NULL,
  purchase_id TEXT,                    -- purchases.id / skill_purchases.id, when it is a sale's refund
  amount INTEGER NOT NULL,             -- in the charge's own currency (GBP pence for a GBP order)
  status TEXT NOT NULL,                -- pending | requires_action | succeeded | failed | canceled
  failure_reason TEXT,
  requested_by TEXT,                   -- 'buyer' | 'admin' | 'stripe' (made in the Stripe Dashboard)
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  failed_at INTEGER,                   -- when it failed or was cancelled; listed for an admin until resolved_at
  resolved_at INTEGER,
  resolved_note TEXT
);
CREATE INDEX stripe_refunds_pi ON stripe_refunds(payment_intent);
CREATE INDEX stripe_refunds_failed ON stripe_refunds(failed_at) WHERE failed_at IS NOT NULL AND resolved_at IS NULL;

-- Stripe Connect is gone (every sale is on the platform's own Stripe account; creators are paid through Wise). A
-- creator's old connected-account id is archived, then the columns go. Nothing is deleted at Stripe. Old Checkout
-- Sessions keep their recorded account as evidence (checkout_sessions.stripe_account).
INSERT INTO stripe_sandbox_archive (source, row_id, row, cleared_at)
  SELECT 'users.stripe_account', id, json_object('id', id, 'stripe_account', stripe_account, 'stripe_country', stripe_country, 'stripe_charges_enabled', stripe_charges_enabled, 'reason', 'connect removed'), CAST(strftime('%s', 'now') AS INTEGER) * 1000
  FROM users WHERE stripe_account IS NOT NULL;
DROP INDEX IF EXISTS users_stripe_account;
ALTER TABLE users DROP COLUMN stripe_account;
ALTER TABLE users DROP COLUMN stripe_charges_enabled;
ALTER TABLE users DROP COLUMN stripe_country;
DROP INDEX IF EXISTS purchases_stripe_account;
DROP INDEX IF EXISTS skill_purchases_stripe_account;
ALTER TABLE purchases DROP COLUMN stripe_account;
ALTER TABLE skill_purchases DROP COLUMN stripe_account;

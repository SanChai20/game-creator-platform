-- The Stripe Connect + USD plan (docs/connect-usd.md). This branch only: main keeps the Wise + GBP plan and its own
-- migrations. Numbered 0900 so that main's later migrations can be merged into this branch in front of it.
--
-- Creators sell on their own Stripe accounts (direct charges); the platform takes an application fee and holds no
-- creator money. So the GBP ledger, withdrawals, identity checks, tax forms and sanctions screening of the Wise plan go,
-- and US dollars become the only business currency: every *_cents column of a new row is a whole number of US cents.
--
-- Before this runs on a database with real balances: pay every creator's GBP balance out on the Wise plan, pay or pass on
-- every open jam cash prize (its amount was announced in GBP) and export the payout tables. The three books (creator_ledger, finance_journal, payouts) stay as read-only records under a new name;
-- nothing reads or writes them any more. Everything that held identity, bank, tax or screening data is dropped.

-- ----- creators' selling accounts ----------------------------------------------------------------------------------------
ALTER TABLE users ADD COLUMN stripe_account TEXT;                              -- acct_…: the creator's own Stripe account
ALTER TABLE users ADD COLUMN stripe_country TEXT;                              -- its country, fixed when it is created
ALTER TABLE users ADD COLUMN stripe_charges_enabled INTEGER NOT NULL DEFAULT 0;   -- it can take card payments now
ALTER TABLE users ADD COLUMN stripe_requirements_due INTEGER NOT NULL DEFAULT 0;  -- Stripe is waiting for the creator
ALTER TABLE users ADD COLUMN seller_agreement_version TEXT;                    -- the Creator Distribution Agreement accepted
ALTER TABLE users ADD COLUMN seller_agreement_at INTEGER;
ALTER TABLE users ADD COLUMN selling_locked_at INTEGER;                        -- "Was this you?" answered no: an admin opens it again (src/safety.ts)
CREATE UNIQUE INDEX users_stripe_account ON users(stripe_account) WHERE stripe_account IS NOT NULL;

-- ----- sales: the account each was paid to, and what is still to be read from its charge -----------------------------------
-- stripe_account: where the sale's refunds and disputes are; NULL on sales made before this plan (the platform's own
-- account). fee_cents is the application fee, net_cents what is left for the creator before Stripe's own fee.
-- risk_checked_at: the sale checks ran. charge_read_at: the card, Radar's rating and 3-D Secure were read from the charge.
-- dispute_outcome: NULL while a dispute is undecided, then 'won' or 'lost'.
ALTER TABLE purchases ADD COLUMN stripe_account TEXT;
ALTER TABLE purchases ADD COLUMN risk_checked_at INTEGER;
ALTER TABLE purchases ADD COLUMN charge_read_at INTEGER;
ALTER TABLE purchases ADD COLUMN charge_tries INTEGER NOT NULL DEFAULT 0;
ALTER TABLE purchases ADD COLUMN dispute_outcome TEXT;
ALTER TABLE skill_purchases ADD COLUMN stripe_account TEXT;
ALTER TABLE skill_purchases ADD COLUMN risk_checked_at INTEGER;
ALTER TABLE skill_purchases ADD COLUMN charge_read_at INTEGER;
ALTER TABLE skill_purchases ADD COLUMN charge_tries INTEGER NOT NULL DEFAULT 0;
ALTER TABLE skill_purchases ADD COLUMN dispute_outcome TEXT;
UPDATE purchases SET risk_checked_at = created_at, charge_read_at = created_at,
  dispute_outcome = CASE WHEN status = 'dispute_lost' THEN 'lost' WHEN dispute_ref IS NOT NULL AND dispute_open_at IS NULL THEN 'won' END;
UPDATE skill_purchases SET risk_checked_at = created_at, charge_read_at = created_at,
  dispute_outcome = CASE WHEN status = 'dispute_lost' THEN 'lost' WHEN dispute_ref IS NOT NULL AND dispute_open_at IS NULL THEN 'won' END;
CREATE INDEX purchases_unchecked ON purchases(created_at) WHERE risk_checked_at IS NULL;
CREATE INDEX purchases_unread ON purchases(created_at) WHERE charge_read_at IS NULL;
CREATE INDEX purchases_stripe_account ON purchases(stripe_account) WHERE stripe_account IS NOT NULL;
CREATE INDEX skill_purchases_unchecked ON skill_purchases(created_at) WHERE risk_checked_at IS NULL;
CREATE INDEX skill_purchases_unread ON skill_purchases(created_at) WHERE charge_read_at IS NULL;
CREATE INDEX skill_purchases_stripe_account ON skill_purchases(stripe_account) WHERE stripe_account IS NOT NULL;
-- what only the platform's own holding of the money needed: settlement evidence, holds, Stripe's fee, the tax it collected
ALTER TABLE purchases DROP COLUMN processing_cents;
ALTER TABLE purchases DROP COLUMN fee_attempts;
ALTER TABLE purchases DROP COLUMN fee_released_at;
ALTER TABLE purchases DROP COLUMN settlement_issue;
ALTER TABLE purchases DROP COLUMN risk_hold;
ALTER TABLE purchases DROP COLUMN hold_free_pence;
ALTER TABLE purchases DROP COLUMN hold_in_window;
ALTER TABLE purchases DROP COLUMN hold_penalty;
ALTER TABLE purchases DROP COLUMN hold_finding_ref;
ALTER TABLE purchases DROP COLUMN hold_penalty_pct;
ALTER TABLE purchases DROP COLUMN dispute_refunded_cents;
ALTER TABLE purchases DROP COLUMN tax_cents;
ALTER TABLE skill_purchases DROP COLUMN processing_cents;
ALTER TABLE skill_purchases DROP COLUMN fee_attempts;
ALTER TABLE skill_purchases DROP COLUMN fee_released_at;
ALTER TABLE skill_purchases DROP COLUMN settlement_issue;
ALTER TABLE skill_purchases DROP COLUMN risk_hold;
ALTER TABLE skill_purchases DROP COLUMN hold_free_pence;
ALTER TABLE skill_purchases DROP COLUMN dispute_refunded_cents;
ALTER TABLE skill_purchases DROP COLUMN tax_cents;
DROP INDEX payments_fee;
ALTER TABLE payments DROP COLUMN processing_cents;
ALTER TABLE payments DROP COLUMN fee_attempts;
ALTER TABLE payments ADD COLUMN stripe_account TEXT;                           -- a payment given back: the seller's account it was made on

-- ----- orders ------------------------------------------------------------------------------------------------------------
ALTER TABLE orders RENAME COLUMN list_pence TO list_cents;
ALTER TABLE orders RENAME COLUMN amount_pence TO amount_cents;
ALTER TABLE orders RENAME COLUMN tax_pence TO tax_cents;                       -- creator licenses only
ALTER TABLE orders RENAME COLUMN creator_discount_pence TO creator_discount_cents;
ALTER TABLE orders RENAME COLUMN platform_subsidy_pence TO platform_subsidy_cents;  -- comes out of platform_cents
ALTER TABLE orders RENAME COLUMN platform_pence TO platform_cents;             -- the application fee fixed on the payment
ALTER TABLE orders RENAME COLUMN creator_pence TO creator_cents;
ALTER TABLE orders ADD COLUMN stripe_account TEXT;                             -- the seller's account; NULL: the platform's own
-- a new default cannot be set on a column: it is written again beside the old one
ALTER TABLE orders RENAME COLUMN currency TO currency_was;
ALTER TABLE orders ADD COLUMN currency TEXT NOT NULL DEFAULT 'usd';
UPDATE orders SET currency = currency_was;
ALTER TABLE orders DROP COLUMN currency_was;

-- ----- refunds and events: where Stripe keeps them -------------------------------------------------------------------------
ALTER TABLE stripe_refunds ADD COLUMN stripe_account TEXT;
ALTER TABLE stripe_refunds DROP COLUMN gbp_debit;
ALTER TABLE stripe_refunds DROP COLUMN fx_cents;
ALTER TABLE stripe_refunds DROP COLUMN fx_attempts;
ALTER TABLE stripe_refunds DROP COLUMN fx_retry_at;
ALTER TABLE stripe_events ADD COLUMN stripe_account TEXT;

-- ----- promotions, jam prizes and ad reports: cents ---------------------------------------------------------------------------
ALTER TABLE project_promos RENAME COLUMN cap_pence TO cap_cents;
ALTER TABLE project_promos RENAME COLUMN spent_pence TO spent_cents;
ALTER TABLE promo_holds RENAME COLUMN held_pence TO held_cents;
ALTER TABLE ad_events RENAME COLUMN value_pence TO value_cents;
ALTER TABLE jam_prizes RENAME COLUMN amount_pence TO amount_cents;
ALTER TABLE jam_awards RENAME COLUMN amount_pence TO amount_cents;
ALTER TABLE jam_awards DROP COLUMN hold_free_pence;
-- a cash prize is 'cash' now, in US dollars; the list of kinds is a column check, so the column is written again
ALTER TABLE jam_prizes RENAME COLUMN kind TO kind_was;
ALTER TABLE jam_prizes ADD COLUMN kind TEXT NOT NULL DEFAULT 'badge' CHECK (kind IN ('badge', 'license_term', 'license_lifetime', 'spotlight',
  'main_shelf', 'storage_boost', 'assistant_boost', 'commission_promo', 'subsidy_pool', 'game_key', 'cash'));
UPDATE jam_prizes SET kind = CASE kind_was WHEN 'cash_gbp' THEN 'cash' ELSE kind_was END;
ALTER TABLE jam_prizes DROP COLUMN kind_was;
ALTER TABLE jam_awards RENAME COLUMN kind TO kind_was;
ALTER TABLE jam_awards ADD COLUMN kind TEXT NOT NULL DEFAULT 'badge' CHECK (kind IN ('badge', 'license_term', 'license_lifetime', 'spotlight',
  'main_shelf', 'storage_boost', 'assistant_boost', 'commission_promo', 'subsidy_pool', 'game_key', 'cash'));
UPDATE jam_awards SET kind = CASE kind_was WHEN 'cash_gbp' THEN 'cash' ELSE kind_was END;
ALTER TABLE jam_awards DROP COLUMN kind_was;
ALTER TABLE jam_prize_payments DROP COLUMN funded_from;                        -- there is no payout balance to pay one from

-- What an admin recorded about a cash prize's winner before it is paid (src/prize-payee.ts): who and where they are, the
-- signed tax form and where it is kept, and that the sanctions lists were checked. The form itself is never kept here.
CREATE TABLE prize_payees (
  user_id TEXT PRIMARY KEY,
  payable INTEGER NOT NULL CHECK (payable IN (0, 1)),                          -- 0: a prize cannot be sent to them (note says why)
  country TEXT NOT NULL,
  legal_name TEXT,
  tax_form TEXT CHECK (tax_form IN ('W-9', 'W-8BEN')),
  tax_form_ref TEXT,
  tax_form_signed_at INTEGER,
  treaty_percent REAL CHECK (treaty_percent BETWEEN 0 AND 30),                 -- W-8BEN: the rate their treaty claim gives
  backup_withholding INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  checked_by TEXT NOT NULL,
  checked_at INTEGER NOT NULL,
  CHECK (payable = 0 OR (legal_name IS NOT NULL AND tax_form IS NOT NULL AND tax_form_ref IS NOT NULL AND tax_form_signed_at IS NOT NULL))
);

-- ----- takedowns and risk findings: nothing is held and no penalty is kept ----------------------------------------------------
-- takedown_done_at: the jam awards of a game taken down for a serious violation were dealt with (src/takedown.ts)
ALTER TABLE projects RENAME COLUMN takedown_held_at TO takedown_done_at;
ALTER TABLE projects DROP COLUMN takedown_penalty_pct;
ALTER TABLE risk_findings DROP COLUMN penalty_pct;
ALTER TABLE risk_appeals DROP COLUMN finding_ref;
DROP TABLE risk_penalty_holds;
DELETE FROM risk_bans WHERE kind IN ('recipient', 'identity');                 -- bank accounts and identity documents: not known here any more

-- ----- license declarations: whether a selling account can be opened where the buyer lives --------------------------------------
ALTER TABLE license_declarations RENAME COLUMN payout_supported TO selling_supported;
ALTER TABLE license_declarations DROP COLUMN tax_form;

-- ----- the Wise plan's tables -------------------------------------------------------------------------------------------------
ALTER TABLE creator_ledger RENAME TO old_creator_ledger;
ALTER TABLE finance_journal RENAME TO old_finance_journal;
ALTER TABLE payouts RENAME TO old_payouts;
DROP TABLE payout_changes;
DROP TABLE payout_profiles;
DROP TABLE payout_recipients;
DROP TABLE final_settlements;
DROP TABLE stripe_payouts;
DROP TABLE wise_credits;
DROP TABLE wise_events;
DROP TABLE wise_requirements;
DROP TABLE identity_checks;
DROP TABLE blocklist_retries;
DROP TABLE taxbandits_events;
DROP TABLE sanctions_hits;
DROP TABLE sanctions_lists;
DROP TABLE sanctions_names;
DROP TABLE sanctions_state;
-- the drafts an admin sent to the bank for a dispute: the creator answers disputes on their sales, and gets the facts by mail
DROP TABLE dispute_evidence_packs;

-- ----- the currency: GBP amounts are written down, then cleared -----------------------------------------------------------------
-- A number of pence never becomes the same number of cents: admin-set prices, limits and rates go back to the USD
-- defaults until an admin confirms the USD prices (setting usd_prices_confirmed), and a game or build skill is sold again
-- once its creator sets a USD price. Nothing paid turns free on the way: a live paid game goes offline (its buyers keep
-- playing it) and a paid build skill stops being shared, until its creator prices it again.
INSERT INTO gbp_cutover_log (kind, ref, field, old_value, old_currency, at)
  SELECT 'setting', key, 'value', value, 'gbp', CAST(strftime('%s', 'now') AS INTEGER) * 1000 FROM settings
  WHERE key IN ('license_term_cents', 'license_lifetime_cents', 'game_price_min_cents', 'game_price_max_cents', 'sale_price_min_cents',
    'min_paid_price_cents', 'skill_price_min_cents', 'skill_price_max_cents', 'jam_cash_prize_min_cents', 'platform_fee_percent', 'platform_fee_open_percent', 'skill_fee_percent',
    'commission_change_on', 'platform_fee_percent_next', 'platform_fee_open_percent_next', 'skill_fee_percent_next');
INSERT INTO gbp_cutover_log (kind, ref, field, old_value, old_currency, at)
  SELECT 'project_price', id, 'price_cents', price_cents, 'gbp', CAST(strftime('%s', 'now') AS INTEGER) * 1000 FROM projects WHERE price_cents > 0;
INSERT INTO gbp_cutover_log (kind, ref, field, old_value, old_currency, at)
  SELECT 'project_price', id, 'sale_price_cents', sale_price_cents, 'gbp', CAST(strftime('%s', 'now') AS INTEGER) * 1000 FROM projects WHERE sale_price_cents > 0;
INSERT INTO gbp_cutover_log (kind, ref, field, old_value, old_currency, at)
  SELECT 'project_price', id, 'skill_price_cents', skill_price_cents, 'gbp', CAST(strftime('%s', 'now') AS INTEGER) * 1000 FROM projects WHERE skill_price_cents > 0;
INSERT INTO events (project_id, kind, detail, version, actor, created_at)
  SELECT id, 'offline', 'Taken offline: prices are in US dollars now. Set a price in dollars, then put the game back online. Its buyers keep playing it.', live_version, 'system', CAST(strftime('%s', 'now') AS INTEGER) * 1000
  FROM projects WHERE status = 'live' AND price_cents > 0;
UPDATE projects SET status = 'offline', owners_only = EXISTS (SELECT 1 FROM purchases x WHERE x.project_id = projects.id AND x.status = 'paid') WHERE status = 'live' AND price_cents > 0;
INSERT INTO events (project_id, kind, detail, version, actor, created_at)
  SELECT id, 'skill_price', 'Build skill no longer shared: prices are in US dollars now. Set its price in dollars, then share it again.', live_version, 'system', CAST(strftime('%s', 'now') AS INTEGER) * 1000
  FROM projects WHERE open_implementation = 1 AND skill_price_cents > 0;
UPDATE projects SET open_implementation = 0, open_implementation_at = NULL WHERE skill_price_cents > 0;
UPDATE projects SET price_cents = 0, sale_price_cents = 0, sale_starts_at = NULL, sale_ends_at = NULL WHERE price_cents > 0 OR sale_price_cents > 0;
UPDATE projects SET skill_price_cents = 0 WHERE skill_price_cents > 0;
INSERT INTO gbp_cutover_log (kind, ref, field, old_value, old_currency, at)
  SELECT 'jam_prize', id, 'amount_cents', amount_cents, 'gbp', CAST(strftime('%s', 'now') AS INTEGER) * 1000 FROM jam_prizes WHERE kind = 'cash';
-- promos were counted in pence: what is left of them ends here
UPDATE project_promos SET status = 'expired' WHERE kind IN ('commission_bps', 'subsidy_pool') AND status IN ('pending_activation', 'active');

-- Settings that no longer exist, and the ones whose value was GBP.
DELETE FROM settings WHERE key IN ('license_term_cents', 'license_lifetime_cents', 'game_price_min_cents', 'game_price_max_cents', 'sale_price_min_cents',
  'min_paid_price_cents', 'skill_price_min_cents', 'skill_price_max_cents', 'jam_cash_prize_min_cents', 'platform_fee_percent', 'platform_fee_open_percent', 'skill_fee_percent',
  'commission_change_on', 'platform_fee_percent_next', 'platform_fee_open_percent_next', 'skill_fee_percent_next',
  'gbp_prices_confirmed', 'payout_min_cents', 'earnings_hold_days', 'payouts_enabled', 'payout_fee_cap_percent', 'payout_reserve_floor_cents',
  'payout_reserve_floor_set', 'payout_account_hold_hours', 'payout_action_days', 'tax_code_game', 'tax_code_skill', 'payout_countries',
  'payout_alipay_enabled', 'wise_prize_purpose', 'payout_recipient_currencies', 'payout_requirements_cache_hours',
  'payout_verification_retries', 'payout_first_review', 'email_change_hold_hours', 'payout_wait_alert_days', 'dispute_fee_cents', 'new_creator_days',
  'new_creator_reserve_set', 'new_creator_reserve_percent', 'new_creator_reserve_days', 'risk_radar_hold', 'risk_mode_sale_same_network',
  'risk_mode_sale_same_domain', 'risk_mode_sale_same_card', 'risk_mode_sale_double_weak', 'risk_mode_sale_one_buyer', 'risk_mode_shared_recipient',
  'risk_mode_closed_relink', 'risk_mode_linked_creators_threshold', 'risk_mode_third_party_payout', 'risk_mode_payee_conflict',
  'risk_subsidy_min_pence', 'risk_linked_strong_pence', 'risk_penalty_percent', 'risk_value_transfer_pence', 'risk_mutual_purchase_pence',
  'risk_first_payout_auto', 'tier2_threshold_cents', 'tax_renewal_notice_days');
-- a risk signal is off, shadow or flag now: 'hold' was the mode that also held money
UPDATE settings SET value = '"flag"' WHERE key >= 'risk_mode_' AND key < 'risk_mode`' AND value = '"hold"';
-- Jobs that no longer run.
DELETE FROM job_runs WHERE job IN ('cash in transit', 'processing fees', 'payment fees', 'refund exchange', 'takedown holds', 'risk penalties',
  'payouts', 'change recipients', 'identity checks', 'blocklist retries', 'sanctions bootstrap', 'sanctions list', 'final settlements');

-- Payments v5 (docs/stripe.md): Horylo LLC is the seller of record for every sale. Games, gifts and build skills are paid
-- on the platform's own Stripe account (no Stripe Connect). The platform owes each creator their revenue share as a
-- royalty, kept in US dollars in creator_ledger, and pays it from its own funds through Wise Business when the creator asks
-- (payouts). Sales made earlier on a creator's connected account keep their stripe_account and are refunded there.

-- Stripe's processing fee on a sale, in USD cents: Stripe's fee as a share of the charge, applied to the USD price (the
-- exchange rate locked when the order was placed). NULL until Stripe's balance transaction for the charge is known.
ALTER TABLE purchases ADD COLUMN processing_cents INTEGER;
ALTER TABLE skill_purchases ADD COLUMN processing_cents INTEGER;

-- What the platform owes each creator. Positive rows are credits, negative rows debits. A sale's credit and every row
-- that takes it back (its processing fee, a refund, a dispute) share the sale's available_at, so they clear together.
CREATE TABLE creator_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,             -- sale | skill_sale | processing_fee | refund | partial_refund | dispute | dispute_won | payout | payout_returned | adjustment
  amount_cents INTEGER NOT NULL,
  ref TEXT,                       -- the purchase (pur_… / spur_…) or the payout (po_…)
  note TEXT NOT NULL DEFAULT '',
  available_at INTEGER NOT NULL,  -- when the row counts towards the available balance
  created_at INTEGER NOT NULL
);
CREATE INDEX creator_ledger_user ON creator_ledger(user_id, id);
CREATE INDEX creator_ledger_ref ON creator_ledger(ref);
CREATE UNIQUE INDEX creator_ledger_once ON creator_ledger(ref, kind) WHERE kind IN ('sale', 'skill_sale', 'processing_fee', 'refund', 'dispute', 'dispute_won', 'payout', 'payout_returned');

-- Who the platform pays, and how: the creator's own details (/legal/payouts §3). verified_at is set by an admin once the
-- tax form has been received and the details checked; payouts wait for it.
CREATE TABLE payout_profiles (
  user_id TEXT PRIMARY KEY,
  legal_name TEXT NOT NULL,
  entity TEXT NOT NULL,           -- individual | company
  country TEXT NOT NULL,          -- ISO 3166-1 alpha-2, tax residency
  tax_form TEXT NOT NULL,         -- W-9 | W-8BEN | W-8BEN-E
  wise_email TEXT NOT NULL,       -- the email Wise pays to, in the creator's own name
  currency TEXT NOT NULL,         -- the currency the creator wants to receive
  submitted_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  verified_at INTEGER,
  verified_by TEXT
);

-- Payout requests. Requesting one reserves the amount (a 'payout' debit); a failed or cancelled payout gives it back.
CREATE TABLE payouts (
  id TEXT PRIMARY KEY,            -- po_…
  user_id TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,  -- USD
  status TEXT NOT NULL,           -- requested | paid | failed | canceled
  legal_name TEXT NOT NULL,       -- the details the payout was requested with, kept as they were
  wise_email TEXT NOT NULL,
  currency TEXT NOT NULL,
  wise_ref TEXT,                  -- the Wise transfer id, set by the admin who sent it
  note TEXT,
  requested_at INTEGER NOT NULL,
  decided_at INTEGER,
  decided_by TEXT
);
CREATE INDEX payouts_user ON payouts(user_id, requested_at);
CREATE INDEX payouts_open ON payouts(status, requested_at) WHERE status = 'requested';

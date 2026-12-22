-- Game Jam cash prizes are paid outside the site (sanchai, 2026-12-22): from the company's business account straight to
-- the winner's own account, by an admin, never through a creator's balance or a withdrawal. This table is the record of
-- each such payment: who is paying it, what was sent, and the transaction id. One live row per award, so a prize can
-- never be paid twice. src/prize-payments.ts.

-- Why a claimed prize cannot be paid yet (null once everything is in place), and since when it is ready to pay.
ALTER TABLE jam_awards ADD COLUMN check_reason TEXT;
ALTER TABLE jam_awards ADD COLUMN pay_ready_at INTEGER;
-- A prize its winner lost or did not claim can go to the next ranked entry: the award it came from. Once per award.
ALTER TABLE jam_awards ADD COLUMN passed_from TEXT;
CREATE UNIQUE INDEX jam_awards_passed_from ON jam_awards(passed_from) WHERE passed_from IS NOT NULL;

CREATE TABLE jam_prize_payments (
  id TEXT PRIMARY KEY,
  award_id TEXT NOT NULL REFERENCES jam_awards(id),
  jam_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  -- paying: an admin is sending it; paid: sent, with its transaction id; released: nothing was sent; returned: it came back
  status TEXT NOT NULL CHECK (status IN ('paying', 'paid', 'released', 'returned')),
  -- how it was sent; the list is in src/prize-payments.ts, so a channel can change without a migration
  method TEXT NOT NULL,
  -- the prize's own currency and its minor units: the prize, the tax kept back, and what the winner is sent
  currency TEXT NOT NULL,
  gross_amount INTEGER NOT NULL CHECK (gross_amount > 0),
  withheld_amount INTEGER NOT NULL DEFAULT 0 CHECK (withheld_amount >= 0),
  net_amount INTEGER NOT NULL CHECK (net_amount > 0),
  withholding_basis TEXT NOT NULL,
  withholding_percent REAL NOT NULL DEFAULT 0,
  -- the payee as checked when the payment was started, for the yearly tax return (the form itself stays with the tax service)
  payee_name TEXT NOT NULL,
  payee_country TEXT NOT NULL,
  tax_form TEXT NOT NULL,
  tax_form_ref TEXT,
  reference TEXT NOT NULL,
  -- what the payment service shows for it
  external_ref TEXT,
  sent_currency TEXT,
  sent_amount INTEGER,
  fee_amount INTEGER NOT NULL DEFAULT 0 CHECK (fee_amount >= 0),
  funded_from TEXT CHECK (funded_from IN ('payout_balance', 'other_account')),
  -- US dollars for one unit of `currency` on the day, for the yearly tax return
  usd_rate TEXT,
  returned_amount INTEGER,
  note TEXT,
  started_by TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  paid_by TEXT,
  paid_at INTEGER,
  recorded_at INTEGER,
  closed_by TEXT,
  closed_at INTEGER,
  closed_reason TEXT,
  CHECK (gross_amount = net_amount + withheld_amount),
  CHECK (status NOT IN ('paid', 'returned') OR (external_ref IS NOT NULL AND paid_at IS NOT NULL))
);
CREATE UNIQUE INDEX jam_prize_payments_live ON jam_prize_payments(award_id) WHERE status IN ('paying', 'paid');
CREATE UNIQUE INDEX jam_prize_payments_ref ON jam_prize_payments(method, external_ref) WHERE external_ref IS NOT NULL;
CREATE INDEX jam_prize_payments_user ON jam_prize_payments(user_id, status);
CREATE INDEX jam_prize_payments_paid ON jam_prize_payments(paid_at) WHERE status IN ('paid', 'returned');

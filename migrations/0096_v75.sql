-- Payments v7.5 (docs/payments-gbp.md): payout account setup without stored bank data (§7.1), Wise recipient verification
-- mapped to an action, fraud controls before chargebacks (§3.1), account takeover protection (§3.2), creator tax status
-- (§3), the owner-set minimum paid price (§4), access during a dispute (§6) and dispute exposure in the reserve floor (§7).

-- §7.1: D1 keeps only the Wise recipient id and masked display details. Full account numbers, IBANs, sort codes, routing
-- numbers and Alipay ids go straight to Wise and are never written here.
ALTER TABLE payout_profiles ADD COLUMN recipient_country TEXT;
ALTER TABLE payout_profiles ADD COLUMN recipient_holder TEXT;
ALTER TABLE payout_profiles ADD COLUMN recipient_last4 TEXT;
-- Wise's recipient verification and HearthCade's action for it:
--   passed (SUCCESS on name matching or resolution with the legal payee name, or a CNY Alipay pair)
--   review (PARTIAL_FAILURE, or a resolved name that differs: an operator compares it)
--   blocked (FAILURE: the creator enters new details)
--   retry (COULD_NOT_CHECK: the creator enters the details again later)
--   fallback (a route Wise does not verify: name, Tier 2 identity, operator-reviewed bank document, first payout reviewed)
--   fallback_passed (the fallback check is complete)
ALTER TABLE payout_profiles ADD COLUMN verification_type TEXT;
ALTER TABLE payout_profiles ADD COLUMN verification_outcome TEXT;
ALTER TABLE payout_profiles ADD COLUMN verification_resolved_name TEXT;
ALTER TABLE payout_profiles ADD COLUMN verification_status TEXT;
ALTER TABLE payout_profiles ADD COLUMN verification_attempts INTEGER NOT NULL DEFAULT 0;
-- Tier 2 identity (document and selfie through an identity provider): only the provider's id, result and date
ALTER TABLE payout_profiles ADD COLUMN tier2_status TEXT NOT NULL DEFAULT 'none';   -- none | required | approved | rejected
ALTER TABLE payout_profiles ADD COLUMN tier2_ref TEXT;
ALTER TABLE payout_profiles ADD COLUMN tier2_at INTEGER;
-- an operator reviewed the bank statement or confirmation for the fallback check (the document stays in the restricted store)
ALTER TABLE payout_profiles ADD COLUMN fallback_doc_reviewed_at INTEGER;
ALTER TABLE payout_profiles ADD COLUMN fallback_doc_reviewed_by TEXT;
-- §3.1: each creator's first live withdrawal waits for owner review
ALTER TABLE payout_profiles ADD COLUMN first_payout_reviewed_at INTEGER;
ALTER TABLE payout_profiles ADD COLUMN first_payout_reviewed_by TEXT;
-- §3 tax: the form lives with the tax-form provider; D1 keeps its id, type, status, dates, treaty summary and TIN match
ALTER TABLE payout_profiles ADD COLUMN tax_form_ref TEXT;
ALTER TABLE payout_profiles ADD COLUMN tax_signed_at INTEGER;
ALTER TABLE payout_profiles ADD COLUMN tax_expires_at INTEGER;
ALTER TABLE payout_profiles ADD COLUMN tax_treaty TEXT;
ALTER TABLE payout_profiles ADD COLUMN tin_match TEXT NOT NULL DEFAULT 'unchecked';   -- unchecked | matched | mismatch | missing
ALTER TABLE payout_profiles ADD COLUMN tax_renewal_noticed_at INTEGER;

-- Every Wise recipient a creator has had, masked. A changed account is a new recipient; the old one is deactivated at Wise
-- and kept here for history.
CREATE TABLE payout_recipients (
  id TEXT PRIMARY KEY,                       -- the Wise recipient account id
  user_id TEXT NOT NULL,
  currency TEXT NOT NULL,
  type TEXT NOT NULL,
  country TEXT,
  holder TEXT,
  last4 TEXT,
  verification_type TEXT,
  verification_outcome TEXT,
  resolved_name TEXT,
  verification_status TEXT,
  created_at INTEGER NOT NULL,
  replaced_at INTEGER,
  deactivated_at INTEGER
);
CREATE INDEX payout_recipients_user ON payout_recipients(user_id, created_at);
CREATE INDEX payout_recipients_retire ON payout_recipients(replaced_at) WHERE replaced_at IS NOT NULL AND deactivated_at IS NULL;

-- Wise account requirements per currency, kept briefly (payout_requirements_cache_hours): the form is built from them
CREATE TABLE wise_requirements (
  currency TEXT PRIMARY KEY,
  body TEXT NOT NULL,
  fetched_at INTEGER NOT NULL
);

-- §3.2: a withdrawal waits 48 hours after the sign-in email changes; MFA on a sign-in is recorded when it happened
ALTER TABLE users ADD COLUMN email_changed_at INTEGER;
ALTER TABLE sessions ADD COLUMN mfa_at INTEGER;
-- a salted hash of the address a sign-in or order came from, for the buyer–creator link check (§3.1); never the address
ALTER TABLE sessions ADD COLUMN ip_hash TEXT;
ALTER TABLE orders ADD COLUMN buyer_ip_hash TEXT;

-- §3.1: a sale whose earnings are held for a risk reason (buyer–creator link, velocity, early fraud warning) until an
-- admin releases it; the card fingerprint of the payment, for the link check
ALTER TABLE purchases ADD COLUMN risk_hold TEXT;
ALTER TABLE skill_purchases ADD COLUMN risk_hold TEXT;
ALTER TABLE purchases ADD COLUMN card_fp TEXT;
ALTER TABLE skill_purchases ADD COLUMN card_fp TEXT;
ALTER TABLE purchases ADD COLUMN efw_ref TEXT;
ALTER TABLE skill_purchases ADD COLUMN efw_ref TEXT;
CREATE INDEX purchases_card_fp ON purchases(card_fp) WHERE card_fp IS NOT NULL;
CREATE INDEX skill_purchases_card_fp ON skill_purchases(card_fp) WHERE card_fp IS NOT NULL;

-- §6: the buyer keeps access while a dispute is open; the sale stays 'paid' with the dispute open since this time, ends as
-- 'dispute_lost' when lost, and stays 'paid' when won
ALTER TABLE purchases ADD COLUMN dispute_open_at INTEGER;
ALTER TABLE skill_purchases ADD COLUMN dispute_open_at INTEGER;

-- §7: the oldest eligible withdrawal that waits for cash alerts the owner once
ALTER TABLE payouts ADD COLUMN wait_alerted_at INTEGER;

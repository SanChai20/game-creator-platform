-- Wise sandbox test findings (2026-12-12).
-- F8: Wise gives two creators with the same holder and account the same recipient id, so a recipient is kept per creator.
CREATE TABLE payout_recipients_new (
  id TEXT NOT NULL,                          -- the Wise recipient account id (shared when Wise deduplicates)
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
  deactivated_at INTEGER,
  recipient_hash TEXT,
  PRIMARY KEY (user_id, id)
);
INSERT INTO payout_recipients_new (id, user_id, currency, type, country, holder, last4, verification_type, verification_outcome, resolved_name, verification_status, created_at, replaced_at, deactivated_at, recipient_hash)
  SELECT id, user_id, currency, type, country, holder, last4, verification_type, verification_outcome, resolved_name, verification_status, created_at, replaced_at, deactivated_at, recipient_hash FROM payout_recipients;
DROP TABLE payout_recipients;
ALTER TABLE payout_recipients_new RENAME TO payout_recipients;
CREATE INDEX payout_recipients_user ON payout_recipients(user_id, created_at);
CREATE INDEX payout_recipients_id ON payout_recipients(id);
CREATE INDEX payout_recipients_retire ON payout_recipients(replaced_at) WHERE replaced_at IS NOT NULL AND deactivated_at IS NULL;
-- F1: transfers#payout-failure carries a reason, kept with the event and on the payout.
ALTER TABLE wise_events ADD COLUMN failure_code TEXT;
ALTER TABLE wise_events ADD COLUMN failure_description TEXT;
ALTER TABLE payouts ADD COLUMN wise_failure TEXT;
-- F5: a sale whose processing fee cannot be read stops taking a slot after a few tries.
ALTER TABLE purchases ADD COLUMN fee_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE skill_purchases ADD COLUMN fee_attempts INTEGER NOT NULL DEFAULT 0;
-- when an admin released a sale held for an unreadable fee: its fee is looked up again whatever the sale's age
ALTER TABLE purchases ADD COLUMN fee_released_at INTEGER;
ALTER TABLE skill_purchases ADD COLUMN fee_released_at INTEGER;
-- F9: Wise's email recipient type is no longer supported; cached requirements that may list it are dropped and asked again.
DELETE FROM wise_requirements;

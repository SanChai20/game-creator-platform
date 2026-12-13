-- External review 2026-12-13: a Wise balance credit redelivered with a new delivery id was stored as a second credit and
-- could be matched to a second Stripe payout of the same amount. Each credit now keeps the identity of the balance
-- transaction itself (Wise's step_id on the balance, or the transfer reference, time and amount), stored once.
ALTER TABLE wise_credits ADD COLUMN txn_key TEXT;
CREATE UNIQUE INDEX wise_credits_txn ON wise_credits(txn_key) WHERE txn_key IS NOT NULL;

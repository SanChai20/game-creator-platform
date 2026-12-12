-- Creator risk model, account safety track (design §8.4): changes to how an account signs in, the checks that ask the
-- creator "Was this you?", and a lock on payout details after they answer no.
CREATE TABLE IF NOT EXISTS account_security (
  user_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,                  -- email_changed | two_factor_off | passkey_added | passkey_removed
  old_email TEXT                       -- the address before an email change, so it can be told
);
CREATE INDEX IF NOT EXISTS account_security_user ON account_security (user_id, at);

CREATE TABLE IF NOT EXISTS safety_checks (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | yes | no
  answered_at INTEGER
);
CREATE INDEX IF NOT EXISTS safety_checks_user ON safety_checks (user_id, created_at);

ALTER TABLE payout_profiles ADD COLUMN payout_locked_at INTEGER;

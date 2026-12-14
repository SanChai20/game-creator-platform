-- PR-1B: Cross-deletion abuse hashes, D2 transliteration & AI name-match metadata, blocklist retry queue, and rescreen cursor.

-- Cross-deletion abuse hashes (salted HMAC-SHA256 of email & card fingerprints, never plaintext)
CREATE TABLE IF NOT EXISTS deleted_abuse_hashes (
  kind TEXT NOT NULL,          -- 'email' | 'card'
  hash TEXT NOT NULL,
  deleted_at INTEGER NOT NULL,
  refunds_30d INTEGER NOT NULL DEFAULT 0,
  ban_flag INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (kind, hash)
);
CREATE INDEX IF NOT EXISTS idx_deleted_abuse_at ON deleted_abuse_hashes(deleted_at);

-- Transliteration & AI name-match metadata on payout_profiles & identity_checks
-- (identity_checks.doc_country already exists from 0130_identity_checks.sql)
ALTER TABLE payout_profiles ADD COLUMN transliterated_name TEXT;
ALTER TABLE payout_profiles ADD COLUMN name_check_status TEXT; -- 'matched' | 'mismatch' | 'uncertain' | NULL
ALTER TABLE payout_profiles ADD COLUMN name_check_note TEXT;

ALTER TABLE identity_checks ADD COLUMN transliterated_doc_name TEXT;

-- Persistent retry queue for failed identity/ban blocklist writes
CREATE TABLE IF NOT EXISTS blocklist_retries (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL,
  last_error TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_blocklist_retries_due ON blocklist_retries(next_at, created_at);

-- Cursor for paginated sanctions rescreening across runs
ALTER TABLE sanctions_state ADD COLUMN rescreen_cursor TEXT;

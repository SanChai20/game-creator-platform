CREATE TABLE IF NOT EXISTS email_outbox (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  recipient TEXT NOT NULL,
  canon_email TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 2, -- 0=critical(auth/payout/refund/dispute/safety), 1=admin_alert, 2=transactional(support/case), 3=bulk
  dedupe_key TEXT,                     -- optional coalescing/idempotency key within cooldown window
  subject TEXT NOT NULL,
  text TEXT NOT NULL,
  html TEXT NOT NULL,
  reply_to TEXT,
  headers_json TEXT,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | sending | sent | dead
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  sent_at INTEGER,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_email_outbox_due ON email_outbox(status, priority, next_at, created_at);
CREATE INDEX IF NOT EXISTS idx_email_outbox_dedupe ON email_outbox(dedupe_key, created_at) WHERE dedupe_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS push_outbox (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,                  -- new_game | devlog | wish_release | wish_sale
  project_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  user_ids_json TEXT NOT NULL,         -- JSON array of user IDs chunked per batch (e.g. <= 100 IDs/row)
  status TEXT NOT NULL DEFAULT 'pending', -- pending | sending | sent | dead
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_push_outbox_due ON push_outbox(status, next_at, created_at);

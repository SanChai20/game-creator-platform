-- Creator risk model v1.0 (docs/risk-model.md, src/risk.ts). Signals are kept per creator as episodes; a case holds the
-- creator's current level; every change is written to risk_events. No backward-compatibility steps (no real users yet).

CREATE TABLE IF NOT EXISTS risk_signals (
  id TEXT PRIMARY KEY,
  creator_id TEXT NOT NULL,
  code TEXT NOT NULL,
  family TEXT NOT NULL,
  strength TEXT NOT NULL,             -- weak | strong | conclusive
  status TEXT NOT NULL DEFAULT 'active', -- active | expired | cleared | confirmed
  shadow INTEGER NOT NULL DEFAULT 0,  -- 1: computed and shown to admins only, no effect
  redline INTEGER NOT NULL DEFAULT 0,
  episode INTEGER NOT NULL DEFAULT 1,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  expires_at INTEGER,                 -- NULL: never expires by time (conclusive, strong red line, confirmed)
  evidence TEXT,
  decided_by TEXT,
  decided_at INTEGER,
  note TEXT,
  UNIQUE (creator_id, code, episode)
);
CREATE INDEX IF NOT EXISTS risk_signals_creator ON risk_signals (creator_id, status);
CREATE INDEX IF NOT EXISTS risk_signals_expiry ON risk_signals (status, expires_at);

CREATE TABLE IF NOT EXISTS risk_signal_sales (
  signal_id TEXT NOT NULL,
  item TEXT NOT NULL,
  sale_id TEXT NOT NULL,
  PRIMARY KEY (signal_id, item, sale_id)
);
CREATE INDEX IF NOT EXISTS risk_signal_sales_sale ON risk_signal_sales (sale_id);

CREATE TABLE IF NOT EXISTS risk_cases (
  creator_id TEXT PRIMARY KEY,
  level INTEGER NOT NULL DEFAULT 0,
  level_since INTEGER NOT NULL,
  shadow_level INTEGER NOT NULL DEFAULT 0, -- what the level would be if every shadow signal counted
  risk_index INTEGER NOT NULL DEFAULT 0,
  trust_tier TEXT NOT NULL DEFAULT 'new',
  manual_level INTEGER,                -- an admin set the level (L3) or a confirmed finding did
  review_due_at INTEGER,
  restricted_at INTEGER,
  ever_restricted INTEGER NOT NULL DEFAULT 0,
  notified_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS risk_cases_level ON risk_cases (level, risk_index);

CREATE TABLE IF NOT EXISTS risk_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  creator_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  actor TEXT NOT NULL,                 -- 'system' or the admin's user id
  type TEXT NOT NULL,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS risk_events_creator ON risk_events (creator_id, at);

CREATE TABLE IF NOT EXISTS risk_allow (
  creator_id TEXT NOT NULL,
  kind TEXT NOT NULL,                  -- payer | card | network | creator | game | signal
  value TEXT NOT NULL,
  note TEXT,
  by TEXT,
  at INTEGER NOT NULL,
  PRIMARY KEY (creator_id, kind, value)
);

CREATE TABLE IF NOT EXISTS risk_appeals (
  id TEXT PRIMARY KEY,
  creator_id TEXT NOT NULL,
  case_ref TEXT,
  statement TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open', -- open | answered
  created_at INTEGER NOT NULL,
  answered_at INTEGER,
  outcome TEXT,                        -- upheld | overturned
  note TEXT
);

-- Creators waiting for an evaluation: one row each, drained one at a time by the scheduled job.
CREATE TABLE IF NOT EXISTS risk_jobs (
  creator_id TEXT PRIMARY KEY,
  cause TEXT,
  queued_at INTEGER NOT NULL
);

-- Identities of creators closed for fraud or a red-line finding: kind is recipient | card | identity.
CREATE TABLE IF NOT EXISTS risk_bans (
  kind TEXT NOT NULL,
  value TEXT NOT NULL,
  creator_id TEXT NOT NULL,
  reason TEXT,
  at INTEGER NOT NULL,
  PRIMARY KEY (kind, value)
);

-- Cards an account has paid with (fingerprints only).
CREATE TABLE IF NOT EXISTS account_cards (
  user_id TEXT NOT NULL,
  card_fp TEXT NOT NULL,
  source TEXT NOT NULL,                -- purchase | license
  first_seen INTEGER NOT NULL,
  PRIMARY KEY (user_id, card_fp)
);
CREATE INDEX IF NOT EXISTS account_cards_card ON account_cards (card_fp);

-- Where an account signed in from (country and region from the edge, the keyed network hash): kept 180 days.
CREATE TABLE IF NOT EXISTS account_signins (
  user_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  country TEXT,
  region TEXT,
  ip_hash TEXT,
  ua_hash TEXT
);
CREATE INDEX IF NOT EXISTS account_signins_user ON account_signins (user_id, at);

-- What the content check, re-verification and player reports found about a creator's games (red-line categories).
CREATE TABLE IF NOT EXISTS risk_content_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  creator_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  version INTEGER,
  kind TEXT NOT NULL,                  -- refused | live_refused | reports_hidden | offplatform
  category TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS risk_content_events_creator ON risk_content_events (creator_id, at);

ALTER TABLE purchases ADD COLUMN risk_flags TEXT;
ALTER TABLE purchases ADD COLUMN radar_level TEXT;
ALTER TABLE purchases ADD COLUMN three_ds TEXT;
ALTER TABLE purchases ADD COLUMN buyer_account_age_h INTEGER;
ALTER TABLE purchases ADD COLUMN dispute_reason TEXT;
ALTER TABLE purchases ADD COLUMN fraud_refund INTEGER NOT NULL DEFAULT 0;
ALTER TABLE skill_purchases ADD COLUMN risk_flags TEXT;
ALTER TABLE skill_purchases ADD COLUMN radar_level TEXT;
ALTER TABLE skill_purchases ADD COLUMN three_ds TEXT;
ALTER TABLE skill_purchases ADD COLUMN buyer_account_age_h INTEGER;
ALTER TABLE skill_purchases ADD COLUMN dispute_reason TEXT;
ALTER TABLE skill_purchases ADD COLUMN fraud_refund INTEGER NOT NULL DEFAULT 0;
ALTER TABLE payout_profiles ADD COLUMN recipient_hash TEXT;
ALTER TABLE payout_recipients ADD COLUMN recipient_hash TEXT;
CREATE INDEX IF NOT EXISTS purchases_owner_created ON purchases (owner_id, created_at);
CREATE INDEX IF NOT EXISTS skill_purchases_owner_created ON skill_purchases (owner_id, created_at);

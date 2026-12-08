-- The creator assistant on creator.hearthcade.com (assistant/, src/assistant.ts). One row per conversation; the
-- conversation itself (pi's session entries, compactions included) is kept in R2 at assistant/sessions/<user>/<id>.json.
CREATE TABLE IF NOT EXISTS assistant_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  messages INTEGER NOT NULL DEFAULT 0,
  busy_until INTEGER NOT NULL DEFAULT 0,
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  compactions INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS assistant_sessions_user ON assistant_sessions (user_id, updated_at DESC);
-- Messages each account sent on each UTC day, for the daily limit (setting assistant_daily_messages).
CREATE TABLE IF NOT EXISTS assistant_usage (
  user_id TEXT NOT NULL,
  day TEXT NOT NULL,
  messages INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
);
-- Model calls per model per minute across the whole platform: the assistant stays under Workers AI's per-account limit
-- (300 requests a minute per model), moving to the next model or waiting instead of being refused.
CREATE TABLE IF NOT EXISTS assistant_load (
  model TEXT NOT NULL,
  minute INTEGER NOT NULL,
  calls INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (model, minute)
);

-- The AI task layer (src/ai.ts, src/ai-tasks.ts), site support requests (src/support.ts) and the player assistant.

-- Every model call the AI layer makes: which task, which model (and how far down the fallback list), how long it took,
-- the tokens it reported and what that cost by the published per-token price. Kept 30 days (daily cron).
CREATE TABLE IF NOT EXISTS ai_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  task TEXT NOT NULL,
  model TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'workers-ai',
  attempt INTEGER NOT NULL DEFAULT 0,      -- 0: the task's first model, 1+: a fallback
  ok INTEGER NOT NULL DEFAULT 1,
  ms INTEGER NOT NULL DEFAULT 0,
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  cost_micro INTEGER NOT NULL DEFAULT 0,   -- millionths of a US dollar
  error TEXT
);
CREATE INDEX IF NOT EXISTS ai_calls_at ON ai_calls (at);
CREATE INDEX IF NOT EXISTS ai_calls_task ON ai_calls (task, at);

-- Support requests written on the site (Help and support, or handed over by an assistant), answered by a person in
-- Admin, Support. The AI fields are hints for ordering the queue; nothing is decided by them.
CREATE TABLE IF NOT EXISTS support_tickets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  site TEXT NOT NULL DEFAULT 'play',             -- play | creator: where it was written
  source TEXT NOT NULL DEFAULT 'form',           -- form | player_assistant | creator_assistant
  topic TEXT NOT NULL DEFAULT 'other',           -- what the person picked (or the assistant suggested)
  subject TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',           -- open (waiting for support) | answered | closed
  lang TEXT NOT NULL DEFAULT 'en',
  context TEXT,                                  -- JSON: the assistant conversation it came from, as shown to the person
  ai_category TEXT,
  ai_urgency REAL,
  ai_human REAL,                                 -- chance it needs a person's decision (money, account security)
  ai_model TEXT,
  last_from TEXT NOT NULL DEFAULT 'user',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  closed_at INTEGER
);
CREATE INDEX IF NOT EXISTS support_tickets_user ON support_tickets (user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS support_tickets_queue ON support_tickets (status, ai_urgency DESC, created_at);
CREATE TABLE IF NOT EXISTS support_messages (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL,
  author TEXT NOT NULL,                          -- user | support
  user_id TEXT,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS support_messages_ticket ON support_messages (ticket_id, created_at);

-- AI hints on reports, for ordering the admin queues.
ALTER TABLE social_reports ADD COLUMN ai_risk REAL;
ALTER TABLE social_reports ADD COLUMN ai_severity TEXT;
ALTER TABLE game_reports ADD COLUMN ai_risk REAL;
ALTER TABLE game_reports ADD COLUMN ai_severity TEXT;

-- The assistant: player and creator conversations are kept apart, and a handover the assistant proposed waits on the
-- conversation until the person sends it or dismisses it.
ALTER TABLE assistant_sessions ADD COLUMN role TEXT NOT NULL DEFAULT 'creator';
ALTER TABLE assistant_sessions ADD COLUMN handoff TEXT;
CREATE INDEX IF NOT EXISTS assistant_sessions_role ON assistant_sessions (user_id, role, updated_at DESC);

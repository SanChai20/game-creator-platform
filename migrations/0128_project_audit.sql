-- The project activity log (design doc §10, sanchai 2026-12-13): who did what to a project, from the console or which
-- agent connection, with a before/after summary. Kept with the project, never deleted by anyone.
CREATE TABLE project_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  user_id TEXT,                  -- the account that acted (NULL: the platform)
  user_name TEXT NOT NULL DEFAULT '',   -- the name it had then
  via TEXT NOT NULL,             -- 'console', or 'agent:<connection name>'
  action TEXT NOT NULL,          -- e.g. 'PATCH project', 'POST coupons', 'publish', 'collaborators.invite'
  object TEXT,                   -- what it was done to: a member, a conversation, a post, a coupon batch
  before TEXT,                   -- JSON: the project fields it changed, as they were
  after TEXT,                    -- JSON: as they became, and the request's own (shortened) fields
  sensitive INTEGER NOT NULL DEFAULT 0   -- payout and tax details: only the owner and finance see the summary
);
CREATE INDEX project_audit_by_project ON project_audit (project_id, at DESC, id DESC);

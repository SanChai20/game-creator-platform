-- A Workbench run's access is recorded before it is issued (src/acp.ts beginGrantIssue): the registration and the
-- scheduler then claim that one row exclusively, the registration to bind the grant to its run, the scheduler to revoke
-- a grant whose registration did not finish. Replaces acp_grant_revokes, which only knew a grant once it was issued.
DROP TABLE IF EXISTS acp_grant_revokes;
CREATE TABLE IF NOT EXISTS acp_grant_issues (
  id TEXT PRIMARY KEY,                  -- the registration's own id, also in the grant's metadata (reg)
  user_id TEXT NOT NULL,
  bridge_id TEXT NOT NULL,
  grant_id TEXT,                        -- known once issued
  state TEXT NOT NULL DEFAULT 'issuing', -- issuing (the registration owns it) | revoking (the scheduler does)
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL,             -- issuing: when the registration is taken for lost; revoking: the next attempt
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS acp_grant_issues_next ON acp_grant_issues (next_at);
-- failed revokes and disconnections wait their turn with a growing delay, so a few that keep failing never hold up the rest
ALTER TABLE acp_bridges ADD COLUMN retry_n INTEGER NOT NULL DEFAULT 0;
ALTER TABLE acp_bridges ADD COLUMN retry_at INTEGER;
ALTER TABLE acp_links ADD COLUMN retry_n INTEGER NOT NULL DEFAULT 0;
ALTER TABLE acp_links ADD COLUMN retry_at INTEGER;

-- A Workbench run's access, from the moment it is issued until it is bound to the run's row (src/acp.ts bindRunGrant):
-- a registration that is cut off or turned away in between leaves this to-do, and retryAcpRevokes revokes the grant.
CREATE TABLE IF NOT EXISTS acp_grant_revokes (
  grant_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS acp_grant_revokes_created ON acp_grant_revokes (created_at);

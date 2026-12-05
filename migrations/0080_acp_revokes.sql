-- Revoking a Workbench agent's access and closing a disconnected machine's connections are retried until they finish
-- (src/acp.ts retryAcpRevokes): a bridge's grant is revoked when grant_revoked_at is set, and a disconnected machine's
-- live connections were closed when dropped_at is set. Rows from before are taken as done.
ALTER TABLE acp_bridges ADD COLUMN grant_revoked_at INTEGER;
UPDATE acp_bridges SET grant_revoked_at = stopped_at WHERE stopped_at IS NOT NULL;
ALTER TABLE acp_links ADD COLUMN dropped_at INTEGER;
UPDATE acp_links SET dropped_at = revoked_at WHERE revoked_at IS NOT NULL;
CREATE INDEX acp_bridges_unrevoked ON acp_bridges(stopped_at) WHERE grant_revoked_at IS NULL AND grant_id IS NOT NULL;
CREATE INDEX acp_links_undropped ON acp_links(revoked_at) WHERE dropped_at IS NULL AND revoked_at IS NOT NULL;

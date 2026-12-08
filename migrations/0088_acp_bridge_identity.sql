ALTER TABLE acp_bridges ADD COLUMN agent_id TEXT;
ALTER TABLE acp_bridges ADD COLUMN claim_gen INTEGER NOT NULL DEFAULT 0;
ALTER TABLE acp_bridges ADD COLUMN grant_reg TEXT;
CREATE INDEX IF NOT EXISTS acp_bridges_grant_id ON acp_bridges(grant_id) WHERE grant_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS acp_grant_issues_grant_id ON acp_grant_issues(grant_id) WHERE grant_id IS NOT NULL;

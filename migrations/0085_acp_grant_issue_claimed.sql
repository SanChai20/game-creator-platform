-- When the scheduler last took an acp_grant_issues record to work on it (src/acp.ts revokeIssue): cleanup leaves a
-- record alone while a recheck of it may still be running.
ALTER TABLE acp_grant_issues ADD COLUMN claimed_at INTEGER;

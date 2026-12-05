-- acp_grant_issues records are kept once finished, so a registration that turns up late still finds its record:
-- state 'revoked' (its grant is confirmed revoked) or 'none' (no grant was found for it after ISSUE_SETTLE_MS),
-- next to 'issuing' and 'revoking' (awaiting revocation). done_at: when it got there; cleanup drops it after 30 days.
ALTER TABLE acp_grant_issues ADD COLUMN done_at INTEGER;
CREATE INDEX IF NOT EXISTS acp_grant_issues_open ON acp_grant_issues (state, next_at);

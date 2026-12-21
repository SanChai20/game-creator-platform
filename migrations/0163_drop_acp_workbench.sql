-- The old ACP workbench is gone (replaced by the hosted bench, src/norulo.ts). Its bridges' grants were revoked and its
-- rows deleted by the retire job of 2026-12-21; the tables go now. acp_grant_revokes was already dropped.
DROP TABLE IF EXISTS acp_grant_issues;
DROP TABLE IF EXISTS acp_bridges;
DROP TABLE IF EXISTS acp_pairs;
DROP TABLE IF EXISTS acp_links;
DROP TABLE IF EXISTS acp_grant_revokes;

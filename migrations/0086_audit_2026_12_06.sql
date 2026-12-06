-- Audit 2026-12-06.
-- H-02: a leaderboard server code made (and writes) is server_only: players' pages can never write to it, and only such
-- boards can be the daily challenge's.
ALTER TABLE boards ADD COLUMN server_only INTEGER NOT NULL DEFAULT 0;
-- L-03: an upload or download link belongs to the grant that asked for it (an agent's OAuth grant, or a Workbench run's
-- grant issue), and stops working when that grant is revoked.
ALTER TABLE uploads ADD COLUMN grant_id TEXT;
ALTER TABLE downloads ADD COLUMN grant_id TEXT;
CREATE INDEX uploads_grant ON uploads(grant_id);
CREATE INDEX downloads_grant ON downloads(grant_id);
-- M-02: when an agent (by its grant) last read text written by players or other creators; a tool that cannot be undone,
-- called within the hour after, answers with a caution.
CREATE TABLE mcp_reads (
  who TEXT PRIMARY KEY,          -- 'g:<oauth grant id>' or 'u:<user id>'
  at INTEGER NOT NULL,
  source TEXT
);

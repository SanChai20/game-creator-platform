-- Publish attempt tracking, durable pipeline jobs, staged workspace objects, and workspace sync revisions.

-- Tracks which publish attempt currently owns the live pointer, so shared-host conditional rollback
-- and post-health report revival only touch rows written by that exact attempt.
ALTER TABLE projects ADD COLUMN live_attempt TEXT;

-- Durable pipeline job log: records each preview/publish attempt and its terminal state so MCP publish
-- waits on the attempt's confirmed outcome (never the transient live_version pointer) and interrupted
-- jobs can be reconciled and resumed without duplicating events or notifications.
CREATE TABLE pipeline_jobs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  kind TEXT NOT NULL,
  mode TEXT,
  origin TEXT NOT NULL,
  actor TEXT NOT NULL,
  status TEXT NOT NULL,
  stage TEXT NOT NULL DEFAULT 'queued',
  detail TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER
);
CREATE INDEX idx_pipeline_jobs_project ON pipeline_jobs (project_id, created_at DESC);
CREATE INDEX idx_pipeline_jobs_status ON pipeline_jobs (status, updated_at);

-- Staged R2 object key for workspace files: large streamed uploads write to a temporary key and swap
-- this pointer atomically only after SHA-256 and content checks pass (NULL falls back to ws/<ws>/<path>).
ALTER TABLE files ADD COLUMN obj_key TEXT;

-- Per-workspace monotonic revision counter for optimistic concurrency between concurrent upload plans.
CREATE TABLE workspace_revs (
  ws TEXT PRIMARY KEY,
  rev INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

-- Binds an upload URL's plan to the workspace revision it was planned against, and remembers the last
-- completed commit for idempotent retry after a dropped response.
ALTER TABLE uploads ADD COLUMN plan_rev INTEGER;
ALTER TABLE uploads ADD COLUMN committed_rev INTEGER;
ALTER TABLE uploads ADD COLUMN committed_sig TEXT;

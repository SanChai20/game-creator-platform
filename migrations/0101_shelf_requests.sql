-- A creator whose game is on the New shelf can ask the admins to move it to the main store (src/shelf-requests.ts).
CREATE TABLE IF NOT EXISTS shelf_requests (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  note TEXT NOT NULL,              -- why the creator thinks it belongs on the main store
  status TEXT NOT NULL DEFAULT 'pending',   -- pending | approved | declined | closed (it reached the main store another way)
  answer TEXT,                     -- the admin's answer, shown to the creator
  decided_by TEXT,
  decided_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS shelf_requests_status ON shelf_requests (status, created_at);
CREATE INDEX IF NOT EXISTS shelf_requests_project ON shelf_requests (project_id, created_at);

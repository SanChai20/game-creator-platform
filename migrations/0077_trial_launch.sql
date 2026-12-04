-- Idempotent free-trial launch binding (Item 4): ties a client launch_key to one up-front
-- minimum trial charge and one play session id so retries after dropped responses or transient
-- plays-insert failures recover the same session without charging twice.
CREATE TABLE IF NOT EXISTS trial_launches (
  project_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  launch_key TEXT NOT NULL,
  play_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  remaining_seconds INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  trial_until INTEGER NOT NULL,
  login_id TEXT,
  ua TEXT,
  PRIMARY KEY (project_id, user_id, launch_key)
);
CREATE INDEX IF NOT EXISTS idx_trial_launches_started ON trial_launches(started_at);

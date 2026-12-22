-- Which sign-ins opened the workbench, and how often the account's benches were stopped (review 2026-12-22, finding 9;
-- src/norulo.ts). The id the workbench service knows a person by carries workbench_gen, so raising it leaves every bench
-- opened before without access. Read by no earlier code, so it can be applied before the deploy.
CREATE TABLE workbench_logins (
  login_id TEXT PRIMARY KEY,     -- sessions.id; the row outlives the sign-in, for a stop that comes later
  user_id TEXT NOT NULL REFERENCES users(id),
  opened_at INTEGER NOT NULL
);
CREATE INDEX workbench_logins_user ON workbench_logins(user_id);
ALTER TABLE users ADD COLUMN workbench_gen INTEGER NOT NULL DEFAULT 0;

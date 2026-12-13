-- Payout and tax changes a team member prepared for a project's owner (docs/collaboration.md, src/payout-delegation.ts).
-- The owner is always the payee: a change takes effect only when the owner confirms it with two-step verification.
-- No bank details are kept: an account change holds only the payout partner's recipient id and the masked account.
-- A change not decided in 7 days lapses; one whose preparer lost finance edit, or made during a final settlement or
-- payout lock, is void.
CREATE TABLE payout_changes (
  id TEXT PRIMARY KEY,            -- pc_…
  owner_id TEXT NOT NULL,
  project_id TEXT NOT NULL,       -- the project through which the member has finance edit
  by_user TEXT NOT NULL,
  kind TEXT NOT NULL,             -- profile | account
  payload TEXT NOT NULL,          -- profile: the checked payee fields; account: the prepared recipient (id, type, last4)
  summary TEXT NOT NULL,          -- what the owner is shown
  status TEXT NOT NULL DEFAULT 'pending',   -- pending | confirmed | rejected | expired | void
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  decided_at INTEGER,
  decided_by TEXT,
  note TEXT
);
CREATE INDEX payout_changes_owner ON payout_changes(owner_id, status, created_at);
CREATE INDEX payout_changes_project ON payout_changes(project_id, created_at);

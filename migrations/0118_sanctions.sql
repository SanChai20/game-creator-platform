-- US sanctions screening (src/sanctions.ts). OFAC's SDN and consolidated lists, refreshed daily; one row per listed name
-- (primary and aliases) of the current version. A version is written in full before it becomes current, then the old
-- one is removed.
CREATE TABLE sanctions_lists (
  version TEXT PRIMARY KEY,          -- the first 16 hex of the files' SHA-256
  hash TEXT NOT NULL,
  entries INTEGER NOT NULL,
  names INTEGER NOT NULL,
  source TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  current INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE sanctions_names (
  version TEXT NOT NULL,
  uid TEXT NOT NULL,                 -- SDN:<ent_num> | CONS:<ent_num>
  list TEXT NOT NULL,
  etype TEXT NOT NULL,               -- individual | entity
  name TEXT NOT NULL,
  norm TEXT NOT NULL,
  countries TEXT NOT NULL DEFAULT '', -- ISO codes the entry is tied to, comma separated
  programs TEXT NOT NULL DEFAULT '',
  primary_name TEXT NOT NULL
);
CREATE INDEX sanctions_names_version ON sanctions_names(version, etype);
-- the last refresh attempt (one row)
CREATE TABLE sanctions_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_attempt_at INTEGER,
  last_ok_at INTEGER,
  last_error TEXT,
  stale_alerted_at INTEGER,
  refresh_requested_at INTEGER      -- an admin's "Refresh now": the next 10-minute run refreshes
);
-- what screening found: 'review' pauses the creator's withdrawals until an admin clears it; 'logged' is a close name
-- without a matching country, recorded only. sig is the listed name, its countries and the creator's name: a cleared
-- match is not raised again unless one of those changes.
CREATE TABLE sanctions_hits (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  sig TEXT NOT NULL,
  uid TEXT NOT NULL,
  list TEXT NOT NULL,
  listed_name TEXT NOT NULL,
  primary_name TEXT NOT NULL,
  programs TEXT NOT NULL DEFAULT '',
  entry_countries TEXT NOT NULL DEFAULT '',
  screened_name TEXT NOT NULL,
  creator_countries TEXT NOT NULL DEFAULT '',
  score REAL NOT NULL,
  level TEXT NOT NULL,               -- review | logged
  status TEXT NOT NULL,              -- open | cleared | confirmed | logged
  trigger TEXT NOT NULL,             -- bind | payout | list | admin | profile
  version TEXT,
  created_at INTEGER NOT NULL,
  reviewed_by TEXT,
  reviewed_at INTEGER,
  note TEXT
);
CREATE UNIQUE INDEX sanctions_hits_once ON sanctions_hits(user_id, sig);
CREATE INDEX sanctions_hits_status ON sanctions_hits(status, created_at);
ALTER TABLE payout_profiles ADD COLUMN sanctions_status TEXT NOT NULL DEFAULT 'unscreened';  -- unscreened | clear | review | blocked
ALTER TABLE payout_profiles ADD COLUMN sanctions_version TEXT;
ALTER TABLE payout_profiles ADD COLUMN sanctions_at INTEGER;

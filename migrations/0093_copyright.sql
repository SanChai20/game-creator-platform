-- Copyright notices and counter-notices under the DMCA (17 U.S.C. §512), handled by src/copyright.ts. The platform's
-- designated agent is registered with the US Copyright Office (DMCA-1089284); the policy is /legal/copyright.

-- One row per notice of claimed infringement, and one per counter-notice (kind 'counter', notice_id = the notice it
-- answers). Everything the sender wrote is kept as they wrote it, with the time and the network it came from.
-- status of a notice:  received  (waiting for an admin)
--                      rejected  (not a valid notice: something §512(c)(3) needs is missing, or it is not about a game here)
--                      disabled  (access to the game was disabled and the creator told; it counts as a strike)
--                      countered (the creator sent a valid counter-notice; the game comes back at restore_after unless
--                                 the sender says they went to court)
--                      court     (the sender says they filed a court action: the game stays disabled)
--                      restored  (the game came back after a counter-notice: the strike stays void)
--                      withdrawn (the sender withdrew it, or an admin found it was sent in error: no strike)
-- status of a counter-notice: received | rejected | accepted (forwarded to the sender of the notice)
CREATE TABLE copyright_notices (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'notice',      -- notice | counter
  notice_id TEXT,                           -- a counter-notice: the notice it answers
  project_id TEXT,                          -- the game it is about, when the address names one
  owner_id TEXT,                            -- that game's creator when it was received (strikes count against them)
  user_id TEXT,                             -- the signed-in account that sent it, if any
  name TEXT NOT NULL,
  organization TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL,
  phone TEXT NOT NULL,
  email TEXT NOT NULL,
  work TEXT NOT NULL DEFAULT '',            -- a notice: the copyrighted work
  material TEXT NOT NULL,                   -- where the material is (addresses), and for a counter-notice what was removed
  explanation TEXT NOT NULL DEFAULT '',     -- anything else the sender added
  signature TEXT NOT NULL,                  -- the typed full name, as an electronic signature
  statements TEXT NOT NULL DEFAULT '{}',    -- the sworn statements the sender ticked, as JSON
  status TEXT NOT NULL DEFAULT 'received',
  restore_after INTEGER,                    -- a notice with a counter-notice: when the game comes back
  note TEXT NOT NULL DEFAULT '',            -- the admin's note on the last decision (sent to whoever it concerns)
  net TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  decided_at INTEGER,
  decided_by TEXT
);
CREATE INDEX copyright_notices_status ON copyright_notices(kind, status, created_at);
CREATE INDEX copyright_notices_project ON copyright_notices(project_id, created_at);
CREATE INDEX copyright_notices_owner ON copyright_notices(owner_id, status);

-- Everything that happened to a notice, in order: received, each decision, each email, the restore. Never edited or
-- deleted, so it is the record of how each complaint was handled.
CREATE TABLE copyright_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  notice_id TEXT NOT NULL,
  project_id TEXT,
  action TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  actor TEXT NOT NULL,                      -- an admin's user id, 'system', 'sender' or 'creator'
  created_at INTEGER NOT NULL
);
CREATE INDEX copyright_log_notice ON copyright_log(notice_id, id);

-- A game whose access is disabled because of a copyright notice: the notice's id. While it is set the game cannot go
-- live by any path (the release gate's "copyright" rule), whatever the creator does.
ALTER TABLE projects ADD COLUMN copyright_hold TEXT;

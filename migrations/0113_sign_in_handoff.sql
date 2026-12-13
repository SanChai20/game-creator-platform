-- Carrying a sign-in from the play site to the creator site, or back (src/handoff.ts). The browser on the other site may
-- not share cookies with this one (an installed app on iPhone keeps its own, a desktop app opens links in the system
-- browser), so a signed-in page asks for a one-time code, opens the other site with it in the address fragment, and
-- that site trades it for its own sign-in. Only the code's hash is kept; it lasts two minutes and works once.
CREATE TABLE IF NOT EXISTS sign_in_handoffs (
  id TEXT PRIMARY KEY,            -- sha-256 of the code
  user_id TEXT NOT NULL,
  session_id TEXT NOT NULL,       -- the sign-in it came from: signing that out stops the code
  to_site TEXT NOT NULL,          -- 'play' or 'creator'
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sign_in_handoffs_expires ON sign_in_handoffs(expires_at);

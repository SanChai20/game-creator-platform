-- Final settlement when a creator's account or agreement ends (re-audit R07; owner's decisions 2026-12-13, see
-- src/settlement.ts): the payout account linked when it starts is locked, the creator confirms who they are through a
-- one-time link sent to the account's email (they may no longer be able to sign in), and each part is paid as it
-- becomes payable: what has cleared now, the new-creator reserve at its normal date, identity or legal holds once lifted.
CREATE TABLE final_settlements (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  status TEXT NOT NULL,              -- open | done | canceled
  reason TEXT NOT NULL,              -- why the account or agreement ended (admin's words)
  recipient_id TEXT NOT NULL,        -- the payout account linked when the settlement started: the only one paid
  recipient_summary TEXT,
  email TEXT NOT NULL,               -- the account's email when the settlement started: links go only there
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  closed_at INTEGER,
  note TEXT,
  link_hash TEXT,                    -- SHA-256 of the current one-time link's token
  link_expires_at INTEGER,
  link_sent_at INTEGER,
  links_sent INTEGER NOT NULL DEFAULT 0,
  verified_at INTEGER,               -- the creator last opened a valid link
  alerted_payout TEXT                -- the last returned or failed settlement payment admins were told about
);
CREATE UNIQUE INDEX final_settlements_open ON final_settlements(user_id) WHERE status = 'open';
CREATE INDEX final_settlements_link ON final_settlements(link_hash);

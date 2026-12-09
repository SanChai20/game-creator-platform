-- Purchase help (src/purchase-help.ts). A buyer writes to the creator about a game or build skill they bought, on the
-- site, without either side seeing the other's email address. The creator answers from Sales, and can refund the sale
-- from their own Stripe account in one step. When the two cannot agree (the creator answered, or has not answered within
-- purchase_help_escalate_hours), the buyer asks the platform to step in: the case goes to Admin, Money, where an admin
-- reads the conversation, writes to both, refunds the purchase (from the creator's Stripe account, platform fee given
-- back) or closes the case. One case per purchase; a closed case opens again when the buyer writes again.
CREATE TABLE purchase_cases (
  id TEXT PRIMARY KEY,                          -- pcs_…
  purchase_id TEXT NOT NULL,                    -- purchases.id (item game) or skill_purchases.id (item skill)
  item TEXT NOT NULL,                           -- game | skill
  buyer_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,                       -- the creator who sold it
  project_id TEXT NOT NULL,
  topic TEXT NOT NULL,                          -- not_working | refund | other
  status TEXT NOT NULL,                         -- open | escalated | resolved
  escalated_at INTEGER,                         -- when the buyer asked the platform to step in
  escalation_note TEXT,                         -- why, in the buyer's words
  resolution TEXT,                              -- resolved (the buyer is happy) | refunded | closed (by an admin, no refund)
  resolved_by TEXT,                             -- buyer | creator:<id> | admin:<id> | payment (refunded another way)
  resolved_at INTEGER,
  last_from TEXT NOT NULL,                      -- buyer | creator | platform: who wrote last
  creator_replied_at INTEGER,                   -- the creator's first answer
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX purchase_cases_purchase ON purchase_cases(purchase_id);
CREATE INDEX purchase_cases_owner ON purchase_cases(owner_id, updated_at);
CREATE INDEX purchase_cases_buyer ON purchase_cases(buyer_id, updated_at);
CREATE INDEX purchase_cases_status ON purchase_cases(status, updated_at);

CREATE TABLE purchase_case_messages (
  id TEXT PRIMARY KEY,                          -- pcm_…
  case_id TEXT NOT NULL,
  author TEXT NOT NULL,                         -- buyer | creator | platform
  user_id TEXT,                                 -- who wrote it (the admin, for platform)
  kind TEXT NOT NULL DEFAULT 'message',         -- message | escalated | refunded | resolved | closed | reopened
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX purchase_case_messages_case ON purchase_case_messages(case_id, created_at);

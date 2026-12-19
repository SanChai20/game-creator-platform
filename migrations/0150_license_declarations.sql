-- The declaration a buyer makes before a creator license checkout (owner decision, 2026-12-19): that they are an
-- individual (including a self-employed person or sole proprietor) who can complete Form W-9 or Form W-8BEN in their own
-- legal name, the country they live in and whether payouts are open there, and that a license is not refunded when
-- earnings cannot be withdrawn because the declaration was untrue or payouts are not open in that country. Kept as
-- evidence of what the buyer confirmed; each row is the text version shown and the answers given.
CREATE TABLE license_declarations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  plan TEXT NOT NULL CHECK (plan IN ('term', 'lifetime')),
  version TEXT NOT NULL,
  country TEXT NOT NULL,
  tax_form TEXT NOT NULL CHECK (tax_form IN ('W-9', 'W-8BEN')),
  payout_supported INTEGER NOT NULL CHECK (payout_supported IN (0, 1)),
  unsupported_ack INTEGER NOT NULL DEFAULT 0 CHECK (unsupported_ack IN (0, 1)),
  created_at INTEGER NOT NULL
);
CREATE INDEX license_declarations_user ON license_declarations (user_id, created_at);

-- Going live with Stripe (src/stripe-sandbox.ts). What a Stripe sandbox left in the database is worthless once the platform
-- runs on a live key: orders paid with test cards, licenses bought with them, creator payout accounts that exist only in
-- the sandbox, and the balances those produced (which automatic payouts would otherwise pay out in real money). An admin
-- clears them once from Admin, Overview. Every row taken out is copied here first, so nothing is lost for good.
CREATE TABLE stripe_sandbox_archive (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,                         -- the table the row came from (purchases, ledger, users.stripe_account …)
  row_id TEXT,                                  -- its id there
  row TEXT NOT NULL,                            -- the whole row as JSON
  cleared_at INTEGER NOT NULL
);
CREATE INDEX stripe_sandbox_archive_source ON stripe_sandbox_archive(source, row_id);

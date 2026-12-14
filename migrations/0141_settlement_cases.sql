-- PR-1C: Platform-first purchase-help triage metadata + IRS GBP/USD payout FX snapshot + finance journal FX rate
ALTER TABLE purchase_cases ADD COLUMN ai_triage TEXT; -- JSON summary of AI first-pass triage
ALTER TABLE purchase_cases ADD COLUMN creator_requested_at INTEGER; -- when platform asked creator to step in (D1)
ALTER TABLE payouts ADD COLUMN gbp_usd_rate TEXT; -- FX snapshot for IRS 1099/1042-S reporting (LEDGER-P2-6)
ALTER TABLE finance_journal ADD COLUMN fx_rate TEXT; -- optional GBP/settlement rate evidence when applicable

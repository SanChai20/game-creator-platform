# Standing rules for agents

These are the owner's standing requirements. They apply to every agent working in this repo, alongside
[CLAUDE.md](CLAUDE.md) (web-only codebase, no accent bars, shared surfaces and pills).

## Payments (Stripe, Wise)

- **Official docs, never guesses.** Base every Stripe and Wise behaviour on official documentation: use the Stripe
  MCP and the Wise Platform Docs MCP first, the cloud browser second. If the docs don't say, find out; don't assume.
- **Rate limits.** Check each API's official rate limits and design around them: back off on 429 and honour
  `Retry-After`.
- **GBP only.** GBP is the only business currency. Store and compute money as integer pence. No Stripe Connect.
- **Sandbox tests.** Before and after changing payments or payouts, read
  [docs/wise-sandbox-test-results.md](docs/wise-sandbox-test-results.md) and
  [docs/stripe-sandbox-test-results.md](docs/stripe-sandbox-test-results.md) and rerun the suites (`bash paytest/run.sh`,
  see [paytest/README.md](paytest/README.md)). Record what a run finds in the matching document.

## Risk controls

- Target anomalies only. Never add blanket limits that block or slow normal sales, payouts or refunds.
- When something is flagged, hold only the flagged items; everything else keeps flowing.

## Money-moving flows

Covers payout funding, refunds, webhooks, the ledger, balances and cron jobs.

- Prefer serial queues. Allow concurrency only with proven mutual exclusion, idempotency, guarded state transitions,
  and tests that prove them.
- The ledger dedupes by event ID.
- A refund reverses earnings and access only after the refund has succeeded.

## Copy

- Player- and creator-facing copy never names vendors (Stripe, Wise, etc.) and says only what the user needs to know.
- The admin backend may name vendors.

## Data and migrations

- There are no real users yet, so no backward-compatibility migrations are needed.

## Shipping

- Standing approval: when work is ready and its checks pass, merge PRs, deploy to production and publish game
  versions without asking first. Report afterwards what went live.

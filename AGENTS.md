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

## Violation categories (owner decisions, 2026-12-13)

A violation is the creator breaking the platform's rules, so the creator bears its cost. The categories live in
`src/takedown.ts` (`VIOLATIONS`); the admin takedown dialog and the risk review's content findings use the same list.

| Category | Severity | Points to it |
| --- | --- | --- |
| `illegal` | serious | Clef verdict `dangerous` (sexual content involving minors, illegal trade, self-harm promotion, real people) |
| `infringing` | serious | originality check (a copy), a valid copyright notice |
| `fraud` | serious | Clef verdict `scam`; the game does not boot or is not playable as sold |
| `malware` | serious | Clef verdict `deceptive`; conduct check (downloads, password fields, sign-in imitation) |
| `hate` | serious | Clef verdict `hate` |
| `undeclared_mature` | buyer harm | Clef sexual or violence answer above what the version declares |
| `misleading` | buyer harm | the listing does not match the game |
| `broken` | buyer harm | a feature the listing sells does not work |
| `offplatform_money` | buyer harm | Clef verdict `money`; the off-platform payment finding |
| `minor` | minor | metadata, cover or declaration gaps that did not harm buyers |

- Serious: the game is removed. Buyer harm: taken offline; only a fixed, newer version may go live. Both hold the game's
  earnings not yet withdrawn (exactly the unwithdrawn part of each sale) and refund buyers of the last 60 days, from the
  held earnings first, then the creator's other and future earnings (a shortfall is an offset). The payment fee Stripe
  keeps on each refund is charged to the creator.
- Minor: taken offline until a fixed version is published; no refund; buyers keep playing.
- A buyer who broke the rules (a suspended account) is not refunded; a disputed payment is decided by its dispute.
- A creator taking a game offline themselves only stops sales: buyers keep playing it.
- Sexualised minors is always `illegal`.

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

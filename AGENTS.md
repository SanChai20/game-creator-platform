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
  keeps on each refund is the platform's: it is never charged to the creator (sanchai, 2026-12-14; v7.5).
- Minor: taken offline until a fixed version is published; no refund; buyers keep playing.
- A buyer who broke the rules (a suspended account) is not refunded; a disputed payment is decided by its dispute.
- Risk penalty (sanchai, 2026-12-21): earnings held by a takedown after a confirmed risk finding are released to the
  creator at once less the penalty part, floor(share × rate / 100). The rate is the admin setting `risk_penalty_percent`
  (default 20, 0–20: the agreement says "up to 20%"), fixed per takedown when it is decided; 0 holds nothing. The part
  stays held, not booked, for a 30-day appeal window (`risk_penalty_holds`, `src/risk-penalty.ts`); the creator can appeal
  the finding from the console. No appeal by day 30, or an upheld appeal: booked once by the money-lane job (`risk_penalty`
  ledger line + journal). An open appeal keeps it waiting past day 30. An overturned appeal, an admin `withdraw_finding`,
  or restoring the game as "the risk finding was wrong": no penalty, the part is paid (a booked one is given back with a
  `risk_penalty_reversed` line), and the finding no longer sets a level or counts as a prior finding. The takedown it
  caused is undone too (`undoTakedown`): refunds stop, its Game Jam prizes come back, and the creator can put the game
  online again. A wrong finding never costs the creator anything. A booked penalty follows what is left of the sale after
  later refunds and disputes (`penaltyAdjustStmts`). Never on cleared anomaly holds, direct admin takedowns, or refunded/disputed amounts
  (Creator Distribution Agreement §7).
- A creator taking a game offline themselves only stops sales: buyers keep playing it.
- Sexualised minors is always `illegal`.

## Project members and permissions (owner decisions, 2026-12-13)

Rules for teams on a game; details in [docs/collaboration.md](docs/collaboration.md) "Who may do what" and the creator
guide `web/public/guides/team.md`. The one permission table is `NEEDS` in `src/collab-core.ts`; the console and MCP
both check it, and the creator assistant reads the guide.

- One game = one project = one team. No built-in roles: the owner, admins the owner names, and members with none / read
  only / edit per area (dev, store, buyers, data, pricing, finance) plus the merge and publish switches. Invite presets
  (Developer, Operations, Support, Data only) only pre-fill the grid; never store them as roles.
- Individual-only platform (owner decision, 2026-12-16): the entire platform—including accounts, creator licenses, free
  games, paid games, monetisation, payouts and tax reporting (W-9 / W-8BEN only; no W-8BEN-E)—is strictly for
  individual natural-person users using personal payout accounts (business, corporate and third-party accounts are not
  accepted). Companies, enterprises, businesses and other organisations are not supported at all. Individual creators
  may still collaborate together on a project as invited team members, with the individual project owner remaining the
  sole payee.
- Members are never the payee: the platform pays only the individual project owner to a personal payout account in their
  own legal name.
- A member's change to the payout account or tax details takes effect only after the owner confirms it.
  (`src/payout-delegation.ts`: prepared with two-step sign-in, confirmed by the owner with two-step verification; bank
  details only ever go to the payout partner.)
- Balances are split per project: the owner sees a total, each project has its own ledger, and a project's finance
  member sees only that project's figures, never other projects or the total.
  Project figures are read from `creator_ledger` (`src/project-ledger.ts`), never booked separately. Only the owner
  requests withdrawals.
- Direct refunds only by the owner, admins, and members with both buyers edit and finance edit; others only request.
- Creating and publishing free games and using the Workbench are open to every active account without a creator license
  (superseded 2026-12-17; see below). Members need no license; inviting new members requires the project owner's valid
  creator license, paid publishing and monetization check the owner's license, and the creator assistant stays
  license-only.
- Invitees must already have an account; invitation is by email, and a joined project stays in the member's project
  list. Projects are never transferred.
- No MCP tool moves money or touches payout or tax details.

## Creator license, free games and Game Jams (owner decisions, 2026-12-17)

- **Free for every active account (no creator license):** Creator Console, Workbench (the hosted bench,
  `src/norulo.ts`: every active account may open it; license expiry never stops it), MCP,
  previews, verification, creating and publishing free games (`price_cents === 0`), sharing free build skills
  (`skill_price_cents === 0`), and participating in Game Jams (`kind = 'jam'`) with free games.
- **Game Jam free-only rule:** Game Jam entries (`kind = 'jam'`) must be free games; paid games cannot enter. A game
  entered in an active Game Jam must stay free until voting ends (`voting_ends_at`); after voting ends (`results`
  phase), the creator may convert it to paid if they hold an active creator license (existing players keep it free).
  Store showcase festivals (`kind = 'festival'`) still accept both free and paid games (including coming soon).
- **Included in a Creator License (one-time payment, term or lifetime):** setting a price (`price_cents > 0`),
  publishing/updating/rolling back/restoring paid games (`releaseGate` enforces `license` only when `price_cents > 0`),
  paid promotions (limited-time sales, free trials, coupons/keys, bundles), selling paid build skills
  (`skill_price_cents > 0`), Creator AI Assistant on the Creator site, earnings and payouts (dashboard, payout profile,
  identity verification, tax form, bank linking, withdrawals), inviting new team members, and hosting Game Jams and
  festivals (admin or active creator license).
- **Lapsed term license:** live games stay live, free games and the Workbench keep working, and if the creator already
  has earned balance or payout history (`creator_ledger` / `payouts`), they keep access to view earnings and withdraw
  what they already earned (`hasEarningsAccess` in `src/license.ts`). New paid pricing, paid game publishing/updates,
  paid build skills, promotions, Creator AI Assistant, new team invites, and hosting jams pause until renewed.

## Money-moving flows

Covers payout funding, refunds, webhooks, the ledger, balances and cron jobs.

- Prefer serial queues. Allow concurrency only with proven mutual exclusion, idempotency, guarded state transitions,
  and tests that prove them.
- The ledger dedupes by event ID.
- A refund reverses earnings and access only after the refund has succeeded.

## Copy

- Player- and creator-facing copy never names vendors (Stripe, Wise, etc.) and says only what the user needs to know.
- The admin backend may name vendors.
- Exception: the ad measurement question and the policies name the ad network (Reddit), because people must know who
  receives their data to agree to it ([docs/ad-measurement.md](docs/ad-measurement.md)).

## Data and migrations

- There are no real users yet, so no backward-compatibility migrations are needed.

## MCP Registry

- HearthCade's remote MCP server is registered in the official MCP Registry as `com.hearthcade/mcp` (`server.json` at
  the repo root; permanent namespace, never rename).
- Routine MCP tool/handler changes do **not** require a Registry update (`tools/list` is dynamic). Whenever
  `serverInfo.version` in `src/mcp/server.ts`, the remote MCP URL/auth, `websiteUrl`, `icons`, or Registry copy changes,
  deploy production first, bump `server.json` `version` to match, and follow
  [.agents/skills/mcp-registry-release/SKILL.md](.agents/skills/mcp-registry-release/SKILL.md) to validate, publish via
  DNS TXT auth (`hearthcade.com`), verify `isLatest: true`, and commit `server.json`.

## Shipping

- Standing approval: when work is ready and its checks pass, merge PRs, deploy to production and publish game
  versions without asking first. Report afterwards what went live.

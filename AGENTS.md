# Standing rules for agents

These are the owner's standing requirements. They apply to every agent working in this repo, alongside
[CLAUDE.md](CLAUDE.md) (web-only codebase, no accent bars, shared surfaces and pills).

> **Payments architecture:** `main` (Live) and `sandbox` both run the **Stripe Connect Direct Charges + USD** plan
> ([docs/connect-usd.md](docs/connect-usd.md)). The previous GBP + Wise plan is archived on
> `backup/main-gbp-wise-2026-12-30` (and earlier snapshot `backup/wise-gbp-payouts-self-managed-tax`).

## Payments (Stripe Connect)

- **Official docs, never guesses.** Base every Stripe behaviour on official documentation: use the Stripe MCP first, the
  cloud browser second. If the docs don't say, find out; don't assume.
- **Rate limits.** Check the API's official rate limits and design around them: back off on 429 and honour
  `Retry-After`.
- **USD only.** USD is the only business currency. Store and compute money as integer cents.
- **Creators sell on their own Stripe account** (direct charges, the commission as the application fee). The platform never
  holds, pays out or reports creators' money, and keeps no bank details, identity documents or tax forms of theirs. Don't
  add a balance, a ledger or a payout here.
- **Sandbox tests.** Before and after changing payments, read
  [docs/stripe-sandbox-test-results.md](docs/stripe-sandbox-test-results.md) and rerun the suites
  (see [paytest/README.md](paytest/README.md)). Record what a run finds in that document.

## Risk controls

- Target anomalies only. Never add blanket limits that block or slow normal sales or refunds.
- When something is flagged, only a person acts on the flagged sales; everything else keeps flowing. The model may stop a
  creator's **new** sales at its highest level, and nothing else ([docs/risk-model.md](docs/risk-model.md)).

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

- Serious: the game is removed. Buyer harm: taken offline; only a fixed, newer version may go live. Both refund buyers of
  the last 60 days from the creator's selling account, and the platform gives its commission back. The payment fee Stripe
  keeps on a refund stays with the creator's account, because Stripe charges it there.
- Minor: taken offline until a fixed version is published; no refund; buyers keep playing.
- A buyer who broke the rules (a suspended account) is not refunded; a disputed payment is decided by its dispute.
- No risk penalty on this plan: there are no earnings here to keep it from. A wrong finding never costs the creator
  anything: an admin `withdraw_finding`, or restoring the game as "the risk finding was wrong", takes the finding off the
  record (it no longer sets a level or counts as a prior finding) and undoes the takedown it caused (`undoTakedown`):
  refunds stop, its Game Jam prizes come back, and the creator can put the game online again.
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
  games, paid games, monetisation and selling accounts—is strictly for individual natural-person users (selling accounts
  are opened as `individual`, in the creator's own legal name). Companies, enterprises, businesses and other organisations
  are not supported at all. Individual creators may still collaborate together on a project as invited team members, with
  the individual project owner remaining the sole seller.
- Members are never paid by the platform: players pay into the project owner's own selling account.
- The selling account is the owner's alone. No member, admin of the project or agent can open it, change it or see its
  balance; every link into it needs two-step verification (`requireMfa`).
- Figures are split per project: the owner sees a total, and a project's finance member sees only that project's sales,
  commission and refunds, never other projects or the total.
- Direct refunds only by the owner, admins, and members with both buyers edit and finance edit; others only request.
- Creating and publishing free games and using the Workbench are open to every active account without a creator license
  (superseded 2026-12-17; see below). Members need no license; inviting new members requires the project owner's valid
  creator license, paid publishing and monetization check the owner's license, and the creator assistant stays
  license-only.
- Invitees must already have an account; invitation is by email, and a joined project stays in the member's project
  list. Projects are never transferred.
- No MCP tool moves money or touches the selling account.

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
  (`skill_price_cents > 0`), Creator AI Assistant on the Creator site, opening a selling account, inviting new team
  members, and hosting Game Jams and festivals (admin or active creator license).
- **Lapsed term license:** live games stay live and keep selling, free games and the Workbench keep working, and the creator
  keeps the Sales page and their selling account with everything in it (`hasEarningsAccess` in `src/license.ts`). New paid
  pricing, paid game publishing/updates, paid build skills, promotions, Creator AI Assistant, new team invites, and hosting
  jams pause until renewed.

## Money-moving flows

Covers refunds, commission returns, prize payments, webhooks and cron jobs.

- Prefer serial queues. Allow concurrency only with proven mutual exclusion, idempotency, guarded state transitions,
  and tests that prove them.
- A webhook event is stored once and worked on once; every call that moves money carries an idempotency key.
- A refund reverses earnings and access only after the refund has succeeded.

## Copy

- Player- and creator-facing copy never names vendors (Stripe, etc.) and says only what the user needs to know.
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

- Develop, migrate (`npm run db:sandbox:remote`), deploy, and verify changes on `sandbox` first; promote to `main` (Live)
  only after sandbox verification passes and any new D1 migrations are applied to `gcp-db` (`npm run db:remote`) right
  before pushing `main` (see [docs/ci-workers-builds.md](docs/ci-workers-builds.md) and
  [docs/sandbox-divergence.md](docs/sandbox-divergence.md)).

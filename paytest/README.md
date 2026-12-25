# Payments test harness (migrated to HearthCade Sandbox)

The payments test harness (`/t/*`) now runs directly on HearthCade's persistent 1:1 Mirror Sandbox Worker
**`game-creator-platform-sandbox`** (`https://sandbox.hearthcade.com`, configured in `wrangler.sandbox.jsonc`, backed
by `gcp-sandbox-db`). It is mounted inside `src/index.ts` strictly behind the compile-time `IS_SANDBOX` switch so
esbuild dead-code-eliminates 100% of `/t/*` and `PAYTEST_KEY` from production bundles (verified by
`npm run sandbox:verify-dce`).

Everything runs through the platform's real routes and modules against the Stripe and Wise **sandboxes** (and
TaxBandits sandbox). The `/t/` routes only create fixtures (test accounts, priced games), act as signed-in test
accounts (automatically routing `/api/admin/*` through `admin-sandbox.hearthcade.com` with an admin session cookie),
pay with Stripe's test payment methods, deliver signed webhook events, run scheduled jobs on demand, and read state.

> **Migration from `gcp-staging`**: Previously `paytest/deploy.sh` mutated `wrangler.jsonc` into a standalone
> `gcp-staging` `workers.dev` Worker without Assistant or `*--sandbox.hearthcade.app`. `paytest` now defaults to
> `https://sandbox.hearthcade.com` (`game-creator-platform-sandbox`) with a hard production guard refusing
> `hearthcade.com` / `gcp-db`. See [docs/sandbox.md](../docs/sandbox.md) for the `gcp-staging` retirement runbook.

## Sandbox only

The `/t/*` harness answers every request with `503` unless all of the following hold:

- `STRIPE_SECRET_KEY` is a test key (`sk_test_` or `rk_test_`) and `STRIPE_API_BASE` is `https://api.stripe.com`;
- `WISE_API_BASE` is `https://api.wise-sandbox.com`, with sandbox token and profile id;
- origins are NOT production hosts (`hearthcade.com`, `www.hearthcade.com`, `creator.hearthcade.com`, `admin.hearthcade.com`);
- `TAXBANDITS_ENV` is not `live`;
- `PAYTEST_KEY` (at least 24 characters) is set. Every `/t/` route requires it.

`GET /t/env` reports what it runs against (variable names only, Stripe `livemode`, Wise sandbox balances).

## Deploy

```sh
CLOUDFLARE_API_TOKEN=... bash paytest/deploy.sh
# or directly via npm:
npm run sandbox:deploy
```

`PAYTEST_ROTATE_KEY=1 bash paytest/deploy.sh` also rotates `PAYTEST_KEY` on `wrangler.sandbox.jsonc` and writes it to
`paytest/out/key` (gitignored).

## Console

`https://sandbox.hearthcade.com/t/?key=<PAYTEST_KEY>` opens the click-through payments test console.

## Routes

| Route | What it does |
| --- | --- |
| `POST /t/user` | Creates a test account through real sign-up (`role`: buyer, creator, admin). Creators get live priced games, 2FA, and an approved fixture payout profile. |
| `ALL /t/as/<user id>/<path>` | Calls any platform route as that account (`x-paytest-ip`, `x-paytest-country`, `x-paytest-region`, `x-paytest-fresh`). Automatically routes `/api/admin/*` through `admin-sandbox.hearthcade.com` with an admin session cookie. |
| `POST /t/pay` | Pays an order with a Stripe test payment method and delivers a signed `checkout.session.completed` webhook. |
| `POST /t/event` | Delivers a Stripe event signed with the sandbox webhook secret (optionally with signature faults). |
| `POST /t/wise-event` | Delivers a Wise event to the real webhook route signed with an ephemeral RSA key pair. |
| `POST /t/job`, `POST /t/cron` | Runs one scheduled job, or a whole cron lane, synchronously (`{ job: 'payouts', wise: {...}, max }`). |
| `POST /t/lease` | Takes or drops the payouts lease (`{ action: 'take' \| 'drop', holder, ms }`). |
| `POST /t/dispute` | Exercises partial chargeback handling via `applyDispute` on a real paid sandbox charge (`dp_paytest_*`). |
| `GET /t/exposure` | Reports current dispute/refund/withholding reserve exposure. |
| `POST /t/payout` | Runs one payout step (`bind`, `request`, `authorize`) with optional `faultyWise` edge overrides. |
| `POST /t/checks` | Runs admin payout review (`recordChecks`) with optional `faultyWise` acceptance overrides. |
| `POST /t/license-book` | Runs license refund/dispute bookings (`bookLicenseRefunds`, `bookLicenseChange`) for `/t/pay` licenses. |
| `GET /t/state` | Reads creator/buyer/purchase/events/users/books state. |
| `GET /t/mail` | Reads captured emails (`paytest_mail` / isolate outbox; full sandbox email inbox is also at `/__sandbox/inbox/email`). |
| `POST /t/mature` | Marks a creator's unheld earnings as immediately available. |
| `POST /t/sql` | Reads `gcp-sandbox-db` (writes require `x-paytest-write: 1`). |
| `ALL /t/stripe/<path>`, `ALL /t/wise/<path>`, `ALL /t/tb/<path>` | Direct sandbox API calls using `game-creator-platform-sandbox`'s test credentials. |
| `POST /t/unblock` | Clears Stripe sandbox Radar block lists. |

Never send raw card numbers to Stripe; use Stripe's test payment methods (`pm_card_visa`, `pm_card_createDispute`, etc.).

## Suites

```sh
PAYTEST_KEY=... bash paytest/run.sh            # every suite against https://sandbox.hearthcade.com
PAYTEST_KEY=... bash paytest/run.sh wise       # 04 to 09b
PAYTEST_KEY=... bash paytest/run.sh stripe     # 01 to 03b and 10 to 14
PAYTEST_KEY=... bash paytest/run.sh 05 07      # selected suites
cd paytest/tests && PAYTEST_URL=https://sandbox.hearthcade.com PAYTEST_KEY=... node 01-purchases.mjs
```

`run.sh` stores outputs in `paytest/out/` and refreshes `docs/wise-sandbox-test-results.md`. All existing Stripe
(`01`–`03b`, `10`–`14`) and Wise (`04`–`09b`) suites remain 100% intact and refuse any production `PAYTEST_URL`.

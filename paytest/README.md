# Payments test Worker (Stripe Connect + USD)

A test-only entry point for checking **Stripe Connect direct charges in US dollars** against the Stripe **sandbox**,
without signing in or clicking through the site. It is never deployed to production.

`paytest/index.ts` re-exports the production Worker (`src/index.ts`) and adds routes under `/t/`. Every purchase, refund,
dispute, selling account check, safety lock, and webhook goes through the platform's own routes and modules. The `/t/`
routes only make fixtures (test accounts, priced games, pool selling accounts), act as a signed-in test account, pay
with Stripe's test payment methods on the creator's connected account, deliver signed events for all three webhook
endpoints (`platform`, `connect`, `accounts`), run scheduled jobs on demand, and read state back.

## Sandbox only

The Worker answers every request with 503, and skips every scheduled run, unless all of this holds:

- `STRIPE_SECRET_KEY` is a test key (`sk_test_` or `rk_test_`) and `STRIPE_API_BASE` is `api.stripe.com`;
- `STRIPE_WEBHOOK_SECRET` and `STRIPE_CONNECT_WEBHOOK_SECRET` are set;
- its own origins are not `hearthcade.com`;
- `PAYTEST_KEY` (at least 24 characters) is set. Every `/t/` route needs it.

`GET /t/env` reports what it runs against (variable names only, Stripe `livemode`, configured `PAYTEST_ACCOUNTS` pool
selling accounts, and settings including `usd_prices_confirmed`).

## Deploy

```sh
CLOUDFLARE_API_TOKEN=... bash paytest/deploy.sh
```

The test database (`gcp-staging-db`) and KV namespace (`gcp-staging-oauth`) are found by name; `PAYTEST_D1_ID` and
`PAYTEST_KV_ID` override that. `PAYTEST_ROTATE_KEY=1` sets a new `PAYTEST_KEY` and writes it to `paytest/out/key`
(not committed).

Secrets are set once with `wrangler secret put -c wrangler.paytest.jsonc`:
`SESSION_SECRET`, `TEST_MAIL_TOKEN`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_CONNECT_WEBHOOK_SECRET`,
`STRIPE_ACCOUNTS_WEBHOOK_SECRET` (sandbox), `PAYTEST_KEY`, and `PAYTEST_ACCOUNTS` (comma- or space-separated list of
sandbox `acct_...` connected accounts already onboarded for testing).

Before running purchase suites, confirm `usd_prices_confirmed` is enabled on the staging Worker.

## Console

`https://<worker>/t/?key=<PAYTEST_KEY>` opens a click-through page to create test accounts, buy games with test cards or
open hosted Checkout, refund, inspect sales and selling account state, run jobs, and inspect Stripe events.

## Routes

| Route | What it does |
| --- | --- |
| `POST /t/user` | Creates a test account through real sign-up (`role`: `buyer`, `creator`, `admin`). Creators get live USD-priced games and a selling account from `PAYTEST_ACCOUNTS` (unless `seller: false`). |
| `POST /t/seller` | Assigns a selling account from `PAYTEST_ACCOUNTS` to an existing user. |
| `ALL /t/as/<user id>/<path>` | Calls any platform route as that account (`x-paytest-ip`, `x-paytest-country`, `x-paytest-region`, `x-paytest-fresh`). |
| `POST /t/pay` | Pays an order with a Stripe test payment method on the order's connected account (or platform account for licenses), with `application_fee_amount`, then delivers the signed `checkout.session.completed` event. |
| `POST /t/event` | Delivers a Stripe event signed for its endpoint (`platform`, `connect`, or `accounts`, optionally overridden via `endpoint` or with signature faults). |
| `POST /t/pull` | Reads recent events from Stripe's event log (platform + `PAYTEST_ACCOUNTS`) and v2 core events, and delivers each once to the webhook route. |
| `POST /t/job`, `POST /t/cron` | Runs one scheduled job (`stripe events`, `sale charges`, `sale risk retry`, `takedown awards`, `removal refunds`, `risk model`, `risk daily`) or a cron line and waits for it. Strips `env.AI` by default. |
| `POST /t/dispute` | Applies a synthetic partial dispute amount via `applyDispute` on a real paid charge (Stripe's sandbox only creates full-amount disputes). |
| `GET /t/state` | Returns selling account status, sales, skill sales, risk cases, orders, purchases, refund requests, payment failures, events, and job runs. |
| `GET /t/mail` | Returns the test mail outbox stored in D1 (last 500 messages). |
| `POST /t/sql` | Reads the test database (writes need `x-paytest-write: 1`). |
| `ALL /t/stripe/<path>` | Forwards to the Stripe sandbox API (`x-paytest-account` targets a connected account; `/v2/...` targets Accounts v2). |
| `POST /t/unblock` | Empties Radar block lists on the platform and `PAYTEST_ACCOUNTS` connected accounts. |

Never send a raw card number to Stripe, even a test card number. Always use Stripe's test payment methods (`pm_card_visa`,
`pm_card_createDispute`, `pm_card_refundFail`, etc.).

## Suites

```sh
PAYTEST_KEY=... bash paytest/run.sh            # every suite
PAYTEST_KEY=... bash paytest/run.sh connect    # 04, 05
PAYTEST_KEY=... bash paytest/run.sh stripe     # 01 to 03b, 10, 12 to 14
PAYTEST_KEY=... bash paytest/run.sh 01 04      # selected suites
cd paytest/tests && PAYTEST_URL=https://<worker> PAYTEST_KEY=... node 01-purchases.mjs
```

`run.sh` writes each suite's output to `paytest/out/<suite>.out` and generates `paytest/out/report.md` via
`paytest/report.mjs`. Pass `node paytest/report.mjs --write <doc>` to update a markdown file with `results:start` /
`results:end` markers (such as [docs/stripe-sandbox-test-results.md](../docs/stripe-sandbox-test-results.md)).

| Suite | Covers |
| --- | --- |
| `01-purchases` | Direct-charge Checkout gates, USD order split and `application_fee_amount`, webhook signature and endpoint checks (`platform` vs `connect`), Adaptive Pricing, currency/amount mismatch alerts, `sale charges` reader, declined cards, concurrent deliveries (games & licenses). |
| `02-refunds` | Self-service refunds & policy, connected-account refunds returning application fees (`refund_application_fee` and `returnRefundFees` for creator-initiated refunds), partial/pending/failed refunds (`Admin > Sellers` `failed_refunds`), frequent-refunder rule, admin refunds, refund origins, creator case refund, removal refunds. |
| `03-disputes` | Chargebacks won and lost on connected accounts (application fee returned once on loss), inquiries and early fraud warnings (no auto-refund; creator decides in Express Dashboard), creator notification mail. |
| `03b-partial-loss-takedown` | Lost partial chargeback inside a violation takedown window (USD): undisputed rest is not refunded, `chargeback_kept` copy preserved, takedown job finishes; real full loss refusal check. |
| `04-sellers` | Selling account onboarding gates, Accounts v2 configuration, Express Dashboard links, v2 thin webhook endpoint guards and sync, reset guard, account safety lock ("Was this you?"), and admin seller list/refresh/unlock. |
| `05-jam-prizes` | Hand-paid USD official Game Jam cash prizes: unlicensed claiming, W-9 / W-8BEN payee validation, sanctions check, withholding modes, start/release/paid/returned lifecycle, duplicate ref guard, printable winner record, annual CSV export. |
| `10-purchase-kinds` | Gifts, sale prices, `min_paid_price_cents`, coupons, single-use keys, bundles, Open Implementation (5%), paid build skills (5%), duplicate refunds on connected accounts, creator licenses on platform account. |
| `12-risk-model` | Connect + USD risk model: `sale charges` job, `off`/`shadow`/`flag` modes, L2/L3 escalation pausing new sales (`409 selling_paused`), appeals, reviewer pause/resume, card-only bans feeding `closed_relink_soft`, sale facts, fraud refunds, platform guard. |
| `13-scheduled-jobs` | All 5 cron lanes (`* * * * *`, `*/10 * * * *`, `4,14,...`, `7,17,...`, `17 3 * * *`), Stripe event inbox retry on connected accounts, scheduled commission change, expired gift requests. |
| `14-load-purchases` | 30 concurrent direct-charge purchases with repeated deliveries, metered under Stripe rate limits; verifies single USD purchase row, split integrity, `stripe_account`, zero 5xx. |

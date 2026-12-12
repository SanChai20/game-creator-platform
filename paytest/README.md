# Payments test Worker

A test-only entry point for checking payments and payouts against the Stripe and Wise **sandboxes**, without signing in
or clicking through the site. It is never deployed to production.

`paytest/index.ts` re-exports the production Worker (`src/index.ts`) and adds routes under `/t/`. Nothing is copied:
every purchase, refund, dispute, payout and webhook goes through the platform's own routes and modules. The `/t/` routes
only make fixtures (test accounts, priced games), act as a signed-in test account, pay with Stripe's test payment methods,
deliver signed events, run the scheduled jobs on demand and read state back.

## Sandbox only

The Worker answers every request with 503, and skips every scheduled run, unless all of this holds:

- `STRIPE_SECRET_KEY` is a test key (`sk_test_` or `rk_test_`) and the Stripe API base is `api.stripe.com`;
- `WISE_API_BASE` is exactly `https://api.wise-sandbox.com`, with a token and a profile id;
- its own origins are not `hearthcade.com`;
- `PAYTEST_KEY` (at least 24 characters) is set. Every `/t/` route needs it.

`GET /t/env` reports what it runs against (variable names only, Stripe `livemode`, the Wise sandbox balances).

## Deploy

```sh
CLOUDFLARE_API_TOKEN=... PAYTEST_D1_ID=<test D1 id> PAYTEST_KV_ID=<test KV id> bash paytest/deploy.sh
```

The script writes `wrangler.paytest.jsonc` from `wrangler.jsonc` (another Worker name, `workers.dev` only, the test D1,
R2 and KV, no service bindings), refuses to go on if that file still points at production, applies the migrations to the
test database and deploys. Secrets are set once with `wrangler secret put --config wrangler.paytest.jsonc`:
`SESSION_SECRET`, `TEST_MAIL_TOKEN`, `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` (sandbox), `WISE_API_BASE`,
`WISE_API_TOKEN`, `WISE_PROFILE_ID`, `WISE_WEBHOOK_PUBLIC_KEY` (Wise sandbox), `PAYTEST_KEY`.

Redeploy after every merge to `main`, so the tests always run the code that is live.

## Console

`https://<worker>/t/?key=<PAYTEST_KEY>` opens a click-through page: make accounts, buy with a test card or open hosted
Checkout, refund, see the creator's ledger, link a payout account, withdraw, move the Wise transfer through its states,
run jobs, and read the events and the books.

## Routes

| Route | What it does |
| --- | --- |
| `POST /t/user` | A test account through the real sign-up (`role`: buyer, creator, admin). A creator gets live priced games, two-factor sign-in and an approved payout profile (the platform's own sandbox fixture). |
| `ALL /t/as/<user id>/<path>` | Any platform route as that account (`x-paytest-ip`, `x-paytest-country`, `x-paytest-region`, `x-paytest-fresh`). |
| `POST /t/pay` | Pays an order with a Stripe test payment method, then delivers Stripe's own Checkout Session as a signed `checkout.session.completed`. |
| `POST /t/event` | Delivers a Stripe event signed with the deployment's webhook secret (optionally with a signature fault). |
| `POST /t/wise-event` | Delivers a Wise event to the real webhook route, signed with a key pair made in the Worker (Wise's private key is Wise's; real Wise deliveries are still checked against Wise's key). |
| `POST /t/job`, `POST /t/cron` | Runs one scheduled job, or a whole cron line, and waits for it. |
| `GET /t/state` | Balance, ledger, sales, payouts, events, books. |
| `POST /t/mature` | Moves a creator's unheld earnings to "available now" (saves waiting out the review period). |
| `POST /t/sql` | Reads the test database (writes need `x-paytest-write: 1`). |
| `ALL /t/stripe/<path>`, `ALL /t/wise/<path>` | The sandbox APIs with the deployment's own test credentials. |
| `POST /t/unblock` | Empties the sandbox's Radar block lists (a refund made as fraudulent blocks the test card). |

## Suites

```sh
cd paytest/tests
PAYTEST_URL=https://<worker> PAYTEST_KEY=... node 01-purchases.mjs
```

| Suite | Covers |
| --- | --- |
| `01-purchases` | Checkout creation and its refusals, the webhook's signature checks, what a paid session records, the commission split, fees. |
| `02-refunds` | Buyer refunds and the refund policy, admin refunds, partial refunds, failed and pending refunds. |
| `03-disputes` | Chargebacks won and lost, inquiries, early fraud warnings. |
| `04-payouts` | Payout account, quote, authorisation, cancel, the payout run, every hold. |
| `05-wise-webhooks` | The Wise webhook route: signatures, duplicates, refund amounts, payout failures, balance credits. |
| `06-payout-transfer` | A transfer's life at Wise: funded, sent, received, bounced back, refunded, cancelled. |

A check passes only on what is read back from the platform, Stripe or Wise. `FINDING` lines are behaviour that differs
from the design or the providers' documentation; `NOT TESTABLE` lines say what the sandbox cannot show, and why.

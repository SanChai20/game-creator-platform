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
CLOUDFLARE_API_TOKEN=... bash paytest/deploy.sh
```

The test database (`gcp-staging-db`) and KV namespace (`gcp-staging-oauth`) are found by name; `PAYTEST_D1_ID` and
`PAYTEST_KV_ID` override that. `PAYTEST_ROTATE_KEY=1` also sets a new `PAYTEST_KEY` and writes it to `paytest/out/key`
(not committed): that is how a session without the current key gets in.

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
| `POST /t/job`, `POST /t/cron` | Runs one scheduled job, or a whole cron line, and waits for it. `{ job: 'payouts', wise: {...}, max }` runs the payout run with chosen Wise answers (below). |
| `POST /t/lease` | Takes or drops the payouts lease (`{ action: 'take' \| 'drop', holder, ms }`), so a test can stage a payout without the scheduled run touching it. `POST /t/job` with `unhold: <holder>` passes that lease to its run and `rehold: { holder, ms }` has the run hand it back when it ends, inside the lease's own statements, so the scheduled run never finds it free in between. |
| `GET /t/exposure` | What the payout run adds to the reserve floor for open disputes (`disputeExposure`). |
| `POST /t/payout` | One payout step (`bind`, `request`, `authorize`) through the platform's own functions with chosen Wise answers. |
| `POST /t/checks` | An admin's review results through `recordChecks` (the function behind `POST /api/admin/payouts/profiles/:user/checks`) with chosen Wise answers to the acceptance call; `during` links another account inside that call. Bypasses only the admin sign-in and role check of the admin route. |
| `GET /t/state` | Balance, ledger, sales, payouts, events, books. |
| `POST /t/mature` | Moves a creator's unheld earnings to "available now" (saves waiting out the review period). |
| `POST /t/sql` | Reads the test database (writes need `x-paytest-write: 1`). |
| `ALL /t/stripe/<path>`, `ALL /t/wise/<path>` | The sandbox APIs with the deployment's own test credentials. |
| `POST /t/unblock` | Empties the sandbox's Radar block lists (a refund made as fraudulent blocks the test card). |

## Answers the sandbox cannot give

The Wise sandbox always answers, never refuses a funding, returns no name-check result and keeps its rates still. For
those cases `faultyWise` in `paytest/index.ts` wraps the real sandbox client and gives a chosen answer for one call: no
answer before or after the call reached Wise, a refused or only-accepted funding, a transfer Wise refuses to create, a
quote whose target amount is lower, a name-check result on a recipient that really is created (optionally one that needs acceptance), an acceptance call
Wise accepts or refuses, a 429. Every other call
goes to the sandbox, and the code that reacts is the production code. The plan's format is in the comment on
`faultyWise`.

## Suites

```sh
PAYTEST_KEY=... bash paytest/run.sh            # every suite, one after another
PAYTEST_KEY=... bash paytest/run.sh wise       # 04 and up
PAYTEST_KEY=... bash paytest/run.sh 05 07      # these two
cd paytest/tests && PAYTEST_URL=https://<worker> PAYTEST_KEY=... node 01-purchases.mjs   # one suite by hand
```

`run.sh` keeps each suite's output in `paytest/out/` and rewrites the results in
[docs/wise-sandbox-test-results.md](../docs/wise-sandbox-test-results.md), which also records what the sandbox taught
us and the issues these tests found.

| Suite | Covers |
| --- | --- |
| `01-purchases` | Checkout creation and its refusals, the webhook's signature checks, what a paid session records, the commission split, fees. |
| `02-refunds` | Buyer refunds and the refund policy, admin refunds, partial refunds, failed and pending refunds; who started a refund (an admin's does not count as the buyer's), a creator's refund from a purchase-help case (covered, or sent to the platform), removal refunds per order with backoff and a dead letter, the refund exchange check set aside. |
| `03-disputes` | Chargebacks won and lost, inquiries, early fraud warnings. |
| `04-payouts` | Payout account, quote, authorisation, cancel, the payout run, every hold. |
| `05-wise-webhooks` | The Wise webhook route: signatures, duplicates, refund amounts, payout failures, balance credits; cash matching of Wise credits to Stripe payouts (`payout.paid` / `payout.failed` delivered signed to the Stripe webhook). |
| `06-payout-transfer` | A transfer's life at Wise: funded, sent, received, bounced back, refunded, cancelled. |
| `07-payout-currencies` | Every enabled payout currency besides GBP: requirements, a recipient of the local type, the quote, funding, sent or returned. `PAYTEST_CURRENCIES=EUR,USD` limits it. |
| `07b-closed-currency-retest` | The currencies closed for payouts (JPY, MXN, IDR, HUF, AED) tried again with other recipient details Wise offers (another account type, other bank codes, a company), each to "sent and stays sent" or to where the sandbox stops it. The test Worker's settings are opened to every candidate for the run and put back. `PAYTEST_CURRENCIES` limits it. |
| `08-wise-quotes-funding` | Wise in depth: expired quotes and rate changes, the fee cap, no answer or a refusal at each step of creating and funding a transfer, webhooks out of order and under the lease, the payout queue and the rate limits; group PF: the checks read again before funding a transfer already made at Wise (pause, closed country, suspended account, risk review, safety check, earnings below the reserve), the reserve at funding, a missing funded entry repaired, racing authorisations, a Wise event whose lookup fails. `PAYTEST_ONLY=QA,FB,EC,PF,QD` runs some groups. |
| `09-wise-accounts` | Wise in depth, payout accounts: every name-check result (put on a recipient Wise really creates), the acceptance of a result that needs it (F10), account changes and the 48-hour wait, two creators sharing one Wise recipient (F8), locked details, a closed currency, US backup withholding through funding, sending and a return, W-8 expiry and renewal. Holds the payouts lease between its runs, as 08 does. `PAYTEST_ONLY=NA,AC,WH` runs some groups. |
| `09a-currency-gate` | The open payout currencies and countries: the code default against the open list in the results document, then, with the open list put in the test Worker's settings for the run, closed currencies and countries refused in payout details, the form's data, linking and withdrawing, and EUR still working to a quote. |

`07` and `08` open the payout countries closed with their currencies (JP, MX, IN, ID, AE) on the test Worker for their run
(`CANDIDATE_COUNTRIES` in `tests/lib.mjs`), because their test creators live there, and put the setting back after.
A closed-currency rerun of `07` by hand (`PAYTEST_CURRENCIES=JPY,MXN,IDR,HUF,AED`) can be kept as
`paytest/out/07a-closed-currencies-second-run.out`; the report picks up every `NN-` and `NNx-` output.

A check passes only on what is read back from the platform, Stripe or Wise. `FINDING` lines are behaviour that differs
from the design or the providers' documentation; `NOT TESTABLE` lines say what the sandbox cannot show, and why.

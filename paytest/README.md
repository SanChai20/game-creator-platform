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
| `POST /t/job`, `POST /t/cron` | Runs one scheduled job, or a whole cron line, and waits for it. `{ job: 'payouts', wise: {...}, max }` runs the payout run with chosen Wise answers (below). `{ job: 'risk model', max: 2 }` runs the platform's risk queue for at most that many creators (the scheduled run takes 40, which a request cannot finish behind a large queue). |
| `POST /t/lease` | Takes or drops the payouts lease (`{ action: 'take' \| 'drop', holder, ms }`), so a test can stage a payout without the scheduled run touching it. `POST /t/job` with `unhold: <holder>` passes that lease to its run and `rehold: { holder, ms }` has the run hand it back when it ends, inside the lease's own statements, so the scheduled run never finds it free in between. |
| `POST /t/dispute` | A dispute whose amount the sandbox cannot make, through `applyDispute` (`src/earnings.ts`) on a real paid charge: `{ payment_intent, id: 'dp_paytest_…', status, amount, balance_transactions? }`. Stripe's test disputes are always for the whole amount left on the charge, so a partial chargeback (review 2026-12-19 B8) is made this way; it stands in only for the webhook's `GET /disputes/<id>`. |
| `GET /t/exposure` | What the payout run adds to the reserve floor for open disputes (`disputeExposure`). |
| `POST /t/payout` | One payout step (`bind`, `request`, `authorize`) through the platform's own functions with chosen Wise answers. |
| `POST /t/checks` | An admin's review results through `recordChecks` (the function behind `POST /api/admin/payouts/profiles/:user/checks`) with chosen Wise answers to the acceptance call; `during` links another account inside that call. Bypasses only the admin sign-in and role check of the admin route. |
| `POST /t/license-book` | A creator license's refund and dispute bookings (`bookLicenseRefunds`, `bookLicenseChange` in `src/license.ts`) for a license paid through `/t/pay`: `{ payment, payment_intent, action: 'refunds' \| 'dispute' \| 'dispute_won' }`. Stands in only for the webhook's session lookup (`GET /checkout/sessions?payment_intent=`), which a `/t/pay` payment cannot satisfy; the payment intent must carry the license order's id in its Stripe metadata. |
| `GET /t/state` | Balance, ledger, sales, payouts, events, books. |
| `GET /t/mail` | The emails the platform would have sent (the last 200 in this isolate). The test Worker sends no real email: its `workers.dev` origin is no sending domain, so the `EMAIL` binding is left out and mail goes to this outbox. |
| `POST /t/mature` | Moves a creator's unheld earnings to "available now" (saves waiting out the review period). |
| `POST /t/sql` | Reads the test database (writes need `x-paytest-write: 1`). |
| `ALL /t/stripe/<path>`, `ALL /t/wise/<path>` | The sandbox APIs with the deployment's own test credentials. |
| `POST /t/unblock` | Empties the sandbox's Radar block lists (a refund made as fraudulent blocks the test card). |

Never send a full card number to Stripe, not even a test card number (`card[number]`, `/v1/tokens`, `/v1/payment_methods`): Stripe refuses it unless raw card data is allowed in the account's settings, which stays off. Use Stripe's test payment methods (`pm_card_visa`, `pm_card_createDispute` ...) or test tokens; a test card that has no `pm_card_` name can only be used on hosted Checkout.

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
PAYTEST_KEY=... bash paytest/run.sh wise       # 04 to 09
PAYTEST_KEY=... bash paytest/run.sh stripe     # 01 to 03 (with 03b) and 10 to 14 (results by hand in docs/stripe-sandbox-test-results.md)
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
| `03b-partial-loss-takedown` | A lost partial chargeback (the dispute via `/t/dispute`) in a takedown's window: no refund of the rest (owner, 2026-12-20), the copy stays, the job finishes; a real lost chargeback and Stripe's answer to a refund after it (`charge_disputed`). |
| `04-payouts` | Payout account, quote, authorisation, cancel, the payout run, every hold. |
| `05-wise-webhooks` | The Wise webhook route: signatures, duplicates, refund amounts, payout failures, balance credits; cash matching of Wise credits to Stripe payouts (`payout.paid` / `payout.failed` delivered signed to the Stripe webhook). |
| `06-payout-transfer` | A transfer's life at Wise: funded, sent, received, bounced back, refunded, cancelled. |
| `07-payout-currencies` | Every enabled payout currency besides GBP: requirements, a recipient of the local type, the quote, funding, sent or returned. `PAYTEST_CURRENCIES=EUR,USD` limits it. |
| `07b-closed-currency-retest` | The currencies closed for payouts (JPY, MXN, IDR, HUF, AED) tried again with other personal recipient details Wise offers (another account type, other bank codes), each to "sent and stays sent" or to where the sandbox stops it. The test Worker's settings are opened to every candidate for the run and put back. `PAYTEST_CURRENCIES` limits it. |
| `08-wise-quotes-funding` | Wise in depth: expired quotes and rate changes, the fee cap, no answer or a refusal at each step of creating and funding a transfer, webhooks out of order and under the lease, the payout queue and the rate limits; group PF: the checks read again before funding a transfer already made at Wise (pause, closed country, suspended account, risk review, safety check, earnings below the reserve), the reserve at funding, a missing funded entry repaired, racing authorisations, a Wise event whose lookup fails. group RQ (review 2026-12-19): an expired quote on a transfer waiting for cash is quoted again (A2), a CREATED funding drops an older deadline (A7). `PAYTEST_ONLY=QA,FB,EC,PF,QD,RQ` runs some groups. |
| `09-wise-accounts` | Wise in depth, payout accounts: every name-check result (put on a recipient Wise really creates), the acceptance of a result that needs it (F10), account changes and the 48-hour wait, two creators sharing one Wise recipient (F8), locked details, a closed currency, US backup withholding through funding, sending and a return, W-8 expiry and renewal. Holds the payouts lease between its runs, as 08 does. `PAYTEST_ONLY=NA,AC,WH` runs some groups. |
| `09b-final-settlement` | A final settlement with sales earnings and a claimed cash prize pays the sales earnings alone, then closes: a prize is no part of the balance or a withdrawal (2026-12-22; an admin pays it and records it, `src/prize-payments.ts`). The cash-prize switch is turned on for the run and put back. |
| `09a-currency-gate` | The open payout currencies and countries: the code default against the open list in the results document, then, with the open list put in the test Worker's settings for the run, closed currencies and countries refused in payout details, the form's data, linking and withdrawing, and EUR still working to a quote. |
| `10-purchase-kinds` | Every kind of purchase to the penny: gifts (friends only, own game refused, a duplicate gift refunded, a Stripe refund reversing it), sale prices and the minimum price (A/B), creator-funded coupons and their single use, keys, the complete-the-set bundle discount (each game a payment of its own), Open Implementation at 8%, paid build skills (delivered five times at once, a duplicate refunded), a second payment for the same order refunded, creator licenses (lifetime and term, a second license refunded). Stripe-side: results in `docs/stripe-sandbox-test-results.md`. |
| `11-stripe-payout` | A real sandbox Stripe payout: sales with Stripe's bypass-pending card to lift the available balance over Stripe's £200 minimum, `POST /v1/payouts`, then `payout.created` / `payout.paid` as Stripe delivers them, the `stripe_payouts` row, the journal and the cash-in-transit job. `PAYTEST_PAYOUT=po_...` follows a payout made earlier instead of making one. |
| `12-risk-model` | docs/risk-model.md rule by rule: the queue, modes and A/B settings, link (shared card), value transfer (red line), L2/L3, the creator's notice, review deadlines, appeals, a reviewer's pause, a shared Wise recipient and the "minors" ban feeding `closed_relink`, the sale facts (same network, Radar elevated, two weak facts, card testing, own game, refund as fraud), the platform guard. |
| `13-scheduled-jobs` | The three cron lines through the platform's own scheduled handler (`/t/cron`): which payment jobs each runs, the Stripe event inbox retry and give-up, the scheduled commission change, lapsed gift requests. |
| `14-load-purchases` | 30 purchases started at once through the buy route and the webhook (half delivered three times), Stripe calls metered under 20 a second; every order read back granted once, one ledger credit and one balanced journal entry each, no 5xx; Stripe 429s counted apart. `PAYTEST_LOAD_N`, `PAYTEST_LOAD_RPS`. |

`07` and `08` open the payout countries closed with their currencies (JP, MX, IN, ID, AE) on the test Worker for their run
(`CANDIDATE_COUNTRIES` in `tests/lib.mjs`), because their test creators live there, and put the setting back after.
A closed-currency rerun of `07` by hand (`PAYTEST_CURRENCIES=JPY,MXN,IDR,HUF,AED`) can be kept as
`paytest/out/07a-closed-currencies-second-run.out`; the report picks up every `NN-` and `NNx-` output.

A check passes only on what is read back from the platform, Stripe or Wise. `FINDING` lines are behaviour that differs
from the design or the providers' documentation; `NOT TESTABLE` lines say what the sandbox cannot show, and why.

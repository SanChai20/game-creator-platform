# Stripe sandbox test results

What was tested against the Stripe sandbox, what happened, and what it means for the live account. The checks go
through the platform's own routes on the test Worker, against Stripe's sandbox API, with Stripe's own webhook deliveries
and Stripe's test payment methods. Read this before changing checkout, refunds, disputes, early fraud warnings, the Stripe
webhook route or the Stripe jobs (`src/earnings.ts`, `src/refunds.ts`, `src/stripe.ts`, the Stripe parts of
`src/routes/api.ts`), and rerun the Stripe suites after the change. The Wise side is in
[wise-sandbox-test-results.md](wise-sandbox-test-results.md).

This document was put together on 2026-12-12 from the records listed under "Sources". No test was run to write it.
The same day the three Stripe suites were rerun on the test Worker built from main `1996c91` (15:07 to 15:13 UTC), and
again on main `5c7045a`, after the external-audit fix round (#527 to #545), at 18:06 to 18:17 UTC, and last on main
`63dac67` (with #546, #548, #549 and #557), at 20:35 to 20:54 UTC: "Results", "Cases", the audit fixes' rows under
"Findings and their state" and "Test rounds" now come from that last run. Later the same day (21:54 to about 23:40
UTC) five new suites were written and run on the test Worker with the `src/` of main `0071d59` (identical to `63dac67`):
`10-purchase-kinds`, `11-stripe-payout`, `12-risk-model`, `13-scheduled-jobs` and `14-load-purchases` (the load run);
their results are under "Results" (second table), "Cases" and "Findings from suites 10 to 14". On 2026-12-13 (00:31 to
00:52 UTC) `10-purchase-kinds` and `12-risk-model` were run again on the test Worker deployed from main `4c8fd43`, which
carries #561, the fix for F16 and F17; their rows under "Results", "Cases" and "Findings from suites 10 to 14" now come
from those runs. Later on 2026-12-13 (01:20 to 01:41 UTC) `10-purchase-kinds` was run again, twice, on the test Worker
deployed from main `9bab556` (#563, the fix for the F16 remainder, with a harness route added, `/t/license-book`), and
once more (01:47 to 01:54 UTC) on the test Worker deployed from main `54b6312` (#566, the fix for F18); its rows now come
from that last run. Every section names the
record it comes from. Where a record does not say something, this document says "not recorded". Unlike the Wise
document, no part of this one is written by `paytest/report.mjs`: that script skips the outputs of suites 01 to 03 and
10 to 14 (`!/^(0[123]|1[0-4])[a-z]?-/` in `paytest/report.mjs`), so update this document by hand after a run.

## Sources

| Record | Date | What it covers |
| --- | --- | --- |
| `paytest/out/01-purchases.out`, `02-refunds.out`, `03-disputes.out` (not committed); copies `/tmp/sbx/01-run-63dac67.out`, `02-run2-63dac67.out`, `03-run-63dac67.out` (session scratch space, not kept) | 2026-12-12, written 20:54, 20:49 and 20:53 UTC | The latest run of the three Stripe suites, on main `63dac67` (see "Test rounds") |
| `/tmp/sbx/02-run1-63dac67.out` (session scratch space, not kept) | 2026-12-12, 20:35 to 20:41 UTC, main `63dac67` | The first run of 02 on `63dac67`: two failures (P5, D4), both test flaws, fixed and rerun |
| `paytest/out/05-wise-webhooks.out` (not committed) | 2026-12-12, 21:06 to 21:10 UTC, main `63dac67` | Cash matching M1 to M6 (#546): Stripe's `payout.paid` and `payout.failed` delivered signed to the Stripe webhook, with Wise credits |
| `/tmp/sbx/01-run1-5c7045a.out`, `02-run1-5c7045a.out`, `01-purchases.out`/`02-refunds.out`/`03-disputes.out` of 18:10 to 18:17 UTC (session scratch space, not kept) | 2026-12-12, main `5c7045a` | The runs on `5c7045a`, 104 passed, 0 failed, whose results stood in "Cases" until the `63dac67` run |
| `/tmp/sbx/01-run1-5c7045a.out`, `02-run1-5c7045a.out` (session scratch space, not kept) | 2026-12-12, 18:06 to 18:12 UTC, main `5c7045a` | The first run of 01 and 02 on `5c7045a`: 01 had one failure (A17, a test flaw, fixed and rerun); 02 passed and was rerun only to reword H1 |
| `/tmp/sbx/prev-01-purchases.out`, `prev-02-refunds.out`, `prev-03-disputes.out` (session scratch space, not kept) | Copies of the `paytest/out` files of the run on main `1996c91` | The results that stood in "Cases" until the `5c7045a` run |
| `/tmp/sbx/old-01-purchases.out`, `old-02-refunds.out`, `old-03-disputes.out` (session scratch space, not kept) | Copies of the previous `paytest/out` files, taken before the rerun | The run on main `66b4726` (10:11 to 10:16 UTC), whose results stood in "Cases" until the rerun |
| `/tmp/sbx/s5/10-run1.out`, `10-run2.out`, `11-run1.out`, `11-run2.out`, `12-run1.out` to `12-run5.out`, `13-run1.out`, `13-run2.out`, `14-run1.out`, `npmtest.out`, probes `p1.mjs` to `p10.mjs` (session scratch space, not kept); the last run of each copied to `paytest/out/<suite>.out` (not committed) | 2026-12-12, 21:54 to about 23:40 UTC, main `0071d59` | Suites 10 to 14 and `npm test` (see "Test rounds") |
| `paytest/out/10-purchase-kinds.out` (not committed); copy `/tmp/sbx/10-run-566.out`, log `/tmp/sbx/run10-566.log`, deploy log `/tmp/sbx/deploy-566.log` (session scratch space, not kept) | 2026-12-13, 01:47:51 to 01:53:54 UTC, main `54b6312` (#566) | The latest run of `10-purchase-kinds`: F18 verified (LC5g2, LC5g3, LC5g4) |
| `paytest/out/env.json` (not committed) | Rewritten by every `paytest/run.sh` call | The test Worker's environment: Stripe test key, `livemode: false`, account `acct_1UljjyFQN3vs6qOu`, default currency GBP, `earnings_hold_days` 14, `platform_fee_percent` 15, `dispute_fee_cents` 2000 |
| `/tmp/sbx/f6probe.mjs` and its output (session scratch space, not kept) | 2026-12-12, main `1996c91` | A one-off check of F6 on the test Worker (not a suite) |
| `paytest/tests/01-purchases.mjs`, `02-refunds.mjs`, `03-disputes.mjs`, `10-purchase-kinds.mjs` to `14-load-purchases.mjs`, `paytest/README.md`, `paytest/run.sh` | In the repository | The suites, the test Worker and the runner |
| `/tmp/sbx/` on the machine that ran the tests (session scratch space, not kept) | 2026-12-12, 06:40 to 11:26 UTC | Earlier outputs: `results.log`, `results-ca01f54.log`, `suite/a.out`, `b.out`, `c.out`, `paytest-dc49100.log`, `02.out`, `03.out`, `paytest-66b4726.log`, `01b.out`, `01c.out`, `02b.out`, `03b.out` |
| `/mnt/project-files/payments-review-2026-12-12/sandbox-testing.md` | Updated 2026-12-12 | Coverage list: the hosted Checkout runs in a real browser, the three Stripe suites, the Wise suites, what is not testable, what is still to run |
| `/mnt/project-files/payments-review-2026-12-12/sandbox-findings.md` | 2026-12-12, main `66b4726` | Findings F1 to F12 and decisions D-a to D-c; F4, F5 and F6 come from the Stripe side |
| `/mnt/project-files/payments-review-2026-12-12/fix-list.md`, `reverify-findings.md` | 2026-12-12 | A read-only code review against the docs (S1 to S6, N1 to N9) and its rechecks. Not sandbox tests; used here only for what they ask the sandbox to check |
| Pull requests of `sanchai20/game-creator-platform` | 2026-11-18 to 2026-12-12 | Sandbox checks reported in PR bodies: #69, #71, #193, #415, #417, #423, #435, #438, #439, #442, #443, #448 (Stripe Connect era), #461 (Connect removed), #509 (fixes for F1 to F9), #514 (the test Worker and suites) |
| `docs/stripe.md` "4. Test in the sandbox" | In the repository | The manual sandbox check (cards 4242 and 0259) |

Places checked that hold no Stripe sandbox test results:

- `/mnt/project-files/stripe-sandbox-test/` (2026-12-09): a translation and legal-page patch from the Stripe Connect era
  (`draft-contact-and-terms.patch`) and a one-line note of a creator's live connected account taken before a sandbox
  test. No test results.
- `/mnt/project-files/payments-v5-review/review-2026-12-11.md`: a review of the live Stripe setup and the legal pages
  (read only). No sandbox tests.
- `/mnt/project-files/audit-2026-12-06/`: a security review of creator tools and publishing. Nothing on Stripe tests.
- `/mnt/project-files/game-refunds/`, `purchase-help/`, `gifting/`, `creator-license/`: screenshots only (2026-11-19
  to 2026-12-09). No text record of a test.

## How to rerun

```sh
# 1. Put the code under test on the test Worker (finds its database and KV by name; never touches production)
CLOUDFLARE_API_TOKEN=... bash paytest/deploy.sh
# 2. Run the Stripe suites (01 to 03 and 10 to 14), one after another
PAYTEST_KEY=... bash paytest/run.sh stripe
# 11 again, following a payout made earlier instead of making a new one
cd paytest/tests && PAYTEST_PAYOUT=po_... node 11-stripe-payout.mjs
```

- Test Worker: `gcp-staging`, https://gcp-staging.sanchai-a65.workers.dev. See [paytest/README.md](../paytest/README.md)
  for the routes, the console and the deploy. The Worker answers 503 unless `STRIPE_SECRET_KEY` is a test key and the
  Wise base is the Wise sandbox.
- `PAYTEST_KEY` is a Worker secret; `paytest/run.sh` reads it from `paytest/out/key` when it is not set (see the Wise
  document, "How to rerun").
- Each suite's output goes to `paytest/out/<suite>.out`. Lines start with PASS, FAIL, FINDING, NOT TESTABLE, NOTE or
  SUMMARY. Copy the new results into this document by hand.
- Stripe sandbox: account `acct_1UljjyFQN3vs6qOu`, API version `2026-11-18.endive`, a webhook to the test Worker with the
  same 22 events as live (`sandbox-testing.md`).
- `03-disputes` first empties the sandbox's Radar block lists (`POST /t/unblock`), because a refund made as fraudulent
  blocks the test card (`paytest/README.md`).
- Test payment methods the suites use: `pm_card_visa`, `pm_card_chargeDeclined`, `pm_card_pendingRefund`,
  `pm_card_refundFail`, `pm_card_createDispute`, `pm_card_createDisputeInquiry`,
  `pm_card_createDisputeProductNotReceived`, `pm_card_createIssuerFraudRecord`, and in 10 to 14 also
  `pm_card_bypassPending`, `pm_card_mastercard`, `pm_card_visa_debit`, `pm_card_mastercard_debit`,
  `pm_card_riskLevelElevated`, `pm_card_amex` (read from `paytest/tests/*.mjs`).
- `12-risk-model` and `13-scheduled-jobs` change settings and put them back in a `finally` (then wait 16 s for the
  settings cache). `12` runs the risk daily pass, which queues every creator with recent sales or active signals: on the
  test Worker that was 540, later 721 creators, and the scheduled runs drained them at about 5 to 7 a minute. `12`
  therefore moves the creator under test to the front of `risk_jobs` (SQL) and runs the queue two creators at a time
  (`/t/job {job: 'risk model', max: 2}`, added to the harness in this round), after any scheduled run that started
  before the last settings change has ended.
- Hosted Checkout in a real browser is not part of the suites. It was run by hand once (see "Hosted Checkout in a real
  browser"); how it was driven is not recorded.

## What the sandbox taught us (keep in mind for live)

| Fact | Where it was seen |
| --- | --- |
| Stripe's fee on a £4.99 GBP card sale was 34p; on a £19.99 sale paid with a French card in EUR it was 108p. The fee is read later by the "processing fees" job, not at the sale. | `01-purchases` A14; hosted Checkout H1, H2 |
| Adaptive Pricing: £1.99 was shown as EUR 2.39, £4.99 as USD 6.71, £19.99 as EUR 24.91, £25 as USD 33.60; the sale is booked in GBP at the order amount. | `01-purchases` A8; hosted Checkout H1, H2, H3b |
| A chargeback made with `pm_card_createDispute` opens as `needs_response`, reason `fraudulent`, and Stripe takes the amount and a 2000p dispute fee from the balance (`[[-499,2000]]`). | `03-disputes` C1; `results.log` |
| An inquiry (`pm_card_createDisputeInquiry`) opens as `warning_needs_response`; after escalation Stripe shows it as `needs_response`. | `results.log`, `results-ca01f54.log` C4, C4b |
| Stripe refuses a refund on a payment with an open chargeback: 400 `charge_disputed`. | `results.log` C1 note; `03-disputes` C7 note |
| A refund made with reason `fraudulent` (the automatic refund after an early fraud warning) puts the card on Stripe's block list, as Stripe documents, so that card cannot buy again. In the sandbox this also blocks the test card for the next run. | `03-disputes` D3; `sandbox-findings.md` "Not defects"; `paytest/README.md` `/t/unblock` |
| With `pm_card_refundFail` the refund first answers succeeded and is later reported `failed` with `expired_or_canceled_card`. A partial refund on that card does the same (£5 of £19.99: succeeded, then failed within the run). With `pm_card_pendingRefund` the refund stays pending until Stripe reports it succeeded. | `02-refunds` B6, B7, B9 |
| A 3DS challenge that fails leaves the session open with `payment_intent_authentication_failure`; it can be paid on the same session afterwards. A declined card gives `generic_decline` and the same session can then be paid with another card. | Hosted Checkout H3a, H3b, H4a, H4b |
| Payment methods shown on hosted Checkout: Card, WeChat Pay, Google Pay, Klarna, Bank, Apple Pay, Link, Amazon Pay for USD; Card and Google Pay for EUR and GBP. Alipay is absent (excluded by the platform); crypto is absent after the owner switched it off. | Hosted Checkout H5 (main `6c8be6f`) |
| The sandbox sometimes answered HTTP 500 when a test payment was made, although the payment had succeeded at Stripe. | `results.log` notes "found after Stripe's 500: true" |
| One `03-disputes` run produced, within 30 minutes: `payment_intent.succeeded` x80, `charge.refunded` x42, `refund.created` x42, `refund.updated` x44, `refund.failed` x3, `charge.dispute.created` x14, `charge.dispute.updated` x8, `charge.dispute.closed` x8, `charge.dispute.funds_withdrawn` x8, `charge.dispute.funds_reinstated` x2, `radar.early_fraud_warning.created` x4, `payment_intent.payment_failed` x1. | `03-disputes` last note |
| `checkout.stripe.com` could not be reached from the development container, so the gift tests paid with test-mode PaymentIntents delivered as signed `checkout.session.completed` events. | PR #193 |
| A Stripe payout needs at least £200 (`amount_too_small`: "Amount must be no less than £200.00") and the available balance (`balance_insufficient`). The sandbox's available GBP balance was -8127p while 9,777,495p was pending. Sales paid with `pm_card_bypassPending` are available at once (four £99.99 sales lifted it to 30629p). | Probes before `11-stripe-payout`; `11` P1 |
| A sandbox payout (`po_1UlyUVFQN3vs6qOugKjfx2k9`, 20000p, arrival date two days ahead) was `paid` within a second. Stripe sent `payout.updated` x2, `payout.paid` and then `payout.created`: `payout.created` can arrive after `payout.paid`. The account's test bank account is `ba_1UljlAFQN3vs6qOuahKirpzW`; the test Worker's key cannot list external accounts (`more_permissions_required`). | `11-stripe-payout` |
| `pm_card_visa` has one card fingerprint for every payment, so any account that pays with it "shares a card" with every buyer who does; `pm_card_riskLevelElevated` gives Radar `elevated`; `pm_card_visa`, `pm_card_visa_debit`, `pm_card_mastercard` and `pm_card_mastercard_debit` are four different fingerprints. | `12-risk-model` RL0, RF4, RF6 |
| Stripe still refuses a refund (400 `charge_disputed`) on a charge whose chargeback was lost, not only while it is open (a £1 refund on a £10 charge after `losing_evidence`, 2026-12-20). The sandbox opens every dispute for the whole amount left on the charge, so whether a lost *partial* chargeback leaves its undisputed rest refundable could not be seen; so the owner decided (2026-12-20, Refund Policy section 6) that the rest of a lost partial chargeback is never refunded; the takedown no longer tries (B8 refund removed). | `03b-partial-loss-takedown` PL2 |
| Stripe answers 404 "No such notification" for an event id it does not have. | `13-scheduled-jobs` SE2 |
| The Wise sandbox takes any 8-digit account number at sort code 231470. The fixed UK test accounts of the Wise suites (231470/28821822, 404784/70872490) are linked by hundreds of earlier test creators (the largest loose-hash group had 238), so a new creator on them is linked to all of those at once. | Probe `p6.mjs`; `12-risk-model` first run (RS1, RS2) |
| A checkout opened during a scheduled commission change whose date has come uses the new rate before the job makes it current (`ratesAt`). | `13-scheduled-jobs` CC1 |
| Stripe Connect era, no longer relevant since Connect was removed (PR #461): the sandbox refused `type: express` accounts for a new platform; Managed Payments was on by default and refused the Checkout; a v2 account in DE or JP asking only for `stripe_transfers` was refused with `capability_not_available_without_other_capability`; Stripe answers 403, not 404, for an account of the other mode; Stripe accepts a manual payout while the schedule is automatic. | PRs #69, #417, #435, #423 |

## Findings and their state

From `sandbox-findings.md` (Stripe side) and PR #509. "Fixed" below means fixed on main by the named PR; "verified" means
the behaviour was read back on the test Worker built from main `1996c91` (2026-12-12, after #509).

| Id | Finding | Seen in | State |
| --- | --- | --- | --- |
| F4 | A buyer's refund request during an open chargeback is sent to Stripe, which refuses (`charge_disputed`); the request is left `pending` / `refund_failed` in the admin queue. | `03-disputes` C7 | Fixed in #509. Verified: `03-disputes` C7b, the request is answered 409 `refund_disputed` before anything is recorded or sent to Stripe (no `refund_requests` row, no Stripe refund, the sale stays paid). The automatic refunds of small inquiries (`03-disputes` C3, C8) still go through; a buyer's own request during an inquiry, which the fix still lets through, is not exercised by the suites. |
| F5 | The "processing fees" job handles 10 sales per run in no order; with a backlog a new sale was not reached by a run of 50. | `01-purchases` A14 in `01b.out` (`"job":50,"processing_cents":null`) | Fixed in #509. Verified as far as the sandbox's backlog allows: `01-purchases` A14b, with 10 older sales waiting for their fee the new sale's fee was read by the first run (14 rows handled). The backlog was below one batch of 50, so the order under a larger backlog and the stop after 20 failed lookups were not exercised. |
| F6 | A withdrawal stopped because the risk model held the creator's sales says "a refund or dispute changed your earnings". | Payout run during the sandbox tests (`sandbox-findings.md`) | Fixed in #509. Verified by a one-off check (`/tmp/sbx/f6probe.mjs`): an authorised withdrawal whose sale was then held for review (the hold written with SQL the way `holdSale` writes it, because the risk model's own hold cannot be timed between authorisation and run) was cancelled by the payout run before anything went to Wise, with the note "Stopped before sending: your cleared earnings went down (a refund, a dispute, or sales placed under review)", and its amount came back once. Not part of a suite. |

Findings F1 to F3 and F7 to F12 are Wise findings: see the Wise document.

The external audit's fix round (main `5c7045a`) changed two Stripe-side paths. Both were checked on the test Worker built
from `5c7045a`:

| PR | Change | State |
| --- | --- | --- |
| #527 (audit R03, E01 to E03) | One payment applied twice at the same moment is never a duplicate: `grantLicense` reads the payment's own ref again before answering `already_licensed` (which the caller refunds); `recordPurchase`'s loser returns false; a failed refund after a repurchase alerts an admin | Verified: `01-purchases` A16 (a game's paid session delivered five times at once: one sale, one ledger credit, one journal entry, no Stripe refund) and A17 (a creator license's paid session five times at once: one paid payment, no refunded duplicate, no Stripe refund, the account licensed). The repurchase-then-refund-fails path (E03) is not exercised by the suites |
| #533 (audit R14, E04, E06) | A partial refund that succeeded and then failed gives the creator's share back; a sale is written with a "risk check pending" hold, cleared once its risk check has run; a check that never finished is run again by the next delivery of the payment | Verified: `02-refunds` B9 and B9b (Stripe's refund-fail card, a £5 partial refund at Stripe: first succeeded, 424p taken back; then reported failed, refunded total back to 0, 424p back once as `refund_failed`, journal balanced); H1 (a new sale has no hold left once its paid event is answered); H2 (a sale left "risk check pending" with its credit held, staged with SQL, is finished by the next delivery of the same payment). The pending hold inside the sale's own write cannot be seen from outside (the check runs in the same request) |

The fixes merged after `5c7045a` that change Stripe-side paths, checked on the test Worker built from main `63dac67`
(deployed 18:42 UTC, migrations 0110 to 0112 applied):

| PR | Change | State |
| --- | --- | --- |
| #549 (audit E05) | A refund the platform made on its own (an admin's, a removal's) is recorded with its origin and no longer counts as the buyer's: not towards the frequent-refunder limit, and it does not make a later purchase of the game final. A case refunded by an admin at the buyer's request still counts as the buyer's | Verified: `02-refunds` E1 (an admin refund is stored with origin `admin`), E1b (the buyer buys the game again and their own refund of it is settled at once, origin `buyer`, decided `auto`; compare B2, where after the buyer's own refund the game bought again is final), E2 (three admin refunds with the limit at 3: the buyer's next own refund is still automatic and the account keeps self-service). The admin-at-the-buyer's-request path (`adminAct`, origin `buyer`) is not exercised: the case refund in C2d reuses the creator's open request, which keeps origin `creator` |
| #557 (audit R16) | A creator's refund from a purchase-help case that their earnings cannot cover becomes a pending request (`creator_short`, origin `creator`) that holds the sale's credit, the case goes to the platform, and the admin's refund button sends it once; covered refunds as before | Verified: `02-refunds` C1 (covered: one Stripe refund at once, case resolved as refunded), C2 (earnings 699p after an admin debit of £10 through the adjustment route, share 1699p: nothing at Stripe, request pending `creator_short`, case escalated), C2b (the 1699p share no longer cleared while it waits), C2c (a second press refused 409 `refund_in_progress`), C2d (the admin's case refund: one Stripe refund, the same request refunded, the creator's total -1000p). The emails to the buyer and to support are not recorded anywhere the suite can read |
| #548 (audit R15) | Removal refunds run per order with a growing wait (2, 4, 8 ... minutes, at most 6 hours) and are set aside after 8 failed attempts; a refund's exchange check waits likewise and one that can never be done is set aside at once | Verified: `02-refunds` D1 (a game removed by an admin with three paid sales, the middle one's payment changed with SQL to a payment intent Stripe does not have: the other two are refunded with origin `removal`, the failing one stays paid with 1 attempt and a retry 118 s on), D2 (a run before the retry time leaves it alone), D3 (attempts 7 set with SQL: the eighth failure sets it aside, the game's refund flag is cleared), D4 (a refund's currency set to USD with SQL on a GBP sale: set aside the first time a run reaches it, `fx_retry_at` 8.64e15, not tried again). Not testable: the wait for a settled balance transaction (D5); the admin emails are not recorded |
| #546 (audit R13) | A Wise credit is matched to a Stripe payout only when the pair is the one answer within 5 days of the expected arrival | Verified in the Wise suite `05-wise-webhooks` M1 to M6, with Stripe's `payout.paid` and `payout.failed` delivered signed to the real Stripe webhook (a unique pair matches in either order; two payouts or two credits of one amount, or a credit 10 days from the arrival, do not; the reconcile job's retry matches none of them). No real Stripe sandbox payout was made |

The code review items that ask for a sandbox check (`reverify-findings.md`, "For the sandbox tests"):

| Item | State |
| --- | --- |
| S6: a refund of an Adaptive Pricing payment, to confirm Stripe refunds at the original rate (no FX difference) | Not recorded as run. No suite refunds an Adaptive Pricing payment. |

Findings from suites 10 to 14 (main `0071d59`, 2026-12-12). Both were fixed in #561 (main `4c8fd43`) and verified on
the test Worker deployed from it on 2026-12-13; the "State" column says how. The F16 remainder (a partial refund of a
license) was fixed in #563 (main `9bab556`) and its bookings verified the same day; F18 was found while verifying it,
fixed in #566 (main `54b6312`) and verified the same day.

| Id | Finding | Expected (source) | Seen in | Responsible code | State |
| --- | --- | --- | --- | --- | --- |
| F16 | A creator license sale and its refunded duplicate leave no `finance_journal` entry. The lifetime license (5000p, payment `pay_wd6j9b6sxqy9x5h3` in the last run, `pay_in923iprgap28kuy` in the first) and the term license paid afterwards and refunded as a duplicate (1000p): no journal rows under the payment, its session, its payment intent or its order. The money is in the Stripe balance, and a Stripe payout takes the whole payout amount out of `stripe_clearing`, so `stripe_clearing` goes below what it holds by every license sale. | `docs/payments-gbp.md` "Ledger": "every money movement has a balanced `finance_journal` entry" | `10-purchase-kinds` LC5 (both runs) | `src/license.ts` `grantLicense` (line 75) writes only the `payments` row; `src/routes/api.ts` `applySession` license branch (lines 2360 to 2372) and its duplicate refund write no journal; `recordPurchase` (`src/earnings.ts`), the sale journal, is not used for licenses; `src/cash.ts` line 29 books a payout as `cash_in_transit` + / `stripe_clearing` - | | Fixed in #561; verified on `4c8fd43` (2026-12-13): `10` LC5, the lifetime license (payment `pay_cqxxjrgts9e77pqx`, 5000p, tax 0) is booked once although its paid session was delivered five times at once, entry `<payment>:license_sale`: `stripe_clearing` +5000, `platform_license` -5000 (no `tax_payable` line: the sandbox has no tax), written with the `payments` row (same `created_at`); LC5b, the refunded duplicate (1000p) books `license_sale` and `license_refund`, `stripe_clearing` nets to 0; LC5c, the duplicate's session delivered three more times adds nothing; LC5d and LC5e, an admin grant and a free license book nothing. Open remainder: LC5q, a partial refund of a license (1000p of 5000p, `re_3Um0mTFQN3vs6qOu18kIv37X`, succeeded, its `charge.refunded` processed) books nothing: the payment keeps only its `license_sale` entry, so `stripe_clearing` stays +5000 for 4000p left in Stripe (`handleStripeEvent` calls `revokeCreatorFee` only for a whole refund; `bookLicenseChange` books only the whole sale reversed). The full refund's `license_refund` is not shown (LC6, not testable: the license lookup needs a hosted Checkout payment). Remainder fixed in #563; verified on `9bab556` (2026-12-13, 01:33 to 01:41 UTC), the bookings only: `10` LC5q, a partial refund of the lifetime license (payment `pay_vuj77kdin8redqs8`, 1000p of 5000p, `re_3Um1jcFQN3vs6qOu0kzK2GNp`) is booked once as `<payment>:license_refund:<refund id>` (`stripe_clearing` -1000, `platform_license` +1000, evidence `stripe refund <id>`), `stripe_clearing` 4000 = what remains at Stripe, the license kept; LC5q2, the same `charge.refunded` delivered again and the booking run again add nothing; LC5r, a second partial refund (1500p) gets its own entry once (2500 left = Stripe); LC6b, the rest (2500p) brings `stripe_clearing` for the sale to 0 = Stripe, `platform_license` nets to 0; LC5b2, the refunded duplicate gains nothing; LC5f/LC5f2, a refund on the refund-fail card is booked while succeeded and put back once as `license_refund_failed:<id>` when Stripe turns it failed (`expired_or_canceled_card`), `stripe_clearing` back to 1000 = Stripe; LC5g, a real lost dispute (`du_1Um1kVFQN3vs6qOuk3hUjTkY`) takes out the 1000p still booked; LC5t, after 2500p of refunds a lost dispute takes out 2500 and a won one puts it back. Not shown: the webhook reaching these bookings itself and a full refund or lost dispute taking the license back (LC5q-w, LC5g-w, LC6, not testable: the license lookup needs a hosted Checkout payment); the bookings were run through `/t/license-book`, which stands in for that lookup only. |
| F17 | A case that steps from L2 to L3 keeps its L2 review deadline. Creator Y on a shared payout account was L2 for `shared_recipient` (due 2026-12-19 00:00, `risk_review_sla_hours_l2` 120 business hours); after X's "minors" finding Y got `closed_relink` (conclusive) and went to L3 (run 4 at 22:53, run 5 at 23:20 UTC), still due 2026-12-19 00:00, which the creator is shown as the pause's end; `risk_review_sla_hours_l3` (72 business hours) gives 2026-12-17 00:00. A case that reaches L3 straight from L0 or from a red-line L2 (24 h) gets a deadline within 72 h (`12` RV4b, RP2). | `docs/risk-model.md` levels table: "L3 Restricted \| ... review within `risk_review_sla_hours_l3`" | `12-risk-model` RF2b (run 4 and run 5; see the 12 section) | `src/risk.ts` `updateCase`: `const due = level >= 2 ? (prev && prev.level >= 2 && prev.review_due_at ? prev.review_due_at : at + businessHours(at, sla)) : null` | | Fixed in #561; verified on `4c8fd43` (2026-12-13): `12` RF2a, Y evaluated again at L2 keeps its due date (2026-12-19 00:00) and `level_since`; RF2b, Y escalated to L3 at 00:49:49 UTC is due 2026-12-17 00:00, the earlier of the L2 date and 72 business hours from the escalation, and the creator is shown that date; RF2c, evaluated again at L3, unchanged; RV4b, a red-line L2 deadline (2026-12-15 00:00) already earlier than the L3 one is kept exactly. |
| F18 | A license dispute booked when nothing is still booked for the sale throws instead of booking nothing. After the real lost dispute on payment `pay_vz6wjp8pdxgchixp` was booked (`stripe_clearing` 0 for the sale), `bookLicenseChange(..., 'license_dispute')` run again failed with `D1_ERROR: No SQL statements detected` and booked nothing (journal rows 4 then 4). | #563: "A lost dispute takes out what is still booked for the sale"; nothing still booked should book nothing, as `bookLicenseRefunds` does | `10-purchase-kinds` LC5g2 (`9bab556`) | `src/license.ts` `bookLicenseChange`: the lost-dispute query gives only zero lines, `journal()` (`src/earnings.ts`) drops zero lines, and `env.DB.batch([])` is called with no guard (`bookLicenseRefunds` has `if (stmts.length)`); the same for a won dispute with no `license_dispute` entry | Fixed in #566 (`bookLicenseChange` runs the batch only when `journal()` gives statements, for both `license_dispute` and `license_dispute_won`); verified on `54b6312` (2026-12-13, 01:47 to 01:54 UTC), through `/t/license-book`: `10` LC5g2, the real lost dispute `du_1Um1wqFQN3vs6qOuvNvCluqz` on payment `pay_a37gutgwxg9ka6fd` booked once (LC5g, `stripe_clearing` 0 for the sale) and booked again answers 200 `{ok: true}` with no error, journal rows 4 then 4, unchanged row for row, still one `license_dispute` entry; LC5g3, a won dispute on the refund-fail term license `pay_fmttbxaybbgsbfc4` (no `license_dispute` entry, `stripe_clearing` 1000) answers 200 `{ok: true}`, rows 6 then 6, no `license_dispute_won` entry; LC5g4, a lost dispute on the refunded duplicate `pay_846g6cbmkkagtbnb` (refunded in full, `stripe_clearing` 0, 0 left at Stripe) answers 200 `{ok: true}`, rows 4 then 4, no `license_dispute` entry. No Stripe event of the run in error. Not shown through a Stripe event (the webhook's session lookup, LC5g-w, LC6). |

Older findings from sandbox testing in the Stripe Connect era (PRs #435, #438, #439, #442, #448, 2026-12-09) were fixed
in those PRs. Stripe Connect was removed afterwards (PR #461); what of those fixes still applies is not recorded.

## Not testable in the sandbox, and not yet run

| Item | Why | What covers it instead |
| --- | --- | --- |
| A Stripe payout landing in the Wise GBP balance and being matched to it | The Stripe sandbox and the Wise sandbox are separate systems; a sandbox payout moves no money into a sandbox Wise balance (`11-stripe-payout` P8) | The Wise side with signed `balances#update` credits (`05-wise-webhooks` B1 to B3). The owner agreed to this split (`sandbox-testing.md`). The live route was not proven either: the live bank account's status was still `new` on 2026-12-11 (`review-2026-12-11.md`) |
| A Stripe sandbox payout to the test GBP bank account | Run since `0071d59`: `11-stripe-payout` (20000p, paid, booked once on `payout.paid`) | A failed sandbox payout (`payout.failed` from Stripe itself) was not made: the account's bank account cannot be changed to a failing test account without changing the sandbox account's settings. `payout.failed` is exercised with signed events in `05-wise-webhooks` M1 to M6 (#546) |
| Crypto payment methods | Switched off in the sandbox and in live | Not in scope |
| Gifts, build-skill purchases, creator license, sale prices, discount codes and keys, bundles, duplicate-payment refund, Open Implementation 8%, Stripe inbox retry, the scheduled commission change | Were "Still to run" in `sandbox-testing.md` | Run since `0071d59`: `10-purchase-kinds` and `13-scheduled-jobs`. Creator refunds from a purchase-help case are `02-refunds` C1 to C2d |
| Still not run: a refund of a foreign-currency (Adaptive Pricing) sale (S6 above), the admin money pages, a buyer's own refund request during an inquiry (F4), the repurchase-then-refund-fails path (E03), an admin's case refund at the buyer's request (`adminAct`, #549) | Not in any suite | Unit tests below |
| A refunded or lost-dispute creator license taking the license back, and the webhook reaching the license bookings (`10` LC6, LC5q-w, LC5g-w) | `revokeCreatorFee`, and since #563 the partial-refund booking in `handleStripeEvent`, find the license through Stripe's `GET /checkout/sessions?payment_intent=`; the harness pays a separate PaymentIntent and delivers the session as a signed event, so Stripe's own session stays open with no payment intent and the lookup finds nothing. Paying the hosted Checkout page from the test runner was tried on 2026-12-13: `checkout.stripe.com` is not allowed by the runner's network settings | Needs a payment on the hosted Checkout page. The bookings themselves (`bookLicenseRefunds`, `bookLicenseChange`) are run on Stripe's real refunds and disputes through `/t/license-book` (`10` LC5q to LC5g); `tests/license.mjs` covers a grant marked refunded being taken back (`syncLicense`), not the Stripe lookup |
| Tax at each step (`10` TX1) | Turning `stripe_tax_enabled` on needs tax registrations in the Stripe Dashboard, a change to the sandbox account | No sandbox case; every sandbox sale had `tax_cents` 0 and no `tax_payable` line |
| A HearthCade-funded discount, and one payment for a whole bundle (`10` CP11, BD0) | Neither exists in the code: every discount is the creator's (`funded_by: creator`, subsidy 0), and a bundle is a discount on each game bought on its own | Not applicable while the features do not exist |
| A Radar `highest` rating holding a sale (`12` RF7) | Stripe's highest-risk test card is blocked by Radar's default rule before it is charged; changing Radar rules changes the sandbox account | The same hold path with `elevated` (`12` RF4, RF5) |
| The risk model's emails (admins at L2/L3, the creator at a pause or clearing, an appeal received) and the platform guard's email | The test Worker records no sent mail where a suite can read it | The level changes that trigger them (`12` RL2, RV4, RA3, RP1, RG3) |
| The account safety track (a sign-in from a new network and device, then a sign-in change and a payout change within 72 h) | The harness signs every test account in with one fixed user agent (`paytest/index.ts` `cookieOf`), so a new device cannot be made | Not covered |
| Risk model rules with no case yet: the first-withdrawal auto pass (D1), signal expiry after 30/90 days, the "established" trust tier, `ghost_share`, the signals `fraud_cluster`, `fraud_watch`, `repeat_cluster`, `linked_fraud`, `radar_share`, `decline_storm`, `payer_concentration`, `refund_cycling`, `linked_weak_cluster`, `own_payment_fraud`, `closed_relink_soft`, `mutual_purchases`, `linked_creators_threshold` (seen only as a side effect in `12`'s first run), `third_party_payout`, `payee_conflict`, `sanctioned_access`, content and off-platform signals; the findings other than "minors"; the redline SLA A/B | Not run in this round (time and sandbox cost); several need weeks of history, many test cards with fraud reports, or content-check events. Listed as "not covered" notes in `12-risk-model` | The pause at the payout run is `08-wise-quotes-funding` PF4; the first-withdrawal review is `04-payouts` U1; unit tests `tests/risk-model.mjs` |

Unit tests that cover the Stripe paths with a mock Stripe (all of `npm test` was run once on 2026-12-12 at 22:11 UTC,
1687 of 1687 passed): `tests/payments.mjs`,
`tests/refunds.mjs`, `tests/payments-review.mjs` (fixes S1 to S6 and N1 to N9), `tests/money-safety.mjs`,
`tests/stripe-sandbox.mjs` (test and live mode, clearing sandbox leftovers), `tests/checkout-text.mjs`,
`tests/refund-ends-play.mjs`, `tests/purchase-help.mjs`.

## Where the records disagree or are stale

- `sandbox-testing.md` says, under "Not testable", that the Stripe half of the Stripe to Wise route is covered by
  "Stripe sandbox payouts to its test GBP bank account", and lists that same payout under "Still to run". No record
  showed such a payout until `11-stripe-payout` made one on `0071d59` (`po_1UlyUVFQN3vs6qOugKjfx2k9`). Suites 01 to 03
  do not test payouts.
- Suites 10 to 14 were run on `0071d59` while 01 to 03 were last run on `63dac67`; no file under `src/` differs between
  the two. Suites 10, 11 and runs 1 to 3 of 12 ran on the deploy of `63dac67`; the test Worker was then redeployed from
  `0071d59` at about 22:43 UTC (version `cb56e7f0`) only for a harness change (`/t/job` `max` for the risk model run),
  and runs 4 and 5 of 12, 13 and 14 ran on that.
- Test flaws found and fixed in this round (no expectation weakened): `10` LC6 (a harness limit, now reported as not
  testable with the evidence that shows it); `11` P4 (read the event 0.2 s before its processing finished); `12` RS1,
  RS2, RF1, RF2 (fixed bank accounts shared by hundreds of earlier test creators; the "minors" finding needs the game),
  RM2 to RL7 in runs 2 and 3 (the creator under test was queued behind 540 creators the first run's daily passes had
  queued), RL9 in run 4 (evaluated by a scheduled run that read the settings before the change); `13` CR3 (the Worker's
  own 23:00 scheduled run overwrote `job_runs` for `payouts`). Runs 2 and 3 of `12` were stopped by hand at points where
  no setting had been changed, and the settings were read back unchanged.
- The Stripe results are from main `63dac67`, so they include #509 (F4 to F6), #516, #518, #520, the audit fix
  round #527 to #545 and #546 to #557. Before that they were from `5c7045a`, before that from `1996c91`, and before that from `66b4726`; the `03-disputes` C7 note of
  that run ("the platform tries Stripe, which refuses: charge_disputed") described the code before F4 was fixed.
- For the `63dac67` run, 03 and 01 are unchanged and 02 gained 12 checks and one not-testable line: E1, E1b, E2 (#549),
  C1, C2, C2b, C2c, C2d (#557), D1 to D4 and D5 (#548). Two failed in the first run, both test flaws, fixed and rerun:
  P5 (the suite's own settings helper did not wait out the 15-second settings cache after switching automatic refunds
  back on; the setting read back `true`; the helper now waits 16 s as `lib.mjs` does) and D4 (the exchange job takes
  10 refunds a run and the first run spent them on the suite's own fresh refunds; the second reached the row and set it
  aside as expected; the case now runs the job until it reaches the row). No earlier expectation was changed. The suite's
  last check ("no Stripe event is left unprocessed") was printed under the area "Removal refunds" in this run; its area
  is now "Stripe events".
- For the `5c7045a` run, six checks were added for the audit fixes and none of the earlier ones was changed: `01-purchases`
  A16 and A17 (#527), `02-refunds` B9, B9b, H1 and H2 (#533). A17 failed in the first run because the test looked for
  the license order under the wrong kind (`creator_fee`; the order's kind is `license`, the Checkout metadata's
  `creator_fee`): a test flaw, fixed, and 01 was rerun. H1 was reworded to say only what it reads back, and 02 rerun.
- For the `1996c91` run, two checks were changed to assert the fixed behaviour: `03-disputes` C7b (F4) is new, and the C7 note
  that described the old behaviour was removed; `01-purchases` A14b (F5) is new and the A14 loop runs as many times as
  the backlog needs (its comment said "in no particular order"). The other checks are as before.
- Failures in earlier rounds that pass in later ones (`01b.out` A7, A14; `02.out` R3; `03.out` D2; `results.log` A5,
  B4, C1, C2, C5; `results-ca01f54.log` D1, D2): no file under `src/` changed between `dc49100` and `66b4726`, while
  the suite files were changed in between (02 and 03 at 10:03 UTC, 01 at 10:15 UTC; several checks were reworded or
  split). Why each earlier failure went away is not recorded. B4's earlier check expected 85% of £5; the later check
  expects floor(1699 x 500 / 1999) = 424p, the same ledger both times. D2's earlier check expected the warned sale to
  be neither available nor pending; the later checks accept "pending" during the review period and "held" after it,
  with the same balance read back.
- `docs/stripe.md` "4. Test in the sandbox" names card `4000 0000 0000 0259` for a dispute; the suites use
  `pm_card_createDispute` instead. Both are Stripe test methods; this is not a conflict in behaviour.

## Results

Latest run of each Stripe suite (`paytest/out/*.out`), on the test Worker built from main `63dac67` (deployed 18:42 UTC,
migrations 0110 to 0112 applied), 2026-12-12: `02` at 20:42 to 20:49, `03` at 20:49 to 20:53, `01` at 20:53 to 20:54 UTC
(`bash paytest/run.sh <suite>`), Stripe test key, account `acct_1UljjyFQN3vs6qOu`.

| Suite | Passed | Failed | Findings | Not testable |
| --- | --- | --- | --- | --- |
| `01-purchases` | 41 | 0 | 0 | 0 |
| `02-refunds` | 52 | 0 | 0 | 1 |
| `03-disputes` | 23 | 0 | 0 | 0 |
| **Total** | **116** | **0** | **0** | **1** |

The suites print no FINDING lines. The one not-testable line is `02-refunds` D5 (#548: a refund's exchange check that
waits for a settled balance transaction; every sandbox refund is in GBP or settles at once). The checks added on
`63dac67` are E1, E1b, E2 (#549), C1 to C2d (#557) and D1 to D4 (#548); those added on `5c7045a` are A16 and A17 (#527)
and B9, B9b, H1 and H2 (#533). The first `02` run on `63dac67` had two failures, P5 and D4, both test flaws (see "Where
the records disagree or are stale"); the first `01` run on `5c7045a` had one, A17, also a test flaw.

Suites 10 to 14, final run of each (see each suite's section under "Cases" for the earlier runs and their test flaws):
`11`, `13` and `14` on 2026-12-12 with the `src/` of main `0071d59` (identical to `63dac67`); `12` on 2026-12-13 on main
`4c8fd43` (#561); `10` on 2026-12-13 on main `54b6312` (#566); Stripe test key, account `acct_1UljjyFQN3vs6qOu`.

| Suite | Run (UTC) | Passed | Failed | Findings | Not testable |
| --- | --- | --- | --- | --- | --- |
| `10-purchase-kinds` | 2026-12-13, 01:47 to 01:54 | 87 | 0 | 0 | 6 (CP11, BD0, LC5q-w, LC6, LC5g-w, TX1) |
| `11-stripe-payout` | 22:11 (P1 from the 22:08 run) | 6 (+ P1) | 0 | 0 | 1 (P8) |
| `12-risk-model` | 2026-12-13, 00:40 to 00:52 | 44 | 0 | 0 | 3 (RF7, emails, safety track) |
| `13-scheduled-jobs` | 23:02 to 23:15 | 13 | 0 | 0 | 0 |
| `14-load-purchases` | 23:01 to 23:02 | 4 | 0 | 0 | 0 |
| **Total** | | **154 (+ P1)** | **0** | **0** | **10** |

`npm test` (unit tests, local, once, 22:11 to 22:15 UTC): 1687 tests, 1687 passed, 0 failed, 0 skipped (188 s).

Latest PR #717 run (`2026-12-24`, `gcp-staging` deployed from `fix/review-668-715` / `e247b61a`, Stripe test key `acct_1UljjyFQN3vs6qOu`): all 7 Stripe sandbox suites (`01-purchases`, `02-refunds`, `03-disputes`, `03b-partial-loss-takedown`, `10-purchase-kinds`, `12-risk-model`, `13-scheduled-jobs`) passed with **277 passed, 0 failed, 0 findings, 11 not testable**:

| Suite | Passed | Failed | Findings | Not testable |
| --- | --- | --- | --- | --- |
| `01-purchases` | 41 | 0 | 0 | 0 |
| `02-refunds` | 52 | 0 | 0 | 1 |
| `03-disputes` | 23 | 0 | 0 | 0 |
| `03b-partial-loss-takedown` | 16 | 0 | 0 | 1 |
| `10-purchase-kinds` | 87 | 0 | 0 | 6 |
| `12-risk-model` | 44 | 0 | 0 | 3 |
| `13-scheduled-jobs` | 14 | 0 | 0 | 0 |
| **Total** | **277** | **0** | **0** | **11** |

Harness updates verified in this run: `01-purchases` (`A1`/`A12` `waitFor` polling past async purchase risk clearance) and `paytest/tests/lib.mjs` (`MAX_INFLIGHT = 3`, `connection: 'close'` on non-retryable `POST`/`DELETE`, idempotent network retries). Local `npm test` (full unit + mock suite): 2212 passed, 0 failed, 1 skipped.

## Cases

Evidence is shortened to about 170 characters; the full lines are in `paytest/out/`. Notes that only name test accounts
are left out.

### 01-purchases

Checkout creation and its refusals, the webhook's signature checks, what a paid session records, the commission split,
fees.

| Result | Area | Case | Evidence read back from the platform or from Stripe |
| --- | --- | --- | --- |
| pass | Buy gates | G1 buying without the immediate-access consent is refused | `[400,"consent_required"]` |
| pass | Buy gates | G2 buying while signed out is refused | `401` |
| pass | Buy gates | G3 a creator cannot buy their own game | `[400,"bad_request","This is your own game."]` |
| pass | Buy gates | G4 a buyer in a prohibited country is refused (451) | `[451,"sale_prohibited"]` |
| pass | Buy gates | G5 a buyer in a prohibited region (Crimea) is refused (451) | `[451,"sale_prohibited"]` |
| pass | Buy gates | G6 an unknown game is 404 | `404` |
| pass | Buy gates | G7 asking twice reuses the open order and its Checkout Session | `{"a":"ord_wq3z2dp8dv2x47wqz6vb","b":"ord_wq3z2dp8dv2x47wqz6vb"}` |
| pass | Buy gates | G8 the Checkout Session is as designed: one-off payment in GBP, Adaptive Pricing on, Alipay excluded, automatic tax off, order metadata set | `{"mode":"payment","currency":"gbp","total":499,"adaptive":{"enabled":true},"excluded":["alipay"],"tax":false,"metadata":{"immediate_access_consent_at":"2026-12-12T20:5...` |
| pass | Buy gates | G9 the order locks the split: 15% commission of £4.99 is 75p, creator 424p | `{"bps":1500,"platform":75,"creator":424,"status":"open"}` |
| pass | Webhook signature | W1 no signature is refused | `[400,"error"]` |
| pass | Webhook signature | W2 signed with another secret is refused | `[400,"error"]` |
| pass | Webhook signature | W3 body changed after signing is refused | `[400,"error"]` |
| pass | Webhook signature | W4 a v0 signature only is refused | `[400,"error"]` |
| pass | Webhook signature | W5 signed an hour ago is refused | `[400,"error"]` |
| pass | Webhook signature | W6 signed an hour ahead is refused | `[400,"error"]` |
| pass | Webhook signature | W7 none of the refused deliveries recorded a sale |  |
| pass | Purchase | A1 the paid event is answered 200 | `{"status":200,"json":{"received":true}}` |
| pass | Purchase | A1 the sale is recorded as paid with the order split | `{"status":"paid","price":499,"fee":75,"net":424,"bps":1500}` |
| pass | Purchase | A1 one ledger credit of 424p, available after the 14-day hold | `[{"kind":"sale","amount_cents":424,"available_at":1798318403487,"evidence_hold":0,"event_key":"sale:pur_8560511469ed45a1a41d","note":"Sale of Creator n4dy game A"}]` |
| pass | Purchase | A1 the journal entry balances: clearing +499, creator payable -424, commission -75 | `stripe_clearing:499 creator_payable:-424 platform_commission:-75` |
| pass | Purchase | A1 the order is marked paid | `{"status":"paid","paid_at":1797108803487}` |
| pass | Purchase | A1 the buyer owns the game | `"owned":true` |
| pass | Purchase | A2 the same event delivered again is answered as a duplicate | `{"status":200,"json":{"received":true,"duplicate":true}}` |
| pass | Purchase | A3 a second event for the same session credits nothing more | `{"n":1,"ln":1,"jn":3}` |
| pass | Purchase | A4 buying a game already owned is refused | `already` |
| pass | Purchase | A5 the return-page confirmation (billing/confirm) for a session not paid at Stripe grants nothing more | `[200,"{\"result\":\"unpaid\"}"]` |
| pass | Purchase | A5 another account cannot confirm someone else's session | `403` |
| pass | Purchase | A6 an unpaid session grants nothing |  |
| pass | Purchase | A7 paid at another amount than the order: the buyer gets the game, the earnings are held for review | `{"price":150,"net":127,"risk_hold":"checkout amount 150 differs from order ord_xchhbtbpstqbafvpy9y3 (199)","ledger":[[127,1]]}` |
| pass | Purchase | A8 Adaptive Pricing: booked in GBP at the order amount; what the buyer paid in their currency is kept | `{"currency":"gbp","price":199,"pc":"eur","pa":239}` |
| pass | Purchase | A9 a session settled in USD is never credited as pence | `{"currency":"usd","price":250,"net":0,"ledger":[]}` |
| pass | Purchase | A10 a live-mode event is ignored by a test-key deployment | `{"status":200,"json":{"received":true,"ignored":"mode"}}` |
| pass | Purchase | A11 an event that names an account is ignored | `{"status":200,"json":{"received":true,"ignored":"account"}}` |
| pass | Purchase | A12 a paid session for an unknown game is processed without an error and records nothing | `{"processed_at":1797108829310,"error":null,"attempts":1}` |
| pass | Purchase | A13 the genuine test-mode event for that payment records the sale, not held | `{"status":"paid","risk_hold":null}` |
| pass | Purchase | A14b (F5) oldest first, 50 a run: with 11 older sales waiting for their fee, the new sale is reached within 1 run(s) | `{"older_waiting":11,"runs":1,"runs_allowed":1,"last_run":13}` |
| pass | Purchase | A14 the "processing fees" job records Stripe's fee, the card fingerprint and the Radar level | `{"job":13,"processing_cents":34,"stripe_fee":34,"card_fp":true,"radar":"normal"}` |
| pass | Purchase | A14 the fee is booked as a provider expense and the journal still balances | `sale/stripe_clearing:499 sale/creator_payable:-424 sale/platform_commission:-75 stripe_fee/provider_expense:34 stripe_fee/stripe_clearing:-34` |
| pass | Purchase | A15 a declined card: not paid, no sale, and the failure is recorded for the buyer from Stripe's event | `{"pay":[false,"generic_decline"],"failure":{"code":"generic_decline","order_id":"ord_xbfpryhv559exvjz9yg6"}}` |
| pass | Purchase | A16 (#527) a game's paid session delivered five times at once (five event ids): every delivery answered 200, one sale, one ledger credit, one journal entry, nothing refunded at Stripe | `{"answers":["200","200","200","200","200"],"sales":[{"id":"pur_256dd84b4c184851bc4f","status":"paid"}],"ledger":["sale:1699"],"journal_rows":3,"stripe_refunds":0}` |
| pass | Purchase | A17 (#527) a creator license's paid session delivered five times at once: every delivery answered 200, one paid license payment, none recorded as a refunded duplicate, nothing refunded at Stripe, the account licensed | `{"order":{"kind":"license","amount":1000},"pay":true,"answers":["200","200","200","200","200"],"payments":[{"status":"paid","provider_ref":"cs_test_a0jffUDfXAMc5RnftQB...` |

### 02-refunds

Buyer refunds and the refund policy, admin refunds, partial refunds, failed and pending refunds.

| Result | Area | Case | Evidence read back from the platform or from Stripe |
| --- | --- | --- | --- |
| pass | Refund | B1 the buyer's refund request is settled at once | `[200,"{\"ok\":true,\"status\":\"refunded\",\"id\":\"rfr_sqigya3vmrc8c89z\",\"review\":null,\"timeline\":\"5-10 business days\"}"]` |
| pass | Refund | B1 the sale is refunded and Stripe holds exactly one full refund | `{"sale":"refunded","stripe":[[499,"succeeded","requested_by_customer"]]}` |
| pass | Refund | B1 the creator's share is taken back in full and the journal balances | `["sale:424","refund:-424"]` |
| pass | Refund | B1 the buyer no longer owns the game |  |
| pass | Refund | B1 the request is on record as refunded automatically with the split it reversed | `{"status":"refunded","decided_by":"auto","platform_fee_cents":75,"creator_net_cents":424}` |
| pass | Refund | B2 a second request for the same purchase is refused | `[409,"refund_requested"]` |
| pass | Refund | B2 another account cannot refund someone else's purchase | `404` |
| pass | Refund | B2 a game bought again after a refund cannot be refunded a second time | `[409,"not_refundable","{\"error\":\"This game cannot be refunded: You already had this game refunded once, so buying it again is final.\",\"code\":\"not_refundable\",\...` |
| pass | Refund | B3 a refund made at Stripe reverses the sale through the webhook | `{"stripe":"succeeded","sale":"refunded","ledger":["sale:169","refund:-169"]}` |
| pass | Refund | B4 a partial refund of £5 on £19.99: the buyer keeps the game; the creator gives back floor(1699 x 500 / 1999) = 424p | `{"status":"paid","refunded":500,"ledger":["sale:1699","partial_refund:-424"]}` |
| pass | Refund | B5 refunding the rest ends the sale; the two reversals add up to the whole share, journal balanced | `{"status":"refunded","ledger":["sale:1699","partial_refund:-424","refund:-1275"]}` |
| pass | Refund | B9 (#533) a partial refund of £5 on £19.99 made at Stripe on the refund-fail card first succeeds: the creator gives back 424p, the buyer keeps the game | `{"stripe":["re_3UlxAMFQN3vs6qOu02nH1rRt","succeeded"],"refunded":500,"ledger":["sale:1699","partial_refund:-424"]}` |
| pass | Refund | B7 a refund Stripe keeps pending: the request shows processing and the buyer keeps access meanwhile | `[200,"{\"ok\":true,\"status\":\"pending\",\"id\":\"rfr_vbwfn8te99z7ckvc\",\"review\":\"processing\",\"timeline\":\"5-10 business days\"}","paid"]` |
| pass | Refund | B8 ten refund requests at once make exactly one Stripe refund and one reversal | `{"answers":"200,409,429,409,409,429,429,409,429,429","stripe":[[199,"succeeded"]],"ledger":["sale:169","refund:-169"]}` |
| pass | Refund policy | P1 a purchase older than the 24-hour window is not refundable | `[409,"not_refundable","This game cannot be refunded: More than 24 hours have passed since you bought it."]` |
| pass | Refund policy | P1 nothing was refunded at Stripe |  |
| pass | Refund policy | P2 a game played for 15 minutes or more is not refundable | `[409,"not_refundable","This game cannot be refunded: You have played it for 15 minutes or more."]` |
| pass | Refund policy | P2 one played just under the limit is refunded | `[200,"{\"ok\":true,\"status\":\"refunded\",\"id\":\"rfr_bq7965n2kh26hsre\",\"review\":null,\"timeline\":\"5-10 business days\"}"]` |
| pass | Refund policy | P3 a play session that never checked in sends the refund to a person (play_unconfirmed), nothing refunded yet | `[200,"{\"ok\":true,\"status\":\"pending\",\"id\":\"rfr_4egcinisray7dxat\",\"review\":\"play_unconfirmed\",\"timeline\":\"5-10 business days\"}"]` |
| pass | Refund policy | P3 an admin denies it: the sale stays, nothing is refunded | `[200,"{\"ok\":true,\"status\":\"denied\"}"]` |
| pass | Refund policy | P3 a denied purchase cannot be asked again | `[409,"refund_requested"]` |
| pass | Refund policy | P4 the first 3 refunds are automatic, the next waits for a person as "frequent" | `["200/refunded/","200/refunded/","200/refunded/","200/pending/frequent"]` |
| pass | Refund policy | P4 the account has lost self-service refunds |  |
| pass | Refund policy | P4 an admin approves the waiting request: refunded once at Stripe, share reversed | `[200,"{\"ok\":true,\"status\":\"refunded\"}","refunded"]` |
| pass | Refund policy | P4 that account's later refunds wait for a person too (account) | `[200,"{\"ok\":true,\"status\":\"pending\",\"id\":\"rfr_pjpsg8bb4u7ir9ua\",\"review\":\"account\",\"timeline\":\"5-10 business days\"}"]` |
| pass | Refund policy | P4 an admin can give self-service back | `200` |
| pass | Refund policy | P5 with automatic refunds switched off an eligible refund waits for an admin (manual) | `[200,"{\"ok\":true,\"status\":\"pending\",\"id\":\"rfr_733y4r266dkixa4w\",\"review\":\"manual\",\"timeline\":\"5-10 business days\"}"]` |
| pass | Refund policy | P5 switched on again, the same request is settled at once | `[200,"{\"ok\":true,\"status\":\"refunded\",\"id\":\"rfr_8vfxijvd2qrgbjdw\",\"review\":null,\"timeline\":\"5-10 business days\"}"]` |
| pass | Refund policy | P6 with the refund window set to 0, refund requests are off | `[409,"not_refundable"]` |
| pass | Admin refund | R1 an admin refunds a purchase directly, outside the buyer's window: one Stripe refund, share reversed, journal balanced | `[200,"{\"ok\":true}","refunded"]` |
| pass | Admin refund | R1 refunding it again does nothing more | `[400,"bad_request"]` |
| pass | Admin refund | R2 an ordinary account cannot use the admin refund route | `403` |
| pass | Admin refund | R3 the admin's refund is written to the admin log, and so is the refused repeat | `["POST 200","POST 400"]` |
| pass | Refund | B6 a refund that Stripe reports failed afterwards: the sale and the creator's share are restored, the request goes back to an admin, journal balanced | `{"first_answer":"refunded","stripe":[["failed","expired_or_canceled_card"]],"sale":"paid","ledger":["sale:169","refund:-169","refund_failed:169"],"request":{"status":"...` |
| pass | Refund | B6 the failed refund is listed for the admin on the Money page | `200` |
| pass | Refund | B7 once Stripe reports the pending refund succeeded, the sale ends and the share is reversed once | `{"sale":"refunded","stripe":[["succeeded"]],"ledger":["sale:169","refund:-169"]}` |
| pass | Refund | B9b (#533) Stripe then reports that partial refund failed: the refunded total goes back to 0, the creator's 424p share comes back once (a refund_failed line), the sale stays paid, journal balanced | `{"stripe":[[500,"failed","expired_or_canceled_card"]],"sale":["paid",0],"ledger":["sale:1699","partial_refund:-424","refund_failed:424"]}` |
| pass | Sale holds | H1 (#533) a new sale, read back once its paid event is answered: no risk hold is left (the "risk check pending" hold its own write carries was cleared by the risk check) and the creator's credit is not held | `{"risk_hold":null,"ledger":["sale:424"]}` |
| note | Sale holds | H1: the pending hold itself is written and cleared within the paid event's one request, so from outside only its end state can be read; H2 stages the state a sale is left in when its check never finishes |  |
| pass | Sale holds | H2 (#533) a sale whose risk check never finished (SQL: risk_hold "risk check pending" and its credit held, as the sale's own write leaves it) is finished by the next delivery of the same payment: the hold cleared, the credit released, nothing booked twice | `{"staged":"risk check pending","answer":200,"risk_hold":null,"ledger":["sale:424"],"sales":1}` |
| pass | Refund origin | E1 (#549) an admin's refund is on record with origin "admin" (one Stripe refund, share reversed) | `{"answer":200,"sale":"refunded","request":{"status":"refunded","origin":"admin","review_reason":"admin"}}` |
| pass | Refund origin | E1b (#549) the buyer buys the game again after the admin's refund: their own self-service refund of it is allowed and settled at once, as if the admin's had not happened (origin buyer, decided automatically) | `{"answer":[200,"{\"ok\":true,\"status\":\"refunded\",\"id\":\"rfr_q9arwd456m32g6pn\",\"review\":null,\"timeline\":\"5-10 business days\"}"],"request":{"status":"refund...` |
| pass | Refund origin | E2 (#549) after 3 admin refunds (the limit is 3), the buyer's own next refund is still automatic, not "frequent", and the account keeps self-service | `{"admin_refunds":[[200,"refunded","admin"],[200,"refunded","admin"],[200,"refunded","admin"]],"own":[200,"refunded",null],"refund_review_at":null}` |
| pass | Creator refund | C1 (#557) a creator refunds a sale from the buyer's case when their earnings cover their share: one Stripe refund at once, share reversed, request refunded (origin creator), case closed as refunded | `{"answer":[200,null],"sale":"refunded","request":{"status":"refunded","origin":"creator","review_reason":"creator"},"case":{"status":"resolved","resolution":"refunded"...` |
| pass | Creator refund | C2 (#557) the creator agrees to a refund their earnings cannot cover (total 699p, share 1699p): nothing is refunded at Stripe, the sale stays paid, the request waits for the platform (pending, creator_short, origin creator), the case goes to the platform (escalated) | `{"adjust":200,"answer":[200,"escalated"],"stripe":0,"sale":"paid","request":{"id":"rfr_d87miwxd7yv77nzg","status":"pending","origin":"creator","review_reason":"creator...` |
| pass | Creator refund | C2b (#557) while it waits the sale's credit is held: the 1699p share is no longer cleared (balance read back before and after) | `{"before":{"total":699,"cleared":699,"held":0},"after":{"total":699,"cleared":-1000,"held":1699}}` |
| pass | Creator refund | C2c (#557) the creator pressing refund again is refused (409 refund_in_progress), still nothing at Stripe | `[409,"refund_in_progress"]` |
| pass | Creator refund | C2d (#557) the admin's refund button on the case sends it once: one Stripe refund, the sale refunded, the share reversed (creator total 699p - 1699p = -1000p), the same request refunded, the case resolved as refunded | `{"answer":[200,null],"sale":"refunded","request":[{"id":"rfr_d87miwxd7yv77nzg","status":"refunded","origin":"creator","review_reason":"creator_short","decided_by":"adm...` |
| pass | Removal refunds | D1 (#548) a removed game's buyers are refunded per order: the two good purchases are refunded (origin removal) although the one between them fails at Stripe; the failing one stays paid with 1 attempt and a retry about 2 minutes on; the game keeps its refund flag | `{"remove":200,"game":{"status":"removed","removal_refunds":1},"run":2,"purchases":[{"status":"refunded","att":0,"retry_in_s":null},{"status":"paid","att":1,"retry_in_s...` |
| pass | Removal refunds | D2 (#548) a run before the retry time leaves the failing purchase alone (attempts and retry time unchanged) | `{"run":0,"before":{"att":1,"retry":1797108668846},"after":{"att":1,"retry":1797108668846}}` |
| pass | Removal refunds | D3 (#548) the eighth failure sets the purchase aside (a dead letter: attempts 8, never picked again, still paid, nothing refunded) and the game's refund flag is cleared, as nothing else is due | `{"runs":[0,0],"purchase":{"status":"paid","att":8},"after_next_run":8,"game_flag":0}` |
| note | Removal refunds | D3: the admin email sent at the eighth attempt (moneyAlertMail "a removal refund was set aside") is not recorded anywhere the suite can read |  |
| pass | Removal refunds | D4 (#548) a refund's exchange check that can never be done (SQL: currency usd on a GBP sale) is set aside the first time a run reaches it (1 attempt, retry time far in the future) and not tried again by the next run | `{"runs_to_reach_it":3,"runs":[0,0,0,0],"first":{"fx_cents":null,"fx_attempts":1,"fx_retry_at":8640000000000000},"second":{"fx_cents":null,"fx_attempts":1,"fx_retry_at"...` |
| not testable | Removal refunds | D5 (#548) a refund exchange check that waits for a settled balance transaction (backoff 2, 4, 8 ... minutes, set aside after 8): every sandbox refund is in the order's own currency (GBP) or settles at once, so the "not settled yet" path cannot be reached without faking Stripe's answer |  |
| pass | Removal refunds | no Stripe event is left unprocessed or in error | `[]` |

### 03-disputes

Chargebacks won and lost, inquiries, early fraud warnings.

| Result | Area | Case | Evidence read back from the platform or from Stripe |
| --- | --- | --- | --- |
| note | Dispute | sandbox block lists emptied: [] |  |
| pass | Dispute | every test charge went through (a failure here is the sandbox, not the platform) | `[]` |
| pass | Dispute | C1 chargeback opened: the creator's share is held, the dispute is on the sale | `{"status":"paid","dispute_ref":"du_1UlxGtFQN3vs6qOuQg69czyY","amount":499,"reason":"fraudulent","ledger":["sale:424","dispute:-424"]}` |
| pass | Dispute | C1 the buyer keeps access while the dispute is open |  |
| pass | Dispute | C1 Stripe withdrew the amount and its dispute fee | `{"status":"needs_response","reason":"fraudulent","balance":[[-499,2000]]}` |
| pass | Dispute | C1 the books carry the dispute: the sale's reversal and the dispute fee as a provider expense, each entry balanced | `dispute:du_1UlxGtFQN3vs6qOuQg69czyY/creator_payable:424 dispute:du_1UlxGtFQN3vs6qOuQg69czyY/platform_commission:75 dispute:du_1UlxGtFQN3vs6qOuQg69czyY/stripe_clearing:...` |
| pass | Dispute | C7 a buyer's refund request during an open chargeback refunds nothing | `{"answer":[409,null,null]}` |
| pass | Dispute | C7b (F4) the request is refused up front (409 refund_disputed, the dispute decides): no refund request is recorded, nothing is sent to Stripe | `{"answer":[409,"refund_disputed","This payment is being disputed with your card issuer, so the dispute decides whether you get your money back."],"request":null}` |
| pass | Dispute | C1 dispute won: the share is given back once, the sale stays paid | `{"status":"paid","ledger":["sale:424","dispute:-424","dispute_won:424"]}` |
| note | Dispute | C1 books after the win: dispute:du_1UlxGtFQN3vs6qOuQg69czyY/creator_payable:424 dispute:du_1UlxGtFQN3vs6qOuQg69czyY/platform_commission:75 dispute:du_1UlxGtFQN3vs6qOuQg69czyY/stripe_clearing:-499 dispute_fee:txn_1UlxH5FQN3vs6qOuBSaegu0r/provider_expense:2000 dispute_fee:txn_1UlxH5FQN3vs6qOuBSaegu0r/stripe_clearing:-2000 dispute_won:du_1UlxGtFQN3vs6qOuQg69czyY/creator_payable:-424 dispute_won:du_1UlxGtFQN3vs6qOuQg69czyY/platform_commission:-75 dispute_won:du_1UlxGtFQN3vs6qOuQg69czyY/stripe_clearing:499 |  |
| pass | Dispute | C2 dispute lost: the sale ends as dispute_lost and the creator's share stays taken back | `{"status":"dispute_lost","ledger":["sale:424","dispute:-424"]}` |
| pass | Dispute | C2 access ends after a lost dispute |  |
| pass | Dispute | C2 the journal balances after the loss | `sale/stripe_clearing:499 sale/creator_payable:-424 sale/platform_commission:-75 dispute:du_1UlxGtFQN3vs6qOui0470Pmk/creator_payable:424 dispute:du_1UlxGtFQN3vs6qOui047...` |
| pass | Dispute | C3 an inquiry on £1.99 (not above the dispute fee) is refunded in full automatically, once | `{"sale":"refunded","stripe":[[199,"succeeded","requested_by_customer",{"auto":"inquiry","purchase":"pur_2109ecbc548e4a1f9f2a","ref":"du_1UlxGtFQN3vs6qOuGWq4tzhd"}]]}` |
| pass | Dispute | C8 an inquiry on a sale of exactly the dispute fee (2000p) is refunded automatically | `{"sale":"refunded","refunds":1}` |
| pass | Dispute | C9 an inquiry on a sale one penny above it (2001p) is held for an admin, not refunded | `{"status":"paid","refunds":0,"ledger":["sale:1701","dispute:-1701"]}` |
| pass | Dispute | C4 an inquiry on £25 is held for an admin, with no automatic refund | `{"status":"paid","dispute_ref":"du_1UlxGuFQN3vs6qOuuldirmXE","ledger":["sale:2125","dispute:-2125"]}` |
| pass | Dispute | C4 escalated to a chargeback: still held, sale still paid, counted once | `{"stripe":"needs_response","status":"paid","ledger":["sale:2125","dispute:-2125"]}` |
| pass | Dispute | C5 a "product not received" dispute is held the same way | `{"status":"paid","reason":"product_not_received","ledger":["sale:1699","dispute:-1699"]}` |
| pass | Fraud warning | D1 an early fraud warning on £1.99 is refunded in full automatically, as fraudulent | `{"sale":"refunded","efw":"issfr_1UlxGsFQN3vs6qOuoKgf9zM7","stripe":[[199,"succeeded","fraudulent"]]}` |
| pass | Fraud warning | D2 an early fraud warning on £25 holds the earnings, with no automatic refund | `{"status":"paid","efw":"issfr_1UlxGsFQN3vs6qOuL2ffrsWO","ledger":["sale:2125(held)"]}` |
| pass | Fraud warning | D2 nothing of the warned sale is available while its review period runs | `{"total":2549,"available":0,"pending":2549,"held":0,"reserved":0,"offset":0,"currency":"gbp","cleared":0}` |
| pass | Fraud warning | D2 after the review period the warned sale is still not available: it is shown as held | `{"total":2549,"available":0,"pending":2549,"held":2125,"reserved":0,"offset":0,"currency":"gbp","cleared":0}` |
| pass | Fraud warning | D3 the fraudulent refund put the card on Stripe's block list (as Stripe documents), so that card cannot buy again | `["card_fingerprint_blocklist:rsli_1UlxGuFQN3vs6qOuYM3SYi6v"]` |
| pass | Fraud warning | no Stripe event is left unprocessed or in error | `[]` |
| note | Fraud warning | Stripe's own events received in the last 30 minutes: charge.dispute.closed x4, charge.dispute.created x7, charge.dispute.funds_reinstated x1, charge.dispute.funds_withdrawn x4, charge.dispute.updated x4, charge.refunded x52, payment_intent.succeeded x101, radar.early_fraud_warning.created x2, refund.created x52, refund.failed x4, refund.updated x54 |  |

### 10-purchase-kinds

Every kind of purchase to the penny, through the real routes (`/t/pay` pays a real sandbox PaymentIntent and delivers
the paid session signed to the real webhook). Latest run on the test Worker deployed from main `54b6312` (#566, the fix
for F18), 2026-12-13, 01:47:51 to 01:53:54 UTC (`bash paytest/run.sh 10`, `paytest/out/10-purchase-kinds.out`, copy
`/tmp/sbx/10-run-566.out`; log `/tmp/sbx/run10-566.log`): 87 passed, 0 failed, 0 findings, 6 not testable, in one run.
For #566 the finding LC5g2 became a check of the fixed behaviour (the lost dispute booked again, with nothing still booked
for the sale, answers 200 without error and the journal is unchanged row for row), and two cases were added: LC5g3 (a won
dispute on a license with no `license_dispute` entry, the refund-fail term license) and LC5g4 (a lost dispute on a
license already refunded in full, the refunded duplicate); both answer 200 without error and book nothing. The harness
reads the route's HTTP status for these three (`lbookS`), so a booking that throws (5xx) cannot pass. The run before, on
`9bab556` (#563), 01:33 to 01:41 UTC (`/tmp/sbx/10-run2-563.out`): 84 passed, 0 failed, 1 finding (LC5g2, F18), 6 not
testable.
For #563 the license refund cases were rewritten: LC5q now checks the partial refund's booking, and LC5q2, LC5r, LC5t,
LC6b, LC5b2, LC5f, LC5f2, LC5g and LC5g2 were added, with LC5q-w and LC5g-w reporting what the webhook itself did. Because
the webhook reaches the license bookings only through the session lookup the harness cannot satisfy (LC6), the bookings
are run through a new harness route, `/t/license-book` (`paytest/index.ts`), which stands in for that lookup only: it
checks that the payment intent is the one `/t/pay` made for the license's order (Stripe's `metadata.order_id`) and then
calls `bookLicenseRefunds` or `bookLicenseChange` on what Stripe's own events recorded. The first run on `9bab556`
(01:20 to 01:31 UTC, `/tmp/sbx/10-run1-563.out`) had 80 passed and 4 failed, three of them test flaws and one F18: LC5b2 (the
route found no order for the refunded duplicate, whose `payments` row has no `order_id`; the route now falls back to
the order paid through the same session), LC5f and LC5f2 (the refund-fail card's refund had already turned failed, about
two minutes after it was made, before the booking ran, so nothing was booked and nothing put back, which is correct; the
booking now runs as soon as the refund is recorded succeeded, as the real `charge.refunded` would), LC5g (the case also
booked the dispute a second time, which threw: now LC5g2, reported as F18). On `4c8fd43` (#561, 00:31 to 00:39 UTC,
`/tmp/sbx/10-run-4c8fd43.out`): 75 passed, 0 failed, 1 finding (LC5q, the F16 remainder), 4 not testable. Earlier, on `63dac67` (2026-12-12, about 22:02 to 22:08 UTC, `/tmp/sbx/s5/10-run2.out`):
69 passed, 0 failed, 1 finding (LC5, F16), 4 not testable; the first run before it (ended 22:00 UTC,
`/tmp/sbx/s5/10-run1.out`) had the same results except LC6, which failed; LC6 was a harness limit, not a product
failure (see below), and is now reported as not testable with its evidence.

What the sandbox showed:

- Gifts: £4.99 split 75p/424p, the purchase is the friend's (`gifted_by` the payer), both are notified, neither the friend,
  the payer nor the admin route can refund it (409 `gift_non_refundable`, as the terms say); a Stripe refund made at
  Stripe reverses it (`sale:424`, `refund:-424`). Two friends paying for the same gift: the second payment is refunded in
  full at Stripe with reason `duplicate` and kept as a refunded duplicate with no share.
- Sale prices: commission on the sale price (£14.99: 225p/1274p, gifts too); the minimum price A/B (500, then 0, then
  back to 199) refuses at checkout with nothing at Stripe.
- Coupons and keys: creator-funded only (`funded_by: creator`, `platform_subsidy_pence` 0). A 20% code on £19.99:
  1599p, 240p/1359p, the single use counted once; codes do not stack with a sale; a key gives the game at 0p with no
  order, no credit, no journal and nothing at Stripe; two accounts redeeming one key at once: exactly one gets it.
- Bundles: there is no bundle payment. The complete-the-set price (20% off) applies to the next game only when a game
  of the set is kept past the refund window (or came by key); refunded on its own.
- Open Implementation: 8% (800 bps) on games and gifts (£4.99: 40p/459p), locked on the order.
- Build skills: £2.99 at 15% (45p/254p), the paid session delivered five times at once gives one skill sale; a second
  paid checkout is refunded (399p, `duplicate`); not refundable by the buyer or the admin route.
- Duplicate payment of one game: the second payment (1599p) is refunded in full, the code's use is not counted.
- Creator license: lifetime 5000p and term 1000p at 100% to the platform; the lifetime session delivered five times at
  once grants once; the term payment afterwards is refunded (1000p, `duplicate`). On `4c8fd43` (#561, F16) the lifetime
  sale is booked once, with its `payments` row: `<payment>:license_sale`, `stripe_clearing` +5000, `platform_license`
  -5000 (tax 0 in the sandbox, so no `tax_payable` line); the refunded duplicate books `license_sale` and
  `license_refund` (`stripe_clearing` nets to 0), and three more deliveries of its session add nothing; an admin grant
  and a free license (`license_term_cents` 0 for the case, put back) book nothing. On `9bab556` (#563), through
  `/t/license-book`: a partial refund of the license at Stripe (1000p of 5000p) keeps the license and the payment `paid`
  and is booked once as `<payment>:license_refund:<refund id>` (`stripe_clearing` -1000, `platform_license` +1000,
  evidence `stripe refund <id>`), leaving `stripe_clearing` at 4000 = what remains at Stripe; the same `charge.refunded`
  delivered again adds nothing; a second partial refund (1500p) gets its own entry once; the rest (2500p) brings
  `stripe_clearing` for the sale to 0 = Stripe. A refund on Stripe's refund-fail card is booked while succeeded and put
  back once (`license_refund_failed:<id>`) when Stripe turns it failed about two minutes later (`expired_or_canceled_card`).
  A real lost dispute (Stripe's dispute card, losing evidence) takes out the 1000p still booked; after 2500p of refunds a
  lost dispute takes out 2500 and a won one puts it back (booking only: a disputed charge cannot be refunded, so no real
  dispute can follow refunds). The refunded duplicate gains nothing. The webhook itself booked none of these (LC5q-w,
  LC5g-w): the session lookup again.
- Orders of refunded duplicates (gift and game) stay `open` (noted, not judged: no rule names their state).
- GF1b (a creator gifting their own game) was refused as `not_friends` because the creator and the friend were not
  friends; the own-game refusal itself, with the two as friends, is `12-risk-model` RF9.
- F18 fixed (#566): a lost dispute booked again with nothing still booked for the sale, a won dispute with no
  `license_dispute` entry, and a lost dispute on a license refunded in full each answer `{ok: true}` (HTTP 200) and add
  no journal row (LC5g2, LC5g3, LC5g4).

No finding in the latest run. The `9bab556` run's finding LC5g2 (F18, `bookLicenseChange` booked when nothing is still
booked for the sale threw `D1_ERROR: No SQL statements detected`) is fixed by #566. The `4c8fd43` run's finding LC5q (F16 remainder) is
fixed by #563 and its bookings now pass (LC5q to LC5g); the first two runs' finding LC5 (F16) is fixed by #561 (LC5 to
LC5e).

Not testable: CP11 (a HearthCade-funded discount: the code has none, every discount is the creator's), BD0 (one payment
for a bundle: the code has none), LC5q-w and LC5g-w (the webhook booking a partial license refund or a lost license
dispute itself: Stripe's events were processed, but the booking is reached only through the same session lookup as LC6;
the payment kept only its `license_sale` entry until `/t/license-book` ran), LC6 (a license refunded in full taking the license back: `revokeCreatorFee` finds the license
through Stripe's `GET /checkout/sessions?payment_intent=`, and the harness pays a separate PaymentIntent, so Stripe's
session stays open with no payment intent; Stripe refunded the payment, its `charge.refunded` events were processed
without an error, and the account kept its license; for the same reason the full refund's `license_refund` entry of
#561 is not reached through the webhook. Needs a payment on the hosted Checkout page, and `checkout.stripe.com` is not
allowed by the test runner's network settings), TX1 (tax: turning
`stripe_tax_enabled` on needs tax registrations in the Stripe Dashboard, a change to the sandbox account).

Evidence is shortened to about 170 characters; the full lines are in `paytest/out/`.

| Result | Area | Case | Evidence |
| --- | --- | --- | --- |
| pass | Gift | GF0 the payer and the recipients become friends through the real friend routes |  |
| pass | Gift | GF1 a gift to someone who is not a friend is refused (403 not_friends) | `[403,"not_friends"]` |
| pass | Gift | GF1b the creator cannot gift their own game (not friends here; refused before checkout either way) | `[403,"not_friends"]` |
| pass | Gift | GF1c a gift without the immediate-access consent is refused | `[400,"consent_required"]` |
| pass | Gift | GF2 the gift order: kind gift, the friend as beneficiary, the payer as buyer, £4.99 at 15%: commission 75p, creator 424p; the Checkout Session names the recipient in its metadata | `{"status":200,"kind":"gift","beneficiary":true,"amount":499,"split":[75,424],"session":{"kind":"gift"}}` |
| pass | Gift | GF3 paid: the purchase is the friend's (user_id = recipient, gifted_by = payer), charged 499, commission 75, creator 424, one ledger credit "Gift sale of", journal balanced | `{"charged":499,"tax":0,"commission":75,"creator":424,"bps":1500,"ledger":["sale:424"],"journal":"stripe_clearing:499 creator_payable:-424 platform_commission:-75","journa` |
| pass | Gift | GF3 the friend owns the game, the payer does not | `{"friend":true,"payer":false}` |
| pass | Gift | GF3 both sides are told: gift_received to the friend, gift_sent to the payer | `["gift_received","gift_sent"]` |
| pass | Gift | GF3 the payer can still buy the game for themselves (it is not theirs) | `ord_kgh8mjc5zmu4x5dpebye` |
| pass | Gift | GF4 the friend cannot refund a gift (409 gift_non_refundable, as the terms say: "Games bought as a gift for a friend are non-refundable") | `[409,"gift_non_refundable",["gift"]]` |
| pass | Gift | GF4 the payer cannot refund it either (it is not their purchase) | `[404,"not_found"]` |
| pass | Gift | GF4 the admin refund refuses a gift (409 gift_non_refundable); nothing is refunded at Stripe | `[409,"gift_non_refundable"]` |
| pass | Gift | GF5 a gift to a friend who already owns the game is refused before checkout (409 already_owned) | `[409,"already_owned"]` |
| pass | Gift | GF6 two friends pay for the same gift: the first is granted (one paid purchase, one ledger credit), the second payment is refunded in full at Stripe (reason duplicate) and kept as a refunded duplicate with no share | `{"first":{"by":true,"net":169},"second":{"status":"refunded","net":0},"stripe":[[199,"succeeded","duplicate"]],"recipient_rows":["paid","refunded:dup"]}` |
| note | Gift | GF6 the duplicate gift's order stays open (the order of a refunded duplicate is not closed) |  |
| pass | Gift | GF7 a gift refunded at Stripe (as the admin refund tells an admin to do when the law requires it): the sale ends, the creator's 424p comes back off the ledger, the journal balances, the friend loses the game | `{"stripe":"succeeded","sale":"refunded","ledger":["sale:424","refund:-424"]}` |
| pass | Sale price | SP1 a sale price below sale_price_min_cents (199p) is refused | `[400,"A sale price must be at least 199 pence (GBP)."]` |
| pass | Sale price | SP2 a sale taking less than the minimum 10% off (£25.00 to £24.00) is refused | `[400,"A sale must take at least 10% off the regular price of 2500 pence: 2250 pence or less."]` |
| pass | Sale price | SP3 the creator puts game D (£25.00) on sale at £14.99 for 2 days | `[200,{"sale_price_cents":1499,"sale_ends_at":1797299302552}]` |
| pass | Sale price | SP4 the order charges the sale price: list 2500, amount 1499, creator-funded discount 1001 (sale), commission 15% of 1499 = 225, creator 1274; the Checkout Session total is 1499 and closes when the sale ends | `{"list":2500,"amount":1499,"discount":"{\"sale\":true,\"funded_by\":\"creator\"}","creator_discount":1001,"subsidy":0,"split":[225,1274],"session_total":1499}` |
| pass | Sale price | SP5 paid: the sale is recorded at 1499 with commission 225 and creator 1274 (the commission is taken on the sale price, not the list price); ledger and journal agree | `{"charged":1499,"tax":0,"commission":225,"creator":1274,"bps":1500,"ledger":["sale:1274"],"journal":"stripe_clearing:1499 creator_payable:-1274 platform_commission:-225",` |
| pass | Sale price | SP6 a gift bought during the sale is charged the sale price (1499) and split on it | `{"charged":1499,"tax":0,"commission":225,"creator":1274,"bps":1500,"ledger":["sale:1274"],"journal":"stripe_clearing:1499 creator_payable:-1274 platform_commission:-225",` |
| pass | Sale price | SP7 a game price below game_price_min_cents (199p) is refused | `[400,"A paid game must cost between 199 and 9999 pence (GBP). Use 0 for a free game."]` |
| pass | Sale price | SP8 A/B min_paid_price_cents 500: a £1.99 game is refused (409 price_below_minimum, nothing at Stripe), a £4.99 one is refused too (499 < 500) | `[409,"price_below_minimum",409,"price_below_minimum"]` |
| pass | Sale price | SP8 min_paid_price_cents 0 ("not set yet"): paid checkout stays closed (409 paid_checkout_closed) | `[409,"paid_checkout_closed"]` |
| pass | Sale price | SP8 put back to 199: the £1.99 game is sold again | `199` |
| pass | Coupon | CP1 the creator makes a single-use 20% code for game C (£19.99) | `[200,null]` |
| pass | Coupon | CP2 the order: list 1999, amount 1599 (round(1999 x 0.8)), creator-funded discount 400 (coupon), no platform subsidy, commission 240, creator 1359 | `{"amount":1599,"list":1999,"discount":"{\"coupon\":\"cpn_hcuy6fztqdln\",\"funded_by\":\"creator\"}","creator_discount":400,"subsidy":0,"split":[240,1359]}` |
| pass | Coupon | CP3 paid: the creator-funded discount lowers the eligible sale (terms: "the GBP price ... after the discounts Creator funds"): sale 1599, commission 240, creator 1359, journal without a subsidy line; the code's one use is counted once | `{"charged":1599,"tax":0,"commission":240,"creator":1359,"bps":1500,"ledger":["sale:1359"],"journal":"stripe_clearing:1599 creator_payable:-1359 platform_commission:-240",` |
| pass | Coupon | CP4 single use: a second buyer is refused the used-up code (404 bad_code), nothing is opened at Stripe | `{"error":"bad_code","status":404,"text":"{\"error\":\"That code does not work for this game. It may have run out or ended.\",\"code\":\"bad_code\",\"key\":\"coupons.code_` |
| pass | Coupon | CP5 a code for game C used on game D is refused (404 bad_code) | `{"error":"bad_code","status":404,"text":"{\"error\":\"That code does not work for this game. It may have run out or ended.\",\"code\":\"bad_code\",\"key\":\"coupons.code_` |
| pass | Coupon | CP6 an expired code is refused (404 bad_code); its end date was moved a minute into the past with SQL (the route only sets whole days ahead) | `{"error":"bad_code","status":404,"text":"{\"error\":\"That code does not work for this game. It may have run out or ended.\",\"code\":\"bad_code\",\"key\":\"coupons.code_` |
| pass | Coupon | CP7 a code the creator switched off is refused (404 bad_code) | `[200,{"error":"bad_code","status":404,"text":"{\"error\":\"That code does not work for this game. It may have run out or ended.\",\"code\":\"bad_code\",\"key\":\"coupons.` |
| pass | Coupon | CP8 each account uses a code once: after refunding the discounted purchase (899 refunded) the same buyer is refused the code again (409 used) | `{"refund":[200,"refunded"],"again":{"error":"used","status":409,"text":"{\"error\":\"You already used this code.\",\"code\":\"used\",\"key\":\"coupons.already_used_code\"` |
| pass | Coupon | CP9 a 90% code that takes £4.99 to 50p (below the minimum paid price 199p) is refused at checkout (409 price_below_minimum) | `{"error":"price_below_minimum","status":409,"text":"{\"error\":\"This price is below the lowest price the store accepts (£1.99).\",\"code\":\"price_below_minimum\",\"hint` |
| pass | Coupon | CP10 a 20% code during the £14.99 sale: the buyer pays the lower price (1499: 20% off £25 is 2000), discounts do not stack | `{"amount":1499,"discount":"{\"coupon\":\"cpn_r8yy2aafqmfx\",\"funded_by\":\"creator\"}"}` |
| not testable | Coupon | CP11 a platform-funded discount does not exist in the code: every order is written with funded_by "creator" and platform_subsidy_pence 0 (src/routes/api.ts checkout(): "Every discount on sale today (a sale, a coupon, a bundle) is the creator's own"; subsidy = 0). The Creator Distribution Agreement (web/src/legal-text.ts §5: "a discount or coupon funded by HearthCade does not reduce it") and docs/payments-gbp.md "Discounts" describe one, and the risk model has a signal for it (subsidy_extraction). Nothing to test: no route makes one, so the rule that it does not reduce the eligible sale cannot be exercised. |  |
| pass | Keys | KY1 the creator makes a batch of 3 single-use keys for game F | `[200,3]` |
| pass | Keys | KY2 a key gives the game at no charge: purchase price 0, provider key, no creator credit, no journal entry, no order, nothing at Stripe | `{"status":"paid","price":0,"provider":"key","net":0}` |
| pass | Keys | KY3 a used key is refused (404 bad_code) | `[404,"bad_code"]` |
| pass | Keys | KY4 a key for a game the account already owns is refused (409 owned) and stays unused | `[409,"owned"]` |
| pass | Keys | KY5 the creator cannot redeem a key for their own game (409 own_game) | `[409,"own_game"]` |
| pass | Keys | KY6 a key purchase is not refundable (nothing was charged) | `[409,"not_refundable","{\"error\":\"This game cannot be refunded: This game was given to you, so nothing was paid.\",\"code\":\"not_refundable\",\"hint\""]` |
| pass | Keys | KY7 two accounts redeem the same key at the same moment: exactly one gets the game | `[[200,null],[404,"bad_code"]]` |
| pass | Bundle | BD1 a creator groups two £19.99 games into a bundle at 20% off | `[200,null]` |
| not testable | Bundle | BD0 one payment for a whole bundle does not exist: "Each game is still bought on its own (one checkout, one purchase, refunded on its own), and a player who owns any other game of the bundle pays less for the rest" (src/bundles.js header). So there is no bundle payment to split between games or creators (a bundle has only one creator's games), and no bundle refund; what exists is tested below: the complete-the-set price, its split and the refund of a discounted purchase. |  |
| pass | Bundle | BD2 a player who owns game X (by key: not refundable, so it counts at once) pays 1599 for game Y: creator-funded discount 400 (bundle), commission 240, creator 1359 | `{"amount":1599,"discount":"{\"bundle\":\"bnd_596b6p3q5v226e\",\"funded_by\":\"creator\"}","creator_discount":400,"split":[240,1359]}` |
| pass | Bundle | BD3 paid: sale 1599, commission 240, creator 1359, ledger and journal agree | `{"charged":1599,"tax":0,"commission":240,"creator":1359,"bps":1500,"ledger":["sale:1359"],"journal":"stripe_clearing:1599 creator_payable:-1359 platform_commission:-240",` |
| pass | Bundle | BD4 a player who bought X through Checkout minutes ago (still refundable) pays the full 1999 for Y: the bundle price needs a game kept past the refund window (audit M13) | `{"amount":1999,"discount":null}` |
| pass | Bundle | BD5 the discounted bundle purchase is refunded on its own: Stripe refunds 1599, the creator's 1359 comes back off the ledger, journal balanced, game X (the key) is kept | `{"answer":[200,"refunded"],"stripe":[[1599,"succeeded"]],"ledger":["sale:1359","refund:-1359"]}` |
| pass | Open Implementation | OI1 the creator marks game A as Open Implementation through the console (build skill shared for free) | `[200,{"open_implementation":1,"skill_price_cents":0}]` |
| pass | Open Implementation | OI2 the order is placed at the Open Implementation rate: 800 bps, £4.99: commission 40, creator 459, open_implementation 1 | `{"bps":800,"open":1,"split":[40,459]}` |
| pass | Open Implementation | OI3 paid: the sale is recorded at 8%: commission 40, creator 459 | `{"charged":499,"tax":0,"commission":40,"creator":459,"bps":800,"ledger":["sale:459"],"journal":"stripe_clearing:499 creator_payable:-459 platform_commission:-40","journal` |
| pass | Open Implementation | OI4 a gift of the Open Implementation game is at 8% too (the rate table: "Game sales, including games bought as gifts") | `{"charged":499,"tax":0,"commission":40,"creator":459,"bps":800,"ledger":["sale:459"],"journal":"stripe_clearing:499 creator_payable:-459 platform_commission:-40","journal` |
| pass | Open Implementation | OI5 turned off again, the next order is back at 15%; the order placed at 8% keeps its rate (locked on the order) | `[1500,800]` |
| pass | Build skill | SK1 the creator shares game E's build skill and sells it for £2.99 (the skill row is a fixture: an agent writes it through build_skill) | `[200,null,{"open_implementation":1,"skill_price_cents":299}]` |
| pass | Build skill | SK2 the skill order: kind skill, 299 at the skill rate 15%: commission 45, creator 254 | `{"amount":299,"bps":1500,"split":[45,254]}` |
| pass | Build skill | SK3 paid, its paid session delivered five times at once: one skill purchase at 299 (commission 45, creator 254), one skill_sale ledger credit, one balanced journal entry, nothing refunded | `{"answers":[200,200,200,200,200],"rows":1,"sale":{"price":299,"fee":45,"net":254},"ledger":["skill_sale:254"],"journal":"stripe_clearing:299 creator_payable:-254 platform` |
| pass | Build skill | SK4 buying the skill again is refused (409 already) | `[409,"already"]` |
| pass | Build skill | SK5 the second checkout (opened before the first was paid, at £3.99) paid as well: refunded in full at Stripe (reason duplicate, 399), recorded as a refunded skill purchase with no share; the buyer has one paid skill | `{"second_order":true,"row":{"status":"refunded","net":0},"stripe":[[399,"succeeded","duplicate"]]}` |
| pass | Build skill | SK6 a build skill is not refundable by the buyer (409 skill_non_refundable; terms: "Build skills are non-refundable") | `[409,"skill_non_refundable"]` |
| pass | Build skill | SK7 nor by the admin refund route (409 skill_non_refundable); nothing refunded at Stripe | `[409,"skill_non_refundable"]` |
| pass | Build skill | SK8 the creator cannot buy their own game's skill | `[400,"bad_request"]` |
| pass | Duplicate payment | DP1 two open checkouts for one game: a plain one (1999) and one with a code (1599), separate orders and sessions | `[1999,1599]` |
| pass | Duplicate payment | DP2 the second payment is refunded in full at Stripe (1599, reason duplicate) and grants nothing: one paid purchase, the duplicate kept as refunded with no share, one ledger credit (the first sale's), no journal entry for the duplicate, the code's use not counted | `{"first":{"status":"paid","net":1699},"rows":["paid:1699","refunded:dup:0"],"stripe":[[1599,"succeeded","duplicate"]],"code_uses":0}` |
| pass | Duplicate payment | DP3 Stripe's own events for the duplicate refund are processed and change nothing (the first sale is still paid with its credit) | `["sale:1699"]` |
| note | Duplicate payment | DP2 the duplicate's order stays open |  |
| pass | Creator license | LC1 two license checkouts opened: lifetime (5000) and term (1000), each an order of kind license at 100% to the platform (commission 10000 bps, no creator share) | `[[5000,10000,0],[1000,10000,0]]` |
| pass | Creator license | LC2 the lifetime license paid, its paid session delivered five times at once: granted once (one paid payment of 5000, plan lifetime), the account licensed, nothing refunded at Stripe | `{"answers":[200,200,200,200,200],"payments":[["paid","lifetime",5000]],"user":{"creator":1,"creator_plan":"lifetime","creator_until":null}}` |
| pass | Creator license | LC3 the term checkout paid afterwards: the account already holds a license, so the payment is refunded in full (1000, reason duplicate) and kept as a refunded payment; the lifetime license stands | `{"stripe":[[1000,"succeeded","duplicate"]],"payments":[["paid","lifetime",5000],["refunded","term",1000]]}` |
| pass | Creator license | LC4 a licensed account cannot open another license checkout (409 already) | `[409,"already"]` |
| pass | Creator license | LC5 (F16, #561) the lifetime license sale (5000p, tax 0p from Stripe's session) is booked once although its session was delivered five times at once: one entry <payment id>:license_sale, stripe_clearing +5000, tax_payable -tax, platform_license -(5000 - tax), balanced, written with the payments row (same created_at); nothing under the session, payment intent or order | `{"payment":["pay_73fwgxv3dhbiv6v8","paid",5000],"journal":"stripe_clearing:5000 platform_license:-5000","entries":["<pay>:license_sale"],"same_batch_time":true,"journal_s` |
| pass | Creator license | LC5b (F16) the refunded duplicate (1000p) books its sale and its refund: license_sale (stripe_clearing +1000, platform_license -1000 less tax) and license_refund (the same lines reversed), stripe_clearing nets to zero, the journal balances | `{"payment":["refunded",1000],"journal":"license_sale/stripe_clearing:1000 license_sale/platform_license:-1000 license_refund/stripe_clearing:-1000 license_refund/platform` |
| pass | Creator license | LC5c (F16) the duplicate's paid session delivered again three times at once: still one refunded payment for that session, one refund at Stripe, the journal unchanged (no second sale or refund entry) | `{"answers":[200,200,200],"payments":["refunded"],"journal_rows":[4,4]}` |
| pass | Creator license | LC5d (F16) an admin grant (PATCH /api/admin/users/:id license term) gives the license and books nothing in the journal | `{"answer":200,"payments":[["admin",0,"paid"]],"journal_rows":0}` |
| pass | Creator license | LC5e (F16) a free license (license_term_cents 0 for the case, put back after) is granted at once and books nothing in the journal | `{"answer":[200,"term"],"payments":[["admin",0,"paid"]],"journal_rows":0,"setting_restored":true}` |
| pass | Creator license | LC5p a partial refund of the license at Stripe (1000p of 5000p, succeeded, recorded in stripe_refunds): the license and its payment stay as they are (paid, still licensed), as a partial refund of a game keeps the game | `{"stripe":[1000,"succeeded"],"recorded":"succeeded","payment":"paid","user":{"creator":1,"creator_plan":"lifetime"}}` |
| not testable | Creator license | LC5q-w the partial refund booked by the webhook itself: Stripe's charge.refunded for re_3Um1vyFQN3vs6qOu09IrPKqC was processed, but handleStripeEvent reaches bookLicenseRefunds only after creatorFeeSession finds the license's session through GET /checkout/sessions?payment_intent=, and the harness's PaymentIntent is not linked to it (session open, payment_intent none; LC6). Journal after the event: license_sale/stripe_clearing:5000 license_sale/platform_license:-5000. The booking itself is checked below through /t/license-book. |  |
| pass | Creator license | LC5q (F16 remainder, #563) the partial license refund is booked once under its own entry <payment>:license_refund:<refund id>: stripe_clearing -1000, tax_payable +round(0 x 1000 / 5000), platform_license +the rest, balanced, evidence "stripe refund <id>"; stripe_clearing for the sale now equals what remains at Stripe (4000); the license is kept | `{"answer":{"ok":true,"statements":2},"journal":"license_sale/stripe_clearing:5000 license_sale/platform_license:-5000 license_refund:re_3Um1vyFQN3vs6qOu09IrPKqC/stripe_cl` |
| pass | Creator license | LC5q2 the same charge.refunded delivered again (signed, through the real webhook) and the booking run again: nothing more is booked (no statement, the journal unchanged), the license is kept | `{"event":200,"answer":{"ok":true,"statements":0},"journal_rows":[4,4]}` |
| pass | Creator license | LC5r a second partial refund (1500p) on the same payment books its own entry once: stripe_clearing -1500 under license_refund:<second refund id>, the first entry untouched, run twice adds nothing; stripe_clearing 2500 = what remains at Stripe; the license is kept | `{"stripe":[1500,"succeeded"],"answers":[2,0],"journal":"license_sale/stripe_clearing:5000 license_sale/platform_license:-5000 license_refund:re_3Um1vyFQN3vs6qOu09IrPKqC/s` |
| pass | Creator license | LC5t (booking only) after refunds of 2500p, a lost dispute takes out what is still booked for the sale: license_dispute stripe_clearing -2500, platform_license +2500 less tax, stripe_clearing 0; a won one puts exactly that back (license_dispute_won), stripe_clearing 2500 again; both balanced | `{"dispute":"license_dispute/platform_license:2500 license_dispute/stripe_clearing:-2500","won":"license_dispute_won/platform_license:-2500 license_dispute_won/stripe_clea` |
| not testable | Creator license | LC6 a license refunded in full taking the license back: Stripe refunded the rest (succeeded, 2500p) and its charge.refunded events were processed (ok,ok,ok,ok,ok), but revokeCreatorFee looks the license up through GET /checkout/sessions?payment_intent=..., and the harness pays a separate PaymentIntent (/t/pay), so Stripe's session is open with no payment intent and the lookup returns nothing. Needs a payment through the hosted Checkout page (checkout.stripe.com is not reachable from the test runner). The account kept lifetime; the payment stays paid. |  |
| pass | Creator license | LC6b the refunds now add up to the whole 5000p (1000 + 1500 + 2500): the last one is booked once under its own entry, stripe_clearing for the sale is 0 = what remains at Stripe, platform_license and tax_payable net to 0, the journal balances | `{"stripe":[2500,"succeeded"],"answers":[2,0],"journal":"license_sale/stripe_clearing:5000 license_sale/platform_license:-5000 license_refund:re_3Um1vyFQN3vs6qOu09IrPKqC/s` |
| pass | Creator license | LC5b2 the refunded duplicate (1000p, booked with its plain license_refund) gains nothing from the per-refund booking: no statement, the journal still license_sale + license_refund only, stripe_clearing 0, balanced | `{"answer":{"ok":true,"statements":0},"journal":"license_sale/stripe_clearing:1000 license_sale/platform_license:-1000 license_refund/stripe_clearing:-1000 license_refund/` |
| pass | Creator license | LC5f a term license (1000p) paid with the refund-fail card, refunded 400p at Stripe: the refund first succeeds and is booked once under license_refund:<id> (stripe_clearing -400), stripe_clearing 600 | `{"paid":true,"stripe":[400,"succeeded"],"answer":{"ok":true,"statements":2},"journal":"license_sale/stripe_clearing:1000 license_sale/platform_license:-1000 license_refun` |
| pass | Creator license | LC5f2 the refund then fails at Stripe (status failed, recorded in stripe_refunds): it is put back once under license_refund_failed:<id> (the refund lines reversed), stripe_clearing back to 1000 = what Stripe holds, run again adds nothing; the license is kept | `{"stripe":["failed","expired_or_canceled_card"],"answers":[2,0],"journal":"license_sale/stripe_clearing:1000 license_sale/platform_license:-1000 license_refund:re_3Um1woF` |
| not testable | Creator license | LC5g-w the lost dispute booked by the webhook itself: Stripe's dispute du_1Um1wqFQN3vs6qOuvNvCluqz is lost and its events were processed, but handleStripeEvent reaches revokeCreatorFee (and bookLicenseChange) only through the same session lookup as LC6, which the harness's PaymentIntent cannot satisfy. The payment stays paid; journal: license_sale/stripe_clearing:1000 license_sale/platform_license:-1000. |  |
| pass | Creator license | LC5g the lost dispute (1000p, no refunds) takes out what is booked for the sale: license_dispute stripe_clearing -1000, platform_license +1000 less tax, balanced; stripe_clearing for the sale 0 | `{"dispute":["lost",1000],"answer":{"ok":true},"journal":"license_sale/stripe_clearing:1000 license_sale/platform_license:-1000 license_dispute/platform_license:1000 licen` |
| pass | Creator license | LC5g2 (F18, #566) the lost dispute booked a second time, with nothing still booked for the sale (stripe_clearing 0): answered 200 ok without error, no journal row added, the journal unchanged row for row, still one license_dispute entry | `{"answer":{"status":200,"ok":true},"rows":[4,4],"journal":"license_sale/stripe_clearing:1000 license_sale/platform_license:-1000 license_dispute/platform_license:1000 lic` |
| pass | Creator license | LC5g3 (F18, #566) a won dispute on a license with no license_dispute entry (the refund-fail term license, money still booked for it): answered 200 ok without error, no journal row added, the journal unchanged row for row, no license_dispute_won entry | `{"answer":{"status":200,"ok":true},"rows":[6,6],"stripe_clearing":1000,"journal":"license_sale/stripe_clearing:1000 license_sale/platform_license:-1000 license_refund:re_` |
| pass | Creator license | LC5g4 (F18, #566) a lost dispute booked on a license already refunded in full (the refunded duplicate, 1000p refunded, stripe_clearing 0, 0 left at Stripe): answered 200 ok without error, no journal row added, the journal unchanged row for row, no license_dispute entry | `{"answer":{"status":200,"ok":true},"rows":[4,4],"left_at_stripe":0,"journal":"license_sale/stripe_clearing:1000 license_sale/platform_license:-1000 license_refund/stripe_` |
| pass | Creator license | LC7 the buyer's refund route does not take a license (it is not a game purchase) | `[404,"not_found"]` |
| not testable | Tax | TX1 tax at every step: stripe_tax_enabled is off (no row: default off) on the test Worker, and turning it on needs tax registrations added in the Stripe Dashboard (the setting's own label), which is a change to the Stripe sandbox account itself that these tests may not make. Every sale above was recorded with tax_cents 0 and no tax_payable journal line. The split on a tax-inclusive price (base = price - tax) is covered by unit tests only. |  |
| pass | Stripe events | no Stripe event of this run is left unprocessed or in error | `[]` |

### 11-stripe-payout

A real Stripe sandbox payout. First run 22:08 to 22:10 UTC (`/tmp/sbx/s5/11-run1.out`): 5 passed, 1 failed (P4, a test
flaw), 1 not testable. Rerun following the same payout (`PAYTEST_PAYOUT=po_1UlyUVFQN3vs6qOugKjfx2k9`, 22:11 UTC,
`/tmp/sbx/s5/11-run2.out`, copied to `paytest/out/11-stripe-payout.out`): 6 passed, 0 failed, 1 not testable. P1 and the
balance notes are from the first run (the rerun makes no sales).

What the sandbox showed:

- The sandbox account's available GBP balance was -8127p (pending 9,777,495p). Stripe refuses a payout below £200
  (`amount_too_small`, "Amount must be no less than £200.00") and one above the available balance
  (`balance_insufficient`), from probes before the suite.
- Four £99.99 sales paid with `pm_card_bypassPending` through the buy route lifted the available balance to 30629p at
  once; `POST /v1/payouts` of 20000p then made `po_1UlyUVFQN3vs6qOugKjfx2k9` (standard, to the account's test bank
  account `ba_1UljlAFQN3vs6qOuahKirpzW`, arrival date 2026-12-14), and Stripe had it `paid` within a second, before
  its arrival date.
- Stripe sent `payout.updated` x2, `payout.paid` and `payout.created`, in that order (`payout.created` 0.8 s after
  `payout.paid`); each was stored and processed without an error. The platform booked the payout once on
  `payout.paid`: a `stripe_payouts` row (paid, 20000, arrival 2026-12-14) and the journal pair `cash_in_transit` +20000 /
  `stripe_clearing` -20000. The cash-in-transit job left it in transit without an alert; the same `payout.paid` under
  another event id booked nothing more.
- The account's external accounts cannot be listed with the test Worker's key (`more_permissions_required`).
- The first run's P4 failure: the suite read the `payout.paid` row 0.2 s before its processing finished
  (`processed_at` null, the `stripe_payouts` row already written). The suite now waits until every event Stripe lists for
  the payout is stored and processed. No expectation was changed.

Not testable: P8, the payout reaching the Wise balance and being matched (the Stripe sandbox pays its own test bank
account, never the Wise sandbox); the matching is `05-wise-webhooks` M1 to M6.

Evidence is shortened to about 170 characters; the full lines are in `paytest/out/`.

| Result | Area | Case | Evidence |
| --- | --- | --- | --- |
| note | Stripe payout | account acct_1UljjyFQN3vs6qOu: payouts_enabled true, schedule {"delay_days":2,"interval":"daily"}, debit_negative_balances true |  |
| note | Stripe payout | external accounts: not readable with this key (more_permissions_required: the key lacks the permission for this endpoint); the account object lists none (field absent) |  |
| note | Stripe payout | the test Worker's webhook endpoint listens to payout.created true, payout.paid true, payout.failed true |  |
| note | Stripe payout | following po_1UlyUVFQN3vs6qOugKjfx2k9 made earlier: paid, 20000 gbp, arrival 2026-12-14T00:00:00.000Z |  |
| note | Stripe payout (run 1) | balance before: available -8127p, pending 9777495p |  |
| pass | Stripe payout (run 1) | P1 4 sale(s) of £99.99 paid with Stripe's bypass-pending test card through the buy route, each recorded as paid | `{"paid":["paid","paid","paid","paid"],"sales":4}` |
| note | Stripe payout (run 1) | balance after the sales: available 30629p (was -8127p), pending 9777495p |  |
| pass | Stripe payout | P2 Stripe made the payout: po_1UlyUVFQN3vs6qOugKjfx2k9, 20000 gbp, paid, to ba_1UljlAFQN3vs6qOuahKirpzW | `{"id":"po_1UlyUVFQN3vs6qOugKjfx2k9","status":"paid","amount":20000,"method":"standard","arrival":1797206400,"destination":"ba_1UljlAFQN3vs6qOuahKirpzW","automatic":false}` |
| note | Stripe payout | Stripe's event list for po_1UlyUVFQN3vs6qOugKjfx2k9: 4 event(s); stored by the test Worker: 4 |  |
| note | Stripe payout | after 1 s: Stripe has the payout paid (arrival 2026-12-14T00:00); the test Worker received [["payout.updated","processed",null],["payout.updated","processed",null],["payout.created","processed",null],["payout.paid","processed",null]]; Stripe's own event list has payout.paid |  |
| pass | Stripe payout | P3 payout.created as Stripe delivered it was received and processed without an error (the platform books nothing for it) | `{"id":"evt_1UlyUWFQN3vs6qOuZ9QwTu3E","type":"payout.created","received_at":1797113409115,"processed_at":1797113409183,"error":null,"status":"paid"}` |
| pass | Stripe payout | P4 payout.paid, delivered by Stripe, is processed: one stripe_payouts row (paid, the amount, the arrival date) | `{"event":{"id":"evt_1UlyUWFQN3vs6qOupwblZv3r","type":"payout.paid","received_at":1797113408282,"processed_at":1797113408470,"error":null,"status":"paid"},"row":{"id":"po_...` |
| pass | Stripe payout | P5 the journal moves 20000p from stripe_clearing to cash_in_transit, balanced | `["stripe_payout/cash_in_transit:20000","stripe_payout/stripe_clearing:-20000"]` |
| pass | Stripe payout | P6 the cash-in-transit job leaves it in transit (no Wise credit of that amount; not yet three days past its arrival date, so no alert) | `{"job":0,"run_error":null,"row":{"status":"paid","alerted_at":null}}` |
| pass | Stripe payout | P7 the same payout.paid again under another event id books nothing more (the entry key is the payout) | `{"status":200,"json":{"received":true}}` |
| not testable | Stripe payout | P8 the payout landing in the Wise GBP balance and being matched (wise_cash): the Stripe sandbox pays to its own test bank account, never into the Wise sandbox balance, so no balances#update credit follows; the matching is covered with signed events in 05-wise-webhooks M1 to M6 |  |

### 12-risk-model

`docs/risk-model.md` rule by rule, each case naming the line it checks. Sales go through the buy route with Stripe's
test cards; the card, Radar rating and links are read by the platform's own "processing fees" job; the model runs as the
platform's own queue run. SQL staging is named in the suite: a held sale's date moved back 15 days (RL6), the creator
under test moved to the front of `risk_jobs`. Latest run on the test Worker deployed from main `4c8fd43` (#561),
2026-12-13, about 00:40 to 00:52 UTC (`bash paytest/run.sh 12`, `paytest/out/12-risk-model.out`, copy
`/tmp/sbx/12-run-4c8fd43.out`): 44 passed, 0 failed, 0 findings, 3 not testable. For #561 (F17) RF2b became a check and
RF2a, RF2c were added, and RV4b now asks that the earlier red-line deadline is kept exactly. The final run before the fix
(run 5) was 2026-12-12, 23:15 to 23:23 UTC (`/tmp/sbx/s5/12-run5.out`): 41 passed, 0 failed, 1 finding (RF2b, F17), 3 not
testable. Every setting changed (`risk_model_enabled`, `risk_mode_linked_strong`, `risk_review_sla_hours_l2`, `_l3`,
`_appeal`, `risk_platform_ratio_warn_percent`, `_alert_percent`) was put back in a `finally`; afterwards no `risk_*`
setting row was left on the test Worker (as before the run).

Earlier runs: run 1 (22:11 to 22:19 UTC) 38 passed, 4 failed (RS1, RS2, RF1, RF2), all test flaws: the fixed Wise test
account is linked by hundreds of earlier test creators, so Z (meant to have its own account) also got
`shared_recipient`, and X and Y got `linked_creators_threshold` (their links' earnings together above the £2000
identity-check threshold) and went to L3 at once; the "minors" finding needs the game it is about
(`src/risk-admin.ts` line 196). Runs 2 and 3 were stopped by hand after false failures (RM2 to RL7: the queue never
reached the creator); run 4 (22:45 to 22:56 UTC) 40 passed, 1 failed (RL9: the case was evaluated by a scheduled run that
had read the settings before `risk_review_sla_hours_l2` was set to 16, so it got 120), 1 finding (RF2b), 3 not testable.

What the sandbox showed:

- A sale queues its creator (`cause: sale`). With `risk_model_enabled` off the queue is not drained and no signal is
  raised; `risk_mode_linked_strong` `flag` raises the signal without holding, `hold` holds exactly the three sales it
  names and not the creator's fourth sale (their credits `evidence_hold` 1, the other 0).
- One strong attribution signal (`linked_strong`, the creator's own card on three buyers' sales): L2, not paused,
  index 35, due 120 business hours on (A/B with 16: due 16 business hours on); nothing shown to the creator until a held
  sale is 14 days old, then "being checked". A released sale is not held again; a cleared signal is not raised again on
  the same evidence.
- `value_transfer` (4 sales of £75, 2 payers, no play): strong red line, its sales held, L2 due in 24 business hours;
  the creator's own card then on those buyers: L3, paused with reason `connected` and the date, index 70, the L3
  deadline the earlier red-line one (within 72 hours). An appeal is due in 120 business hours (A/B 4), a second one is
  refused 409, an overturned appeal clears every signal, releases the sales and lifts the pause.
- A reviewer's pause: L3, reason `review`, due 72 business hours on (A/B 8); resumed: L0.
- Two creators on one bank account (Wise's loose hash, read back from the Wise sandbox recipient, equal for both, other
  for a third): `shared_recipient` for both, L2. The "minors" finding on one: suspended, L4, the recipient hash banned;
  the other then gets `closed_relink` (conclusive), L3, reason `closed`. On `4c8fd43` (F17): evaluated again at L2 its
  deadline holds (2026-12-19 00:00); at the escalation to L3 (00:49:49 UTC on a Sunday) it becomes 2026-12-17 00:00,
  72 business hours on and earlier than the L2 date, which the creator is shown; evaluated again at L3 it holds.
- Sale facts: a buyer on the creator's network is flagged `same_network`, not held; Radar `elevated` alone is not held;
  both on one sale hold that sale ("two weak facts"); four different cards from one buyer in 24 hours hold all four
  ("card testing"); a creator cannot pay for their own game, for themselves or as a gift to a friend (409 `own_game`);
  "refund as fraud" makes one Stripe refund with reason `fraudulent` and marks the sale.
- The daily pass writes the platform guard (`_risk_platform_guard`, the worse ratio 3.32% on the test Worker) and adds
  no signal, case or hold; the warn and alert settings A/B/C give `ok`, `warn`, `alert`.
- The daily pass also queued every creator with recent sales or active signals (540, later 721, on the test Worker);
  the scheduled runs drained them at about 5 to 7 a minute and held the `risk-evaluate` lease for its full 5 minutes
  each time it was read. `docs/risk-model.md` states no throughput, so this is recorded, not judged.

Finding F17 (RF2b, runs 4 and 5 on 2026-12-12: a case stepping from L2 to L3 kept its L2 review deadline) is fixed by
#561 and verified (RF2a, RF2b, RF2c, RV4b); no finding in the latest run.

Not testable: RF7 (a Radar `highest` rating: blocked before the charge by Radar's default rule), the risk emails (no
mail record), the account safety track (one fixed user agent in the harness). Rules without a case are listed under
"Not testable in the sandbox, and not yet run" and as "not covered" notes in the suite.

Evidence is shortened to about 170 characters; the full lines are in `paytest/out/`.

| Result | Area | Case | Evidence |
| --- | --- | --- | --- |
| pass | Link (strong) | RQ1 a sale puts its creator in the risk queue (docs/risk-model.md: "events (sales, refunds, disputes, early fraud warnings, charge facts, payout account changes, withdrawals) call enqueueRisk") | `[{"cause":"sale"}]` |
| pass | Link (strong) | RL0 the processing fees job records the creator's own card (account_cards) and each sale's card; the three visa sales share it, the mastercard sale does not | `{"own_cards":1}` |
| pass | Link (strong) | RM1 A/B risk_model_enabled off: the queue is not drained and no signal is raised (docs/risk-model.md: "`risk_model_enabled` turns the whole model off.") | `{"queued":true,"signals":0}` |
| pass | Link (strong) | RM2 A/B risk_mode_linked_strong flag: the signal is raised (strong, LINK) but no sale is held (docs/risk-model.md: "every signal has `risk_mode_<code>`, one of `off`, `shadow`, `flag` or `hold`") | `{"signals":["linked_strong/strong/active"],"held":0}` |
| pass | Link (strong) | RL1 hold mode: the three sales the signal names are held (their credit on hold), the creator's other sale is not (docs/risk-model.md: "A strong signal in `hold` mode holds the sales it names and nothing else. The creator's other earnings keep clearing on time.") | `{"held":["risk model: linked_strong","risk model: linked_strong","risk model: linked_strong",null],"ledger":[1,1,1,0]}` |
| pass | Link (strong) | RL2 one strong attribution signal and no behaviour signal: L2 Review, not L3, withdrawals not paused (docs/risk-model.md: "A restriction needs both kinds of evidence."; table: "L2 Review \| a strong signal") | `{"level":2,"restricted_at":null,"index":35}` |
| pass | Link (strong) | RL3 the risk index orders the queue: one strong family is 35 (docs/risk-model.md: "The risk index (weak 10, strong 35, conclusive 100 per family) only orders the queue.") | `35` |
| pass | Link (strong) | RL4 the review deadline is risk_review_sla_hours_l2 (120) business hours from the evaluation (docs/risk-model.md: "review within `risk_review_sla_hours_l2` business hours") | `{"due":"2026-12-19T00:00:00.000Z","from":"2026-12-13T00:45:37.208Z"}` |
| pass | Link (strong) | RL5 the creator is told nothing below L3: no pause, no reason; a held sale younger than 14 days is not shown as "being checked" (docs/risk-model.md: "Sales held from day 14: "Being checked" on each one") | `{"paused":false,"reason":null,"until":null,"checking":[],"appeal":null}` |
| pass | Link (strong) | RL6 A/B the same held sale dated 15 days back (SQL): now listed as being checked | `["pur_3370ff1642144a2aa4c2"]` |
| pass | Link (strong) | RL7 an admin releases one held sale; the next evaluation does not hold it again (docs/risk-model.md: "a sale a person released is not held again") | `{"answer":{"ok":true,"level":2,"released":1},"hold":"resolved: risk review: paytest 12"}` |
| pass | Link (strong) | RL8 the reviewer clears the signal as legitimate: its holds are released, and the next evaluation raises no new episode on the same evidence (docs/risk-model.md: "A cleared episode is not raised again on the same evidence keys") | `{"answer":{"ok":true,"level":0,"allowed":6,"released":2,"code":"linked_strong"},"signals":["linked_strong#1/cleared"],"held":0}` |
| pass | Behaviour (red line) | RV1 value moved to a few payers who never play (4 sales, £300, 2 payers, no play): value_transfer (strong, MOVE, red line), its sales held | `{"signals":["value_transfer/strong/redline"]}` |
| pass | Behaviour (red line) | RV2 behaviour alone never restricts: L2, withdrawals not paused (docs/risk-model.md: "A victim of someone else's fraud shows behaviour without attribution, so behaviour alone never restricts anyone.") | `{"level":2}` |
| pass | Behaviour (red line) | RV3 a red-line case at L2 is due within risk_review_sla_hours_redline (24) business hours (docs/risk-model.md: "Red-line signals ... are reviewed within `risk_review_sla_hours_redline`") | `{"due":"2026-12-15T00:00:00.000Z","since":"2026-12-13T00:47:00.377Z"}` |
| pass | Behaviour (red line) | RV4 strong behaviour plus strong attribution (value_transfer + linked_strong): L3 Restricted (docs/risk-model.md: "L3 takes a conclusive signal, or a strong behaviour signal plus a strong attribution signal.") | `{"level":3,"signals":["value_transfer/active","linked_strong/active"]}` |
| pass | Behaviour (red line) | RV5 at L3 the creator sees the pause with its reason category and the date, never the check (reason "connected": "Some recent sales appear to come from accounts connected to yours") (docs/risk-model.md: "At L3: a pause notice with the reason category and the date.") | `{"paused":true,"reason":"connected","until":1797292800000,"checking":[],"appeal":null}` |
| pass | Behaviour (red line) | RV4b (F17) the L3 review is due no later than risk_review_sla_hours_l3 (72) business hours after the case reached L3 (docs/risk-model.md: "L3 Restricted \| ... review within `risk_review_sla_hours_l3`"); the red-line deadline from L2 (24 business hours), already earlier than the L3 one, is kept exactly | `{"due":"2026-12-15T00:00:00.000Z","l3_since":"2026-12-13T00:47:08.998Z","l2_due":"2026-12-15T00:00:00.000Z"}` |
| pass | Behaviour (red line) | RV6 two strong families: risk index 70 | `70` |
| pass | Behaviour (red line) | RA1 the creator asks for a review: acknowledged at once, answer due within risk_review_sla_hours_appeal (120) business hours (docs/risk-model.md: "Request for a review: acknowledged at once and answered within `risk_review_sla_hours_appeal`.") | `{"id":"ap_b0950809e1434ce8a17b","due":1797638400000}` |
| pass | Behaviour (red line) | RA2 a second request while one is open is refused (409) | `[409,"conflict"]` |
| pass | Behaviour (red line) | RA3 the appeal overturned: every active signal cleared, the held sales released, the pause lifted (docs/risk-model.md: "answer an appeal (overturning clears every active signal)") | `{"answer":{"ok":true,"level":0,"outcome":"overturned"},"signals":["value_transfer/cleared","linked_strong/cleared"],"level":0}` |
| pass | Reviewer pause | RP1 a reviewer's pause puts the case at L3 and pauses withdrawals; the creator is told (reason "review") (docs/risk-model.md: "L3 Restricted \| conclusive, or strong behaviour + strong attribution, or a reviewer's pause or finding") | `{"level":3,"status":{"paused":true,"reason":"review","until":1797465600000,"checking":[],"appeal":null}}` |
| pass | Reviewer pause | RP2 A/B risk_review_sla_hours_l3 72 then 8: the L3 review is due 72 business hours after the pause, the next one 8 (docs/risk-model.md: "review within `risk_review_sla_hours_l3`") | `{"p1_h":95,"p2_h":31}` |
| pass | Reviewer pause | RA4 A/B risk_review_sla_hours_appeal 4: the answer is due 4 business hours on (RA1: 120 by default) | `{"id":"ap_08464dc03601441abc42","due":1797220800000}` |
| pass | Reviewer pause | RP3 resumed: back to L0 and not paused | `0` |
| note | Reviewer pause | RP4 a withdrawal of a paused creator waiting as risk_review at the payout run is 08-wise-quotes-funding PF4 (the same reviewer pause, through the real payout run and Wise) |  |
| pass | Reviewer pause | RL9 A/B risk_review_sla_hours_l2 16 (RL4: 120): the same linked_strong case is due 16 business hours on | `{"level":2,"hours":39}` |
| pass | Payout account | RS0 the payout accounts are linked through the real route (Wise sandbox recipients); the stored recipient_hash is Wise's details.hashedByLooseHashAlgorithm, the same for X and Y, another for Z (docs/risk-model.md: "`recipient_hash` is Wise's `details.hashedByLooseHashAlgorithm`") | `{"answers":[200,200,200],"same_xy":true,"z_differs":true,"wise":true}` |
| pass | Payout account | RS1 a payout account matching another creator's raises shared_recipient (strong, ACCOUNT) for both, naming the other creator; the creator with their own account has none | `{"x":["shared_recipient"],"y":["shared_recipient"],"z":[]}` |
| pass | Payout account | RS2 a strong attribution signal with no behaviour: L2 for both, not paused | `[2,2]` |
| pass | Payout account | RF2a (F17) a case evaluated again at the same level (Y, L2) keeps its review deadline and level_since | `{"level":[2,2],"due":["2026-12-19T00:00:00.000Z","2026-12-19T00:00:00.000Z"]}` |
| pass | Payout account | RF1 a reviewer confirms the "minors" finding on X: account suspended, L4, the payout recipient banned (docs/risk-model.md: "\| Minors \| Account suspended, L4, payout recipients, identity and cards permanently banned \|") | `{"answer":{"ok":true,"level":4,"finding":"minors","second":false,"set_level":4,"suspended":true,"banned":1,"removed":true,"hidden":false,"held":0},"user":"suspended","...` |
| pass | Payout account | RF2 the ban list feeds closed_relink: Y, on the same account, gets the conclusive signal, L3, and is told "Your payout details match an account we closed" (reason closed) (docs/risk-model.md: "The ban list (`risk_bans`) feeds the `closed_relink` signals.") | `{"signals":["shared_recipient/strong","closed_relink/conclusive"],"level":3,"status":{"paused":true,"reason":"closed","until":1797465600000,"checking":[],"appeal":null}}` |
| pass | Payout account | RF2b (F17) a case stepping from L2 (shared_recipient, due in risk_review_sla_hours_l2 = 120 business hours) to L3 (closed_relink) is due by the earlier of the old deadline and risk_review_sla_hours_l3 (72) business hours from the escalation: here the L3 one, earlier than the L2 date; the creator is shown that date (status.until) (docs/risk-model.md: "L3 Restricted \| ... review within `risk_review_sla_hours_l3`") | `{"l2_due":"2026-12-19T00:00:00.000Z","l3_since":"2026-12-13T00:49:49.608Z","l3_due":"2026-12-17T00:00:00.000Z","l3_sla_due":"2026-12-17T00:00:00.000Z","creator_until":...` |
| pass | Payout account | RF2c (F17) the case evaluated again at L3: the deadline and level_since unchanged | `{"level":3,"due":["2026-12-17T00:00:00.000Z","2026-12-17T00:00:00.000Z"]}` |
| pass | Sale facts | RF3 a buyer on a network the creator signed in from: the sale is flagged same_network, not held (docs/risk-model.md: "Single facts are flagged by default (design D3): same network") | `{"flags":"[\"same_network\"]","hold":null,"radar":"normal"}` |
| pass | Sale facts | RF4 Stripe's elevated-risk test card: Radar rates the charge elevated (read by the fees job); elevated alone is below risk_radar_hold (highest), so the sale is not held for it | `{"radar":"elevated","flags":"[\"same_network\"]","hold":null}` |
| pass | Sale facts | RF5 two weak facts of different kinds on one sale (same network + elevated Radar rating): that sale is held, the one with one fact and the unlinked one are not (docs/risk-model.md: "The sale is held only when two weak facts of different kinds meet on one sale.") | `{"held":[null,"risk model: two weak facts on one sale",null]}` |
| pass | Sale facts | RF6 card testing: one buyer paying with 4 different cards in 24 hours (risk_buyer_cards_per_day 4) has those sales held (docs/risk-model.md: "Card testing, a `highest` Radar rating and early fraud warnings still hold the sale.") | `["card testing: the buyer used 4 different cards in 24 hours","card testing: the buyer used 4 different cards in 24 hours","card testing: the buyer used 4 different ca...` |
| not testable | Sale facts | RF7 a "highest" Radar rating: Stripe's highest-risk test card is blocked by Radar's default rule before it is charged, so no sale exists to hold; changing the Radar rules is a change to the sandbox account. The hold on Radar's rating is the same code path as RF4 with the level compared to risk_radar_hold |  |
| note | Sale facts | RF8 an early fraud warning holding the sale is 03-disputes D2 (Stripe's own radar.early_fraud_warning.created on pm_card_createIssuerFraudRecord) |  |
| pass | Sale facts | RF9 the checkout refuses a creator paying for their own game, as a gift to a friend (409 own_game) or for themselves (docs/risk-model.md: "The checkout refuses a creator paying for their own game, for themselves or as a gift (D2).") | `[409,"own_game",400]` |
| pass | Sale facts | RF10 the reviewer's "refund as fraud": one Stripe refund of the whole sale with reason fraudulent, the sale refunded and marked as a fraud refund (docs/risk-model.md: "refund as fraud (Stripe `reason=fraudulent`, which also adds the card and email to Radar's block lists)") | `{"answer":{"ok":true,"level":0,"refunded":1},"stripe":[[199,"fraudulent","succeeded"]],"sale":{"status":"refunded","fraud_refund":1}}` |
| note | Sale facts | RF10 block lists emptied after the fraud refund: ["card_fingerprint_blocklist:rsli_1Um0zjFQN3vs6qOuB1ffzhig"] |  |
| pass | Platform guard | RG1 the daily pass writes the platform guard: the count ratio of early fraud warnings plus disputes to card payments over 30 days and this month, and the failed share (docs/risk-model.md: "Platform guard: the VAMP-shaped count ratio of early fraud warnings plus disputes to card payments") | `{"level":"alert","last30":{"payments":1851,"reported":57,"ratio":3.08,"failed":11,"failedShare":0.59},"month":{"payments":1845,"reported":57,"ratio":3.09,"failed":11,"...` |
| pass | Platform guard | RG2 it takes no action on any creator: no signal, case or hold added by the pass (docs/risk-model.md: "It takes no action on any creator.") | `{"before":{"s":881,"c":784,"h":135},"after":{"s":881,"c":784,"h":135},"cron_ran":true}` |
| pass | Platform guard | RG3 A/B/C risk_platform_ratio_warn_percent and _alert_percent around the ratio (3.09%): above both "ok", warning below it "warn", alert below it "alert" (docs/risk-model.md: "The owner is emailed at `risk_platform_ratio_warn_percent` and `risk_platform_ratio_alert_percent`.") | `{"ratio":3.09,"levels":["ok","warn","alert"]}` |
| note | Platform guard | RG3 the owner's email at warn and alert (once a day, with 20 or more payments) is not recorded anywhere the suite can read |  |
| not testable | Not covered | "Admins are emailed when a case reaches L2 or L3." / "The creator is emailed only when withdrawals are paused or when they are cleared." / "Emails: when withdrawals are paused, when they are cleared, and when an appeal is received.": the test Worker records no sent mail where the suite can read it; the level changes that trigger them are RL2, RV4, RA3, RP1 |  |
| not testable | Not covered | "Account safety track" (sign-in from a new network and device + sign-in change + new payout account or withdrawal within 72 hours; safety_hold; "Was this you?"): the harness signs every test account in with one fixed user agent (paytest/index.ts cookieOf), so a sign-in from a new device cannot be made; the pattern needs a new network and a new device |  |
| note | Not covered | not covered: "First withdrawal (D1)": with `risk_first_payout_auto` on, a first withdrawal skips the review only with no signal ever, L0, 5 payers and a passed name check: not run in this round: it needs a full withdrawal through Wise per arm and a name check that passed (the sandbox returns none; only /t/payout can put one on). The review itself (payout_first_review) is 04-payouts U1 |  |
| note | Not covered | not covered: Signal expiry: "a weak signal expires" after risk_weak_expiry_days (30), strong after 90; red lines and conclusive never: needs signals whose conditions stopped holding for 30 or 90 days; not staged |  |
| note | Not covered | not covered: Trust tier "established" (90 days, 50 sales, 30 payers, a delivered payout) and "never for an established creator" on two weak families: needs 90 days of history and 50 sales; not staged |  |
| note | Not covered | not covered: ghost_share (shadow until 60 days of live sales), the daily ghost share and queueing creators due: needs sales 7 days old from accounts younger than 24 hours that never play; the daily pass ran in RG1 (the ghost share is null below 20 sales in the window) |  |
| note | Not covered | not covered: fraud_cluster, fraud_watch, repeat_cluster, linked_fraud, radar_share, decline_storm, payer_concentration, refund_cycling, linked_weak_cluster, own_payment_fraud, closed_relink_soft, mutual_purchases, linked_creators_threshold, third_party_payout, payee_conflict, sanctioned_access, content signals, offplatform_payment: one case per signal was not in scope of this round; the levels and holds they feed are shown with linked_strong, value_transfer, shared_recipient and closed_relink. Several need many distinct test cards (fraud_cluster needs 3 cards with fraud reports) or content-check events |  |
| note | Not covered | not covered: Findings other than "minors": content first/concealed, off-platform payments, moving money, third-party payout, sanctions; reverse a removed game's sales (D7): not run in this round; the finding route and the ban list are shown with "minors" (RF1, RF2); reverse_game uses the removal refunds of 02-refunds D1 to D4 |  |
| note | Not covered | not covered: "Payout run: re-evaluates the creator just before funding": 08-wise-quotes-funding PF4 (a reviewer pause taking effect at the payout run) |  |
| note | Not covered | not covered: Risk "Metrics" page (design §10.1): an admin read-only page; no rule to check |  |
| note | Not covered | not covered: risk_review_sla_hours_redline A/B: one value (24, RV3): a second red-line case costs another £300 of sandbox sales; the redline SLA differs from the L2 one (RL4) as stated |  |

### 13-scheduled-jobs

The three cron lines of `wrangler.jsonc` (`17 3 * * *`, `*/10 * * * *`, `* * * * *`) run through the platform's own
scheduled handler (`/t/cron`), and a case for each payment job no suite exercised before. The scheduled handler
(`src/index.ts` `scheduled`) and the suite case for each payment job:

| Job | Cron lines | What it does | Case |
| --- | --- | --- | --- |
| (none) | `* * * * *` | The handler returns after playing, pipeline reconcile and workbench revokes, before any payment job | 13 CR1 |
| removal refunds | `*/10`, daily | Refunds buyers of removed games, per order with backoff | 02 D1 to D4 |
| stripe events | `*/10`, daily | Retries stored Stripe events not processed after 5 minutes; gives up after 8 attempts | 13 SE1 to SE3 (new) |
| cash in transit | `*/10`, daily | Stripe payouts not matched to a Wise credit 3 days after arrival are sent to an admin | 05 M1 to M6; 11 P6 |
| processing fees | `*/10`, daily | Stripe's fee, card fingerprint, Radar level, charge risk facts | 01 A14, A14b; 12 RL0, RF4, RF6 |
| risk model | `*/10`, daily | Evaluates queued creators, 40 a run | 12 (every case), RQ1 |
| refund exchange | `*/10`, daily | Exchange difference on refunds in another currency | 02 D4 |
| payouts | `*/10`, daily | Funds and follows authorised withdrawals at Wise | 04 to 08 |
| commission change | `*/10`, daily | A scheduled commission change becomes the current rate | 13 CC1 to CC4 (new) |
| risk daily | daily | Platform ghost share and guard, queues creators due | 12 RG1 to RG3 |
| gift requests | daily | Lapsed gift requests closed, answered ones removed after a year | 13 GR1, GR2 (new) |
| cleanup | daily | Among others: expired coupon holds and Checkout Session records | 13 CR3 (runs without an error; the rows it deletes are already ignored by the queries once expired) |

Run 1 (22:56 to 23:01 UTC, `/tmp/sbx/s5/13-run1.out`): 12 passed, 1 failed (CR3, a test flaw: the Worker's own 23:00
scheduled run started its `payouts` job just before the suite's daily run and finished after it, writing its earlier
start time over the suite's in `job_runs`; every `/t/cron` call now waits for minutes 5 to 8 of each ten). Run 2 (23:02
to 23:15 UTC, `/tmp/sbx/s5/13-run2.out`, copied to `paytest/out/13-scheduled-jobs.out`): 13 passed, 0 failed.

What the sandbox showed:

- A real Stripe `charge.refunded` event of a refunded sale, put back to "not processed" (SQL, as when the Worker stops
  after answering Stripe), was fetched from Stripe and processed by the "stripe events" job; nothing was booked twice
  (same ledger, journal and refund rows). An event id Stripe does not have is answered 404 ("No such notification"),
  counted as an attempt with its error kept, and given up at the eighth attempt (`failed_at`), after which runs leave it.
- The scheduled commission change: the admin route refuses a past date (400); staged with SQL for yesterday at 20/10/20,
  a new order locked 2000 bps before the job ran; the ten-minute run made the rates current and cleared the date; the
  order paid 499p split 100p/399p. The rows were put back exactly as they were (no row for these keys before), and the
  next order locked 1500 bps. The test Worker sold at 20% for those minutes (no other suite ran).
- A lapsed gift request (expiry moved into the past with SQL) is closed by the daily line; a gift checkout naming the
  closed request still opens (200) and the request stays closed (noted).
- No job recorded an error in the ten-minute or the daily run.

Evidence is shortened to about 170 characters; the full lines are in `paytest/out/`.

| Result | Area | Case | Evidence |
| --- | --- | --- | --- |
| pass | Cron lines | CR1 the every-minute line runs playing, pipeline reconcile and workbench revokes and no payment job (the handler returns before them) | `["pipeline reconcile","playing","workbench revokes"]` |
| pass | Cron lines | CR2 the ten-minute line runs every payment job: removal refunds, stripe events, cash in transit, processing fees, risk model, refund exchange, payouts, commission change; none of the daily ones | `{"ran":["cash in transit","commission change","copyright restores","debug sessions","engagement","identity index","jams","mature","payouts","picks","pipeline reconcile","...` |
| note | Cron lines | CR2 errors recorded by this ten-minute run: [] |  |
| pass | Stripe events retry | SE1 a stored Stripe event left unprocessed (charge.refunded, older than 5 minutes) is fetched from Stripe and processed by the "stripe events" job; the refunded sale it belongs to books nothing twice (same ledger, journal and refund rows) | `{"event":"evt_3UlzAoFQN3vs6qOu1YXzcPPu","row":{"processed_at":1797116847370,"attempts":1,"error":null,"failed_at":null},"ledger":[2,2,0],"journal":[8,8],"refunds":[1,1],"...` |
| pass | Stripe events retry | SE2 an event Stripe cannot return (404) is counted as a failed attempt with its error kept, not processed | `{"attempts":7,"error":"Payment service: No such notification: 'evt_paytest_gone_bc4689718f14146bdfdd'","failed_at":null}` |
| pass | Stripe events retry | SE3 at the eighth failure (STRIPE_EVENT_ATTEMPTS) the event is given up (failed_at set) and the next run leaves it alone | `{"attempts":[8,8],"failed_at":true}` |
| pass | Commission change | CC0 the admin route refuses a change dated in the past (at least 30 days' notice, src/settings.ts) | `[400,"bad_request"]` |
| pass | Commission change | CC1 once the date has come, a new order already locks the new rate (20% = 2000 bps) before the job runs (ratesAt, src/money.ts) | `2000` |
| pass | Commission change | CC2 the ten-minute run's "commission change" job makes the new rates current (20, 10, 20) and clears the date | `{"platform_fee_percent":20,"platform_fee_open_percent":10,"skill_fee_percent":20,"commission_change_on":""}` |
| pass | Commission change | CC3 the order paid: 499 split at the locked 20% (platform 100, creator 399); ledger and journal agree | `{"bps":2000,"fee":100,"net":399,"ledger":399,"journal_sum":0}` |
| pass | Commission change | CC4 settings put back: a new order locks 15% (1500 bps) again | `1500` |
| pass | Gift requests | GR1 a player asks a friend for a game as a gift (pending) | `[200,{"ok":true,"request":"gfr_ij5uw2czucqpyens","already":false}]` |
| pass | Gift requests | GR2 the daily line closes a request past its expiry (status closed, answered) | `{"status":"closed","answered_at":1797117300747}` |
| pass | Gift requests | CR3 the daily line runs the daily payment jobs (risk daily, gift requests, cleanup) and every ten-minute payment job too | `{"ran":["cash in transit","cleanup","commission change","copyright restores","debug sessions","engagement","fingerprints","gift requests","identity index","idle previews"...` |
| note | Gift requests | CR3 errors recorded by this daily run: [] |  |
| note | Gift requests | GR3 paying for a closed request: 200  (a gift can still be bought; the closed request is not reopened: closed) |  |
| note | Jobs | cases for the other payment jobs: processing fees 01-purchases (fees) and 12-risk-model (card and Radar facts); removal refunds and refund exchange 02-refunds D1 to D4 and the exchange case; cash in transit 05-wise-webhooks and 11-stripe-payout; payouts 04 to 08; risk model and risk daily 12-risk-model |  |

### 14-load-purchases (load run)

30 purchases started at once through the real buy route, each paid with `pm_card_visa` and its paid session delivered
to the real webhook; every second session (15) delivered twice more at the same moment. Calls that reach Stripe are
metered by a token bucket in the script at 15 a second (estimated per step: the buy route 2, a payment 3, a repeated
delivery 1). Run 2026-12-12, about 23:01 to 23:02 UTC (`/tmp/sbx/s5/14-run1.out`, copied to
`paytest/out/14-load-purchases.out`): 4 passed, 0 failed.

| Measure | Value |
| --- | --- |
| Purchases started / paid at Stripe / sales recorded | 30 / 30 / 30 (one creator, games at 199p, 299p and 499p; 9970p in all) |
| Granted exactly once | 30 of 30: one purchase row each (paid), one ledger credit equal to the creator share, one balanced journal entry (at least 3 lines, summing to 0) |
| Platform 5xx (buy route, webhook, repeated deliveries) | 0 |
| Stripe 429s seen by the platform | 0 |
| Stripe events delivered by Stripe during the run left in error or unprocessed | 0 |
| Buy route answer (ms) | min 787, median 2181, p90 3497, max 3923 |
| Payment and webhook (ms) | min 1335, median 5902, p90 7956, max 8660 |
| Start to sale recorded (ms) | min 4653, median 10412, p90 13347, max 13842 (wall time of the whole run 13.8 s) |
| Stripe calls (script's estimate) | 180, peak 17 in one second (the bucket starts full, so the first second can exceed the 15 a second it meters; under Stripe's 20 a second either way). The platform's own Stripe calls inside the webhook are not counted by the platform, so the true number is not recorded |
| Wise calls | none (a purchase makes none) |

Evidence is shortened to about 170 characters; the full lines are in `paytest/out/`.

| Result | Area | Case | Evidence |
| --- | --- | --- | --- |
| note | Load | 30 buyers and one creator with 3 games (199, 299, 499) made; Stripe calls metered at 15/s |  |
| pass | Load | LD1 30 purchases started at once: every order paid at Stripe and its sale recorded | `{"paid":30,"recorded":30,"failed":[]}` |
| pass | Load | LD2 each paid order granted exactly once (one purchase row, paid), with one ledger credit equal to the creator share and one balanced journal entry (half of the sessions delivered three times, two of them at once) | `{"bad":[],"checked":30}` |
| pass | Load | LD3 no platform 5xx on the buy route, the pay webhook or the repeated deliveries | `[]` |
| pass | Load | LD4 Stripe's own events for these payments (delivered by Stripe to the test Worker during the run) are processed without an error | `{"n":0}` |
| note | Load | Stripe 429s seen by the platform: 0 ([]) |  |
| note | Load | timings ms: buy {"min":787,"median":2181,"p90":3497,"max":3923}; pay+webhook {"min":1335,"median":5902,"p90":7956,"max":8660}; start to sale recorded {"min":4653,"median":10412,"p90":13347,"max":13842}; wall 13842 |  |
| note | Load | metered Stripe calls by this script's estimate: 180, peak 17 in one second (limit 15); Wise calls: none (a purchase makes none) |  |
| note | Load | creator u_5aq4h82286jpdm; total sold 9970p |  |

## Earlier rounds

### Hosted Checkout in a real browser

From `/tmp/sbx/results.log` (H lines) and `sandbox-testing.md` ("run earlier on main `6c8be6f`"), 2026-12-12. 7 passed,
0 failed. The screenshots named as evidence for H5 were not found in the places checked.

| Result | Area | Case | Evidence |
| --- | --- | --- | --- |
| pass | Hosted Checkout | H1 4242 card paid in USD: sale 499 GBP, split 75/424, presentment USD 671, Stripe fee 34 | `commit 6c8be6f` |
| pass | Hosted Checkout | H2 French card paid in EUR (`location_FR`): sale 1999 GBP, presentment EUR 2491, fee 108 filled by the job, card fingerprint and Radar level filled | `pur_bfb1a0c1c1a34d8e8b34` |
| pass | Hosted Checkout | H3a 3DS challenge failed: order stays open, no sale, `payment_failures` code `payment_intent_authentication_failure` | `ord_qt4hx523yurmc7dhsbky` |
| pass | Hosted Checkout | H3b 3DS challenge completed on the same session: sale 2500 GBP, presentment USD 3360, charge `three_d_secure` authenticated | `pur_393c97666ed94d529d18` |
| pass | Hosted Checkout | H4a declined card 4000 0000 0000 0002: order open, no sale, `payment_failures` code `generic_decline` | `ord_w938h6h6wp8a42z7ibyw` |
| pass | Hosted Checkout | H4b same session paid with 4242 in GBP: sale 999 GBP, split 150/849, no presentment | `pur_4b9635a1e17b44b0a477` |
| pass | Hosted Checkout | H5 payment methods shown: Card, WeChat Pay, Google Pay, Klarna, Bank, Apple Pay, Link, Amazon Pay (USD); Card, Google Pay (EUR, GBP); Alipay absent (excluded by the platform); crypto absent after the owner switched it off | `screenshots` (not found) |

### First scripted rounds, before the suites (2026-12-12, file times about 06:40 to 07:38 UTC)

`/tmp/sbx/results.log` (written until 07:28 UTC; code not recorded apart from the H lines) holds 49 passes and 12
failures, with three attempts at the dispute group. `/tmp/sbx/results-ca01f54.log` (07:38 UTC, code `ca01f54` by its
file name; the same counts as `suite/a.out`, `b.out` and `c.out` together) holds 37 passes and 2 failures. The failures:

| Result | Round | Case | Evidence |
| --- | --- | --- | --- |
| fail | `results.log` | A5 Stripe processing fee recorded on the sale | `still null after 30 s` |
| fail | `results.log` | B4 partial refund of £5 on £19.99: creator share reduced by 85% of £5 | `{"status":"paid","refunded":500,"ledger":["sale:1699","partial_refund:-424"]}` (the later check expects 424p and passes) |
| fail | `results.log`, attempts 1 and 2 | C1 chargeback opened: sale held, dispute recorded; the buyer keeps access | Attempt 1: Stripe dispute `warning_closed`, no balance transactions. Attempt 2: `needs_response`, `[[-499,2000]]` |
| fail | `results.log`, attempts 1 and 2 | C1 dispute won: the share is released once | `still open after 120 s`; `{"note":"still open after 150 s","stripe":"won"}` |
| fail | `results.log`, attempts 1 and 2 | C2 dispute lost: the sale ends and the creator share is taken back | `still paid after 120 s`; `{"note":"still paid after 150 s","stripe":"lost"}` |
| fail | `results.log`, attempts 1 and 2 | C5 "product not received" dispute is held the same way | no evidence recorded |
| fail | `results-ca01f54.log` | D1 early fraud warning on £1.99: refunded in full automatically | ten refunds read back, the last `[199,"succeeded","fraudulent"]` |
| fail | `results-ca01f54.log` | D2 early fraud warning on £25: earnings held | `no warning recorded after 120 s` |

The third dispute attempt in `results.log` passed C1, C1 won, C2 and C5, and also C6 ("paid event arrives after the
chargeback was opened: the sale must not be free to withdraw", `{"stripe_dispute":"needs_response","sale":"paid",
"dispute_open_at":null,"ledger":["sale:424(held)"]}`). C6 is not in the later suites. In `results-ca01f54.log` two
test payments of the dispute group (d1, d2) were declined with `card_declined`; why is not recorded.

### First run of the suites, main `dc49100` (2026-12-12, 09:56 to 09:57 UTC)

`/tmp/sbx/paytest-dc49100.log`, `02.out`, `03.out`.

| Suite | Passed | Failed | Failures |
| --- | --- | --- | --- |
| `01-purchases` | 38 | 0 | |
| `02-refunds` | 35 | 1 | R3 the admin's refund is written to the admin log: `{"method":"POST","path":"/purchases/pur_a5ae5199e7184c1797e9/refund","status":400}` |
| `03-disputes` | 20 | 1 | D2 the held sale is not counted as available or pending in the creator's balance: `{"total":2549,"available":0,"pending":2549,"held":0,...}` |

### Second run, main `66b4726` (2026-12-12, 10:11 to 10:16 UTC)

`/tmp/sbx/paytest-66b4726.log`. `02-refunds` 36 passed (`02b.out`), `03-disputes` 22 passed (`03b.out`), then
`01-purchases` twice: first 35 passed and 3 failed (`01b.out`, 10:13), then 38 passed (`01c.out`, 10:16). The `01b.out`
failures:

| Result | Case | Evidence |
| --- | --- | --- |
| fail | A7 paid at another amount than the order: the earnings are held for review | `{"price":150,"net":127,"risk_hold":null,"ledger":[[127,1]]}` |
| fail | A14 the "processing fees" job records Stripe's fee, the card fingerprint and the Radar level | `{"job":50,"processing_cents":null,"stripe_fee":34,"card_fp":false,"radar":null}` (finding F5) |
| fail | A14 the fee is booked as a provider expense and the journal still balances | `sale/stripe_clearing:499 sale/creator_payable:-424 sale/platform_commission:-75` |

This round's final outputs (`01c.out`, `02b.out`, `03b.out`: 38, 36 and 22 passed, 96 in all) stood under "Cases" until
the rerun on `1996c91`. They differ from the rerun in two places: `03-disputes` C7 was answered 200 `pending/refund_failed`
and left the request `{"status":"pending","review_reason":"refund_failed"}` (F4, before the fix), and `01-purchases` had
no A14b.

### Stripe Connect era (before PR #461, 2026-12-11)

Reported in PR bodies only; no output files were found. The platform then sold through creators' connected accounts.

| PR | Date merged | What was checked in the sandbox | Result as reported |
| --- | --- | --- | --- |
| #69 | 2026-11-18 | Local Worker against the real sandbox: a 4242 Checkout purchase, hosted onboarding, a withdrawal Transfer and a failed one, a partial and a full refund, a dispute with card 0259 won, the daily payout cron, a dispute before its purchase event | All described as working |
| #71 | 2026-11-18 | A Checkout Session with the immediate-access consent checkbox | Created |
| #193 | 2026-11-24 | Gifts end to end against a local Worker | 25 of 25 |
| #417 | 2026-12-08 | Account creation and an onboarding Account Link for US, DE, GB, CA, CH, SE | Works |
| #423 | 2026-12-08 | A manual payout while the schedule is automatic | Stripe accepts it |
| #435, #438, #439, #442, #443, #448 | 2026-12-09 | Fixes and an admin health check from end-to-end sandbox testing (wrong-mode accounts, lost disputes, duplicate payments in the Express Dashboard, wording) | The test runs themselves are not recorded |

## Test rounds

| Date (UTC) | Code | Round | Source record |
| --- | --- | --- | --- |
| 2026-11-18 | not recorded | Connect-era sandbox checks | PRs #69, #71 |
| 2026-11-24 | not recorded | Gifts, 25 checks | PR #193 |
| 2026-12-08 | not recorded | Connect account countries; manual payout | PRs #417, #423 |
| 2026-12-09 | not recorded | End-to-end sandbox testing that led to fixes | PRs #435, #438, #439, #442, #443, #448; `/mnt/project-files/stripe-sandbox-test/` |
| 2026-12-12, before 07:28 | `6c8be6f` for the H lines; the rest not recorded | First scripted round and hosted Checkout in a real browser | `/tmp/sbx/results.log`; `sandbox-testing.md` |
| 2026-12-12, 07:30 to 07:38 | `ca01f54` (file name) | Scripted round, 37 passed, 2 failed | `/tmp/sbx/results-ca01f54.log`, `suite/*.out` |
| 2026-12-12, 09:56 to 09:57 | `dc49100` | Suites 01 to 03, 93 passed, 2 failed | `/tmp/sbx/paytest-dc49100.log`, `02.out`, `03.out` |
| 2026-12-12, 10:11 to 10:16 | `66b4726` | Suites 01 to 03, final 96 passed, 0 failed | `/tmp/sbx/paytest-66b4726.log`, `01b.out`, `01c.out`, `02b.out`, `03b.out`; `sandbox-testing.md` |
| 2026-12-12, 15:07 to 15:13 | `1996c91` | Suites 01 to 03 after #509: 98 passed, 0 failed; F4 and F5 verified (C7b, A14b); F6 checked once outside the suites | `/tmp/sbx/prev-0[123]-*.out`; `/tmp/sbx/f6probe.mjs` |
| 2026-12-12, 18:06 to 18:17 | `5c7045a` | Suites 01 to 03 after the audit fix round (#527 to #545): first pass 40 + 40 + 23 with one failure (A17, test flaw); final 104 passed, 0 failed; #527 verified (A16, A17), #533 verified (B9, B9b, H1, H2) | `/tmp/sbx/01-run1-5c7045a.out`, `02-run1-5c7045a.out` (the final 5c7045a outputs were overwritten by the next round) |
| 2026-12-12, 20:35 to 20:54 | `63dac67` | Suites 01 to 03 after #546, #548, #549 and #557: first `02` pass 50 passed, 2 failed (P5, D4, test flaws); final 41 + 52 + 23 = 116 passed, 0 failed, 1 not testable; #549 verified (E1, E1b, E2), #557 verified (C1 to C2d), #548 verified (D1 to D4; D5 not testable); #546 verified in `05-wise-webhooks` M1 to M6 | `paytest/out/0[123]-*.out`; `/tmp/sbx/02-run1-63dac67.out`, `02-run2-63dac67.out`, `01-run-63dac67.out`, `03-run-63dac67.out` |
| 2026-12-12, 21:54 to 23:23 | `63dac67` deploy for 10, 11, 12 runs 1 to 3; `0071d59` (same `src/`, harness change) for 12 runs 4 and 5, 13, 14 | New suites 10 to 14 and `npm test`: final 69 + 6 (+ P1) + 41 + 13 + 4 = 133 passed, 0 failed, findings F16 (LC5) and F17 (RF2b), 8 not testable; a real Stripe sandbox payout made and booked; test flaws fixed: 10 LC6, 11 P4, 12 RS1/RS2/RF1/RF2 and the queue timing, 13 CR3; `npm test` 1687 of 1687 | `/tmp/sbx/s5/*.out`; `paytest/out/1[0-4]-*.out`; `/tmp/sbx/agent-notes-5.md` |
| 2026-12-13, 00:31 to 00:52 | `4c8fd43` (#561) | Suites 10 and 12 after the fix for F16 and F17: 75 + 44 = 119 passed, 0 failed; F16 verified (LC5 to LC5e), F16 remainder found (LC5q: a partial license refund books nothing); F17 verified (RF2a, RF2b, RF2c, RV4b); 7 not testable as before | `paytest/out/10-purchase-kinds.out`, `12-risk-model.out`; `/tmp/sbx/10-run-4c8fd43.out`, `12-run-4c8fd43.out`; `/tmp/sbx/agent-notes-6.md` |
| 2026-12-13, 01:20 to 01:41 | `9bab556` (#563), harness route `/t/license-book` added | Suite 10 after the fix for the F16 remainder: first run 80 passed, 4 failed (LC5b2, LC5f, LC5f2 test flaws; LC5g, now the finding LC5g2); final 84 passed, 0 failed, 1 finding (F18, LC5g2), 6 not testable; F16 remainder verified for the bookings (LC5q, LC5q2, LC5r, LC5t, LC6b, LC5b2, LC5f, LC5f2, LC5g), not through the webhook (LC5q-w, LC5g-w, LC6 not testable: the session lookup); hosted Checkout from the runner tried, `checkout.stripe.com` refused by its network settings | `paytest/out/10-purchase-kinds.out`; `/tmp/sbx/10-run1-563.out`, `10-run2-563.out`, `run10-563.log` |
| 2026-12-13, 01:47 to 01:54 | `54b6312` (#566) | Suite 10 after the fix for F18, LC5g2 turned into a check of the fixed behaviour and LC5g3, LC5g4 added: 87 passed, 0 failed, 0 findings, 6 not testable, in one run; F18 verified (LC5g2, LC5g3, LC5g4) through `/t/license-book` | `paytest/out/10-purchase-kinds.out`; `/tmp/sbx/10-run-566.out`, `run10-566.log`, `deploy-566.log` |

## Wave 0 run (`gcp-staging`, 2026-12-14, `d7c405bc`)

Run on the `gcp-staging` test Worker on 2026-12-14 against `d7c405bc` (after fixing a Cloudflare D1 error caught during `03-disputes` in commit `e5aac89f`).

| Suite | Passed | Failed | Not testable | Notes |
| --- | --- | --- | --- | --- |
| `01-purchases` | 41 | 0 | 0 | All checks passed. |
| `02-refunds` | — | — | — | B1–B9b, H1–H2, E1–E2, P1, P3–P6, R1–R3 passed; P2 (`one played just under the limit`) hit `play_unconfirmed` because `paytest/tests/02-refunds.mjs:90` inserts `plays` without `closed = 1`, triggering `unclosedTail`; line 226 hit transient proxy `UND_ERR_SOCKET`. |
| `03-disputes` | 20 | 3 | 0 | Caught and fixed `D1_ERROR: LIKE or GLOB pattern too complex: SQLITE_ERROR` on Cloudflare D1 (`SQLITE_MAX_LIKE_PATTERN_LENGTH` 50 bytes) in `src/earnings.ts` (`disputeWonOnce`/`disputeLostOnce`, commit `e5aac89f`). After deploying `d7c405bc` to `gcp-staging`, C1 (chargeback open/won), C2 (dispute lost), C3 (£1.99 inquiry auto-refund), C4–C5, C7–C9, and D2 passed; 3 failures were `D1` (EFW £1.99 webhook not delivered within 180s), `D3` (dependent on `D1`), and 3 pre-fix `stripe_events` error rows left in the staging DB from the prior run. |
| `10-purchase-kinds` | 84 | 3 | 6 | Only `LC5b`/`LC5q`/`LC5b2` string assertions failed against per-refund `license_refund:<id>` kind and currency-tagged `evidence`; all accounting balanced cleanly. |
| `11-stripe-payout` | 1 | 0 | 1 | P2 not testable (sandbox balance negative `-9858p`). |
| `12-risk-model` | 44 | 0 | 3 | All runnable checks passed. |
| `13-scheduled-jobs` | 13 | 0 | 0 | All checks passed. |
| `14-load-purchases` | 4 | 0 | 0 | 30-purchase load run passed. |

## Wave 1 run (`gcp-staging`, 2026-12-15, Version `f60b048d`)

Run on the `gcp-staging` test Worker against Wave 1 (`PR-1A`–`PR-1D` + `fix/wave1-stripe-ooo`, migrations `0139`–`0142` applied). Caught and fixed an out-of-order Stripe webhook race in `src/routes/api.ts` (`charge.dispute.*` and `radar.early_fraud_warning.created` arriving before `checkout.session.completed` / `recordSession` creates `purchases`, now deferred via `stripe_unknown` within 10 minutes and replayed on `applySession`), and fixed `02-refunds` `P2b` (`closed = 1`) and `10-purchase-kinds` `LC5b`/`LC5q`/`LC5b2` assertions.

| Suite | Passed | Failed | Not testable | Notes |
| --- | --- | --- | --- | --- |
| `01-purchases` | 41 | 0 | 0 | All checks passed. |
| `02-refunds` | 52 | 0 | 1 | All checks passed (`P2b`, `C1`–`C2d`, `D1`–`D4`, `0` Stripe event errors). |
| `03-disputes` | 23 | 0 | 0 | All checks passed after `fix/wave1-stripe-ooo` (`C1`–`C9`, `D1`–`D3`, `0` Stripe event errors). |
| `10-purchase-kinds` | 87 | 0 | 6 | All runnable checks passed (`CP8`, `BD2`–`BD5`, `LC5b`/`LC5q`/`LC5b2` all green). |
| `11-stripe-payout` | 7 | 0 | 1 | All runnable checks passed. |
| `12-risk-model` | 44 | 0 | 3 | All runnable checks passed. |
| `13-scheduled-jobs` | 13 | 0 | 0 | All checks passed. |
| `14-load-purchases` | 4 | 0 | 0 | 30-purchase load run passed. |

## Wave 2 run (`gcp-staging`, 2026-12-17, `5c2ae447` / Version `ac65a6e0-7383-4980-85dd-f400cbacaf98`)

Run on the `gcp-staging` test Worker against Wave 2 (`PR-2A`, `PR-2B`, `PR-2C`, migrations `0143`–`0147`, `eb6efe21` `orders.buyer_country` duplicate-path consistency fix, `#654`/`#655` merge `5c2ae447`, and `paytest` proxy/cron-window stabilization). Total across the 8 Stripe/platform suites: **272 passed, 0 failed, 11 not testable**.

| Suite | Passed | Failed | Not testable | Notes |
| --- | --- | --- | --- | --- |
| `01-purchases` | 41 | 0 | 0 | All checks passed. |
| `02-refunds` | 52 | 0 | 1 | All runnable checks passed (`D5` settled-btx path not testable). |
| `03-disputes` | 23 | 0 | 0 | All checks passed. |
| `10-purchase-kinds` | 87 | 0 | 6 | All runnable checks passed (`CP11`, `BD0`, `LC5q-w`, `LC6`, `LC5g-w`, `TX1` not testable). |
| `11-stripe-payout` | 7 | 0 | 1 | All runnable checks passed (`P8` Wise settlement matching not testable). |
| `12-risk-model` | 44 | 0 | 3 | All runnable checks passed (`RF7`, email assertions, single-UA safety track not testable). |
| `13-scheduled-jobs` | 14 | 0 | 0 | All checks passed, including Wave 2 5-lane cron verification (`CR1`, `CR2`, `CR2b`, `CR3`). |
| `14-load-purchases` | 4 | 0 | 0 | 30-purchase load run passed. |

## Jam prizes + AI triage guard run (PR #656 + #659, `gcp-staging`, 2026-12-17, `f6be37a` / `d68b448` Version `935e93be-cb71-4014-a931-58366a0e54f9`)

Run on the `gcp-staging` test Worker against `feat/jam-prizes-system` (`migrations/0149_jam_prizes.sql` applied, `support_ai_triage = 'false'`). Suites `01`–`03`, `10`, `11`, and `14` ran on `f6be37a` (merged `#657` / `#658`); suites `12` and `13` ran on `d68b448` (Version `935e93be-cb71-4014-a931-58366a0e54f9`, merging `#659` `da84608` staging `CRON_AI` guard + a `dailyRisk` bulk SQL enqueue fix in `src/risk.ts`). Caught and fixed a D1 scalability timeout in `src/risk.ts` (`dailyRisk` looped `for (const r of due) await enqueueRisk(...)` over 2,330 active `risk_signals` creators and hit the 120s job timeout: `job "risk daily" timed out after 120000ms`; replaced with a single atomic `INSERT INTO risk_jobs ... SELECT DISTINCT ... ON CONFLICT` upsert). Harness fixes in the same round: `01` A14 now compares `job_runs.last_error_at >= last_ok_at` (matching `src/routes/admin.ts`) instead of treating historical cleared `last_error` text as a current error; `12` batches `finally` restores into a single 16s cache wait (`restoreAll`) and uses `max: 1` in `evaluate()`; `13` widens `quiet()` to all non-cron minutes `[2, 3, 5, 6, 8, 9] mod 10` (`10..30s`, avoiding `:00/:01/:04/:07`) while still requiring empty `job_locks`. Total across all 8 Stripe/platform suites: **272 passed, 0 failed, 11 not testable**.

| Suite | Passed | Failed | Not testable | Notes |
| --- | --- | --- | --- | --- |
| `01-purchases` | 41 | 0 | 0 | All checks passed (`A14`/`A14b` green after ignoring stale cleared `job_runs.last_error`). |
| `02-refunds` | 52 | 0 | 1 | All runnable checks passed (`D5` settled-btx path not testable; 0 Stripe event errors). |
| `03-disputes` | 23 | 0 | 0 | All checks passed (0 Stripe event errors). |
| `10-purchase-kinds` | 87 | 0 | 6 | All runnable checks passed (`CP11`, `BD0`, `LC5q-w`, `LC6`, `LC5g-w`, `TX1` not testable). |
| `11-stripe-payout` | 7 | 0 | 1 | All runnable checks passed (`P8` Wise settlement matching not testable). |
| `12-risk-model` | 44 | 0 | 3 | All runnable checks passed (`RF1` also confirmed `jam_awards` takedown hook returns cleanly; `RG1`–`RG3` fast after `dailyRisk` bulk upsert; `RF7`, emails, single-UA safety track not testable). |
| `13-scheduled-jobs` | 14 | 0 | 0 | All checks passed (`CR1`, `CR2`, `CR2b`, `CR3` with `[]` errors on all lanes; `SE1`–`SE3`, `CC0`–`CC4`, `GR1`–`GR2`). |
| `14-load-purchases` | 4 | 0 | 0 | 30/30 paid & granted once, 0 platform 5xx, 0 Stripe 429s, 0 event errors (wall `16813ms`, total sold `9970p`). |

## Review 2026-12-19 fixes run (`gcp-staging`, 2026-12-20, main `54123f8`, Version `38e0185d` then `7496e3d2`)

Run after PRs #675 to #677 (the 2026-12-19 review) on the test Worker deployed from main `54123f8`; the second deploy
(`7496e3d2`) carries only harness changes (`/t/dispute`, the `getQuote` answer in `faultyWise`, the `final settlements`
job), the platform code is the same. First pass of `01`-`03`, `10`-`14`: 314 passed, 3 failed, all three test flaws,
fixed and rerun green:

- `01` A13: A12's synthetic "unknown game" session used A10's payment intent, and the platform now refunds a payment for
  something it cannot sell ("the seller can no longer sell"), so the sale A13 then recorded was refunded with it. A12
  now pays with its own payment intent and also checks that refund (once, the full amount).
- `01` A17, `10` LC*: a creator license purchase needs the buyer's declaration since 2026-12-19
  (`src/license-declaration.ts`, `individual_required`); the suites send `LICENSE_DECLARATION` (`tests/lib.mjs`).
- `14` LD2: 4 of 30 sales had five journal rows, the "processing fees" job (every minute) having booked Stripe's fee as
  an entry of its own before the read-back; the check now asks for one balanced sale entry and every entry balanced.

New suite `03b-partial-loss-takedown` for review B8 (PR #676), 17 passed, 0 failed, 1 not testable. PL1: a lost £4
chargeback on a real £10 sandbox charge (the dispute itself through `/t/dispute`, because Stripe's test disputes are always
for the whole amount), the game taken down for fraud: the job refunds the other sale in full, refunds nothing while the
chargeback is open, then refunds the £6 rest once at Stripe (metadata `takedown: undisputed rest`), Stripe's refund
events book it (refunded_cents 600, the no-charge copy taken back, the creator keeps 0), the job finishes and sends no
second refund, every journal entry balances. PL2: a real lost chargeback (whole amount): no no-charge copy, Stripe
answers `charge_disputed` to a further refund both while open and after the loss, the takedown asks Stripe for nothing
and finishes.

| Suite | Passed | Failed | Not testable | Notes |
| --- | --- | --- | --- | --- |
| `01-purchases` | 41 | 0 | 0 | After the A12/A17 fixes (first pass 39 + 2 test flaws) |
| `02-refunds` | 52 | 0 | 1 | D5 as before |
| `03-disputes` | 23 | 0 | 0 | |
| `03b-partial-loss-takedown` | 17 | 0 | 1 | New (B8); not testable: a real partial chargeback |
| `10-purchase-kinds` | 87 | 0 | 6 | With the license declaration |
| `11-stripe-payout` | 7 | 0 | 1 | P8 as before |
| `12-risk-model` | 44 | 0 | 3 | |
| `13-scheduled-jobs` | 14 | 0 | 0 | |
| `14-load-purchases` | 4 | 0 | 0 | After the LD2 fix (first pass 3 + 1 test flaw) |

2026-12-20, after the owner's decision (no refund of the rest of a lost partial chargeback; the B8 refund removed from
`src/refunds.ts`): `03b` PL1 rerun on the test Worker Version `4157d663` with the change: 16 passed, 0 failed. The
takedown asks Stripe for nothing on the disputed sale, the buyer keeps the no-charge copy, the creator keeps the share of
the undisputed part, and the job finishes.

## Batch 1 P0 Money/Risk/Compliance/Jam run (`gcp-staging`, 2026-12-25, branch `fix/p0-money-risk-jam`, Version `9252fad1-439c-4ea1-9cb8-05981338edf2`)

Run on the `gcp-staging` test Worker against `fix/p0-money-risk-jam` (no new SQL migrations; Stripe sandbox account `acct_1UljjyFQN3vs6qOu`). First pass of `03-disputes` hit sandbox-only `d2: generic_decline` (Radar card blocklist from `D1` EFW fraudulent refund); immediate clean rerun (`POST /t/unblock` at startup) passed **23 passed, 0 failed**. Total across the 7 Stripe/platform suites: **277 passed, 0 failed, 11 not testable**.

| Suite | Passed | Failed | Not testable | Notes |
| --- | --- | --- | --- | --- |
| `01-purchases` | 41 | 0 | 0 | All checks passed. |
| `02-refunds` | 52 | 0 | 1 | All runnable checks passed (`D5` settled-btx path not testable). |
| `03-disputes` | 23 | 0 | 0 | Clean rerun after Radar test-card unblock (`C1`–`C9`, `D1`–`D3`, 0 Stripe event errors). |
| `03b-partial-loss-takedown` | 16 | 0 | 1 | All runnable checks passed (`PL1`–`PL2`). |
| `10-purchase-kinds` | 87 | 0 | 6 | All runnable checks passed (`CP11`, `BD0`, `LC5q-w`, `LC6`, `LC5g-w`, `TX1` not testable). |
| `12-risk-model` | 44 | 0 | 3 | All runnable checks passed (`RF7`, emails, single-UA safety track not testable), confirming batched `evaluateCreator()` (`RSK-1`) & risk-admin hold fixes (`R1-P0-4`/`R1-P0-7`/`RFD-1`). |
| `13-scheduled-jobs` | 14 | 0 | 0 | All checks passed (`CR1`, `CR2`, `CR2b`, `CR3`, `SE1`–`SE3`, `CC0`–`CC4`, `GR1`–`GR2`). |



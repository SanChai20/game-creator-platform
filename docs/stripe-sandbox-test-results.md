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
"Findings and their state" and "Test rounds" now come from that last run. Every section names the record it comes from. Where a record does not say something, this document says "not
recorded". Unlike the Wise document, no part of this one is written by `paytest/report.mjs`: that script skips the
outputs of suites 01 to 03 (`!/^0[123]-/` in `paytest/report.mjs`), so update this document by hand after a run.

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
| `paytest/out/env.json` (not committed) | Rewritten by every `paytest/run.sh` call | The test Worker's environment: Stripe test key, `livemode: false`, account `acct_1UljjyFQN3vs6qOu`, default currency GBP, `earnings_hold_days` 14, `platform_fee_percent` 15, `dispute_fee_cents` 2000 |
| `/tmp/sbx/f6probe.mjs` and its output (session scratch space, not kept) | 2026-12-12, main `1996c91` | A one-off check of F6 on the test Worker (not a suite) |
| `paytest/tests/01-purchases.mjs`, `02-refunds.mjs`, `03-disputes.mjs`, `paytest/README.md`, `paytest/run.sh` | In the repository | The suites, the test Worker and the runner |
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
# 2. Run the three Stripe suites (01-purchases, 02-refunds, 03-disputes), one after another
PAYTEST_KEY=... bash paytest/run.sh stripe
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
  `pm_card_createDisputeProductNotReceived`, `pm_card_createIssuerFraudRecord` (read from `paytest/tests/*.mjs`).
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

Older findings from sandbox testing in the Stripe Connect era (PRs #435, #438, #439, #442, #448, 2026-12-09) were fixed
in those PRs. Stripe Connect was removed afterwards (PR #461); what of those fixes still applies is not recorded.

## Not testable in the sandbox, and not yet run

| Item | Why | What covers it instead |
| --- | --- | --- |
| A Stripe payout landing in the Wise GBP balance and being matched to it | The Stripe sandbox and the Wise sandbox are separate systems; a sandbox payout moves no money into a sandbox Wise balance | The Wise side with signed `balances#update` credits (`05-wise-webhooks` B1 to B3). The owner agreed to this split (`sandbox-testing.md`). The live route was not proven either: the live bank account's status was still `new` on 2026-12-11 (`review-2026-12-11.md`) |
| A Stripe sandbox payout to the test GBP bank account | Listed under "Still to run" | Not recorded as run. The platform's handling of `payout.paid` and `payout.failed` is exercised with signed events in `05-wise-webhooks` M1 to M6 (#546) |
| Crypto payment methods | Switched off in the sandbox and in live | Not in scope |
| Gifts, build-skill purchases, creator license, sale prices, discount codes and keys, bundles; duplicate-payment refund, purchase help, refund of a foreign-currency sale; admin money pages, Stripe inbox retry | Listed under "Still to run" in `sandbox-testing.md` | Gifts were run once in the Connect era (PR #193, 25 of 25); a creator license paid by a signed paid-session event (not hosted Checkout) in `01-purchases` A17; creator refunds from a purchase-help case in `02-refunds` C1 to C2d and removal refunds in D1 to D4 (since `63dac67`); the rest is not recorded as run. Unit tests below |

Unit tests that cover the Stripe paths with a mock Stripe (named here, not rerun for this document): `tests/payments.mjs`,
`tests/refunds.mjs`, `tests/payments-review.mjs` (fixes S1 to S6 and N1 to N9), `tests/money-safety.mjs`,
`tests/stripe-sandbox.mjs` (test and live mode, clearing sandbox leftovers), `tests/checkout-text.mjs`,
`tests/refund-ends-play.mjs`, `tests/purchase-help.mjs`.

## Where the records disagree or are stale

- `sandbox-testing.md` says, under "Not testable", that the Stripe half of the Stripe to Wise route is covered by
  "Stripe sandbox payouts to its test GBP bank account", and lists that same payout under "Still to run". No record
  shows such a payout. The Wise document's line "the Stripe side in the Stripe suites" has the same gap: suites 01 to 03
  do not test payouts.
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

# Payments in GBP (HearthCade payments v7.3)

The authority is `HearthCade_Payment_Automation_v7.3.md` (Horylo LLC, Drive). This page is the engineering summary:
the model, where it lives in the code, the cutover, and what a person has to do before real money moves.

## The model

- **One currency.** GBP is the only business currency. Every new amount is integer pence (£10.00 = 1000). Checkout is
  opened with `currency=gbp`, Adaptive Pricing on and Alipay excluded; what the buyer saw in their own currency is kept
  as evidence only (`presentment_currency`, `presentment_amount`).
- **One commission**, locked on the order (`orders.commission_bps`): 15% on games, gifts and paid build skills, 8% on a
  game under Open Implementation. It is taken on the discounted, pre-tax amount, rounded half up (`src/money.ts`
  `split`). A creator license is Horylo's own sale (100%).
- **Discounts.** A discount the creator funds (their sale price, their coupon, a bundle) lowers the split base. A
  discount HearthCade funds keeps the base, and the subsidy is booked separately (`platform_subsidy`).
- **Fees.** Stripe's and Wise's fees are the platform's, paid out of its commission. Nothing is deducted from a
  creator's share.
- **Commission changes** need 30 days' notice, by email and in the console. They apply only to orders placed from the
  effective date (`commission_change_on`, `*_next` settings; `applyCommissionChange` runs in the scheduled job).
- **Holds.** Earnings become available 14 days after payment. An open refund request, refund or dispute keeps them on
  hold, and so does a sale whose Stripe settlement was not in GBP until an admin reconciles it.
- **Sale risk checks** (`src/earnings.ts`, admin group "Sale risk checks"). They look for patterns healthy sales do not
  show and act on single sales only; a game is never held for how much or how fast it sells, and there is no per-period
  withdrawal cap. Held: card testing, many cards (`risk_buyer_cards_per_day`) or failed payments
  (`risk_buyer_failed_payments_per_day`, from `payment_intent.payment_failed`) from one buyer in 24 hours, holding that
  buyer's sales of those 24 hours; Stripe Radar `risk_level` at `risk_radar_hold` (default `highest`) or a manual
  review outcome; an early fraud warning; the buyer's account is the creator's own (and the checkout now refuses that
  payment); a sale with two weak facts of different kinds (`risk_mode_sale_double_weak`). Flagged only, by default
  (each has a mode setting, `risk_mode_sale_*`): the buyer on a network the creator signed in from in the last 90 days,
  a private email domain shared with the creator, the creator's own card, one buyer behind most of a week's sales.
  Flags feed the creator risk model.
- **Creator risk model** (`src/risk.ts`, `src/risk-admin.ts`, admin Risk tab, [risk-model.md](risk-model.md)). It
  combines signals across sales into a creator level. Only strong signals hold money, and only the sales they name; at
  L3 withdrawals wait as `risk_review`. A likely account takeover makes withdrawals wait as `safety_hold` until the
  creator answers "Was this you?" (`src/safety.ts`).
- **Refunds** reverse both shares in proportion, cumulatively and deterministically (the creator's part and tax round
  down, the commission takes the rounding, so a completed refund reverses exactly). Only what Stripe reports as
  **succeeded** counts: a pending refund changes nothing, a partial one keeps access, a completed one ends it, and a
  refund that fails after succeeding gives the sale back and alerts an admin (`stripe_refunds`).
- **Disputes** are keyed by their Stripe id, so a sale that is disputed, won and disputed again is taken back again.
- **Offsets.** A refund of earnings already paid out takes the balance below zero; it is repaid from future earnings.
- **Ledger.** `creator_ledger` rows are deduplicated by the event that caused them (`event_key`), and every money
  movement has a balanced `finance_journal` entry.
- **Withdrawals** (`src/payouts.ts`, Wise API): at least £100 and at most the available balance; a quote shows the
  creator what arrives; on their authorisation the amount is reserved, then the transfer is created idempotently
  (`customerTransactionId`), funded from Horylo's GBP balance and followed to the end. Timeouts are looked up, never
  repeated blindly. A transfer returned at any point, even after it was confirmed delivered, gives the amount back
  once. FIFO: when the oldest fundable request does not fit in the cash above the reserve floor, it and every later one
  wait. With no reserve floor approved, nothing is funded.
- **Payout accounts.** A changed account can be used 48 hours later, and the creator is emailed. A step the creator has
  to take on an unfunded withdrawal must be taken within 7 days, or it is cancelled and the amount returned.
- **Closing an account.** An account with earnings or a withdrawal on its way cannot be self-deleted. When an account
  or agreement ends, an admin starts a final settlement (Admin, Money, Final settlement; `src/settlement.ts`):
  - the payout account linked at that moment is locked and is the only one paid; payee details cannot change until the
    settlement ends;
  - the creator gets a one-time link at the account's email (valid 7 days), so they do not need to sign in;
  - each sale is split into payable now, due later (the new-creator reserve at its normal date, a sale still clearing)
    and held (identity, tax, sanctions or risk checks, a sale under review); nothing is paid early;
  - the creator authorises a final withdrawal (no minimum) from the link; the payout run checks everything again;
  - a daily round emails a new link when another part becomes payable, tells admins once about a payment that came
    back, and closes the settlement when nothing is owed and nothing is on its way.
- **Phases.** Phase 1 uses a pre-approved sandbox fixture creator, which never counts against a live Stripe key or the
  live Wise API. Phase 2 records identity, tax and sanctions reviews. Paying out to Alipay in mainland China is behind
  its own switch (`payout_alipay_enabled`, off).
- **No Stripe Connect.** Every sale is on the platform's own Stripe account (`docs/stripe.md`).
- **One consumer, guarded claims (migration 0098).** The payout run and Wise webhooks share one lease (`job_locks`,
  `src/locks.ts`): a second run while one holds it does nothing, and a webhook that arrives then waits in `wise_events`
  for the run. Inside a run each payout is claimed with a guarded status change before Wise is called, the transfer id is
  saved before funding (nothing is funded if that write fails), and a payout left in `funding` without an id is settled
  from Wise's own record (its `customerTransactionId` or quote) instead of making another transfer. A funding refused
  with `transfer.invalid-state` is looked up, never treated as a failure or given back. A cancellation only closes a
  payout that has nothing at Wise, checked in the statement that closes it.
- **Refunds in the buyer's currency.** Stripe's refund amounts are in the charge's currency, so each refund is kept with
  its currency and compared with the charge in that currency; the sale's GBP split is reversed in the same share. With
  Adaptive Pricing, Stripe refunds the buyer in the currency they paid at the same exchange rate as the original payment,
  so there is no extra cost (docs.stripe.com/payments/currencies/localize-prices/adaptive-pricing). As a check, the GBP
  the refund's balance transaction actually took is compared with the share it reverses, and any difference is booked
  as a platform expense (`refund_fx:<refund>`); none is expected. Each refund attempt has its own idempotency key (`refund:<purchase>:<attempt>`) and is
  claimed before Stripe is called; a failed refund handed back again is never taken as a success.
- **Rate limits.** Stripe (docs.stripe.com/rate-limits: 100 requests a second live, 25 per endpoint): a 429 is sent again
  with the same idempotency key after an exponential backoff with jitter, twice at most. Wise (personal-token limits are
  not guaranteed; a 429 carries Retry-After): one wait of up to 10 s, then the run stops calling Wise until its next turn.
  The payout run is serial and handles at most 20 payouts, so normal volume stays far below either limit. Sent and
  delivered transfers are looked at again only on a decaying schedule (hourly for 3 days, daily to 30 days), the GBP
  balance id is read once per run, a lost transfer is looked for in at most 5 pages, and the creator-triggered routes
  that ask Wise for a quote share a platform-wide cap (120 a minute) on top of each creator's own limits. A Wise 429 on a
  creator's request is shown as "try again in a moment". Stripe requests time out after 30 s (treated as unknown, retried
  with the same idempotency key) and honour `Stripe-Should-Retry: false`.
- **Disputes (2026-12-12 review).** See `docs/stripe.md`: every dispute status is handled from the dispute Stripe has now,
  a refund during an inquiry ends the sale once, a close in the seller's favour gives back only what was not refunded,
  a late win restores the sale, and second or partial disputes go to an admin. A checkout paid at another amount than
  its order is granted with its earnings held for an admin.
- **Early fraud warnings and inquiries (owner's decision, 2026-12-12).** A sale whose remaining amount is at or below the
  dispute fee (`dispute_fee_cents`, £20) is refunded in full at once when an early fraud warning or a new inquiry
  arrives (Stripe: refunding is most worthwhile at or below the dispute fee, and a full refund can resolve an inquiry);
  a larger one stays held and an admin is emailed.
- **Payout currencies at launch (owner's decision, 2026-12-12).** Only the currencies that passed the Wise sandbox test
  are open by default (`payout_recipient_currencies`): GBP, EUR, USD, CAD, AUD, NZD, HKD, SGD, KRW, CHF, SEK, NOK, DKK,
  PLN, CZK, RON, TRY, ZAR, MYR, PHP, THB, VND and ILS. INR, JPY, MXN, IDR, HUF and AED are closed until they pass (why:
  [wise-sandbox-test-results.md](wise-sandbox-test-results.md), "Currencies open for payouts"); BRL (needs
  `transferNature` on the quote, not built) and CNY (Alipay, behind its own switch) were never open. The payout
  countries follow (`payout_countries`: Japan, Mexico, India, Indonesia and the UAE are out). A creator whose currency
  closed is asked to choose another one. Routes that need a transfer purpose (PHP, THB, KRW) get the
  platform's own answer from `src/wise.ts` `PURPOSE_ACCEPTED`, by the owner's rule: royalties, then services, nothing
  else (whole key or name only, never "Other"). A route that offers neither, or asks for anything else it cannot fill (an
  invoice number, a source of funds), waits as `transfer_details_required`, an admin is emailed once, and the attempt is
  cancelled after `payout_action_days`. Wise's requirements change over time, so the live requirements call is the real gate.
- **Withdrawal safety (2026-12-12 review).** A quote is read only from Wise's BALANCE pay-in option (a missing or
  disabled one means no quote, and a payout being refreshed waits as `route_unavailable`). Transfer requirements are
  called before every transfer; the reference is `HearthCade` (fits ACH's 10 characters). A funding answered `CREATED` stays in funding and is not
  funded again; `payment.exists` (or HTTP 409) is looked up like `transfer.invalid-state`. Before funding, the creator's
  cleared earnings (with this withdrawal's reservation taken off) must not be below zero, or the unfunded attempt is
  cancelled; every authorisation that creates the reservation checks what is available. A funded transfer that Wise
  cancels is booked back only at `funds_refunded`, at the amount Wise's `transfers#refund` event reports; by the owner's
  decision (2026-12-12) a shortfall (fees the banks kept on a bounce-back) is the creator's, so they get back what came
  back. With no amount from Wise the whole net amount is given back and an admin is told to check the statement. Wise webhooks are stored and answered at once, then followed. The reserve floor counts a
  dispute's creator share as covered only while it is still held, not when it was already paid out.

## Where it lives

| Area | Code |
| --- | --- |
| Money helpers, commission, rounding | `src/money.ts` |
| Sales, refunds, disputes, journal | `src/earnings.ts` |
| Refund policy and the refund lifecycle | `src/refunds.ts` |
| Balances, withdrawals, Wise, settlement holds, adjustments | `src/payouts.ts`, `src/wise.ts` |
| Checkout, webhooks | `src/routes/api.ts` |
| Admin money routes | `src/routes/admin.ts` |
| Settings (rates, notice, reserve floor, 48 h, 7 days) | `src/settings.ts` |
| Schema | `migrations/0095_gbp.sql` |
| Policies (English first, then zh, zh-TW, ja, ko, es) | `web/src/legal-text.ts`, `web/src/legal/*.ts` |
| Tests | `tests/payouts.mjs`, `tests/payments.mjs`, `tests/refunds.mjs` and the rest of `npm test` |

## Cutover (migration 0095)

There are no real players or creators (owner, 2026-12-11), so the payout tables are rebuilt rather than migrated. Every
provider record is kept as it was. What production held before the migration (read on 2026-12-11):

| What | Count | What happens |
| --- | --- | --- |
| Purchases | 9 (1 through Stripe) | Kept, marked `currency = 'usd'`, `fee_policy` as before. Never relabelled as pence. |
| Creator licenses | 3 (1 through Stripe) | Kept as they are. |
| Checkout sessions | 8 (5 recorded on an old connected account) | Kept, with their account, as evidence. |
| Refund requests | 1 | Kept, `currency = 'usd'`. |
| Creator ledger, payouts, payout profiles | 0 | Tables rebuilt for GBP. |
| Priced projects | 2 | USD prices written to `gbp_cutover_log`, then cleared: the creator sets a GBP price again. |
| Admin overrides of prices and rates | 6 | Written to `gbp_cutover_log`, then removed, so the GBP defaults apply. |
| A user's old connected account | 1 | Copied to `stripe_sandbox_archive`, then the Connect columns are dropped. Nothing is deleted at Stripe. |

Steps:

1. Merge; CI runs the tests and the type checks.
2. Apply `0095_gbp.sql` to the production D1 (`gcp-db`) and deploy the Worker in the same release.
3. Check: `SELECT * FROM gbp_cutover_log`, `SELECT COUNT(*) FROM purchases WHERE currency = 'usd'` (9), the admin
   overview health panel, and that `/api/games` lists no priced game until GBP prices are confirmed.
4. Nothing is sold until an admin turns on `gbp_prices_confirmed`; nothing is paid out until `payouts_enabled` and an
   approved reserve floor (`payout_reserve_floor_set`).

Rollback: the Worker can be rolled back, but the migration drops the Connect columns and rebuilds the payout tables.
With no real users that loses nothing; the old values are in `gbp_cutover_log` and `stripe_sandbox_archive`.

## Before real money moves (manual go-live list)

Each of these needs a person, and anything that changes the live Stripe or Wise account or moves money needs the
owner's own approval.

1. **Stripe, live GBP Checkout**: one real purchase with Adaptive Pricing on and Alipay excluded; confirm the charge
   settles in GBP and the processing fee is booked.
2. **Stripe webhook**: on the live endpoint add `refund.created`, `payment_intent.payment_failed`, `charge.dispute.updated`,
   `charge.dispute.funds_withdrawn`, `charge.dispute.funds_reinstated`, `radar.early_fraud_warning.created` (the automatic refund of small sales depends on it), `payout.paid` and `payout.failed` (and keep `refund.updated`, `refund.failed`,
   `charge.refunded`, the other dispute events and the Checkout events); delete the old connected-accounts and Accounts v2 endpoints, and
   remove the `STRIPE_CONNECT_WEBHOOK_SECRET` and `STRIPE_ACCOUNTS_WEBHOOK_SECRET` Worker secrets.
3. **Stripe → Wise**: GBP settlement → Stripe payout → credit to the Wise GBP balance (balance 183450371 is £0 today),
   and confirm Stripe's payout minimum and fee for this route (£200 and 0.5% are unverified).
4. **Wise API**: live token, profile 160531788, webhook public key and subscriptions (`transfers#state-change`,
   `transfers#refund`, `transfers#payout-failure`, and `balances#update` at the profile level for the books). Business Payment Approvals must be **off** for this profile: they
   are not compatible with creating transfers over the API with a personal token (the quote is refused for a missing
   approval). Keep the undated base `https://api.wise.com`: the client calls the versioned `/v1`, `/v3` and `/v4` paths
   itself, so a dated base would break it. SCA applies only to profiles outside US, AU, NZ, SG, CA and MY (Horylo's is a
   US profile). The sandbox is `https://api.wise-sandbox.com`.
   What the sandbox showed (every enabled currency, funding, returns, webhooks), the issues found and how to rerun
   the tests are in [wise-sandbox-test-results.md](wise-sandbox-test-results.md).
   Books (W10): a Stripe payout is booked from `stripe_clearing` to `cash_in_transit` at `payout.paid` (reversed at
   `payout.failed`), and to `wise_cash` when a Wise GBP credit of exactly the same amount arrives (`balances#update`,
   `src/cash.ts`). A payout not matched three days after its arrival date is emailed to admins once, to reconcile by
   hand (a credit of a different amount, such as one less a bank fee, is never matched automatically). Dispute fees
   (and their return) are booked to `provider_expense` from the dispute's balance transactions.
5. **Prices**: the owner sets GBP prices and limits, then turns on `gbp_prices_confirmed`.
6. **Reserve floor**: the owner approves an amount, sets `payout_reserve_floor_cents`, then `payout_reserve_floor_set`.
7. **Payouts**: turn on `payouts_enabled` only after steps 3, 4 and 6.
8. **Paid markets**: the list of buyer countries to sell in (open input in v7.3).
9. **Phase 2 reviews**: the KYC, tax-form and sanctions process for real creators, and withholding rules.
10. **Alipay payouts**: stay off until the route is confirmed with Wise.
11. **The old USD Checkout session**, if any is still open at Stripe: let it expire; a late payment on it is recorded
    as evidence only.
12. **Wise read-only check** after the first live withdrawal: the transfer, its fee and its final state match the
    payout row and the journal.

## Game Jam cash prizes (2026-12-22)

Only royalties can be withdrawn. A cash prize of an official event never enters `creator_ledger`, a balance, a withdrawal
or a final settlement: an admin pays it from the company's business account straight to the winner and records it here.

- `src/prize-payments.ts` and `jam_prize_payments` (migration 0165): start (locks the prize), paid (with the transaction
  id), released (nothing was sent), returned (the money came back). One live payment per award and one use per
  transaction id are unique indexes. No payment service is called; `method` is only a label.
- Each payment keeps its own currency, amounts and exchange rate to USD. The books get `prize_paid` / `prize_returned`.
- `src/prize-payee.ts` is the only link to the payout code: who the winner is and whether they may be paid. If royalties
  move to another service, change `payeeOf` there.
- Settings: `jam_cash_prizes_enabled` (off), `jam_cash_prize_min_cents`, `jam_prize_claim_days`, `jam_prize_withholding`
  (while it is `unset`, winners with a W-8BEN cannot be paid: the answer is the owner's tax adviser's).
- Admin: Money, Prizes to pay. Export per year for the accountant. Tests: `tests/prize-payments.mjs`.

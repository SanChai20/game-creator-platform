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
  show and hold only the sales that show them, until an admin releases each one; a game is never held for how much or
  how fast it sells, and there is no per-period withdrawal cap. The checks: the buyer is linked to the creator (own
  account, private email domain, a network the creator signed in from in the last 90 days, the creator's own card);
  Stripe Radar rated the payment at `risk_radar_hold` or above, or put it in manual review; card testing, many cards
  (`risk_buyer_cards_per_day`) or failed payments (`risk_buyer_failed_payments_per_day`, from
  `payment_intent.payment_failed`) from one buyer in 24 hours, holding that buyer's sales of those 24 hours; one buyer
  paying for at least `risk_one_buyer_percent` of a creator's sales in 7 days once there are `risk_one_buyer_min_sales`,
  holding that buyer's sales; a creator whose disputes and early fraud warnings reach `risk_dispute_rate_percent` of
  their sales in 90 days (at least `risk_dispute_min_count`), holding their new sales; an early fraud warning.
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
- **Closing an account.** An admin can pay a final settlement below £100 once checks are complete; an account with
  earnings or a withdrawal on its way cannot be self-deleted.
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
  its currency and compared with the charge in that currency; the sale's GBP split is reversed in the same share, and the
  exchange difference Stripe takes on the day of the refund (from the refund's balance transaction) is a platform
  expense (`refund_fx:<refund>`). Each refund attempt has its own idempotency key (`refund:<purchase>:<attempt>`) and is
  claimed before Stripe is called; a failed refund handed back again is never taken as a success.
- **Rate limits.** Stripe (docs.stripe.com/rate-limits: 100 requests a second live, 25 per endpoint): a 429 is sent again
  with the same idempotency key after an exponential backoff with jitter, twice at most. Wise (personal-token limits are
  not guaranteed; a 429 carries Retry-After): one wait of up to 10 s, then the run stops calling Wise until its next turn.
  The payout run is serial and handles at most 20 payouts, so normal volume stays far below either limit.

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
2. **Stripe webhook**: on the live endpoint add `refund.created` and `payment_intent.payment_failed` (and keep `refund.updated`, `refund.failed`,
   `charge.refunded`, the dispute and Checkout events); delete the old connected-accounts and Accounts v2 endpoints, and
   remove the `STRIPE_CONNECT_WEBHOOK_SECRET` and `STRIPE_ACCOUNTS_WEBHOOK_SECRET` Worker secrets.
3. **Stripe → Wise**: GBP settlement → Stripe payout → credit to the Wise GBP balance (balance 183450371 is £0 today),
   and confirm Stripe's payout minimum and fee for this route (£200 and 0.5% are unverified).
4. **Wise API**: live token, profile 160531788, webhook public key and subscription (transfer state changes), SCA and
   Business Payment Approvals for funding from the API, and the dated API base.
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

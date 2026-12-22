# Backup branch: GBP books, Wise payouts and self-managed tax

Branch `backup/wise-gbp-payouts-self-managed-tax`. It keeps the complete payment and payout system as it stood on `main`
at `23f1f7ec` (2026-12-22), before the Stripe Connect + USD plan was reopened on `feature/stripe-connect-usd`. The code is
exactly that commit; this page and the note at the top of the README are the only additions. Nothing here is deployed from
this branch, and it is not kept up to date with `main`.

## The model in one paragraph

Horylo LLC is the seller of every game, licence and build skill, on its own Stripe account, in GBP. Each sale is split into
the creator's royalty and the platform's commission in our own ledger, held for the review period, and withdrawn by the
creator through the Wise Business API from Horylo's own GBP balance. Everything around paying people is ours too: who the
creator is, sanctions screening, tax status and withholding, reserves, final settlement and reconciliation.

## What it holds

| Part | Code | Notes |
| --- | --- | --- |
| Ledger, holds, refunds, disputes | `src/earnings.ts`, `src/refunds.ts`, `src/money.ts` | `creator_ledger` (deduplicated by `event_key`) and the balanced `finance_journal`. |
| Withdrawals | `src/payouts.ts`, `src/wise.ts` | Quote, authorise, reserve, transfer, fund, follow, give back. Serial run under a lease, FIFO, reserve floor, fee cap. |
| CNY to Alipay | `src/payouts.ts`, `src/wise.ts` | Behind the `payout_alipay_enabled` switch. |
| Printable payout record | `src/payout-record.ts` | One page per sent withdrawal. |
| Cash matching | `src/cash.ts` | Stripe payouts against credits on the Wise balance. |
| Final settlement | `src/settlement.ts` | Paying out a closed account through a one-time link. |
| Tax status and withholding | `src/payouts.ts` (`withholdingFor`) | W-9 / W-8BEN status recorded by an admin; withheld amounts booked apart. |
| Tax forms by API | `src/taxbandits.ts`, `paytest/taxbandits.ts` | TaxBandits 1.7.3 client and webhook, tested in its sandbox. Not wired to payouts. |
| Identity checks | `src/identity.ts` | Didit sessions and webhook. |
| Sanctions screening | `src/sanctions.ts`, `src/sanctions-core.ts` | OFAC and BIS lists, name matching, re-screening. |
| Payout changes by a team member | `src/payout-delegation.ts` | Prepared by a member, confirmed by the owner. |
| Risk holds and penalty | `src/risk.ts`, `src/risk-admin.ts`, `src/risk-penalty.ts`, `src/takedown.ts` | Holds on single sales, the 20% penalty part and its appeal window. |
| Jam cash prizes | `src/jam-prizes.ts` | Credited to the ledger as a separate withdrawal pool. |
| Figures per project | `src/project-ledger.ts` | Read from `creator_ledger`. |
| Schema | `migrations/0095_gbp.sql` onwards | 0095 rebuilds the money tables for GBP and drops the Connect columns. |

Pages: `web/src/pages/Earnings.tsx`, the Money and Risk tabs of `web/src/pages/Admin.tsx`, and the policies in
`web/src/legal-text.ts` and `web/src/legal/*.ts` (six languages).

## Documents and test records

- [payments-gbp.md](payments-gbp.md): the model, the cutover and the go-live list.
- [stripe.md](stripe.md): checkout, webhooks, refunds and disputes on the platform's own account.
- [wise-sandbox-test-results.md](wise-sandbox-test-results.md) and
  [stripe-sandbox-test-results.md](stripe-sandbox-test-results.md): every sandbox round, finding and fix.
- [identity-checks.md](identity-checks.md), [sanctions-screening.md](sanctions-screening.md),
  [risk-model.md](risk-model.md).
- [../paytest/README.md](../paytest/README.md): the test Worker and suites for Stripe, Wise and TaxBandits.

## What it needs to run

Worker secrets (names only; the values are never in the repository):

| For | Secrets |
| --- | --- |
| Stripe | `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` |
| Wise | `WISE_API_TOKEN`, `WISE_PROFILE_ID`, `WISE_API_BASE`, `WISE_WEBHOOK_PUBLIC_KEY` |
| Didit | `DIDIT_API_KEY`, `DIDIT_WORKFLOW_ID`, `DIDIT_WEBHOOK_SECRET`, optional `DIDIT_API_BASE` |
| TaxBandits | `TAXBANDITS_CLIENT_ID`, `TAXBANDITS_CLIENT_SECRET`, `TAXBANDITS_USER_TOKEN`, `TAXBANDITS_REFERER`, `TAXBANDITS_ENV` |

Admin settings that gate money: `gbp_prices_confirmed`, `payouts_enabled`, `payout_reserve_floor_cents` with
`payout_reserve_floor_set`, `payout_alipay_enabled`, `jam_cash_prizes_enabled`.

## Known to be unfinished at this point

- TaxBandits is a tested client only: creators' forms are not requested or filed by the payout flow.
- Payout currencies INR, JPY, MXN, IDR, HUF, AED and BRL are closed; the reasons are in the Wise test results.
- The manual go-live list at the end of [payments-gbp.md](payments-gbp.md) still applies.

## Bringing it back

While `main` still runs this model there is nothing to do. If `main` later moves to Stripe Connect:

1. Start a branch from the newest `main` and compare the money code with this one:
   `git diff main backup/wise-gbp-payouts-self-managed-tax -- src migrations web/src/pages web/src/legal-text.ts web/src/legal tests paytest`.
2. Take the modules in the table above from this branch (`git checkout backup/wise-gbp-payouts-self-managed-tax -- <path>`),
   then port what `main` gained in the files both sides changed.
3. Write a new migration instead of reusing old numbers: a database that has already run the Connect migration needs the
   GBP tables created again.
4. Run `npm test` and `npm run typecheck`, then both sandbox suites (`bash paytest/run.sh`), before any deploy.

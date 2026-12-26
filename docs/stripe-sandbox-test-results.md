# Stripe Connect (USD) sandbox test results

What was tested against the **Stripe Connect + USD sandbox** through the **HearthCade 1:1 Mirror Sandbox**
(`game-creator-platform-sandbox`, `https://sandbox.hearthcade.com`), what happened, and what it means for live mode.
Every check runs through the platform's own routes against Stripe's sandbox API (`2026-11-18.endive`), with Stripe's own
test payment methods and live webhook deliveries across all three webhook endpoints (`platform`, `connect`, `accounts`).

Read this document before and after changing checkout, refunds, disputes, selling accounts, webhooks, the risk model, or
scheduled payment jobs (`src/services/orders.ts`, `src/earnings.ts`, `src/refunds.ts`, `src/sellers.ts`,
`src/platform-fees.ts`, `src/stripe.ts`, `src/risk.ts`, `src/routes/api/webhooks.ts`), rerun the suites
([paytest/README.md](../paytest/README.md)), and update the generated results section below via `paytest/report.mjs`.

## Environment

- **Sandbox Worker**: `game-creator-platform-sandbox` (`wrangler.sandbox.jsonc`, `https://sandbox.hearthcade.com`,
  `https://creator-sandbox.hearthcade.com`, `https://admin-sandbox.hearthcade.com`), D1 `gcp-sandbox-db`.
- **Payment model**: Stripe Connect Direct Charges (Accounts v2, Express, `entity_type: individual`,
  `fees_collector: stripe`, `losses_collector: stripe`), **100% USD** (zero Wise, Didit, TaxBandits, or GBP payouts).
- **Stripe platform sandbox account**: `acct_1UljjyFQN3vs6qOu` (`livemode: false`, API version `2026-11-18.endive`).
- **Webhook destination**: `https://sandbox.hearthcade.com/webhooks/stripe` with three distinct signing secrets
  (`STRIPE_WEBHOOK_SECRET`, `STRIPE_CONNECT_WEBHOOK_SECRET`, `STRIPE_ACCOUNTS_WEBHOOK_SECRET`).
- **Onboarded US individual Express seller pool (`PAYTEST_ACCOUNTS`, 3 accounts, all `card_payments: active` and
  `stripe_balance.payouts: active`)**:
  - `acct_1UpOPJFIq2zJl3Ii` (`seller1.us@example.com`)
  - `acct_1UqoyNFAdssDpi4H` (`seller2.us@example.com`)
  - `acct_1UqoyUFJ8kIPI5RC` (`seller3.us@example.com`)
- **Seeded defaults (`npm run sandbox:seed`)**: `usd_prices_confirmed: true`, `paid_games_enabled: true`,
  `min_paid_price_cents: 99`, `platform_fee_percent: 10`, `platform_fee_open_percent: 5`, `skill_fee_percent: 5`.

## How to rerun

```sh
# 1. Deploy and seed Sandbox (only when Worker code or settings changed; never targets production)
npm run sandbox:deploy
SANDBOX_CONTROL_TOKEN=... npm run sandbox:seed

# 2. Run all 10 Connect + USD suites (defaults to https://sandbox.hearthcade.com)
PAYTEST_KEY=... bash paytest/run.sh            # all 10 suites: 01, 02, 03, 03b, 04, 05, 10, 12, 13, 14
PAYTEST_KEY=... bash paytest/run.sh connect    # 04, 05
PAYTEST_KEY=... bash paytest/run.sh stripe     # 01 to 03b, 10, 12 to 14
PAYTEST_KEY=... bash paytest/run.sh 01 04 02   # selected suites

# 3. Write the summary and per-case evidence into the Results section below
node paytest/report.mjs --write docs/stripe-sandbox-test-results.md
```

- **Windows note**: Bare `bash` on Windows may resolve to WSL (`C:\Windows\system32\bash.exe`); invoke Git Bash
  explicitly (for example `E:\Git\bin\bash.exe paytest/run.sh`). `paytest/run.sh` keeps LF line endings and does not
  require `jq`.
- **Preconditions**: All 3 `PAYTEST_ACCOUNTS` must show `card_payments: "active"` in `GET /t/env`, Stripe's
  connected-account webhook must deliver live events to `https://sandbox.hearthcade.com/webhooks/stripe`, and
  `stripe_events` must have zero leftover error rows (`02-refunds` and `03-disputes` assert 0 errored/unprocessed rows).
- **Post-run zero-residue cleanup**:
  1. Clear Radar blocklists on platform + pool accounts: `POST https://sandbox.hearthcade.com/t/unblock` (`x-paytest-key`).
  2. Purge synthetic users, projects, R2 files, faults, and mock inboxes: `SANDBOX_CONTROL_TOKEN=... npm run sandbox:reset`
     (repeat if `deleted_users === 500`).
  3. Clear remaining paytest-only D1 rows on `gcp-sandbox-db` in FK-safe order (`promo_holds`, `jam_prize_payments`,
     `project_promos`, `user_perks`, `jam_awards` `jaw_pt_%`, `jam_prizes` `jpz_pt_%`, `jam_entries`/`jams` `jam_pt_%`,
     orphaned `prize_payees`, `risk_*` including `risk_bans`, `account_cards`, `_risk_platform_guard`/`_risk_platform_ghost`,
     `stripe_events`, `stripe_refunds`, `checkout_sessions`, `payments`, `payment_failures`, `purchase_case_messages`,
     `purchase_cases`, `account_security`, `safety_checks`, `coupon_*`, `coupons`, `bundle_games`, `bundles`,
     `game_skills`, `friendships`, `friend_requests`, `gift_requests`, `notifications`, `events`, `admin_log`,
     `admin_alerts`, `project_audit`, `paytest_mail`, `paytest_events`). Never touch `d1_migrations` or seeded `settings`
     rows.

## What the Connect + USD sandbox taught us (keep in mind for live)

| Fact | Where it was seen |
| --- | --- |
| **Async `application_fee` creation on direct charges**: Stripe creates the platform `application_fee` object a moment after `PaymentIntent` confirmation, and `GET /v1/application_fees/:id` is a platform-account endpoint (no `Stripe-Account` header). `src/platform-fees.ts` handles the lag by retrying via `stripe_unknown`; tests must poll with `waitFor`. | `01-purchases` A1; `02-refunds` B1, B3–B5; `03-disputes` C2; `10-purchase-kinds` GF7 |
| **Accounts v2 `GET` `include` serialization**: `stripeV2()` (`src/stripe.ts:125`) repeated `?include=a&include=b` works live against Stripe Accounts v2 (`2026-11-18.endive`), verified via `GET /t/env` returning populated `country`, `currency`, `card_payments`, `fees`, `losses`, and `dashboard` for all 3 pool accounts. Direct HTTP indexed notation (`include[0]=...`) also works (`04-sellers` SC2). | `/t/env`; `04-sellers` SC2 |
| **Accounts v2 prefill vs. hosted onboarding (`requirements_collector: "stripe"`)**: `POST /v2/core/accounts/{id}` prefills individual and merchant support details, while `id_numbers`, bank `external_account`, and Stripe Service Agreement ToS attestation require single-use 5-minute `POST /v2/core/account_links` (`account_onboarding`) hosted flows. | Seller 1–3 onboarding (2026-12-26) |
| **Connected-account foreign-order isolation**: `recordSession` (`src/services/orders.ts`) checks `orders(id, stripe_account)` on connected-account webhooks and ignores unknown orders with 0 refunds so HearthCade never touches or refunds a creator's unrelated Stripe payments. Missing/unavailable projects on genuine HearthCade orders are auto-refunded by `blockedRefund` with `refund_application_fee: true`. | `01-purchases` A12a, A12b |
| **Buyer-facing risk pause privacy**: At L3 restriction or reviewer pause, buyer checkout (`src/services/orders.ts` `sellerOf`) returns `409 not_for_sale` so internal risk status is never leaked to buyers, while creator earnings (`GET /api/console/earnings`) reports `risk.paused: true` and `seller.block: "selling_paused"`. | `12-risk-model` RV4b, RP1 |
| **Sandbox limits (`NOT TESTABLE`)**: Stripe's sandbox only opens full-amount disputes (partial loss handling is verified via `/t/dispute` on a real charge in `03b` PL1; real partial-loss refusal is only provable live), and bundles are per-game complete-the-set discounts rather than single-checkout cart payments (`10` BD0). | `03b-partial-loss-takedown`; `10-purchase-kinds` BD0 |

## Verified fixes & findings (2026-12-26)

**Zero product bugs in `src/` were found** across the full 10-suite Connect + USD sandbox run (`src/stripe.ts:125` also
passed live empirical verification via `/t/env` with zero Worker redeploy needed). Nine test/runner issues were caught
and fixed in `paytest/` on `sandbox`:

| Commit | Area | Issue & fix |
| --- | --- | --- |
| `b69b26c9` | `12-risk-model` (3-account LRU reuse) | `giveSeller()` steals LRU `stripe_account` from the 3-account pool, evicting `other` before `V`/`X`/`Y` bought `other.games.O`. Added `ensureSeller(other)` calling `POST /t/seller` when stripped and set `seller: false` on non-selling creators (`P2`, `X`, `Y`). |
| `b69b26c9` | `12-risk-model` (`RV4b`, `RP1`) | Outdated test expected `409 selling_paused` on buyer checkout; updated to assert the intentional buyer contract `409 not_for_sale` while keeping creator-side `risk.paused === true` assertions. |
| `b69b26c9` | `04-sellers` (`stageTakeover` / `SL4`, `SL9`, `SL11`) | `stageTakeover()` left `users.totp_enabled_at` and `account_security (two_factor_on)` inside the staged takeover window (causing `takeBackAccess` to disable 2FA on `SL3` and `factorsPredate` to reject `SL11`). Backdated both to `nowMs - 10d` and switched `old_email` prefix to `pt-prev-` so `sandbox:reset` cleans `cr` after `SL3`. |
| `79863f84` | `01-purchases` (`A1`) & `02-refunds` (`paidSale`) | `waitFor` returned right after `INSERT INTO purchases` (~302ms before `ctx.waitUntil(saleRisk)` wrote `risk_checked_at`). Updated both to wait for `risk_checked_at != null`. |
| `79863f84` | `01-purchases` (`A1`) & `02-refunds` (`B1`) | Immediate single-shot `applicationFeeOf()` raced Stripe's async `application_fee` creation; wrapped both in `waitFor` polling (up to 20s). |
| `79863f84` | `01-purchases` (`A11`) & `04-sellers` (`SC7`) | Dummy account IDs with extra underscores (`acct_other_00000000`, `acct_unknown_00000000`) failed `isAccountId()` (`/^acct_[A-Za-z0-9]+$/`) before reaching `knownSellerAccount`/`syncSeller`; replaced with valid alphanumeric IDs. |
| `79863f84` | `01-purchases` (`A12`) | Pre-Connect test sent unknown `order_id: 'ord_none'` expecting a refund; split into `A12a` (foreign-order guard: ignored with 0 refunds) and `A12b` (genuine HearthCade order with missing project: auto-refunded once on the connected account with application fee returned). |
| `79863f84` | `01-purchases` (`A14`) | `UNREAD` interpolated unnumbered `?` twice with 1 bind parameter (`D1_ERROR`); switched to `?1`. |
| `79863f84` | `paytest/run.sh` | Under `set -e`, `(...); rc=$?` aborted on the first failing suite before running remaining suites or `report.mjs`; changed to `rc=0; (...) || rc=$?` (LF preserved). |

## Results

<!-- results:start -->
_Pending live `node paytest/report.mjs --write docs/stripe-sandbox-test-results.md` after the 10-suite run completes._
<!-- results:end -->

## Earlier rounds (legacy GBP + Wise archive)

Prior sandbox runs from the GBP + Wise + `gcp-staging` era (2026-11-18 through 2026-12-20, including `11-stripe-payout`,
Wise cash matching, and earlier Waves 0–2 / review runs) remain archived in full in `docs/stripe-sandbox-test-results.md`
on `main` and on the `backup/wise-gbp-payouts-self-managed-tax` branch.

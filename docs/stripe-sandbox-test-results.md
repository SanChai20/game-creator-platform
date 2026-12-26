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
  `min_paid_price_cents: 99`, `platform_fee_percent: 10`, `platform_fee_open_percent: 5`, `skill_fee_percent: 5`,
  `content_ai_daily: 0`, `dup_ai_daily: 0`, `open_impl_ai_daily: 0`, `party_voice_enabled: false`.
- **Zero-Real-Billing & 2-Layer Admin-Only Entry (verified live on `9d94a8ea`)**: Both `game-creator-platform-sandbox`
  and `hearthcade-assistant-sandbox` physically omit `ai`, `browser`, `AI_GATEWAY_ID`, `send_email`, and `CF_API_TOKEN`
  (`/__sandbox/health` reports `ai_bound: false`, `browser_bound: false`, `send_email_bound: false`,
  `cf_api_token_set: false`, `problems: []`), `hearthcade-sandbox` AI Gateway is deleted, the assistant Worker runs 0
  crons, and non-Stripe external secrets use dummy/test-only placeholders. Public access is blocked at both Cloudflare
  Access edge (`302` on `sandbox.*`, `creator-sandbox.*`, `admin-sandbox.*`) and the Worker fail-closed gate (`403` on
  `*--sandbox.hearthcade.app`), with path-only Bypass strictly on `/webhooks/stripe`.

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
| `b70d8f0a` / `9d94a8ea` | `01-purchases` (`A7`, `A9`), Zero-Real-Billing & Admin-Only Entry | Wrapped `A7`/`A9` `mail()` alert checks in `waitFor(..., 15000, 1000)` to avoid multi-admin async email race; physically unbound `ai`/`browser`/`AI_GATEWAY_ID` and assistant crons with deterministic `$0.00` sandbox mocks; added 2-layer Admin-Only Sandbox Entry (Cloudflare Access + Worker fail-closed gate) and `CF-Access-Client-Id`/`CF-Access-Client-Secret` wiring across `paytest`, `smoke:sandbox`, and `e2e:sandbox`. |

## Results

<!-- results:start -->
Last run: 2026-12-26 12:28 UTC, code `9d94a8ea fix(sandbox): clone ASSETS response headers for admin-sandbox and preserve CF Access on unauthenticated checks`, Stripe test key (acct_1UljjyFQN3vs6qOu).

| Suite | Passed | Failed | Findings | Not testable |
| --- | --- | --- | --- | --- |
| `01-purchases` | 42 | 0 | 0 | 0 |
| `02-refunds` | 48 | 0 | 0 | 0 |
| `03-disputes` | 16 | 0 | 0 | 0 |
| `03b-partial-loss-takedown` | 15 | 0 | 0 | 1 |
| `04-sellers` | 30 | 0 | 0 | 0 |
| `05-jam-prizes` | 20 | 0 | 0 | 0 |
| `10-purchase-kinds` | 68 | 0 | 0 | 1 |
| `12-risk-model` | 32 | 0 | 0 | 0 |
| `13-scheduled-jobs` | 15 | 0 | 0 | 0 |
| `14-load-purchases` | 5 | 0 | 0 | 0 |
| **Total** | **291** | **0** | **0** | **2** |

## Cases

### 01-purchases

Direct-charge Checkout creation and gates, webhook signature and endpoint checks, USD purchase rows, application_fee_amount, Adaptive Pricing, unknown-account/mode handling, sale charges reader, concurrent deliveries.

| Result | Area | Case | Evidence read back from the platform or from Stripe |
| --- | --- | --- | --- |
| pass | Setup | creator has a ready selling account from the pool | `{"account":"acct_1UpOPJFIq2zJl3Ii","country":"US","ready":true}` |
| pass | Buy gates | G1 buying without the immediate-access consent is refused | `[400,"consent_required"]` |
| pass | Buy gates | G2 buying while signed out is refused | `401` |
| pass | Buy gates | G3 a creator cannot buy their own game | `[400,"bad_request","This is your own game."]` |
| pass | Buy gates | G4 a buyer in a prohibited country is refused (451) | `[451,"sale_prohibited"]` |
| pass | Buy gates | G5 a buyer in a prohibited region (Crimea) is refused (451) | `[451,"sale_prohibited"]` |
| pass | Buy gates | G6 an unknown game is 404 | `404` |
| pass | Buy gates | G7 asking twice reuses the open order and its Checkout Session | `{"a":"ord_n4tsymfaxhm8b5w5qv2w","b":"ord_n4tsymfaxhm8b5w5qv2w"}` |
| pass | Buy gates | G8 the Checkout Session is a direct charge on the creator account: USD, Adaptive Pricing on, Alipay excluded, automatic tax off, order metadata set | `{"mode":"payment","currency":"usd","total":499,"adaptive":{"enabled":true},"excluded":["alipay"],"tax":false,"metadata":{"immediate_access_consent_at":"2026-12-26T12:12:37.555Z","kind":"game","order_id":"ord_n4tsymfaxhm8b5w5qv2w","project_id":"p9w7ehh8j3a","user_id":"u_mrmsb2mew4ueb9"},"account":"ac` |
| pass | Buy gates | G9 the order locks the split: 10% commission of $4.99 is 50¢, creator 449¢ | `{"currency":"usd","bps":1000,"platform":50,"creator":449,"status":"open"}` |
| pass | Webhook signature | W1 no signature is refused | `[400,"error"]` |
| pass | Webhook signature | W2 signed with another secret is refused | `[400,"error"]` |
| pass | Webhook signature | W3 body changed after signing is refused | `[400,"error"]` |
| pass | Webhook signature | W4 a v0 signature only is refused | `[400,"error"]` |
| pass | Webhook signature | W5 signed an hour ago is refused | `[400,"error"]` |
| pass | Webhook signature | W6 signed an hour ahead is refused | `[400,"error"]` |
| pass | Webhook signature | W7 none of the refused deliveries recorded a sale |  |
| pass | Purchase | A1 the paid event is answered 200 | `{"status":200,"json":{"received":true}}` |
| pass | Purchase | A1 the sale is recorded as paid in USD on the creator account with the order split | `{"status":"paid","price":499,"fee":50,"net":449,"currency":"usd","account":"acct_1UpOPJFIq2zJl3Ii","bps":1000,"risk_checked_at":1798287179352}` |
| pass | Purchase | A1 Stripe holds the direct charge on acct_1UpOPJFIq2zJl3Ii with application_fee_amount 50¢ | `{"pi_status":"succeeded","amount":499,"app_fee":50,"fee_id":"fee_1UqtqLFIq2zJl3IifXZ76wiO","fee_amount":50}` |
| pass | Purchase | A1 the order is marked paid | `{"status":"paid","paid_at":1798287178999}` |
| pass | Purchase | A1 the buyer owns the game | `"owned":true` |
| pass | Purchase | A2 the same event delivered again is answered as a duplicate | `{"status":200,"json":{"received":true,"duplicate":true}}` |
| pass | Purchase | A3 a second event for the same session records nothing more | `{"n":1}` |
| pass | Purchase | A4 buying a game already owned is refused | `already` |
| pass | Purchase | A5 the return-page confirmation (billing/confirm) for a session not paid at Stripe grants nothing more | `[200,"{\"result\":\"unpaid\"}"]` |
| pass | Purchase | A5 another account cannot confirm someone else's session | `403` |
| pass | Purchase | A6 an unpaid session grants nothing |  |
| pass | Purchase | A7 paid at another amount than the order: the buyer gets the game and an admin alert is sent | `{"id":"pur_17319bb9de3c4886890f","price":150,"net":130,"alerted":true}` |
| pass | Purchase | A8 Adaptive Pricing: recorded in USD at the order amount; what the buyer paid in their currency is kept | `{"currency":"usd","price":199,"pc":"eur","pa":239}` |
| pass | Purchase | A9 a session settled in GBP is recorded with currency gbp and alerts an admin | `{"currency":"gbp","price":250,"alerted":true}` |
| pass | Purchase | A10 a live-mode event is ignored by a test-key deployment | `{"status":200,"json":{"received":true,"ignored":"mode"}}` |
| pass | Purchase | A11 an event that names an unknown connected account is ignored | `{"status":200,"json":{"received":true,"ignored":"account"}}` |
| pass | Purchase | A11b a connected-account event sent to the platform endpoint is ignored | `{"status":200,"json":{"received":true,"ignored":"endpoint"}}` |
| pass | Purchase | A11c a platform event sent to the connected-accounts endpoint is ignored | `{"status":200,"json":{"received":true,"ignored":"endpoint"}}` |
| pass | Purchase | A12a a connected-account paid session with an unknown order_id is ignored cleanly (no purchase, no refund) | `{"event":{"processed_at":1798287257509,"error":null,"attempts":1},"refunds":[]}` |
| pass | Purchase | A12b a paid session for a HearthCade order whose game no longer exists records nothing and is refunded once on the connected account with application fee returned | `{"event":{"processed_at":1798287265717,"error":null,"attempts":1},"refunds":[[199,"succeeded","the seller can no longer sell"]],"fee":{"amount":20,"refunded":20}}` |
| pass | Purchase | A13 the genuine test-mode connect event records the sale | `{"status":"paid","account":"acct_1UpOPJFIq2zJl3Ii"}` |
| pass | Purchase | A14 the "sale charges" job reads the connected-account charge within 1 run(s): card_fp, radar_level and charge_read_at set | `{"older_waiting":0,"runs":1,"runs_allowed":1,"result":5,"card_fp":true,"radar":"normal","run_err":null}` |
| pass | Purchase | A15 a declined card: not paid, no sale, and the failure is recorded for the buyer from Stripe's event | `{"pay":[false,"generic_decline"],"failure":{"code":"generic_decline","order_id":"ord_fiz2bmkdd8gbvt4q2txf"}}` |
| pass | Purchase | A16 a game's paid session delivered five times at once (five event ids): every delivery 200, one sale, nothing refunded | `{"answers":["200","200","200","200","200"],"sales":[{"id":"pur_356095f5c9044cbfac6b","status":"paid"}],"stripe_refunds":0}` |
| pass | Purchase | A17 a creator license (platform account, no stripe_account) delivered five times at once: one paid license payment, nothing refunded, account licensed | `{"order":{"kind":"license","amount":1000,"account":null},"answers":["200","200","200","200","200"],"payments":[{"status":"paid","provider_ref":"cs_test_a05b34iozQhRE3YzpAilCHBoUY0VMjBuWTHwCmK2A1SO2MkR5V0Y7OrDF1","plan":"term"}],"stripe_refunds":0,"creator":1}` |

### 02-refunds

Buyer self-service refunds and policy, connected-account refunds returning application fees, partial/pending/failed refunds (Admin > Sellers failed_refunds), frequent-refunder rule, admin refunds, refund origins, creator case refund, removal refunds.

| Result | Area | Case | Evidence read back from the platform or from Stripe |
| --- | --- | --- | --- |
| pass | Setup | creator has a ready selling account from the pool | `{"account":"acct_1UqoyNFAdssDpi4H","country":"US","ready":true}` |
| pass | Refund | B1 the buyer's refund request is settled at once | `[200,"{\"ok\":true,\"status\":\"refunded\",\"id\":\"rfr_buri8249hg4t4k4u\",\"review\":null,\"timeline\":\"5-10 business days\"}"]` |
| pass | Refund | B1 the sale is refunded and Stripe holds exactly one full refund on the connected account | `{"sale":"refunded","stripe":[[499,"succeeded","requested_by_customer"]]}` |
| pass | Refund | B1 the application fee is returned with the refund (refund_application_fee) | `{"amount":50,"refunded":50}` |
| pass | Refund | B1 the buyer no longer owns the game |  |
| pass | Refund | B1 the request is on record as refunded automatically with the split it reversed | `{"status":"refunded","decided_by":"auto","platform_fee_cents":50,"creator_net_cents":449}` |
| pass | Refund | B2 a second request for the same purchase is refused | `[409,"refund_requested"]` |
| pass | Refund | B2 another account cannot refund someone else's purchase | `404` |
| pass | Refund | B2 a game bought again after a refund cannot be refunded a second time | `[409,"not_refundable","{\"error\":\"This game cannot be refunded: You already had this game refunded once, so buying it again is final.\",\"code\":\"not_refundable\",\"hint\":\"refunded_before\"}"]` |
| pass | Refund | B3 a refund made in the connected account reverses the sale AND HearthCade returns its application fee | `{"stripe":"succeeded","sale":"refunded","fee":{"amount":20,"refunded":20}}` |
| pass | Refund | B4 a partial refund of $5 on $19.99: buyer keeps game, refunded_cents 500, proportional application fee (50¢) returned | `{"status":"paid","refunded":500,"fee_refunded":50,"want_fee":50}` |
| pass | Refund | B5 refunding the rest ends the sale and returns the full application fee | `{"status":"refunded","fee":{"amount":200,"refunded":200}}` |
| pass | Refund | B9 a partial refund of $5 on $19.99 on refund-fail card first succeeds: refunded_cents 500, buyer keeps game | `{"stripe":["re_3Uqtu5FAdssDpi4H2uuJZdWK","succeeded"],"refunded":500}` |
| pass | Refund | B7 a refund Stripe keeps pending: request shows processing and buyer keeps access meanwhile | `[200,"{\"ok\":true,\"status\":\"pending\",\"id\":\"rfr_x6udgdwg6duq5gej\",\"review\":\"processing\",\"timeline\":\"5-10 business days\"}","paid"]` |
| pass | Refund | B8 ten refund requests at once make exactly one Stripe refund on the connected account | `{"answers":"200,409,409,409,409,429,429,429,429,429","stripe":[[199,"succeeded"]]}` |
| pass | Refund policy | P1 a purchase older than the 24-hour window is not refundable | `[409,"not_refundable","This game cannot be refunded: More than 24 hours have passed since you bought it."]` |
| pass | Refund policy | P1 nothing was refunded at Stripe |  |
| pass | Refund policy | P2 a game played for 15 minutes or more is not refundable | `[409,"not_refundable"]` |
| pass | Refund policy | P2 one played just under the limit is refunded | `[200,"{\"ok\":true,\"status\":\"refunded\",\"id\":\"rfr_8cica28whhxvjbar\",\"review\":null,\"timeline\":\"5-10 business days\"}"]` |
| pass | Refund policy | P3 a play session that never checked in sends the refund to a person (play_unconfirmed), nothing refunded yet | `[200,"{\"ok\":true,\"status\":\"pending\",\"id\":\"rfr_5u7kivzfks3uegj7\",\"review\":\"play_unconfirmed\",\"timeline\":\"5-10 business days\"}"]` |
| pass | Refund policy | P3 an admin denies it: the sale stays, nothing is refunded | `[200,"{\"ok\":true,\"status\":\"denied\"}"]` |
| pass | Refund policy | P3 a denied purchase cannot be asked again | `[409,"refund_requested"]` |
| pass | Refund policy | P4 the first 3 refunds are automatic, the next waits for a person as "frequent" | `["200/refunded/","200/refunded/","200/refunded/","200/pending/frequent"]` |
| pass | Refund policy | P4 the account has lost self-service refunds |  |
| pass | Refund policy | P4 an admin approves the waiting request: refunded once on the connected account | `[200,"refunded"]` |
| pass | Refund policy | P4 that account's later refunds wait for a person too (account) | `[200,"{\"ok\":true,\"status\":\"pending\",\"id\":\"rfr_hiqtmeafjfgtkga9\",\"review\":\"account\",\"timeline\":\"5-10 business days\"}"]` |
| pass | Refund policy | P4 an admin can give self-service back | `200` |
| pass | Refund policy | P5 with automatic refunds switched off an eligible refund waits for an admin (manual) | `[200,"{\"ok\":true,\"status\":\"pending\",\"id\":\"rfr_nemtgwju4mzpx5fd\",\"review\":\"manual\",\"timeline\":\"5-10 business days\"}"]` |
| pass | Refund policy | P5 switched on again, the same request is settled at once | `[200,"{\"ok\":true,\"status\":\"refunded\",\"id\":\"rfr_uetfixmg7brkgw7h\",\"review\":null,\"timeline\":\"5-10 business days\"}"]` |
| pass | Refund policy | P6 with the refund window set to 0, refund requests are off | `[409,"not_refundable"]` |
| pass | Admin refund | R1 an admin refunds a purchase directly, outside the buyer's window: one Stripe refund on the connected account | `[200,"refunded"]` |
| pass | Admin refund | R1 refunding it again does nothing more | `[400,"bad_request"]` |
| pass | Admin refund | R2 an ordinary account cannot use the admin refund route | `401` |
| pass | Admin refund | R3 the admin's refund and refused repeat are written to the admin log | `["POST 200","POST 400"]` |
| pass | Refund | B6 a refund that Stripe reports failed afterwards: sale restored, request back to admin as refund_failed, buyer owns game again | `{"first_answer":"refunded","stripe":[["failed","expired_or_canceled_card"]],"sale":"paid","request":{"status":"pending","review_reason":"refund_failed","failure_reason":"expired_or_canceled_card"}}` |
| pass | Refund | B6 the failed refund is listed for the admin under Admin > Sellers (failed_refunds) | `200` |
| pass | Refund | B7 once Stripe reports the pending refund succeeded, the sale ends | `{"sale":"refunded","stripe":["succeeded"]}` |
| pass | Refund | B9b a partial refund that fails afterwards resets refunded_cents to 0 and keeps the sale paid | `{"stripe":[[500,"failed","expired_or_canceled_card"]],"sale":["paid",0]}` |
| pass | Sale checks | H1 a new sale has risk_checked_at set once its paid event is answered | `{"risk_checked_at":1798287714462}` |
| pass | Sale checks | H2 a sale whose risk check never finished (risk_checked_at NULL) is finished on redelivery without duplicating the purchase | `{"answer":200,"risk_checked_at":1798287717776,"sales":1}` |
| pass | Refund origin | E1 an admin refund is recorded with origin "admin" | `{"answer":200,"request":{"status":"refunded","origin":"admin"}}` |
| pass | Refund origin | E1b after an admin refund, buying again allows the buyer's own automatic refund | `{"request":{"status":"refunded","origin":"buyer","decided_by":"auto"}}` |
| pass | Refund origin | E2 after 3 admin refunds, the buyer's own next refund is still automatic | `{"admin_refunds":[[200,"refunded","admin"],[200,"refunded","admin"],[200,"refunded","admin"]],"own":[200,"refunded",null],"refund_review_at":null}` |
| pass | Creator refund | C1 a creator refunds a sale from a buyer's case directly on their connected account (no platform balance check) | `{"answer":[200,null],"sale":"refunded","request":{"status":"refunded","origin":"creator"},"case":{"status":"resolved","resolution":"refunded"}}` |
| pass | Removal refunds | D1 removal refunds run per order: the two good sales are refunded (origin removal), the failing one waits for retry | `{"remove":200,"game":{"status":"removed","removal_refunds":1},"run":2,"purchases":[{"status":"refunded","att":0},{"status":"paid","att":1},{"status":"refunded","att":0}],"requests":[{"purchase_id":"pur_54eda5c4447144589f07","origin":"removal","status":"pending"},{"purchase_id":"pur_5b7c5e3c06b14049b` |
| pass | Removal refunds | D2 a run before the retry time leaves the failing purchase alone | `{"run":0,"before":1,"after":1}` |
| pass | Removal refunds | D3 the eighth failure sets the purchase aside (dead letter: attempts 8) and clears removal_refunds | `{"run":0,"att":[8,8],"game_flag":0}` |
| pass | Stripe events | no Stripe event is left unprocessed or in error | `[]` |

### 03-disputes

Chargebacks won and lost on connected accounts (application fee returned once on loss), inquiries and early fraud warnings (no auto-refund; creator decides in Express Dashboard), creator dispute notification mail.

| Result | Area | Case | Evidence read back from the platform or from Stripe |
| --- | --- | --- | --- |
| pass | Setup | creator has a ready selling account from the pool | `{"account":"acct_1UpOPJFIq2zJl3Ii","country":"US","ready":true}` |
| pass | Dispute | every test charge went through on the connected account | `[]` |
| pass | Dispute | C1 chargeback opened: dispute_ref and dispute_open_at recorded on the sale | `{"status":"paid","dispute_ref":"du_1Uqs74FIq2zJl3IitNy4wIRX","amount":499,"reason":"fraudulent"}` |
| pass | Dispute | C1 the buyer keeps access while the dispute is open |  |
| pass | Dispute | C1 Stripe opened the dispute on the creator's connected account | `{"id":"du_1Uqs74FIq2zJl3IitNy4wIRX","status":"needs_response","amount":499,"reason":"fraudulent"}` |
| pass | Dispute | C1 the creator is emailed the dispute facts (only they can answer it in their dashboard) | `HearthCade: a buyer's bank asked about a sale of Creator up89 game B` |
| pass | Dispute | C7 a refund request during an open chargeback is refused up front (409 refund_disputed): no request row, nothing sent to Stripe | `{"answer":[409,"refund_disputed"],"request":null}` |
| pass | Dispute | C1 dispute won: dispute_open_at cleared, dispute_outcome won, sale stays paid, application fee NOT refunded | `{"status":"paid","outcome":"won","fee_refunded":0}` |
| pass | Dispute | C2 dispute lost: sale ends as dispute_lost, outcome lost, buyer loses access | `{"status":"dispute_lost","outcome":"lost"}` |
| pass | Dispute | C2 HearthCade returned its application fee once on the lost dispute (tagged with dispute id) | `{"amount":50,"refunded":50,"refunds":[[50,{"dispute":"du_1Uqs74FIq2zJl3IiCHBMIV73"}]]}` |
| pass | Dispute | C3 an inquiry on $1.99 is marked open with NO automatic refund (creator decides) | `{"status":"paid","dispute_ref":"du_1Uqs78FIq2zJl3Ii8jecNDZ3","refunds":0}` |
| pass | Dispute | C4 an inquiry on $25 is marked open with no automatic refund | `{"status":"paid","dispute_ref":"du_1Uqs78FIq2zJl3IiBNa0HIEt"}` |
| pass | Dispute | C4 escalated to a chargeback: still open, sale still paid | `{"stripe":"needs_response","status":"paid"}` |
| pass | Dispute | C5 a "product not received" dispute is marked open the same way | `{"status":"paid","reason":"product_not_received"}` |
| pass | Fraud warning | D1 an early fraud warning is recorded on the sale with NO automatic refund (creator decides) | `{"status":"paid","efw":"issfr_1Uqs73FIq2zJl3IiVbkNKi1p","refunds":0}` |
| pass | Fraud warning | no Stripe event is left unprocessed or in error | `[]` |

### 03b-partial-loss-takedown

Lost partial chargeback inside a violation takedown window (USD): no refund of the undisputed rest, chargeback_kept copy preserved, takedown job finishes; real lost chargeback refusal check.

| Result | Area | Case | Evidence read back from the platform or from Stripe |
| --- | --- | --- | --- |
| pass | Setup | creator has a ready selling account from the pool | `{"account":"acct_1UqoyNFAdssDpi4H","country":"US","ready":true}` |
| pass | PL1 partial loss | two $10 sales of game A went through | `[null,null]` |
| pass | PL1 partial loss | a $4 chargeback opened on the second sale: dispute_open_at and amount recorded | `{"answer":{"ok":true,"result":"opened"},"sale":{"status":"paid","dispute_amount":400,"dispute_open_at":1798280647553}}` |
| pass | PL1 partial loss | the admin takes game A down for fraud | `{"status":200,"body":"{\"ok\":true,\"category\":\"fraud\",\"severity\":\"serious\",\"refunded_from\":1793096649407,\"removed\":true,\"jam_awards\":{\"revokedCount\":0,\"paidOut\":0,\"revokedLicenses\":0}}","game":{"status":"removed","takedown_category":"fraud","takedown_at":1798280649407,"removal_re` |
| pass | PL1 partial loss | the undisputed first sale is refunded in full by the takedown on the connected account | `{"sale":"refunded","stripe":[[1000,"succeeded"]]}` |
| pass | PL1 partial loss | nothing is refunded at Stripe on the disputed sale while its chargeback is open | `[]` |
| pass | PL1 partial loss | the chargeback is lost: the sale ends dispute_lost and the buyer keeps a no-charge copy | `{"answer":{"ok":true,"result":"lost"},"status":"dispute_lost","kept":{"id":"pur_26f36f8214164964","status":"paid"}}` |
| pass | PL1 partial loss | the takedown asks Stripe for no refund of the rest: nothing refunded on the disputed sale | `{"refunds":[],"refunded_cents":0}` |
| pass | PL1 partial loss | the buyer keeps the no-charge copy (an admin can take it back) | `{"id":"pur_26f36f8214164964","status":"paid"}` |
| pass | PL1 partial loss | the takedown's refund job finishes (removal_refunds 0) | `{"status":"removed","takedown_category":"fraud","takedown_at":1798280649407,"removal_refund_since":1793096649407,"removal_refunds":0}` |
| pass | PL2 real loss | a $10 sale with the dispute test card went through |  |
| pass | PL2 real loss | Stripe's dispute is for the whole amount (no partial disputes in the sandbox) | `{"stripe":["du_1Uqs9fFAdssDpi4Hw8wVyRqK",1000,"needs_response"],"sale":1000}` |
| pass | PL2 real loss | the chargeback is lost: dispute_lost, no no-charge copy (the whole price was taken back) | `{"status":"dispute_lost","kept":null}` |
| pass | PL2 real loss | Stripe refuses a further refund on a charge whose whole amount was lost to a chargeback | `{"error":"The payment service could not complete this request. Try again.","code":"charge_disputed"}` |
| pass | PL2 real loss | the takedown asks Stripe for nothing on it and its job finishes | `{"takedown":200,"game":{"status":"removed","takedown_category":"fraud","takedown_at":1798280714976,"removal_refund_since":1793096714976,"removal_refunds":0},"refunds":[]}` |
| not testable | Partial loss | a partial chargeback that leaves an undisputed rest: Stripe's sandbox opens disputes for the whole amount left on the charge, so whether Stripe accepts the refund of the rest after a real partial loss is only provable live (PL1 checks the platform's side on a real charge) |  |

### 04-sellers

Selling account onboarding gates, Accounts v2 configuration, Express Dashboard links, v2 thin webhook endpoint checks and sync, reset guard, account safety lock ("Was this you?"), and admin seller list/refresh/unlock.

| Result | Area | Case | Evidence read back from the platform or from Stripe |
| --- | --- | --- | --- |
| pass | Onboarding gates | SG1 account without a creator license cannot open a selling account | `[403,"license_required"]` |
| pass | Onboarding gates | SG2 opening a selling account without two-step verification is refused | `[403,"mfa_setup_required"]` |
| pass | Onboarding gates | SG3 a closed country (CN) is refused (400 seller_country_closed) | `[400,"seller_country_closed"]` |
| pass | Onboarding gates | SG4 missing Creator Distribution Agreement consent is refused (400 agreement_required) | `[400,"agreement_required"]` |
| pass | Onboarding gates | SG5 agreement route requires agree: true | `[400,"agreement_required"]` |
| pass | Onboarding gates | SG6 agreement route records acceptance | `[200,{"ok":true}]` |
| pass | Onboarding gates | SG7 dashboard link without a selling account is refused (409 seller_setup_required) | `[409,"seller_setup_required"]` |
| pass | Onboarding gates | SG8 reset without a selling account is refused (409 seller_setup_required) | `[409,"seller_setup_required"]` |
| pass | Onboarding gates | SG9 earnings view reports has_account false and open countries list | `{"has_account":false,"countries":40,"agreed":true}` |
| pass | Connected account & v2 webhook | SC1 creator assigned a ready selling account from PAYTEST_ACCOUNTS | `{"account":"acct_1UqoyUFJ8kIPI5RC","country":"US","ready":true}` |
| pass | Connected account & v2 webhook | SC2 Accounts v2 object is Express, individual, fees_collector=stripe, losses_collector=stripe | `{"dashboard":"express","entity":"individual","resp":{"fees_collector":"stripe","losses_collector":"stripe","requirements_collector":"stripe"}}` |
| pass | Connected account & v2 webhook | SC3 refresh endpoint reads live status back from Stripe | `{"ready":true,"requirements_due":false,"closed":false,"rejected":false}` |
| pass | Connected account & v2 webhook | SC4 Express Dashboard link created for unlocked creator with MFA | `{"status":200,"has_url":true}` |
| pass | Connected account & v2 webhook | SC5 thin v2 account event sent to platform endpoint is ignored | `{"status":200,"json":{"received":true,"ignored":"endpoint"}}` |
| pass | Connected account & v2 webhook | SC6 thin v2 account event sent to connect endpoint is ignored | `{"status":200,"json":{"received":true,"ignored":"endpoint"}}` |
| pass | Connected account & v2 webhook | SC7 thin v2 account event for unknown account is ignored | `{"status":200,"json":{"received":true,"ignored":"account"}}` |
| pass | Connected account & v2 webhook | SC8 thin v2 account event on accounts endpoint re-reads Stripe and restores ready=1 | `{"webhook":{"status":200,"json":{"received":true}},"ready":1}` |
| pass | Reset guard | SR1 reset is refused once the account has a sale (409 seller_in_use) | `[409,"seller_in_use"]` |
| pass | Reset guard | SR2 reset succeeds when the selling account has no sales | `{"status":200,"dropped":{"stripe_account":null,"stripe_country":null}}` |
| pass | Safety lock | SL1 takeover pattern pauses dashboard access with 409 safety_check | `[409,"safety_check"]` |
| pass | Safety lock | SL2 pending safety_checks row created and "Was this you?" mail queued | `{"check":{"id":"sc_f3b4a79ab86449959db6","status":"pending"}}` |
| pass | Safety lock | SL3 answering "no" locks selling_locked_at | `{"status":200,"locked_at":1798283003654}` |
| pass | Safety lock | SL4 locked creator cannot open Express Dashboard (403 selling_locked) | `[403,"selling_locked"]` |
| pass | Safety lock | SL5 sales keep flowing while the way into the selling account is locked | `{"order":"ord_gjq62ijqenfawj2vufwu","paid":true}` |
| pass | Safety lock | SL6 admin sellers list shows the locked creator | `200` |
| pass | Safety lock | SL7 admin can refresh the selling account from Stripe | `{"ok":true,"status":{"ready":true,"requirements_due":false,"closed":false,"rejected":false}}` |
| pass | Safety lock | SL8 admin unlock clears selling_locked_at and marks safety check unlocked | `{"unlock":200,"sc":{"status":"unlocked"}}` |
| pass | Safety lock | SL9 unlocked creator can open Express Dashboard again | `200` |
| pass | Safety lock | SL10 second creator hits safety_check | `[409,"safety_check"]` |
| pass | Safety lock | SL11 answering "yes" with fresh MFA marks check yes and clears the wait | `[200,{"status":"yes"}]` |

### 05-jam-prizes

Official Game Jam hand-paid USD cash prizes: unlicensed claiming, W-9 / W-8BEN payee validation, sanctions check, withholding modes, start/release/paid/returned lifecycle, duplicate reference refusal, winner printable statement, annual CSV export.

| Result | Area | Case | Evidence read back from the platform or from Stripe |
| --- | --- | --- | --- |
| pass | US winner (W-9) | JP1 unlicensed winner with no selling account claims $100 cash prize -> checking / payee_details_required | `[200,{"ok":true,"award_id":"jaw_pt_0ae930f0ce80","status":"checking","reason":"payee_details_required"}]` |
| pass | US winner (W-9) | JP2 company legal name is refused (409 company_legal_name) | `[409,"company_legal_name"]` |
| pass | US winner (W-9) | JP3 unscreened payee is refused (400) | `[400,"bad_request"]` |
| pass | US winner (W-9) | JP4 wrong tax form for US (W-8BEN) is refused (400 tax_form) | `[400,"tax_form"]` |
| pass | US winner (W-9) | JP5 sanctioned country (IR) is refused (409 prize_country_closed) | `[409,"prize_country_closed"]` |
| pass | US winner (W-9) | JP6 valid US W-9 payee saved | `[200,"W-9"]` |
| pass | US winner (W-9) | JP7 starting payment creates paying USD row ($100.00 gross, $0.00 withheld, $100.00 net) | `{"status":"paying","currency":"USD","gross":10000,"net":10000}` |
| pass | US winner (W-9) | JP8 starting a second live payment is refused (409 prize_payment_exists) | `[409,"prize_payment_exists"]` |
| pass | US winner (W-9) | JP9 releasing payment (nothing sent) closes it as released | `[200,"released"]` |
| pass | US winner (W-9) | JP10 wrong USD amount is refused (409 prize_amount_mismatch) | `[409,"prize_amount_mismatch"]` |
| pass | US winner (W-9) | JP11 marking paid records transaction id and fulfills the award | `{"status":"paid","award":{"status":"fulfilled","fulfilled_at":1798280903486}}` |
| pass | US winner (W-9) | JP12 winner printable prize record contains amount + ref and no vendor names | `200` |
| pass | US winner (W-9) | JP13 returned payment marks payment returned and moves award back to checking | `{"pay":"returned","award":"checking"}` |
| pass | Non-US winner (W-8BEN) & withholding | JP14 valid GB W-8BEN payee saved with 10% treaty rate | `[200,10]` |
| pass | Non-US winner (W-8BEN) & withholding | JP15 with jam_prize_withholding=unset, paying a W-8BEN winner is refused | `[409,"award_not_payable"]` |
| pass | Non-US winner (W-8BEN) & withholding | JP16 with us_source + 10% treaty, withheld is $10.00 (1000¢) and net is $90.00 (9000¢) | `{"withheld":1000,"net":9000,"basis":"us_source_treaty"}` |
| pass | Non-US winner (W-8BEN) & withholding | JP17 reusing a transaction id on another prize is refused (409 prize_ref_used) | `[409,"prize_ref_used"]` |
| pass | Non-US winner (W-8BEN) & withholding | JP18 paying GB winner with unique ref succeeds | `[200,"paid"]` |
| pass | Non-US winner (W-8BEN) & withholding | JP19 admin prizes queue lists both awards | `200` |
| pass | Non-US winner (W-8BEN) & withholding | JP20 annual prizes CSV includes paid/returned USD rows and transaction refs | `[200,"payment,award,event,game,account,legal name,country,tax form,tax form reference,paid on,currency,gross,withheld,net,with"]` |

### 10-purchase-kinds

Gifts, sale prices, minimum paid price, coupons, single-use keys, bundles, Open Implementation (5%), paid build skills (5%), duplicate refunds on connected accounts, and creator licenses on the platform account.

| Result | Area | Case | Evidence read back from the platform or from Stripe |
| --- | --- | --- | --- |
| pass | Setup | creator has a ready selling account from the pool | `{"account":"acct_1UpOPJFIq2zJl3Ii","country":"US","ready":true}` |
| pass | Gift | GF0 the payer and recipients become friends |  |
| pass | Gift | GF1 a gift to someone who is not a friend is refused (403 not_friends) | `[403,"not_friends"]` |
| pass | Gift | GF1b the creator cannot gift their own game | `[403,"not_friends"]` |
| pass | Gift | GF1c a gift without consent is refused | `[400,"consent_required"]` |
| pass | Gift | GF2 gift order: $4.99 at 10% (fee 50¢, creator 449¢) on connected account | `{"status":200,"amount":499,"split":[50,449],"account":"acct_1UpOPJFIq2zJl3Ii"}` |
| pass | Gift | GF3 paid: purchase is the friend's (user_id = recipient, gifted_by = payer) in USD on connected account | `{"charged":499,"fee":50,"creator":449,"bps":1000,"currency":"usd","account":"acct_1UpOPJFIq2zJl3Ii","paid":true}` |
| pass | Gift | GF3 the friend owns the game, the payer does not |  |
| pass | Gift | GF3 both sides notified (gift_received, gift_sent) | `["gift_received","gift_sent"]` |
| pass | Gift | GF3 payer can still buy the game for themselves | `ord_i69st4siujzt5n8d8zdx` |
| pass | Gift | GF4 friend cannot refund a gift (409 gift_non_refundable) | `[409,"gift_non_refundable"]` |
| pass | Gift | GF4 payer cannot refund a gift either | `[404,"not_found"]` |
| pass | Gift | GF4 admin refund refuses a gift (409 gift_non_refundable); nothing refunded | `[409,"gift_non_refundable"]` |
| pass | Gift | GF5 gifting a friend who owns the game is refused (409 already_owned) | `[409,"already_owned"]` |
| pass | Gift | GF6 two friends pay for same gift: first granted, second refunded in full on connected account (duplicate) | `{"first":{"net":179},"second":{"status":"refunded","net":0},"stripe":[[199,"succeeded","duplicate"]]}` |
| pass | Gift | GF7 a gift refunded on the connected account ends access and returns the application fee | `{"stripe":"succeeded","sale":"refunded","fee_refunded":50}` |
| pass | Sale price | SP1 a sale price below sale_price_min_cents (99¢) is refused | `[400,"A sale price must be at least 99 cents (USD)."]` |
| pass | Sale price | SP2 a sale taking less than 10% off ($25.00 to $24.00) is refused | `[400,"A sale must take at least 10% off the regular price of 2500 cents: 2250 cents or less."]` |
| pass | Sale price | SP3 game D ($25.00) put on sale at $14.99 for 2 days | `[200,{"sale_price_cents":1499,"sale_ends_at":1798453869159}]` |
| pass | Sale price | SP4 order charges sale price: list 2500, amount 1499, fee 150¢, creator 1349¢ | `{"list":2500,"amount":1499,"split":[150,1349]}` |
| pass | Sale price | SP5 paid at sale price 1499 with commission on the sale price | `{"charged":1499,"fee":150,"creator":1349,"bps":1000,"currency":"usd","account":"acct_1UpOPJFIq2zJl3Ii"}` |
| pass | Sale price | SP6 gift during sale is charged sale price (1499) and split on it | `{"charged":1499,"fee":150,"creator":1349,"bps":1000,"currency":"usd","account":"acct_1UpOPJFIq2zJl3Ii"}` |
| pass | Sale price | SP7 game price below game_price_min_cents (199¢) is refused | `[400,"A paid game must cost between 199 and 9999 cents (USD). Use 0 for a free game."]` |
| pass | Sale price | SP8 A/B min_paid_price_cents 500: $1.99 and $4.99 refused (409 price_below_minimum) | `[409,"price_below_minimum",409,"price_below_minimum"]` |
| pass | Sale price | SP8 put back to 99¢: $1.99 game is sold again | `199` |
| pass | Coupon | CP1 single-use 20% code created for game C ($19.99) | `[200,null]` |
| pass | Coupon | CP2 order: list 1999, amount 1599, creator discount 400, fee 160¢, creator 1439¢ | `{"amount":1599,"split":[160,1439]}` |
| pass | Coupon | CP3 paid: creator-funded discount lowers the sale; single use counted once | `{"charged":1599,"fee":160,"creator":1439,"bps":1000,"currency":"usd","account":"acct_1UpOPJFIq2zJl3Ii"}` |
| pass | Coupon | CP4 single use: second buyer refused (404 bad_code) | `{"error":"bad_code","status":404,"text":"{\"error\":\"That code does not work for this game. It may have run out or ended.\",\"code\":\"bad_code\",\"key\":\"coupons.code_does_work_game\",\"params\":{}}"}` |
| pass | Coupon | CP5 code for game C refused on game D (404 bad_code) |  |
| pass | Coupon | CP6 expired code refused (404 bad_code) |  |
| pass | Coupon | CP7 switched-off code refused (404 bad_code) |  |
| pass | Coupon | CP8 each account uses a code once (even after refunding) | `{"refund":200,"again":{"error":"used","status":409,"text":"{\"error\":\"You already used this code.\",\"code\":\"used\",\"key\":\"coupons.already_used_code\",\"params\":{}}"}}` |
| pass | Coupon | CP9 a 90% code below min_paid_price_cents clamps to 99¢ | `{"amount":99,"floor":99}` |
| pass | Coupon | CP10 code and sale do not stack (buyer pays lower $14.99) | `{"amount":1499}` |
| pass | Keys | KY1 batch of 3 single-use keys made for game F | `[200,3]` |
| pass | Keys | KY2 key grants game at $0 with provider key, no order, nothing at Stripe |  |
| pass | Keys | KY3 used key refused (404 bad_code) |  |
| pass | Keys | KY4 key for owned game refused and stays unused |  |
| pass | Keys | KY5 creator cannot redeem own game key |  |
| pass | Keys | KY6 key purchase is not refundable |  |
| pass | Keys | KY7 two accounts redeeming same key at once: exactly one succeeds | `[[200,null],[404,"bad_code"]]` |
| pass | Bundle | BD1 creator groups two $19.99 games into a bundle at 20% off | `[200,null]` |
| not testable | Bundle | BD0 one payment for a whole bundle does not exist: each game is bought on its own with complete-the-set pricing. |  |
| pass | Bundle | BD2 player owning X by key pays 1599 for Y (fee 160¢, creator 1439¢) | `{"amount":1599,"split":[160,1439]}` |
| pass | Bundle | BD3 paid: bundle sale recorded in USD on creator B account | `{"charged":1599,"fee":160,"creator":1439,"bps":1000,"currency":"usd","account":"acct_1UqoyNFAdssDpi4H"}` |
| pass | Bundle | BD4 recently bought (still refundable) X does not unlock bundle discount yet |  |
| pass | Bundle | BD5 bundle purchase refunded on its own: Stripe refunds 1599, X kept |  |
| pass | Open Implementation | OI1 game A marked Open Implementation (free skill) | `[200,{"open_implementation":1,"skill_price_cents":0}]` |
| pass | Open Implementation | OI2 order placed at Open Implementation rate: 5% (500 bps), fee 25¢, creator 474¢ | `{"bps":500,"split":[25,474]}` |
| pass | Open Implementation | OI3 paid at 5% | `{"charged":499,"fee":25,"creator":474,"bps":500,"currency":"usd","account":"acct_1UpOPJFIq2zJl3Ii"}` |
| pass | Open Implementation | OI4 gift of Open Implementation game is at 5% too | `{"charged":499,"fee":25,"creator":474,"bps":500,"currency":"usd","account":"acct_1UpOPJFIq2zJl3Ii"}` |
| pass | Open Implementation | OI5 turned off: next order back at 10%, earlier order keeps 5% |  |
| pass | Build skill | SK1 game E's build skill priced at $2.99 | `[200,null,{"open_implementation":1,"skill_price_cents":299}]` |
| pass | Build skill | SK2 skill order: 299¢ at 5% (fee 15¢, creator 284¢) on connected account | `{"amount":299,"bps":500,"split":[15,284]}` |
| pass | Build skill | SK3 paid session delivered five times at once: one skill_purchases row in USD on connected account, nothing refunded | `{"rows":1,"sale":{"charged":299,"fee":15,"creator":284,"bps":500,"currency":"usd","account":"acct_1UpOPJFIq2zJl3Ii"}}` |
| pass | Build skill | SK4 buying skill again refused (409 already) |  |
| pass | Build skill | SK5 second skill checkout paid: refunded in full on connected account (duplicate) |  |
| pass | Build skill | SK6 build skill not refundable by buyer |  |
| pass | Build skill | SK7 build skill not refundable by admin |  |
| pass | Build skill | SK8 creator cannot buy own skill |  |
| pass | Duplicate payment | DP1 two open checkouts for same game (1999 and 1599) |  |
| pass | Duplicate payment | DP2 second payment refunded in full on connected account (duplicate), code use not counted |  |
| pass | Creator license | LC1 two license checkouts opened on platform account (no stripe_account, 100% platform): lifetime $50 and term $10 | `[[5000,10000,null],[1000,10000,null]]` |
| pass | Creator license | LC2 lifetime license ($50) delivered five times at once: granted once, nothing refunded |  |
| pass | Creator license | LC3 term checkout paid afterwards refunded in full on platform account (duplicate) |  |
| pass | Creator license | LC4 licensed account cannot buy another term license (409 already) |  |
| pass | Creator license | LC5 buyer refund route refuses a license |  |
| pass | Stripe events | no Stripe event of this run is left unprocessed or in error | `[]` |

### 12-risk-model

Creator risk model on Connect + USD: sale charges job, off/shadow/flag modes, L2/L3 escalation pausing new sales (409 selling_paused), appeals, reviewer pause/resume, card-only ban list feeding closed_relink_soft, sale facts, fraud refunds, platform guard.

| Result | Area | Case | Evidence read back from the platform or from Stripe |
| --- | --- | --- | --- |
| pass | Link (strong) | RQ1 a sale puts its creator in the risk queue | `[{"cause":"sale"}]` |
| pass | Link (strong) | RL0 sale charges job records creator's own card and each sale's card (3 visa match, mastercard differs) | `{"own_cards":1}` |
| pass | Link (strong) | RM1 A/B risk_model_enabled off: queue is not drained and no signal is raised |  |
| pass | Link (strong) | RL1 flag mode: linked_strong raised (strong, LINK) with no earnings hold | `["linked_strong/strong/active"]` |
| pass | Link (strong) | RL2 one strong attribution signal and no behaviour: L2 Review, new sales NOT paused | `{"level":2,"index":35}` |
| pass | Link (strong) | RL3 risk index for one strong family is 35 | `35` |
| pass | Link (strong) | RL4 L2 review deadline is 120 business hours |  |
| pass | Link (strong) | RL5 creator is told nothing below L3 | `{"paused":false,"reason":null,"until":null,"appeal":null}` |
| pass | Link (strong) | RL8 clearing the signal prevents raising a new episode on the same evidence |  |
| pass | Behaviour (red line) | RV1 value_transfer (strong, MOVE, red line) raised for $300 across 2 payers who never play |  |
| pass | Behaviour (red line) | RV2 behaviour alone never restricts: L2, new sales NOT paused |  |
| pass | Behaviour (red line) | RV3 red-line L2 due within 24 business hours |  |
| pass | Behaviour (red line) | RV4 strong behaviour + strong attribution: L3 Restricted |  |
| pass | Behaviour (red line) | RV4b at L3 new sales are PAUSED (buyer checkout returns 409 not_for_sale) | `{"error":"not_for_sale","status":409,"text":"{\"error\":\"This game is not for sale right now.\",\"code\":\"not_for_sale\",\"key\":\"api.not_for_sale\",\"params\":{}}"}` |
| pass | Behaviour (red line) | RV5 creator sees pause reason "connected" and review deadline, never the internal check name | `{"paused":true,"reason":"connected","until":1798502400000,"appeal":null}` |
| pass | Behaviour (red line) | RV6 two strong families: risk index 70 | `70` |
| pass | Behaviour (red line) | RA1 appeal acknowledged with 120 business hour target | `{"id":"ap_22a09c9c4087488e96a3","due":1798848000000}` |
| pass | Behaviour (red line) | RA2 second appeal while one is open refused (409) |  |
| pass | Behaviour (red line) | RA3 appeal overturned: signals cleared, pause lifted, sales open again |  |
| pass | Reviewer pause | RP1 reviewer pause puts case at L3 and blocks new sales (409 not_for_sale) | `{"error":"not_for_sale","status":409,"text":"{\"error\":\"This game is not for sale right now.\",\"code\":\"not_for_sale\",\"key\":\"api.not_for_sale\",\"params\":{}}"}` |
| pass | Reviewer pause | RP2 A/B risk_review_sla_hours_l3 72 vs 8 |  |
| pass | Reviewer pause | RA4 A/B risk_review_sla_hours_appeal 4 |  |
| pass | Reviewer pause | RP3 resumed: back to L0, not paused, sales open |  |
| pass | Card ban & relink | RF1 minors finding suspends account, sets L4, bans card only (no recipient/identity) | `{"user":"suspended","bans":[{"kind":"card","value":"dcvxBo3NudyL5t4g"}]}` |
| pass | Card ban & relink | RF2 another creator paying with a banned card gets closed_relink_soft | `["closed_relink_soft/strong"]` |
| pass | Sale facts | RF3 buyer on creator network flagged same_network | `["same_network"]` |
| pass | Sale facts | RF4 Stripe elevated-risk test card rated elevated by sale charges job | `elevated` |
| pass | Sale facts | RF6 card testing (4 distinct cards in 24h) flags card_testing on all 4 sales | `["[\"card_testing\"]","[\"card_testing\"]","[\"card_testing\"]","[\"card_testing\"]"]` |
| pass | Sale facts | RF9 checkout refuses creator buying or gifting their own game |  |
| pass | Sale facts | RF10 refund as fraud on connected account: reason fraudulent, marked fraud_refund |  |
| pass | Platform guard | RG1 daily pass writes platform guard ratio | `{"level":"alert","last30":{"payments":83,"reported":8,"ratio":9.64,"failed":0,"failedShare":0}}` |
| pass | Platform guard | RG3 warn/alert thresholds move level ok -> warn -> alert | `["ok","warn","alert"]` |

### 13-scheduled-jobs

Cron lanes (minute, money, AI/risk, analytics, daily), Stripe event inbox retry and dead letter on connected accounts, scheduled commission change, and expired gift requests.

| Result | Area | Case | Evidence read back from the platform or from Stripe |
| --- | --- | --- | --- |
| pass | Cron lines | CR1 the every-minute line runs playing, pipeline reconcile and jam translations, and no money/AI/daily job | `["jam translations","pipeline reconcile","playing"]` |
| pass | Cron lines | CR2 the ten-minute money line (Lane A) runs every Connect money job: stripe events, sale charges, takedown awards, removal refunds, refund notices, commission change, email outbox, push outbox; none of Lane B/C/daily | `{"ran":["commission change","email outbox","push outbox","refund notices","removal refunds","sale charges","stripe events","takedown awards"]}` |
| pass | Cron lines | CR2b the ten-minute AI/risk line (Lane B) runs risk model, sale risk retry, jams, copyright restores, ai triage, admin queues; none of Lane A/C/daily | `{"ran":["admin queues","ai triage","copyright restores","jams","risk model","sale risk retry"]}` |
| pass | Cron lines | CR2c the analytics line (Lane C) runs engagement, trending, picks, challenges, rollout, mature, debug sessions, identity index, ad conversions; none of Lane A/B/daily | `{"ran":["ad conversions","challenges","debug sessions","engagement","identity index","mature","picks","rollout","trending"]}` |
| pass | Stripe events retry | SE1 a stored Stripe event left unprocessed (charge.refunded) is fetched from Stripe (on its connected account) and reprocessed without duplicating refund rows | `{"event":"evt_3UqsSWFJ8kIPI5RC0vEiHHhI","account":"acct_1UqoyUFJ8kIPI5RC","row":{"processed_at":1798282099431,"attempts":1,"error":null,"failed_at":null},"refunds":[1,1],"sale":"refunded"}` |
| pass | Stripe events retry | SE2 an event Stripe cannot return (404) is counted as a failed attempt with its error kept | `{"attempts":7,"error":"The payment service could not complete this request. Try again."}` |
| pass | Stripe events retry | SE3 at the eighth failure (STRIPE_EVENT_ATTEMPTS) the event is given up (failed_at set) and left alone | `{"attempts":[8,8],"failed_at":true}` |
| pass | Commission change | CC0 the admin route refuses a change dated in the past (at least 30 days' notice) | `[400,"bad_request"]` |
| pass | Commission change | CC1 once the date has come, a new order already locks the new rate (20% = 2000 bps) before the job runs | `2000` |
| pass | Commission change | CC2 the ten-minute run's "commission change" job makes the new rates current (20, 10, 20) and clears the date | `{"platform_fee_percent":20,"platform_fee_open_percent":10,"skill_fee_percent":20,"commission_change_on":""}` |
| pass | Commission change | CC3 the order paid: 499¢ split at the locked 20% (fee 100¢, creator 399¢) | `{"bps":2000,"fee":100,"net":399,"currency":"usd"}` |
| pass | Commission change | CC4 settings put back: a new order locks the default 10% (1000 bps) again | `1000` |
| pass | Gift requests | GR1 a player asks a friend for a game as a gift (pending) | `[200,{"ok":true,"request":"gfr_grdr2e8widvvbz5f","already":false}]` |
| pass | Gift requests | GR2 the daily line closes a request past its expiry (status closed, answered) | `{"status":"closed","answered_at":1798282336125}` |
| pass | Gift requests | CR3 the daily line runs the daily jobs (admin alerts, cleanup, fingerprints, idle previews, old versions, removed game data, old feedback, old chat, risk daily, live patrol, gift requests, trials) and does not re-run Lane A/B ten-minute jobs | `{"ran":["admin alerts","cleanup","fingerprints","gift requests","idle previews","live patrol","old chat","old feedback","old versions","removed game data","risk daily","trials"]}` |

### 14-load-purchases

Concurrent direct-charge purchases with duplicate webhook deliveries, metered under Stripe rate limits; verifies single USD purchase row per order, split integrity, stripe_account, and zero 5xx.

| Result | Area | Case | Evidence read back from the platform or from Stripe |
| --- | --- | --- | --- |
| pass | Setup | creator has a ready selling account from the pool | `{"account":"acct_1UpOPJFIq2zJl3Ii","country":"US","ready":true}` |
| pass | Load | LD1 30 purchases started at once: every order paid on the connected account and recorded | `{"paid":30,"recorded":30,"failed":[]}` |
| pass | Load | LD2 each paid order granted exactly once (one USD purchase row matching order split and stripe_account; half delivered three times) | `{"bad":[],"checked":30}` |
| pass | Load | LD3 no platform 5xx on the buy route, the pay webhook or the repeated deliveries | `[]` |
| pass | Load | LD4 Stripe's own events for these payments are processed without an error | `{"n":0}` |

<!-- results:end -->

## Earlier rounds (legacy GBP + Wise archive)

Prior sandbox runs from the GBP + Wise + `gcp-staging` era (2026-11-18 through 2026-12-20, including `11-stripe-payout`,
Wise cash matching, and earlier Waves 0–2 / review runs) remain archived in full in `docs/stripe-sandbox-test-results.md`
on `main` and on the `backup/wise-gbp-payouts-self-managed-tax` branch.

# HearthCade Sandbox vs. Live Divergence Manifest

This document is the canonical architectural reference defining **what must stay 1:1 equivalent between Live (`main`) and Sandbox (`sandbox`)**, **what intentionally diverges and why**, **the two-tier external service & cost policy**, and **the file ownership and `main` <-> `sandbox` sync protocol**.

> **Standing rule:** `main` stays strictly **clean Live** (`wrangler.jsonc`, `assistant/wrangler.jsonc`, production resources, zero sandbox runtime behavior). Never merge `sandbox`-only infrastructure or feature-branch payment deltas onto `main` without an explicit owner decision.

---

## 1. Core Goal

HearthCade maintains two complementary environments serving distinct verification needs:

| Dimension | **Live (`main`)** | **Sandbox (`sandbox`)** |
| --- | --- | --- |
| **Primary Purpose** | Serve real players, individual creators, and admins with real payments and real communications. | Mirror Live's core business logic while giving AI agents and engineers fast, repeatable, non-browser programmatic verification (`/__sandbox/*`, `/t/*`, `npm run smoke:sandbox`, `npm run e2e:sandbox`, `bash paytest/run.sh`). |
| **Verification Style** | Real-world end-to-end checks (including real browser verification when needed). | Programmatic API, webhook, fault-injection, cron-lane, and Stripe Test Mode automation with deterministic assertions and zero-residue teardown — plus admin-only manual browser access via Cloudflare Access SSO. |
| **Blast Radius** | Production money, emails, user accounts, search indexing. | 100% disjoint Workers, domains, D1/R2/KV, rate-limit namespaces, and test-mode Stripe keys. Zero live side effects, zero public indexing, zero real money. |

---

## 2. Live-Equivalent Matrix (What MUST Match `main`)

Sandbox exists to prove Live behavior. Every core product domain below MUST remain behaviorally identical between `sandbox` and `main` (modulo explicitly tracked feature-branch deltas in Section 3.4):

| Domain | Required 1:1 Invariants |
| --- | --- |
| **3-Site Split & Routing** | Play, Creator, and Admin origins (`src/sites.ts`), canonical `308` redirects, Admin anti-discovery (`404` on `/api/admin/*` from Play/Creator), strict `ADMIN_ALLOWED_API`, and Play <-> Creator `/api/auth/handoff`. |
| **Gameplay & Store** | Dynamic Worker game hosting (`LOADER`, `src/game-host.ts`), `GameOutbound` SSRF/platform-host protection, all 8 SQLite Durable Objects (`GameRoom`, `Pipeline`, `Matchmaker`, `SharedMatch`, `BotFleet`, `PlayClock`, `GameTally`, `SocialHub`), library, saves, leaderboards, achievements, clips, playlists/collections, bundles, wishlist, gifts, and coupons. |
| **Creator Console & Collaboration** | Free-for-all Console/Workbench/MCP/free-game publishing, Creator License gates for paid monetization (`src/license.ts`, `src/release-gate.ts`), per-project team permissions (`NEEDS` in `src/collab-core.ts`), branches, change requests, and individual-only creator declarations. |
| **Commerce, Refunds, Risk & Takedowns** | Order creation, checkout state transitions, webhook idempotency (`stripe_events`), refund rules & commission reversals, dispute handling, creator risk scoring (`src/risk.ts`), violation categories (`VIOLATIONS` in `src/takedown.ts`), and `withdrawWrongFinding` / `undoTakedown`. |
| **Game Jams & Prizes** | Free-only jam entries until voting ends, showcase festivals, independent judges, result freezing, prize licensing/promos/cash awards (`src/jams.js`, `src/jam-prizes.ts`, `src/prize-payments.ts`). |
| **D1 Schema & Migrations** | Shared sequential `migrations/` directory checked fail-closed by `scripts/check-migrations.mjs` prior to every deploy (noting active feature-branch migrations explicitly in Section 3.4). |
| **Security & Isolation Invariants** | CSP, `X-Frame-Options`, HSTS, COOP/COEP/CORP, strict CSRF `Origin` + `Sec-Fetch-Site` enforcement (especially Admin), OAuth 2.1 DCR anti-mixup, WebAuthn `rpId` scoping, and host-only cookies where required. |
| **Build-Time Production Purity (DCE)** | Every sandbox runtime hook lives strictly inside inline `if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox')`. `npm run sandbox:verify-dce` MUST verify **0** sandbox/mock/paytest symbols survive in production bundles (`wrangler.jsonc` and `assistant/wrangler.jsonc`). |

---

## 3. Intentional Sandbox Divergences (What Differs & WHY)

### 3.1 Disjoint Cloudflare Infrastructure, Hosts, Cookies & Indexing

| Surface | Live (`wrangler.jsonc`) | Sandbox (`wrangler.sandbox.jsonc`) | Why It Diverges |
| --- | --- | --- | --- |
| **Workers** | `game-creator-platform`, `hearthcade-assistant`, `hearthcade-compute` | `game-creator-platform-sandbox`, `hearthcade-assistant-sandbox`, `hearthcade-compute-sandbox` | Standalone configs (`wrangler.sandbox.jsonc`, `assistant/wrangler.sandbox.jsonc`, `compute/wrangler.sandbox.jsonc`) prevent Wrangler `--env` mistakes from ever hitting production. |
| **Workers Builds Branch** | `main` ONLY | `sandbox` ONLY (`previews_enabled: false`) | Branch-decoupled deploys guarantee `sandbox` pushes can never deploy to Live and `main` stays clean Live. |
| **Hosts (Zero-ACM)** | `hearthcade.com`, `creator.hearthcade.com`, `admin.hearthcade.com`, `*.hearthcade.app` | `sandbox.hearthcade.com`, `creator-sandbox.hearthcade.com`, `admin-sandbox.hearthcade.com`, `*--sandbox.hearthcade.app/*` (`GAME_HOST_SUFFIX="--sandbox"`) | Single-level subdomains covered by Cloudflare Universal SSL ($0 ACM); `*--sandbox.hearthcade.app/*` outranks production's wildcard route. |
| **Storage & Rate Limits** | `gcp-db`, `gcp-games`, `gcp-oauth`, RL `4201`–`4205` | `gcp-sandbox-db`, `gcp-sandbox-games`, `gcp-sandbox-oauth`, RL `6201`–`6205` | Complete stateful isolation; identical rate-limit quotas and periods with zero cross-environment interference. |
| **Session Cookie Scope** | `.hearthcade.com` (`__Secure-gcp_session`) for Play/Creator; host-only `__Host-gcp_admin` for Admin | Host-only `__Host-gcp_session` and `__Host-gcp_admin` (`rootDomain = null`); ignores parent `__Secure-gcp_session` | Prevents a signed-in production `.hearthcade.com` browser cookie from shadowing Sandbox sessions. |
| **Anti-Indexing Red Lines** | Public SEO, sitemap, GSC verification | Forced `X-Robots-Tag: noindex, nofollow`, `<meta name="robots" content="noindex, nofollow">`, `Disallow: /` `robots.txt`, `404` on `/sitemap.xml` and `/google*.html` | Prevents search engines from ever indexing Sandbox URLs. |
| **Programmatic Control & Paytest** | Stripped by build-time DCE (`__HC_STAGE__="production"`) | `/__sandbox/*` (token-gated control plane: health, D1 mock inboxes, stateful + `X-Sandbox-Fault` injection, sync cron trigger, `/__sandbox/state` reset) and `/t/*` (`PAYTEST_KEY`-gated Connect+USD paytest harness) | Enables fast, deterministic non-browser AI & CI verification without touching production code paths. |
| **Outbound Game Fetches** | Public internet allowed per manifest `network.connect` (minus platform/private blocks) | External outbound fetches from `GameOutbound` blocked (`403 outbound_blocked`); platform runtime callbacks still allowed | Prevents untrusted test games in Sandbox from calling external paid or public endpoints. |

### 3.2 Two-Layer Admin-Only Entry & Cloudflare Access SSO Login Replacement

Sandbox is strictly closed to the public and open only to allowlisted administrators and automated test runners:

1. **Layer 1 — Cloudflare Access Edge Policy**: All Sandbox custom domains sit behind Cloudflare Zero Trust Access (`CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD`), allowing only explicitly allowlisted human admin emails (`SANDBOX_ADMIN_EMAILS`) and the automated CI/agent Service Token (`CF_ACCESS_SERVICE_CLIENT_ID`).
2. **Layer 2 — Worker RS256 JWKS Defense-in-Depth (`src/sandbox/access.ts` `enforceSandboxEntryGate`)**: Even if a request reached the Worker directly, anonymous requests fail closed with `403 sandbox_admin_only` (except `/robots.txt`, `/sitemap.xml`, Stripe & GameJury HMAC-verified webhooks `/webhooks/stripe`, `/api/stripe/webhook`, `/api/v1/stripe/webhook`, `/webhooks/gamejury`, `/api/webhooks/gamejury`, `/api/v1/webhooks/gamejury`, RFC 8693 HS256 token exchange `POST /oauth/norulo`, Bearer-authenticated `POST /mcp`, token-gated `/__sandbox/*` & `/t/*`, and requests presenting valid `SANDBOX_CONTROL_TOKEN`, `PAYTEST_KEY`, verified Cloudflare Access RS256 JWT, or verified non-login `__Host-gcp_admin` session). Raw `cf-access-authenticated-user-email` headers are **never** trusted without cryptographic RS256 JWT verification.
3. **Cloudflare Access JWT Replaces App Login Inside Sandbox (`src/auth.ts` + `src/sandbox/access.ts`)**:
   - **Why:** `send_email` is intentionally unbound in Sandbox so real emails can never leave the Worker, which would otherwise block human admins from completing passwordless email-OTP app login on `/login`.
   - **Per-Request Memoization:** `verifyCfAccessJwt()` memoizes its `Promise<CfAccessVerifyResult>` per `Request` via a `WeakMap` so `enforceSandboxEntryGate`, `userFromRequest`, and downstream MFA checks verify RS256 JWKS only **once** per request.
   - **Strict Resolution Precedence:**
     1. **Precedence 1 (Explicit Session Cookie First):** If the request carries a valid active `__Host-gcp_session` / `__Host-gcp_admin` cookie, resolve and return that session user first. Synthetic test users (and manual impersonation cookies) behave 100% identically to Live and **never** inherit Access SSO MFA privileges.
     2. **Precedence 2 (Sandbox Human Admin Access JWT ONLY):** When no valid session cookie is present, `sandboxAccessUserFromRequest()` checks the verified Cloudflare Access JWT and auto-authenticates **ONLY when `access.ok && access.email`** (an allowlisted human admin email). It **NEVER** auto-logs in Service Token JWTs (`commonName` only, no `email`), keeping all automated `smoke:sandbox`, `e2e:sandbox`, and `paytest` unauthenticated/anonymous checks seeing `user = null`.
   - **Lazy Admin Provisioning & Step-Up Satisfaction:** On first access, an active `admin` user row (`id = 'u_sbx_access_' + sha256('sbx-access:' + email).slice(0, 14)`, `role = 'admin'`, `status = 'active'`, `creator = 1`, `creator_plan = 'lifetime'`, `totp_enabled_at = created_at`) is idempotently upserted (`INSERT OR IGNORE`) in D1. Requests authenticated via verified human Access SSO satisfy `requireUser`, `requireAdmin`, `requireMfa`, `requireConfirmed`, Admin `admin_strong_auth`, `/api/account` `confirmed_until`, `/authorize` consent confirmation, and `/api/norulo/session` cleanly without requiring a D1 `sessions` row. Visiting `GET /login` (without `?as=...`) redirects (`302`) directly to `/` (or `/console` on Creator, or safe `?next=`).
   - **Cleanup Compatibility:** `u_sbx_access_%` rows are excluded from default synthetic residue counting and `DELETE /__sandbox/state` (`npm run sandbox:reset`) so manual admin browsing never causes false positives in automated zero-residue checks (explicit purge via `user_ids` or `emails` remains supported).

### 3.3 Two-Tier Cost & External Service Policy

Sandbox separates external services into two clear tiers based on whether real backend quality can be faithfully substituted by deterministic mocks:

#### Tier A — Substitutable Services -> Always Mocked or Test-Mode (`$0` / Zero Real Side Effects)

Services whose contract is deterministic I/O or delivery are mocked in Sandbox (stored in strongly consistent D1 `settings` keys `_sbx_inbox:*` / `_sbx_fault:*` / `_sbx_partial:*`, zero migrations) or pointed at official free vendor sandboxes:

| Service | Sandbox Implementation | Why |
| --- | --- | --- |
| **Email (`send_email`)** | Binding physically omitted; `mockSandboxSendEmail` captures messages in `_sbx_inbox:email:*` (readable via `GET /__sandbox/inbox/email` and `/t/mail`). Supports `400/401/403/429/suppressed/500/503/timeout/partial` faults. | Prevents real outbound emails and lets automated suites read OTP codes / verification links instantaneously with zero mail-delivery flakiness. |
| **Stripe Payments & Connect** | Real Stripe **Test Mode** (`sk_test_*` / `rk_test_*`, `livemode: false`, 3 test webhook endpoints, pre-onboarded US individual test sellers in `PAYTEST_ACCOUNTS`) + fail-closed guards refusing `sk_live_*`/`rk_live_*` and `livemode: true` + optional `stripe` outbound fault injection. | Exercises real Stripe Checkout, direct charges, application fees, refunds, disputes, and Accounts v2 webhooks with $0 real money. |
| **Reddit Ads CAPI** | `mockSandboxPostReddit` captures event batches in `_sbx_inbox:ads:*` + supports bisection fault `400_bad_event` and HTTP error matrix. | Zero real ad spend or polluted campaign telemetry. |
| **Cloudflare Turnstile** | Test key + `mockSandboxTurnstileFetch` (still enforces missing-token `400 turnstile_required` and Cloudflare dummy fail/spent tokens). | Enables programmatic verification without human CAPTCHA interaction. |
| **Cloudflare Realtime TURN** | `mockSandboxTurnFetch` returns deterministic mock ICE servers + fault matrix. | Zero TURN bandwidth charges. |
| **Web Push (VAPID)** | `mockSandboxPushFetch` captures payloads in `_sbx_inbox:push:*` and returns `201` + fault matrix (`410` pruning, `partial`). | Prevents real push notifications to external browsers. |
| **Desktop Updater (GitHub Releases)** | `mockSandboxDesktopFetch` serves deterministic `9.9.9-sandbox` manifests + fault matrix. | Decouples Sandbox from external GitHub API rate limits. |
| **Norulo Workbench** | Default (`sandbox_real_norulo_enabled = false`): `mockSandboxNoruloSession` + `/__sandbox/norulo-bench.js` mock embed SDK + inbox `_sbx_inbox:norulo:*`. Opt-in (`sandbox_real_norulo_enabled = true` via `/__sandbox/real-norulo` or Admin Settings): calls real Norulo Sandbox (`https://sandbox-api.norulo.com/v1/bench/sessions`, fail-closed refusing prod `https://api.norulo.com`) and serves `/__sandbox/norulo-sdk-proxy.js`; explicit `norulo:*` faults always take precedence. `/oauth/norulo` runs real HS256 JWT verification with atomic D1 `jti` anti-replay (accepting both Sandbox issuer `https://sandbox-api.norulo.com` and test assertions) and supports Sandbox Access SSO admins (`_sbx_sso_wb:*`) with full `endWorkbenchIfUnused` / `stopWorkbench` revocation. | Zero upstream bench charges by default for CI/smoke/E2E, plus real Sandbox-to-Sandbox Workbench verification on demand. |
| **GameJury Review & CDR** | Standalone Web-standard REST adapter (`src/gamejury.ts`) & E2E harness (`scripts/e2e/gamejury-sandbox.mjs`) targeting GameJury Sandbox (`https://gamejury-console-sandbox.sanchai-a65.workers.dev`), plus zero-asset HMAC-SHA256 webhook receiver at `/webhooks/gamejury`, `/api/webhooks/gamejury`, and `/api/v1/webhooks/gamejury` (`X-Funnel-Signature: v1=<hex>` over `${ts}.${deliveryId}.${rawBody}`, `<=300s` replay window, `1 MiB` body cap, fail-closed `503` before body read when `GAMEJURY_WEBHOOK_SECRET` is unset). Not yet wired into `src/verify.ts` or Creator UI. | Enables deterministic Sandbox-to-Sandbox GameJury upload/CDR/review/L3/webhook contract verification without touching live moderation or incurring idle charges. |
| **Cloudflare API (`CF_API_TOKEN`)** | Physically omitted; `DEPLOY_DRIVER = "shared"` uses Worker Loader / R2 directly. | Makes it impossible for Sandbox to mutate Cloudflare Zones, DNS, or production Workers. |
| **Idle Background AI / Browser Crons** | `assistant/wrangler.sandbox.jsonc` has `triggers.crons = []` (no hourly doc rendering); platform `jam translations` and `ai triage` cron jobs skip cleanly with `{ skipped: "sandbox_zero_billing" }` unless an explicit `ai` fault test is active, and `dispatchScheduledCron` wraps all cron execution in `runInSandboxCronContext()` so real AI is **permanently blocked** for background crons even when `sandbox_real_ai_enabled = true`. | Eliminates uncontrolled background cron billing burn. |

#### Tier B — Non-Substitutable Services -> Cost-Controlled Real Evaluation Allowed (Opt-In)

Some capabilities — notably **real LLM response quality / tool-calling accuracy** (Cloudflare Workers AI models via Cloudflare AI Gateway) and **real headless browser / VM rendering evaluation** (Cloudflare Browser Rendering or local Playwright `VERIFIER_URL`) — cannot be fully evaluated by canned mocks when assessing model prompt quality, rendering regressions, or complex visual behavior.

**Policy:**
- **Workers AI via dedicated `hearthcade-sandbox` AI Gateway (LIVE-BOUND, Opt-In OFF by Default):**
  - Both `wrangler.sandbox.jsonc` and `assistant/wrangler.sandbox.jsonc` bind `ai` (`AI`) paired strictly with `AI_GATEWAY_ID: "hearthcade-sandbox"` (enforced by `scripts/sandbox-guard.mjs`, `scripts/sandbox-verify-dce.mjs`, `src/sandbox/guards.ts`, and `tests/sandbox-config.test.mjs`; any `ai` binding without a `-sandbox` gateway ID distinct from prod `hearthcade` fails closed).
  - Edge controls configured on `hearthcade-sandbox` AI Gateway: **`rate_limiting_limit: 15` / `60s` fixed window**, **`cache_ttl: 300s`** (Sandbox omits `skipCache: true` so identical probes hit edge cache), **`collect_logs: true`**, and **`authentication: true`** (pre-authenticated for Worker bindings; blocks unauthenticated external HTTP traffic).
  - **Runtime 4-Level Precedence (`src/sandbox/ai.ts`, 100% DCE-stripped from production):**
    1. **Explicit `ai:*` sandbox fault** (`X-Sandbox-Fault` or `/__sandbox/faults`) ALWAYS intercepts first (`provider = 'sandbox-mock'`, `cost_micro = 0`, 0 real calls) so `smoke:sandbox` and `e2e:sandbox` fault tests stay 100% green and `$0.00`.
    2. **Background Cron Hard-Block:** `assistant/wrangler.sandbox.jsonc` keeps `triggers.crons = []`, platform `jam translations` & `ai triage` skip cleanly, and `dispatchScheduledCron` runs inside `runInSandboxCronContext()` so scheduled crons **NEVER** call real Workers AI even when `sandbox_real_ai_enabled = true`.
    3. **Default `$0.00` Mock (`sandbox_real_ai_enabled = 'false'`):** `scripts/sandbox-seed.mjs` seeds `sandbox_real_ai_enabled = 'false'` and `sandbox_real_ai_daily_limit = '25'` (keeping `content_ai_daily = '0'`, `dup_ai_daily = '0'`, `open_impl_ai_daily = '0'`, `party_voice_enabled = 'false'`). While `sandbox_real_ai_enabled !== 'true'`, BOTH platform (`src/ai-gateway.ts`) and assistant (`assistant/src/agent.ts`) return deterministic `sandbox-mock` (`provider = 'sandbox-mock'`, `cost_micro = 0`, 0 calls to `env.AI.run`).
    4. **Opt-In Real AI (`sandbox_real_ai_enabled = 'true'`):** Requires `env.AI` + `-sandbox` `AI_GATEWAY_ID`, enforces the hard UTC-daily cap in D1 (`sandbox_real_ai_daily_limit`, default `25`, clamped `0`–`200`, failing closed with `sandbox_real_ai_cap_reached` before `env.AI.run`), routes strictly through `{ gateway: { id: env.AI_GATEWAY_ID } }` with **ZERO direct un-gatewayed fallback** on any gateway error, and logs real `provider = 'workers-ai'` & real `cost_micro` in `ai_calls`.
  - **How to Inspect & Toggle Opt-In Real AI (zero raw D1 SQL required):**
    - **Inspect status (`GET /__sandbox/health` or `GET /__sandbox/real-ai`):** exposes `ai_bound`, `ai_gateway_id`, `sandbox_real_ai_enabled`, `sandbox_real_ai_daily_limit`, and `sandbox_real_ai_used_today`.
    - **AI agents / ops scripts (requires `SANDBOX_CONTROL_TOKEN`):**
      ```sh
      # Enable opt-in real AI (e.g. cap 25/day)
      curl -sS -X POST https://sandbox.hearthcade.com/__sandbox/real-ai \
        -H "Authorization: Bearer $SANDBOX_CONTROL_TOKEN" \
        -H "Content-Type: application/json" \
        -d '{"enabled":true,"daily_limit":25}'

      # Run a bounded probe via /t/ai (requires PAYTEST_KEY) or Assistant API, then immediately turn OFF:
      curl -sS -X POST https://sandbox.hearthcade.com/__sandbox/real-ai \
        -H "Authorization: Bearer $SANDBOX_CONTROL_TOKEN" \
        -H "Content-Type: application/json" \
        -d '{"enabled":false}'
      ```
    - **Human admins (`admin-sandbox.hearthcade.com`):** toggle `sandbox_real_ai_enabled` (`true`/`false`) and `sandbox_real_ai_daily_limit` (`0`–`200`) via Admin Settings (`PUT /api/admin/settings`; stripped from production bundles by build-time DCE).
- **Browser Rendering (`browser` & `VERIFIER_URL` — Physically Omitted by Default):**
  - `browser` and `VERIFIER_URL` remain physically omitted in both Sandbox Wrangler configs (`browser_bound: false`), enforced by `scripts/sandbox-guard.mjs`, `scripts/sandbox-verify-dce.mjs`, and `src/sandbox/guards.ts`. `browserVerify()` (`src/verify.ts`) returns deterministic `$0.00` mocks.
  - For real browser / VM game verification, prefer zero-cloud-cost local Playwright (`npm run test:browser` in Chromium) first; if testing Cloudflare Browser Rendering specifically, temporarily opt in on an isolated evaluation session with strict per-run limits and zero cron invocations, then revert to the `$0.00` unbound default before finishing.

### 3.4 Active Feature-Branch Delta Currently on `sandbox`

`sandbox` carries the **Stripe Connect Accounts v2 Direct Charges + 100% USD** payment architecture (`migrations/0900_connect_usd.sql`, `docs/connect-usd.md`, `src/sellers.ts`, `src/platform-fees.ts`, `src/seller-countries.js`, Connect-adapted `paytest/`), converged with `main`'s Rust/Wasm compute worker (`compute/`, `crates/`, `cli/`) and SEO hardening (`e6510e38`). Pre-cutover GBP + Wise `main` (`e645d4cf`) is backed up on `backup/main-gbp-wise-2026-12-30` (earlier 2026-12-22 snapshot: `backup/wise-gbp-payouts-self-managed-tax`).

- **Never merge `sandbox` directly into `main`** or apply `migrations/0900_connect_usd.sql` to production `gcp-db` until the owner explicitly triggers Phase B live cutover (and sets `STRIPE_CONNECT_WEBHOOK_SECRET` / `STRIPE_ACCOUNTS_WEBHOOK_SECRET` + Connect-enabled `STRIPE_SECRET_KEY` on `game-creator-platform`).

---

## 4. File Ownership & `main` <-> `sandbox` Sync Protocol

### 4.1 File Ownership Inventory

#### A. Sandbox-Only Files & Directories (NEVER deploy to Live; keep out of Live feature promotions)

| Category | Exact Paths |
| --- | --- |
| **Standalone Sandbox Wrangler Configs** | `wrangler.sandbox.jsonc`, `assistant/wrangler.sandbox.jsonc`, `compute/wrangler.sandbox.jsonc` |
| **Sandbox Runtime Modules (`__HC_STAGE__ === 'sandbox'` DCE-isolated)** | `src/sandbox/access.ts`, `src/sandbox/ai.ts`, `src/sandbox/control.ts`, `src/sandbox/faults.ts`, `src/sandbox/guards.ts`, `src/sandbox/mocks.ts`, `src/sandbox/norulo.ts`, `src/sandbox/stage.ts` |
| **Migrated Connect+USD Paytest Harness (`/t/*`)** | `paytest/**` (`paytest/harness.ts`, `paytest/console.ts`, `paytest/index.ts`, `paytest/run.sh`, `paytest/deploy.sh`, `paytest/report.mjs`, `paytest/README.md`, `paytest/tsconfig.json`, `paytest/tests/**`) |
| **Sandbox Operational Scripts** | `scripts/sandbox-deploy.mjs`, `scripts/sandbox-guard.mjs`, `scripts/sandbox-reset.mjs`, `scripts/sandbox-seed.mjs`, `scripts/sandbox-verify-dce.mjs`, `scripts/smoke-sandbox.sh`, `scripts/e2e/sandbox-full.mjs`, `scripts/e2e/gamejury-sandbox.mjs` |
| **Sandbox Automated Test Suites** | `tests/sandbox-parity.test.mjs`, `tests/sandbox-config.test.mjs`, `tests/sandbox-smoke-unit.test.mjs`, `tests/sandbox-e2e-unit.test.mjs`, `tests/sandbox-browser.mjs`, `tests/sandbox-smoke/**`, `tests/sandbox-e2e/**` |
| **Sandbox Documentation** | `docs/sandbox.md`, `docs/sandbox-divergence.md`, `docs/stripe-sandbox-test-results.md` |

#### B. Shared Production Files Containing Compile-Time `__HC_STAGE__ === 'sandbox'` Hooks

Every production file below contains only strictly guarded `if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox')` blocks (100% stripped from production bundles by esbuild and verified by `npm run sandbox:verify-dce`):

- **Platform Worker (`src/`):** `src/index.ts`, `src/auth.ts`, `src/mfa.ts`, `src/routes/admin.ts`, `src/routes/api/auth.ts`, `src/routes/api/social.ts`, `src/routes/api/webhooks.ts`, `src/routes/social.ts`, `src/ads.ts`, `src/ai.ts`, `src/ai-gateway.ts`, `src/assistant.ts`, `src/deploy.ts`, `src/desktop.ts`, `src/mail.ts`, `src/norulo.ts`, `src/originality-check.ts`, `src/push.ts`, `src/seo.ts`, `src/stripe.ts`, `src/verify.ts`
- **Assistant Worker (`assistant/src/`):** `assistant/src/index.ts`, `assistant/src/agent.ts`

#### C. Live-Only Production Configs (NEVER modify for Sandbox work)

- `wrangler.jsonc` (`__HC_STAGE__ = "production"`, `gcp-db`, `gcp-games`, `gcp-oauth`, `hearthcade.com` routes, `send_email`, `hearthcade-assistant`, `hearthcade-compute`)
- `assistant/wrangler.jsonc` (`__HC_STAGE__ = "production"`, `hearthcade-assistant`)
- `compute/wrangler.jsonc` (`__HC_STAGE__ = "production"`, `hearthcade-compute`, `gcp-games`)

### 4.2 Sync Protocol: `main` -> `sandbox` (Bringing Live Changes into Sandbox)

Whenever Live (`main`) receives commits that must be reflected in Sandbox:

1. Create a working branch off `origin/sandbox` (never commit directly to `main`):
   ```sh
   git fetch origin
   git checkout -b sync/main-to-sandbox origin/sandbox
   ```
2. Merge or cherry-pick the Live commits from `origin/main` into the sync branch:
   - Prefer `git cherry-pick <sha>...` for targeted Live fixes while the Connect+USD delta (Section 3.4) is active, so GBP/Wise files (`src/wise.ts`, `src/payouts.ts`, etc.) are not accidentally reintroduced onto `sandbox`.
   - Once `main` and `sandbox` converge on the same payment architecture, standard `git merge origin/main` may be used — while keeping `wrangler.sandbox.jsonc`, `assistant/wrangler.sandbox.jsonc`, and `src/sandbox/*` intact.
3. Verify ALL Sandbox gates locally before pushing `origin/sandbox`:
   ```sh
   npm run build
   npm run typecheck
   npm run sandbox:verify-dce
   npm test
   ```
4. If `migrations/` changed, apply migrations to `gcp-sandbox-db` **first** (`npm run db:sandbox:remote && npm run db:sandbox:check`), then push to `origin/sandbox` and run live verification (`npm run smoke:sandbox`, `npm run e2e:sandbox`, and `bash paytest/run.sh` for payment changes).

### 4.3 Promotion Protocol: `sandbox` -> `main` (Promoting Verified Business Fixes to Live)

To promote a business-logic fix verified in Sandbox onto Live (`main`) **without leaking sandbox-only machinery or feature-branch deltas**:

1. Branch strictly from `origin/main`:
   ```sh
   git fetch origin
   git checkout -b promote/<topic> origin/main
   ```
2. Cherry-pick **only** the pure business-logic commits (or extract clean diffs scoped to production files), explicitly excluding:
   - Any changes to `wrangler.sandbox.jsonc`, `assistant/wrangler.sandbox.jsonc`, `src/sandbox/access.ts` (if `main` does not carry it), `docs/sandbox-divergence.md`, or Connect+USD-only commits (`0900_connect_usd.sql`, `src/sellers.ts`, etc., until Connect+USD itself is approved for Live).
   - Never modify `wrangler.jsonc` or `assistant/wrangler.jsonc` with Sandbox hosts, IDs, Access vars, or unbound bindings.
3. Run the full verification gate on the `promote/<topic>` branch:
   ```sh
   npm run build
   npm run typecheck
   npm run sandbox:verify-dce   # MUST report 0 leaked sandbox/paytest symbols in prod bundles
   npm test
   ```
4. Open a Pull Request into `main`. If `migrations/` changed for Live, apply `npm run db:remote` to `gcp-db` immediately before merging the PR into `main` so Production Cloudflare Workers Builds deploys cleanly.

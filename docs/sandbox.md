# HearthCade 1:1 Mirror Sandbox

HearthCade maintains a persistent, fully isolated **1:1 Mirror Sandbox** (`game-creator-platform-sandbox` + `hearthcade-assistant-sandbox`) running the exact same platform runtime, Durable Objects, Dynamic Worker game host, Assistant service binding, and Cron lanes as production — with **zero** shared data, cookies, secrets, rate-limit counters, or live third-party side effects.

---

## 1. Topology & Zero-ACM Single-Level Subdomains

All Sandbox hosts are single-level subdomains covered by Cloudflare Universal SSL (`*.hearthcade.com` and `*.hearthcade.app`) at **$0 Advanced Certificate Manager (ACM) cost**:

| Surface | Production (`wrangler.jsonc`) | Sandbox (`wrangler.sandbox.jsonc`) | Isolation Guarantee |
| --- | --- | --- | --- |
| **Play** | `https://hearthcade.com` | `https://sandbox.hearthcade.com` | Custom domain, host-only `__Host-gcp_session` |
| **Creator** | `https://creator.hearthcade.com` | `https://creator-sandbox.hearthcade.com` | Custom domain, host-only cookies + `/api/auth/handoff` |
| **Admin** | `https://admin.hearthcade.com` | `https://admin-sandbox.hearthcade.com` | Custom domain, host-only `SameSite=Strict` `__Host-gcp_admin` |
| **Shared Game Host** | `https://<script>.hearthcade.app/` | `https://<script>--sandbox.hearthcade.app/` | `*--sandbox.hearthcade.app/*` outranks `*.hearthcade.app/*` |
| **Plugin UI Frame** | `https://plugin-ui.hearthcade.app/plugin-ui/frame` | `https://plugin-ui--sandbox.hearthcade.app/plugin-ui/frame` | Zero-network sandboxed iframe via `GAME_HOST_SUFFIX="--sandbox"` |
| **Assistant Worker** | `hearthcade-assistant` | `hearthcade-assistant-sandbox` | Internal service binding only (`workers_dev: false`) |

### Disjoint Cloudflare Resources

| Resource | Production (NEVER TOUCH) | Sandbox (100% Disjoint) |
| --- | --- | --- |
| **Wrangler Configs** | `wrangler.jsonc`, `assistant/wrangler.jsonc` | `wrangler.sandbox.jsonc`, `assistant/wrangler.sandbox.jsonc` |
| **D1 Database** | `gcp-db` (`111e0b7d-...`) | `gcp-sandbox-db` (disjoint UUID, identical `migrations/`) |
| **R2 Bucket** | `gcp-games` | `gcp-sandbox-games` |
| **KV Namespace** | `gcp-oauth` (`d573f7e6...`) | `gcp-sandbox-oauth` (disjoint ID) |
| **RateLimit Namespaces** | `4201`–`4205` | `6201`–`6205` (identical `limit` & `period`) |
| **AI Gateway** | `hearthcade` | `hearthcade-sandbox` |
| **Email (`send_email`)** | Bound (`EMAIL`) | **Omitted** — captured in KV mock outbox |
| **`CF_API_TOKEN`** | Set | **Omitted** — impossible for Sandbox to mutate CF Workers/Zones |

> **Why standalone `wrangler.sandbox.jsonc` instead of `env.sandbox`?**
> In Wrangler 4, `routes` and `triggers` are inherited by `env.<name>`, and forgetting `--env sandbox` immediately targets production `game-creator-platform` / `gcp-db`. Dedicated config files eliminate forgot-`--env` hazards completely.

---

## 2. Live vs Sandbox Capability & Exclusion Matrix

### 100% Equivalent Runtime Capabilities
- 3-site split routing (`Play` / `Creator` / `Admin`), canonical `308` redirects, admin anti-discovery (`404` on `/api/admin/*` from Play/Creator), strict `ADMIN_ALLOWED_API`, and Play <-> Creator `/api/auth/handoff`.
- Security headers (CSP, `X-Frame-Options`, `HSTS`, COOP/COEP/CORP, CSRF `Origin` + `Sec-Fetch-Site`, OAuth DCR anti-mixup).
- All 8 SQLite Durable Objects (`GameRoom`, `Pipeline`, `Matchmaker`, `SharedMatch`, `BotFleet`, `PlayClock`, `GameTally`, `SocialHub`) + Dynamic Worker `LOADER` + `GameOutbound` SSRF/platform-host blocking (blocks both prod and sandbox platform hosts + `*.hearthcade.app`).
- Real Cloudflare `AI` (via `AI_GATEWAY_ID: "hearthcade-sandbox"`) and real `BROWSER` (Browser Rendering for Pipeline game verification, `debug_preview`, Assistant docs).
- Full Auth, TOTP 2FA, host-scoped WebAuthn Passkeys (`rpId = reqOrigin.hostname`), OAuth 2.1 DCR/PKCE/Device Grant, RFC 8693 `/oauth/norulo`, and `/mcp`.
- All 5 staggered platform Cron lanes + Assistant hourly Cron (`23 * * * *`).

### Live-Only Capabilities Intentionally Excluded
- **Real Money Processing**: `sk_live_`/`rk_live_`, live `api.wise.com`, live Didit KYC, and `TAXBANDITS_ENV=live` are rejected fail-closed at runtime and deploy time.
- **Public Search Indexing & GSC**: Every non-`101` response across all 4 hosts carries `X-Robots-Tag: noindex, nofollow`; `/robots.txt` returns `User-agent: *\nDisallow: /\n`; `/sitemap.xml` and `/google<16hex>.html` return `404`; HTML forces `<meta name="robots" content="noindex, nofollow">`.
- **Cross-Subdomain `.hearthcade.com` Cookies**: `resolveSiteOrigins` sets `rootDomain = null` on sibling sandbox subdomains; Sandbox issues host-only `__Host-gcp_session`, `__Host-gcp_admin`, `__Host-gcp_ads`, and host-only `gcp_theme`, and **ignores** any parent-domain `__Secure-gcp_session` from production so signing into production never shadows Sandbox login.
- **Real External Email / Live Ads / Live Norulo / Live Push / Live CF API**: Completely disabled or intercepted under compile-time `IS_SANDBOX`.

---

## 3. Build-Time Dead-Code Elimination (DCE) Guarantee

Both production configs define `"define": { "__HC_STAGE__": "\"production\"" }` while Sandbox configs define `"define": { "__HC_STAGE__": "\"sandbox\"" }`. Every sandbox guard, mock adapter, control route (`/ __sandbox/*`), and migrated paytest route (`/t/*`) lives strictly inside inline `if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox')` blocks.

Run `npm run sandbox:verify-dce` (also enforced in `.github/workflows/test.yml`) to build all 4 configs via `wrangler deploy --dry-run --outdir` and prove **0** sandbox/mock/paytest symbols survive in production bundles for both `game-creator-platform` and `hearthcade-assistant`.

---

## 4. Third-Party Integrations Guide (Tier 1 & Tier 2)

### Tier 1 — Official Vendor Sandboxes (4 Integrations)

| Integration | Sandbox Endpoint | Required Secrets | Canonical Sandbox Webhook | Fail-Closed Guard |
| --- | --- | --- | --- | --- |
| **Stripe** | `https://api.stripe.com` (test key) | `STRIPE_SECRET_KEY` (`sk_test_*`/`rk_test_*`), `STRIPE_WEBHOOK_SECRET` | `https://sandbox.hearthcade.com/webhooks/stripe` | Refuses `sk_live_*`/`rk_live_*` & `livemode: true` events |
| **Wise** | `https://api.wise-sandbox.com` | `WISE_API_TOKEN`, `WISE_PROFILE_ID`, `WISE_WEBHOOK_PUBLIC_KEY` | `https://sandbox.hearthcade.com/webhooks/wise` | Refuses any host other than `api.wise-sandbox.com` / `mock` |
| **Didit KYC** | `https://verification.didit.me` (sandbox app) | `DIDIT_API_KEY`, `DIDIT_WORKFLOW_ID`, `DIDIT_WEBHOOK_SECRET`, `IDENTITY_REF_KEY` | `https://sandbox.hearthcade.com/webhooks/didit` | Refuses `environment: "live"` decisions |
| **TaxBandits 1.7.3** | `https://testapi.taxbandits.com` | `TAXBANDITS_CLIENT_ID`, `TAXBANDITS_CLIENT_SECRET`, `TAXBANDITS_USER_TOKEN` (`TAXBANDITS_ENV=sandbox`) | `https://sandbox.hearthcade.com/webhooks/taxbandits` | Refuses `TAXBANDITS_ENV=live` |

Optional outbound fault overrides (`stripe`, `wise`, `didit`, `taxbandits`: `401`, `403`, `429`, `500`, `503`, `timeout`, plus `wise:insufficient_funds`) are also supported under `IS_SANDBOX` to exercise error-recovery paths that vendor sandboxes cannot trigger on demand.

### Tier 2 — Deterministic Build-Time Mocks (9 Integrations)

| Vendor Key | Integration | Happy Behavior | Supported Fault Scenarios |
| --- | --- | --- | --- |
| `email` | Cloudflare Email (`src/mail.ts`) | Captures `{from,to,subject,text,html,headers,at}` in KV inbox `email`; allows `*.invalid`/`*.example` addresses | `400`, `401`, `403`, `429`, `suppressed`, `500`, `503`, `timeout`, `partial` |
| `norulo` | Norulo Workbench (`src/norulo.ts`) | Returns `{client_secret, publishable_key:"pk_test_sandbox", bench_key:"pk_test_sandbox", sdk:"/__sandbox/norulo-bench.js", sdk_url:"/__sandbox/norulo-bench.js"}` + records in inbox `norulo`; `/oauth/norulo` runs real HS256 JWT verification | `empty`, `400`, `401`, `403`, `429`, `500`, `503`, `timeout` |
| `ads` | Reddit Ads CAPI (`src/ads.ts`) | Captures event batches + dedupe IDs in inbox `ads` | `empty`, `400_bad_event` (exercises real bisection), `401`, `403`, `429`, `500`, `503`, `timeout`, `malformed_json` |
| `turnstile` | Cloudflare Turnstile (`src/routes/api/social.ts`) | Returns `{success:true}` (missing token still returns real `400 turnstile_required`) | `fail`, `replay`, `401`, `403`, `429`, `500`, `503`, `timeout`, `malformed` |
| `turn` | Cloudflare Realtime TURN (`src/routes/social.ts`) | Returns mock STUN + `turn:sandbox-mock.invalid:3478` | `empty`, `401`, `403`, `429`, `500`, `503`, `timeout`, `malformed` |
| `sanctions` | OFAC / BIS Sanctions (`src/sanctions.ts`) | Deterministic synthetic CSL/OFAC CSVs (`IVAN PETROV`, `VIKTOR VOLKOV`, `SANDBOX ENTITY PERSON`, `DENIED SANDBOX PERSON`) | `csl_503_fallback` (preserves EL/DPL), `truncated_csv`, `malformed_csv`, `401`, `403`, `429`, `500`, `503`, `timeout` |
| `push` | Web Push VAPID (`src/push.ts`) | Intercepts outbound push POSTs (use `https://fcm.googleapis.com/fcm/send/sbx-...`), records to inbox `push`, returns `201` | `400`, `401`, `403`, `404`, `410`, `429`, `500`, `503`, `timeout`, `partial` |
| `desktop` | GitHub Releases Updater (`src/desktop.ts`) | Returns mock `9.9.9-sandbox` `info.json` and `latest.json` | `204`, `404`, `403`, `429`, `500`, `503`, `timeout`, `malformed_json` |
| `ai` | Workers AI + AI Gateway (`src/ai-gateway.ts`) | **Default: real `env.AI` via `hearthcade-sandbox` gateway** | `ok_mock`, `3040`, `429`, `401`, `403`, `500`, `503`, `timeout`, `malformed_json`, `budget_exceeded` |

---

## 5. Sandbox Control Plane (`/__sandbox/*`)

All endpoints except `/__sandbox/norulo-bench.js` require `Authorization: Bearer <SANDBOX_CONTROL_TOKEN>` (or `X-Sandbox-Token: <SANDBOX_CONTROL_TOKEN>`). Stateful faults and mock inboxes are stored in strongly consistent D1 `settings` rows under `_`-prefixed internal keys (`_sbx_fault:<vendor>` and `_sbx_inbox:<channel>:<ts>_<rand>`, capped to 200 items / 24h per channel; **zero D1 migrations** and invisible to `src/settings.ts` which scans `key >= 'a' AND key < '{'`). This eliminates Cloudflare KV `list()` eventual-consistency lag across isolates; KV/memory fallback is used only when `env.DB` is omitted in unit tests.

- `GET /__sandbox/health` — verifies `stage: "sandbox"`, `platform` + `assistant` service binding health, Tier 1 modes, `send_email_bound: false`, `cf_api_token_set: false`, and zero safety `problems`.
- `GET /__sandbox/inbox/:channel` (`email` | `ads` | `push` | `norulo`, optional `?to=&limit=`) — inspects captured mock deliveries (strongly consistent read-after-write).
- `DELETE /__sandbox/inbox/:channel` — immediately clears that mock inbox across all isolates.
- `GET /__sandbox/faults`, `POST /__sandbox/faults` (`{ vendor, scenario, ttl_s?, remaining? | count? | once? }`), `DELETE /__sandbox/faults(/:vendor)` — strongly consistent stateful fault injection for Cron/webhook/background flows.
- Per-request synchronous fault header: `X-Sandbox-Fault: <vendor>:<scenario>` paired with `X-Sandbox-Token: <SANDBOX_CONTROL_TOKEN>` (also bypasses D1 `rateLimit()` during automated matrices unless `X-Sandbox-Rate-Limit: enforce` is sent).
- `POST /__sandbox/cron` (`{ cron }`) — synchronously runs any of the 5 production cron lanes.
- `GET /__sandbox/state?prefix=<runId>` & `DELETE /__sandbox/state?prefix=<runId>` — checks and purges synthetic test users, projects, R2 files, D1 `_sbx_fault:*` faults, and D1 `_sbx_inbox:*` inboxes.
- `GET /__sandbox/norulo-bench.js` — deterministic mock Norulo embed SDK (public on Sandbox only).

---

## 6. `sandbox` GitHub Branch Workflow & Operations Runbook

### Branch-Decoupled Promotion Workflow (`sandbox` -> `main`)
Sandbox and Production are strictly decoupled by Git branch in Cloudflare Workers Builds (see [docs/ci-workers-builds.md](ci-workers-builds.md)):

- **`sandbox` branch -> Sandbox Workers ONLY** (`game-creator-platform-sandbox` + `hearthcade-assistant-sandbox`)
- **`main` branch -> Production Workers ONLY** (`game-creator-platform` + `hearthcade-assistant`)

Standard release flow for every change:
1. **Develop & test on `sandbox`** (or a feature branch merged into `sandbox`): GitHub Actions `.github/workflows/test.yml` enforces `build`, `typecheck`, `sandbox:verify-dce`, 4-config `wrangler deploy --dry-run`, `unit`, and `browser`.
2. **Apply Sandbox D1 migrations BEFORE pushing `origin/sandbox`** whenever `migrations/` changed (Workers Builds only deploys Worker code and fails closed via `scripts/check-migrations.mjs` if a migration is pending):
   ```sh
   npm run db:sandbox:remote   # applies ONLY to gcp-sandbox-db (-c wrangler.sandbox.jsonc)
   npm run db:sandbox:check
   ```
   Never run `npm run db:remote` for Sandbox work (`db:remote` targets production `gcp-db`).
3. **Push `origin/sandbox`**: Cloudflare Workers Builds automatically builds and deploys `game-creator-platform-sandbox` (and `hearthcade-assistant-sandbox` when `assistant/**` changes). For manual local deploys, `npm run sandbox:deploy` remains available.
4. **Verify live on Sandbox**: Run `npm run sandbox:seed` (when settings changed) -> `npm run smoke:sandbox` -> `npm run e2e:sandbox` -> `bash paytest/run.sh` (for payment changes) and confirm zero residual test data.
5. **Promote to Production (`main`)**: Open a Pull Request to `main`. If `migrations/` changed, apply production D1 migrations (`npm run db:remote`) first, then merge the PR into `main` so Production Workers Builds automatically deploys `game-creator-platform` (and `hearthcade-assistant`).

### First-Time Provisioning & Secret Setup
1. Provision disjoint Cloudflare resources once:
   ```sh
   node node_modules/wrangler/bin/wrangler.js d1 create gcp-sandbox-db
   node node_modules/wrangler/bin/wrangler.js r2 bucket create gcp-sandbox-games
   node node_modules/wrangler/bin/wrangler.js kv namespace create gcp-sandbox-oauth
   ```
   Update the `database_id` and KV `id` in `wrangler.sandbox.jsonc` and `assistant/wrangler.sandbox.jsonc`.
2. Create the `hearthcade-sandbox` AI Gateway in Cloudflare Dashboard (or let `src/ai-gateway.ts` fall back safely if not yet created).
3. Upload disjoint Sandbox-only secrets via `wrangler secret put <NAME> -c wrangler.sandbox.jsonc` (NEVER copy production secrets; NEVER set `CF_API_TOKEN`, `CF_ACCOUNT_ID`, or `GOOGLE_SITE_VERIFICATION`).
4. Configure Tier 1 Sandbox webhook endpoints pointing to `https://sandbox.hearthcade.com/webhooks/{stripe,wise,didit,taxbandits}`.
5. Deploy and seed:
   ```sh
   npm run sandbox:deploy
   SANDBOX_CONTROL_TOKEN=... npm run sandbox:seed
   ```
6. Reset synthetic test state anytime:
   ```sh
   SANDBOX_CONTROL_TOKEN=... npm run sandbox:reset
   ```

---

## 7. `paytest` Migration & `gcp-staging` Retirement Runbook

The `/t/*` payments test harness is now mounted directly inside `game-creator-platform-sandbox` under `if (IS_SANDBOX)`, gated by `PAYTEST_KEY` and 100% eliminated from production bundles.

### Running `paytest` on Sandbox
```sh
PAYTEST_KEY=... bash paytest/run.sh            # all Stripe & Wise suites against https://sandbox.hearthcade.com
PAYTEST_KEY=... bash paytest/run.sh stripe     # 01–03b, 10–14
PAYTEST_KEY=... bash paytest/run.sh wise       # 04–09b
```
Both `paytest/tests/lib.mjs` and `paytest/run.sh` default to `https://sandbox.hearthcade.com` and refuse production hosts (`hearthcade.com`, `www.hearthcade.com`, `creator.hearthcade.com`, `admin.hearthcade.com`).

### Retiring Legacy `gcp-staging` (Only After Sandbox Verification Passes)
1. Provision `gcp-sandbox-db`, `gcp-sandbox-games`, `gcp-sandbox-oauth`, and deploy `game-creator-platform-sandbox` + `hearthcade-assistant-sandbox`.
2. Point Stripe Test, Wise Sandbox, Didit Sandbox, and TaxBandits Sandbox webhooks to `https://sandbox.hearthcade.com/webhooks/{stripe,wise,didit,taxbandits}`.
3. Run full `bash paytest/run.sh` (`stripe` + `wise`) + `npm run sandbox:smoke` + `npm run sandbox:e2e` against `https://sandbox.hearthcade.com` and verify 100% green results.
4. Once confirmed green for a full release cycle, safely decommission legacy `gcp-staging` resources (`wrangler delete gcp-staging`, `wrangler d1 delete gcp-staging-db`, `wrangler r2 bucket delete gcp-staging-games`, `wrangler kv namespace delete --namespace-id 64f5549cd4be46db9a7d80f9cbb45be4`) and remove any leftover `gcp-staging` webhook destinations from Stripe/Wise/TaxBandits dashboards.

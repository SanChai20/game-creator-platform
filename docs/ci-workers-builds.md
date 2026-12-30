# CI and Cloudflare Workers Builds (Branch-Decoupled Live & Sandbox)

HearthCade strictly decouples **Production (Live)** and **Sandbox** by Git branch across both **GitHub Actions** and **Cloudflare Workers Builds**:

- **`main` branch -> Production (Live) ONLY** (`game-creator-platform`, `hearthcade-assistant`, `hearthcade-compute`, `gcp-db`, `gcp-games`, `gcp-oauth`). Non-`main` branches can NEVER touch production Workers, D1/R2/KV, or live secrets.
- **`sandbox` branch -> Sandbox ONLY** (`game-creator-platform-sandbox`, `hearthcade-assistant-sandbox`, `hearthcade-compute-sandbox`, `gcp-sandbox-db`, `gcp-sandbox-games`, `gcp-sandbox-oauth`, Stripe Test keys).

All new features and fixes are developed and verified in **`sandbox`** first, pass live Sandbox Smoke / E2E / `paytest` suites, and only then promote via Pull Request to **`main`**.

## Workflow Split

| Workflow / System | Triggers | Purpose |
| --- | --- | --- |
| **Cloudflare Workers Builds (Production)** | Push to `main` ONLY | Builds, runs `typecheck` + `sandbox:verify-dce` + `npm test`, checks `gcp-db` migrations, and deploys `game-creator-platform` (and `hearthcade-assistant` on `assistant/**` changes). |
| **Cloudflare Workers Builds (Sandbox)** | Push to `sandbox` ONLY | Builds, runs `typecheck` + `sandbox:verify-dce`, checks `gcp-sandbox-db` migrations, and deploys `game-creator-platform-sandbox` (and `hearthcade-assistant-sandbox` on `assistant/**` changes). |
| `.github/workflows/test.yml` | `pull_request`, `push` (`branches-ignore: [main]`), `workflow_dispatch` | Runs `build`, `typecheck`, `sandbox:verify-dce`, 6-config Wrangler `--dry-run`, sharded `npm test`, and Chromium `npm run test:browser` on PRs and non-`main` branches (including `sandbox` and feature branches). |
| `.github/workflows/capture.yml` | `pull_request` (path-filtered), `workflow_dispatch` | Cross-browser SDK capture & capture contract Playwright suites (`chromium`, `firefox`, `webkit`). |
| `.github/workflows/scroll-keys.yml` | `pull_request` (path-filtered), `workflow_dispatch` | Cross-browser scroll-keys Playwright suite. |
| `.github/workflows/ad-prompt.yml` | `pull_request` (path-filtered), `workflow_dispatch` | Ad consent prompt Chromium Playwright suite + screenshots artifact. |
| `.github/workflows/runtime-daily.yml` | `workflow_dispatch` only | Rooms, matches, and bots `wrangler dev` runtime suites (daily cron and PR auto-triggers disabled). |
| `.github/workflows/desktop.yml` | PR + `push: branches: [main]` (`desktop/**`) + `workflow_dispatch` | Builds Windows, macOS, and Linux Tauri shells and publishes `desktop-v<version>` GitHub releases (never triggered by `sandbox`). |

### Running Playwright Locally

Playwright browser tests remain runnable locally without GitHub Actions:

```sh
npm run test:browser
```

Targeted Playwright suites (handled on GitHub Actions by `capture.yml`, `scroll-keys.yml`, and `ad-prompt.yml`) also run locally via `package.json` scripts or `scripts/test-browser.mjs`:

```sh
npm run test:sdk-capture
npm run test:capture-contract
npm run test:scroll-keys
npm run test:ad-prompt
```

## Cloudflare Workers Builds Trigger Matrix (Account `a659b71fbdcc5e9023f24bd247b76933`)

Repository connection: `SanChai20/game-creator-platform` (GitHub `repo_id: 1455250334`, `NODE_VERSION=22`, `previews_enabled: false` on all 4 Workers):

| Worker | Environment | `git_repository.branch` & `branch_includes` | `path_includes` / `path_excludes` | Build command | Deploy command |
| --- | --- | --- | --- | --- | --- |
| `game-creator-platform` | **Production** | `["main"]` | `*` / excl. `*.md`, `docs/*`, `desktop/*`, `paytest/*` | `npm ci && npm run build && npm run typecheck && npm run sandbox:verify-dce && npm test` | `node scripts/check-migrations.mjs && npx wrangler deploy` |
| `hearthcade-assistant` | **Production** | `["main"]` | `assistant/*`, `package.json`, `package-lock.json`, `tsconfig.json` / excl. `*.md`, `assistant/*.md` | `node scripts/prepare.mjs` | `npx wrangler deploy --minify -c assistant/wrangler.jsonc` |
| `game-creator-platform-sandbox` | **Sandbox** | `["sandbox"]` | `*` / excl. `*.md`, `docs/*`, `desktop/*` | `npm ci && npm run build && npm run typecheck && npm run sandbox:verify-dce` | `node scripts/check-migrations.mjs --db gcp-sandbox-db --config wrangler.sandbox.jsonc && npx wrangler deploy -c wrangler.sandbox.jsonc` |
| `hearthcade-assistant-sandbox` | **Sandbox** | `["sandbox"]` | `assistant/*`, `package.json`, `package-lock.json`, `tsconfig.json` / excl. `*.md`, `assistant/*.md` | `node scripts/prepare.mjs` | `npx wrangler deploy --minify -c assistant/wrangler.sandbox.jsonc` |

### D1 Migrations & Non-Worker Artifacts (Run Before Push!)

Cloudflare Workers Builds only deploys Worker code and Static Assets — it does **not** run `wrangler d1 migrations apply`. Both Platform deploy commands run `scripts/check-migrations.mjs` fail-closed and abort deployment if any SQL migration in `migrations/` has not yet been applied to that environment's D1 database:

1. **Before pushing `origin/sandbox`** (whenever `migrations/` changes):
   ```sh
   npm run db:sandbox:remote   # applies to gcp-sandbox-db ONLY (-c wrangler.sandbox.jsonc)
   npm run db:sandbox:check    # verifies gcp-sandbox-db is up to date
   ```
   Never run `npm run db:remote` for Sandbox work — `db:remote` targets production `gcp-db`.
2. **Before merging a PR into `main`** (whenever `migrations/` changes):
   ```sh
   npm run db:remote           # applies to production gcp-db ONLY (wrangler.jsonc)
   ```
3. **Non-Worker artifacts** (R2 static assets, Desktop releases, external webhooks/secrets): upload to the matching isolated target (`gcp-sandbox-games` vs `gcp-games`, `-c wrangler.sandbox.jsonc` vs `-c wrangler.jsonc`) before pushing the corresponding branch.

### Safety Invariants (`wrangler*.jsonc` & Branch Isolation)

1. **Standalone Wrangler configs**: Production uses `wrangler.jsonc` / `assistant/wrangler.jsonc` / `compute/wrangler.jsonc` (`__HC_STAGE__="production"`). Sandbox uses standalone `wrangler.sandbox.jsonc` / `assistant/wrangler.sandbox.jsonc` / `compute/wrangler.sandbox.jsonc` (`__HC_STAGE__="sandbox"`) with 100% disjoint D1/R2/KV/RateLimit/AI Gateway/routes and zero `send_email` or `CF_API_TOKEN`. `hearthcade-compute` (`npm run deploy:compute`) and `hearthcade-compute-sandbox` (`npm run sandbox:deploy`) are deployed ahead of platform Workers whenever `compute/` or Wasm changes.
2. **Never enable PR Preview deploys or `preview_urls`** on any Worker (`workers_dev: false`, `preview_urls: false`, `previews_enabled: false`).
3. **Zero cross-branch deployment**: Production Workers listen strictly to `main`; Sandbox Workers listen strictly to `sandbox`. Feature branches run GitHub Actions `test.yml` only and never deploy.
4. **Fail-closed migration & DCE gates**: Every platform deploy verifies `sandbox:verify-dce` (0 sandbox/mock/paytest symbols in production bundles) and `scripts/check-migrations.mjs` against that environment's own D1 database.

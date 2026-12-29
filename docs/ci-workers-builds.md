# CI and Cloudflare Workers Builds

HearthCade splits continuous integration and production deployment between **GitHub Actions** (PRs, non-`main` branches, Playwright matrices, runtime suites, and Tauri desktop releases) and **Cloudflare Workers Builds** (automatic build, check, and deploy on `main`).

## Workflow Split

| Workflow / System | Triggers | Purpose |
| --- | --- | --- |
| **Cloudflare Workers Builds** | Push to `main` only | Runs `build`, `typecheck`, `npm test`, checks D1 migrations, and deploys `game-creator-platform`. |
| `.github/workflows/test.yml` | `pull_request`, `push` (`branches-ignore: [main]`), `workflow_dispatch` | Runs build, typecheck, sharded `npm test`, and Chromium `npm run test:browser` on PRs and non-`main` branches (including `feature/stripe-connect-usd`). |
| `.github/workflows/capture.yml` | `pull_request` (path-filtered), `workflow_dispatch` | Cross-browser SDK capture & capture contract Playwright suites (`chromium`, `firefox`, `webkit`). |
| `.github/workflows/scroll-keys.yml` | `pull_request` (path-filtered), `workflow_dispatch` | Cross-browser scroll-keys Playwright suite. |
| `.github/workflows/ad-prompt.yml` | `pull_request` (path-filtered), `workflow_dispatch` | Ad consent prompt Chromium Playwright suite + screenshots artifact. |
| `.github/workflows/runtime-daily.yml` | `workflow_dispatch` only | Rooms, matches, and bots `wrangler dev` runtime suites (daily cron and PR auto-triggers disabled). |
| `.github/workflows/desktop.yml` | Unchanged (`desktop/**` PR / `main` push / `workflow_dispatch`) | Builds Windows, macOS, and Linux Tauri shells and publishes `desktop-v<version>` GitHub releases. |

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

## Cloudflare Workers Builds Dashboard Configuration

Configure Workers Builds in the Cloudflare Dashboard under **Workers & Pages -> `game-creator-platform` -> Settings -> Builds & Deployments** (account `Horylo LLC`, ID `a659b71fbdcc5e9023f24bd247b76933`):

| Setting | Value |
| --- | --- |
| **Worker** | `game-creator-platform` |
| **Git repository** | `SanChai20/game-creator-platform` |
| **Production branch** | `main` |
| **Root directory** | `/` |
| **Build command** | `npm ci && npm run build && npm run typecheck && npm test` |
| **Deploy command** | `node scripts/check-migrations.mjs && npx wrangler deploy` |
| **Production branch builds** | Enabled for `main` **ONLY** |
| **Non-production branch builds / Preview URLs** | **DISABLED** (must exclude `feature/stripe-connect-usd` and all PR / non-`main` branches) |

> **Note on `hearthcade-assistant` and `hearthcade-compute`**: `game-creator-platform` binds `ASSISTANT` (`assistant/wrangler.jsonc`) and `COMPUTE` (`compute/wrangler.jsonc`, isolated Rust/Wasm compute Worker). Deploy both with `workers_dev: false` and `preview_urls: false` before `game-creator-platform` whenever `assistant/` or `compute/` changes (`npx wrangler deploy --minify -c assistant/wrangler.jsonc` and `npm run deploy:compute`).

### Required Build Environment Variables / Secrets

Set the following in the Workers Builds build environment so `scripts/check-migrations.mjs` (which runs `wrangler d1 migrations list gcp-db --remote`) and `npx wrangler deploy` succeed:

- `CLOUDFLARE_API_TOKEN` — API token with `Workers Scripts:Edit`, `D1:Read` (or `Edit`), and `Workers Routes:Edit`
- `CLOUDFLARE_ACCOUNT_ID` = `a659b71fbdcc5e9023f24bd247b76933`

### Safety Invariants (`wrangler.jsonc` & Branch Exclusion)

1. **Never enable PR Preview deploys or `preview_urls` on `wrangler.jsonc`**. `wrangler.jsonc` binds production resources (`gcp-db`, `gcp-games`, `OAUTH_KV`) and explicitly sets `"workers_dev": false` and `"preview_urls": false`.
2. **Exclude `feature/stripe-connect-usd` and all non-`main` branches from Workers Builds**. Non-`main` branches are verified by GitHub Actions `test.yml` (`branches-ignore: [main]`) and must never trigger production-bound Workers Builds deployments.
3. **Fail-closed migration gate**: `node scripts/check-migrations.mjs` aborts the deploy command before `wrangler deploy` if any migration in `migrations/` has not yet been applied to `gcp-db` (`npm run db:remote`).

## CLI / API Probe & Optional Scoped API Setup

Verified against `wrangler 4.161.0` and account `a659b71fbdcc5e9023f24bd247b76933`:

- `npx wrangler builds --help` fails with `Unknown argument: builds` (`wrangler 4.161.0` has no `builds` subcommand).
- Probing Cloudflare REST API endpoints (`/accounts/a659b71fbdcc5e9023f24bd247b76933/builds`, `/builds/workers/game-creator-platform/builds`, `/builds/repos`) with Wrangler's local OAuth token returns HTTP `403` (`{"success":false,"errors":[{"code":10000,"message":"Authentication error"}]}`) because Wrangler OAuth does not include `Workers CI` scopes.

If you want to configure or inspect Workers Builds programmatically via `/accounts/a659b71fbdcc5e9023f24bd247b76933/builds/...`, create a dedicated Cloudflare API token with **Account -> Workers CI -> Edit** (`Workers CI Write`) and **Workers Metadata -> Read** (`Workers Metadata Read-Only`), then query or update triggers via the Cloudflare Workers Builds REST API (`/client/v4/accounts/a659b71fbdcc5e9023f24bd247b76933/builds/...`).

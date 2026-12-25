// Safe Sandbox deployment orchestrator (`npm run sandbox:deploy`).
//
// Enforces:
//   1. Hard production guard on `wrangler.sandbox.jsonc` & `assistant/wrangler.sandbox.jsonc` (zero prod IDs/routes/secrets).
//   2. Secret prefix safety check (refuses `sk_live_`/`rk_live_`, live `api.wise.com`, `TAXBANDITS_ENV=live`).
//   3. Build-time DCE check (`scripts/sandbox-verify-dce.mjs`).
//   4. D1 migration apply on `gcp-sandbox-db` (never `gcp-db`).
//   5. Two-pass mutual service-binding deploy: `game-creator-platform-sandbox` <-> `hearthcade-assistant-sandbox`.
//
// Usage:
//   node scripts/sandbox-deploy.mjs                  # full build + DCE + migrate + deploy
//   node scripts/sandbox-deploy.mjs --dry-run        # preflight + build + DCE + dry-run both workers (zero CF mutations)
//   node scripts/sandbox-deploy.mjs --skip-build     # skip `npm run build`
//   node scripts/sandbox-deploy.mjs --skip-migrations
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertNoLiveSecrets, assertSandboxConfig, guardOrExit, readJsoncFile } from './sandbox-guard.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const wranglerBin = join(root, 'node_modules/wrangler/bin/wrangler.js');
const args = new Set(process.argv.slice(2));
const dryRun = args.has('--dry-run');
const skipBuild = args.has('--skip-build');
const skipMigrations = args.has('--skip-migrations');

function run(cmd, cmdArgs, label) {
  console.log(`\n==> ${label}`);
  const r = spawnSync(cmd, cmdArgs, { cwd: root, stdio: 'inherit' });
  if (r.status !== 0) {
    console.error(`[FAIL] ${label} exited with code ${r.status}`);
    process.exit(r.status || 1);
  }
}

const platformCfgPath = join(root, 'wrangler.sandbox.jsonc');
const assistantCfgPath = join(root, 'assistant/wrangler.sandbox.jsonc');

const { platformCfg, assistantCfg } = guardOrExit(() => {
  assertNoLiveSecrets(process.env);
  const p = readJsoncFile(platformCfgPath);
  const a = readJsoncFile(assistantCfgPath);
  assertSandboxConfig(p, 'wrangler.sandbox.jsonc', { requireProvisionedIds: !dryRun });
  assertSandboxConfig(a, 'assistant/wrangler.sandbox.jsonc', { requireProvisionedIds: !dryRun });
  return { platformCfg: p, assistantCfg: a };
});

const dbName = platformCfg.d1_databases?.[0]?.database_name || 'gcp-sandbox-db';
if (dbName !== 'gcp-sandbox-db') {
  console.error(`REFUSED: expected D1 database_name "gcp-sandbox-db", got "${dbName}"`);
  process.exit(2);
}

if (!skipBuild) {
  run(process.execPath, [join(root, 'scripts/prepare.mjs')], 'Prepare generated assets & runtime source');
  run(process.execPath, [join(root, 'node_modules/vite/bin/vite.js'), 'build'], 'Build web app (dist/)');
}

run(process.execPath, [join(root, 'scripts/sandbox-verify-dce.mjs')], 'Verify build-time DCE & 4-config dry-run');

if (dryRun) {
  console.log(`\n[DRY-RUN OK] ${platformCfg.name} & ${assistantCfg.name} validated cleanly with zero Cloudflare mutations.`);
  process.exit(0);
}

if (!skipMigrations) {
  run(process.execPath, [wranglerBin, 'd1', 'migrations', 'apply', dbName, '--remote', '-c', 'wrangler.sandbox.jsonc'], `Apply D1 migrations to ${dbName}`);
  run(process.execPath, [join(root, 'scripts/check-migrations.mjs'), '--db', dbName, '--config', 'wrangler.sandbox.jsonc'], `Verify migrations on ${dbName}`);
}

// Mutual service bindings (`ASSISTANT` <-> `PLATFORM`): deploy assistant first if platform exists, else two-pass deploy.
console.log(`\n==> Deploying ${platformCfg.name} and ${assistantCfg.name} (two-pass mutual service binding)`);
const pass1Assistant = spawnSync(process.execPath, [wranglerBin, 'deploy', '-c', 'assistant/wrangler.sandbox.jsonc'], { cwd: root, stdio: 'inherit' });
if (pass1Assistant.status === 0) {
  run(process.execPath, [wranglerBin, 'deploy', '-c', 'wrangler.sandbox.jsonc'], `Deploy ${platformCfg.name}`);
} else {
  console.log('First-time bootstrap detected (mutual service binding): deploying platform -> assistant -> platform...');
  run(process.execPath, [wranglerBin, 'deploy', '-c', 'wrangler.sandbox.jsonc'], `Bootstrap deploy ${platformCfg.name}`);
  run(process.execPath, [wranglerBin, 'deploy', '-c', 'assistant/wrangler.sandbox.jsonc'], `Deploy ${assistantCfg.name}`);
  run(process.execPath, [wranglerBin, 'deploy', '-c', 'wrangler.sandbox.jsonc'], `Finalize deploy ${platformCfg.name}`);
}

console.log(`\n[DONE] Deployed ${platformCfg.name} & ${assistantCfg.name} cleanly.`);

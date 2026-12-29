// Safe Sandbox deployment orchestrator (`npm run sandbox:deploy`).
//
// Enforces:
//   1. Hard production guard on `wrangler.sandbox.jsonc` & `assistant/wrangler.sandbox.jsonc` (zero prod IDs/routes/secrets).
//   2. Secret prefix safety check (refuses `sk_live_`/`rk_live_`, live `api.wise.com`, `TAXBANDITS_ENV=live`).
//   3. Build-time DCE check (`scripts/sandbox-verify-dce.mjs`).
//   4. D1 migration apply on `gcp-sandbox-db` (never `gcp-db`).
//   5. Cold-start-safe mutual service-binding deploy: `game-creator-platform-sandbox` <-> `hearthcade-assistant-sandbox`
//      (handles CF `code: 10143` via temporary service-less assistant bootstrap, `--minify` on assistant, and transient network retry).
//
// Usage:
//   node scripts/sandbox-deploy.mjs                  # full build + DCE + migrate + deploy
//   node scripts/sandbox-deploy.mjs --dry-run        # preflight + build + DCE + dry-run both workers (zero CF mutations)
//   node scripts/sandbox-deploy.mjs --skip-build     # skip `npm run build`
//   node scripts/sandbox-deploy.mjs --skip-migrations
import { spawnSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertNoLiveSecrets, assertSandboxConfig, guardOrExit, readJsoncFile } from './sandbox-guard.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const wranglerBin = join(root, 'node_modules/wrangler/bin/wrangler.js');
const args = new Set(process.argv.slice(2));
const dryRun = args.has('--dry-run');
const skipBuild = args.has('--skip-build');
const skipMigrations = args.has('--skip-migrations');

const TRANSIENT_RE = /fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|HTTP\s+50[234]|gateway timeout|temporarily unavailable/i;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function run(cmd, cmdArgs, label) {
  console.log(`\n==> ${label}`);
  const r = spawnSync(cmd, cmdArgs, { cwd: root, stdio: 'inherit' });
  if (r.status !== 0) {
    console.error(`[FAIL] ${label} exited with code ${r.status}`);
    process.exit(r.status || 1);
  }
}

async function runWithRetry(cmd, cmdArgs, label, { attempts = 3, allowFail = false } = {}) {
  let lastStatus = 1;
  let lastOut = '';
  for (let attempt = 1; attempt <= attempts; attempt++) {
    console.log(`\n==> ${label}${attempt > 1 ? ` (attempt ${attempt}/${attempts})` : ''}`);
    const r = spawnSync(cmd, cmdArgs, { cwd: root, encoding: 'utf8' });
    if (r.stdout) process.stdout.write(r.stdout);
    if (r.stderr) process.stderr.write(r.stderr);
    lastStatus = r.status ?? 1;
    lastOut = `${r.stdout || ''}\n${r.stderr || ''}`;
    if (lastStatus === 0) return { ok: true, status: 0, output: lastOut };
    if (attempt < attempts && TRANSIENT_RE.test(lastOut)) {
      const waitMs = 2000 * attempt;
      console.warn(`[WARN] Transient network/proxy failure in "${label}"; retrying in ${waitMs}ms...`);
      await sleep(waitMs);
      continue;
    }
    break;
  }
  if (!allowFail) {
    console.error(`[FAIL] ${label} exited with code ${lastStatus}`);
    process.exit(lastStatus || 1);
  }
  return { ok: false, status: lastStatus, output: lastOut };
}

const platformCfgPath = join(root, 'wrangler.sandbox.jsonc');
const assistantCfgPath = join(root, 'assistant/wrangler.sandbox.jsonc');
const computeCfgPath = join(root, 'compute/wrangler.sandbox.jsonc');

const { platformCfg, assistantCfg, computeCfg } = guardOrExit(() => {
  assertNoLiveSecrets(process.env);
  const p = readJsoncFile(platformCfgPath);
  const a = readJsoncFile(assistantCfgPath);
  const c = readJsoncFile(computeCfgPath);
  assertSandboxConfig(p, 'wrangler.sandbox.jsonc', { requireProvisionedIds: !dryRun });
  assertSandboxConfig(a, 'assistant/wrangler.sandbox.jsonc', { requireProvisionedIds: !dryRun });
  assertSandboxConfig(c, 'compute/wrangler.sandbox.jsonc', { requireProvisionedIds: !dryRun });
  return { platformCfg: p, assistantCfg: a, computeCfg: c };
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

run(process.execPath, [join(root, 'scripts/sandbox-verify-dce.mjs')], 'Verify build-time DCE & 6-config dry-run');

if (dryRun) {
  console.log(`\n[DRY-RUN OK] ${computeCfg.name}, ${platformCfg.name} & ${assistantCfg.name} validated cleanly with zero Cloudflare mutations.`);
  process.exit(0);
}

if (!skipMigrations) {
  await runWithRetry(process.execPath, [wranglerBin, 'd1', 'migrations', 'apply', dbName, '--remote', '-c', 'wrangler.sandbox.jsonc'], `Apply D1 migrations to ${dbName}`);
  await runWithRetry(process.execPath, [join(root, 'scripts/check-migrations.mjs'), '--db', dbName, '--config', 'wrangler.sandbox.jsonc'], `Verify migrations on ${dbName}`);
}

// Deploy isolated Wasm compute Worker FIRST so platform COMPUTE service binding resolves on deploy.
await runWithRetry(
  process.execPath,
  [wranglerBin, 'deploy', '--minify', '-c', 'compute/wrangler.sandbox.jsonc'],
  `Deploy ${computeCfg.name}`,
);

// Mutual service bindings (`ASSISTANT` <-> `PLATFORM`):
// Pass 1 deploys full assistant (`--minify`). If this is a cold-start where `game-creator-platform-sandbox` does not
// yet exist (CF code 10143), bootstrap assistant without `services`, deploy full platform, then redeploy full assistant.
console.log(`\n==> Deploying ${platformCfg.name} and ${assistantCfg.name} (mutual service binding safe)`);
const pass1Assistant = await runWithRetry(
  process.execPath,
  [wranglerBin, 'deploy', '--minify', '-c', 'assistant/wrangler.sandbox.jsonc'],
  `Deploy ${assistantCfg.name}`,
  { allowFail: true },
);

if (pass1Assistant.ok) {
  await runWithRetry(process.execPath, [wranglerBin, 'deploy', '-c', 'wrangler.sandbox.jsonc'], `Deploy ${platformCfg.name}`);
} else {
  console.log('Cold-start mutual service-binding bootstrap (omitting assistant services on pass 1)...');
  const bootstrapCfgPath = join(root, 'assistant/.wrangler.sandbox.bootstrap.json');
  const bootstrapCfg = { ...assistantCfg };
  delete bootstrapCfg.services;
  writeFileSync(bootstrapCfgPath, JSON.stringify(bootstrapCfg, null, 2) + '\n', 'utf8');
  try {
    await runWithRetry(
      process.execPath,
      [wranglerBin, 'deploy', '--minify', '-c', 'assistant/.wrangler.sandbox.bootstrap.json'],
      `Bootstrap deploy ${assistantCfg.name} (without services)`,
    );
    await runWithRetry(
      process.execPath,
      [wranglerBin, 'deploy', '-c', 'wrangler.sandbox.jsonc'],
      `Deploy ${platformCfg.name}`,
    );
    await runWithRetry(
      process.execPath,
      [wranglerBin, 'deploy', '--minify', '-c', 'assistant/wrangler.sandbox.jsonc'],
      `Finalize deploy ${assistantCfg.name} (with full services)`,
    );
  } finally {
    rmSync(bootstrapCfgPath, { force: true });
  }
}

console.log(`\n[DONE] Deployed ${computeCfg.name}, ${platformCfg.name} & ${assistantCfg.name} cleanly.`);

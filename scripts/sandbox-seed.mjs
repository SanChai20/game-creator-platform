// Seeds safe sandbox defaults and verifies Sandbox health (`npm run sandbox:seed`).
// Strictly refuses any production or legacy gcp-staging URL.
//
// Usage:
//   SANDBOX_CONTROL_TOKEN=... node scripts/sandbox-seed.mjs
//   node scripts/sandbox-seed.mjs --self-test    # offline prod-guard self-test
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertSandboxConfig, assertSandboxUrl, guardOrExit, readJsoncFile } from './sandbox-guard.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const wranglerBin = join(root, 'node_modules/wrangler/bin/wrangler.js');
const args = new Set(process.argv.slice(2));

if (args.has('--self-test')) {
  guardOrExit(() => {
    assertSandboxUrl('https://sandbox.hearthcade.com', 'SANDBOX_PLAY_ORIGIN');
    assertSandboxConfig(readJsoncFile(join(root, 'wrangler.sandbox.jsonc')), 'wrangler.sandbox.jsonc');
    let blocked = false;
    try { assertSandboxUrl('https://hearthcade.com', 'prod-check'); } catch { blocked = true; }
    if (!blocked) throw new Error('prod guard failed to block hearthcade.com');
  });
  console.log('[PASS] sandbox-seed.mjs self-test OK');
  process.exit(0);
}

const playOrigin = (process.env.SANDBOX_PLAY_ORIGIN || 'https://sandbox.hearthcade.com').replace(/\/+$/, '');
const controlToken = process.env.SANDBOX_CONTROL_TOKEN || '';
const skipD1 = args.has('--skip-d1');

guardOrExit(() => {
  assertSandboxUrl(playOrigin, 'SANDBOX_PLAY_ORIGIN');
  assertSandboxConfig(readJsoncFile(join(root, 'wrangler.sandbox.jsonc')), 'wrangler.sandbox.jsonc', { requireProvisionedIds: !skipD1 });
});

if (!controlToken || controlToken.length < 16) {
  console.error('Set SANDBOX_CONTROL_TOKEN (>= 16 chars) before running sandbox:seed.');
  process.exit(2);
}

// 1. Seed safe Sandbox settings in gcp-sandbox-db (low AI budgets, Reddit mock pixel, assistants/parties/payments enabled)
if (!skipD1) {
  const nowMs = Date.now();
  const settings = {
    ai_daily_budget: '100',
    content_ai_daily: '50',
    dup_ai_daily: '50',
    reddit_pixel_id: '"a2_sandbox_mock"',
    assistant_enabled: 'true',
    player_assistant_enabled: 'true',
    social_enabled: 'true',
    parties_enabled: 'true',
    voice_enabled: 'true',
    paid_games_enabled: 'true',
    payouts_enabled: 'true',
  };
  const sql = Object.entries(settings)
    .map(([k, v]) => `INSERT INTO settings (key, value, updated_at) VALUES ('${k}', '${v.replace(/'/g, "''")}', ${nowMs}) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at;`)
    .join(' ');
  console.log('==> Seeding safe sandbox settings on gcp-sandbox-db...');
  const r = spawnSync(
    process.execPath,
    [wranglerBin, 'd1', 'execute', 'gcp-sandbox-db', '--remote', '-c', 'wrangler.sandbox.jsonc', '--command', sql],
    { cwd: root, stdio: 'inherit' },
  );
  if (r.status !== 0) process.exit(r.status || 1);
}

// 2. Verify /__sandbox/health
console.log(`==> Checking ${playOrigin}/__sandbox/health...`);
const healthRes = await fetch(`${playOrigin}/__sandbox/health`, {
  headers: { authorization: `Bearer ${controlToken}` },
});
const health = await healthRes.json().catch(() => null);
if (!healthRes.ok || !health || health.stage !== 'sandbox') {
  console.error(`[FAIL] /__sandbox/health returned ${healthRes.status}:`, health);
  process.exit(1);
}
if (Array.isArray(health.problems) && health.problems.length) {
  console.error('[FAIL] Sandbox health reported safety problems:', health.problems);
  process.exit(1);
}
console.log('[OK] Health:', JSON.stringify(health));

// 3. Bootstrap synthetic sanctions list via /__sandbox/cron (Lane B triggers bootstrapSanctions)
console.log('==> Bootstrapping synthetic sandbox sanctions list via POST /__sandbox/cron...');
const cronRes = await fetch(`${playOrigin}/__sandbox/cron`, {
  method: 'POST',
  headers: { authorization: `Bearer ${controlToken}`, 'content-type': 'application/json' },
  body: JSON.stringify({ cron: '4,14,24,34,44,54 * * * *' }),
});
const cronJson = await cronRes.json().catch(() => null);
if (!cronRes.ok) {
  console.error(`[FAIL] /__sandbox/cron returned ${cronRes.status}:`, cronJson);
  process.exit(1);
}
console.log('[OK] Sandbox seeded cleanly:', JSON.stringify(cronJson));

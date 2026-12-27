// Seeds safe Stripe Connect + USD sandbox defaults and verifies Sandbox health (`npm run sandbox:seed`).
// Strictly refuses any production or legacy gcp-staging URL.
//
// Usage:
//   SANDBOX_CONTROL_TOKEN=... node scripts/sandbox-seed.mjs
//   node scripts/sandbox-seed.mjs --self-test    # offline prod-guard self-test
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertSandboxConfig, assertSandboxUrl, guardOrExit, readJsoncFile } from './sandbox-guard.mjs';

// Safe Stripe Connect + USD sandbox defaults — every key MUST exist in src/settings.ts SETTING_DEFS
// or src/sandbox/ai.ts SANDBOX_SETTING_DEFS (validated by tests/sandbox-config.test.mjs).
export const SANDBOX_SEED_SETTINGS = {
  content_ai_daily: '0',
  dup_ai_daily: '0',
  open_impl_ai_daily: '0',
  assistant_daily_messages: '40',
  player_assistant_daily_messages: '20',
  reddit_pixel_id: '"a2_sandbox_mock"',
  assistant_enabled: 'true',
  player_assistant_enabled: 'true',
  social_enabled: 'true',
  parties_enabled: 'true',
  party_voice_enabled: 'false',
  usd_prices_confirmed: 'true',
  min_paid_price_cents: '99',
  paid_games_enabled: 'true',
  sandbox_real_ai_enabled: 'false',
  sandbox_real_ai_daily_limit: '25',
};

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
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

  // 1. Seed safe Stripe Connect + USD Sandbox settings in gcp-sandbox-db
  if (!skipD1) {
    const nowMs = Date.now();
    const sql = Object.entries(SANDBOX_SEED_SETTINGS)
      .map(([k, v]) => `INSERT INTO settings (key, value, updated_at) VALUES ('${k}', '${v.replace(/'/g, "''")}', ${nowMs}) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at;`)
      .join(' ');
    console.log('==> Seeding safe Stripe Connect + USD sandbox settings on gcp-sandbox-db...');
    const r = spawnSync(
      process.execPath,
      [wranglerBin, 'd1', 'execute', 'gcp-sandbox-db', '--remote', '-c', 'wrangler.sandbox.jsonc', '--command', sql],
      { cwd: root, stdio: 'inherit' },
    );
    if (r.status !== 0) process.exit(r.status || 1);
  }

  const cfAccessHeaders = process.env.CF_ACCESS_CLIENT_ID && process.env.CF_ACCESS_CLIENT_SECRET
    ? { 'CF-Access-Client-Id': process.env.CF_ACCESS_CLIENT_ID, 'CF-Access-Client-Secret': process.env.CF_ACCESS_CLIENT_SECRET }
    : {};

  // 2. Verify /__sandbox/health matches frozen Stripe Connect + USD contract
  console.log(`==> Checking ${playOrigin}/__sandbox/health...`);
  const healthRes = await fetch(`${playOrigin}/__sandbox/health`, {
    headers: { ...cfAccessHeaders, authorization: `Bearer ${controlToken}` },
  });
  const health = await healthRes.json().catch(() => null);
  if (!healthRes.ok || !health || health.stage !== 'sandbox' || health.currency !== 'usd' || health.payment_model !== 'stripe_connect_direct') {
    console.error(`[FAIL] /__sandbox/health returned ${healthRes.status}:`, health);
    process.exit(1);
  }
  if (Array.isArray(health.problems) && health.problems.length) {
    console.error('[FAIL] Sandbox health reported safety problems:', health.problems);
    process.exit(1);
  }
  console.log('[OK] Health:', JSON.stringify(health));

  // 3. Smoke-check scheduled Lane A via /__sandbox/cron
  console.log('==> Verifying scheduled cron execution via POST /__sandbox/cron...');
  const cronRes = await fetch(`${playOrigin}/__sandbox/cron`, {
    method: 'POST',
    headers: { ...cfAccessHeaders, authorization: `Bearer ${controlToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ cron: '*/10 * * * *' }),
  });
  const cronJson = await cronRes.json().catch(() => null);
  if (!cronRes.ok) {
    console.error(`[FAIL] /__sandbox/cron returned ${cronRes.status}:`, cronJson);
    process.exit(1);
  }
  console.log('[OK] Sandbox seeded cleanly:', JSON.stringify(cronJson));
}

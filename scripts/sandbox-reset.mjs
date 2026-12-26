// Resets synthetic test state, mock inboxes, and active faults on HearthCade Sandbox (`npm run sandbox:reset`).
// Strictly refuses any production or legacy gcp-staging URL.
//
// Usage:
//   SANDBOX_CONTROL_TOKEN=... node scripts/sandbox-reset.mjs
//   SANDBOX_CONTROL_TOKEN=... node scripts/sandbox-reset.mjs --prefix sbx_e2e_123
//   node scripts/sandbox-reset.mjs --self-test
import { assertSandboxUrl, guardOrExit } from './sandbox-guard.mjs';

const argv = process.argv.slice(2);
if (argv.includes('--self-test')) {
  guardOrExit(() => {
    assertSandboxUrl('https://sandbox.hearthcade.com', 'SANDBOX_PLAY_ORIGIN');
    let blocked = false;
    try { assertSandboxUrl('https://creator.hearthcade.com', 'prod-check'); } catch { blocked = true; }
    if (!blocked) throw new Error('prod guard failed to block creator.hearthcade.com');
  });
  console.log('[PASS] sandbox-reset.mjs self-test OK');
  process.exit(0);
}

let prefix = '';
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--prefix' && argv[i + 1]) prefix = argv[++i];
  else if (argv[i].startsWith('--prefix=')) prefix = argv[i].slice(9);
}

const playOrigin = (process.env.SANDBOX_PLAY_ORIGIN || 'https://sandbox.hearthcade.com').replace(/\/+$/, '');
const controlToken = process.env.SANDBOX_CONTROL_TOKEN || '';

guardOrExit(() => assertSandboxUrl(playOrigin, 'SANDBOX_PLAY_ORIGIN'));

if (!controlToken || controlToken.length < 16) {
  console.error('Set SANDBOX_CONTROL_TOKEN (>= 16 chars) before running sandbox:reset.');
  process.exit(2);
}

const cfAccessHeaders = process.env.CF_ACCESS_CLIENT_ID && process.env.CF_ACCESS_CLIENT_SECRET
  ? { 'CF-Access-Client-Id': process.env.CF_ACCESS_CLIENT_ID, 'CF-Access-Client-Secret': process.env.CF_ACCESS_CLIENT_SECRET }
  : {};

const qs = prefix ? `?prefix=${encodeURIComponent(prefix)}` : '';
const delRes = await fetch(`${playOrigin}/__sandbox/state${qs}`, {
  method: 'DELETE',
  headers: { ...cfAccessHeaders, authorization: `Bearer ${controlToken}`, 'content-type': 'application/json' },
  body: JSON.stringify({ ...(prefix ? { prefix } : {}), clear_inboxes: true, clear_faults: true }),
});
const delJson = await delRes.json().catch(() => null);
if (!delRes.ok || !delJson?.ok) {
  console.error(`[FAIL] DELETE /__sandbox/state returned ${delRes.status}:`, delJson);
  process.exit(1);
}
console.log('[OK] Reset result:', JSON.stringify(delJson));

const verifyRes = await fetch(`${playOrigin}/__sandbox/state${qs}`, {
  headers: { ...cfAccessHeaders, authorization: `Bearer ${controlToken}` },
});
const verifyJson = await verifyRes.json().catch(() => null);
console.log('[OK] Post-reset state:', JSON.stringify(verifyJson));

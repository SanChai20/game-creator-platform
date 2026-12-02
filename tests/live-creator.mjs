// A creator account for the live ACP tests (tests/acp-live.mjs, acp-team-live.mjs, acp-start-live.mjs), on a fresh local
// D1 or a reused one (audit T-01).
//
// The first test run on a database claims the admin (ADMIN_CLAIM_TOKEN, "dev-claim" locally): that account is a
// creator. Admin changes need two-factor sign-in (setting admin_strong_auth), so the claiming account turns it on and
// its email and authenticator secret are kept in a file in the temp folder, one per BASE. Every later run signs in as
// that admin (email code, then an authenticator code) and grants its new account a lifetime license. ADMIN_EMAIL and
// ADMIN_TOTP_SECRET name another admin instead.
import { createHash, createHmac } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function base32(s) {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567', out = [];
  let bits = 0, v = 0;
  for (const ch of String(s).toUpperCase().replace(/[^A-Z2-7]/g, '')) { v = (v << 5) | A.indexOf(ch); bits += 5; if (bits >= 8) { out.push((v >>> (bits - 8)) & 255); bits -= 8; } }
  return Buffer.from(out);
}
/** The authenticator code for a base32 secret (SHA-1, 6 digits, 30 s: src/two-factor.ts). */
export function totp(secret, at = Date.now()) {
  const step = Buffer.alloc(8); step.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const h = createHmac('sha1', base32(secret)).update(step).digest(), o = h[h.length - 1] & 15;
  return String(((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000)).padStart(6, '0');
}
const savedFile = (base) => join(tmpdir(), `hearthcade-live-admin-${createHash('sha256').update(base).digest('hex').slice(0, 12)}.json`);
/**
 * A code not used yet: the next 30-second step when the one now was just used (an authenticator code works once). The
 * steps used are kept in a file next to the admin's, so the next test file, a new process, does not send one again.
 */
const usedFile = (secret) => join(tmpdir(), `hearthcade-live-totp-${createHash('sha256').update(secret).digest('hex').slice(0, 12)}.json`);
async function freshCode(secret) {
  const step = () => Math.floor(Date.now() / 30_000);
  let last = 0;
  try { last = Number(JSON.parse(readFileSync(usedFile(secret), 'utf8')).step) || 0; } catch { /* none used yet */ }
  while (step() <= last) await sleep(1000);
  const now = step();
  writeFileSync(usedFile(secret), JSON.stringify({ step: now }), { mode: 0o600 });
  return totp(secret, now * 30_000);
}

/**
 * Makes `owner` (signed in, a new account) a creator, or answers false when it cannot. `client()` makes another
 * cookie-keeping client; `lastMail(to, re)` reads the email the local Worker kept (DEV_MAIL=1).
 */
export async function ensureCreator({ base, owner, email, client, lastMail, must }) {
  const claim = await owner.post('/api/claim-admin', { token: process.env.ADMIN_CLAIM_TOKEN || 'dev-claim' });
  let me = must(await owner.get('/api/me')).user;
  if (claim.status === 200 && me.role === 'admin') {
    // the first admin: two-factor on, so it can grant licenses to the accounts of later runs
    const setup = await owner.post('/api/account/2fa/setup', {});
    if (setup.status === 200 && setup.json?.secret) {
      const on = await owner.post('/api/account/2fa/enable', { code: await freshCode(setup.json.secret) });
      if (on.status === 200) writeFileSync(savedFile(base), JSON.stringify({ email, secret: setup.json.secret }), { mode: 0o600 });
    }
  }
  if (me.creator) return true;
  const saved = process.env.ADMIN_EMAIL ? { email: process.env.ADMIN_EMAIL, secret: process.env.ADMIN_TOTP_SECRET || '' }
    : existsSync(savedFile(base)) ? JSON.parse(readFileSync(savedFile(base), 'utf8')) : null;
  if (!saved?.email) return false;
  const admin = client();
  const { challenge } = must(await admin.post('/api/auth/login', { email: saved.email }));
  const code = (await lastMail(saved.email, /sign-in code is \d{6}/)).text.match(/sign-in code is (\d{6})/)[1];
  const v = must(await admin.post('/api/auth/login/verify', { challenge, code }));
  if (v.two_factor) {
    if (!saved.secret) return false;
    must(await admin.post('/api/auth/login/code', { challenge: v.challenge, code: await freshCode(saved.secret) }));
  }
  const r = await admin.call('PATCH', `/api/admin/users/${me.id}`, { license: 'lifetime' });
  if (r.status !== 200) { console.log('  (the admin could not grant a license:', r.status, String(r.text).slice(0, 200) + ')'); return false; }
  me = must(await owner.get('/api/me')).user;
  return !!me.creator;
}

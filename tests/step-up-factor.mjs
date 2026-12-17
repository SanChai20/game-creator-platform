// Step-up confirmation with a second factor (sanchai, 2026-12-14): an account with an authenticator app or a passkey
// confirms important actions with it, not with an emailed code, unless its owner chose the emailed code on the account
// page; moving to the emailed code takes the second factor. Real migrations, in-memory SQLite, the api router.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';
import { createHash } from 'node:crypto';

const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);
const { api } = await import('../src/routes/api.ts');
const { deviceApi } = await import('../src/routes/device.ts');
const { acpApi } = await import('../src/acp.ts');
const { Hono } = await import('hono');

function d1() {
  const sql = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(f, dir), 'utf8'));
  const stmt = (q, args = []) => ({
    bind: (...a) => stmt(q, a),
    first: async () => sql.prepare(q).get(...args) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...args) }),
    run: async () => { const r = sql.prepare(q).run(...args); return { meta: { changes: Number(r.changes) } }; },
  });
  const batch = async (list) => { sql.exec('BEGIN'); try { const out = []; for (const s of list) out.push(await s.run()); sql.exec('COMMIT'); return out; } catch (e) { sql.exec('ROLLBACK'); throw e; } };
  return { prepare: (q) => stmt(q), batch, sql };
}

const SITES = { play: 'https://hearthcade.com', creator: 'https://creator.hearthcade.com', admin: 'https://admin.hearthcade.com', split: true, rootDomain: 'hearthcade.com' };
const KV = () => { const m = new Map(); return { get: async (k) => m.get(k) ?? null, put: async (k, v) => { m.set(k, v); }, delete: async (k) => { m.delete(k); } }; };
function world({ totp = false, passkey = false, mfaAt = null, stepUp = null, site = 'creator', creator = false } = {}) {
  const DB = d1(), env = { DB, KV: KV(), SESSION_SECRET: 'test-secret', EMAIL: { send: async () => {} } }, t = Date.now(), q = (s, ...a) => DB.sql.prepare(s).run(...a);
  q("INSERT INTO users (id, email, name, pw_hash, role, status, created_at, totp_enabled_at, step_up, creator, creator_plan) VALUES ('u1', 'a@x.io', 'Ann', '', 'user', 'active', 1, ?, ?, ?, ?)", totp ? 1 : null, stepUp, creator ? 1 : 0, creator ? 'lifetime' : null);
  if (passkey) q("INSERT INTO passkeys (id, user_id, name, public_key, alg, created_at) VALUES ('pk1', 'u1', 'key', 'k', -7, 1)");
  const cookie = site === 'admin' ? '__Host-gcp_admin=tok' : '__Secure-gcp_session=tok';
  // signed in (or confirmed by email) a minute ago: confirmed_at is fresh
  q('INSERT INTO sessions (id, user_id, created_at, expires_at, mfa_at, confirmed_at) VALUES (?, ?, ?, ?, ?, ?)', createHash('sha256').update('tok').digest('hex'), 'u1', t, t + 86400_000, mfaAt, t - 60_000);
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', DB.sql.prepare('SELECT * FROM users WHERE id = ?').get('u1'));
    c.set('sites', SITES); c.set('site', site); c.set('origin', SITES.play); c.set('reqOrigin', new URL(c.req.url).origin);
    await next();
  });
  app.route('/api/device', deviceApi);
  app.route('/api/acp', acpApi);
  app.route('/api', api);
  app.onError((e) => Response.json({ error: e.message, code: e.code }, { status: e.status || 500 }));
  const callJson = async (method, path, body = {}) => { const r = await app.request(SITES[site] + '/api' + path, { method, body: JSON.stringify(body), headers: { cookie, 'content-type': 'application/json' } }, env); const data = await r.json().catch(() => ({})); return { status: r.status, code: data.code, data }; };
  const call = async (method, path, body = {}) => { const r = await callJson(method, path, body); return { status: r.status, code: r.code }; };
  const seedDevice = (code = 'BCDF-GHJK') => q("INSERT INTO device_codes (id, user_code, client_name, status, created_at, expires_at) VALUES (?, ?, 'Agent', 'pending', ?, ?)", 'dc_' + code, code, t, t + 600_000);
  const seedPair = (code = 'JKLM-NPQR') => q("INSERT INTO acp_pairs (id, code, host, agent, status, created_at, expires_at) VALUES (?, ?, 'mac', 'Agent', 'pending', ?, ?)", 'ap_' + code, code, t, t + 600_000);
  return { DB, call, callJson, q, seedDevice, seedPair, stepUp: () => DB.sql.prepare("SELECT step_up FROM users WHERE id = 'u1'").get().step_up };
}
// requireConfirmed runs first, then a wrong authenticator code: 401 bad_code means the step-up passed
const probe = (w) => w.call('POST', '/account/2fa/recovery-codes', { code: '000000' });

test('a creator with an authenticator app confirms with it: an email-code confirmation is not enough', async () => {
  const r1 = await probe(world({ totp: true }));
  assert.deepEqual({ status: r1.status, code: r1.code }, { status: 403, code: 'mfa_required' });
  const r2 = await probe(world({ totp: true, mfaAt: Date.now() - 60_000 }));
  assert.deepEqual({ status: r2.status, code: r2.code }, { status: 401, code: 'bad_code' });
  // a second factor older than ten minutes is not fresh
  const r3 = await probe(world({ totp: true, mfaAt: Date.now() - 11 * 60_000 }));
  assert.deepEqual({ status: r3.status, code: r3.code }, { status: 403, code: 'mfa_required' });
});

test('a passkey-only account signed in with an emailed code confirms with the passkey', async () => {
  const w = world({ passkey: true });
  const r = await w.call('POST', '/account/delete', {});
  assert.deepEqual({ status: r.status, code: r.code }, { status: 403, code: 'mfa_required' });
});

test('an account without a second factor keeps the emailed confirmation', async () => {
  const r = await world().call('POST', '/account/delete', {});
  assert.equal(r.status, 200, JSON.stringify(r));
});

test('the owner can choose the emailed code; switching to it takes the second factor, switching back does not', async () => {
  const w = world({ totp: true });
  assert.deepEqual(await w.call('PUT', '/account/step-up', { method: 'email' }), { status: 403, code: 'mfa_required' });
  assert.equal(w.stepUp(), null);
  const v = world({ totp: true, mfaAt: Date.now() });
  assert.equal((await v.call('PUT', '/account/step-up', { method: 'email' })).status, 200);
  assert.equal(v.stepUp(), 'email');
  assert.equal((await v.call('PUT', '/account/step-up', { method: 'factor' })).status, 200);
  assert.equal(v.stepUp(), null);
  assert.equal((await v.call('PUT', '/account/step-up', { method: 'sms' })).status, 400);
});

test('with the emailed code chosen, step-ups accept it, but payout changes still need the second factor', async () => {
  const w = world({ totp: true, stepUp: 'email', creator: true });
  assert.deepEqual({ status: (await probe(w)).status, code: (await probe(w)).code }, { status: 401, code: 'bad_code' });
  const payout = await w.call('PUT', '/console/payout-profile', {});
  assert.deepEqual({ status: payout.status, code: payout.code }, { status: 403, code: 'mfa_required' });
  const back = await w.call('PUT', '/account/step-up', { method: 'factor' });
  assert.deepEqual({ status: back.status, code: back.code }, { status: 200, code: undefined });
});

test('the admin site keeps its own rules', async () => {
  const r = await probe(world({ totp: true, site: 'admin' }));
  assert.deepEqual({ status: r.status, code: r.code }, { status: 401, code: 'bad_code' });
});

test('POST /api/device/:code requires second factor when TOTP or passkey is enabled unless step_up is email', async () => {
  for (const opts of [{ totp: true }, { passkey: true }]) {
    const w = world(opts);
    w.seedDevice('BCDF-GHJK');
    const r = await w.call('POST', '/device/BCDF-GHJK', { decision: 'approve', project_scope: 'all' });
    assert.deepEqual({ status: r.status, code: r.code }, { status: 403, code: 'mfa_required' });
    assert.equal(w.DB.sql.prepare("SELECT status FROM device_codes WHERE user_code = 'BCDF-GHJK'").get().status, 'pending');
    // deny does not require step-up
    assert.equal((await w.call('POST', '/device/BCDF-GHJK', { decision: 'deny' })).status, 200);
  }
  const stale = world({ totp: true, mfaAt: Date.now() - 11 * 60_000 });
  stale.seedDevice('BCDF-GHJL');
  const sr = await stale.call('POST', '/device/BCDF-GHJL', { decision: 'approve', project_scope: 'all' });
  assert.deepEqual({ status: sr.status, code: sr.code }, { status: 403, code: 'mfa_required' });

  const fresh = world({ totp: true, mfaAt: Date.now() - 60_000 });
  fresh.seedDevice('BCDF-GHJM');
  assert.equal((await fresh.call('POST', '/device/BCDF-GHJM', { decision: 'approve', project_scope: 'all' })).status, 200);
  assert.equal(fresh.DB.sql.prepare("SELECT status FROM device_codes WHERE user_code = 'BCDF-GHJM'").get().status, 'approved');

  const emailChoice = world({ totp: true, stepUp: 'email' });
  emailChoice.seedDevice('BCDF-GHJN');
  assert.equal((await emailChoice.call('POST', '/device/BCDF-GHJN', { decision: 'approve', project_scope: 'all' })).status, 200);
});

test('POST /api/acp/pair/:code requires second factor when TOTP or passkey is enabled unless step_up is email', async () => {
  for (const opts of [{ creator: true, totp: true }, { creator: true, passkey: true }]) {
    const w = world(opts);
    w.seedPair('JKLM-NPQR');
    const r = await w.call('POST', '/acp/pair/JKLM-NPQR', { decision: 'approve', project_scope: 'all' });
    assert.deepEqual({ status: r.status, code: r.code }, { status: 403, code: 'mfa_required' });
    assert.equal(w.DB.sql.prepare("SELECT status FROM acp_pairs WHERE code = 'JKLM-NPQR'").get().status, 'pending');
  }
  const stale = world({ creator: true, totp: true, mfaAt: Date.now() - 11 * 60_000 });
  stale.seedPair('JKLM-NPQS');
  const sr = await stale.call('POST', '/acp/pair/JKLM-NPQS', { decision: 'approve', project_scope: 'all' });
  assert.deepEqual({ status: sr.status, code: sr.code }, { status: 403, code: 'mfa_required' });

  const fresh = world({ creator: true, passkey: true, mfaAt: Date.now() - 60_000 });
  fresh.seedPair('JKLM-NPQT');
  assert.equal((await fresh.call('POST', '/acp/pair/JKLM-NPQT', { decision: 'approve', project_scope: 'all' })).status, 200);
  assert.equal(fresh.DB.sql.prepare("SELECT status FROM acp_pairs WHERE code = 'JKLM-NPQT'").get().status, 'approved');

  const emailChoice = world({ creator: true, totp: true, stepUp: 'email' });
  emailChoice.seedPair('JKLM-NPQV');
  assert.equal((await emailChoice.call('POST', '/acp/pair/JKLM-NPQV', { decision: 'approve', project_scope: 'all' })).status, 200);
});

test('/account/confirm/send and /account/confirm reject with 403 when stepUpByFactor is true, and work when step_up is email', async () => {
  for (const opts of [{ totp: true }, { passkey: true }]) {
    const w = world(opts);
    const s = await w.call('POST', '/account/confirm/send', {});
    assert.deepEqual({ status: s.status, code: s.code }, { status: 403, code: 'mfa_required' });
    const c = await w.call('POST', '/account/confirm', { challenge: 'c', code: '123456' });
    assert.deepEqual({ status: c.status, code: c.code }, { status: 403, code: 'mfa_required' });
  }
  const emailChoice = world({ totp: true, stepUp: 'email' });
  const sent = await emailChoice.callJson('POST', '/account/confirm/send', {});
  assert.equal(sent.status, 200);
  const bad = await emailChoice.call('POST', '/account/confirm', { challenge: sent.data.challenge, code: '000000' });
  assert.deepEqual(bad, { status: 401, code: 'bad_email_code' });
});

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
function world({ totp = false, passkey = false, mfaAt = null, stepUp = null, site = 'creator' } = {}) {
  const DB = d1(), env = { DB, KV: KV(), SESSION_SECRET: 'test-secret' }, t = Date.now(), q = (s, ...a) => DB.sql.prepare(s).run(...a);
  q("INSERT INTO users (id, email, name, pw_hash, role, status, created_at, totp_enabled_at, step_up) VALUES ('u1', 'a@x.io', 'Ann', '', 'user', 'active', 1, ?, ?)", totp ? 1 : null, stepUp);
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
  app.route('/api', api);
  app.onError((e) => Response.json({ error: e.message, code: e.code }, { status: e.status || 500 }));
  const call = async (method, path, body = {}) => { const r = await app.request(SITES[site] + '/api' + path, { method, body: JSON.stringify(body), headers: { cookie, 'content-type': 'application/json' } }, env); return { status: r.status, code: (await r.json().catch(() => ({}))).code }; };
  return { DB, call, stepUp: () => DB.sql.prepare("SELECT step_up FROM users WHERE id = 'u1'").get().step_up };
}
// requireConfirmed runs first, then a wrong authenticator code: 401 bad_code means the step-up passed
const probe = (w) => w.call('POST', '/account/2fa/recovery-codes', { code: '000000' });

test('a creator with an authenticator app confirms with it: an email-code confirmation is not enough', async () => {
  assert.deepEqual(await probe(world({ totp: true })), { status: 403, code: 'mfa_required' });
  assert.deepEqual(await probe(world({ totp: true, mfaAt: Date.now() - 60_000 })), { status: 401, code: 'bad_code' });
  // a second factor older than ten minutes is not fresh
  assert.deepEqual(await probe(world({ totp: true, mfaAt: Date.now() - 11 * 60_000 })), { status: 403, code: 'mfa_required' });
});

test('a passkey-only account signed in with an emailed code confirms with the passkey', async () => {
  const w = world({ passkey: true });
  assert.deepEqual(await w.call('POST', '/account/delete', {}), { status: 403, code: 'mfa_required' });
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
  const w = world({ totp: true, stepUp: 'email' });
  assert.deepEqual(await probe(w), { status: 401, code: 'bad_code' });
  assert.deepEqual(await w.call('PUT', '/console/payout-profile', {}), { status: 403, code: 'mfa_required' });
  assert.deepEqual(await w.call('PUT', '/account/step-up', { method: 'factor' }), { status: 200, code: undefined });
});

test('the admin site keeps its own rules', async () => {
  assert.deepEqual(await probe(world({ totp: true, site: 'admin' })), { status: 401, code: 'bad_code' });
});

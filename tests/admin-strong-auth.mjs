// External audit acd110b, R01: an admin change needs proof that this sign-in used a second factor, not only that the
// account has one; the sensitive changes need a fresh proof. Real migrations, in-memory SQLite, the admin router.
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
const { admin } = await import('../src/routes/admin.ts');
const { userFromRequest } = await import('../src/auth.ts');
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
function world({ totp = true, mfaAt = null, confirmedAt = null } = {}) {
  const DB = d1(), env = { DB, SESSION_SECRET: 'test-secret' }, t = Date.now(), q = (s, ...a) => DB.sql.prepare(s).run(...a);
  q("INSERT INTO users (id, email, name, pw_hash, role, status, created_at, totp_enabled_at) VALUES ('u_a', 'a@x', 'Admin', '', 'admin', 'active', 1, ?)", totp ? 1 : null);
  if (!totp) q("INSERT INTO passkeys (id, user_id, name, public_key, alg, created_at) VALUES ('pk1', 'u_a', 'key', 'k', -7, 1)");
  const login = createHash('sha256').update('tok').digest('hex');
  q('INSERT INTO sessions (id, user_id, created_at, expires_at, mfa_at, confirmed_at, site) VALUES (?, ?, ?, ?, ?, ?, ?)', login, 'u_a', t, t + 86400_000, mfaAt, confirmedAt, 'admin');
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: 'u_a', name: 'Admin', role: 'admin', totp_enabled_at: totp ? 1 : null });
    c.set('sites', SITES); c.set('site', 'admin'); c.set('origin', SITES.admin); c.set('reqOrigin', new URL(c.req.url).origin);
    await next();
  });
  app.route('/api/admin', admin);
  app.onError((e) => Response.json({ error: e.message, code: e.code }, { status: e.status || 500 }));
  const call = async (method, path, body = {}) => { const r = await app.request('https://admin.hearthcade.com/api' + path, { method, body: method === 'GET' ? undefined : JSON.stringify(body), headers: { cookie: '__Host-gcp_admin=tok', 'content-type': 'application/json' } }, env); return { status: r.status, body: await r.json().catch(() => null) }; };
  return { DB, call, q };
}

test('R01: an email-code sign-in of a passkey admin cannot make admin changes until it uses the passkey', async () => {
  const w = world({ totp: false, mfaAt: null, confirmedAt: Date.now() });
  const r = await w.call('PUT', '/admin/collections/x', { staff_pick: true });
  assert.deepEqual([r.status, r.body.code], [403, 'mfa_required']);
  // reads need it too (review 2026-12-15 Z10): user emails, payout details and risk cases are not shown to an email-code sign-in
  const g = await w.call('GET', '/admin/log');
  assert.deepEqual([g.status, g.body.code], [403, 'mfa_required']);
});

test('R01: a sensitive change needs a fresh second factor; an emailed confirmation is not one', async () => {
  const old = world({ mfaAt: Date.now() - 3600_000, confirmedAt: Date.now() });
  const r = await old.call('PUT', '/admin/settings', {});
  assert.deepEqual([r.status, r.body.code], [403, 'mfa_required']);
  // an ordinary change goes on with the earlier proof
  assert.notEqual((await old.call('PUT', '/admin/collections/x', { staff_pick: true })).body?.code, 'mfa_required');
  const fresh = world({ mfaAt: Date.now() });
  assert.notEqual((await fresh.call('PUT', '/admin/settings', {})).body?.code, 'mfa_required');
});

test('R01: releases, game status and refund reviews count as sensitive', async () => {
  const w = world({ mfaAt: Date.now() - 3600_000 });
  for (const [m, p] of [['PATCH', '/admin/games/g1'], ['POST', '/admin/games/g1/release/1/publish'], ['POST', '/admin/games/g1/release/1/waivers'], ['POST', '/admin/users/u1/refund-review'], ['POST', '/admin/reviews/g1/1']]) {
    const r = await w.call(m, p, {});
    assert.equal(r.body?.code, 'mfa_required', `${m} ${p}`);
  }
});

test('admin site isolation: an app session token placed into __Host-gcp_admin on admin.hearthcade.com is rejected (401)', async () => {
  const DB = d1(), env = { DB, SESSION_SECRET: 'test-secret' }, t = Date.now();
  DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at, totp_enabled_at) VALUES ('u_a', 'a@x', 'Admin', '', 'admin', 'active', 1, 1)").run();
  const appHash = createHash('sha256').update('app_tok').digest('hex');
  const adminHash = createHash('sha256').update('admin_tok').digest('hex');
  DB.sql.prepare('INSERT INTO sessions (id, user_id, created_at, expires_at, mfa_at, confirmed_at, site) VALUES (?, ?, ?, ?, ?, ?, ?)').run(appHash, 'u_a', t, t + 86400_000, t, t, 'app');
  DB.sql.prepare('INSERT INTO sessions (id, user_id, created_at, expires_at, mfa_at, confirmed_at, site) VALUES (?, ?, ?, ?, ?, ?, ?)').run(adminHash, 'u_a', t, t + 86400_000, t, t, 'admin');

  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', await userFromRequest(c.env, c.req.raw, 'admin'));
    c.set('sites', SITES); c.set('site', 'admin'); c.set('origin', SITES.admin); c.set('reqOrigin', new URL(c.req.url).origin);
    await next();
  });
  app.route('/api/admin', admin);
  app.onError((e) => Response.json({ error: e.message, code: e.code }, { status: e.status || 500 }));

  const reqWith = (method, path, cookie, body) => app.request('https://admin.hearthcade.com/api' + path, {
    method,
    ...(body ? { body: JSON.stringify(body) } : {}),
    headers: { cookie, 'content-type': 'application/json' },
  }, env);

  // app session presented as __Host-gcp_admin is rejected at authentication (401)
  const getBlocked = await reqWith('GET', '/admin/log', '__Host-gcp_admin=app_tok');
  assert.equal(getBlocked.status, 401);
  const putBlocked = await reqWith('PUT', '/admin/settings', '__Host-gcp_admin=app_tok', {});
  assert.equal(putBlocked.status, 401);

  // admin session works on admin, and cannot be used on play/creator
  assert.equal((await reqWith('GET', '/admin/log', '__Host-gcp_admin=admin_tok')).status, 200);
  assert.equal(await userFromRequest(env, new Request('https://hearthcade.com/api/account', { headers: { cookie: '__Secure-gcp_session=admin_tok' } }), 'play'), null);
});

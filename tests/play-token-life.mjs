// Play tokens last 30 minutes (src/routes/rt.ts). Renewing one that ran out while the page slept, or for a file a page
// asked for with an old address, works only while the session goes on: the same sign-in, a paid game still owned, not a
// trial, and not longer than the grace. The platform's own /renew route over the real migrations.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

// the routes pull in Durable Object classes: a stand-in for the Workers runtime's base classes
const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}');
register('data:text/javascript,' + encodeURIComponent(`export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }`));
register('./ts-hook.mjs', import.meta.url);
const { rt, PLAY_SESSION_S, GUEST_SESSION_S } = await import('../src/routes/rt.ts');
const { playKey } = await import('../src/deploy.ts');
const { Hono } = await import('hono');
// errors answered as the platform answers them (src/index.ts): the AppError's status and code
const app = new Hono().route('/', rt);
app.onError((e) => Response.json({ error: e.message, code: e.code }, { status: e.status || 500 }));
const { signPlayToken, verifyPlayToken, STALE_GRACE_S } = await import('../src/runtime/game-worker.js');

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
  return { prepare: (q) => stmt(q), batch: async (list) => { const out = []; for (const s of list) out.push(await s.run()); return out; }, sql };
}

const now = () => Math.floor(Date.now() / 1000);
async function world({ price = 0 } = {}) {
  const DB = d1(), env = { DB, SESSION_SECRET: 'test-secret' }, t = Date.now();
  DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('game01', 'u_maker', 'g', 'G', 'live', ?, 0, 0)").run(price);
  DB.sql.prepare("INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES ('login_a', 'u_alice', ?, ?)").run(t, t + 86400000);
  DB.sql.prepare("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at, login_id) VALUES ('ps_a', 'game01', 1, 'live', 'u_alice', 'player', ?, ?, 'login_a')").run(t, t);
  const key = await playKey(env, 'game01', 'live');
  const token = (x, extra = {}) => signPlayToken({ g: 'game01', e: 'live', u: 'u_alice', n: 'Alice', k: 'player', s: 'ps_a', x, ...extra }, key);
  const renew = async (t) => { const r = await app.request('/renew', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ t }) }, env); return { status: r.status, body: await r.json() }; };
  return { DB, env, key, token, renew };
}

test('tokens last 30 minutes, for accounts and guests', () => {
  assert.equal(PLAY_SESSION_S, 1800); assert.equal(GUEST_SESSION_S, 1800);
  assert.ok(STALE_GRACE_S >= 6 * 3600, 'a page asleep for hours can still renew');
});

test('a token that ran out while the page slept is renewed for the same player and session, for 30 minutes', async () => {
  const w = await world();
  const r = await w.renew(await w.token(now() - 45 * 60));
  assert.equal(r.status, 200);
  const p = await verifyPlayToken(r.body.token, w.key, 'game01', 'live');
  assert.ok(p && !p.stale); assert.equal(p.u, 'u_alice'); assert.equal(p.s, 'ps_a');
  assert.ok(Math.abs(p.x - now() - 1800) <= 2);
  // a fresh one is not renewed early, as before
  assert.equal((await w.renew(r.body.token)).body.token, null);
});

test('no renewal after a sign-out, after a refund, for a trial, or past the grace', async () => {
  const w = await world();
  const stale = await w.token(now() - 60);
  w.DB.sql.prepare("UPDATE sessions SET expires_at = 0 WHERE id = 'login_a'").run();
  assert.equal((await w.renew(stale)).status, 401, 'signed out');

  const paid = await world({ price: 500 });
  assert.equal((await paid.renew(await paid.token(now() - 60))).status, 402, 'a paid game not owned');
  paid.DB.sql.prepare("INSERT INTO purchases (id, user_id, project_id, owner_id, status, price_cents, fee_cents, net_cents, created_at, provider, provider_ref) VALUES ('pu1', 'u_alice', 'game01', 'u_maker', 'paid', 500, 50, 450, 0, 'stripe', 'cs')").run();
  assert.equal((await paid.renew(await paid.token(now() - 60))).status, 200, 'owned: renewed');
  paid.DB.sql.prepare("UPDATE purchases SET status = 'refunded'").run();
  assert.equal((await paid.renew(await paid.token(now() - 60))).status, 402, 'refunded: no more');

  const tw = await world();
  // a token that drops or adds the trial mark of its session is not the session's (audit 2026-12-06 L-02)
  assert.equal((await tw.renew(await tw.token(now() - 60, { tr: 1 }))).status, 401, 'a trial mark the session does not have');
  tw.DB.sql.prepare("UPDATE plays SET trial = 1").run();
  assert.equal((await tw.renew(await tw.token(now() - 60, { tr: 1 }))).status, 409, 'a trial ends with its token');
  assert.equal((await tw.renew(await tw.token(now() - 60))).status, 401, 'a trial session re-signed without its mark');
  tw.DB.sql.prepare("UPDATE plays SET trial = 0").run();
  assert.equal((await tw.renew(await tw.token(now() - 60, { k: 'owner' }))).status, 401, 'a player session re-signed as the owner');
  assert.equal((await tw.renew(await tw.token(now() - STALE_GRACE_S - 60))).status, 401, 'past the grace');
});

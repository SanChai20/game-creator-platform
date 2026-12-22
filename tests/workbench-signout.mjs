// The workbench ends with the sign-ins that opened it (review 2026-12-22, finding 9; src/norulo.ts): a bench opened with
// a stolen cookie must not go on editing games after the owner signs out everywhere else or uses the emergency stop.
// The real Worker over every migration; the workbench service and the OAuth library's helpers are local stand-ins.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { load, d1 } from './audit-harness.mjs';

const say = console.log; console.log = (...a) => { if (!/^\[dev mail\]|^money alert/.test(String(a[0]))) say(...a); };
console.warn = () => {};
globalThis.WebSocketPair ??= class { constructor() { this[0] = {}; this[1] = {}; } };
const N = await load('src/norulo.ts'), auth = await load('src/auth.ts'), users = await load('src/services/users.ts');
const { default: worker } = await load('src/index.ts');
const { emergencyStopSafety } = await load('src/safety.ts'), { safetyEmergencySig } = await load('src/mail.ts');
const PLAY = 'https://hearthcade.test', CREATOR = 'https://creator.hearthcade.test', KEY = 'test-signing-key', DAY = 86400000;
const CTX = { waitUntil: (p) => { Promise.resolve(p).catch(() => {}); }, passThroughOnException() {} };

function world() {
  const kv = new Map(), DB = d1(), grants = new Map(), sent = [];
  let n = 0;
  const env = {
    DB, FILES: { list: async () => ({ objects: [], truncated: false }), delete: async () => {}, get: async () => null },
    OAUTH_KV: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, v); }, delete: async (k) => { kv.delete(k); }, list: async () => ({ keys: [], list_complete: true }) },
    SESSION_SECRET: 'test-session-secret-0123456789abcdef', DEV_MAIL: '1', DEPLOY_DRIVER: 'shared', PUBLIC_ORIGIN: PLAY, CREATOR_ORIGIN: CREATOR, ADMIN_ORIGIN: 'https://admin.hearthcade.test',
    NORULO_API_KEY: 'nk', NORULO_TOKEN_SIGNING_KEY: KEY,
    OAUTH_PROVIDER: {
      createClient: async () => ({ clientId: 'c' + n }),
      completeAuthorization: async ({ userId }) => { const id = 'g' + ++n; grants.set(id, userId); await env.duringMint?.(); return { redirectTo: `${PLAY}/oauth/code?code=${userId}:${id}:x` }; },
      listUserGrants: async (u) => ({ items: [...grants].filter(([, x]) => x === u).map(([id]) => ({ id })) }),
      revokeGrant: async (id) => { grants.delete(id); },
    },
  };
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at, email_verified_at) VALUES ('u_v', 'v@example.test', 'V', '', 'user', 'active', 1, 1), ('u_w', 'w@example.test', 'W', '', 'user', 'active', 1, 1)");
  globalThis.fetch = async (u, o) => { if (String(u) !== `${N.NORULO_API}/v1/bench/sessions`) throw new Error('no network in tests'); sent.push(JSON.parse(o.body).external_user.id); return Response.json({ client_secret: 'cs' }); };
  const call = async (path, cookie, body = {}) => {
    const r = await worker.fetch(new Request(CREATOR + path, { method: 'POST', headers: { cookie, origin: CREATOR, 'content-type': 'application/json' }, body: JSON.stringify(body) }), env, CTX);
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const signIn = async (user = 'u_v') => (await auth.createSessionCookies(env, new Request(CREATOR), user, 'email', 'creator')).map((c) => c.split(';')[0]).filter((c) => !/=$/.test(c)).join('; ');
  /** Opens the bench and returns the id the workbench service would name in its assertions. */
  const open = async (cookie) => { const r = await call('/api/norulo/session', cookie); return r.status === 200 ? sent.at(-1) : `${r.status} ${r.body.code}`; };
  return { env, sql: DB.sql, grants, call, signIn, open, exchange: (sub) => exchange(env, sub) };
}
let jti = 0;
async function exchange(env, sub) {
  const b64 = (x) => Buffer.from(x).toString('base64url'), h = b64('{"alg":"HS256"}');
  const p = b64(JSON.stringify({ iss: N.NORULO_API, aud: `${PLAY}/oauth/norulo`, sub, jti: 'j' + ++jti, exp: Math.floor(Date.now() / 1000) + 120 }));
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const s = b64(new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(`${h}.${p}`))));
  const app = new Hono();
  app.use('*', async (c, next) => { c.set('origin', PLAY); await next(); });
  app.route('/oauth/norulo', N.noruloToken(async (_e, _c, _o, form) => Response.json({ access_token: form.get('code'), expires_in: 3600 })));
  const r = await app.request('/oauth/norulo', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange', subject_token: `${h}.${p}.${s}` }).toString() }, env, CTX);
  return r.status;
}

test('sign out everywhere else stops a bench another sign-in opened, for good', async () => {
  const w = world(), thief = await w.signIn(), bench = await w.open(thief);
  assert.equal(await w.exchange(bench), 200);
  const owner = await w.signIn();
  assert.equal((await w.call('/api/auth/sessions/end-others', owner)).status, 200);
  assert.equal(w.grants.size, 0, 'the access it had ends now');
  assert.equal(await w.exchange(bench), 400);
  const mine = await w.open(owner);
  assert.notEqual(mine, bench);
  assert.equal(await w.exchange(mine), 200, 'the owner opens it again');
  assert.equal(await w.exchange(bench), 400, 'which does not bring the old one back');
});

test('the only sign-in that opened a bench keeps it through sign out everywhere else', async () => {
  const w = world(); await w.signIn();
  const owner = await w.signIn(), bench = await w.open(owner);
  await w.exchange(bench);
  await w.call('/api/auth/sessions/end-others', owner);
  assert.equal(w.grants.size, 1);
  assert.equal(await w.exchange(bench), 200);
  assert.equal(await w.open(owner), bench, 'the same person to the workbench: its history stays');
});

test('the emergency stop and turning two-factor off stop every bench', async () => {
  const w = world(), bench = await w.open(await w.signIn());
  await w.exchange(bench);
  w.sql.prepare("INSERT INTO safety_checks (id, user_id, status, created_at) VALUES ('sc1', 'u_v', 'pending', ?)").run(Date.now());
  assert.equal((await emergencyStopSafety(w.env, 'sc1', await safetyEmergencySig(w.env, 'sc1', 'u_v'))).ok, true);
  assert.equal(w.grants.size, 0);
  const cookie = await w.signIn(), next = await w.open(cookie);
  assert.equal(await w.exchange(bench), 400);
  assert.equal(await w.exchange(next), 200);
  await users.disableTwoFactorAndRotateSession(w.env, new Request(CREATOR, { headers: { cookie } }), 'creator', 'u_v');
  assert.equal(await w.exchange(next), 400);
});

test('signing out ends the bench, and a sign-in that opened it and ended is still stopped later', async () => {
  const w = world(), first = await w.signIn(), bench = await w.open(first);
  await w.exchange(bench);
  await w.call('/api/auth/logout', first);
  assert.equal(w.grants.size, 0);
  assert.equal(await w.exchange(bench), 400);
  const owner = await w.signIn();
  assert.equal(await w.open(owner), bench, 'an ordinary sign-out keeps the history');
  await w.call('/api/auth/sessions/end-others', owner);
  assert.equal(await w.exchange(bench), 400);
  assert.equal(await w.exchange('u_w'), 400, 'an account that never opened one gets nothing');
});

test('an old sign-in confirms it is you before its first bench, as for connecting any agent', async () => {
  const w = world(), cookie = await w.signIn();
  w.sql.prepare('UPDATE sessions SET confirmed_at = ?1, created_at = ?1').run(Date.now() - 5 * DAY);
  assert.match(await w.open(cookie), /^403 confirm_required$/);
  w.sql.prepare('UPDATE sessions SET confirmed_at = ?').run(Date.now());
  assert.equal(await w.open(cookie), 'u_v');
  w.sql.prepare('UPDATE sessions SET confirmed_at = ?1').run(Date.now() - 5 * DAY);
  assert.equal(await w.open(cookie), 'u_v', 'once per sign-in');
});

test('a stop that lands while a token is being made leaves no access behind', async () => {
  const w = world(), bench = await w.open(await w.signIn()), owner = await w.signIn();
  w.env.duringMint = async () => { w.env.duringMint = null; await w.call('/api/auth/sessions/end-others', owner); };
  assert.equal(await w.exchange(bench), 400);
  assert.equal(w.grants.size, 0);
});

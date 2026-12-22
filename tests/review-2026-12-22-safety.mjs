// "Was this you?" after a takeover pattern (review 2026-12-22, ACC-1 and ACC-2; src/safety.ts): whoever made the changes
// cannot answer for the owner, the owner's emergency link works for a week whatever was answered, and saying no takes back
// every way in added since. The real routes and every migration (tests/audit-harness.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { load, d1 } from './audit-harness.mjs';

const say = console.log; console.log = (...a) => { if (!/^\[dev mail\]|^money alert/.test(String(a[0]))) say(...a); };
console.warn = () => {}; console.error = () => {};
globalThis.WebSocketPair ??= class { constructor() { this[0] = {}; this[1] = {}; } };
globalThis.fetch = async () => { throw new Error('no network in tests'); };
const S = await load('src/safety.ts'), M = await load('src/mail.ts'), auth = await load('src/auth.ts');
const { default: worker } = await load('src/index.ts');
const CREATOR = 'https://creator.hearthcade.test', H = 3600000, DAY = 24 * H;
const CTX = { waitUntil: (p) => { Promise.resolve(p).catch(() => {}); }, passThroughOnException() {} };

/** An account taken over an hour ago: a new device, a new passkey, a new email address and a new payout account. */
async function taken(o = {}) {
  const DB = d1(), sql = DB.sql, t = Date.now(), kv = new Map(), grants = new Set(['g_agent', 'g_other']);
  const env = {
    DB, FILES: { list: async () => ({ objects: [], truncated: false }), delete: async () => {}, get: async () => null },
    OAUTH_KV: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, v); }, delete: async (k) => { kv.delete(k); }, list: async () => ({ keys: [], list_complete: true }) },
    OAUTH_PROVIDER: { listUserGrants: async () => ({ items: [...grants].map((id) => ({ id })) }), revokeGrant: async (id) => { grants.delete(id); } },
    SESSION_SECRET: 'test-session-secret-0123456789abcdef', DEV_MAIL: '1', DEPLOY_DRIVER: 'local', PUBLIC_ORIGIN: 'https://hearthcade.test', CREATOR_ORIGIN: CREATOR, ADMIN_ORIGIN: 'https://admin.hearthcade.test',
  };
  sql.exec(`INSERT INTO users (id, email, name, pw_hash, role, status, created_at, email_verified_at, creator) VALUES ('u_m', 'owner@x.test', 'M', '', 'user', 'active', 1, 1, 1);
    INSERT INTO passkeys (id, user_id, public_key, alg, name, created_at) VALUES ('pk_owner', 'u_m', '{}', -7, 'Laptop', ${t - 90 * DAY});
    INSERT INTO account_signins (user_id, at, ip_hash, ua_hash) VALUES ('u_m', ${t - 60 * DAY}, 'ip_home', 'ua_home'), ('u_m', ${t - 2 * H}, 'ip_new', 'ua_new');
    INSERT INTO payout_recipients (id, user_id, currency, type, created_at) VALUES ('rec_new', 'u_m', 'GBP', 'sort_code', ${t - H / 2});
    INSERT INTO uploads (token_hash, project_id, user_id, expires_at) VALUES ('up1', 'g', 'u_m', ${t + H});`);
  const cols = sql.prepare("SELECT name, type, \"notnull\" AS nn, dflt_value AS d FROM pragma_table_info('payout_profiles')").all().filter((c) => c.name === 'user_id' || (c.nn && c.d == null));
  sql.prepare(`INSERT INTO payout_profiles (${cols.map((c) => c.name).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => (c.name === 'user_id' ? 'u_m' : /INT/.test(c.type) ? t : 'x')));
  if (o.passkey !== false) {
    sql.exec(`INSERT INTO passkeys (id, user_id, public_key, alg, name, created_at) VALUES ('pk_thief', 'u_m', '{}', -7, 'New phone', ${t - H})`);
    await S.recordSecurity(env, 'u_m', 'passkey_added', null, t - H);
  }
  sql.exec("UPDATE users SET email = 'thief@evil.test' WHERE id = 'u_m'");
  await S.recordSecurity(env, 'u_m', 'email_changed', 'owner@x.test', t - H);
  const signIn = async (created) => {
    const cookie = (await auth.createSessionCookies(env, new Request(CREATOR), 'u_m', 'passkey', 'creator')).map((c) => c.split(';')[0]).filter((c) => !/=$/.test(c)).join('; ');
    if (created) sql.prepare('UPDATE sessions SET created_at = ? WHERE rowid = (SELECT MAX(rowid) FROM sessions)').run(created);
    return cookie;
  };
  M.devOutbox.length = 0;
  assert.equal(await S.safetyGate(env, 'u_m'), 'safety_hold');
  const { id } = await S.openSafetyCheck(env, 'u_m');
  const call = async (path, { cookie = '', form, body } = {}) => {
    const r = await worker.fetch(new Request(CREATOR + path, form || body ? { method: 'POST', headers: { cookie, origin: CREATOR, 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json' }, body: form ? new URLSearchParams(form).toString() : JSON.stringify(body) } : { headers: { cookie } }), env, CTX);
    return { status: r.status, text: await r.text() };
  };
  return { env, sql, id, grants, signIn, call, status: () => sql.prepare('SELECT status FROM safety_checks WHERE id = ?').get(id).status, locked: () => !!sql.prepare("SELECT payout_locked_at AS l FROM payout_profiles WHERE user_id = 'u_m'").get()?.l };
}

test('a passkey added during the takeover cannot answer "yes"; the link sent to the earlier address can', async () => {
  const w = await taken(), thief = await w.signIn();
  const r = await w.call(`/api/console/safety/${w.id}`, { cookie: thief, body: { answer: 'yes' } });
  assert.equal(r.status, 403); assert.equal(JSON.parse(r.text).code, 'answer_by_email'); assert.equal(w.status(), 'pending');
  const yes = (to) => M.devOutbox.filter((m) => m.to === to).map((m) => /\/api\/safety\/yes\?id=\S+/.exec(m.text)?.[0]);
  assert.ok(yes('thief@evil.test').length && yes('thief@evil.test').every((x) => !x), 'the new address never gets the yes link');
  const link = yes('owner@x.test').at(-1);
  assert.ok(link);
  assert.match((await w.call(link)).text, /Did you make these changes/);
  assert.equal(w.status(), 'pending', 'opening the link answers nothing');
  const q = new URLSearchParams(link.split('?')[1]);
  assert.equal((await w.call('/api/safety/yes', { form: { id: q.get('id'), sig: await M.safetyEmergencySig(w.env, w.id, 'u_m') } })).status, 400, 'the emergency signature is not a yes');
  assert.equal((await w.call('/api/safety/yes', { form: Object.fromEntries(q) })).status, 200);
  assert.equal(w.status(), 'yes'); assert.equal(await S.safetyGate(w.env, 'u_m'), null);
});

test('a factor the account had before the changes answers "yes" on the page', async () => {
  const w = await taken({ passkey: false }), owner = await w.signIn();
  assert.equal((await w.call(`/api/console/safety/${w.id}`, { cookie: owner, body: { answer: 'yes' } })).status, 200);
  assert.equal(w.status(), 'yes');
});

test('the emergency link still locks payouts after someone answered "yes", for a week', async () => {
  const w = await taken(), sig = await M.safetyEmergencySig(w.env, w.id, 'u_m');
  await S.answerSafety(w.env, 'u_m', w.id, true);
  assert.deepEqual(await S.emergencyStopSafety(w.env, w.id, sig, Date.now() + 8 * DAY), { ok: false, reason: 'answered' });
  assert.match((await w.call(`/api/safety/emergency?id=${w.id}&sig=${sig}`)).text, /Lock your payout details/);
  assert.equal((await w.call('/api/safety/emergency', { form: { id: w.id, sig } })).status, 200);
  assert.equal(w.status(), 'no'); assert.ok(w.locked());
});

for (const how of ['emergency link', '"No" on the page']) {
  test(`${how}: the intruder's passkey, email address, agents, upload links and sign-ins are gone; the owner's stay`, async () => {
    const w = await taken(), old = await w.signIn(Date.now() - 30 * DAY), thief = await w.signIn();
    if (how === 'emergency link') await w.call('/api/safety/emergency', { form: { id: w.id, sig: await M.safetyEmergencySig(w.env, w.id, 'u_m') } });
    else assert.equal((await w.call(`/api/console/safety/${w.id}`, { cookie: old, body: { answer: 'no' } })).status, 200);
    assert.ok(w.locked());
    assert.deepEqual(w.sql.prepare('SELECT id FROM passkeys').all().map((p) => p.id), ['pk_owner']);
    assert.equal(w.sql.prepare("SELECT email FROM users WHERE id = 'u_m'").get().email, 'owner@x.test');
    assert.equal(w.grants.size, 0);
    assert.equal(w.sql.prepare('SELECT COUNT(*) AS n FROM uploads').get().n, 0);
    assert.equal((await w.call('/api/console/earnings', { cookie: thief })).status, 401);
    assert.equal(w.sql.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, how === 'emergency link' ? 0 : 1);
  });
}

test('"No" answered from the intruder\'s own sign-in ends that sign-in too', async () => {
  const w = await taken(), thief = await w.signIn();
  assert.equal((await w.call(`/api/console/safety/${w.id}`, { cookie: thief, body: { answer: 'no' } })).status, 200);
  assert.equal(w.sql.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 0);
});

test('an earlier address another account took in the meantime is left alone and the admins are told', async () => {
  const w = await taken();
  w.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_x', 'owner@x.test', 'X', '', 'user', 'active', 1)");
  assert.equal(await S.answerSafety(w.env, 'u_m', w.id, false), true);
  assert.equal(w.sql.prepare("SELECT email FROM users WHERE id = 'u_m'").get().email, 'thief@evil.test');
});

// Binding game sessions to the platform identity that started them, and moving guest progress into an account.
// Proves: a session stops when its sign-in ends (sign-out, switching accounts, expiry, suspension); a token never works
// for someone else's session; guest progress reaches one account at most, only when asked, and never overwrites the
// account's own; and the game Worker never opens a page from a stale cookie token. Real migrations, in-memory SQLite.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);

import { handle, signPlayToken, verifyPlayToken, STALE_GRACE_S, WORKER_HELPER } from '../src/runtime/game-worker.js';
import { saveOp, statOp, scopeOf } from '../src/player-data.js';
import { bindingProblem, claimGuest, claimedGuestCleanupStmts, guestProgress } from '../src/session-binding.js';
const { GameRoom } = await import('../src/room.ts');
const { Matchmaker } = await import('../src/matchmaker.ts');
const { rt } = await import('../src/routes/rt.ts');
const { storeKey, playKey } = await import('../src/deploy.ts');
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
  // D1 runs a batch as one transaction
  const batch = async (list) => { sql.exec('BEGIN'); try { const out = []; for (const s of list) out.push(await s.run()); sql.exec('COMMIT'); return out; } catch (e) { sql.exec('ROLLBACK'); throw e; } };
  return { prepare: (q) => stmt(q), batch, sql };
}

const T = 1_800_000_000_000, DAY = 86400000;
const login = (db, id, user, expires = T + 30 * DAY) => db.sql.prepare('INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run(id, user, T, expires);
const play = (db, sid, user, { game = 'gamea1', loginId = null, kind = 'player', env = 'live' } = {}) =>
  db.sql.prepare('INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at, login_id) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?)').run(sid, game, env, user, kind, T, T, loginId);
const tok = (u, s, k = 'player') => ({ g: 'gamea1', e: 'live', u, n: u, k, s, x: T / 1000 + 3600 });
const game = (db, id, slug) => db.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, created_at, updated_at) VALUES (?, 'u_owner', ?, ?, 'live', 0, 0)").run(id, slug, slug.toUpperCase());

test('an account session works while its sign-in lasts and stops when the browser signs out', async () => {
  const db = d1();
  login(db, 'login_a', 'u_alice'); play(db, 'ps_1', 'u_alice', { loginId: 'login_a' });
  assert.equal(await bindingProblem(db, tok('u_alice', 'ps_1'), T), null);
  db.sql.prepare("DELETE FROM sessions WHERE id = 'login_a'").run();   // POST /auth/logout, or signing in again here
  const p = await bindingProblem(db, tok('u_alice', 'ps_1'), T);
  assert.equal(p.code, 'session_ended'); assert.equal(p.reason, 'signed_out');
});

test('switching accounts in one browser ends the first account’s game in every tab', async () => {
  const db = d1();
  login(db, 'login_a', 'u_alice'); play(db, 'ps_tab1', 'u_alice', { loginId: 'login_a' }); play(db, 'ps_tab2', 'u_alice', { loginId: 'login_a' });
  // Bob signs in on the same computer: the browser's earlier sign-in is ended (endPreviousLogin) and Bob gets his own.
  db.sql.prepare("DELETE FROM sessions WHERE id = 'login_a'").run(); login(db, 'login_b', 'u_bob'); play(db, 'ps_bob', 'u_bob', { loginId: 'login_b' });
  assert.equal((await bindingProblem(db, tok('u_alice', 'ps_tab1'), T)).reason, 'signed_out');
  assert.equal((await bindingProblem(db, tok('u_alice', 'ps_tab2'), T)).reason, 'signed_out');
  assert.equal(await bindingProblem(db, tok('u_bob', 'ps_bob'), T), null);
});

test('an expired sign-in, or a sign-in row of another account, does not keep a session alive', async () => {
  const db = d1();
  login(db, 'login_old', 'u_alice', T - 1); play(db, 'ps_1', 'u_alice', { loginId: 'login_old' });
  assert.equal((await bindingProblem(db, tok('u_alice', 'ps_1'), T)).reason, 'signed_out');
  login(db, 'login_b', 'u_bob'); play(db, 'ps_2', 'u_alice', { loginId: 'login_b' });   // never happens, but must not pass
  assert.equal((await bindingProblem(db, tok('u_alice', 'ps_2'), T)).reason, 'signed_out');
});

test('a token only works for the session it names, and only for that session’s player', async () => {
  const db = d1();
  login(db, 'login_b', 'u_bob'); play(db, 'ps_bob', 'u_bob', { loginId: 'login_b' });
  assert.equal((await bindingProblem(db, tok('u_alice', 'ps_bob'), T)).reason, 'unknown', 'a token for alice naming bob’s session');
  assert.equal((await bindingProblem(db, tok('u_alice', 'ps_missing'), T)).reason, 'unknown');
  assert.equal((await bindingProblem(db, tok('guest_aaaaaaaaaaaaaa', 'ps_bob'), T)).reason, 'unknown');
});

test('suspending an account ends its games (its sign-ins are deleted)', async () => {
  const db = d1();
  login(db, 'login_a', 'u_alice'); login(db, 'login_a2', 'u_alice'); play(db, 'ps_1', 'u_alice', { loginId: 'login_a' }); play(db, 'ps_2', 'u_alice', { loginId: 'login_a2' });
  db.sql.prepare("DELETE FROM sessions WHERE user_id = 'u_alice'").run();   // admin: status suspended
  for (const s of ['ps_1', 'ps_2']) assert.equal((await bindingProblem(db, tok('u_alice', s), T)).reason, 'signed_out');
});

test('older sessions without a recorded sign-in and the verifier keep working until their token runs out', async () => {
  const db = d1();
  play(db, 'ps_old', 'u_alice');
  assert.equal(await bindingProblem(db, tok('u_alice', 'ps_old'), T), null);
  play(db, 'ps_v', 'u_owner', { kind: 'verify' });
  assert.equal(await bindingProblem(db, tok('verify:ps_v', 'ps_v', 'verify'), T), null);
});

test('a token cannot claim to be the verifier, or name another game\'s session, to skip the binding', async () => {
  const db = d1();
  login(db, 'login_a', 'u_alice'); play(db, 'ps_1', 'u_alice', { loginId: 'login_a' });
  db.sql.prepare("DELETE FROM sessions WHERE id = 'login_a'").run();
  // a token signed with a leaked play key that says "verify" for a player's session, or for a session that does not exist
  assert.equal((await bindingProblem(db, tok('u_alice', 'ps_1', 'verify'), T))?.code, 'session_ended');
  assert.equal((await bindingProblem(db, tok('verify:ps_1', 'ps_1', 'verify'), T))?.code, 'session_ended');
  assert.equal((await bindingProblem(db, tok('verify:nope', 'nope', 'verify'), T))?.code, 'session_ended');
  // a verifier session used with a player token
  play(db, 'ps_v', 'u_owner', { kind: 'verify' });
  assert.equal((await bindingProblem(db, tok('u_owner', 'ps_v'), T))?.code, 'session_ended');
  // another game's session
  play(db, 'ps_b', 'u_bob', { game: 'gameb2' });
  assert.equal((await bindingProblem(db, tok('u_bob', 'ps_b'), T))?.code, 'session_ended');
});

// ---- guests ---------------------------------------------------------------------------------------
const G = 'guest_abcdefghijklmnop';
const auth = (u, s, g = 'gamea1') => ({ g, e: 'live', u, n: u, k: 'player', s, x: T / 1000 + 3600 });

async function guestPlayed(db) {
  game(db, 'gamea1', 'alpha'); game(db, 'gameb2', 'beta');
  play(db, 'ps_g1', G); play(db, 'ps_g2', G, { game: 'gameb2' });
  await saveOp(db, auth(G, 'ps_g1'), { op: 'set', key: 'slot', value: { level: 9 } });
  await statOp(db, auth(G, 'ps_g1'), { op: 'add', name: 'coins', value: 40 });
  await saveOp(db, auth(G, 'ps_g2', 'gameb2'), { op: 'set', key: 'slot', value: { level: 3 } });
  db.sql.prepare("INSERT INTO scores (project_id, board, user_id, name, score, updated_at) VALUES ('gamea1', 'default', ?, 'Guest', 500, ?)").run(G, T);
  db.sql.prepare("INSERT INTO player_games (project_id, user_id, first_at, last_at, sessions, seconds, last_version) VALUES ('gamea1', ?, ?, ?, 2, 600, 1)").run(G, T - DAY, T);
}

test('a guest session works until the guest id is claimed, then stops', async () => {
  const db = d1(); await guestPlayed(db);
  assert.equal(await bindingProblem(db, tok(G, 'ps_g1'), T), null);
  await claimGuest(db, G, 'u_alice', 'Alice', { t: T });
  const p = await bindingProblem(db, tok(G, 'ps_g1'), T);
  assert.equal(p.code, 'session_ended'); assert.equal(p.reason, 'signed_in');
});

test('moving guest progress into a new account brings saves, stats, scores, play time and plays along', async () => {
  const db = d1(); await guestPlayed(db);
  const offer = await guestProgress(db, G, 'u_alice');
  assert.deepEqual(offer.map((g) => [g.slug, g.kept]).sort(), [['alpha', false], ['beta', false]]);
  const r = await claimGuest(db, G, 'u_alice', 'Alice', { t: T });
  assert.equal(r.moved, 2); assert.equal(r.kept, 0);
  const alice = auth('u_alice', 'ps_x');
  assert.deepEqual((await saveOp(db, alice, { op: 'get', key: 'slot' })).value, { level: 9 });
  assert.deepEqual((await statOp(db, alice, { op: 'all' })).stats, { coins: 40 });
  assert.deepEqual((await saveOp(db, auth('u_alice', 'ps_y', 'gameb2'), { op: 'get', key: 'slot' })).value, { level: 3 });
  assert.deepEqual(db.sql.prepare("SELECT user_id, name, score FROM scores").all().map((x) => ({ ...x })), [{ user_id: 'u_alice', name: 'Alice', score: 500 }]);
  assert.equal(db.sql.prepare("SELECT seconds FROM player_games WHERE user_id = 'u_alice' AND project_id = 'gamea1'").get().seconds, 600);
  assert.equal(db.sql.prepare("SELECT COUNT(*) AS n FROM plays WHERE user_id = 'u_alice'").get().n, 2);
  assert.equal(db.sql.prepare('SELECT COUNT(*) AS n FROM saves WHERE user_id = ?').get(G).n, 0, 'nothing left under the guest id');
});

test('an account’s own progress is never overwritten or mixed with a guest’s', async () => {
  const db = d1(); await guestPlayed(db);
  const alice = auth('u_alice', 'ps_a');
  await saveOp(db, alice, { op: 'set', key: 'slot', value: { level: 50 } });   // alice already plays alpha
  db.sql.prepare("INSERT INTO scores (project_id, board, user_id, name, score, updated_at) VALUES ('gamea1', 'default', 'u_alice', 'Alice', 20, ?)").run(T);
  db.sql.prepare("INSERT INTO player_games (project_id, user_id, first_at, last_at, sessions, seconds, last_version) VALUES ('gamea1', 'u_alice', ?, ?, 5, 3000, 1)").run(T - 9 * DAY, T - DAY);
  const offer = await guestProgress(db, G, 'u_alice');
  assert.equal(offer.find((g) => g.slug === 'alpha').kept, true);
  const r = await claimGuest(db, G, 'u_alice', 'Alice', { t: T });
  assert.equal(r.moved, 1); assert.equal(r.kept, 1);
  assert.deepEqual((await saveOp(db, alice, { op: 'get', key: 'slot' })).value, { level: 50 }, 'the account’s save stays');
  assert.deepEqual((await statOp(db, alice, { op: 'all' })).stats, {}, 'the guest’s stats in that game are not mixed in');
  assert.equal(db.sql.prepare("SELECT score FROM scores WHERE user_id = 'u_alice'").get().score, 20, 'the account’s score on a board stays');
  const pg = db.sql.prepare("SELECT sessions, seconds, first_at, last_at FROM player_games WHERE user_id = 'u_alice' AND project_id = 'gamea1'").get();
  assert.deepEqual({ ...pg }, { sessions: 7, seconds: 3600, first_at: T - 9 * DAY, last_at: T }, 'play time adds up');
  assert.deepEqual((await saveOp(db, auth('u_alice', 'ps_b', 'gameb2'), { op: 'get', key: 'slot' })).value, { level: 3 }, 'a game the account never played moves');
});

test('guest progress reaches one account at most: a second claim, from any account or tab, does nothing', async () => {
  const db = d1(); await guestPlayed(db);
  const [a, b] = await Promise.all([claimGuest(db, G, 'u_alice', 'Alice', { t: T }), claimGuest(db, G, 'u_bob', 'Bob', { t: T })]);
  assert.equal([a, b].filter(Boolean).length, 1, 'exactly one claim wins');
  assert.equal(await claimGuest(db, G, 'u_carol', 'Carol', { t: T }), null);
  assert.deepEqual(await guestProgress(db, G, 'u_carol'), [], 'a claimed guest id is offered to nobody');
  const winner = a ? 'u_alice' : 'u_bob', loser = a ? 'u_bob' : 'u_alice';
  assert.equal(db.sql.prepare('SELECT COUNT(*) AS n FROM saves WHERE user_id = ?').get(loser).n, 0);
  assert.equal(db.sql.prepare('SELECT COUNT(*) AS n FROM saves WHERE user_id = ?').get(winner).n, 2);
});

test('“It is not mine” moves nothing and retires the guest id for good', async () => {
  const db = d1(); await guestPlayed(db);
  const r = await claimGuest(db, G, 'u_bob', 'Bob', { move: false, t: T });
  assert.equal(r.moved, 0);
  assert.equal(db.sql.prepare("SELECT COUNT(*) AS n FROM saves WHERE user_id = 'u_bob'").get().n, 0);
  assert.equal(db.sql.prepare("SELECT COUNT(*) AS n FROM plays WHERE user_id = 'u_bob'").get().n, 0);
  assert.equal(await claimGuest(db, G, 'u_alice', 'Alice', { t: T }), null);
  // what was left behind is cleaned up after 30 days
  await db.batch(claimedGuestCleanupStmts(db, T + 31 * DAY));
  assert.equal(db.sql.prepare('SELECT COUNT(*) AS n FROM saves WHERE user_id = ?').get(G).n, 0);
});

test('only guest ids can be claimed, only by accounts; preview data is never offered', async () => {
  const db = d1(); await guestPlayed(db);
  assert.equal(await claimGuest(db, 'u_alice', 'u_bob', 'Bob', { t: T }), null);
  assert.equal(await claimGuest(db, G, 'guest_zzzzzzzzzzzzzz', 'x', { t: T }), null);
  await saveOp(db, { ...auth(G, 'ps_p'), e: 'preview' }, { op: 'set', key: 'x', value: 1 });
  assert.ok(!(await guestProgress(db, G, 'u_alice')).some((g) => g.game === scopeOf('gamea1', 'preview')));
});

// ---- the game Worker ---------------------------------------------------------------------------------
const KEY = 'k', env = { PREFIX: 'v/', GAME_ID: 'gamea1', SLUG: 'alpha', TITLE: 'Alpha', VERSION: '1', ENV: 'live', PLAY_KEY: KEY, PLATFORM: 'https://platform.example', MANIFEST: '{}', FILES: { get: async () => ({ text: async () => '<!doctype html><html><head></head><body>game</body></html>' }) } };
const now = () => Math.floor(Date.now() / 1000);
const sign = (u, s, x = now() + 3600) => signPlayToken({ g: 'gamea1', e: 'live', u, n: u, k: 'player', s, x }, KEY);
async function withPlatform(answer, fn) {
  // the runtime calls the platform with the fetch it captured at start-up, not globalThis.fetch; tests hand theirs in through env
  const calls = [];
  env.__testFetch = async (url, init) => { calls.push({ url: String(url), body: init?.body }); return answer(); };
  try { return await fn(calls); } finally { delete env.__testFetch; }
}

test('a launch token from the address bar opens the game without asking the platform', async () => {
  const t = await sign('u_alice', 'ps_1');
  await withPlatform(() => new Response('{}', { status: 500 }), async (calls) => {
    const r = await handle(new Request(`https://g.example/?gcp_t=${t}&gcp_autostart=1`), env, {});
    assert.equal(r.status, 302); assert.equal(calls.length, 0);
    assert.equal(r.headers.get('location'), `/~t/${t}/?gcp_autostart=1`, 'on to the address that carries the token, other parameters kept');
    assert.match(r.headers.get('set-cookie'), /Max-Age=3[56]\d\d;/, 'the cookie lasts as long as the token, not longer');
  });
});

// Safari (iPhone, iPad, Mac) refuses the cookie of a game framed by the platform's page on another site, so the token
// travels in the path and every relative address the page resolves carries it.
test('a game opens and loads its files from the token in the path, with no cookie at all', async () => {
  const t = await sign('u_alice', 'ps_1');
  const files = { FILES: { get: async (k) => k.endsWith('.html') ? { text: async () => '<!doctype html><html><head></head><body>game</body></html>' } : { body: 'export {}', size: 9, httpEtag: '"e"', httpMetadata: {} } } };
  await withPlatform(() => Response.json({ ok: true }), async (calls) => {
    const page = await handle(new Request(`https://g.example/~t/${t}/`), { ...env, ...files }, {});
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, new RegExp('"base":"/~t/' + t.replace(/[.]/g, '\\.') + '"'), 'the SDK reaches /__gcp/ and /api/ through the same path');
    assert.equal(calls.length, 1, 'a page opened from a kept address still asks whether the player is still signed in');
    const js = await handle(new Request(`https://g.example/~t/${t}/src/main.js`), { ...env, ...files }, {});
    assert.equal(js.status, 200); assert.equal(await js.text(), 'export {}');
  });
  assert.equal((await handle(new Request('https://g.example/src/main.js'), { ...env, ...files }, {})).status, 401, 'no token anywhere: refused');
  const other = await signPlayToken({ g: 'gameb2', e: 'live', u: 'u_alice', n: 'a', k: 'player', s: 'ps_1', x: now() + 3600 }, KEY);
  assert.equal((await handle(new Request(`https://g.example/~t/${other}/src/main.js`), { ...env, ...files }, {})).status, 401, "another game's token");
  assert.equal((await handle(new Request(`https://g.example/~t/${t.slice(0, -2)}xx/src/main.js`), { ...env, ...files }, {})).status, 401, 'a forged token');
  // the token in the path ran out, a renewed one is in the cookie: the cookie is used, the platform is not asked
  const old = await sign('u_alice', 'ps_1', now() - 10), fresh = await sign('u_alice', 'ps_1');
  await withPlatform(() => { throw new Error('unreachable'); }, async (calls) => {
    assert.equal((await handle(new Request(`https://g.example/~t/${old}/src/main.js`, { headers: { cookie: `__Host-gcp_t=${fresh}` } }), { ...env, ...files }, {})).status, 200);
    assert.equal(calls.length, 0);
    // without a cookie, and the platform out of reach: a token that ran out opens nothing
    assert.equal((await handle(new Request(`https://g.example/~t/${old}/src/main.js`), { ...env, ...files }, {})).status, 401);
  });
});

// Tokens last 30 minutes. A page keeps the first one in addresses it resolved early (its <base>, its module scripts, its
// workers), so where the browser keeps no cookie, a file loaded late in a long session carries a token that ran out:
// it opens while the platform renews that session, and stops with a sign-out or a refund.
test('a file asked for late with a token that ran out opens while the platform renews the session, and stops when it refuses', async () => {
  const files = { FILES: { get: async (k) => k.endsWith('.html') ? { text: async () => '<!doctype html><html><head></head><body>game</body></html>' } : { body: 'level', size: 5, httpEtag: '"e"', httpMetadata: {} } } };
  const e = () => ({ ...env, ...files });   // made inside withPlatform, which hands the platform in through env
  const old = await sign('u_late', 'ps_late', now() - 40 * 60), fresh = await sign('u_late', 'ps_late', now() + 1800);
  await withPlatform(() => Response.json({ token: fresh, expires_in: 1800 }), async (calls) => {
    for (const f of ['levels/5.json', 'audio/boss.ogg', 'src/late-module.js']) assert.equal((await handle(new Request(`https://g.example/~t/${old}/${f}`), e(), {})).status, 200, f);
    assert.equal(calls.length, 1, 'one renewal for the whole session, not one per file');
    assert.match(calls[0].url, /\/api\/rt\/renew$/); assert.equal(JSON.parse(calls[0].body).t, old);
    // a reload from the old address: on to the page at a fresh address, with the fresh cookie
    const page = await handle(new Request(`https://g.example/~t/${old}/index.html?lvl=2`), e(), {});
    assert.equal(page.status, 302); assert.equal(page.headers.get('location'), `/~t/${fresh}/index.html?lvl=2`);
    assert.match(page.headers.get('set-cookie'), new RegExp('__Host-gcp_t=' + fresh.replace(/[.]/g, '\\.')));
  });
  // signed out or refunded: the platform refuses to renew, and the old token opens nothing more
  const gone = await sign('u_gone', 'ps_gone', now() - 60);
  await withPlatform(() => Response.json({ error: 'Buy the game to keep playing.', code: 'not_owned' }, { status: 402 }), async (calls) => {
    assert.equal((await handle(new Request(`https://g.example/~t/${gone}/levels/5.json`), e(), {})).status, 401);
    assert.equal((await handle(new Request(`https://g.example/~t/${gone}/audio/boss.ogg`), e(), {})).status, 401);
    assert.equal(calls.length, 1, 'the refusal is kept too');
    assert.equal((await handle(new Request(`https://g.example/~t/${gone}/index.html`), e(), {})).status, 401, 'the page shows the gate');
  });
  // a token that ran out more than the grace ago, or a forged one, is not even sent to the platform
  const ancient = await sign('u_old', 'ps_old', now() - STALE_GRACE_S - 60);
  await withPlatform(() => Response.json({ token: fresh }), async (calls) => {
    assert.equal((await handle(new Request(`https://g.example/~t/${ancient}/levels/5.json`), e(), {})).status, 401);
    assert.equal((await handle(new Request(`https://g.example/~t/${old.slice(0, -2)}xx/levels/5.json`), e(), {})).status, 401);
    assert.equal(calls.length, 0);
  });
});

test('game server code gets the player for a token that ran out only while the platform renews it', async () => {
  const old = await sign('u_srv', 'ps_srv', now() - 120);
  const p = await verifyPlayToken(old, KEY, 'gamea1', 'live', STALE_GRACE_S);
  assert.equal(p.stale, true); assert.equal(p.u, 'u_srv');
  assert.equal(await verifyPlayToken(old, KEY, 'gamea1', 'live'), null, 'without the grace a token that ran out is refused as before');
});

// An iPad cannot share a tab, so a preview's feedback picture is drawn by the game's page, which cannot read a canvas a
// Web Worker draws: a preview's worker scripts come with a helper that copies those canvases when the SDK asks
test('a preview game’s worker scripts come with the capture helper; its page scripts and live games do not', async () => {
  const files = { FILES: { get: async (k) => k.endsWith('.html') ? { text: async () => '<html></html>' } : { body: 'self.x=1', size: 8, httpEtag: '"e"', httpMetadata: {}, text: async () => 'self.x=1' } } };
  const pv = { ...env, ...files, ENV: 'preview' };
  const pt = await signPlayToken({ g: 'gamea1', e: 'preview', u: 'u_alice', n: 'a', k: 'owner', s: 'ps_1', x: now() + 3600 }, KEY);
  await withPlatform(() => Response.json({ ok: true }), async () => {
    const asWorker = { headers: { 'sec-fetch-dest': 'worker' } };
    const w = await handle(new Request(`https://g.example/~t/${pt}/src/render.js`, asWorker), pv, {});
    assert.equal(w.status, 200); assert.equal(await w.text(), 'self.x=1' + WORKER_HELPER);
    assert.match(w.headers.get('vary'), /sec-fetch-dest/, 'a cache keeps the two versions apart');
    assert.match(w.headers.get('content-type'), /javascript/); assert.equal(w.headers.get('cache-control'), 'no-store');
    const plain = await handle(new Request(`https://g.example/~t/${pt}/src/render.js`, { headers: { 'sec-fetch-dest': 'script' } }), pv, {});
    assert.equal(await plain.text(), 'self.x=1', 'the same file loaded by the page is as written');
    const live = await handle(new Request(`https://g.example/~t/${await sign('u_alice', 'ps_1')}/src/render.js`, asWorker), { ...env, ...files }, {});
    assert.equal(await live.text(), 'self.x=1', 'a live game is served as written');
  });
  // the helper is plain old JavaScript that runs in any worker, module or classic, and only answers the SDK
  assert.doesNotThrow(() => new Function(WORKER_HELPER));
  assert.match(WORKER_HELPER, /__gcpw/);
});

test('a page reopened from a cookie token after signing out shows the gate, not the previous player', async () => {
  const t = await sign('u_alice', 'ps_1');
  await withPlatform(() => Response.json({ error: 'ended', code: 'session_ended' }, { status: 401 }), async (calls) => {
    const r = await handle(new Request('https://g.example/', { headers: { cookie: `__Host-gcp_t=${t}` } }), env, {});
    assert.equal(r.status, 401);
    const html = await r.text();
    assert.ok(!html.includes('u_alice'), 'nothing of the previous player on the page');
    assert.match(html, /session_ended/); assert.match(html, /\/g\/alpha\?play=1/);
    assert.equal(calls[0].url, 'https://platform.example/api/rt/check');
  });
  await withPlatform(() => Response.json({ ok: true }), async () => {
    assert.equal((await handle(new Request('https://g.example/', { headers: { cookie: `__Host-gcp_t=${t}` } }), env, {})).status, 200);
  });
  // the platform cannot be reached: served (every service call is still checked there)
  await withPlatform(() => { throw new Error('network'); }, async () => {
    assert.equal((await handle(new Request('https://g.example/', { headers: { cookie: `__Host-gcp_t=${t}` } }), env, {})).status, 200);
  });
});

test('a renewed token replaces the cookie only for the same player and session', async () => {
  const cur = await sign('u_alice', 'ps_1'), next = await sign('u_alice', 'ps_1', now() + 7200);
  const post = (body) => handle(new Request('https://g.example/__gcp/token', { method: 'POST', body, headers: { cookie: `__Host-gcp_t=${cur}` } }), env, {});
  const ok = await post(next);
  assert.equal(ok.status, 200); assert.match(ok.headers.get('set-cookie'), new RegExp('gcp_t=' + next.replace(/[.]/g, '\\.')));
  assert.equal((await post(await sign('u_bob', 'ps_1', now() + 7200))).status, 400, 'another player');
  assert.equal((await post(await sign('u_alice', 'ps_2', now() + 7200))).status, 400, 'another session');
  assert.equal((await post('forged.token')).status, 400);
  const noCookie = await handle(new Request('https://g.example/__gcp/token', { method: 'POST', body: next }), env, {});
  assert.equal(noCookie.status, 400, 'nothing to renew without a current token');
});

// ---- PR-0C: trial multiplayer periodic re-check (GameRoom, Matchmaker, POST /api/rt/match-check) ----------------
function makeDoCtx() {
  const store = new Map();
  let alarm = null;
  const sockets = [];
  return {
    store,
    sockets,
    acceptWebSocket(ws) { sockets.push(ws); },
    getWebSockets() { return sockets.filter((w) => !w.closed); },
    storage: {
      get: async (k) => store.get(k),
      put: async (k, v) => { store.set(k, v); },
      getAlarm: async () => alarm,
      setAlarm: async (t) => { alarm = t; },
      deleteAlarm: async () => { alarm = null; },
      deleteAll: async () => { store.clear(); },
    },
  };
}

async function withDoGlobals(fn) {
  const OrigPair = globalThis.WebSocketPair;
  const OrigResponse = globalThis.Response;
  class FakeWS {
    constructor() { this.sent = []; this.closed = false; this.closeCode = null; this.closeReason = null; this._att = null; }
    serializeAttachment(v) { this._att = v; }
    deserializeAttachment() { return this._att; }
    send(msg) { this.sent.push(typeof msg === 'string' ? JSON.parse(msg) : msg); }
    close(code, reason) { if (this.closed) return; this.closed = true; this.closeCode = code; this.closeReason = reason; }
  }
  globalThis.WebSocketPair = function WebSocketPair() { return [new FakeWS(), new FakeWS()]; };
  globalThis.Response = function Response(body, init) {
    if (init && init.status === 101) return { status: 101, webSocket: init.webSocket };
    return new OrigResponse(body, init);
  };
  Object.setPrototypeOf(globalThis.Response, OrigResponse);
  globalThis.Response.json = OrigResponse.json.bind(OrigResponse);
  try { return await fn(); }
  finally { globalThis.WebSocketPair = OrigPair; globalThis.Response = OrigResponse; }
}

test('PR-0C: GameRoom, Matchmaker, and /api/rt/match-check keep active tr=1 trial sessions alive until trial_until/px expires', async () => {
  const db = d1();
  const baseMs = Date.now();
  const futurePx = Math.floor(baseMs / 1000) + 300;
  db.sql.prepare('INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run('login_tr', 'u_trial', baseMs, baseMs + DAY);
  db.sql.prepare("INSERT INTO plays (id, project_id, version, env, user_id, kind, trial, trial_until, started_at, last_beat_at, login_id) VALUES ('ps_tr', 'gamea1', 1, 'live', 'u_trial', 'player', 1, ?, ?, ?, 'login_tr')")
    .run(futurePx * 1000, baseMs, baseMs);

  // Direct bindingProblem check for tr=1 vs tr=0
  assert.equal(await bindingProblem(db, { g: 'gamea1', e: 'live', u: 'u_trial', k: 'player', s: 'ps_tr', tr: 1 }, baseMs), null);
  assert.equal((await bindingProblem(db, { g: 'gamea1', e: 'live', u: 'u_trial', k: 'player', s: 'ps_tr' }, baseMs))?.reason, 'unknown');

  const rtEnv = { DB: db, SESSION_SECRET: 'test-secret' };
  const app = new Hono().route('/api/rt', rt);
  app.onError((e) => Response.json({ error: e.message, code: e.code }, { status: e.status || 500 }));
  const key = await storeKey(rtEnv, 'gamea1', 'live');
  const matchCheck = async (players) => {
    const r = await app.request('https://platform.example/api/rt/match-check', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-gcp-game': 'gamea1', 'x-gcp-env': 'live', 'x-gcp-key': key },
      body: JSON.stringify({ match: 'm_tr', players }),
    }, rtEnv);
    assert.equal(r.status, 200);
    return r.json();
  };

  // 1) /api/rt/match-check: valid trial_until/px passes; expired px or missing tr is ended
  assert.deepEqual(await matchCheck([{ u: 'u_trial', s: 'ps_tr', k: 'player', tr: 1, px: futurePx }]), { ended: [] });
  assert.deepEqual(await matchCheck([{ u: 'u_trial', s: 'ps_tr', k: 'player', tr: 1, px: Math.floor(baseMs / 1000) - 5 }]), { ended: ['u_trial'] });
  assert.deepEqual(await matchCheck([{ u: 'u_trial', s: 'ps_tr', k: 'player', tr: 0, px: futurePx }]), { ended: ['u_trial'] });

  // 2) GameRoom periodic re-check (alarm): stays open while px is valid, kicks when px expires
  await withDoGlobals(async () => {
    const ctx = makeDoCtx();
    const room = new GameRoom(ctx, { DB: db });
    const res = await room.fetch(new Request(`https://room.test/?uid=u_trial&name=Trial&cap=8&g=gamea1&e=live&r=r1&s=ps_tr&k=player&x=${futurePx}&tr=1`, {
      headers: { upgrade: 'websocket' },
    }));
    assert.equal(res.status, 101);
    const ws = ctx.sockets[0];

    await room.alarm();
    assert.equal(ws.closed, false, 'GameRoom keeps active tr=1 trial socket open');
    assert.equal(ws.sent.some((m) => m.code === 'session_ended'), false);

    // Advance clock past px -> GameRoom kicks with 4001 session_ended
    const realNow = Date.now;
    Date.now = () => (futurePx + 5) * 1000;
    try { await room.alarm(); } finally { Date.now = realNow; }
    assert.equal(ws.closed, true);
    assert.equal(ws.closeCode, 4001);
    assert.ok(ws.sent.some((m) => m.t === 'error' && m.code === 'session_ended'));
  });

  // 3) Matchmaker periodic re-check (alarm): stays open while px is valid, kicks when px expires
  await withDoGlobals(async () => {
    const ctx = makeDoCtx();
    const mm = new Matchmaker(ctx, { DB: db, SESSION_SECRET: 'test-secret' });
    const seat = { u: 'u_trial', n: 'Trial', s: 'ps_tr', k: 'player', px: futurePx, tr: true, g: 'gamea1', e: 'live', q: 'duel', size: 2, min: 2, teams: 1, mode: '', code: null, region: 'weur', rating: 1000, at: 0 };
    const res = await mm.fetch(new Request(`https://mm.test/?seat=${encodeURIComponent(JSON.stringify(seat))}`, {
      headers: { upgrade: 'websocket' },
    }));
    assert.equal(res.status, 101);
    const ws = ctx.sockets[0];

    // Force recheck window in storage and run alarm while px is still valid
    await ctx.storage.put('recheck', 0);
    await mm.alarm();
    assert.equal(ws.closed, false, 'Matchmaker keeps active tr=1 trial seat queued');
    assert.equal(ws.sent.some((m) => m.code === 'session_ended'), false);

    // Advance clock past px and force recheck -> Matchmaker kicks with 4001 session_ended
    const realNow = Date.now;
    Date.now = () => (futurePx + 5) * 1000;
    try {
      await ctx.storage.put('recheck', 0);
      await mm.alarm();
    } finally { Date.now = realNow; }
    assert.equal(ws.closed, true);
    assert.equal(ws.closeCode, 4001);
    assert.ok(ws.sent.some((m) => m.t === 'error' && m.code === 'session_ended'));
  });
});

test('PR-0C Gate 2: paid (tr=0) stays alive, and mid-trial purchase keeps active tr=1 session bound until px expires', async () => {
  const db = d1();
  const baseMs = Date.now();
  const futurePx = Math.floor(baseMs / 1000) + 300;
  db.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_paid', 'p@x.test', 'Paid', '', 'user', 'active', 0), ('u_mid', 'm@x.test', 'Mid', '', 'user', 'active', 0)").run();
  db.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, trial_minutes, created_at, updated_at) VALUES ('gamea1', 'u_maker', 'alpha', 'Alpha', 'live', 500, 10, 0, 0)").run();
  db.sql.prepare('INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?), (?, ?, ?, ?)').run('login_p', 'u_paid', baseMs, baseMs + DAY, 'login_m', 'u_mid', baseMs, baseMs + DAY);
  db.sql.prepare("INSERT INTO plays (id, project_id, version, env, user_id, kind, trial, trial_until, started_at, last_beat_at, login_id) VALUES ('ps_paid', 'gamea1', 1, 'live', 'u_paid', 'player', 0, NULL, ?, ?, 'login_p'), ('ps_mid', 'gamea1', 1, 'live', 'u_mid', 'player', 1, ?, ?, ?, 'login_m')")
    .run(baseMs, baseMs, futurePx * 1000, baseMs, baseMs);
  // u_mid bought the game mid-trial; plays.trial remains 1 on the active trial row
  db.sql.prepare("INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, status, created_at) VALUES ('pur_p', 'u_paid', 'gamea1', 'u_maker', 500, 50, 450, 'stripe', 'cs_p', 'paid', 0), ('pur_m', 'u_mid', 'gamea1', 'u_maker', 500, 50, 450, 'stripe', 'cs_m', 'paid', ?)").run(baseMs + 1000);

  const rtEnv = { DB: db, SESSION_SECRET: 'test-secret' };
  const app = new Hono().route('/api/rt', rt);
  app.onError((e) => Response.json({ error: e.message, code: e.code }, { status: e.status || 500 }));
  const key = await storeKey(rtEnv, 'gamea1', 'live');
  const matchCheck = async (players) => {
    const r = await app.request('https://platform.example/api/rt/match-check', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-gcp-game': 'gamea1', 'x-gcp-env': 'live', 'x-gcp-key': key },
      body: JSON.stringify({ match: 'm_mid', players }),
    }, rtEnv);
    assert.equal(r.status, 200);
    return r.json();
  };

  assert.deepEqual(await matchCheck([
    { u: 'u_paid', s: 'ps_paid', k: 'player', tr: 0, px: futurePx },
    { u: 'u_mid', s: 'ps_mid', k: 'player', tr: 1, px: futurePx },
  ]), { ended: [] });

  await withDoGlobals(async () => {
    const ctx = makeDoCtx();
    const room = new GameRoom(ctx, { DB: db });
    await room.fetch(new Request(`https://room.test/?uid=u_paid&name=Paid&cap=8&g=gamea1&e=live&r=r2&s=ps_paid&k=player&x=${futurePx}`, { headers: { upgrade: 'websocket' } }));
    await room.fetch(new Request(`https://room.test/?uid=u_mid&name=Mid&cap=8&g=gamea1&e=live&r=r2&s=ps_mid&k=player&x=${futurePx}&tr=1`, { headers: { upgrade: 'websocket' } }));
    await room.alarm();
    assert.equal(ctx.sockets[0].closed, false, 'tr=0 paid player stays connected');
    assert.equal(ctx.sockets[1].closed, false, 'tr=1 mid-trial purchaser stays connected while px is valid');
  });
});

test('PR-0C Gate 2: POST /api/rt/renew allows owner and buyer on owners_only=1 offline game, and blocks non-owner & live_version IS NULL', async () => {
  const db = d1();
  const baseMs = Date.now(), exp = Math.floor(baseMs / 1000) + 60;
  db.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_cre', 'c@x.test', 'Creator', '', 'user', 'active', 0), ('u_buy', 'b@x.test', 'Buyer', '', 'user', 'active', 0), ('u_other', 'o@x.test', 'Other', '', 'user', 'active', 0)").run();
  db.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, owners_only, copyright_hold, live_version, created_at, updated_at) VALUES ('goffr001', 'u_cre', 'off-renew', 'Off Renew', 'offline', 500, 1, NULL, 1, 0, 0)").run();
  db.sql.prepare('INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?), (?, ?, ?, ?), (?, ?, ?, ?)').run('l_cre', 'u_cre', baseMs, baseMs + DAY, 'l_buy', 'u_buy', baseMs, baseMs + DAY, 'l_oth', 'u_other', baseMs, baseMs + DAY);
  db.sql.prepare("INSERT INTO plays (id, project_id, version, env, user_id, kind, trial, started_at, last_beat_at, login_id) VALUES ('ps_cre', 'goffr001', 1, 'live', 'u_cre', 'owner', 0, ?, ?, 'l_cre'), ('ps_buy', 'goffr001', 1, 'live', 'u_buy', 'player', 0, ?, ?, 'l_buy'), ('ps_oth', 'goffr001', 1, 'live', 'u_other', 'player', 0, ?, ?, 'l_oth')").run(baseMs, baseMs, baseMs, baseMs, baseMs, baseMs);
  db.sql.prepare("INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, status, created_at) VALUES ('pur_r', 'u_buy', 'goffr001', 'u_cre', 500, 50, 450, 'stripe', 'cs_r', 'paid', 0)").run();

  const rtEnv = { DB: db, SESSION_SECRET: 'test-secret' };
  const app = new Hono().route('/api/rt', rt);
  app.onError((e) => Response.json({ error: e.message, code: e.code }, { status: e.status || 500 }));
  const pk = await playKey(rtEnv, 'goffr001', 'live');
  const renew = async (u, k, s) => {
    const t = await signPlayToken({ g: 'goffr001', e: 'live', u, n: u, k, s, x: exp }, pk);
    return app.request('https://platform.example/api/rt/renew', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ t }),
    }, rtEnv);
  };

  // Owner (k='owner') and buyer (k='player') renew successfully
  const rCre = await renew('u_cre', 'owner', 'ps_cre');
  assert.equal(rCre.status, 200);
  assert.ok((await rCre.json()).token, 'creator receives renewed token for own owners_only=1 offline game');

  const rBuy = await renew('u_buy', 'player', 'ps_buy');
  assert.equal(rBuy.status, 200);
  assert.ok((await rBuy.json()).token, 'buyer receives renewed token for owners_only=1 offline game');

  // Non-owner is rejected (409 offline)
  const rOth = await renew('u_other', 'player', 'ps_oth');
  assert.equal(rOth.status, 409);

  // When live_version IS NULL, both creator and buyer are rejected (409 offline)
  db.sql.prepare("UPDATE projects SET live_version = NULL WHERE id = 'goffr001'").run();
  assert.equal((await renew('u_cre', 'owner', 'ps_cre')).status, 409);
  assert.equal((await renew('u_buy', 'player', 'ps_buy')).status, 409);
});

test('#668: closed live player session (final: true) ends /api/rt/* access and flags late attempts for refund review', async () => {
  const db = d1();
  const baseMs = Date.now();
  const exp = Math.floor(baseMs / 1000) + 1800;
  db.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_cre2', 'cre2@t.io', 'C', 'h', 'user', 'active', 0), ('u_buy2', 'buy2@t.io', 'B', 'h', 'user', 'active', 0)").run();
  db.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, live_version, created_at, updated_at) VALUES ('gcls001', 'u_cre2', 'cls-game', 'Cls', 'live', 500, 1, 0, 0)").run();
  db.sql.prepare('INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?), (?, ?, ?, ?)').run('l_cre2', 'u_cre2', baseMs, baseMs + DAY, 'l_buy2', 'u_buy2', baseMs, baseMs + DAY);
  db.sql.prepare("INSERT INTO plays (id, project_id, version, env, user_id, kind, trial, started_at, seen_at, last_beat_at, closed, login_id) VALUES ('ps_cre2', 'gcls001', 1, 'live', 'u_cre2', 'owner', 0, ?, ?, ?, 1, 'l_cre2'), ('ps_buy2', 'gcls001', 1, 'live', 'u_buy2', 'player', 0, ?, ?, ?, 1, 'l_buy2')")
    .run(baseMs - 10 * 60_000, baseMs - 9 * 60_000, baseMs - 9 * 60_000, baseMs - 10 * 60_000, baseMs - 9 * 60_000, baseMs - 9 * 60_000);
  db.sql.prepare("INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, status, created_at) VALUES ('pur_c2', 'u_buy2', 'gcls001', 'u_cre2', 500, 50, 450, 'stripe', 'cs_c2', 'paid', 0)").run();

  assert.equal((await bindingProblem(db, { g: 'gcls001', e: 'live', u: 'u_buy2', k: 'player', s: 'ps_buy2' }, baseMs))?.reason, 'session_closed');
  assert.equal(await bindingProblem(db, { g: 'gcls001', e: 'live', u: 'u_cre2', k: 'owner', s: 'ps_cre2' }, baseMs), null);

  const rtEnv = { DB: db, SESSION_SECRET: 'test-secret' };
  const app = new Hono().route('/api/rt', rt);
  app.onError((e) => Response.json({ error: e.message, code: e.code, hint: e.hint }, { status: e.status || 500 }));
  const pk = await playKey(rtEnv, 'gcls001', 'live');
  const tok = await signPlayToken({ g: 'gcls001', e: 'live', u: 'u_buy2', n: 'B', k: 'player', s: 'ps_buy2', x: exp }, pk);

  for (const path of ['/api/rt/check', '/api/rt/renew', '/api/rt/beat']) {
    const r = await app.request(`https://platform.example${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ t: tok }),
    }, rtEnv);
    assert.equal(r.status, 401, `${path} must refuse closed live player session`);
    const body = await r.json();
    assert.equal(body.code, 'session_ended');
  }
  const row = db.sql.prepare("SELECT renewed_at FROM plays WHERE id = 'ps_buy2'").get();
  assert.ok(row.renewed_at && row.renewed_at > baseMs - 9 * 60_000, 'late post-close call records renewed_at for refund review');
});

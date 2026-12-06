// Audit 2026-12-06 H-02 and M-03: leaderboards, stats and achievements a game's server code keeps are written only by
// that code (gcp.json "services"), through the platform's own routes over the real migrations; the daily challenge only
// trusts such boards; and calls to a game's server code are limited per player.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}');
register('data:text/javascript,' + encodeURIComponent(`export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }`));
register('./ts-hook.mjs', import.meta.url);
const { rt } = await import('../src/routes/rt.ts');
const { playKey, storeKey } = await import('../src/deploy.ts');
const { Hono } = await import('hono');
const { signPlayToken } = await import('../src/runtime/game-worker.js');
const { parseServices, isServerOnly } = await import('../src/server-services.js');
const { ensureDaily, setDaily, dayOf } = await import('../src/challenges.js');
const app = new Hono().route('/', rt);
app.onError((e) => Response.json({ error: e.message, code: e.code }, { status: e.status || 500 }));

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

const nowS = () => Math.floor(Date.now() / 1000);
/** A live game whose live version declares `services`, and one player (Alice) with a play session of it. */
async function world(serverOnly = { boards: ['best'], stats: ['wins'], achievements: ['champ'] }, rl = {}) {
  const DB = d1(), env = { DB, SESSION_SECRET: 'test-secret', ...rl }, t = Date.now(), q = (s, ...a) => DB.sql.prepare(s).run(...a);
  q("INSERT INTO users (id, email, name, pw_hash, status, created_at) VALUES ('u_alice', 'a@x', 'Alice', '', 'active', 1)");
  q("INSERT INTO projects (id, owner_id, slug, title, status, live_version, preview_version, created_at, updated_at) VALUES ('game01', 'u_maker', 'g', 'G', 'live', 1, 1, 0, 0)");
  const manifest = { hasServer: true, achievements: [{ id: 'champ', name: 'Champion', stat: 'wins', goal: 3 }, { id: 'tried', name: 'Tried' }], ...(serverOnly ? { serverOnly } : {}) };
  q("INSERT INTO versions (project_id, n, manifest, created_at) VALUES ('game01', 1, ?, 0)", JSON.stringify(manifest));
  q("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at) VALUES ('ps_a', 'game01', 1, 'live', 'u_alice', 'player', ?, ?)", t - 60_000, t);
  const token = await signPlayToken({ g: 'game01', e: 'live', u: 'u_alice', n: 'Alice', k: 'player', s: 'ps_a', x: nowS() + 600 }, await playKey(env, 'game01', 'live'));
  const page = async (path, b) => { const r = await app.request('/' + path, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ t: token, ...b }) }, env); return { status: r.status, body: await r.json() }; };
  const server = async (path, b, { e = 'live', key, caller = token } = {}) => {
    const headers = { 'content-type': 'application/json', 'x-gcp-game': 'game01', 'x-gcp-env': e, 'x-gcp-key': key ?? await storeKey(env, 'game01', e), ...(caller ? { 'x-gcp-play': caller } : {}) };
    const r = await app.request('/' + path, { method: 'POST', headers, body: b === undefined ? undefined : JSON.stringify(b) }, env);
    return { status: r.status, body: r.status === 204 ? null : await r.json() };
  };
  return { DB, env, token, page, server, q };
}

test('gcp.json "services": all, per name, and only for a game with server code', () => {
  assert.deepEqual(parseServices({ trusted: true }, true).record, { all: true });
  assert.deepEqual(parseServices({ server_only: { boards: ['best', 'best'], stats: ['wins'] } }, true).record, { boards: ['best'], stats: ['wins'] });
  assert.equal(parseServices(undefined, true).record, null);
  const noServer = parseServices({ trusted: true }, false);
  assert.equal(noServer.record, null); assert.equal(noServer.issues[0].level, 'error');
  assert.equal(parseServices({ trusted: 'yes' }, true).issues[0].level, 'error');
  assert.equal(parseServices({ server_only: { boards: 'best' } }, true).issues[0].level, 'error');
  assert.equal(isServerOnly({ all: true }, 'stats', 'x'), true);
  assert.equal(isServerOnly({ boards: ['a'] }, 'boards', 'b'), false);
});

test('a page cannot write a server-only board, stat or achievement; reads still work', async () => {
  const w = await world();
  assert.deepEqual([(await w.page('score', { op: 'submit', board: 'best', score: 999999999999 })).status, (await w.page('score', { op: 'submit', board: 'best', score: 1 })).body.code], [403, 'server_only']);
  assert.equal((await w.page('stats', { op: 'set', name: 'wins', value: 1e9 })).status, 403);
  assert.equal((await w.page('stats', { op: 'add', name: 'wins' })).status, 403);
  assert.equal((await w.page('achievements', { op: 'unlock', id: 'champ' })).status, 403);
  assert.equal((await w.page('achievements', { op: 'unlock', ids: ['tried', 'champ'] })).status, 403);
  assert.equal(w.DB.sql.prepare('SELECT COUNT(*) AS n FROM scores').get().n, 0);
  assert.equal(w.DB.sql.prepare('SELECT COUNT(*) AS n FROM achievement_unlocks').get().n, 0);
  // what is not declared stays the page's, and says it is not verified
  const free = await w.page('score', { op: 'submit', board: 'casual', score: 5 });
  assert.equal(free.status, 200); assert.equal(free.body.verified, false);
  assert.equal((await w.page('score', { op: 'top', board: 'casual' })).body.verified, false);
  assert.equal((await w.page('achievements', { op: 'unlock', id: 'tried' })).status, 200);
  assert.equal((await w.page('stats', { op: 'get', name: 'wins' })).status, 200);
  assert.equal((await w.page('achievements', { op: 'list' })).status, 200);
});

test('a page stat reaching a goal never unlocks a server-only achievement', async () => {
  const w = await world({ achievements: ['champ'] });
  const r = await w.page('stats', { op: 'set', name: 'wins', value: 5 });
  assert.equal(r.status, 200); assert.equal(r.body.unlocked, undefined);
  assert.equal(w.DB.sql.prepare('SELECT COUNT(*) AS n FROM achievement_unlocks').get().n, 0);
});

test('"trusted": every board, stat and achievement is the server code\'s', async () => {
  const w = await world({ all: true });
  for (const [path, b] of [['score', { op: 'submit', board: 'anything', score: 1 }], ['stats', { op: 'add', name: 'any' }], ['achievements', { op: 'unlock', id: 'tried' }]])
    assert.equal((await w.page(path, b)).status, 403, path);
});

test('server code writes them with the store key, for the player it answers or another player of the game', async () => {
  const w = await world();
  const s = await w.server('server-services', { op: 'score', board: 'best', score: 1200 });
  assert.equal(s.status, 200); assert.equal(s.body.verified, true); assert.equal(s.body.best, 1200);
  const top = await w.page('score', { op: 'top', board: 'best' });
  assert.equal(top.body.verified, true); assert.deepEqual(top.body.rows.map((r) => [r.name, r.score]), [['Alice', 1200]]);
  // the board server code made is never the page's afterwards, whatever gcp.json says next
  w.q("UPDATE versions SET manifest = '{}'");
  assert.equal((await w.page('score', { op: 'submit', board: 'best', score: 9e12 })).status, 403);
  // stats and the achievement its goal unlocks
  for (let i = 0; i < 2; i++) await w.server('server-services', { op: 'stat', stat: 'add', name: 'wins' });
  w.q("UPDATE versions SET manifest = ?", JSON.stringify({ achievements: [{ id: 'champ', name: 'Champion', stat: 'wins', goal: 3 }] }));
  const third = await w.server('server-services', { op: 'stat', stat: 'add', name: 'wins' });
  assert.equal(third.body.value, 3); assert.deepEqual(third.body.unlocked, ['champ']);
  // another player of this game, named by id, without a request of theirs
  w.q("INSERT INTO users (id, email, name, pw_hash, status, created_at) VALUES ('u_bob', 'b@x', 'Bob', '', 'active', 1)");
  w.q("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at) VALUES ('ps_b', 'game01', 1, 'live', 'u_bob', 'player', 1, 1)");
  assert.equal((await w.server('server-services', { op: 'score', board: 'best', score: 800, player: 'u_bob' }, { caller: null })).status, 200);
  assert.equal(w.DB.sql.prepare("SELECT name FROM scores WHERE user_id = 'u_bob'").get().name, 'Bob');
  // nobody who never played here, never a verifier identity, and someone must be named when no player asked
  assert.equal((await w.server('server-services', { op: 'score', board: 'best', score: 1, player: 'u_stranger' })).status, 404);
  assert.equal((await w.server('server-services', { op: 'score', board: 'best', score: 1, player: 'verify:vf_x' })).status, 404);
  assert.equal((await w.server('server-services', { op: 'unlock', ids: ['tried'] }, { caller: null })).status, 400);
});

test('server code cannot use a key of another environment or a play key, and never writes a board players made', async () => {
  const w = await world();
  assert.equal((await w.server('server-services', { op: 'score', board: 'best', score: 1 }, { key: await storeKey(w.env, 'game01', 'preview') })).status, 401);
  assert.equal((await w.server('server-store', { op: 'get', key: 'k' }, { key: await playKey(w.env, 'game01', 'live') })).status, 401);
  assert.equal((await w.server('server-services', { op: 'score', board: 'best', score: 1 }, { key: 'nope' })).status, 401);
  await w.page('score', { op: 'submit', board: 'casual', score: 5 });
  const r = await w.server('server-services', { op: 'score', board: 'casual', score: 9 });
  assert.equal(r.status, 409); assert.equal(r.body.code, 'board_not_server_only');
});

test('the daily challenge only picks, takes and records boards server code writes', async () => {
  const w = await world();
  const T = Date.now(), q = w.q;
  // a busy board players write: never picked
  q("INSERT INTO boards (project_id, board, asc, created_at) VALUES ('game01', 'casual', 0, 1)");
  for (let i = 0; i < 6; i++) q("INSERT INTO scores (project_id, board, user_id, name, score, updated_at) VALUES ('game01', 'casual', ?, 'p', ?, ?)", 'p' + i, i, T);
  assert.equal(await ensureDaily(w.DB, T), null);
  await assert.rejects(setDaily(w.DB, dayOf(T), 'game01', 'casual', 'admin', T), /not a free, live game with that leaderboard/);
  // the server-only board: an admin may pick it, and server code's scores reach the day's board
  for (let i = 0; i < 3; i++) await w.server('server-services', { op: 'score', board: 'best', score: 10 + i });
  await setDaily(w.DB, dayOf(T), 'game01', 'best', 'admin', T);
  const s = await w.server('server-services', { op: 'score', board: 'best', score: 50 });
  assert.equal(s.body.daily, true);
  assert.equal(w.DB.sql.prepare('SELECT score FROM challenge_scores').get().score, 50);
  // the page cannot reach the day's board at all
  assert.equal((await w.page('score', { op: 'submit', board: 'best', score: 9e9 })).status, 403);
});

test('calls to the game\'s server code are limited per player, and per network without a session (M-03, F-02)', async () => {
  const count = (limit) => { const seen = new Map(); return { limit: async ({ key }) => { const n = (seen.get(key) || 0) + 1; seen.set(key, n); return { success: n <= limit }; }, seen }; };
  const session = count(3), anon = count(2), game = count(1000);
  const w = await world(null, { GAME_SESSION_RL: session, GAME_ANON_RL: anon, SERVER_RL: game });
  for (let i = 0; i < 3; i++) assert.equal((await w.server('server-call')).status, 204);
  assert.equal((await w.server('server-call')).status, 429, 'over this player\'s allowance');
  // another player's session still gets through
  w.q("INSERT INTO users (id, email, name, pw_hash, status, created_at) VALUES ('u_bob', 'b@x', 'Bob', '', 'active', 1)");
  w.q('INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)', 'login_b', 'u_bob', Date.now(), Date.now() + 86400_000);
  w.q("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at, login_id) VALUES ('ps_b', 'game01', 1, 'live', 'u_bob', 'player', 1, 1, 'login_b')");
  const bob = await signPlayToken({ g: 'game01', e: 'live', u: 'u_bob', n: 'Bob', k: 'player', s: 'ps_b', x: nowS() + 600 }, await playKey(w.env, 'game01', 'live'));
  assert.equal((await w.server('server-call', undefined, { caller: bob })).status, 204);
  // no session: by address, with a smaller allowance
  const anonCall = async (ip) => (await app.request('/server-call', { method: 'POST', headers: { 'x-gcp-game': 'game01', 'x-gcp-env': 'live', 'x-gcp-key': await storeKey(w.env, 'game01', 'live'), 'x-gcp-ip': ip } }, w.env)).status;
  assert.deepEqual([await anonCall('1.1.1.1'), await anonCall('1.1.1.1'), await anonCall('1.1.1.1'), await anonCall('2.2.2.2')], [204, 204, 429, 204]);
  // store calls: a session's own allowance, anonymous ones on a key of their own (never the signed-in players')
  await w.server('server-store', { op: 'get', key: 'k' }, { caller: bob });
  await w.server('server-store', { op: 'get', key: 'k' }, { caller: null });
  assert.ok(session.seen.has('store:game01:live:u_bob'), [...session.seen.keys()].join());
  assert.ok(game.seen.has('store:game01:live') && game.seen.has('store-anon:game01:live'));
  // a token from another game or a forged one counts as no session
  assert.equal((await w.server('server-call', undefined, { caller: 'x.y' })).status, 204);
});

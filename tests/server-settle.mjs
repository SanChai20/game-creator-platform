// The server-settled template (web/public/templates/server-settled): its server code runs inside the real game runtime,
// over the real server store (src/player-data.js on SQLite with the real migrations). Proves what the template promises:
// the page cannot decide an outcome or a reward, a forged score is ignored, a retried or doubled finish pays once, a
// request without a play session is refused, and the run's hidden state never reaches the page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, copyFileSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { serverStoreOp, saveOp } from '../src/player-data.js';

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
  return { prepare: (q) => stmt(q), batch: async (list) => { const out = []; for (const s of list) out.push(await s.run()); return out; } };
}

const tpl = new URL('../web/public/templates/server-settled/', import.meta.url);
const dir = mkdtempSync(join(tmpdir(), 'gcp-settle-'));
for (const f of ['game-worker.js', 'gcp-intrinsics.js', 'match-core.js']) copyFileSync(new URL(`../src/runtime/${f}`, import.meta.url), join(dir, f));
cpSync(new URL('server/', tpl), join(dir, 'server'), { recursive: true });
writeFileSync(join(dir, 'server/match.js'), 'export default null;\n');   // the platform's stand-in when a game has no matches
const rt = await import(pathToFileURL(join(dir, 'game-worker.js')).href);
const rules = await import(pathToFileURL(join(dir, 'server/rules.js')).href);

function game() {
  const db = d1(), calls = [];
  const env = {
    PREFIX: 'v/', GAME_ID: 'game01', SLUG: 'doors', VERSION: '1', ENV: 'live', PLAY_KEY: 'k', STORE_KEY: 'sk', PLATFORM: 'https://p',
    FILES: { get: async () => null },
    // the platform's server-store endpoint, answered by the real store code
    __testFetch: async (url, init) => {
      assert.equal(String(url), 'https://p/api/rt/server-store');
      const b = JSON.parse(init.body); calls.push(b);
      try { return Response.json(await serverStoreOp(db, 'game01', 'live', b)); } catch (e) { return Response.json({ error: e.message }, { status: e.status || 500 }); }
    },
  };
  const token = (u) => rt.signPlayToken({ g: 'game01', e: 'live', u, n: u, k: 'player', s: 'ps_' + u, x: Math.floor(Date.now() / 1000) + 600 }, 'k');
  const api = async (u, path, body) => {
    const headers = { 'content-type': 'application/json' };
    if (u) headers['x-gcp-token'] = await token(u);
    const r = await rt.handle(new Request(`https://g.example/api/${path}`, { method: 'POST', headers, body: JSON.stringify(body || {}) }), env, {});
    return { status: r.status, body: await r.json() };
  };
  return { db, env, api, calls, token };
}
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

async function playOut(api, u, pickDoor = () => 0) {
  let s = (await api(u, 'run/start')).body;
  while (!s.run.over) { await pause(rules.MIN_PICK_MS + 10); s = (await api(u, 'run/pick', { run: s.run.id, round: s.run.round, door: pickDoor(s.run.round) })).body; }
  return s;
}

test('a run is played and settled on the server; a forged score is ignored and the reward follows the rules', async () => {
  const { api } = game();
  const s = await playOut(api, 'u_alice');
  assert.ok(s.run.over && s.run.round >= 1 && s.run.round <= rules.ROUNDS);
  const f = await api('u_alice', 'run/finish', { run: s.run.id, score: 999999, coins: 1e9, reward: 1e9 });
  assert.equal(f.status, 200);
  assert.equal(f.body.paid, rules.reward({ score: s.run.score, round: s.run.round, lives: s.run.lives }));
  assert.equal(f.body.coins, f.body.paid);
  assert.ok(f.body.paid < 1000, 'the body\'s score had no effect');
});

test('a retried or doubled finish pays exactly once', async () => {
  const { api } = game();
  const s = await playOut(api, 'u_bob');
  const both = await Promise.all([api('u_bob', 'run/finish', { run: s.run.id }), api('u_bob', 'run/finish', { run: s.run.id })]);
  const paid = both.find((r) => !r.body.again).body.paid;
  assert.ok(both.every((r) => r.status === 200 && r.body.coins === paid), JSON.stringify(both));
  const retry = await api('u_bob', 'run/finish', { run: s.run.id });
  assert.equal(retry.body.again, true); assert.equal(retry.body.coins, paid);
  // a second run adds its own reward once more, and the first one is still not paid again
  const s2 = await playOut(api, 'u_bob', (r) => r % 3);
  const f2 = await api('u_bob', 'run/finish', { run: s2.run.id });
  assert.equal(f2.body.coins, paid + f2.body.paid);
  assert.equal((await api('u_bob', 'run/finish', { run: s.run.id })).body.coins, paid + f2.body.paid);
});

test('moves are checked: out of turn, a door that does not exist, too fast, an old run, an unfinished run', async () => {
  const { api } = game();
  const s = (await api('u_c', 'run/start')).body;
  assert.equal((await api('u_c', 'run/pick', { run: s.run.id, round: 0, door: 0 })).status, 409, 'faster than a person');
  await pause(rules.MIN_PICK_MS + 10);
  for (const door of [3, -1, 1.5, '1', null]) assert.equal((await api('u_c', 'run/pick', { run: s.run.id, round: 0, door })).status, 409, String(door));
  assert.equal((await api('u_c', 'run/pick', { run: s.run.id, round: 4, door: 0 })).status, 409, 'out of turn');
  assert.equal((await api('u_c', 'run/pick', { run: 'made-up', round: 0, door: 0 })).status, 409, 'not the current run');
  assert.equal((await api('u_c', 'run/finish', { run: s.run.id })).status, 409, 'the run is not over');
  const one = await api('u_c', 'run/pick', { run: s.run.id, round: 0, door: 1 });
  assert.equal(one.status, 200);
  const again = await api('u_c', 'run/pick', { run: s.run.id, round: 0, door: 1 });
  assert.deepEqual(again.body, one.body, 'the same pick sent twice is answered, not played twice');
  assert.equal((await api('u_c', 'run/pick', { run: s.run.id, round: 0, door: 2 })).status, 409, 'a different door for a round already played');
  const old = s.run.id; const s2 = (await api('u_c', 'run/start')).body;
  assert.notEqual(s2.run.id, old);
  await pause(rules.MIN_PICK_MS + 10);
  assert.equal((await api('u_c', 'run/pick', { run: old, round: 1, door: 0 })).status, 409, 'an abandoned run cannot be played on');
});

test('no play session, no game: nothing is read or written', async () => {
  const { api, calls } = game();
  for (const p of ['run/start', 'run/pick', 'run/finish', 'wallet']) assert.equal((await api(null, p)).status, 401, p);
  assert.equal(calls.length, 0);
});

test('the page never sees the seed or the reward table, and cannot read or change the server\'s record', async () => {
  const { api, db } = game();
  const s = (await api('u_d', 'run/start')).body;
  assert.deepEqual(Object.keys(s.run).sort(), ['id', 'lives', 'over', 'round', 'rounds', 'score']);
  const stored = (await serverStoreOp(db, 'game01', 'live', { op: 'get', key: 'server:progress', player: 'u_d' })).value;
  assert.equal(typeof stored.run.seed, 'number', 'the seed is kept on the server');
  assert.ok(!JSON.stringify(s).includes(String(stored.run.seed)));
  const tok = { g: 'game01', e: 'live', u: 'u_d', k: 'player', s: 'ps_u_d' };
  await assert.rejects(saveOp(db, tok, { op: 'get', key: 'server:progress' }), /server code/);
  await assert.rejects(saveOp(db, tok, { op: 'set', key: 'server:progress', value: { coins: 1e9, run: null, paid: [] } }), /server code/);
  assert.deepEqual((await saveOp(db, tok, { op: 'list' })).keys, []);
  // every player has a record of their own
  assert.equal((await api('u_e', 'wallet')).body.coins, 0);
});

test('outcomes come from the hidden seed: one trap per round, the same door always gives the same thing', () => {
  for (let seed = 1; seed < 200; seed++) for (let r = 0; r < rules.ROUNDS; r++) {
    const kinds = [0, 1, 2].map((d) => rules.roll(seed, r, d).kind);
    assert.equal(kinds.filter((k) => k === 'trap').length, 1, `${seed}/${r}`);
    assert.deepEqual([0, 1, 2].map((d) => rules.roll(seed, r, d).kind), kinds);
  }
});

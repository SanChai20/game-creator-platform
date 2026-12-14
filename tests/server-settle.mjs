// The server-settled template (web/public/templates/server-settled): its server code runs inside the real game runtime,
// over the real server store (src/player-data.js on SQLite with the real migrations). Proves what the template promises:
// the page cannot decide an outcome or a reward, a forged score is ignored, the move that ends a run pays it in the same write, so
// a dropped connection, a retry or a new run cannot lose or repeat a reward, a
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
  const db = d1(), calls = [], boards = [];
  const env = {
    PREFIX: 'v/', GAME_ID: 'game01', SLUG: 'doors', VERSION: '1', ENV: 'live', PLAY_KEY: 'k', STORE_KEY: 'sk', PLATFORM: 'https://p',
    FILES: { get: async () => null },
    // the platform's server-store endpoint, answered by the real store code
    __testFetch: async (url, init) => {
      if (String(url) === 'https://p/api/rt/server-call') return new Response(null, { status: 204 });   // under the per-player limit
      if (String(url) === 'https://p/api/rt/server-services') {
        // the platform's server-only leaderboard: the player is the one whose request it is (x-gcp-play)
        const b = JSON.parse(init.body); boards.push({ ...b, caller: !!(init.headers?.get ? init.headers.get('x-gcp-play') : init.headers?.['x-gcp-play']) });
        return Response.json({ ok: true, best: b.score, verified: true });
      }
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
  return { db, env, api, calls, token, boards };
}
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

async function playOut(api, u, pickDoor = () => 0) {
  let s = (await api(u, 'run/start')).body;
  assert.ok(s.run, JSON.stringify(s));
  while (!s.run.over) { await pause(rules.MIN_PICK_MS + 10); s = (await api(u, 'run/pick', { run: s.run.id, round: s.run.round, door: pickDoor(s.run.round) })).body; }
  return s;
}

test('a run is played and settled on the server; a forged score is ignored and the reward follows the rules', async () => {
  const { api } = game();
  const s = await playOut(api, 'u_alice');
  assert.ok(s.run.over && s.run.round >= 1 && s.run.round <= rules.ROUNDS);
  // the move that ended the run paid it, in the same write
  assert.equal(s.paid, rules.reward({ score: s.run.score, round: s.run.round, lives: s.run.lives }));
  assert.equal(s.coins, s.paid);
  const f = await api('u_alice', 'run/finish', { run: s.run.id, score: 999999, coins: 1e9, reward: 1e9 });
  assert.equal(f.status, 200);
  assert.equal(f.body.paid, s.paid); assert.equal(f.body.coins, s.paid, 'the body\'s score had no effect, and nothing more was paid');
});

test('a dropped connection before the reward, a lost answer or a new run started next: paid exactly once', async () => {
  const { api } = game();
  // play to the last move, and lose its answer (the connection drops after the server decided)
  let s = (await api('u_bob', 'run/start')).body;
  let last;
  while (!s.run.over) {
    await pause(rules.MIN_PICK_MS + 10);
    last = { run: s.run.id, round: s.run.round, door: 0 };
    s = (await api('u_bob', 'run/pick', last)).body;
  }
  const due = s.paid;
  // reopen: the wallet already holds the reward, nothing to claim
  const w = (await api('u_bob', 'wallet')).body;
  assert.equal(w.coins, due);
  // the page retries the lost move, twice at once: answered with what happened, paid nothing more
  const retries = await Promise.all([api('u_bob', 'run/pick', last), api('u_bob', 'run/pick', last)]);
  for (const r of retries) { assert.equal(r.status, 200); assert.equal(r.body.paid, due); assert.equal(r.body.coins, due); }
  // a new run started before asking about the old one: the old run is still paid once, with its receipt
  await pause(rules.START_GAP_MS);
  const s2 = (await api('u_bob', 'run/start')).body;
  assert.equal(s2.coins, due);
  const old = await api('u_bob', 'run/finish', { run: s.run.id });
  assert.equal(old.status, 200); assert.equal(old.body.paid, due); assert.equal(old.body.coins, due);
  // the second run adds its own reward once
  await pause(rules.START_GAP_MS);
  const s3 = await playOut(api, 'u_bob', (r) => r % 3);
  assert.equal(s3.coins, due + s3.paid);
  assert.equal((await api('u_bob', 'wallet')).body.coins, due + s3.paid);
});

test('the last move sent twice at once ends and pays the run once', async () => {
  const { api } = game();
  let s = (await api('u_e', 'run/start')).body;
  while (s.run.round < rules.ROUNDS - 1 && s.run.lives > 1) { await pause(rules.MIN_PICK_MS + 10); s = (await api('u_e', 'run/pick', { run: s.run.id, round: s.run.round, door: 1 })).body; }
  if (s.run.over) return;   // this seed ended early: covered by the test above
  await pause(rules.MIN_PICK_MS + 10);
  const move = { run: s.run.id, round: s.run.round, door: 2 };
  const both = await Promise.all([api('u_e', 'run/pick', move), api('u_e', 'run/pick', move)]);
  const w = (await api('u_e', 'wallet')).body;
  for (const r of both) assert.equal(r.status, 200, JSON.stringify(r.body));
  if (w.run.over) { assert.ok(both.every((r) => r.body.paid === w.coins)); assert.equal(w.coins, both[0].body.paid); }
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
  assert.equal((await api('u_c', 'run/finish', { run: 'made-up' })).status, 409, 'no such run');
  const one = await api('u_c', 'run/pick', { run: s.run.id, round: 0, door: 1 });
  assert.equal(one.status, 200);
  const again = await api('u_c', 'run/pick', { run: s.run.id, round: 0, door: 1 });
  assert.deepEqual(again.body, one.body, 'the same pick sent twice is answered, not played twice');
  assert.equal((await api('u_c', 'run/pick', { run: s.run.id, round: 0, door: 2 })).status, 409, 'a different door for a round already played');
  const old = s.run.id;
  assert.equal((await api('u_c', 'run/start')).status, 409, 'a new run straight after the last one: a script rerolling');
  await pause(rules.START_GAP_MS);
  const s2 = (await api('u_c', 'run/start')).body;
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

test('a finished run goes on the server-only board from server code; the page cannot post a score at all', async () => {
  const { api, boards } = game();
  const s = await playOut(api, 'u_f');
  assert.deepEqual(boards.map((b) => [b.op, b.board, b.score, b.player, b.caller]), [['score', 'best', s.run.score, '', true]]);
  const declared = JSON.parse(readFileSync(new URL('gcp.json', tpl), 'utf8'));
  assert.deepEqual(declared.services, { trusted: true }, 'the template declares every board server-only');
});

test('a script farming runs: one start per gap, and coins for a limited number of runs a day', async () => {
  const { api, db } = game();
  assert.equal((await api('u_g', 'run/start')).status, 200);
  assert.equal((await api('u_g', 'run/start')).status, 409);
  // the day's paid runs used up (as the server keeps them in the player's record): the next run pays nothing
  const stored = (await serverStoreOp(db, 'game01', 'live', { op: 'get', key: 'server:progress', player: 'u_g' })).value;
  stored.today = { day: new Date().toISOString().slice(0, 10), paid: rules.PAID_RUNS_PER_DAY };
  await serverStoreOp(db, 'game01', 'live', { op: 'set', key: 'server:progress', value: stored, player: 'u_g' });
  await pause(rules.START_GAP_MS);
  const s = await playOut(api, 'u_g');
  assert.equal(s.paid, 0); assert.equal(s.coins, 0); assert.equal(s.paid_runs_left, 0);
});

// Players who open a room at the same moment (review 2026-12-22, finding 19; src/room.ts): while the join asks the
// database whether the play session stands, others join. One host, everyone sees everyone, and the size holds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { d1, load } from './audit-harness.mjs';

class Socket {
  sent = []; att = null; closed = false;
  serializeAttachment(v) { this.att = v; } deserializeAttachment() { return this.att; }
  send(m) { this.sent.push(JSON.parse(m)); } close(code) { if (!this.closed) { this.closed = true; this.code = code; } }
}
globalThis.WebSocketPair = function () { const server = new Socket(); return [{ server }, server]; };
const Real = globalThis.Response;
globalThis.Response = function (b, i) { return i?.status === 101 ? { status: 101, webSocket: i.webSocket } : new Real(b, i); };
const { GameRoom } = await load('src/room.ts');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** The three players' sockets after joining `gap` ms apart; every database read takes 20 ms. */
async function join(gap, caps) {
  const DB = d1(), t = Date.now(), users = ['u_a', 'u_b', 'u_c'];
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_o', 'o@x.test', 'O', '', 'user', 'active', 0); INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1', 'u_o', 'g', 'G', 'live', 0, 0, 0)");
  for (const u of users) {
    DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES (?, ?, ?, '', 'user', 'active', 0)").run(u, u + '@x.test', u);
    DB.sql.prepare('INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run('l_' + u, u, t, t + 1e9);
    DB.sql.prepare("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at, login_id) VALUES (?, 'g1', 1, 'live', ?, 'player', ?, ?, ?)").run('ps_' + u, u, t, t, 'l_' + u);
  }
  const slow = (s) => ({ bind: (...a) => slow(s.bind(...a)), first: async () => { await wait(20); return s.first(); }, all: async () => { await wait(20); return s.all(); }, run: async () => { await wait(20); return s.run(); } });
  const store = new Map(), socks = [];
  const ctx = {
    acceptWebSocket: (w) => socks.push(w), getWebSockets: () => socks.filter((w) => !w.closed),
    storage: { get: async (k) => store.get(k), put: async (k, v) => { store.set(k, v); }, getAlarm: async () => null, setAlarm: async () => {}, deleteAlarm: async () => {}, deleteAll: async () => store.clear() },
  };
  const room = new GameRoom(ctx, { DB: { prepare: (q) => slow(DB.prepare(q)) } });
  const joins = [];
  for (const [i, u] of users.entries()) {
    joins.push(room.fetch({ url: `https://x/api/rt/room?uid=${u}&name=${u}&cap=${caps[i]}&g=g1&e=live&r=lobby&s=ps_${u}&k=player&x=${Math.floor(t / 1000) + 1800}`, headers: new Headers({ upgrade: 'websocket' }) }));
    await wait(gap);
  }
  return { room, ws: (await Promise.all(joins)).map((r) => r.webSocket.server) };
}
const welcome = (w) => w.sent.find((m) => m.t === 'welcome');

for (const gap of [0, 5, 60]) {
  test(`players joining ${gap} ms apart get one host, hear of each other and keep to the room's size`, async () => {
    const { room, ws } = await join(gap, [2, 2, 2]), [a, b, c] = ws;
    assert.equal(c.code, 4003, 'the third finds the room full');
    assert.deepEqual([welcome(a).host, welcome(b).host], ['u_a', 'u_a']);
    assert.deepEqual(welcome(b).peers.map((p) => p.id), ['u_a']);
    assert.deepEqual(a.sent.filter((m) => m.t === 'join').map((m) => m.peer.id), ['u_b']);
    assert.deepEqual((await room.inspect()).players.map((p) => [p.id, p.host]), [['u_a', true], ['u_b', false]]);
  });
}

test('the size is the one the first player opened the room with', async () => {
  const { ws } = await join(5, [2, 8, 8]);
  assert.equal(ws[2].code, 4003);
});

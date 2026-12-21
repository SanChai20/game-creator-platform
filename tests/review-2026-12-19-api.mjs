// Review of 2026-12-19, areas D (REST API refactor and auth) and F (Workbench and web): D1, D2, D3, D6, F2, F3.
// Each test reproduces one finding against main @ 4a9d531 and holds the fix. Real migrations (in-memory SQLite through
// tests/audit-harness.mjs) and the real Worker; every outbound fetch is refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { REPO, load, d1 } from './audit-harness.mjs';

globalThis.fetch = async (u) => { throw new Error('network disabled in tests: ' + String(u?.url || u).slice(0, 60)); };
globalThis.WebSocketPair ??= class { constructor() { this[0] = {}; this[1] = {}; } };

const { default: worker } = await load('src/index.ts');
const auth = await load('src/auth.ts');
const { playKey } = await load('src/deploy.ts');
const { signPlayToken } = await load('src/runtime/game-worker.js');
const CTX = { waitUntil: (p) => { Promise.resolve(p).catch(() => {}); }, passThroughOnException() {} };
const ORIGIN = 'https://hearthcade.test';

function makeR2() {
  const map = new Map();
  return { map,
    async put(k, v, o = {}) { map.set(k, { body: v instanceof Uint8Array ? v : new TextEncoder().encode(String(v)), type: o?.httpMetadata?.contentType }); },
    async get(k) { const i = map.get(k); if (!i) return null; return { key: k, size: i.body.byteLength, httpEtag: '"e"', httpMetadata: { contentType: i.type }, async text() { return new TextDecoder().decode(i.body); }, async arrayBuffer() { return i.body.slice().buffer; }, body: new ReadableStream({ start(c) { c.enqueue(i.body); c.close(); } }) }; },
    async head(k) { const i = map.get(k); return i ? { key: k, size: i.body.byteLength } : null; },
    async delete(k) { for (const x of [].concat(k)) map.delete(x); },
    async list({ prefix = '', cursor } = {}) { return { objects: [...map.keys()].filter((k) => k.startsWith(prefix)).sort().map((key) => ({ key, size: map.get(key).body.byteLength, uploaded: new Date(1) })), truncated: false }; },
  };
}
function makeEnv(extra = {}) {
  const kv = new Map();
  return { DB: d1(), FILES: makeR2(),
    OAUTH_KV: { async get(k) { return kv.get(k) ?? null; }, async put(k, v) { kv.set(k, v); }, async delete(k) { kv.delete(k); }, async list() { return { keys: [...kv.keys()].map((name) => ({ name })), list_complete: true }; } },
    SESSION_SECRET: 'test-session-secret-0123456789abcdef', DEPLOY_DRIVER: 'local',
    PUBLIC_ORIGIN: ORIGIN, CREATOR_ORIGIN: 'https://creator.hearthcade.test', ADMIN_ORIGIN: 'https://admin.hearthcade.test', ...extra };
}
function seedUser(env, id) {
  env.DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at, email_verified_at) VALUES (?, ?, ?, '', 'user', 'active', 1, 1)").run(id, `${id}@example.test`, id);
}
function seedProject(env, id, owner, extra = {}) {
  env.DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, live_version, next_version, created_at, updated_at, published_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 1)")
    .run(id, owner, extra.slug || id, `Title ${id}`, extra.status ?? 'live', extra.price_cents ?? 0, extra.live_version ?? 1, extra.next_version ?? 2);
}
async function login(env, userId) {
  const cookies = await auth.createSessionCookies(env, new Request(ORIGIN + '/'), userId, 'email', 'play', false);
  return cookies.map((c) => c.split(';')[0]).filter((c) => !/=$/.test(c)).join('; ');
}
async function call(env, method, path, { cookie, body, headers = {}, raw } = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  if (method !== 'GET' && method !== 'HEAD' && !('origin' in h)) h.origin = ORIGIN;
  let b;
  if (raw !== undefined) b = raw; else if (body !== undefined) { b = JSON.stringify(body); h['content-type'] = 'application/json'; }
  const res = await worker.fetch(new Request(ORIGIN + path, { method, headers: h, body: b }), env, CTX);
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text };
}

// ---- D1: watching a friend / spectating ----------------------------------------------------------------------------
function watchEnv() {
  const forwarded = [];
  const env = makeEnv({
    SOCIAL: { idFromName: (id) => id, get: () => ({ watchInfo: async () => ({ game: { id: 'glive001', slug: 'glive001', title: 'G1' }, room: 'match-9' }) }) },
    ROOMS: { idFromName: (k) => k, get: () => ({ fetch: async (req) => { forwarded.push(req.url); return new Response('room joined', { status: 200 }); } }) },
  });
  seedUser(env, 'u_owner'); seedUser(env, 'u_viewer'); seedUser(env, 'u_stranger'); seedProject(env, 'glive001', 'u_owner');
  env.DB.sql.prepare("INSERT INTO friendships (user_id, friend_id, created_at) VALUES ('u_owner','u_viewer',1), ('u_viewer','u_owner',1)").run();
  // the friend is playing, in room match-9
  // (the friend's play is fresh: a ticket is only for a room the friend is in now, review 2026-12-20 F7)
  env.DB.sql.prepare(`INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at) VALUES ('sid0','glive001',1,'live','u_owner','player',1,${Date.now()}), ('sid1','glive001',1,'live','u_viewer','player',1,1), ('sid2','glive001',1,'live','u_stranger','player',1,1)`).run();
  env.DB.sql.prepare("INSERT INTO room_presence (project_id, env, room, players, updated_at) VALUES ('glive001','live','match-9',2,1)").run();
  return { env, forwarded };
}
const playTok = async (env, u, s) => signPlayToken({ g: 'glive001', e: 'live', u, k: 'player', n: u, s, x: Math.floor(Date.now() / 1000) + 900 }, await playKey(env, 'glive001', 'live'));

test('D1: a spectator socket opens with the ticket, a spent ticket is refused, and a reconnect gets a fresh ticket', async () => {
  const { env, forwarded } = watchEnv();
  const w = await call(env, 'POST', '/api/social/friends/u_owner/watch', { cookie: await login(env, 'u_viewer') });
  assert.equal(w.status, 200, w.text);
  const t = await playTok(env, 'u_viewer', 'sid1');
  const room = (ticket) => call(env, 'GET', `/api/rt/room?room=match-9&t=${encodeURIComponent(t)}&watch=1${ticket ? `&watch_ticket=${encodeURIComponent(ticket)}` : ''}`);
  assert.equal((await room(null)).status, 403, 'no ticket: refused (server check unchanged)');
  assert.equal((await room(w.json.ticket)).status, 200);
  assert.equal((await room(w.json.ticket)).status, 403, 'a ticket is single use');
  // the SDK's reconnect: a fresh ticket from the play session, checked again
  const fresh = await call(env, 'POST', '/api/rt/watch-ticket', { raw: JSON.stringify({ t, room: 'match-9' }), headers: { 'content-type': 'text/plain' } });
  assert.equal(fresh.status, 200, fresh.text);
  assert.match(fresh.json.ticket, /^wt_/);
  assert.equal((await room(fresh.json.ticket)).status, 200);
  assert.equal(forwarded.length, 2);
  assert.ok(forwarded.every((u) => u.includes('&w=1')));
});

test('D1: the play-session ticket route keeps the same checks (stranger, empty room, other room)', async () => {
  const { env } = watchEnv();
  const ask = async (t, room) => call(env, 'POST', '/api/rt/watch-ticket', { raw: JSON.stringify({ t, room }), headers: { 'content-type': 'text/plain' } });
  const stranger = await ask(await playTok(env, 'u_stranger', 'sid2'), 'match-9');
  assert.equal(stranger.status, 403, 'not a friend of anyone in the room: no ticket');
  const empty = await ask(await playTok(env, 'u_viewer', 'sid1'), 'nobody-here');
  assert.equal(empty.status, 403, 'a room nobody plays in: no ticket');
  const bad = await ask(await playTok(env, 'u_viewer', 'sid1'), '../x');
  assert.equal(bad.status, 400);
  // a ticket minted for one room is refused on another
  const ok = await ask(await playTok(env, 'u_viewer', 'sid1'), 'match-9');
  const other = await call(env, 'GET', `/api/rt/room?room=match-8&t=${encodeURIComponent(await playTok(env, 'u_viewer', 'sid1'))}&watch=1&watch_ticket=${ok.json.ticket}`);
  assert.equal(other.status, 403);
});

test('F7 (re-review 2026-12-21): both room routes find the sharing friend among 26 playing friends, and refuse another room', async () => {
  const sharing = {};
  const env = makeEnv({
    SOCIAL: { idFromName: (id) => id, get: (id) => ({ watchInfo: async () => sharing[id] || null }) },
    ROOMS: { idFromName: (k) => k, get: () => ({ fetch: async () => new Response('room joined', { status: 200 }) }) },
  });
  seedUser(env, 'u_owner'); seedUser(env, 'u_viewer'); seedProject(env, 'glive001', 'u_owner');
  const now = Date.now();
  env.DB.sql.prepare("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at) VALUES ('sid1','glive001',1,'live','u_viewer','player',?,?)").run(now, now);
  for (let i = 0; i < 26; i++) {
    const id = 'u_f' + String(i).padStart(2, '0');
    seedUser(env, id);
    env.DB.sql.prepare("INSERT INTO friendships (user_id, friend_id, created_at) VALUES ('u_viewer', ?, 1), (?, 'u_viewer', 1)").run(id, id);
    env.DB.sql.prepare("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at) VALUES (?, 'glive001', 1, 'live', ?, 'player', ?, ?)").run('ps_' + id, id, now, now);
    sharing[id] = { game: { id: 'glive001', slug: 'glive001', title: 'G1' }, room: 'other-room' };
  }
  sharing.u_f25 = { game: { id: 'glive001', slug: 'glive001', title: 'G1' }, room: 'match-9' };
  env.DB.sql.prepare("INSERT INTO room_presence (project_id, env, room, players, updated_at) VALUES ('glive001','live','match-9',2,?), ('glive001','live','match-8',2,?)").run(now, now);
  const cookie = await login(env, 'u_viewer');
  const web = (room) => call(env, 'POST', '/api/games/glive001/watch-ticket', { cookie, body: { room } });
  const t = await playTok(env, 'u_viewer', 'sid1');
  const sdk = (room) => call(env, 'POST', '/api/rt/watch-ticket', { raw: JSON.stringify({ t, room }), headers: { 'content-type': 'text/plain' } });
  const w = await web('match-9');
  assert.equal(w.status, 200, w.text);
  const r = await sdk('match-9');
  assert.equal(r.status, 200, r.text);
  assert.equal((await web('match-8')).status, 403, 'a room no friend shares');
  assert.equal((await sdk('match-8')).status, 403, 'a room no friend shares');
});

function loadSdk(search, fetchImpl) {
  let now = 0; const noop = () => {};
  const sockets = [], timeouts = []; let ids = 1;
  class FakeWS {
    constructor(url) { this.url = url; this.readyState = 0; this.sent = []; sockets.push(this); }
    send(t) { this.sent.push(t); }
    close(code) { this.readyState = 3; this.closedWith = code; }
    open() { this.readyState = 1; this.onopen && this.onopen({}); }
    recv(m) { this.onmessage({ data: JSON.stringify(m) }); }
    drop(code = 1006) { this.readyState = 3; this.onclose && this.onclose({ code, reason: '' }); }
  }
  const config = { api: 'https://p.example', token: 'tok', gameId: 'g', version: 1, env: 'live', base: '/play/g', player: { id: 'me', name: 'Me' }, kind: 'player', session: 's' };
  const win = { addEventListener: noop, requestAnimationFrame: () => 0, location: { search, pathname: '/', hash: '', origin: 'https://g.example' }, history: { replaceState: noop }, __GCP_CONFIG: config };
  const ctx = {
    window: win, location: win.location, history: win.history, URLSearchParams, console: { ...console, error: noop, log: noop, warn: noop }, navigator: {},
    document: { addEventListener: noop, createElement: () => ({ getContext: () => null, style: {} }), documentElement: { style: {} }, head: { appendChild: noop }, body: null, querySelector: () => null },
    performance: { now: () => now, timeOrigin: 1.7e12 },
    setTimeout: (fn, ms) => { timeouts.push({ fn, at: now + (ms || 0) }); return 0; }, clearTimeout: noop,
    setInterval: () => ids++, clearInterval: noop,
    localStorage: { getItem: () => null, setItem: noop, removeItem: noop }, fetch: fetchImpl, Promise, JSON, Math, Object, Array, Date, Number, String, isFinite, Error, Blob: class {}, Uint8Array, Float32Array, ArrayBuffer, DataView, TextEncoder, TextDecoder,
    WebSocket: FakeWS, encodeURIComponent,
  };
  win.window = win; Object.assign(win, ctx);
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(`${REPO}/web/public/sdk/gcp.js`, 'utf8'), ctx);
  const flush = () => new Promise((r) => setImmediate(r));
  const advance = async (ms) => { now += ms; for (const t of timeouts.splice(0)) if (t.at <= now) t.fn(); else timeouts.push(t); await flush(); await flush(); };
  return { GCP: win.GCP, sockets, advance, flush };
}

test('D1: the SDK spends the launch ticket first, then asks for a fresh ticket on each reconnect', async () => {
  const asked = [];
  let n = 0;
  const fetchImpl = async (url, init) => {
    asked.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ ok: true, ticket: 'wt_fresh' + (++n) + 'xxxxxxxx' }), { status: 200 });
  };
  const sdk = loadSdk('?gcp_watch=match-9&gcp_watch_ticket=wt_launchticket123', fetchImpl);
  assert.equal(sdk.GCP.launch.watch, 'match-9');
  const view = sdk.GCP.room('match-9', { watch: true });
  await sdk.flush();
  assert.equal(sdk.sockets.length, 1);
  assert.match(sdk.sockets[0].url, /\/api\/rt\/room\?room=match-9&t=tok&watch=1&watch_ticket=wt_launchticket123$/);
  assert.equal(asked.length, 0, 'the launch ticket needs no request');
  sdk.sockets[0].drop(1006);
  await sdk.advance(600);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].url, 'https://p.example/api/rt/watch-ticket');
  assert.deepEqual({ t: asked[0].body.t, room: asked[0].body.room }, { t: 'tok', room: 'match-9' });
  assert.equal(sdk.sockets.length, 2);
  assert.match(sdk.sockets[1].url, /&watch=1&watch_ticket=wt_fresh1xxxxxxxx$/);
  // a second spectator room on the same code does not reuse the spent launch ticket
  sdk.GCP.room('match-9', { watch: true });
  await sdk.flush();
  assert.equal(asked.length, 2);
  assert.match(sdk.sockets[2].url, /watch_ticket=wt_fresh2/);
  void view;
});

test('D1: a refused ticket ends the spectator room with not_watchable; players open rooms without a ticket', async () => {
  const fetchImpl = async () => new Response(JSON.stringify({ error: 'There is nothing to watch right now.', code: 'not_watchable' }), { status: 409 });
  const sdk = loadSdk('', fetchImpl);
  const view = sdk.GCP.room('match-9', { watch: true });
  const errors = [], closes = [];
  view.on('error', (e) => errors.push(e.code)); view.on('close', (c) => closes.push(c));
  await sdk.flush(); await sdk.flush();
  assert.deepEqual(errors, ['not_watchable']);
  assert.deepEqual(closes, [4003]);
  assert.equal(sdk.sockets.length, 0);
  await sdk.advance(10_000);
  assert.equal(sdk.sockets.length, 0, 'no retries after a refusal');
  sdk.GCP.room('lobby');
  await sdk.flush();
  assert.match(sdk.sockets[0].url, /room=lobby&t=tok$/);
});

test('D1: the web app hands the friend-watch ticket to the game (gcp_watch_ticket), not in the page address', () => {
  const social = fs.readFileSync(`${REPO}/web/src/social.tsx`, 'utf8'), game = fs.readFileSync(`${REPO}/web/src/pages/Game.tsx`, 'utf8');
  assert.match(social, /export function takeWatchTicket\(/);
  assert.match(social, /watchTicket = r\.ticket \?/);
  assert.doesNotMatch(social.split('async function watchFriend')[1].split('\n}')[0], /navigate\([^)]*ticket/);
  assert.match(game, /searchParams\.set\('gcp_watch_ticket', ticket\)/);
  assert.match(game, /takeWatchTicket\(slug, w\)/);
});

// ---- D2: store page and clip views ---------------------------------------------------------------------------------
test('D2: the store page and the clip page report their view; the server keeps one per visitor (6 h / 1 h)', async () => {
  const env = makeEnv();
  seedUser(env, 'u_owner'); seedUser(env, 'u_p1'); seedUser(env, 'u_p2'); seedProject(env, 'g1', 'u_owner');
  env.DB.sql.prepare("INSERT INTO clips (id, project_id, user_id, r2_key, type, bytes, ms, title, created_at) VALUES ('c1','g1','u_p1','clips/c1.webm','video/webm',10,1000,'t',1)").run();
  const views = () => ({ game: env.DB.sql.prepare("SELECT COALESCE(SUM(views),0) AS v FROM game_daily WHERE project_id='g1'").get().v, shared: env.DB.sql.prepare("SELECT COALESCE(SUM(shared_views),0) AS v FROM game_daily WHERE project_id='g1'").get().v, clip: env.DB.sql.prepare("SELECT views FROM clips WHERE id='c1'").get().views });
  const ua = { 'user-agent': 'Mozilla/5.0' };
  const p2 = await login(env, 'u_p2'), owner = await login(env, 'u_owner'), maker = await login(env, 'u_p1');
  // what the web app does now: load the page (read only), then the beacon
  assert.equal((await call(env, 'GET', '/api/games/g1', { cookie: p2, headers: ua })).status, 200);
  assert.equal((await call(env, 'POST', '/api/games/g1/view', { cookie: p2, body: { ref: 'share' }, headers: ua })).json.counted, true);
  assert.equal((await call(env, 'POST', '/api/games/g1/view', { cookie: p2, body: {}, headers: ua })).json.counted, false, 'a reload within 6 hours is not counted again');
  assert.equal((await call(env, 'POST', '/api/games/g1/view', { cookie: owner, body: {}, headers: ua })).json.counted, false, 'the owner is not counted');
  assert.equal((await call(env, 'POST', '/api/clips/c1/view', { cookie: p2 })).json.counted, true);
  assert.equal((await call(env, 'POST', '/api/clips/c1/view', { cookie: p2 })).json.counted, false, 'once an hour per viewer');
  assert.equal((await call(env, 'POST', '/api/clips/c1/view', { cookie: maker })).json.counted, false, 'the maker is not counted');
  assert.deepEqual(views(), { game: 1, shared: 1, clip: 1 });
  // the pages call the beacons
  const game = fs.readFileSync(`${REPO}/web/src/pages/Game.tsx`, 'utf8'), clip = fs.readFileSync(`${REPO}/web/src/clip-ui.tsx`, 'utf8');
  assert.match(game, /api\(`\/games\/\$\{encodeURIComponent\(slug\)\}\/view`, \{ body: ref \? \{ ref \} : \{\} \}\)/);
  assert.match(clip, /api\(`\/clips\/\$\{encodeURIComponent\(id\)\}\/view`, \{ method: 'POST' \}\)/);
});

// ---- D3: deleting a project keeps its streamed workspace files -----------------------------------------------------
test('D3: deleting a project removes only staged leftovers under ws/<id>/.obj/, never a streamed file a row points at', async () => {
  const env = makeEnv();
  seedUser(env, 'u_owner'); seedProject(env, 'pdraft01', 'u_owner', { status: 'draft', live_version: null });
  seedProject(env, 'pother01', 'u_owner', { status: 'draft', live_version: null });
  const put = (k) => env.FILES.put(k, 'x');
  await put('ws/pdraft01/index.html');
  await put('ws/pdraft01/.obj/tok000000001/game.wasm');   // a streamed upload, kept there for good
  await put('ws/pdraft01/.obj/tok000000002/game.wasm');   // a staged object no row points at (a broken upload)
  await put('ws/pother01/.obj/tok000000003/big.pck');     // another project's file
  const ins = env.DB.sql.prepare('INSERT INTO files (project_id, path, size, sha, ctype, updated_at, obj_key) VALUES (?, ?, 1, ?, ?, 1, ?)');
  ins.run('pdraft01', 'index.html', 'a', 'text/html', null);
  ins.run('pdraft01', 'game.wasm', 'b', 'application/wasm', 'ws/pdraft01/.obj/tok000000001/game.wasm');
  ins.run('pother01', 'big.pck', 'c', 'application/octet-stream', 'ws/pother01/.obj/tok000000003/big.pck');
  // the creator's delete (the console route and MCP both end in deleteProject)
  const { deleteProject } = await load('src/project-delete.ts');
  const { getProject, readFile } = await load('src/projects.ts');
  const out = await deleteProject(env, await auth.userById(env, 'u_owner'), await getProject(env, 'pdraft01'), 'pdraft01', 'test');
  assert.equal(out.deleted, true);
  assert.equal(env.DB.sql.prepare("SELECT status FROM projects WHERE id = 'pdraft01'").get().status, 'removed');
  assert.deepEqual([...env.FILES.map.keys()].sort(), ['ws/pdraft01/.obj/tok000000001/game.wasm', 'ws/pdraft01/index.html', 'ws/pother01/.obj/tok000000003/big.pck']);
  // restored by an admin (the statement of the admin restore), the streamed file reads again
  env.DB.sql.prepare("UPDATE projects SET status = 'draft', removed_reason = NULL, deleted_at = NULL WHERE id = 'pdraft01'").run();
  assert.equal((await readFile(env, 'pdraft01', 'game.wasm')).bytes.byteLength, 1);
});

// ---- D6: clip and level moderation goes through NEEDS.community ----------------------------------------------------
test('D6: who may hide clips and levels is NEEDS.community (src/collab-core.ts), with the same answers as before', async () => {
  const env = makeEnv();
  const clips = await load('src/clips.js'), levels = await load('src/levels.js'), core = await load('src/collab-core.ts');
  const { canModerateCommunity } = await load('src/services/team.ts');
  for (const u of ['u_owner', 'u_maker', 'm_admin', 'm_store2', 'm_store1', 'm_dev2', 'm_buyers2', 'u_none']) seedUser(env, u);
  seedProject(env, 'g1', 'u_owner');
  const mem = env.DB.sql.prepare("INSERT INTO project_members (project_id, user_id, role, perms, added_by, created_at, updated_at) VALUES ('g1', ?, ?, ?, 'u_owner', 0, 0)");
  mem.run('m_admin', 'admin', '{}');
  mem.run('m_store2', 'member', JSON.stringify({ store: 2 }));
  mem.run('m_store1', 'member', JSON.stringify({ store: 1, dev: 2 }));
  mem.run('m_dev2', 'member', JSON.stringify({ dev: 2, merge: true, publish: true }));
  mem.run('m_buyers2', 'member', JSON.stringify({ buyers: 2 }));
  env.DB.sql.prepare("INSERT INTO clips (id, project_id, user_id, r2_key, type, bytes, ms, title, created_at) VALUES ('c1','g1','u_maker','clips/c1.webm','video/webm',10,1000,'t',1)").run();
  env.DB.sql.prepare("INSERT INTO levels (id, project_id, env, user_id, title, data, bytes, created_at, updated_at) VALUES ('lvl_aaaaaa1','g1','live','u_maker','Level','{}',2,1,1)").run();
  const expected = { u_owner: true, u_maker: false, m_admin: true, m_store2: true, m_store1: false, m_dev2: false, m_buyers2: false, u_none: false };
  const answers = async () => {
    const out = {};
    for (const u of Object.keys(expected)) {
      const c = await clips.getClip(env.DB, 'c1', u), l = await levels.get(env.DB, 'lvl_aaaaaa1', { me: u });
      const route = await canModerateCommunity(env, { id: u, role: 'user' }, { id: 'g1', owner_id: 'u_owner' });
      assert.equal(c.can_hide, l.can_hide, u);
      assert.equal(c.can_hide, route, `${u}: the clip rule and the route's NEEDS check agree`);
      out[u] = c.can_hide;
    }
    return out;
  };
  assert.deepEqual(await answers(), expected);
  await assert.rejects(clips.setHidden(env.DB, 'c1', 'm_store1', true), (e) => e.code === 'forbidden');
  await clips.setHidden(env.DB, 'c1', 'm_store2', true);
  await assert.rejects(levels.setHidden(env.DB, 'lvl_aaaaaa1', 'm_dev2', true), (e) => e.code === 'forbidden');
  await levels.setHidden(env.DB, 'lvl_aaaaaa1', 'm_store2', true);
  await clips.setHidden(env.DB, 'c1', 'm_store2', false);
  await levels.setHidden(env.DB, 'lvl_aaaaaa1', 'm_store2', false);
  // the one table decides: change NEEDS.community and both modules follow
  const was = core.NEEDS.community;
  try {
    core.NEEDS.community = { area: 'buyers', level: 2 };
    const a = await answers();
    assert.equal(a.m_buyers2, true);
    assert.equal(a.m_store2, false);
  } finally { core.NEEDS.community = was; }
  for (const f of ['src/clips.js', 'src/levels.js']) assert.doesNotMatch(fs.readFileSync(`${REPO}/${f}`, 'utf8'), /perms\?\.store|perms\.store/, f);
});

// ---- F2: the Workbench hub's SQLite store after an account purge ---------------------------------------------------
test('F2: after deleteAll (the account purge) the SQLite store builds its tables again instead of failing', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { createAcpStore, SQLITE_MIGRATED_KEY } = await load('src/acp-store.ts');
  const db = new DatabaseSync(':memory:'), kv = new Map();
  const res = (rows) => ({ toArray: () => rows, [Symbol.iterator]: () => rows.values() });
  const storage = {
    sql: { exec(q, ...b) {
      const s = String(q).trim();
      if (!b.length && s.split(';').filter((x) => x.trim()).length > 1) { db.exec(s); return res([]); }
      const st = db.prepare(s);
      if (/^\s*(?:SELECT|PRAGMA|WITH)\b/i.test(s)) return res(st.all(...b));
      st.run(...b); return res([]);
    } },
    async get(k) { return kv.get(k); }, async put(k, v) { kv.set(k, v); }, async delete(k) { return kv.delete(k); },
    async list() { return new Map(kv); },
    // a SQLite-backed Durable Object drops the whole database, tables included
    async deleteAll() { kv.clear(); for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()) db.exec(`DROP TABLE IF EXISTS "${name}"`); },
    transactionSync(fn) { db.exec('BEGIN'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } },
  };
  const store = createAcpStore(storage);
  await store.setMeta('team', { a: 1 });
  assert.deepEqual(await store.getMeta('team'), { a: 1 });
  await store.deleteAll();
  assert.equal(await store.getMeta('team'), undefined, 'no "no such table" after the purge');
  await store.setMeta('conn-state:x', { s: 1 });
  assert.deepEqual(await store.getMeta('conn-state:x'), { s: 1 });
  assert.equal(db.prepare('SELECT value FROM kv_meta WHERE key = ?').get(SQLITE_MIGRATED_KEY)?.value, '1', 'the migration flag is written again');
});

// ---- F3: the "They will see" line joins its list in the reader's language -----------------------------------------
test('F3: the "They will see" list is joined the way the reader\'s language lists things, not with "、" everywhere', () => {
  const src = fs.readFileSync(`${REPO}/web/src/pages/TeamAccess.tsx`, 'utf8');
  const body = src.split('export function seesLine')[1].split('\n}\n')[0];
  assert.doesNotMatch(body, /join\('、'\)/);
  assert.match(body, /new Intl\.ListFormat\(locale\(\), \{ style: 'long', type: 'conjunction' \}\)\.format\(parts\)/);
  assert.match(body, /catch \{ return parts\.join\(' · '\); \}/);
  const join = (tag, parts) => new Intl.ListFormat(tag, { style: 'long', type: 'conjunction' }).format(parts);
  assert.equal(join('en-GB', ['Overview', 'Development (read only)', 'Team']), 'Overview, Development (read only) and Team');
  assert.ok(!join('es-ES', ['Resumen', 'Equipo']).includes('、'));
  assert.ok(join('zh-CN', ['概览', '开发', '团队']).includes('、'), 'Chinese keeps its enumeration comma');
});

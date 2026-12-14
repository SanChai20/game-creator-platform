// The game library: bought games are in it from their purchase (and leave on a refund), free games are added and removed
// by the player, paid games cannot be added without buying them, and each player sees only their own. Runs the real
// module against SQLite with the real migrations.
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

import { addToLibrary, libraryCounts, libraryList, libraryState, removeFromLibrary, LibraryError } from '../src/library.js';
import { continueList } from '../src/player-data.js';
const { servedVersion } = await import('../src/game-host.ts');
const { api } = await import('../src/routes/api.ts');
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
function game(db, id, { status = 'live', price = 0, owner = 'u_creator' } = {}) {
  db.sql.prepare('INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, 0)').run(id, owner, 'slug-' + id, 'Game ' + id, status, price);
  return { id, status, price_cents: price };
}
let n = 0;
const buy = (db, u, g, t, status = 'paid') => db.sql.prepare("INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, status, created_at) VALUES (?, ?, ?, 'u_creator', 500, 50, 450, 'stripe', ?, ?, ?)").run('pur_' + ++n, u, g, 'cs_' + n, status, t);
const ids = async (db, u, o) => (await libraryList(db, u, o)).list.map((x) => `${x.game_id}:${x.source}`);

test('a bought game is in the library from its purchase and leaves it on a refund', async () => {
  const db = d1(); game(db, 'paid1', { price: 500 });
  assert.equal(await libraryState(db, 'u_alice', 'paid1'), null);
  buy(db, 'u_alice', 'paid1', 1000);
  assert.equal(await libraryState(db, 'u_alice', 'paid1'), 'bought');
  assert.deepEqual(await ids(db, 'u_alice'), ['paid1:bought']);
  assert.deepEqual(await ids(db, 'u_bob'), [], 'only the buyer\'s library');
  db.sql.prepare("UPDATE purchases SET status = 'refunded' WHERE project_id = 'paid1'").run();
  assert.deepEqual(await ids(db, 'u_alice'), []);
  assert.equal(await libraryState(db, 'u_alice', 'paid1'), null);
});

test('free games are added and removed by the player; paid ones only by buying', async () => {
  const db = d1(), free = game(db, 'free1'), paid = game(db, 'paid1', { price: 500 }), off = game(db, 'off1', { status: 'offline' });
  assert.deepEqual(await addToLibrary(db, 'u_alice', free, 10), { ok: true, library: 'added' });
  assert.deepEqual(await addToLibrary(db, 'u_alice', free, 20), { ok: true, library: 'added' }, 'adding twice changes nothing');
  await assert.rejects(addToLibrary(db, 'u_alice', paid), (e) => e instanceof LibraryError && e.code === 'paid');
  await assert.rejects(addToLibrary(db, 'u_alice', off), (e) => e instanceof LibraryError && e.status === 404);
  await assert.rejects(addToLibrary(db, 'u_alice', null), (e) => e instanceof LibraryError && e.status === 404);
  buy(db, 'u_alice', 'paid1', 30);
  assert.deepEqual(await addToLibrary(db, 'u_alice', paid), { ok: true, library: 'bought' });
  assert.deepEqual(await ids(db, 'u_alice'), ['paid1:bought', 'free1:added']);
  assert.deepEqual(await removeFromLibrary(db, 'u_alice', 'paid1'), { ok: true, library: 'bought' }, 'a bought game stays while owned');
  assert.deepEqual(await removeFromLibrary(db, 'u_alice', 'free1'), { ok: true, library: null });
  assert.deepEqual(await ids(db, 'u_alice'), ['paid1:bought']);
});

test('the library lists live games only, newest first, filtered and paged, with counts', async () => {
  const db = d1();
  for (let i = 0; i < 5; i++) await addToLibrary(db, 'u_alice', game(db, 'f' + i), 100 + i);
  game(db, 'p1', { price: 300 }); buy(db, 'u_alice', 'p1', 250);
  game(db, 'p2', { price: 300 }); buy(db, 'u_alice', 'p2', 50);
  db.sql.prepare("UPDATE projects SET status = 'offline' WHERE id = 'f2'").run();
  assert.deepEqual(await ids(db, 'u_alice'), ['p1:bought', 'f4:added', 'f3:added', 'f1:added', 'f0:added', 'p2:bought']);
  assert.deepEqual(await ids(db, 'u_alice', { filter: 'bought' }), ['p1:bought', 'p2:bought']);
  assert.deepEqual(await ids(db, 'u_alice', { filter: 'added' }), ['f4:added', 'f3:added', 'f1:added', 'f0:added']);
  const page = await libraryList(db, 'u_alice', { limit: 4 });
  assert.equal(page.more, true);
  assert.deepEqual((await libraryList(db, 'u_alice', { limit: 4, offset: 4 })).list.map((x) => x.game_id), ['f0', 'p2']);
  assert.deepEqual(await libraryCounts(db, 'u_alice'), { all: 6, bought: 2, added: 4 });
});

test('a free game that later got a price: listed once, as bought once bought, and not owned until then', async () => {
  const db = d1(), g = game(db, 'g1');
  await addToLibrary(db, 'u_alice', g, 10);
  db.sql.prepare("UPDATE projects SET price_cents = 400 WHERE id = 'g1'").run();
  let r = (await libraryList(db, 'u_alice')).list;
  assert.equal(r.length, 1); assert.equal(r[0].source, 'added'); assert.equal(r[0].owned, false);
  buy(db, 'u_alice', 'g1', 20);
  r = (await libraryList(db, 'u_alice')).list;
  assert.deepEqual(r.map((x) => [x.source, x.owned]), [['bought', true]]);
  assert.deepEqual(await libraryCounts(db, 'u_alice'), { all: 1, bought: 1, added: 0 });
});

test('item 13: library and continue search filters across all pages before pagination and respects category filter', async () => {
  const db = d1();
  // Create 25 live games: 24 newer filler games + 1 target game at the oldest position (page 2 when limit=24)
  db.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g_target', 'u_creator', 'starlight-odyssey', 'Starlight Odyssey', 'live', 500, 0, 0)").run();
  buy(db, 'u_alice', 'g_target', 100);
  db.sql.prepare("INSERT INTO player_games (project_id, user_id, first_at, last_at, sessions, seconds) VALUES ('g_target', 'u_alice', 100, 100, 1, 60)").run();
  for (let i = 1; i <= 24; i++) {
    const id = `g_fill_${i}`;
    db.sql.prepare('INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, 0, 0)').run(id, 'u_creator', `filler-${i}`, `Filler Game ${i}`, 'live');
    await addToLibrary(db, 'u_alice', { id, status: 'live', price_cents: 0 }, 200 + i);
    db.sql.prepare('INSERT INTO player_games (project_id, user_id, first_at, last_at, sessions, seconds) VALUES (?, ?, ?, ?, 1, 30)').run(id, 'u_alice', 200 + i, 200 + i);
  }
  // Without search: page 1 (limit 24) does NOT contain g_target (it is on page 2)
  const p1 = await libraryList(db, 'u_alice', { limit: 24, offset: 0, filter: 'all' });
  assert.equal(p1.total, 25);
  assert.equal(p1.more, true);
  assert.ok(!p1.list.some((x) => x.game_id === 'g_target'), 'g_target sits on page 2 unfiltered');

  // With search on page 1: finds g_target immediately with filtered total=1
  const hitAll = await libraryList(db, 'u_alice', { limit: 24, offset: 0, filter: 'all', q: 'Starlight Odyssey' });
  assert.equal(hitAll.total, 1);
  assert.equal(hitAll.more, false);
  assert.deepEqual(hitAll.list.map((x) => x.game_id), ['g_target']);

  // Category switch: found in 'bought', NOT in 'added'
  const hitBought = await libraryList(db, 'u_alice', { limit: 24, offset: 0, filter: 'bought', q: 'Starlight Odyssey' });
  assert.equal(hitBought.total, 1);
  assert.deepEqual(hitBought.list.map((x) => x.game_id), ['g_target']);
  const hitAdded = await libraryList(db, 'u_alice', { limit: 24, offset: 0, filter: 'added', q: 'Starlight Odyssey' });
  assert.equal(hitAdded.total, 0);
  assert.deepEqual(hitAdded.list, []);

  // Recently played (continueList): page 1 (limit 12) misses g_target, but search finds it on page 1 with total=1
  const contP1 = await continueList(db, 'u_alice', { limit: 12, offset: 0 });
  assert.equal(contP1.total, 25);
  assert.ok(!contP1.list.some((x) => x.game_id === 'g_target'));
  const contHit = await continueList(db, 'u_alice', { limit: 12, offset: 0, q: 'Starlight Odyssey' });
  assert.equal(contHit.total, 1);
  assert.deepEqual(contHit.list.map((x) => x.game_id), ['g_target']);
});

// ---- PR-0C: owned offline games (owners_only = 1, copyright_hold IS NULL) -----------------------------------------
test('PR-0C: bought offline (owners_only = 1) games stay in library, counts, continueList and servedVersion; free added or held ones do not', async () => {
  const db = d1();
  const insert = (id, { status = 'offline', price = 500, ownersOnly = 1, hold = null, live = 2 } = {}) => {
    db.sql.prepare('INSERT INTO projects (id, owner_id, slug, title, status, price_cents, owners_only, copyright_hold, live_version, preview_version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 4, 0, 0)')
      .run(id, 'u_creator', 'slug-' + id, 'Game ' + id, status, price, ownersOnly, hold, live);
  };
  // 1) Bought offline with owners_only = 1, no copyright hold -> visible & owned
  insert('g_owned_off', { status: 'offline', price: 500, ownersOnly: 1, hold: null });
  buy(db, 'u_alice', 'g_owned_off', 300);
  // 2) Free added game that went offline (even with owners_only = 1) -> hidden
  insert('g_free_live', { status: 'live', price: 0, ownersOnly: 0 });
  await addToLibrary(db, 'u_alice', { id: 'g_free_live', status: 'live', price_cents: 0 }, 200);
  db.sql.prepare("UPDATE projects SET status = 'offline', owners_only = 1 WHERE id = 'g_free_live'").run();
  // 3) Bought offline with owners_only = 0 -> hidden
  insert('g_no_owners', { status: 'offline', price: 500, ownersOnly: 0, hold: null });
  buy(db, 'u_alice', 'g_no_owners', 400);
  // 4) Bought offline with copyright_hold set -> hidden
  insert('g_held', { status: 'offline', price: 500, ownersOnly: 1, hold: 'claim_1' });
  buy(db, 'u_alice', 'g_held', 500);

  for (const id of ['g_owned_off', 'g_free_live', 'g_no_owners', 'g_held']) {
    db.sql.prepare('INSERT INTO player_games (project_id, user_id, first_at, last_at, sessions, seconds) VALUES (?, ?, 100, 100, 1, 60)').run(id, 'u_alice');
  }

  assert.deepEqual(await ids(db, 'u_alice'), ['g_owned_off:bought']);
  assert.deepEqual(await ids(db, 'u_alice', { filter: 'bought' }), ['g_owned_off:bought']);
  assert.deepEqual(await ids(db, 'u_alice', { filter: 'added' }), []);
  assert.deepEqual(await libraryCounts(db, 'u_alice'), { all: 1, bought: 1, added: 0 });

  const cont = await continueList(db, 'u_alice');
  assert.equal(cont.total, 1);
  assert.deepEqual(cont.list.map((x) => [x.game_id, x.owned]), [['g_owned_off', true]]);

  // servedVersion returns live_version for offline owners_only=1 without copyright_hold
  assert.equal(servedVersion({ status: 'offline', owners_only: 1, copyright_hold: null, live_version: 3, preview_version: 4 }, 'live'), 3);
  assert.equal(servedVersion({ status: 'offline', owners_only: 0, copyright_hold: null, live_version: 3, preview_version: 4 }, 'live'), null);
  assert.equal(servedVersion({ status: 'offline', owners_only: 1, copyright_hold: 'dmca_1', live_version: 3, preview_version: 4 }, 'live'), null);
  assert.equal(servedVersion({ status: 'removed', owners_only: 1, copyright_hold: null, live_version: 3, preview_version: 4 }, 'live'), null);
  assert.equal(servedVersion({ status: 'offline', owners_only: 1, copyright_hold: null, live_version: 3, preview_version: 4 }, 'preview'), 4);
});

test('PR-0C: /api/games/:slug and /api/media/* allow bought offline (owners_only=1) games for owners only, and block non-owners & copyright_hold', async () => {
  const db = d1();
  const t = Date.now();
  db.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_creator', 'c@x.test', 'Creator', '', 'user', 'active', 0), ('u_owner', 'o@x.test', 'Owner', '', 'user', 'active', 0), ('u_other', 'x@x.test', 'Other', '', 'user', 'active', 0)").run();
  db.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, owners_only, copyright_hold, live_version, cover_key, portrait_key, published_at, created_at, updated_at) VALUES ('g_off', 'u_creator', 'off-game', 'Offline Gem', 'offline', 500, 1, NULL, 1, 'covers/g_off-1.png', 'covers/g_off-p1.png', ?, 0, 0)").run(t);
  db.sql.prepare("INSERT INTO versions (project_id, n, status, manifest, files, published_at, created_at) VALUES ('g_off', 1, 'verified', '{}', '[]', ?, 0)").run(t);
  buy(db, 'u_owner', 'g_off', t);

  const files = new Map([
    ['covers/g_off-1.png', new Uint8Array([137, 80, 78, 71])],
    ['covers/g_off-p1.png', new Uint8Array([137, 80, 78, 72])],
    ['shots/g_off/1.png', new Uint8Array([137, 80, 78, 73])],
  ]);
  const env = {
    DB: db,
    FILES: {
      get: async (k) => files.has(k) ? { body: files.get(k), size: files.get(k).length, httpEtag: '"e1"', httpMetadata: {} } : null,
    },
    KV: { get: async () => null, put: async () => {}, delete: async () => {} },
  };

  let currentUserId = null;
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', currentUserId ? db.sql.prepare('SELECT * FROM users WHERE id = ?').get(currentUserId) : null);
    c.set('origin', 'https://hearthcade.test');
    c.set('reqOrigin', 'https://hearthcade.test');
    c.set('site', 'play');
    c.set('sites', { play: 'https://hearthcade.test', creator: 'https://creator.hearthcade.test', admin: 'https://admin.hearthcade.test', split: true, rootDomain: 'hearthcade.test' });
    await next();
  });
  app.route('/api', api);
  app.onError((e) => Response.json({ error: e.message, code: e.code }, { status: e.status || 500 }));

  const get = (path, uid) => {
    currentUserId = uid;
    return app.request('https://hearthcade.test' + path, { method: 'GET' }, env);
  };

  // Owner sees playable: true and private media
  const ownerPage = await get('/api/games/off-game', 'u_owner');
  assert.equal(ownerPage.status, 200);
  const ownerJson = await ownerPage.json();
  assert.equal(ownerJson.playable, true);
  assert.equal(ownerJson.owned, true);
  assert.equal(ownerJson.for_sale, false);

  for (const mediaPath of ['/api/media/covers/g_off-1.png', '/api/media/covers/g_off-p1.png', '/api/media/shots/g_off/1.png']) {
    const res = await get(mediaPath, 'u_owner');
    assert.equal(res.status, 200, mediaPath);
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    assert.equal(res.headers.get('cross-origin-resource-policy'), 'same-origin');
  }

  // Non-owner and anonymous user are refused (404) for both page and media
  for (const uid of ['u_other', null]) {
    assert.equal((await get('/api/games/off-game', uid)).status, 404, `page for ${uid}`);
    assert.equal((await get('/api/media/covers/g_off-1.png', uid)).status, 404, `cover for ${uid}`);
    assert.equal((await get('/api/media/shots/g_off/1.png', uid)).status, 404, `shot for ${uid}`);
  }

  // With copyright_hold set: owner is blocked (404) on page and media; creator sees playable: false
  db.sql.prepare("UPDATE projects SET copyright_hold = 'dmca_1' WHERE id = 'g_off'").run();
  assert.equal((await get('/api/games/off-game', 'u_owner')).status, 404);
  assert.equal((await get('/api/media/covers/g_off-1.png', 'u_owner')).status, 404);
  assert.equal((await get('/api/media/shots/g_off/1.png', 'u_owner')).status, 404);
  const creatorHeld = await get('/api/games/off-game', 'u_creator');
  assert.equal(creatorHeld.status, 200);
  assert.equal((await creatorHeld.json()).playable, false);
});

test('PR-0C Gate 2: refunded buyer & gift payer excluded from owners_only=1 offline game; gift recipient keeps access', async () => {
  const db = d1(), t = Date.now();
  db.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_creator', 'c@x.test', 'Creator', '', 'user', 'active', 0), ('u_payer', 'p@x.test', 'Payer', '', 'user', 'active', 0), ('u_rcpt', 'r@x.test', 'Recipient', '', 'user', 'active', 0), ('u_refunded', 'rf@x.test', 'Refunded', '', 'user', 'active', 0)").run();
  db.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, owners_only, copyright_hold, live_version, cover_key, published_at, created_at, updated_at) VALUES ('goff0002', 'u_creator', 'off-gift', 'Offline Gift', 'offline', 500, 1, NULL, 1, 'covers/goff0002-1.png', ?, 0, 0)").run(t);
  db.sql.prepare("INSERT INTO versions (project_id, n, status, manifest, files, published_at, created_at) VALUES ('goff0002', 1, 'verified', '{}', '[]', ?, 0)").run(t);
  // Gift purchase: user_id = u_rcpt, gifted_by = u_payer, status = 'paid'
  db.sql.prepare("INSERT INTO purchases (id, user_id, gifted_by, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, status, created_at) VALUES ('pur_gift', 'u_rcpt', 'u_payer', 'goff0002', 'u_creator', 500, 50, 450, 'stripe', 'cs_gift', 'paid', ?)").run(t);
  // Refunded purchase: user_id = u_refunded, status = 'refunded'
  db.sql.prepare("INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, status, created_at) VALUES ('pur_ref', 'u_refunded', 'goff0002', 'u_creator', 500, 50, 450, 'stripe', 'cs_ref', 'refunded', ?)").run(t);
  for (const uid of ['u_rcpt', 'u_payer', 'u_refunded']) {
    db.sql.prepare('INSERT INTO player_games (project_id, user_id, first_at, last_at, sessions, seconds) VALUES (?, ?, 100, 100, 1, 60)').run('goff0002', uid);
  }

  // Library & continueList: recipient sees it, payer & refunded do not
  assert.deepEqual(await ids(db, 'u_rcpt'), ['goff0002:bought']);
  assert.deepEqual(await libraryCounts(db, 'u_rcpt'), { all: 1, bought: 1, added: 0 });
  assert.deepEqual((await continueList(db, 'u_rcpt')).list.map((x) => x.game_id), ['goff0002']);
  for (const uid of ['u_payer', 'u_refunded']) {
    assert.deepEqual(await ids(db, uid), []);
    assert.deepEqual(await libraryCounts(db, uid), { all: 0, bought: 0, added: 0 });
    assert.deepEqual((await continueList(db, uid)).list, []);
  }

  const files = new Map([['covers/goff0002-1.png', new Uint8Array([137, 80, 78, 71])]]);
  const env = { DB: db, DEPLOY_DRIVER: 'local', SESSION_SECRET: 'test-secret', FILES: { get: async (k) => files.has(k) ? { body: files.get(k), size: files.get(k).length, httpEtag: '"e1"', httpMetadata: {} } : null }, KV: { get: async () => null, put: async () => {}, delete: async () => {} } };
  let currentUserId = null;
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', currentUserId ? db.sql.prepare('SELECT * FROM users WHERE id = ?').get(currentUserId) : null);
    c.set('origin', 'https://hearthcade.test');
    c.set('reqOrigin', 'https://hearthcade.test');
    c.set('site', 'play');
    await next();
  });
  app.route('/api', api);
  app.onError((e) => Response.json({ error: e.message, code: e.code }, { status: e.status || 500 }));
  const req = (method, path, uid) => { currentUserId = uid; return app.request('https://hearthcade.test' + path, { method }, env); };

  // Recipient gets playable: true, media 200, and POST /play 200
  const rcptPage = await req('GET', '/api/games/off-gift', 'u_rcpt');
  assert.equal(rcptPage.status, 200);
  assert.equal((await rcptPage.json()).playable, true);
  assert.equal((await req('GET', '/api/media/covers/goff0002-1.png', 'u_rcpt')).status, 200);
  const rcptPlay = await req('POST', '/api/games/off-gift/play', 'u_rcpt');
  assert.equal(rcptPlay.status, 200, await rcptPlay.clone().text());

  // Payer and refunded buyer are blocked (404) across page, media, and play
  for (const uid of ['u_payer', 'u_refunded']) {
    assert.equal((await req('GET', '/api/games/off-gift', uid)).status, 404);
    assert.equal((await req('GET', '/api/media/covers/goff0002-1.png', uid)).status, 404);
    assert.equal((await req('POST', '/api/games/off-gift/play', uid)).status, 404);
  }

  // status = 'removed' with owners_only = 1 is never playable
  db.sql.prepare("UPDATE projects SET status = 'removed' WHERE id = 'goff0002'").run();
  assert.equal((await req('GET', '/api/games/off-gift', 'u_rcpt')).status, 404);
  assert.equal((await req('POST', '/api/games/off-gift/play', 'u_rcpt')).status, 404);
  const creatorRemoved = await req('GET', '/api/games/off-gift', 'u_creator');
  assert.equal((await creatorRemoved.json()).playable, false);
  assert.deepEqual(await ids(db, 'u_rcpt'), []);
  assert.deepEqual((await continueList(db, 'u_rcpt')).list, []);
});

test('PR-0C Gate 2 BUG: creator can launch own owners_only=1 offline game when GET /api/games/:slug reports playable: true', async () => {
  const db = d1(), t = Date.now();
  db.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_creator', 'c@x.test', 'Creator', '', 'user', 'active', 0)").run();
  db.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, owners_only, copyright_hold, live_version, published_at, created_at, updated_at) VALUES ('gcre0001', 'u_creator', 'cre-off', 'Creator Offline', 'offline', 500, 1, NULL, 1, ?, 0, 0)").run(t);
  db.sql.prepare("INSERT INTO versions (project_id, n, status, manifest, files, published_at, created_at) VALUES ('gcre0001', 1, 'verified', '{}', '[]', ?, 0)").run(t);

  const env = { DB: db, DEPLOY_DRIVER: 'local', SESSION_SECRET: 'test-secret', KV: { get: async () => null, put: async () => {}, delete: async () => {} } };
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', db.sql.prepare("SELECT * FROM users WHERE id = 'u_creator'").get());
    c.set('origin', 'https://hearthcade.test');
    c.set('reqOrigin', 'https://hearthcade.test');
    c.set('site', 'play');
    await next();
  });
  app.route('/api', api);
  app.onError((e) => Response.json({ error: e.message, code: e.code }, { status: e.status || 500 }));

  const page = await app.request('https://hearthcade.test/api/games/cre-off', { method: 'GET' }, env);
  assert.equal(page.status, 200);
  assert.equal((await page.json()).playable, true, 'GET /api/games/:slug advertises playable: true to creator');

  const playRes = await app.request('https://hearthcade.test/api/games/cre-off/play', { method: 'POST' }, env);
  assert.equal(playRes.status, 200, 'POST /api/games/:slug/play should succeed for creator when playable is true');
});

test('PR-0C Gate 2 BUG: owners_only=1 offline game with live_version IS NULL must not be playable or listed in library/continue/media', async () => {
  const db = d1(), t = Date.now();
  db.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_creator', 'c@x.test', 'Creator', '', 'user', 'active', 0), ('u_buyer', 'b@x.test', 'Buyer', '', 'user', 'active', 0)").run();
  db.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, owners_only, copyright_hold, live_version, cover_key, published_at, created_at, updated_at) VALUES ('gnullv01', 'u_creator', 'null-ver', 'Null Version', 'offline', 500, 1, NULL, NULL, 'covers/gnullv01-1.png', ?, 0, 0)").run(t);
  buy(db, 'u_buyer', 'gnullv01', t);
  db.sql.prepare("INSERT INTO player_games (project_id, user_id, first_at, last_at, sessions, seconds) VALUES ('gnullv01', 'u_buyer', 100, 100, 1, 60), ('gnullv01', 'u_creator', 100, 100, 1, 60)").run();

  const files = new Map([['covers/gnullv01-1.png', new Uint8Array([137, 80, 78, 71])]]);
  const env = { DB: db, FILES: { get: async (k) => files.has(k) ? { body: files.get(k), size: files.get(k).length, httpEtag: '"e1"', httpMetadata: {} } : null }, KV: { get: async () => null, put: async () => {}, delete: async () => {} } };
  let uid = 'u_creator';
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', db.sql.prepare('SELECT * FROM users WHERE id = ?').get(uid));
    c.set('origin', 'https://hearthcade.test');
    c.set('reqOrigin', 'https://hearthcade.test');
    c.set('site', 'play');
    await next();
  });
  app.route('/api', api);
  app.onError((e) => Response.json({ error: e.message, code: e.code }, { status: e.status || 500 }));

  const page = await app.request('https://hearthcade.test/api/games/null-ver', { method: 'GET' }, env);
  assert.equal((await page.json()).playable, false, 'creator must not see playable: true when live_version is NULL');

  assert.deepEqual(await ids(db, 'u_buyer'), [], 'libraryList must exclude offline game with live_version IS NULL');
  assert.deepEqual(await libraryCounts(db, 'u_buyer'), { all: 0, bought: 0, added: 0 }, 'libraryCounts must exclude live_version IS NULL');
  assert.deepEqual((await continueList(db, 'u_buyer')).list, [], 'continueList must exclude live_version IS NULL');
  uid = 'u_buyer';
  assert.equal((await app.request('https://hearthcade.test/api/media/covers/gnullv01-1.png', { method: 'GET' }, env)).status, 404, '/api/media/* must not serve ownerMedia when live_version is NULL');
});

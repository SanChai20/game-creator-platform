// Requests to move a game from the New shelf to the main store (src/shelf-requests.ts): one waiting request per game,
// an admin approves (the game moves now) or declines with a reason, a cooldown after a decline, and a game that reaches
// the main store another way closes its request. Real migrations, in-memory SQLite.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);
const R = await import('../src/shelf-requests.ts');
const Q = await import('../src/store-quality.ts');
const { SETTING_DEFS } = await import('../src/settings.ts');
const S = Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v]));

function d1() {
  const sql = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(f, dir), 'utf8'));
  const stmt = (q, args = []) => ({
    q, bind: (...a) => stmt(q, a),
    first: async () => sql.prepare(q).get(...args) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...args) }),
    run: async () => { const r = sql.prepare(q).run(...args); return { meta: { changes: Number(r.changes) } }; },
  });
  const batch = async (list) => { const out = []; for (const s of list) out.push(await s.run()); return out; };
  return { prepare: (q) => stmt(q), batch, sql };
}
const DAY = 86400000, T = Date.now();
function world() {
  const db = d1();
  db.sql.exec("INSERT INTO users (id, email, name, pw_hash, created_at) VALUES ('u1', 'a@x', 'Ann', 'x', 0), ('adm', 'b@x', 'Bo', 'x', 0)");
  db.sql.exec("UPDATE users SET role = 'admin' WHERE id = 'adm'");
  db.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, created_at, updated_at, published_at, live_version, shelf) VALUES ('g1', 'u1', 'g1', 'Game One', 'live', 0, 0, 1, 1, 'new')");
  return { db, env: { DB: db } };
}
const proj = (db, id = 'g1') => db.sql.prepare('SELECT * FROM projects WHERE id = ?').get(id);
const user = { id: 'u1', name: 'Ann', email: 'a@x' }, admin = { id: 'adm', role: 'admin' };
const NOTE = 'Players love the boss fights, it just has few ratings yet.';
const refused = async (fn, re) => { await assert.rejects(fn, (e) => { assert.match(e.message, re); return true; }); };

test('who can ask: a live game on the New shelf, not hidden, with nothing waiting and no recent decline', () => {
  const p = { id: 'g', status: 'live', shelf: 'new', hidden_at: null };
  assert.deepEqual(R.canAsk(S, p, null, T), { ok: true });
  assert.equal(R.canAsk({ ...S, shelf_requests_open: false }, p, null, T).why, 'closed');
  assert.equal(R.canAsk({ ...S, new_shelf: false }, p, null, T).why, 'closed');
  assert.equal(R.canAsk(S, { ...p, status: 'draft' }, null, T).why, 'not_live');
  assert.equal(R.canAsk(S, { ...p, shelf: 'main' }, null, T).why, 'on_main');
  assert.equal(R.canAsk(S, { ...p, hidden_at: 5 }, null, T).why, 'hidden');
  assert.equal(R.canAsk(S, p, { status: 'pending' }, T).why, 'waiting');
  const declined = { status: 'declined', decided_at: T - 3 * DAY };
  assert.deepEqual(R.canAsk(S, p, declined, T), { ok: false, why: 'cooldown', from: T - 3 * DAY + 14 * DAY });
  assert.deepEqual(R.canAsk(S, p, declined, T + 11 * DAY), { ok: true });
  assert.deepEqual(R.canAsk(S, p, { status: 'closed' }, T), { ok: true });
});

test('ask, decline with a reason, wait out the cooldown, ask again, approve: the game moves to the main store', async () => {
  const { db, env } = world();
  await refused(() => R.askShelf(env, user, proj(db), 'too short', undefined, T), /at least 20 characters/);
  const a = await R.askShelf(env, user, proj(db), NOTE, undefined, T);
  assert.ok(a.ok && a.id);
  await refused(() => R.askShelf(env, user, proj(db), NOTE, undefined, T + 1), /already has a request waiting/);
  assert.equal((await Q.storeStatus(env, S, proj(db))).request.last.status, 'pending');
  await refused(() => R.decideShelf(env, admin, a.id, false, 'no', T + 2), /at least 10 characters/);
  await R.decideShelf(env, admin, a.id, false, 'Fix the crash on level 2 first.', T + 2);
  await refused(() => R.decideShelf(env, admin, a.id, true, '', T + 3), /Only a waiting request/);
  assert.equal(proj(db).shelf, 'new');
  const st = await Q.storeStatus(env, S, proj(db), T + 3);
  assert.deepEqual([st.request.last.status, st.request.last.answer, st.request.can_ask, st.request.why], ['declined', 'Fix the crash on level 2 first.', false, 'cooldown']);
  const retryDay = new Date(T + 2 + S.shelf_request_cooldown_days * DAY).toISOString().slice(0, 10);
  await refused(() => R.askShelf(env, user, proj(db), NOTE, undefined, T + DAY), new RegExp(`declined\\. You can ask again from ${retryDay}`));
  const b = await R.askShelf(env, user, proj(db), NOTE, undefined, T + 15 * DAY);
  await R.decideShelf(env, admin, b.id, true, '', T + 15 * DAY + 1);
  assert.equal(proj(db).shelf, 'main');
  await refused(() => R.askShelf(env, user, proj(db), NOTE, undefined, T + 16 * DAY), /already on the main store/);
  const kinds = db.sql.prepare("SELECT kind, detail FROM events WHERE project_id = 'g1' ORDER BY id").all().map((e) => e.kind);
  assert.deepEqual(kinds, ['shelf_request', 'shelf', 'shelf_request', 'shelf']);
});

test('a game that reaches the main store by itself closes its waiting request', async () => {
  const { db, env } = world();
  const a = await R.askShelf(env, user, proj(db), NOTE, undefined, T);
  db.sql.exec("UPDATE projects SET eng_players = 50, eng_avg_s = 600, eng_quit = 0, rating_count = 10, rating_sum = 45 WHERE id = 'g1'");
  assert.deepEqual(await Q.graduate(env, S, T + 1), ['g1']);
  assert.equal(db.sql.prepare('SELECT status FROM shelf_requests WHERE id = ?').get(a.id).status, 'closed');
  await refused(() => R.decideShelf(env, admin, a.id, true, '', T + 2), /Only a waiting request/);
});

test('two asks racing each other store one waiting request', async () => {
  const { db, env } = world();
  const out = await Promise.allSettled([R.askShelf(env, user, proj(db), NOTE, undefined, T), R.askShelf(env, user, proj(db), NOTE, undefined, T)]);
  assert.equal(out.filter((o) => o.status === 'fulfilled').length, 1);
  assert.equal(db.sql.prepare("SELECT COUNT(*) AS n FROM shelf_requests WHERE status = 'pending'").get().n, 1);
});

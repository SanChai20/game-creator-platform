// Preferences that follow the account (src/account-prefs.ts): language, day/night, and the discovery queue's seen list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);
const { setPrefs, seenList, addSeen, clearSeen, SEEN_MAX } = await import('../src/account-prefs.ts');
const { deleteAccount } = await import('../src/account.ts');
const { SETTING_DEFS } = await import('../src/settings.ts');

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
  const db = { prepare: (q) => stmt(q), batch: async (l) => { for (const s of l) await s.run(); }, sql };
  sql.prepare("INSERT INTO users (id, email, name, pw_hash, created_at) VALUES ('u1', 'a@x.io', 'Ann', 'h', 0), ('u2', 'b@x.io', 'Bo', 'h', 0)").run();
  return db;
}

test('language and theme are saved to the account, checked, and cleared with null', async () => {
  const db = d1();
  assert.deepEqual({ ...(await setPrefs(db, 'u1', {})) }, { lang: null, theme: null });
  assert.deepEqual({ ...(await setPrefs(db, 'u1', { lang: 'zh', theme: 'night' })) }, { lang: 'zh', theme: 'night' });
  assert.deepEqual({ ...(await setPrefs(db, 'u1', { theme: null })) }, { lang: 'zh', theme: null });
  await assert.rejects(setPrefs(db, 'u1', { lang: 'xx' }), /language/);
  await assert.rejects(setPrefs(db, 'u1', { theme: 'blue' }), /day or night/);
  assert.deepEqual({ ...db.sql.prepare("SELECT lang, theme FROM users WHERE id = 'u2'").get() }, { lang: null, theme: null });
});

test('the queue seen list keeps order, drops bad slugs, is per account, and is capped', async () => {
  const db = d1();
  assert.deepEqual(await addSeen(db, 'u1', ['b', 'a', 'Bad Slug', 7, 'b'], 1000), ['b', 'a']);
  assert.deepEqual(await addSeen(db, 'u1', ['c'], 2000), ['c', 'b', 'a']);
  assert.deepEqual(await addSeen(db, 'u1', ['a'], 3000), ['a', 'c', 'b']);
  assert.deepEqual(await seenList(db, 'u2'), []);
  await addSeen(db, 'u2', Array.from({ length: SEEN_MAX + 50 }, (_, i) => 'g' + i), 5000);
  const two = await seenList(db, 'u2');
  assert.equal(two.length, SEEN_MAX);
  assert.equal(two[0], 'g0');
  await clearSeen(db, 'u1');
  assert.deepEqual(await seenList(db, 'u1'), []);
  assert.equal((await seenList(db, 'u2')).length, SEEN_MAX);
});

test('deleting an account removes its seen list', async () => {
  const db = d1();
  await addSeen(db, 'u1', ['a']);
  const env = { DB: db, OAUTH_PROVIDER: { listUserGrants: async () => ({ items: [] }), revokeGrant: async () => {} } };
  await deleteAccount(env, 'u1');
  assert.equal(db.sql.prepare("SELECT COUNT(*) AS n FROM queue_seen WHERE user_id = 'u1'").get().n, 0);
});

test('the unused platform Stripe country setting is gone', () => {
  assert.equal('stripe_platform_country' in SETTING_DEFS, false);
});

// Two editors saving different languages of one store listing at the same time both keep their language
// (src/projects.ts updateProjectMeta and editListingI18n write listing_i18n only while it holds what they read).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);
const { updateProjectMeta, editListingI18n } = await import('../src/projects.ts');

function world() {
  const sql = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(f, dir), 'utf8'));
  const stmt = (q, args = []) => ({
    bind: (...a) => stmt(q, a),
    first: async () => sql.prepare(q).get(...args) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...args) }),
    run: async () => { const r = sql.prepare(q).run(...args); return { meta: { changes: Number(r.changes) } }; },
  });
  const DB = { prepare: (q) => stmt(q), batch: async (l) => { const o = []; for (const s of l) o.push(await s.run()); return o; }, sql };
  sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_maker', 'm@x.test', 'Maker', '', 'user', 'active', 0)").run();
  const i18n = JSON.stringify({ zh: { title: '旧标题', cover_key: 'covers/g-zh-a.png', portrait_key: 'covers/g-zh-pb.png' }, ja: { title: '古いタイトル' } });
  sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, listing_i18n, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'Game', 'draft', 0, ?, 0, 0)").run(i18n);
  return { DB };
}
const row = (env) => env.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get();
const stored = (env) => JSON.parse(row(env).listing_i18n);

test('two editors save zh and ja from the same read: both new titles stay, and the covers too', async () => {
  const env = world();
  const seen = row(env);   // both requests started from this
  await updateProjectMeta(env, { ...seen }, { listing_translations: { zh: { title: '新标题' } } });
  await updateProjectMeta(env, { ...seen }, { listing_translations: { ja: { title: '新しいタイトル' } } });
  const s = stored(env);
  assert.equal(s.zh.title, '新标题');
  assert.equal(s.ja.title, '新しいタイトル');
  assert.equal(s.zh.portrait_key, 'covers/g-zh-pb.png');
  assert.equal(s.zh.cover_key, 'covers/g-zh-a.png');
});

test('at the same moment: every language written lands', async () => {
  const env = world();
  const seen = row(env);
  await Promise.all(['zh', 'ja', 'ko', 'es'].map((l) => updateProjectMeta(env, { ...seen }, { listing_translations: { [l]: { title: `T-${l}` } } })));
  const s = stored(env);
  for (const l of ['zh', 'ja', 'ko', 'es']) assert.equal(s[l].title, `T-${l}`, l);
});

test('a cover set for one language does not undo a title saved for another meanwhile', async () => {
  const env = world();
  await Promise.all([
    editListingI18n(env, 'g1', (cur) => { cur.ja = { ...(cur.ja || {}), cover_key: 'covers/g-ja-new.png' }; }),
    updateProjectMeta(env, row(env), { listing_translations: { zh: { title: '新标题' } } }),
  ]);
  const s = stored(env);
  assert.equal(s.ja.cover_key, 'covers/g-ja-new.png');
  assert.equal(s.zh.title, '新标题');
});

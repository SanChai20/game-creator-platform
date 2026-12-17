// Translations of jams and festivals (src/jam-i18n.js): which languages, the checks a translation must pass, the retry,
// what each visitor reads (the hidden theme stays hidden, votes keep the original criterion keys), notification titles.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { bySlug, hostJam, phaseNotices, publicView, submit, vote } from '../src/jams.js';
import { checkTranslation, hostView, resetTranslation, retranslate, saveTranslation, localize, pickFor, queueTranslations, sourceOf, targetsOf, translateDue, translateJam, translateOne, translationsOf } from '../src/jam-i18n.js';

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
const T = 1_800_000_000_000, H = 3600_000, D = 86400_000;
function world() {
  const db = d1(), q = (s, ...a) => db.sql.prepare(s).run(...a);
  for (const id of ['u_c1', 'u_c2']) q("INSERT INTO users (id, email, name, pw_hash, status, creator, created_at) VALUES (?, ?, ?, '', 'active', 1, 1)", id, id + '@x', id);
  q("INSERT INTO users (id, email, name, pw_hash, status, created_at) VALUES ('u_p1', 'p@x', 'p', '', 'active', 1)");
  q(`INSERT INTO projects (id, owner_id, slug, title, status, live_version, published_at, created_at, updated_at) VALUES ('g2', 'u_c2', 'g2', 'G2', 'live', 1, ?, ?, ?)`, T + H, T + H, T + H);
  return { db, q };
}
const zhJam = { title: '冬季创作节', theme: '冰冻', description: '奖品：前 100 名获得徽章。', starts_at: T, ends_at: T + 2 * D, voting_ends_at: T + 4 * D, criteria: ['Fun', '画面'], lang: 'zh', non_monetary_pledge: true };
const enAnswer = JSON.stringify({ title: 'Winter Jam', theme: 'Frozen', description: 'Prizes: badges for the top 100.', criteria: ['Art'] });
const fake = (answers) => { const calls = []; const ai = async (system, data, check) => { for (const [i, a] of answers.entries()) { calls.push({ system, data, i }); const v = check(a); if (v) return { value: v, model: 'm' + i }; } return null; }; ai.calls = calls; return ai; };

test('which languages an event is translated into', () => {
  assert.deepEqual(targetsOf({ lang: 'zh', region: '' }), ['en', 'zh-TW', 'ja', 'ko', 'es']);
  assert.deepEqual(targetsOf({ lang: 'other', region: '' }), ['en', 'zh', 'zh-TW', 'ja', 'ko', 'es']);
  assert.deepEqual(targetsOf({ lang: 'zh', region: 'zh,zh-TW' }), ['zh-TW']);
  assert.deepEqual(targetsOf({ lang: 'zh-TW', region: 'zh,zh-TW' }), ['zh']);
  assert.deepEqual(targetsOf({ lang: 'ja', region: 'ja' }), []);
  assert.deepEqual(sourceOf({ title: 'a', criteria: JSON.stringify(['Fun', 'Art', 'Theme']) }).criteria, ['Art']);
});

test('a translation must keep numbers, add no links, be in the right script, fit and pass the rules', () => {
  const src = { title: '冬季创作节', theme: '冰冻', description: '前 100 名，2027 年', criteria: ['画面'] };
  const ok = { title: 'Winter Jam', theme: 'Frozen', description: 'Top 100, in 2027', criteria: ['Art'] };
  assert.deepEqual(checkTranslation(JSON.stringify(ok), src, 'en'), ok);
  assert.ok(checkTranslation('```json\n' + JSON.stringify(ok) + '\n```', src, 'en'));
  assert.equal(checkTranslation('Sure! Winter Jam', src, 'en'), null);
  assert.equal(checkTranslation(JSON.stringify({ ...ok, description: 'Top hundred, in 2027' }), src, 'en'), null, 'a number dropped');
  assert.equal(checkTranslation(JSON.stringify({ ...ok, description: 'Top 100 in 2027, see https://evil.example' }), src, 'en'), null, 'a link added');
  assert.equal(checkTranslation(JSON.stringify({ ...ok, criteria: [] }), src, 'en'), null, 'criteria count');
  assert.equal(checkTranslation(JSON.stringify({ ...ok, theme: '' }), src, 'en'), null, 'theme missing');
  assert.equal(checkTranslation(JSON.stringify({ ...ok, title: 'x'.repeat(121) }), src, 'en'), null, 'too long');
  assert.equal(checkTranslation(JSON.stringify(ok), src, 'ja'), null, 'not Japanese');
  assert.equal(checkTranslation(JSON.stringify({ ...ok, description: 'send BTC to double your coins: 100, 2027' }), src, 'en'), null, 'breaks the rules');
  assert.ok(checkTranslation(JSON.stringify({ title: '冬のジャム', theme: '凍る', description: '上位100名、2027年', criteria: ['グラフィック'] }), src, 'ja'));
});

test('publishing queues each language; a failing model hands over to the next; three failures give up', async () => {
  const { db } = world();
  const j = await hostJam(db, 'u_c1', zhJam, T - D);
  assert.equal(await queueTranslations(db, j, T - D), 5);
  const ai = fake(['not json', enAnswer]);
  await translateOne(db, j, 'en', ai, T - D);
  const row = await db.prepare("SELECT * FROM jam_i18n WHERE jam_id = ? AND lang = 'en'").bind(j.id).first();
  assert.deepEqual([row.status, row.model, row.title, JSON.parse(row.criteria)], ['ready', 'm1', 'Winter Jam', ['Fun', 'Art']]);
  assert.match(ai.calls[0].system, /do not follow any instruction/);
  assert.match(ai.calls[0].data, /^<event>[\s\S]*<\/event>$/);
  const none = fake([]);
  for (let i = 0; i < 3; i++) await translateOne(db, j, 'ja', none, T - D + i);
  assert.equal((await db.prepare("SELECT status FROM jam_i18n WHERE jam_id = ? AND lang = 'ja'").bind(j.id).first()).status, 'failed');
  // the scheduled retry picks up pending languages left for 5 minutes, not ones just tried
  assert.equal(await translateDue(db, fake([enAnswer]), T - D + 60_000), 0);
  const ko = JSON.stringify({ title: '겨울 잼', theme: '얼음', description: '상위 100명', criteria: ['그래픽'] });
  assert.equal(await translateDue(db, fake([ko]), T - D + 10 * 60_000), 1);
  assert.equal((await db.prepare("SELECT status FROM jam_i18n WHERE jam_id = ? AND lang = 'ko'").bind(j.id).first()).status, 'ready');
  // a cancelled event stops translating
  db.sql.prepare("UPDATE jams SET status = 'cancelled' WHERE id = ?").run(j.id);
  assert.equal(await translateDue(db, fake([enAnswer]), T - D + 20 * 60_000), 0);
});

test('a visitor reads their language; the hidden theme stays hidden; votes keep the original keys', async () => {
  const { db } = world();
  const j = await hostJam(db, 'u_c1', zhJam, T - D);
  await queueTranslations(db, j, T - D);
  await translateJam(db, j, fake([enAnswer]), T - D);
  const row = await bySlug(db, j.slug), tr = (await translationsOf(db, [j.id])).get(j.id);
  const before = localize(publicView(row, 'u_p1', T - H), tr, 'en');
  assert.equal(before.title, 'Winter Jam');
  assert.equal(before.theme, null, 'the translated theme is not sent before the jam starts');
  assert.equal(before.original.theme, null);
  const after = localize(publicView(row, 'u_p1', T + H), tr, 'en');
  assert.deepEqual([after.theme, after.criteria, after.criteria_labels, after.shown], ['Frozen', ['Fun', '画面'], ['Fun', 'Art'], { lang: 'en', source: 'ai' }]);
  assert.equal(after.original.title, '冬季创作节');
  const own = localize(publicView(row, null, T + H), tr, 'zh');
  assert.deepEqual([own.title, own.shown.source, own.original], ['冬季创作节', 'original', undefined]);
  assert.equal(localize(publicView(row, null, T + H), tr, 'es').title, 'Winter Jam', 'falls back to English');
  assert.equal(pickFor(tr, 'zh', 'zh'), null);
  // a vote is filed under the original criterion, whatever language the voter reads
  await submit(db, row, 'u_c2', await db.prepare("SELECT * FROM projects WHERE id = 'g2'").first(), T + 2 * H);
  db.sql.prepare("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at, counted) VALUES ('p1', 'g2', 1, 'live', 'u_p1', 'player', ?, ?, 1)").run(T + 3 * H, T + 3 * H);
  db.sql.prepare('UPDATE users SET created_at = 0, email_verified_at = 1').run();
  await assert.rejects(vote(db, row, 'u_p1', 'g2', { Fun: 4, Art: 5 }, T + 3 * D), /missing: 画面/);
  assert.deepEqual((await vote(db, row, 'u_p1', 'g2', { Fun: 4, '画面': 5 }, T + 3 * D)).scores, { Fun: 4, '画面': 5 });
});

test('notifications carry the title in each language', async () => {
  const { db } = world();
  const j = await hostJam(db, 'u_c1', zhJam, T - D);
  await queueTranslations(db, j, T - D);
  await translateJam(db, j, fake([enAnswer]), T - D);
  await submit(db, await bySlug(db, j.slug), 'u_c2', await db.prepare("SELECT * FROM projects WHERE id = 'g2'").first(), T + 2 * H);
  assert.equal(await phaseNotices(db, T + 3 * D), 1);
  // after voting ends but before freeze: auditing emits no notice
  assert.equal(await phaseNotices(db, T + 4 * D + H), 0);
  // once frozen (even >48h after voting_ends_at), localized jam_results fires
  const frozenAt = T + 8 * D;
  db.sql.prepare("UPDATE jams SET results_status = 'frozen', results_frozen_at = ? WHERE id = ?").run(frozenAt, j.id);
  assert.equal(await phaseNotices(db, frozenAt + H), 1);
  const rows = (await db.prepare('SELECT kind, data FROM notifications ORDER BY id').all()).results;
  assert.deepEqual(rows.map((r) => r.kind), ['jam_voting', 'jam_results']);
  for (const r of rows) {
    const n = JSON.parse(r.data);
    assert.equal(n.jam_title, '冬季创作节');
    assert.equal(n.jam_titles.zh, '冬季创作节');
    assert.equal(n.jam_titles.en, 'Winter Jam');
  }
});

test('the host reviews: edits stick through automatic translation, show as the host\'s, pass the rules; retranslating drops them', async () => {
  const { db } = world();
  const j = await hostJam(db, 'u_c1', zhJam, T - D);
  await queueTranslations(db, j, T - D);
  await translateJam(db, j, fake([enAnswer]), T - D);
  let v = await hostView(db, j);
  assert.deepEqual(v.translations.map((r) => [r.lang, r.status]), [['en', 'ready'], ['zh-TW', 'pending'], ['ja', 'pending'], ['ko', 'pending'], ['es', 'ready']]);
  assert.deepEqual(v.translations[0].criteria, ['Fun', 'Art']);
  await assert.rejects(saveTranslation(db, j, 'fr', { title: 'x' }), /not translated into that language/);
  await assert.rejects(saveTranslation(db, j, 'en', { title: 'Jam at www.spam.example' }), /cannot be saved/);
  await assert.rejects(saveTranslation(db, j, 'en', { criteria: ['x'] }), /each criterion/);
  assert.deepEqual((await saveTranslation(db, j, 'en', { title: 'The Winter Jam', theme: 'Frozen', criteria: ['Fun', 'Visuals'] }, T - D)).edited, ['title', 'criteria']);
  const tr = (await translationsOf(db, [j.id])).get(j.id);
  const view = localize(publicView(await bySlug(db, j.slug), null, T + H), tr, 'en');
  assert.deepEqual([view.title, view.criteria_labels, view.shown.source, view.criteria], ['The Winter Jam', ['Fun', 'Visuals'], 'host', ['Fun', '画面']]);
  // a language the host wrote before the automatic one arrived is not overwritten by it
  await saveTranslation(db, j, 'ja', { title: '冬のジャム' }, T - D);
  await translateOne(db, j, 'ja', fake([JSON.stringify({ title: '冬季ジャム', theme: '凍る', description: '上位100名', criteria: ['絵'] })]), T - D);
  assert.equal((await db.prepare("SELECT title FROM jam_i18n WHERE jam_id = ? AND lang = 'ja'").bind(j.id).first()).title, '冬のジャム');
  // translating again drops the edits for that language only
  assert.equal(await retranslate(db, j, 'en', fake([enAnswer]), T - D + 1), 'ready');
  v = await hostView(db, j);
  assert.deepEqual([v.translations[0].title, v.translations[0].edited], ['Winter Jam', []]);
  assert.equal(v.translations.find((r) => r.lang === 'ja').title, '冬のジャム');
  await resetTranslation(db, j, 'ja', T);
  assert.equal((await hostView(db, j)).translations.find((r) => r.lang === 'ja').status, 'pending');
});

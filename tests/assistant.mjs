// The creator assistant (assistant/, src/assistant.ts, web/src/assistant-ui.tsx).
// Proves: only accounts with a valid creator license may use it; the model can only pick a read from a fixed list of the
// platform's own page endpoints (GET, never a path, host, method or user of its own), never a secret or write endpoint;
// conversations and limits are kept per account (another account's id finds nothing); the daily limit and the
// platform-wide model budget hold under a burst; links in answers go only to HearthCade; the documents are read from the
// live sources, not copied into the code. Real migrations, in-memory SQLite.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);
const { READS, readPath, compact, readText, NEVER } = await import('../assistant/src/reads.ts');
const store = await import('../assistant/src/store.ts');
const { parts, search, terms, PAGES } = await import('../assistant/src/docs-core.ts');
const { safeHref, parseEvents } = await import('../web/src/assistant-links.ts');
const { mayUseAssistant } = await import('../src/assistant.ts');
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
  return { prepare: (q) => stmt(q), sql };
}
function r2() {
  const m = new Map();
  return { m, get: async (k) => (m.has(k) ? { text: async () => m.get(k), json: async () => JSON.parse(m.get(k)) } : null), put: async (k, v) => { m.set(k, v); }, delete: async (k) => { for (const x of [].concat(k)) m.delete(x); } };
}

test('only a valid creator license opens the assistant, and the admin can switch it off', () => {
  const now = Date.now();
  assert.equal(mayUseAssistant(null, true), false);
  assert.equal(mayUseAssistant({ creator: 0 }, true), false);
  assert.equal(mayUseAssistant({ creator: 1, creator_plan: 'lifetime' }, true), true);
  assert.equal(mayUseAssistant({ creator: 1, creator_plan: 'lifetime' }, false), false);
  assert.equal(mayUseAssistant({ creator: 1, creator_plan: 'term', creator_until: now + 1000 }, true, now), true);
  assert.equal(mayUseAssistant({ creator: 1, creator_plan: 'term', creator_until: now - 1 }, true, now), false, 'an expired term license is no license');
  // withLicense() sets creator to 0 for an expired license and keeps the stored value in creator_licensed
  assert.equal(mayUseAssistant({ creator: 0, creator_licensed: 1, creator_plan: 'term', creator_until: now - 1 }, true, now), false);
  assert.equal(SETTING_DEFS.assistant_enabled.public, true);
  assert.equal(SETTING_DEFS.assistant_daily_messages.public, false);
});

test('every read is a GET of a platform page endpoint, never a secret, a sign-in or a write', () => {
  for (const [tool, g] of Object.entries(READS)) for (const [section, p] of Object.entries(g.sections)) {
    assert.match(p, /^\/api\//, `${tool}.${section}`);
    assert.ok(!NEVER.test(p), `${tool}.${section} reaches a forbidden path ${p}`);
    assert.ok(!/sessions|agents|keys|token|password|secret/i.test(p), `${tool}.${section}: ${p}`);
  }
  // the code that calls the platform sends GET, and one PUT: a drafted reply to a buyer, kept for the creator to send
  const agent = readFileSync(new URL('../assistant/src/agent.ts', import.meta.url), 'utf8');
  assert.match(agent, /method: 'GET'/);
  assert.equal((agent.match(/method: '(?:POST|PUT|PATCH|DELETE)'/g) || []).join(), "method: 'PUT'", 'only the draft PUT');
  assert.match(agent, /\/api\/console\/purchase-help\/\$\{encodeURIComponent\(id\)\}\/draft`, \{\s*method: 'PUT'/);
  // and the platform refuses any other write that says it comes from the assistant
  const index = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  assert.match(index, /x-hearthcade-assistant'\) && m !== 'GET' && m !== 'HEAD' && !\(m === 'PUT' && .*purchase-help.*draft/);
  assert.ok(!/['"](?:read|bash|edit|write)['"]/.test(agent.match(/tools: \[[^\]]*\]/)?.[0] || ''), 'pi built-in tools are not enabled');
  assert.match(agent, /noTools: 'builtin'/);
  assert.match(agent, /if \(!allowed\.has\(e\.toolName\)\) return \{ block: true/);
});

test('the model picks a section and an id, nothing else', () => {
  assert.deepEqual(readPath('my_play', { section: 'library' }), { path: '/api/me/library' });
  assert.deepEqual(readPath('my_game', { section: 'analytics', id: 'p_abc-1', days: '30' }), { path: '/api/console/projects/p_abc-1/analytics?days=30' });
  assert.deepEqual(readPath('store', { section: 'browse', q: '像素 roguelike', page: 2 }), { path: '/api/games?page=2&q=%E5%83%8F%E7%B4%A0+roguelike' });
  for (const bad of ['../admin', 'x/../../admin/users', 'a?b=1', 'a#b', '%2e%2e', 'a b', '', 'x'.repeat(81), 'u_1/delete']) {
    assert.ok('error' in readPath('my_game', { section: 'details', id: bad }), `id ${JSON.stringify(bad)} refused`);
  }
  assert.ok('error' in readPath('my_game', { section: 'details' }), 'id required');
  assert.ok('error' in readPath('my_account', { section: 'sessions' }));
  assert.ok('error' in readPath('my_account', { section: '__proto__' }));
  assert.ok('error' in readPath('my_account', { section: 'constructor' }));
  assert.ok('error' in readPath('admin', { section: 'users' }));
  assert.ok('error' in readPath('store', { section: 'browse', q: 'a&user=other' }), 'a query value cannot add parameters');
  assert.ok('error' in readPath('store', { section: 'browse', q: '<x>' }));
  // a user id is never something the model passes: no read takes one
  for (const g of Object.values(READS)) for (const p of Object.values(g.sections)) assert.ok(!/:user|user_id|:uid/.test(p));
});

test('page data is made small: pictures dropped, long text and lists cut, size capped', () => {
  const big = { games: Array.from({ length: 80 }, (_, i) => ({ title: 'G' + i, cover: 'https://x/c.png', minutes: i, art: { a: 1 }, about: 'y'.repeat(3000) })) };
  const c = compact(big);
  assert.equal(c.games.length, 61);
  assert.match(c.games[60], /20 more/);
  assert.equal(c.games[0].cover, undefined);
  assert.equal(c.games[0].art, undefined);
  assert.ok(c.games[0].about.length < 1300);
  assert.ok(readText(big, 5000).length < 5200);
  assert.match(readText(big, 5000), /cut at 5000/);
});

test('conversations belong to one account: another account finds nothing and deletes nothing', async () => {
  const db = d1(), files = r2();
  const a = await store.create(db, files, 'u_a'), b = await store.create(db, files, 'u_b');
  await files.put(store.entriesKey('u_a', a.id), '{"entries":[]}');
  assert.equal(await store.get(db, 'u_b', a.id), null);
  assert.equal(await store.remove(db, files, 'u_b', a.id), false);
  assert.ok(files.m.has(store.entriesKey('u_a', a.id)), 'the other account cannot delete the file');
  assert.equal(await store.lock(db, 'u_b', a.id), false);
  assert.deepEqual((await store.list(db, 'u_a')).map((r) => r.id), [a.id]);
  assert.equal(await store.removeAll(db, files, 'u_b'), 1);
  assert.ok(await store.get(db, 'u_a', a.id), 'removing all of b leaves a');
  assert.equal(await store.get(db, 'u_b', b.id), null);
  assert.equal(await store.remove(db, files, 'u_a', a.id), true);
  assert.ok(!files.m.has(store.entriesKey('u_a', a.id)));
});

test('one message at a time per conversation; the lock lapses if a run dies', async () => {
  const db = d1(), files = r2(), t = 1_000_000;
  const s = await store.create(db, files, 'u_a', 'creator', t);
  assert.equal(await store.lock(db, 'u_a', s.id, t), true);
  assert.equal(await store.lock(db, 'u_a', s.id, t + 1000), false);
  assert.equal(await store.lock(db, 'u_a', s.id, t + store.BUSY_MS + 1), true);
  await store.save(db, 'u_a', s.id, { title: store.titleOf('  how do   refunds work? '), added: 2, tokensIn: 100, tokensOut: 20, compacted: true }, t + 5);
  const r = await store.get(db, 'u_a', s.id);
  assert.equal(r.title, 'how do refunds work?');
  assert.equal(r.busy_until, 0);
  assert.equal(r.compactions, 1);
  assert.equal(Array.from(store.titleOf('长'.repeat(200))).length, store.TITLE_MAX);
});

test('the daily limit holds under a burst, and 0 pauses the assistant (audit R19/E13)', async () => {
  const db = d1(), t = Date.UTC(2026, 11, 8, 12);
  const got = await Promise.all(Array.from({ length: 30 }, () => store.spend(db, 'u_a', 10, t)));
  assert.equal(got.filter(Boolean).length, 10);
  assert.equal(await store.used(db, 'u_a', t), 10);
  assert.equal(await store.spend(db, 'u_a', 10, t + 86400000), true, 'a new UTC day starts again');
  assert.equal(await store.spend(db, 'u_b', 10, t), true, 'per account');
  assert.equal(await store.spend(db, 'u_c', 0, t), false, 'there is always a limit: 0 is no messages, not unlimited');
  assert.equal(await store.spend(db, 'u_c', NaN, t), false);
  assert.equal(await store.used(db, 'u_c', t), 0);
});

test('audit R19/E13: deleting every conversation does not reset the day\'s count, for either assistant', async () => {
  const db = d1(), files = r2(), t = Date.now();
  for (const role of ['player', 'creator']) {
    const key = store.usageKey('u_a', role);
    await store.create(db, files, 'u_a', role);
    assert.equal(await store.spend(db, key, 1, t), true);
    assert.equal(await store.spend(db, key, 1, t), false, 'the limit of 1 is used');
    await store.removeAll(db, files, 'u_a', role);
    assert.equal(await store.used(db, key, t), 1, 'still used after deleting the history');
    assert.equal(await store.spend(db, key, 1, t), false);
  }
});

test('audit R19/E13: 1,000 messages at once against the default limits accept exactly 30 and 80', async () => {
  const db = d1(), t = Date.now();
  for (const [role, limit] of [['player', 30], ['creator', 80]]) {
    const got = await Promise.all(Array.from({ length: 1000 }, () => store.spend(db, store.usageKey('u_x', role), limit, t)));
    assert.equal(got.filter(Boolean).length, limit);
  }
});

test('the platform-wide model budget: hundreds of callers at once take at most the budget per minute', async () => {
  const db = d1(), t = 60_000 * 1000;
  const got = await Promise.all(Array.from({ length: 500 }, () => store.takeCall(db, 'm1', 270, t)));
  assert.equal(got.filter(Boolean).length, 270);
  assert.equal(await store.takeCall(db, 'm2', 270, t), true, 'the fallback model has its own budget');
  assert.equal(await store.takeCall(db, 'm1', 270, t + 60_000), true, 'the next minute has room again');
  await store.pruneLoad(db, t + 10 * 60_000);
  assert.equal(db.sql.prepare('SELECT COUNT(*) n FROM assistant_load').get().n, 0);
  const agent = readFileSync(new URL('../assistant/src/agent.ts', import.meta.url), 'utf8');
  assert.match(agent, /takeCall\(env\.DB, model, rpm\)/, 'every model call takes from the budget');
  assert.match(agent, /FALLBACK_MODEL/);
});

test('the panel shows what each side said, the tools used, and where the conversation was summarized', () => {
  const shown = store.shown([
    { type: 'session', id: 's' },
    { type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 1 } },
    { type: 'message', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'secret' }, { type: 'toolCall', name: 'my_play', arguments: {} }], stopReason: 'toolUse' } },
    { type: 'message', message: { role: 'toolResult', content: [{ type: 'text', text: '{"x":1}' }] } },
    { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'You played 3 games.' }], stopReason: 'stop' } },
    { type: 'compaction', summary: 'S', timestamp: '2026-12-08T00:00:00Z' },
  ]);
  assert.deepEqual(shown.map((m) => m.role), ['user', 'assistant', 'note']);
  assert.equal(shown[1].text, 'You played 3 games.');
  assert.deepEqual(shown[1].tools, ['my_play']);
  assert.ok(!JSON.stringify(shown).includes('secret'), 'thinking is never shown');
  assert.ok(!JSON.stringify(shown).includes('"x":1'), 'raw tool results are not sent to the page');
});

test('links in answers go only to HearthCade; pictures never load', () => {
  const here = 'https://creator.hearthcade.com/console';
  assert.equal(safeHref('/docs#money', here), '/docs#money');
  assert.equal(safeHref('https://hearthcade.com/legal/refunds', here), 'https://hearthcade.com/legal/refunds');
  assert.equal(safeHref('https://creator.hearthcade.com/license', here), 'https://creator.hearthcade.com/license');
  for (const bad of ['https://evil.com/?d=secret', 'https://hearthcade.com.evil.com/', 'javascript:alert(1)', 'data:text/html,x', '//evil.com/x', 'http://hearthcade.com/', 'https://user:pw@hearthcade.com/', 'https://evilhearthcade.com/']) {
    assert.equal(safeHref(bad, here), null, bad);
  }
  const ui = readFileSync(new URL('../web/src/assistant-ui.tsx', import.meta.url), 'utf8');
  assert.ok(!/<img|dangerouslySetInnerHTML/.test(ui), 'answers never become HTML or pictures');
});

test('the stream of events is read in pieces', () => {
  let r = parseEvents('event: delta\ndata: {"t":"Hel');
  assert.deepEqual(r.events, []);
  r = parseEvents(r.rest + 'lo"}\n\nevent: tool\ndata: {"name":"my_play","phase":"start"}\n\nevent: do');
  assert.deepEqual(r.events.map((e) => e.event), ['delta', 'tool']);
  assert.equal(r.events[0].data.t, 'Hello');
  assert.equal(r.rest, 'event: do');
});

test('documents come from the live sites, cut into parts and searchable in English and Chinese', () => {
  // no copy of a policy or guide in the assistant's code: only where to read it
  const src = readFileSync(new URL('../assistant/src/docs-core.ts', import.meta.url), 'utf8') + readFileSync(new URL('../assistant/src/docs.ts', import.meta.url), 'utf8');
  assert.ok(!/refund window is|days after paying|\$\d+\.\d\d/i.test(src));
  assert.deepEqual(PAGES.map((p) => p.path).filter((p) => p.startsWith('/legal')), ['/legal/terms', '/legal/creators', '/legal/payouts', '/legal/privacy', '/legal/cookies', '/legal/refunds']);
  assert.equal(new Set(PAGES.map((p) => p.id)).size, PAGES.length, 'every page source has a unique id');
  const text = Array.from({ length: 30 }, (_, i) => `Paragraph ${i}. ` + 'word '.repeat(100)).join('\n\n');
  const ps = parts(text, 2000);
  assert.ok(ps.length > 5 && ps.every((p) => p.length <= 2000));
  assert.equal(ps.join('\n\n'), text);
  assert.deepEqual(terms('How do refunds work?'), ['refunds', 'work']);
  assert.ok(terms('退款规则').includes('退款'));
  const docs = [
    { src: { id: 'refunds', title: 'Refund policy' }, text: 'Intro.\n\nA buyer can ask for a refund within 24 hours if they played under 10 minutes.\n\nOther.' },
    { src: { id: 'terms', title: 'Terms of service' }, text: 'You must be 13.\n\nPayouts are monthly.' },
  ];
  const hits = search(docs, 'refund hours played');
  assert.equal(hits[0].id, 'refunds');
  assert.match(hits[0].snippet, /24 hours/);
  assert.deepEqual(search(docs, 'zzz'), []);
});

test('deleting an account deletes its conversations', () => {
  const acc = readFileSync(new URL('../src/account.ts', import.meta.url), 'utf8');
  assert.match(acc, /DELETE FROM assistant_sessions WHERE user_id/);
  assert.match(acc, /DELETE FROM assistant_usage WHERE user_id/);
  assert.match(acc, /prefix: `assistant\/sessions\/\$\{userId\}\/`/);
});

test('audit R19: every page the assistants read is a route the platform serves (no tool that can only 404)', async () => {
  const { readFileSync, readdirSync } = await import('node:fs');
  const files = (dir) => readdirSync(new URL(dir, import.meta.url)).filter((f) => f.endsWith('.ts')).map((f) => readFileSync(new URL(dir + f, import.meta.url), 'utf8'));
  const src = [...files('../src/'), ...files('../src/routes/'), ...files('../src/routes/api/')].join('\n');
  const gets = new Set([...src.matchAll(/\.get\('([^']+)'/g)].map((m) => m[1]));
  const mounts = ['/api', ...[...src.matchAll(/app\.route\('([^']+)'/g)].map((m) => m[1])];
  const missing = [];
  for (const [tool, g] of Object.entries(READS)) for (const [name, path] of Object.entries(g.sections)) {
    if (!mounts.some((m) => path.startsWith(m + '/') && gets.has(path.slice(m.length)))) missing.push(`${tool}.${name} ${path}`);
  }
  assert.deepEqual(missing, []);
});

test('audit P1-C4: when the assistant is paused or its daily limit is used up, the panel offers the support team', () => {
  const ui = readFileSync(new URL('../web/src/assistant-ui.tsx', import.meta.url), 'utf8');
  assert.match(ui, /setHuman\(res\.status === 429 && \(j\.code === 'daily_limit' \|\| j\.code === 'assistant_paused'\)\)/);
  assert.match(ui, /\{error && human && <p className="as-error"><Link to="\/support">/);
});

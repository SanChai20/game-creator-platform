// DMCA notices and counter-notices (src/copyright.ts, /legal/copyright): every element §512 requires, the game held
// offline by any path while a notice stands, the creator's counter-notice forwarded and the game restored 10 business
// days later unless the sender goes to court, strikes for repeat infringers, and a log of every step.
// Real migrations, in-memory SQLite, the local deploy driver and the dev outbox for email.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);
const C = await import('../src/copyright.ts');
const { releaseGate, RULES } = await import('../src/release-gate.ts');
const { devOutbox } = await import('../src/mail.ts');
const { SETTING_DEFS } = await import('../src/settings.ts');
const { legalText } = await import('../web/src/legal-text.ts');
const { OPERATOR } = await import('../web/src/operator.ts');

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
  const batch = async (list) => { const out = []; for (const s of list) out.push(await s.run()); return out; };
  return { prepare: (q) => stmt(q), batch, sql };
}
const defaults = Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v]));
function world() {
  const DB = d1();
  DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, creator, creator_plan, status, created_at) VALUES ('u1', 'maker@x.test', 'Maker', '', 1, 'lifetime', 'active', 0)").run();
  DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, status, created_at) VALUES ('u2', 'other@x.test', 'Other', '', 'active', 0)").run();
  DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, live_version, tags, created_at, updated_at) VALUES ('g1', 'u1', 'bloom', 'Bloom', 'live', 3, '[]', 0, 0)").run();
  const env = { DB, FILES: { list: async () => ({ objects: [], truncated: false }), get: async () => null }, DEPLOY_DRIVER: 'local', DEV_MAIL: '1', PUBLIC_ORIGIN: 'https://hearthcade.com' };
  return { env, DB };
}
const NOTICE = {
  name: 'Rights Holder', organization: 'Studio Co', address: '1 Main St, Springfield', phone: '+1 555 0100', email: 'rights@studio.test',
  work: 'Our game "Bloom Original" and its art', material: 'https://hearthcade.com/g/bloom uses our sprites', signature: 'Rights Holder',
  good_faith: true, accurate: true, authorized: true,
};
const COUNTER = { name: 'Maker Person', address: '2 Side St', phone: '+44 20 0000', email: 'maker@x.test', material: 'Bloom, at /g/bloom', signature: 'maker person', mistake: true, consent: true };
const project = (DB) => DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get();
const mailsTo = (to) => devOutbox.filter((m) => m.to === to);

test('a notice needs every element §512(c)(3) requires, and a signature that is the sender\'s name', () => {
  assert.equal(C.cleanNotice('notice', NOTICE).name, 'Rights Holder');
  for (const k of ['name', 'address', 'phone', 'work', 'material', 'signature', 'good_faith', 'accurate', 'authorized']) {
    assert.throws(() => C.cleanNotice('notice', { ...NOTICE, [k]: typeof NOTICE[k] === 'boolean' ? false : '' }), /missing/, k);
  }
  assert.throws(() => C.cleanNotice('notice', { ...NOTICE, email: 'nope' }), /valid email/);
  assert.throws(() => C.cleanNotice('notice', { ...NOTICE, signature: 'Someone Else' }), /signature that matches/);
  assert.throws(() => C.cleanNotice('counter', { ...COUNTER, notice_id: 'cn_x', consent: false }), /consent/);
  assert.equal(C.cleanNotice('counter', { ...COUNTER, notice_id: 'cn_x' }).notice_id, 'cn_x');
});

test('game addresses are found in the material, and business days skip weekends', () => {
  assert.deepEqual(C.slugsIn('see https://hearthcade.com/g/Bloom and https://gcp-6xh9w4xf4a-live.hearthcade.app/ and /g/bloom again'), ['bloom', '6xh9w4xf4a']);
  const fri = Date.UTC(2026, 11, 11, 9);   // Friday 11 December 2026
  assert.equal(new Date(C.addBusinessDays(fri, 1)).getUTCDay(), 1);
  assert.equal(new Date(C.addBusinessDays(fri, 10)).toISOString().slice(0, 10), '2026-12-25');
});

test('notice → disable → counter-notice → restored after 10 business days, with every step on record', async () => {
  const { env, DB } = world();
  devOutbox.length = 0;
  const { id, project: slug } = await C.receiveNotice(env, NOTICE, { net: 'n1' });
  assert.equal(slug, 'bloom');
  assert.equal(mailsTo('rights@studio.test').length, 1, 'the sender gets a copy');
  assert.equal(mailsTo(OPERATOR.legalEmail).length, 1, 'the agent is told');
  assert.equal(project(DB).status, 'live', 'nothing happens before an admin decides');

  const d = await C.decide(env, 'admin1', id, { action: 'disable', note: 'Sprites match.' });
  assert.equal(d.strikes, 1); assert.equal(d.repeat_infringer, false);
  const p = project(DB);
  assert.equal(p.status, 'offline'); assert.equal(p.copyright_hold, id);
  const told = mailsTo('maker@x.test').at(-1);
  assert.match(told.text, /counter-notice/); assert.match(told.text, new RegExp(`counter=${id}`));
  assert.doesNotMatch(told.text, /1 Main St|555 0100/, 'the sender\'s address and phone stay private');

  // held offline by every path: the release gate refuses publish, rollback and restore
  const v = { project_id: 'g1', n: 3, status: 'verified', report: '{}', files: '[]', manifest: '{}', published_at: 1 };
  const g = await releaseGate(env, p, v, { mode: 'restore', deps: { settings: defaults, originality: async () => null } });
  const rule = g.rules.find((r) => r.id === 'copyright');
  assert.equal(rule.status, 'fail'); assert.equal(rule.waivable, false);
  assert.equal(RULES.find((r) => r.id === 'copyright').waivable, false);

  // only the game's owner can answer, and only with every element
  await assert.rejects(C.receiveCounter(env, { ...COUNTER, notice_id: id }, { userId: 'u2', net: 'n2' }), /Only the creator/);
  await assert.rejects(C.receiveCounter(env, { ...COUNTER, notice_id: id, mistake: false }, { userId: 'u1', net: 'n2' }), /missing/);
  const { id: cid } = await C.receiveCounter(env, { ...COUNTER, notice_id: id }, { userId: 'u1', net: 'n2' });
  await assert.rejects(C.receiveCounter(env, { ...COUNTER, notice_id: id }, { userId: 'u1', net: 'n2' }), /waiting/);

  const a = await C.decide(env, 'admin1', cid, { action: 'accept_counter' });
  const fwd = mailsTo('rights@studio.test').at(-1);
  assert.match(fwd.text, /2 Side St/); assert.match(fwd.text, /court/);
  assert.equal(DB.sql.prepare('SELECT status FROM copyright_notices WHERE id = ?').get(id).status, 'countered');

  assert.equal(await C.restoreDue(env, a.restore_after - 1), 0, 'not before the waiting time');
  assert.equal(project(DB).copyright_hold, id);
  assert.equal(await C.restoreDue(env, a.restore_after + 1), 1);
  assert.equal(project(DB).copyright_hold, null);
  assert.equal(DB.sql.prepare('SELECT status FROM copyright_notices WHERE id = ?').get(id).status, 'restored');
  assert.equal(await C.strikesOf(env, 'u1'), 0, 'a restored notice is no strike');
  const log = DB.sql.prepare('SELECT action FROM copyright_log WHERE notice_id = ? ORDER BY id').all(id).map((r) => r.action);
  for (const step of ['received', 'disabled', 'counter_received', 'countered', 'restored']) assert.ok(log.includes(step), `${step} in ${log}`);
});

test('a court action keeps the game held; three standing notices flag a repeat infringer', async () => {
  const { env, DB } = world();
  const { id } = await C.receiveNotice(env, NOTICE, { net: 'n1' });
  await C.decide(env, 'a', id, { action: 'disable' });
  const { id: cid } = await C.receiveCounter(env, { ...COUNTER, notice_id: id }, { userId: 'u1', net: 'n' });
  const { restore_after } = await C.decide(env, 'a', cid, { action: 'accept_counter' });
  await C.decide(env, 'a', id, { action: 'court', note: 'Case filed' });
  assert.equal(await C.restoreDue(env, restore_after + 1), 0);
  assert.equal(project(DB).copyright_hold, id);

  for (const slug of ['two', 'three']) DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, tags, created_at, updated_at) VALUES (?, 'u1', ?, ?, 'live', '[]', 0, 0)").run('g' + slug, slug, slug);
  await C.decide(env, 'a', (await C.receiveNotice(env, { ...NOTICE, material: '/g/two' }, { net: 'n' })).id, { action: 'disable' });
  const last = await C.decide(env, 'a', (await C.receiveNotice(env, { ...NOTICE, material: '/g/three' }, { net: 'n' })).id, { action: 'disable' });
  assert.equal(last.strikes, 3); assert.equal(last.repeat_infringer, true);
});

test('a withdrawn notice lifts the hold and is no strike; a rejected one changes nothing', async () => {
  const { env, DB } = world();
  const { id } = await C.receiveNotice(env, NOTICE, { net: 'n1' });
  await C.decide(env, 'a', id, { action: 'disable' });
  await C.decide(env, 'a', id, { action: 'withdraw', note: 'Sender withdrew it.' });
  assert.equal(project(DB).copyright_hold, null);
  assert.equal(await C.strikesOf(env, 'u1'), 0);
  const r = await C.receiveNotice(env, { ...NOTICE, material: 'https://elsewhere.test/x' }, { net: 'n1' });
  assert.equal(r.project, null);
  await assert.rejects(C.decide(env, 'a', r.id, { action: 'disable' }), /names no game/);
  await C.decide(env, 'a', r.id, { action: 'reject', note: 'Not on our platform.' });
  await assert.rejects(C.decide(env, 'a', r.id, { action: 'disable' }), /already rejected/);
});

test('the policy names the registered agent with every detail §512(c)(2) asks the site to show', () => {
  const secs = legalText('copyright', { brand: 'HearthCade', op: OPERATOR.name, state: 'Wyoming', address: OPERATOR.address, support: 's', legal: OPERATOR.legalEmail, cut: 10, openCut: 10, skillPct: 5, hours: 24, minutes: 15, limitN: 3, limitDays: 30, chatDays: 365, payoutMin: 100, holdDays: 14, payoutCountries: 'B', agent: OPERATOR.copyrightAgent, agentPhone: OPERATOR.copyrightPhone, dmcaReg: OPERATOR.dmcaRegistration });
  const text = JSON.stringify(secs);
  for (const s of [OPERATOR.dmcaRegistration, OPERATOR.copyrightPhone, OPERATOR.address, OPERATOR.legalEmail, 'Repeat infringers', 'Standard technical measures', 'Counter-notices']) assert.ok(text.includes(s), s);
});

test('a notice naming several games makes one record per game, each decided on its own', async () => {
  const { env, DB } = world();
  DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, tags, created_at, updated_at) VALUES ('g2', 'u1', 'two', 'Two', 'live', '[]', 0, 0)").run();
  const r = await C.receiveNotice(env, { ...NOTICE, material: 'https://hearthcade.com/g/bloom\nhttps://hearthcade.com/g/two' }, { net: 'n' });
  assert.deepEqual(r.projects, ['bloom', 'two']); assert.equal(r.ids.length, 2);
  await C.decide(env, 'a', r.ids[1], { action: 'disable' });
  assert.equal(DB.sql.prepare("SELECT status FROM projects WHERE id = 'g2'").get().status, 'offline');
  assert.equal(project(DB).status, 'live');
});

test('a counter-notice accepted after the sender went to court keeps the game held, with no restore date', async () => {
  const { env, DB } = world();
  const { id } = await C.receiveNotice(env, NOTICE, { net: 'n' });
  await C.decide(env, 'a', id, { action: 'disable' });
  await C.decide(env, 'a', id, { action: 'court' });
  const { id: cid } = await C.receiveCounter(env, { ...COUNTER, notice_id: id }, { userId: 'u1', net: 'n' });
  const r = await C.decide(env, 'a', cid, { action: 'accept_counter' });
  assert.equal(r.restore_after, undefined);
  const n = DB.sql.prepare('SELECT status, restore_after FROM copyright_notices WHERE id = ?').get(id);
  assert.equal(n.status, 'court'); assert.equal(n.restore_after, null);
  assert.equal(await C.restoreDue(env, Date.now() + 365 * 86400_000), 0);
  assert.equal(project(DB).copyright_hold, id);
});

test('if the counter-notice cannot be emailed to the sender, nothing changes and the admin can try again', async () => {
  const { env, DB } = world();
  const { id } = await C.receiveNotice(env, NOTICE, { net: 'n' });
  await C.decide(env, 'a', id, { action: 'disable' });
  const { id: cid } = await C.receiveCounter(env, { ...COUNTER, notice_id: id }, { userId: 'u1', net: 'n' });
  const offline = { ...env, DEV_MAIL: '0' };   // no email binding: every send fails
  await assert.rejects(C.decide(offline, 'a', cid, { action: 'accept_counter' }), /could not be emailed/);
  assert.equal(DB.sql.prepare('SELECT status FROM copyright_notices WHERE id = ?').get(cid).status, 'received');
  assert.equal(DB.sql.prepare('SELECT status FROM copyright_notices WHERE id = ?').get(id).status, 'disabled');
  assert.ok((await C.decide(env, 'a', cid, { action: 'accept_counter' })).restore_after);
});

test('resolving one of two notices on a game leaves it held by the other, even one waiting out a counter-notice', async () => {
  const { env, DB } = world();
  const first = (await C.receiveNotice(env, NOTICE, { net: 'n' })).id;
  await C.decide(env, 'a', first, { action: 'disable' });
  const { id: cid } = await C.receiveCounter(env, { ...COUNTER, notice_id: first }, { userId: 'u1', net: 'n' });
  await C.decide(env, 'a', cid, { action: 'accept_counter' });
  const second = (await C.receiveNotice(env, NOTICE, { net: 'n' })).id;
  await C.decide(env, 'a', second, { action: 'disable' });
  assert.equal(project(DB).copyright_hold, second);
  await C.decide(env, 'a', second, { action: 'withdraw' });
  assert.equal(project(DB).copyright_hold, first);
});

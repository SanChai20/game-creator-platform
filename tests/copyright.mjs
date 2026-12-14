// DMCA notices and counter-notices (src/copyright.ts, /legal/copyright): every element §512 requires, the game held
// offline by any path while a notice stands, the creator's counter-notice forwarded and the game restored 10 business
// days later unless the sender goes to court, strikes for repeat infringers, and a log of every step.
// Real migrations, in-memory SQLite, the local deploy driver and the dev outbox for email.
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
const C = await import('../src/copyright.ts');
const { api } = await import('../src/routes/api.ts');
const { Hono } = await import('hono');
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
  assert.equal(new Date(C.addBusinessDays(fri, 10)).toISOString().slice(0, 10), '2026-12-28');
});

test('17 U.S.C. §512(g) business days skip fixed, observed, and floating US federal holidays', () => {
  // Dec 25, 2026 is Friday (Christmas Day): 2 business days from Wed Dec 23 lands on Mon Dec 28
  assert.equal(new Date(C.addBusinessDays(Date.parse('2026-12-23T12:00:00Z'), 2)).toISOString().slice(0, 10), '2026-12-28');
  // Jan 1, 2027 is Friday (New Year's Day): 1 business day from Thu Dec 31 lands on Mon Jan 4
  assert.equal(new Date(C.addBusinessDays(Date.parse('2026-12-31T12:00:00Z'), 1)).toISOString().slice(0, 10), '2027-01-04');
  // Jul 4, 2026 is Saturday -> observed Fri Jul 3, 2026: 1 business day from Thu Jul 2 lands on Mon Jul 6
  assert.equal(new Date(C.addBusinessDays(Date.parse('2026-07-02T12:00:00Z'), 1)).toISOString().slice(0, 10), '2026-07-06');
  // Thanksgiving 2026 is Thu Nov 26: 1 business day from Wed Nov 25 lands on Fri Nov 27
  assert.equal(new Date(C.addBusinessDays(Date.parse('2026-11-25T12:00:00Z'), 1)).toISOString().slice(0, 10), '2026-11-27');
  // All 11 US federal holidays in 2026 are recognized
  const hols2026 = C.usFederalHolidays(2026);
  for (const d of [
    '2026-01-01', // New Year's Day
    '2026-01-19', // MLK Day (3rd Mon Jan)
    '2026-02-16', // Presidents' Day (3rd Mon Feb)
    '2026-05-25', // Memorial Day (last Mon May)
    '2026-06-19', // Juneteenth
    '2026-07-03', // Independence Day (observed)
    '2026-09-07', // Labor Day (1st Mon Sep)
    '2026-10-12', // Columbus Day (2nd Mon Oct)
    '2026-11-11', // Veterans Day
    '2026-11-26', // Thanksgiving
    '2026-12-25', // Christmas Day
  ]) {
    assert.ok(hols2026.has(d), `2026 holiday ${d}`);
    assert.equal(C.isUsFederalHoliday(new Date(d + 'T12:00:00Z')), true, `isUsFederalHoliday(${d})`);
  }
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

// ---- PR-0E: DMCA spam relay closure & DB-only degradation ----------------------------------------------------------

test('PR-0E: receiveNotice strips attacker-supplied fields from sender acknowledgement (only ref IDs, timestamp, policy URL)', async () => {
  const { env } = world();
  devOutbox.length = 0;
  const payload = {
    name: 'UNIQUE_SENDER_NAME',
    organization: 'UNIQUE_ORG_CO',
    address: '999 ATTACKER STREET, NOWHERE',
    phone: '+1 555 867 5309',
    email: 'relay-victim@studio.test',
    work: 'ATTACKER_SPAM_WORK_PAYLOAD https://evil.test/phish',
    material: 'https://hearthcade.com/g/bloom ATTACKER_MATERIAL_TEXT',
    explanation: 'ATTACKER_EXPLANATION_SPAM_LINK https://spam.invalid',
    signature: 'UNIQUE_SENDER_NAME',
    good_faith: true,
    accurate: true,
    authorized: true,
  };
  const r = await C.receiveNotice(env, payload, { net: 'n_strip' });
  const ack = mailsTo('relay-victim@studio.test').at(-1);
  assert.ok(ack, 'sender receives minimal acknowledgement');
  assert.ok(ack.text.includes(r.id), 'acknowledgement includes reference ID');
  assert.ok(ack.text.includes('https://hearthcade.com/legal/copyright'), 'acknowledgement includes policy URL');
  assert.match(ack.text, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/, 'acknowledgement includes timestamp');

  for (const forbidden of [
    'UNIQUE_SENDER_NAME',
    'UNIQUE_ORG_CO',
    '999 ATTACKER STREET',
    '867 5309',
    'ATTACKER_SPAM_WORK_PAYLOAD',
    'https://evil.test/phish',
    'ATTACKER_MATERIAL_TEXT',
    'ATTACKER_EXPLANATION_SPAM_LINK',
    'https://spam.invalid',
  ]) {
    assert.ok(!ack.text.includes(forbidden), `ack text must not echo ${forbidden}`);
    assert.ok(!ack.html.includes(forbidden), `ack html must not echo ${forbidden}`);
    assert.ok(!ack.subject.includes(forbidden), `ack subject must not echo ${forbidden}`);
  }

  // Legal agent email still keeps full notice details
  const agentMail = mailsTo(OPERATOR.legalEmail).at(-1);
  assert.ok(agentMail && agentMail.text.includes('ATTACKER_SPAM_WORK_PAYLOAD'), 'agent still gets full notice details');
});

test('PR-0E: receiveNotice degrades to DB-only intake on per-recipient canonical email limit (2/24h + 60s cooldown) and copyright:all cap', async () => {
  const { env, DB } = world();
  devOutbox.length = 0;

  // 1st notice to User+1@gmail.com -> sender email sent
  await C.receiveNotice(env, { ...NOTICE, email: 'User+1@gmail.com' }, { net: 'n1' });
  assert.equal(mailsTo('user+1@gmail.com').length, 1);

  // 2nd notice within 60s to u.s.e.r+2@googlemail.com (same canonical key) -> cooldown skips sender email, DB row still persisted
  await C.receiveNotice(env, { ...NOTICE, email: 'u.s.e.r+2@googlemail.com' }, { net: 'n2' });
  assert.equal(mailsTo('u.s.e.r+2@googlemail.com').length, 0, '60s cooldown skips sender email');
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM copyright_notices WHERE kind = 'notice'").get().n, 2, 'notice persisted in DB');

  // Simulate >60s elapsed by clearing only the cooldown key -> 2nd email in 24h succeeds
  DB.sql.prepare("DELETE FROM rate_limits WHERE k LIKE 'copyrightcool:%'").run();
  await C.receiveNotice(env, { ...NOTICE, email: 'u.s.e.r+3@gmail.com' }, { net: 'n3' });
  assert.equal(mailsTo('u.s.e.r+3@gmail.com').length, 1, 'second notice after cooldown gets acknowledgement (2/24h)');
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM copyright_notices WHERE kind = 'notice'").get().n, 3);

  // 3rd notice within 24h after cooldown -> 2/24h canonical cap degrades to DB-only (skips sender email)
  DB.sql.prepare("DELETE FROM rate_limits WHERE k LIKE 'copyrightcool:%'").run();
  await C.receiveNotice(env, { ...NOTICE, email: 'U.Ser+4@googlemail.com' }, { net: 'n4' });
  assert.equal(mailsTo('u.ser+4@googlemail.com').length, 0, '2/24h canonical limit skips sender email');
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM copyright_notices WHERE kind = 'notice'").get().n, 4, '§512 notice not dropped');

  // Exhaust copyright:all (200/24h) -> DB intake still succeeds for fresh recipient, sender email skipped & legalEmail coalesced
  DB.sql.prepare("INSERT OR REPLACE INTO rate_limits (k, n, reset_at) VALUES ('copyright:all', 200, ?)").run(Date.now() + 86400_000);
  const legalBefore = mailsTo(OPERATOR.legalEmail).length;
  await C.receiveNotice(env, { ...NOTICE, email: 'fresh-sender@studio.test' }, { net: 'n5' });
  assert.equal(mailsTo('fresh-sender@studio.test').length, 0, 'copyright:all cap skips sender ack');
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM copyright_notices WHERE kind = 'notice'").get().n, 5, 'DB intake still persists');
  assert.equal(mailsTo(OPERATOR.legalEmail).length, legalBefore + 1, 'first overflow coalesces one admin alert');

  // Next notice under copyright:all cap skips both sender ack and coalesced admin alert, while still persisting DB row
  await C.receiveNotice(env, { ...NOTICE, email: 'fresh-sender-2@studio.test' }, { net: 'n6' });
  assert.equal(mailsTo('fresh-sender-2@studio.test').length, 0);
  assert.equal(mailsTo(OPERATOR.legalEmail).length, legalBefore + 1, 'admin overflow alert coalesced once per hour');
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM copyright_notices WHERE kind = 'notice'").get().n, 6);
});

test('PR-0E: POST /api/copyright/notices route accepts valid §512 notices into DB even when copyright:all is at 200', async () => {
  const { env, DB } = world();
  devOutbox.length = 0;
  env.SESSION_SECRET = 'test-secret';
  DB.sql.prepare("INSERT OR REPLACE INTO rate_limits (k, n, reset_at) VALUES ('copyright:all', 200, ?)").run(Date.now() + 86400_000);

  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', null);
    c.set('site', 'play');
    c.set('sites', { play: 'https://hearthcade.com', creator: 'https://creator.hearthcade.com', admin: 'https://admin.hearthcade.com', split: true, rootDomain: '.hearthcade.com' });
    c.set('origin', 'https://hearthcade.com');
    c.set('reqOrigin', 'https://hearthcade.com');
    await next();
  });
  app.route('/api', api);
  app.onError((e) => Response.json({ error: e.message, code: e.code }, { status: e.status || 500 }));

  const res = await app.request('https://hearthcade.com/api/copyright/notices', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.10' },
    body: JSON.stringify({ ...NOTICE, email: 'route-claimant@studio.test' }),
  }, env);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(body.id && body.id.startsWith('cn_'));
  assert.equal(DB.sql.prepare('SELECT email FROM copyright_notices WHERE id = ?').get(body.id).email, 'route-claimant@studio.test');
  assert.equal(mailsTo('route-claimant@studio.test').length, 0, 'sender email skipped at copyright:all cap');
});

test('PR-0E (Gate 2): POST /api/copyright/notices enforces TURNSTILE_SECRET_KEY (missing token 400, failed verification 403, valid 200)', async () => {
  const { env, DB } = world();
  devOutbox.length = 0;
  env.SESSION_SECRET = 'test-secret';
  env.TURNSTILE_SECRET_KEY = 'ts_test_secret';

  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', null);
    c.set('site', 'play');
    c.set('sites', { play: 'https://hearthcade.com', creator: 'https://creator.hearthcade.com', admin: 'https://admin.hearthcade.com', split: true, rootDomain: '.hearthcade.com' });
    c.set('origin', 'https://hearthcade.com');
    c.set('reqOrigin', 'https://hearthcade.com');
    await next();
  });
  app.route('/api', api);
  app.onError((e) => Response.json({ error: e.message, code: e.code }, { status: e.status || 500 }));

  const sendNotice = (extra = {}, ip = '203.0.113.20') => app.request('https://hearthcade.com/api/copyright/notices', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
    body: JSON.stringify({ ...NOTICE, email: 'ts-claimant@studio.test', ...extra }),
  }, env);

  // 1) Missing Turnstile token -> 400 turnstile_required
  const rMissing = await sendNotice({}, '203.0.113.20');
  assert.equal(rMissing.status, 400);
  assert.equal((await rMissing.json()).code, 'turnstile_required');
  assert.equal(DB.sql.prepare('SELECT COUNT(*) AS n FROM copyright_notices').get().n, 0);

  // 2) Failed verification -> 403 turnstile_failed
  let verifyOk = false;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('challenges.cloudflare.com/turnstile')) return Response.json({ success: verifyOk });
    return new Response('unexpected', { status: 500 });
  };
  try {
    const rFailed = await sendNotice({ turnstile_token: 'bad_tok' }, '203.0.113.21');
    assert.equal(rFailed.status, 403);
    assert.equal((await rFailed.json()).code, 'turnstile_failed');
    assert.equal(DB.sql.prepare('SELECT COUNT(*) AS n FROM copyright_notices').get().n, 0);

    // 3) Valid token -> 200 and notice persisted
    verifyOk = true;
    const rOk = await sendNotice({ turnstile_token: 'good_tok' }, '203.0.113.22');
    assert.equal(rOk.status, 200);
    assert.equal(DB.sql.prepare('SELECT COUNT(*) AS n FROM copyright_notices').get().n, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

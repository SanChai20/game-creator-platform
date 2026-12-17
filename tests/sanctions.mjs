// US sanctions screening (src/sanctions.ts, src/sanctions-core.ts): OFAC's files parsed and stored, refreshed only when
// they change; a close name pauses withdrawals only together with a matching country; common names with another country
// are recorded, never held; an admin clears or confirms. Real migrations, in-memory SQLite, the in-memory Wise.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);
const core = await import('../src/sanctions-core.ts');
const X = await import('../src/sanctions.ts');
const P = await import('../src/payouts.ts');
const { recordPurchase } = await import('../src/earnings.ts');
const { mockWise } = await import('../src/wise.ts');
const { SETTING_DEFS } = await import('../src/settings.ts');
const { devOutbox } = await import('../src/mail.ts');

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
const DEFAULTS = Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v]));
const BASE_S = { ...DEFAULTS, payouts_enabled: true, payout_reserve_floor_set: true, payout_reserve_floor_cents: 100000, payout_first_review: false, new_creator_reserve_set: true };
const S = BASE_S;
function world(wiseBase = 'mock') {
  const DB = d1();
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_maker', 'm@studio.test', 'Maker', '', 'user', 'active', 0), ('u_admin', 'a@hc.test', 'Admin', '', 'admin', 'active', 0)");
  DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'Game', 'live', 1000, 0, 0)");
  return { DB, WISE_API_BASE: wiseBase, STRIPE_SECRET_KEY: 'sk_test_x', DEV_MAIL: '1', DEPLOY_DRIVER: 'local' };
}
let n = 0;
const sell = (env) => {
  ++n;
  env.DB.sql.prepare("INSERT OR IGNORE INTO users (id, email, name, pw_hash, role, status, created_at) VALUES (?, ?, 'Buyer', '', 'user', 'active', 0)").run('u_b' + n, 'b' + n + '@gmail.com');
  return recordPurchase(env, S, { userId: 'u_b' + n, projectId: 'g1', ownerId: 'u_maker', title: 'Game', priceCents: 1000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_' + n, paymentIntent: 'pi_' + n });
};
const GB = { type: 'sort_code', details: { sortCode: '040004', accountNumber: '87654321' } };

// ---- OFAC-format files ------------------------------------------------------------------------------------------------
const q = (v) => (v == null ? '-0- ' : `"${v}"`);
/** SDN.CSV, ALT.CSV, ADD.CSV in OFAC's layout. entries: { id, name, type, program, remarks, countries: [address country], aliases } */
function files(entries, filler = 3100) {
  const all = [...entries];
  for (let i = 0; i < filler; i++) all.push({ id: 900000 + i, name: `QZXFILLER${i}, Person`, type: 'individual', program: 'SDGT', remarks: null, countries: [] });
  const prim = all.map((e) => [e.id, q(e.name), e.type === 'entity' ? '-0- ' : q(e.type), q(e.program || 'SDGT'), '-0- ', '-0- ', '-0- ', '-0- ', '-0- ', '-0- ', '-0- ', q(e.remarks)].join(',')).join('\r\n') + '\r\n\u001a';
  let k = 1;
  const alt = all.flatMap((e) => (e.aliases || []).map((a) => [e.id, k++, q('aka'), q(a), '-0- '].join(','))).join('\r\n');
  const add = all.flatMap((e) => (e.countries || []).map((c) => [e.id, k++, '-0- ', q('Somewhere'), q(c), '-0- '].join(','))).join('\r\n');
  return { prim, alt, add };
}
const BASE = [
  { id: 101, name: 'SMITH, John', type: 'individual', remarks: 'DOB 01 Jan 1970; nationality Syria; Gender Male.', countries: ['Syria'] },
  { id: 102, name: 'ALI, Mohamed', type: 'individual', remarks: 'DOB 1965; POB Cairo, Egypt; nationality Egypt.', countries: [] },
  { id: 103, name: 'WANG, Wei', type: 'individual', remarks: 'citizen China.', countries: ['China'] },
  { id: 104, name: 'PETROV, Ivan Sergeyevich', type: 'individual', remarks: 'DOB 12 Mar 1975; nationality Russia.', countries: ['Russia'], aliases: ['PETROFF, Ivan'] },
  { id: 105, name: 'GARCIA, Maria Elena', type: 'individual', remarks: null, countries: [] },
  { id: 106, name: 'ACME TRADING LLC', type: 'entity', remarks: null, countries: ['United Arab Emirates'] },
  { id: 107, name: 'HAMAS', type: 'entity', remarks: null, countries: [] },
];
const CONS = [{ id: 501, name: 'KOVACS, Anna', type: 'individual', remarks: 'nationality Hungary.', countries: [] }];
function fetcherFor(sdnEntries = BASE, consEntries = CONS, o = {}) {
  const sdn = files(sdnEntries, o.filler ?? 3100), cons = files(consEntries, 60);
  const map = { 'SDN.CSV': sdn.prim, 'ALT.CSV': sdn.alt, 'ADD.CSV': sdn.add, 'CONS_PRIM.CSV': cons.prim, 'CONS_ALT.CSV': cons.alt, 'CONS_ADD.CSV': cons.add };
  const calls = [];
  const f = async (url) => {
    calls.push(url);
    if (o.down) return { ok: false, status: 503, text: async () => 'Service Unavailable' };
    const name = url.split('/exports/')[1];
    return name in map ? { ok: true, status: 200, text: async () => map[name] } : { ok: false, status: 404, text: async () => '' };
  };
  f.calls = calls;
  return f;
}
const hits = (env) => env.DB.sql.prepare('SELECT * FROM sanctions_hits ORDER BY created_at, id').all();
const prof = (env) => env.DB.sql.prepare("SELECT * FROM payout_profiles WHERE user_id = 'u_maker'").get();
async function creator(env, legal = 'Sandbox Test Creator', country = 'GB') {
  await P.seedFixtureCreator(env, 'admin', 'u_maker');
  env.DB.sql.prepare("UPDATE payout_profiles SET legal_name = ?, country = ? WHERE user_id = 'u_maker'").run(legal, country);
}

// ---- matching ---------------------------------------------------------------------------------------------------------

test('names: order, accents, punctuation and particles do not matter; spelling variants within a word do', () => {
  const s = (a, b) => core.nameScore(core.tokens(core.normalize(a)), core.tokens(core.normalize(b)));
  assert.equal(s('John Smith', 'SMITH, John'), 1);
  assert.ok(s('José García', 'GARCIA, Jose') === 1);
  assert.ok(s('Mohammed Ali', 'ALI, Mohamed') >= 0.95, 'transliteration');
  assert.ok(s('Bashar Assad', 'AL-ASSAD, Bashar Hafez') >= 0.95, 'particle and a missing middle name');
  assert.equal(s('Jon Smith', 'SMITH, John'), 0, 'short words must be equal');
  assert.equal(s('John Smithson', 'SMITH, John'), 0);
  assert.equal(s('John Smith', 'SMITH, John William Edward Henry'), 0, 'covers less than half of the listed name');
  assert.equal(s('Hamas', 'HAMAS'), 1, 'one word: only the same word');
  assert.equal(s('Hamad', 'HAMAS'), 0, 'one word is never fuzzy');
  assert.equal(s('Wei', 'WANG, Wei'), 0, 'one word against two');
});

test('countries: address, nationality, citizenship and place of birth, in OFAC\'s spellings', () => {
  assert.deepEqual(core.remarkCountries('DOB 1970; POB Damascus, Syria; nationality Korea, North; citizen Iran.').sort(), ['IR', 'KP', 'SY']);
  assert.equal(core.countryCode('Russia'), 'RU');
  assert.equal(core.countryCode('Burma'), 'MM');
  assert.equal(core.countryCode('United Kingdom'), 'GB');
  assert.equal(core.countryCode('Congo, Democratic Republic of the'), 'CD');
  assert.equal(core.countryCode('region: Crimea'), 'UA');
  assert.equal(core.countryCode('Atlantis'), null);
});

test('common names with another country are only recorded; the same name with a matching country is for review', () => {
  const { names } = core.parseList('SDN', files(BASE, 0));
  const who = (n, c, etype = 'individual') => core.screen(names, { names: [n], countries: c, etype });
  for (const [name, country] of [['John Smith', ['GB']], ['Mohamed Ali', ['US']], ['Wang Wei', ['GB', 'SG']], ['Maria Elena Garcia', ['ES']], ['Ivan Petroff', ['DE']]]) {
    const m = who(name, country);
    assert.equal(m.length, 1, name);
    assert.equal(m[0].level, 'logged', `${name} in ${country}: a name alone never holds`);
  }
  assert.equal(who('John Smith', ['SY'])[0].level, 'review');
  assert.equal(who('Mohamed Ali', ['EG'])[0].level, 'review', 'place of birth and nationality from the remarks');
  assert.equal(who('Wang Wei', ['GB', 'CN'])[0].level, 'review', 'the payout account country counts too');
  assert.equal(who('Ivan Petroff', ['RU'])[0].level, 'review', 'an alias');
  assert.equal(who('Maria Garcia', ['ES'])[0].level, 'logged', 'no country on the entry: recorded only');
  assert.equal(who('Wei Zhang', ['CN']).length, 0);
  assert.equal(who('Acme Trading', ['AE'], 'entity')[0].level, 'review', 'a company against entities');
  assert.equal(who('Acme Trading', ['AE']).length, 0, 'a person is not screened against companies');
  // a realistic set of common names, all outside the entries' countries: nothing is held
  const common = ['James Smith', 'Michael Brown', 'David Wilson', 'Wei Wang', 'Li Wang', 'Mohammed Khan', 'Ahmed Hassan', 'Maria Garcia', 'Anna Kovacs', 'Ivan Ivanov', 'John Smith Jr', 'Ali Mohamed Hassan'];
  for (const c of common) assert.ok(who(c, ['GB']).every((m) => m.level === 'logged'), c);
});

test('OFAC\'s CSV: quoted commas, "-0-", the end-of-file mark, vessels left out', () => {
  const rows = core.parseCsv('36,"AEROCARIBBEAN AIRLINES",-0- ,"CUBA",-0- \r\n173,"ANGLO-CARIBBEAN CO., LTD.",-0- ,"CUBA",-0- \r\n\u001a');
  assert.deepEqual(rows[1].slice(0, 3), ['173', 'ANGLO-CARIBBEAN CO., LTD.', '']);
  const { entries, names } = core.parseList('SDN', files([{ id: 1, name: 'SEA STAR', type: 'vessel' }, { id: 2, name: 'DOE, Jane', type: 'individual', aliases: ['DOE, Janet'] }], 0));
  assert.equal(entries, 1);
  assert.deepEqual(names.map((x) => x.name), ['DOE, Jane', 'DOE, Janet']);
});

// ---- the stored list --------------------------------------------------------------------------------------------------

test('refresh: stored in full and made current; unchanged files are not stored again; a broken download keeps the old list', async () => {
  const env = world(), f = fetcherFor();
  const r1 = await X.refreshSanctions(env, { fetcher: f });
  assert.equal(r1.result, 'changed');
  assert.equal(f.calls[0], X.CSL_URL, 'trade.gov first');
  assert.ok(f.calls[1].startsWith('https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/'), 'then OFAC');
  assert.equal((await X.sanctionsState(env)).list.source, 'ofac-sls');
  const count = env.DB.sql.prepare('SELECT COUNT(*) AS n FROM sanctions_names').get().n;
  assert.equal(count, r1.names);
  assert.equal((await X.refreshSanctions(env, { fetcher: fetcherFor() })).result, 'unchanged');
  assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM sanctions_names').get().n, count, 'not written twice');
  // an error page or a cut-off file is refused
  assert.equal((await X.refreshSanctions(env, { fetcher: fetcherFor(BASE, CONS, { filler: 10 }) })).result, 'failed');
  assert.equal((await X.refreshSanctions(env, { fetcher: fetcherFor(BASE, CONS, { down: true }) })).result, 'failed');
  const st = await X.sanctionsState(env);
  assert.equal(st.list.version, r1.version, 'the stored copy stays current');
  assert.match(st.last_error, /503/);
  // a new copy replaces the old one completely
  const r2 = await X.refreshSanctions(env, { fetcher: fetcherFor([...BASE, { id: 108, name: 'NEW, Person', type: 'individual' }]) });
  assert.equal(r2.result, 'changed');
  assert.deepEqual(env.DB.sql.prepare('SELECT DISTINCT version FROM sanctions_names').all().map((r) => r.version), [r2.version]);
  assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM sanctions_lists').get().n, 1);
});

test('no refresh for days: the admins are told once a day, and screening goes on with the stored copy', async () => {
  const env = world();
  await X.refreshSanctions(env, { fetcher: fetcherFor() });
  env.DB.sql.exec(`UPDATE sanctions_state SET last_ok_at = ${Date.now() - 4 * 86400000}`);
  const before = devOutbox.length;
  await X.refreshSanctions(env, { fetcher: fetcherFor(BASE, CONS, { down: true }) });
  await X.refreshSanctions(env, { fetcher: fetcherFor(BASE, CONS, { down: true }) });
  const mails = devOutbox.slice(before).filter((m) => /sanctions list could not be refreshed/.test(m.subject));
  assert.equal(mails.length, 1);
  await creator(env, 'John Smith', 'SY');
  assert.equal((await X.screenCreator(env, 'u_maker', 'admin')).status, 'review');
});

test('bootstrap: until a first list is stored, one try an hour', async () => {
  const env = world();
  env.DB.sql.exec(`INSERT INTO sanctions_state (id, last_attempt_at) VALUES (1, ${Date.now() - 60000})`);
  assert.equal(await X.bootstrapSanctions(env), 'waiting');
  // an admin's Refresh now is taken by the next run, list or no list
  await X.requestSanctionsRefresh(env);
  env.DB.sql.exec("INSERT INTO sanctions_lists (version, hash, entries, names, source, fetched_at, current) VALUES ('v', 'h', 1, 1, 'x', 0, 1)");
  assert.equal(await X.bootstrapSanctions(env, { fetcher: fetcherFor() }), 'changed');
  assert.match(await X.bootstrapSanctions(env, { fetcher: fetcherFor() }), /^stored/, 'once');
});

// ---- withdrawals --------------------------------------------------------------------------------------------------------

test('a creator whose name and country match is held at bind, request and payout run until an admin clears it', async () => {
  const env = world(), wise = mockWise(true);
  await X.refreshSanctions(env, { fetcher: fetcherFor() });
  await creator(env, 'John Smith', 'SY');
  const before = devOutbox.length;
  await P.bindRecipient(env, S, 'u_maker', GB, wise);
  assert.equal(prof(env).sanctions_status, 'review', 'screened when the account is linked');
  assert.equal(devOutbox.slice(before).filter((m) => /sanctions review/.test(m.subject)).length, 1, 'the admins are told once');
  env.DB.sql.exec('UPDATE payout_profiles SET recipient_usable_at = 0');
  for (let i = 0; i < 15; i++) await sell(env);
  env.DB.sql.exec('UPDATE creator_ledger SET available_at = 0');
  await assert.rejects(P.requestPayout(env, S, 'u_maker', 10000, wise), (e) => e.code === 'sanctions_review' && !/sanction|OFAC/i.test(e.message));
  // screening again does not raise the same match twice
  await X.screenCreator(env, 'u_maker', 'payout');
  assert.equal(hits(env).filter((h) => h.status === 'open').length, 1);
  assert.equal(devOutbox.slice(before).filter((m) => /sanctions review/.test(m.subject)).length, 1);
  // an admin checks the other details and clears it: withdrawals go on, and the cleared match is not raised again
  const hit = hits(env)[0];
  await assert.rejects(X.reviewSanctionsHit(env, 'u_admin', hit.id, 'clear', ''), (e) => e.code === 'note_required');
  assert.equal(await X.reviewSanctionsHit(env, 'u_admin', hit.id, 'clear', 'different date of birth (1988), UK passport seen'), 'clear');
  const qd = await P.requestPayout(env, S, 'u_maker', 10000, wise);
  assert.equal((await X.screenCreator(env, 'u_maker', 'payout')).status, 'clear');
  await P.authorizePayout(env, 'u_maker', qd.id, wise, S);
  await P.runPayouts(env, S, wise);
  const after = env.DB.sql.prepare('SELECT status, hold_reason FROM payouts WHERE id = ?').get(qd.id);
  assert.notEqual(after.hold_reason, 'sanctions_review', JSON.stringify(after));
});

test('a match found after authorisation (a list update) holds the payout run without a deadline; confirmed stays held', async () => {
  const env = world(), wise = mockWise(true), S = { ...BASE_S, payout_countries: '' };
  await X.refreshSanctions(env, { fetcher: fetcherFor([{ id: 1, name: 'SOMEONE, Else', type: 'individual' }]) });
  await creator(env, 'Mohamed Ali', 'EG');
  await P.bindRecipient(env, S, 'u_maker', GB, wise);
  env.DB.sql.exec('UPDATE payout_profiles SET recipient_usable_at = 0');
  for (let i = 0; i < 15; i++) await sell(env);
  env.DB.sql.exec('UPDATE creator_ledger SET available_at = 0');
  const qd = await P.requestPayout(env, S, 'u_maker', 10000, wise);
  await P.authorizePayout(env, 'u_maker', qd.id, wise, S);
  // the daily refresh brings a new entry: every creator is screened again
  const r = await X.refreshSanctions(env, { fetcher: fetcherFor() });
  assert.equal(r.rescreened, 1);
  assert.equal(prof(env).sanctions_status, 'review');
  await P.runPayouts(env, S, wise);
  const po = env.DB.sql.prepare('SELECT status, hold_reason, action_due_at, wise_transfer_id FROM payouts WHERE id = ?').get(qd.id);
  assert.deepEqual([po.status, po.hold_reason, po.action_due_at, po.wise_transfer_id], ['held', 'sanctions_review', null, null]);
  await X.reviewSanctionsHit(env, 'u_admin', hits(env)[0].id, 'confirm', 'date of birth and passport match the entry');
  assert.equal(prof(env).sanctions_status, 'blocked');
  await P.runPayouts(env, S, wise);
  assert.equal(env.DB.sql.prepare('SELECT hold_reason FROM payouts WHERE id = ?').get(qd.id).hold_reason, 'sanctions_review');
});

test('a name-only match is recorded and never holds; a cleared match comes back only if the listed entry changes', async () => {
  const env = world(), wise = mockWise(true);
  await X.refreshSanctions(env, { fetcher: fetcherFor() });
  await creator(env, 'Wang Wei', 'GB');
  await P.bindRecipient(env, S, 'u_maker', GB, wise);
  assert.equal(prof(env).sanctions_status, 'clear');
  assert.deepEqual(hits(env).map((h) => [h.level, h.status]), [['logged', 'logged']]);
  assert.equal(await X.sanctionsHold(env, 'u_maker'), null);
  // the creator moves to China: the same listed name now matches a country, so it is raised
  env.DB.sql.exec("UPDATE payout_profiles SET country = 'CN' WHERE user_id = 'u_maker'");
  assert.equal(await X.sanctionsHold(env, 'u_maker'), 'sanctions_review');
  await X.reviewSanctionsHit(env, 'u_admin', hits(env)[0].id, 'clear', 'different person');
  assert.equal(await X.sanctionsHold(env, 'u_maker'), null, 'not raised again for the same entry');
  // OFAC updates the entry (another address country): a new match for review
  const changed = BASE.map((e) => (e.id === 103 ? { ...e, countries: ['China', 'Singapore'] } : e));
  await X.refreshSanctions(env, { fetcher: fetcherFor(changed) });
  assert.equal(prof(env).sanctions_status, 'review');
});

test('with no list stored, a live deployment holds withdrawals; a sandbox goes on', async () => {
  const live = world('https://api.wise.com'), sandbox = world();
  for (const env of [live, sandbox]) {
    env.DB.sql.exec(`INSERT INTO payout_profiles (user_id, legal_name, country, tax_form, currency, eligibility, identity_status, tax_status, submitted_at, updated_at) VALUES ('u_maker', 'Ann Example', 'GB', 'W-8BEN', 'GBP', 'approved', 'approved', 'approved', 0, 0)`);
  }
  assert.equal(await X.sanctionsHold(live, 'u_maker'), 'sanctions_list_unavailable');
  assert.equal(await X.sanctionsHold(sandbox, 'u_maker'), null);
});

// ---- trade.gov's Consolidated Screening List file ----------------------------------------------------------------------

const CSL_HEADER = '_id,source,entity_number,type,programs,name,title,addresses,federal_register_notice,start_date,end_date,standard_order,license_requirement,license_policy,call_sign,vessel_type,gross_tonnage,gross_registered_tonnage,vessel_flag,vessel_owner,remarks,source_list_url,alt_names,citizenships,dates_of_birth,nationalities,places_of_birth,source_information_url,ids';
const cq = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
function cslRow(o) {
  const cols = CSL_HEADER.split(',');
  return cols.map((c) => cq(o[c] ?? '')).join(',');
}
const SDN_SRC = 'Specially Designated Nationals (SDN) - Treasury Department', NS_SRC = 'Non-SDN Menu-Based Sanctions List (NS-MBS List) - Treasury Department';
const EL_SRC = 'Entity List (EL) - Bureau of Industry and Security', DPL_SRC = 'Denied Persons List (DPL) - Bureau of Industry and Security';
function cslFile(extra = [], filler = 3100, commerce = true) {
  const rows = [
    { _id: 'a1', source: SDN_SRC, entity_number: '101', type: 'Individual', programs: 'SDGT; SYRIA', name: 'SMITH, John', addresses: 'Street 1, Damascus, , SY', alt_names: 'SMYTHE, John', citizenships: 'SY', remarks: 'DOB 1970' },
    { _id: 'a2', source: SDN_SRC, entity_number: '103', type: 'Individual', name: 'WANG, Wei', addresses: 'Beijing, CN', nationalities: 'CN' },
    { _id: 'a3', source: SDN_SRC, entity_number: '109', type: 'Vessel', name: 'SEA STAR' },
    { _id: 'b1', source: EL_SRC, entity_number: '', type: '', name: 'Shenzhen Example Photonics Technology Co., Ltd.', addresses: 'No. 8 Road, Nanshan District, Shenzhen, Guangdong, CN' },
    { _id: 'b2', source: DPL_SRC, entity_number: '', type: '', name: 'CHEN, Minghua', addresses: 'Room 5, Futian, Shenzhen, CN' },
    { _id: 'b3', source: 'Unverified List (UVL) - Bureau of Industry and Security', entity_number: '', type: '', name: 'EXPORT ONLY CO, "BIG" LTD', addresses: 'Somewhere, RU' },
    ...extra,
  ];
  for (let i = 0; i < filler; i++) rows.push({ _id: 'f' + i, source: SDN_SRC, entity_number: String(900000 + i), type: 'Individual', name: `QZXFILLER${i}, Person` });
  for (let i = 0; i < 60; i++) rows.push({ _id: 'n' + i, source: NS_SRC, entity_number: String(800000 + i), type: 'Entity', name: `QZXNONSDN${i} BANK` });
  if (commerce) {
    for (let i = 0; i < 600; i++) rows.push({ _id: 'e' + i, source: EL_SRC, type: '', name: `QZXENTITY${i} TRADING LTD`, addresses: 'Somewhere, CN' });
    for (let i = 0; i < 120; i++) rows.push({ _id: 'd' + i, source: DPL_SRC, type: '', name: `QZXDENIED${i}, Person`, addresses: 'Somewhere, US' });
  }
  return [CSL_HEADER, ...rows.map(cslRow)].join('\n') + '\n';
}
function cslFetcher(text, chunk = 777) {
  const calls = [];
  const f = async (url) => {
    calls.push(url);
    if (url !== X.CSL_URL) return { ok: false, status: 404, text: async () => '' };
    const bytes = new TextEncoder().encode(text);
    const body = new ReadableStream({ start(c) { for (let i = 0; i < bytes.length; i += chunk) c.enqueue(bytes.slice(i, i + chunk)); c.close(); } });
    return { ok: true, status: 200, text: async () => text, body };
  };
  f.calls = calls;
  return f;
}

test('the CSL file: read as a stream in pieces, the Treasury\'s and Commerce (Entity List, Denied Persons List) entries kept, aliases, codes and names of countries', async () => {
  const env = world(), f = cslFetcher(cslFile());
  const r = await X.refreshSanctions(env, { fetcher: f });
  assert.equal(r.result, 'changed');
  assert.deepEqual(f.calls, [X.CSL_URL], 'OFAC is not asked when trade.gov answers');
  assert.equal((await X.sanctionsState(env)).list.source, 'csl');
  const row = (n) => env.DB.sql.prepare('SELECT uid, list, etype, countries, primary_name, programs FROM sanctions_names WHERE name = ?').get(n);
  assert.deepEqual({ ...row('SMYTHE, John') }, { uid: 'SDN:101', list: 'SDN', etype: 'individual', countries: 'SY', primary_name: 'SMITH, John', programs: 'SDGT, SYRIA' });
  assert.equal(row('WANG, Wei').countries, 'CN');
  assert.equal(row('SEA STAR'), undefined, 'vessels left out');
  assert.equal(row('EXPORT ONLY CO, "BIG" LTD'), undefined, 'other export-control lists left out');
  assert.deepEqual({ ...row('Shenzhen Example Photonics Technology Co., Ltd.') }, { uid: 'EL:b1', list: 'EL', etype: 'any', countries: 'CN', primary_name: 'Shenzhen Example Photonics Technology Co., Ltd.', programs: '' });
  assert.equal(row('CHEN, Minghua').list, 'DPL');
  assert.equal(row('QZXNONSDN1 BANK').list, 'CONS');
  // the same file again: unchanged; a broken (short) file: refused, OFAC tried, the stored list kept
  assert.equal((await X.refreshSanctions(env, { fetcher: cslFetcher(cslFile()) })).result, 'unchanged');
  const short = await X.refreshSanctions(env, { fetcher: cslFetcher(cslFile([], 10)) });
  assert.equal(short.result, 'failed');
  assert.match(short.error, /csl: the download looks incomplete.*ofac:/);
  assert.equal((await X.sanctionsState(env)).list.version, r.version);
  // screening works the same on this source
  await creator(env, 'John Smythe', 'SY');
  assert.equal((await X.screenCreator(env, 'u_maker', 'admin')).status, 'review');
});

test('Commerce lists: same rule as OFAC (close name and a matching country hold; name only is recorded); a file without them is refused', async () => {
  const env = world();
  await X.refreshSanctions(env, { fetcher: cslFetcher(cslFile()) });
  // a Denied Persons entry that does not say person or organisation is screened against an individual creator too
  await creator(env, 'Minghua Chen', 'GB');
  const logged = await X.screenCreator(env, 'u_maker', 'admin');
  assert.equal(logged.status, 'clear', 'another country: recorded only');
  assert.ok(logged.matches.some((m) => m.name.list === 'DPL' && m.level === 'logged'));
  env.DB.sql.exec("UPDATE payout_profiles SET country = 'CN' WHERE user_id = 'u_maker'");
  assert.equal((await X.screenCreator(env, 'u_maker', 'admin')).status, 'review');
  // BIS Entity List entries parsed with etype 'any' still screen against individual creators (and entity-typed SDN entries do not)
  env.DB.sql.exec("UPDATE payout_profiles SET legal_name = 'Shenzhen Example Photonics Technology Limited', sanctions_status = 'unscreened' WHERE user_id = 'u_maker'");
  env.DB.sql.exec('DELETE FROM sanctions_hits');
  const el = await X.screenCreator(env, 'u_maker', 'admin');
  assert.equal(el.status, 'review');
  assert.ok(el.matches.some((m) => m.name.list === 'EL'));
  // creators are always screened with etype: 'individual' (an entity-only CONS entry does not hit an individual creator)
  env.DB.sql.exec("UPDATE payout_profiles SET legal_name = 'QZXNONSDN1 BANK', country = 'GB', sanctions_status = 'unscreened' WHERE user_id = 'u_maker'");
  env.DB.sql.exec('DELETE FROM sanctions_hits');
  const cons = await X.screenCreator(env, 'u_maker', 'admin');
  assert.equal(cons.status, 'clear');
  assert.equal(cons.matches.length, 0, 'creators are always screened as individuals, never entity');
  // common Chinese names elsewhere on the lists do not hold anyone
  env.DB.sql.exec("UPDATE payout_profiles SET legal_name = 'Wei Chen', country = 'CN', sanctions_status = 'unscreened' WHERE user_id = 'u_maker'");
  env.DB.sql.exec('DELETE FROM sanctions_hits');
  assert.equal((await X.screenCreator(env, 'u_maker', 'admin')).status, 'clear');
  // a CSL file that lost its Commerce lists is not stored (OFAC's files, the fallback, are tried)
  const lost = await X.refreshSanctions(env, { fetcher: cslFetcher(cslFile([], 3100, false)) });
  assert.equal(lost.result, 'failed');
  assert.match(lost.error, /looks incomplete \(1 Entity List and 1 Denied Persons List/);
});

test('the CSV reader gives the same rows whatever the pieces', () => {
  const text = 'a,"b, ""c""",d\r\n"x\ny",2,3\r\n\u001a';
  const whole = core.parseCsv(text);
  for (const size of [1, 2, 3, 5, 8]) {
    const r = new core.CsvReader(), rows = [];
    for (let i = 0; i < text.length; i += size) rows.push(...r.push(text.slice(i, i + size)));
    rows.push(...r.finish());
    assert.deepEqual(rows, whole, `pieces of ${size}`);
  }
  assert.deepEqual(whole, [['a', 'b, "c"', 'd'], ['x\ny', '2', '3']]);
});

test('individual-only aiNameMatch prompt omits company/corporate suffixes and entity_type', async () => {
  let seenSystem = '';
  let seenPayload = '';
  const env = {
    ...world(),
    DEPLOY_DRIVER: '',
    AI: {
      run: async (_model, input) => {
        seenSystem = input.messages.find((m) => m.role === 'system')?.content || '';
        seenPayload = input.messages.find((m) => m.role === 'user')?.content || '';
        return { response: '{"verdict":"match","reason":"same person"}' };
      },
    },
  };
  const r = await X.aiNameMatch(env, { legalName: 'ZHANG San', localName: '张三', transliteratedName: 'Zhang San' });
  assert.equal(r?.verdict, 'match');
  assert.doesNotMatch(seenSystem, /or company|Ltd\.|有限公司|株式会社/i);
  assert.doesNotMatch(seenPayload, /entity_type/);
});


// PR-1B D2 screening & identity hardening tests:
// - checkProfile Latin-only legal_name across EUR/USD/GBP/CNY
// - transliterateToLatin + Workers AI name_match + screenCreator + applyRecipient (CJK, Hangul, Kana, Cyrillic, Arabic, untestable)
// - OFAC/BIS name + country double-hit on transliterated name & doc_country -> held + notifyAdmins
// - AI 'mismatch' or untestable script -> held + notifyAdmins; tier2_status never mutated by screenCreator
// - listTooOld never blanket-blocks clean screened creators after MAX_LIST_AGE_DAYS
// - CSL 5xx + OFAC fallback preserves existing EL/DPL rows
// - rescreenAll cursor pagination completes across >300 creators
// - identity.ts: !docName -> nameMatch = 0 + 'review'; decideCheck(false) -> identity_status = 'rejected'; blocklist_retries + drainBlocklistRetries
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);

const core = await import('../src/sanctions-core.ts');
const Sx = await import('../src/sanctions.ts');
const P = await import('../src/payouts.ts');
const I = await import('../src/identity.ts');
const { SETTING_DEFS } = await import('../src/settings.ts');

const DEFAULTS = Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v]));
const S = { ...DEFAULTS, payouts_enabled: true, payout_alipay_enabled: true, payout_countries: '', payout_recipient_currencies: '' };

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
  const batch = async (list) => {
    sql.exec('BEGIN');
    try { const out = []; for (const s of list) out.push(await s.run()); sql.exec('COMMIT'); return out; }
    catch (e) { sql.exec('ROLLBACK'); throw e; }
  };
  return { prepare: (q) => stmt(q), batch, sql };
}

function world(opts = {}) {
  const DB = d1();
  const sent = [];
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u1', 'u1@studio.test', 'Creator', '', 'user', 'active', 0), ('adm', 'adm@hearthcade.test', 'Admin', '', 'admin', 'active', 0)");
  const EMAIL = { send: async (m) => { sent.push(m); return { messageId: 'm_' + sent.length }; } };
  const aiCalls = [];
  const AI = opts.ai === false ? undefined : {
    run: async (model, input) => {
      aiCalls.push({ model, input });
      if (opts.aiHandler) return opts.aiHandler(model, input);
      return { response: JSON.stringify({ verdict: opts.verdict || 'match', reason: opts.reason || 'matches transliteration' }) };
    },
  };
  return {
    DB,
    EMAIL,
    sent,
    aiCalls,
    AI,
    PUBLIC_ORIGIN: 'https://hearthcade.test',
    WISE_API_BASE: 'mock',
    STRIPE_SECRET_KEY: 'sk_test_x',
    DIDIT_API_KEY: 'didit_test',
    DIDIT_WORKFLOW_ID: 'wf_test',
    IDENTITY_REF_KEY: 'idref_test_key',
    DIDIT_WEBHOOK_SECRET: 'whsec_test',
    ...opts.env,
  };
}

const q = (v) => (v == null ? '-0- ' : `"${v}"`);
function ofacFiles(entries, filler = 3100) {
  const all = [...entries];
  for (let i = 0; i < filler; i++) all.push({ id: 900000 + i, name: `QZXFILLER${i}, Person`, type: 'individual', program: 'SDGT', remarks: null, countries: [] });
  const prim = all.map((e) => [e.id, q(e.name), e.type === 'entity' ? '-0- ' : q(e.type), q(e.program || 'SDGT'), '-0- ', '-0- ', '-0- ', '-0- ', '-0- ', '-0- ', '-0- ', q(e.remarks)].join(',')).join('\r\n') + '\r\n\u001a';
  let k = 1;
  const alt = all.flatMap((e) => (e.aliases || []).map((a) => [e.id, k++, q('aka'), q(a), '-0- '].join(','))).join('\r\n');
  const add = all.flatMap((e) => (e.countries || []).map((c) => [e.id, k++, '-0- ', q('Somewhere'), q(c), '-0- '].join(','))).join('\r\n');
  return { prim, alt, add };
}

function ofacFetcher(sdnEntries = [], consEntries = [{ id: 501, name: 'KOVACS, Anna', type: 'individual', remarks: 'nationality Hungary.', countries: [] }]) {
  const sdn = ofacFiles(sdnEntries, 3100), cons = ofacFiles(consEntries, 60);
  const map = { 'SDN.CSV': sdn.prim, 'ALT.CSV': sdn.alt, 'ADD.CSV': sdn.add, 'CONS_PRIM.CSV': cons.prim, 'CONS_ALT.CSV': cons.alt, 'CONS_ADD.CSV': cons.add };
  return async (url) => {
    const name = url.split('/exports/')[1];
    return name && name in map ? { ok: true, status: 200, text: async () => map[name] } : { ok: false, status: 503, text: async () => 'Down' };
  };
}

function cslCsv({ sdn = [], el = [], dpl = [] } = {}) {
  const header = 'source,entity_number,type,name,alt_names,addresses,citizenships,nationalities,places_of_birth,remarks,programs';
  const rows = [header];
  const row = (src, id, type, name, country = '', prog = 'PROG') =>
    [src, id, type, `"${name}"`, '""', country ? `"1 Main St, ${country}"` : '""', '""', '""', '""', '""', prog].join(',');
  for (const e of sdn) rows.push(row('Specially Designated Nationals (SDN) - Treasury Department', e.id, e.type || 'Individual', e.name, e.country || '', e.program || 'SDGT'));
  for (let i = 0; i < 3050; i++) rows.push(row('Specially Designated Nationals (SDN) - Treasury Department', `S${i}`, 'Individual', `FILLERSDN${i}, Person`));
  for (let i = 0; i < 60; i++) rows.push(row('Consolidated Sanctions List - Treasury Department', `C${i}`, 'Individual', `FILLERCONS${i}, Person`));
  for (const e of el) rows.push(row('Entity List (EL) - Bureau of Industry and Security', e.id, e.type || 'Entity', e.name, e.country || '', 'EAR'));
  for (let i = 0; i < 510; i++) rows.push(row('Entity List (EL) - Bureau of Industry and Security', `E${i}`, 'Entity', `FILLEREL${i} Corp`));
  for (const e of dpl) rows.push(row('Denied Persons List (DPL) - Bureau of Industry and Security', e.id, e.type || 'Individual', e.name, e.country || '', 'DPL'));
  for (let i = 0; i < 110; i++) rows.push(row('Denied Persons List (DPL) - Bureau of Industry and Security', `D${i}`, 'Individual', `FILLERDPL${i}, Person`));
  return rows.join('\n');
}

async function seedCreator(env, userId = 'u1', { legal = 'San Zhang', country = 'GB', currency = 'GBP', tier2Status = 'pending', identityStatus = 'approved' } = {}) {
  await env.DB.prepare(
    `INSERT OR REPLACE INTO payout_profiles (user_id, legal_name, country, tax_form, currency, agreement_version, agreement_accepted_at, eligibility, eligibility_source, identity_status, tax_status, tier2_status, submitted_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, 'approved', 'review', ?, 'approved', ?, 1, 1)`
  ).bind(userId, legal, country, country === 'US' ? 'W-9' : 'W-8BEN', currency, P.AGREEMENT_VERSION, identityStatus, tier2Status).run();
}

test('checkProfile rejects non-Latin legal_name for EUR, USD, GBP, and CNY with 409 latin_legal_name', () => {
  const cases = [
    ['EUR', 'DE', 'W-8BEN', '张三'],
    ['USD', 'US', 'W-9', 'Иван Петров'],
    ['GBP', 'GB', 'W-8BEN', '김철수'],
    ['CNY', 'CN', 'W-8BEN', '张伟'],
    ['EUR', 'JP', 'W-8BEN', '田中太郎'],
    ['GBP', 'AE', 'W-8BEN', 'محمد علي'],
  ];
  for (const [currency, country, tax_form, legal_name] of cases) {
    assert.throws(
      () => P.checkProfile({ legal_name, country, tax_form, currency }, S),
      (e) => e.status === 409 && e.code === 'latin_legal_name',
      `expected 409 latin_legal_name for ${currency}/${legal_name}`,
    );
  }
  const ok = P.checkProfile({ legal_name: 'José Álvarez', country: 'ES', tax_form: 'W-8BEN', currency: 'EUR' }, S);
  assert.equal(ok.legal_name, 'José Álvarez');
});

test('transliterateToLatin handles CJK, Hangul, Kana, Cyrillic, Arabic, and marks rare/untranslatable scripts untestable', () => {
  const han = core.transliterateToLatin('张伟');
  assert.equal(han.testable, true);
  assert.equal(han.script, 'Han');
  assert.match(han.text.toLowerCase(), /zhang\s+wei/);

  const hangul = core.transliterateToLatin('김철수');
  assert.equal(hangul.testable, true);
  assert.equal(hangul.script, 'Hangul');
  assert.match(hangul.text.toLowerCase(), /gim\s+cheol\s+su/);

  const kana = core.transliterateToLatin('タナカ タロウ');
  assert.equal(kana.testable, true);
  assert.equal(kana.script, 'Kana');
  assert.match(kana.text.toLowerCase(), /tanaka\s+tarou/);

  const cyr = core.transliterateToLatin('Иван Петров');
  assert.equal(cyr.testable, true);
  assert.equal(cyr.script, 'Cyrillic');
  assert.equal(cyr.text, 'Ivan Petrov');

  const arb = core.transliterateToLatin('محمد علي');
  assert.equal(arb.testable, true);
  assert.equal(arb.script, 'Arabic');
  assert.match(arb.text.toLowerCase(), /mhmd\s+ali/);

  const rare = core.transliterateToLatin('अजय शर्मा');
  assert.equal(rare.testable, false);
});

test('non-Latin Wise resolved_name auto-passes via transliteration + Workers AI name_match and never mutates tier2_status', async () => {
  const locals = [
    ['San Zhang', '张三', 'CN', 'CNY'],
    ['Cheolsu Kim', '김철수', 'KR', 'KRW'],
    ['Taro Tanaka', 'たなか たろう', 'JP', 'JPY'],
    ['Ivan Petrov', 'Иван Петров', 'RS', 'EUR'],
    ['Mohamed Ali', 'محمد علي', 'AE', 'AED'],
  ];
  for (const [legal, resolved, country, currency] of locals) {
    const env = world({ verdict: 'match', reason: 'same person across script/order' });
    await Sx.refreshSanctions(env, { fetcher: ofacFetcher() });
    await seedCreator(env, 'u1', { legal, country, currency, tier2Status: 'approved' });
    // Pure verificationAction stays synchronous and marks non-Latin resolved name as 'review'
    const recType = currency === 'CNY' ? 'chinese_alipay' : 'local';
    const syncVerdict = P.verificationAction([{ type: 'NAME_MATCHING', outcome: 'SUCCESS', resolvedName: resolved, requiresAcceptance: false }], recType, legal);
    assert.equal(syncVerdict.status, 'review');

    const wise = {
      quote: async () => ({ id: 'q1' }),
      requirements: async () => [{ type: recType, fields: [{ key: 'acct' }] }],
      createRecipient: async () => ({
        id: 'rec_' + currency, currency, type: recType, country, accountHash: 'h_' + currency,
        verifications: [{ type: 'NAME_MATCHING', outcome: 'SUCCESS', resolvedName: resolved, requiresAcceptance: false }],
      }),
      transferRequirements: async () => [],
      deactivateRecipient: async () => {},
    };
    const prof = await P.bindRecipient(env, S, 'u1', { type: recType, details: { acct: '1234' } }, wise);
    assert.equal(prof.verification_status, 'passed', `${legal} / ${resolved} upgrades to passed`);
    assert.equal(prof.sanctions_status, 'clear');
    assert.equal(prof.name_check_status, 'matched');
    assert.ok(prof.transliterated_name);
    assert.equal(prof.tier2_status, 'approved', 'screenCreator & applyRecipient never mutate tier2_status');
    assert.ok(env.aiCalls.some((c) => c.input.messages?.[1]?.content?.includes(resolved)));
  }
});

test('OFAC/BIS name + country double-hit on transliterated name & doc_country holds creator and calls notifyAdmins', async () => {
  const env = world({ verdict: 'match' });
  await Sx.refreshSanctions(env, {
    fetcher: async (url) => url === Sx.CSL_URL
      ? { ok: true, status: 200, text: async () => cslCsv({ dpl: [{ id: 'DPL77', type: 'Individual', name: 'ZHANG, Wei', country: 'China' }] }) }
      : { ok: false, status: 404, text: async () => '' },
  });
  // Creator profile claims GB & different Latin name, while Didit doc_country is CHN (alpha-3 -> CN) and Wise/Didit local name is 张伟
  await seedCreator(env, 'u1', { legal: 'John Doe', country: 'GB', currency: 'GBP', tier2Status: 'approved' });
  await env.DB.prepare("UPDATE payout_profiles SET verification_resolved_name = '张伟' WHERE user_id = 'u1'").run();
  await env.DB.prepare("INSERT INTO identity_checks (session_id, user_id, status, doc_country, transliterated_doc_name, created_at, updated_at) VALUES ('sid_1', 'u1', 'approved', 'CHN', 'Zhang Wei', 10, 10)").run();

  const res = await Sx.screenCreator(env, 'u1', 'payout');
  assert.equal(res.status, 'review');
  const prof = await env.DB.prepare("SELECT sanctions_status, tier2_status FROM payout_profiles WHERE user_id = 'u1'").first();
  assert.equal(prof.sanctions_status, 'review');
  assert.equal(prof.tier2_status, 'approved', 'screenCreator never mutates tier2_status');
  const hit = await env.DB.prepare("SELECT list, level, status FROM sanctions_hits WHERE user_id = 'u1' AND status = 'open'").first();
  assert.equal(hit.list, 'DPL');
  assert.equal(hit.level, 'review');
  assert.ok(env.sent.some((m) => m.to === 'adm@hearthcade.test' && /sanctions review/i.test(m.subject)));
});

test('AI mismatch and untranslatable scripts hold payouts and notifyAdmins', async () => {
  // 1. AI mismatch
  const env1 = world({ verdict: 'mismatch', reason: 'completely different surname' });
  await Sx.refreshSanctions(env1, { fetcher: ofacFetcher() });
  await seedCreator(env1, 'u1', { legal: 'Alice Smith', country: 'CN', currency: 'GBP' });
  await env1.DB.prepare("UPDATE payout_profiles SET verification_resolved_name = '张伟' WHERE user_id = 'u1'").run();
  const r1 = await Sx.screenCreator(env1, 'u1', 'bind');
  assert.equal(r1.status, 'review');
  assert.equal(r1.nameCheckStatus, 'mismatch');
  assert.ok(env1.sent.some((m) => m.to === 'adm@hearthcade.test' && /mismatch/i.test(m.subject)));

  // 2. Untranslatable script (testable: false)
  const env2 = world();
  await Sx.refreshSanctions(env2, { fetcher: ofacFetcher() });
  await seedCreator(env2, 'u1', { legal: 'Ajay Sharma', country: 'IN', currency: 'GBP' });
  await env2.DB.prepare("UPDATE payout_profiles SET verification_resolved_name = 'अजय शर्मा' WHERE user_id = 'u1'").run();
  const r2 = await Sx.screenCreator(env2, 'u1', 'bind');
  assert.equal(r2.status, 'review');
  assert.equal(r2.nameCheckStatus, 'uncertain');
  assert.ok(env2.sent.some((m) => m.to === 'adm@hearthcade.test' && /untestable script/i.test(m.subject)));
});

test('listTooOld never blanket-blocks clean screened creators after MAX_LIST_AGE_DAYS', async () => {
  const env = world({ env: { WISE_API_BASE: 'https://api.wise.com' } });
  await Sx.refreshSanctions(env, { fetcher: ofacFetcher() });
  await seedCreator(env, 'u1', { legal: 'Alice Normal', country: 'GB', currency: 'GBP' });
  await Sx.screenCreator(env, 'u1', 'bind');
  // Age last_ok_at past MAX_LIST_AGE_DAYS
  // (bound, not passed to run(): this D1 stub ignores run's arguments, which left last_ok_at NULL here before)
  await env.DB.prepare('UPDATE sanctions_state SET last_ok_at = ? WHERE id = 1').bind(Date.now() - (Sx.MAX_LIST_AGE_DAYS + 2) * 86400000).run();
  assert.equal(await Sx.listTooOld(env), true);

  assert.equal(await Sx.sanctionsHold(env, 'u1', 'payout'), null, 'clean screened creator is not blanket-blocked');
  assert.equal(await Sx.sanctionsHoldOnRecord(env, 'u1'), null);
  assert.ok(env.sent.some((m) => m.to === 'adm@hearthcade.test' && /overdue/i.test(m.subject)));

  // Unscreened profile on record IS still held when list is unavailable/overdue
  await env.DB.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u2', 'u2@x.test', 'U2', '', 'user', 'active', 0)").run();
  await seedCreator(env, 'u2', { legal: 'New Unscreened', country: 'GB', currency: 'GBP' });
  assert.equal(await Sx.sanctionsHoldOnRecord(env, 'u2'), 'sanctions_list_unavailable');
});

test('a list past HARD_LIST_AGE_DAYS (2 x MAX_LIST_AGE_DAYS) holds every live withdrawal, clean creators too; a refresh lifts it', async () => {
  const env = world({ env: { WISE_API_BASE: 'https://api.wise.com' } });
  await Sx.refreshSanctions(env, { fetcher: ofacFetcher() });
  await seedCreator(env, 'u1', { legal: 'Alice Normal', country: 'GB', currency: 'GBP' });
  await Sx.screenCreator(env, 'u1', 'bind');
  assert.equal(Sx.HARD_LIST_AGE_DAYS, 2 * Sx.MAX_LIST_AGE_DAYS);
  const age = async (days) => env.DB.prepare('UPDATE sanctions_state SET last_ok_at = ? WHERE id = 1').bind(Date.now() - days * 86400000).run();
  // just under the hard cap: alert only
  await age(Sx.HARD_LIST_AGE_DAYS - 1);
  assert.equal(await Sx.sanctionsHold(env, 'u1', 'payout'), null);
  assert.equal(await Sx.sanctionsHoldOnRecord(env, 'u1'), null);
  // past it: a hold (not a cancel), in both functions
  await age(Sx.HARD_LIST_AGE_DAYS + 1);
  assert.equal(await Sx.sanctionsHold(env, 'u1', 'payout'), 'sanctions_list_unavailable');
  assert.equal(await Sx.sanctionsHoldOnRecord(env, 'u1'), 'sanctions_list_unavailable');
  // a sandbox deployment goes on
  const sb = world();
  await Sx.refreshSanctions(sb, { fetcher: ofacFetcher() });
  await seedCreator(sb, 'u1', { legal: 'Alice Normal', country: 'GB', currency: 'GBP' });
  await Sx.screenCreator(sb, 'u1', 'bind');
  await sb.DB.prepare('UPDATE sanctions_state SET last_ok_at = ? WHERE id = 1').bind(Date.now() - (Sx.HARD_LIST_AGE_DAYS + 1) * 86400000).run();
  assert.equal(await Sx.sanctionsHold(sb, 'u1', 'payout'), null);
  // a fresh list lifts the hold
  await age(0);
  assert.equal(await Sx.sanctionsHold(env, 'u1', 'payout'), null);
});

test('refreshSanctions preserves existing EL and DPL rows when CSL returns 5xx and OFAC fallback runs', async () => {
  const env = world();
  const r1 = await Sx.refreshSanctions(env, {
    fetcher: async (url) => url === Sx.CSL_URL
      ? { ok: true, status: 200, text: async () => cslCsv({ el: [{ id: 'EL99', name: 'BAD ENTITY CORP', country: 'IR' }], dpl: [{ id: 'DPL99', name: 'BAD, Person', country: 'SY' }] }) }
      : { ok: false, status: 404, text: async () => '' },
  });
  assert.equal(r1.result, 'changed');
  const beforeEl = env.DB.sql.prepare("SELECT COUNT(*) AS n FROM sanctions_names WHERE list IN ('EL', 'DPL')").get().n;
  assert.ok(beforeEl >= 620);

  // Now CSL returns 503 while OFAC fallback returns a new SDN/CONS list
  const ofac = ofacFetcher([{ id: 88, name: 'NEW, OfacPerson', type: 'individual', countries: ['Iran'] }]);
  const r2 = await Sx.refreshSanctions(env, {
    fetcher: async (url) => url === Sx.CSL_URL ? { ok: false, status: 503, text: async () => 'CSL 503' } : ofac(url),
  });
  assert.equal(r2.result, 'changed');
  const afterEl = env.DB.sql.prepare("SELECT COUNT(*) AS n FROM sanctions_names WHERE list IN ('EL', 'DPL')").get().n;
  assert.equal(afterEl, beforeEl, 'existing EL/DPL rows preserved on CSL 5xx');
  assert.ok(env.DB.sql.prepare("SELECT 1 FROM sanctions_names WHERE uid = 'EL:EL99'").get());
  assert.ok(env.DB.sql.prepare("SELECT 1 FROM sanctions_names WHERE uid = 'DPL:DPL99'").get());
});

test('rescreenAll cursor pagination completes across >300 creators', async () => {
  const env = world();
  await Sx.refreshSanctions(env, { fetcher: ofacFetcher() });
  const total = 305;
  for (let i = 0; i < total; i++) {
    const uid = `u_bulk_${String(i).padStart(3, '0')}`;
    env.DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES (?, ?, 'C', '', 'user', 'active', 0)").run(uid, `${uid}@x.test`);
    env.DB.sql.prepare(
      `INSERT INTO payout_profiles (user_id, legal_name, country, tax_form, currency, agreement_version, agreement_accepted_at, eligibility, eligibility_source, identity_status, tax_status, sanctions_version, submitted_at, updated_at)
       VALUES (?, ?, 'GB', 'W-8BEN', 'GBP', 'v1', 1, 'approved', 'review', 'approved', 'approved', 'old_ver', 1, ?)`
    ).run(uid, `Creator ${i}`, 1000 + (i % 5));
  }
  const pass1 = await Sx.rescreenAll(env, 300);
  assert.equal(pass1.rescreened, 300);
  assert.equal(pass1.hasMore, true);

  const pass2 = await Sx.rescreenAll(env, 300);
  assert.equal(pass2.rescreened, 5);
  assert.equal(pass2.hasMore, false);

  const unscreened = env.DB.sql.prepare("SELECT COUNT(*) AS n FROM payout_profiles WHERE user_id LIKE 'u_bulk_%' AND sanctions_version IS NOT ?").get(pass1.version).n;
  assert.equal(unscreened, 0);
});

test('identity.ts: !docName routes to review with nameMatch=0, decideCheck(false) rejects identity_status, blocklist_retries drains', async () => {
  const env = world({ verdict: 'match' });
  await seedCreator(env, 'u1', { legal: 'Jane Doe', country: 'GB', currency: 'GBP', tier2Status: 'none', identityStatus: 'pending' });
  const decisions = {};
  const blocklistFail = { fail: true };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes('/v3/session/') && u.endsWith('/decision/')) {
      const sid = u.split('/v3/session/')[1].split('/')[0];
      return new Response(JSON.stringify(decisions[sid]), { status: 200 });
    }
    if (u.endsWith('/v3/session/')) {
      return new Response(JSON.stringify({ session_id: '00000000-0000-4000-8000-000000000011', url: 'https://didit.test/s1' }), { status: 200 });
    }
    if (u.endsWith('/v3/blocklist/add/')) {
      if (blocklistFail.fail) return new Response('upstream down', { status: 502 });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return realFetch(url, init);
  };
  try {
    const s = await I.startCheck(env, 'u1');
    // Live approval missing full_name / first_name / last_name
    decisions[s.session_id] = {
      session_id: s.session_id, vendor_data: 'u1', status: 'Approved', environment: 'live',
      id_verifications: [{ document_number: 'P123456', issuing_state: 'GBR', document_type: 'passport' }],
    };
    const res = await I.refreshCheck(env, s.session_id);
    assert.equal(res.status, 'review');
    const chk = env.DB.sql.prepare('SELECT status, name_match, doc_country FROM identity_checks WHERE session_id = ?').get(s.session_id);
    assert.equal(chk.name_match, 0);
    assert.equal(chk.doc_country, 'GBR');

    // decideCheck(false) sets both identity_status and tier2_status to 'rejected'
    const dec = await I.decideCheck(env, 'adm', 'u1', s.session_id, false);
    assert.equal(dec.status, 'declined');
    const prof = env.DB.sql.prepare("SELECT identity_status, tier2_status FROM payout_profiles WHERE user_id = 'u1'").get();
    assert.equal(prof.identity_status, 'rejected');
    assert.equal(prof.tier2_status, 'rejected');

    // Non-Latin docName on Didit approval -> transliterated + AI matched -> approved
    const s2 = '00000000-0000-4000-8000-000000000022';
    await env.DB.prepare("INSERT INTO identity_checks (session_id, user_id, status, payee, created_at, updated_at) VALUES (?, 'u1', 'started', 'GB|Jane Doe', 1, 1)").bind(s2).run();
    decisions[s2] = {
      session_id: s2, vendor_data: 'u1', status: 'Approved', environment: 'live',
      id_verifications: [{ document_number: 'C987654', issuing_state: 'CHN', full_name: '张伟', document_type: 'passport' }],
    };
    await Sx.refreshSanctions(env, { fetcher: ofacFetcher() });
    const res2 = await I.refreshCheck(env, s2);
    assert.equal(res2.status, 'approved');
    const chk2 = env.DB.sql.prepare('SELECT transliterated_doc_name, doc_country, name_match FROM identity_checks WHERE session_id = ?').get(s2);
    assert.match(chk2.transliterated_doc_name.toLowerCase(), /zhang\s+wei/);
    assert.equal(chk2.doc_country, 'CHN');
    assert.equal(chk2.name_match, 1);

    // blocklistCreator queues blocklist_retries on failure and drainBlocklistRetries drains it when recovered
    const bl = await I.blocklistCreator(env, 'u1');
    assert.equal(bl, 0);
    const retryCount = env.DB.sql.prepare("SELECT COUNT(*) AS n FROM blocklist_retries WHERE user_id = 'u1'").get().n;
    assert.equal(retryCount, 1);
    assert.ok(env.sent.some((m) => m.to === 'adm@hearthcade.test' && /blocklist/i.test(m.subject)));

    env.DB.sql.exec('UPDATE blocklist_retries SET next_at = 0');
    blocklistFail.fail = false;
    const drained = await I.drainBlocklistRetries(env);
    assert.equal(drained, 1);
    assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM blocklist_retries WHERE user_id = 'u1'").get().n, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

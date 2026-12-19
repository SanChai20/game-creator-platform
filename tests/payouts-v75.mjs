// Payments v7.5 (docs/payments-gbp.md): payout account setup without stored bank data, Wise recipient verification mapped
// to an action (§7.1), fraud controls before chargebacks (§3.1), account takeover protection (§3.2), creator tax status
// (§3), the reserve floor with dispute exposure and the FIFO wait alert (§7). Real migrations, in-memory SQLite, the
// in-memory Wise (src/wise.ts mockWise).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);
const { recordPurchase, disputePurchase, cardLinkCheck, chargeRiskCheck, recordPaymentFailure } = await import('../src/earnings.ts');
const P = await import('../src/payouts.ts');
const { mockWise, wise: wiseClient, isBusinessAccountType, redact, nest, parseRequirements } = await import('../src/wise.ts');
const { SETTING_DEFS } = await import('../src/settings.ts');
const { devOutbox } = await import('../src/mail.ts');
const R = await import('../src/payout-record.ts');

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
const S = { ...DEFAULTS, payouts_enabled: true, payout_reserve_floor_set: true, payout_reserve_floor_cents: 100000, payout_first_review: false, new_creator_reserve_set: true };
const DAY = 86400000;

function world() {
  const DB = d1();
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_maker', 'm@studio.test', 'Maker', '', 'user', 'active', 0), ('u_admin', 'a@hc.test', 'Admin', '', 'admin', 'active', 0)");
  DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'Game', 'live', 1000, 0, 0)");
  return { DB, WISE_API_BASE: 'mock', STRIPE_SECRET_KEY: 'sk_test_x', DEV_MAIL: '1', DEPLOY_DRIVER: 'local' };
}
let n = 0;
// The single-fact holds as they were before the risk model (each mode setting can still be put back to hold; design D3).
const HOLD = { ...S, risk_mode_sale_same_network: 'hold', risk_mode_sale_same_domain: 'hold', risk_mode_sale_same_card: 'hold', risk_mode_sale_one_buyer: 'hold', risk_radar_hold: 'elevated', risk_buyer_cards_per_day: 3 };
let SALE = S;
const sell = (env, extra = {}, s = SALE) => {
  ++n;
  env.DB.sql.prepare("INSERT OR IGNORE INTO users (id, email, name, pw_hash, role, status, created_at) VALUES (?, ?, 'Buyer', '', 'user', 'active', 0)").run(extra.userId || 'u_b' + n, extra.email || 'b' + n + '@gmail.com');
  const { email, ...rest } = extra;
  return recordPurchase(env, s, { userId: 'u_b' + n, projectId: 'g1', ownerId: 'u_maker', title: 'Game', priceCents: 1000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_' + n, paymentIntent: 'pi_' + n, ...rest });
};
const clear = (env) => env.DB.sql.exec('UPDATE creator_ledger SET available_at = 0');
const prof = (env, u = 'u_maker') => env.DB.sql.prepare('SELECT * FROM payout_profiles WHERE user_id = ?').get(u);
/** Every value stored anywhere in the database, as one text. */
const dump = (env) => env.DB.sql.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(({ name }) => JSON.stringify(env.DB.sql.prepare(`SELECT * FROM "${name}"`).all())).join('\n');

async function fixture(env, currency = 'GBP', user = 'u_maker') {
  await P.seedFixtureCreator(env, 'admin', user);
  if (currency !== 'GBP') env.DB.sql.prepare('UPDATE payout_profiles SET currency = ? WHERE user_id = ?').run(currency, user);
}
const GB = { type: 'sort_code', details: { sortCode: '040004', accountNumber: '87654321' } };

// ---- §7.1 data rule and dynamic form --------------------------------------------------------------------------------

test('no full account identifier is stored or logged after creating, changing and failing recipients', async () => {
  const env = world(), wise = mockWise(true), logs = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  for (const k of Object.keys(orig)) console[k] = (...a) => { logs.push(a.map(String).join(' ')); };
  try {
    await fixture(env);
    const p1 = await P.bindRecipient(env, S, 'u_maker', GB, wise);
    assert.equal(p1.recipient_last4, '4321');
    assert.equal(p1.verification_status, 'passed');
    assert.match(p1.recipient_summary, /••4321$/);
    // a refused account: Wise's field errors come back, nothing is saved
    await assert.rejects(P.bindRecipient(env, S, 'u_maker', { type: 'sort_code', details: { sortCode: '12-34', accountNumber: '11112222' } }, wise), (e) => e.code === 'wise_fields' && e.fields.some((f) => f.path === 'sortCode') && !JSON.stringify(e.fields).includes('12-34'));
    assert.equal(prof(env).wise_recipient_id, p1.wise_recipient_id, 'nothing saved until Wise returns an id');
    // a change: a new recipient, the old one kept in history and deactivated at Wise
    const p2 = await P.bindRecipient(env, S, 'u_maker', { type: 'iban', details: { IBAN: 'GB29NWBK60161331926819' } }, wise);
    assert.notEqual(p2.wise_recipient_id, p1.wise_recipient_id);
    const hist = env.DB.sql.prepare('SELECT id, replaced_at, deactivated_at, last4 FROM payout_recipients ORDER BY created_at, id').all();
    assert.equal(hist.length, 2);
    assert.ok(hist.find((h) => h.id === p1.wise_recipient_id).replaced_at);
    assert.ok(hist.find((h) => h.id === p1.wise_recipient_id).deactivated_at);
    assert.equal(wise.recipients.get(p1.wise_recipient_id).active, false);
    assert.ok(p2.recipient_usable_at > Date.now() + 47 * 3600000, 'the change waits 48 hours');
  } finally { Object.assign(console, orig); }
  const all = dump(env) + '\n' + logs.join('\n');
  for (const secret of ['87654321', '040004', '11112222', 'GB29NWBK60161331926819', '60161331926819']) assert.ok(!all.includes(secret), `${secret} never stored or logged`);
});

test('the form follows Wise account requirements: a refreshing field adds fields, stale fields are never sent', async () => {
  const env = world(), wise = mockWise(true);
  await fixture(env, 'USD');
  env.DB.sql.exec("UPDATE payout_profiles SET legal_name = 'Ann Example' WHERE user_id = 'u_maker'");
  const first = await P.payoutRequirements(env, S, 'u_maker', null, wise);
  const aba = first.types.find((t) => t.type === 'aba');
  assert.ok(aba.fields.find((f) => f.key === 'address.country').refresh);
  assert.ok(!aba.fields.some((f) => f.key === 'address.state'));
  assert.ok(!aba.fields.some((f) => f.key === 'accountHolderName'), 'the holder is the legal payee name, filled by HearthCade');
  assert.equal(first.holder, 'Ann Example');
  // cached for the currency: the next form load does not ask Wise
  let asked = 0; const spy = { ...wise, requirements: (...a) => { asked++; return wise.requirements(...a); }, quote: (...a) => wise.quote(...a) };
  await P.payoutRequirements(env, S, 'u_maker', null, spy);
  assert.equal(asked, 0);
  const us = await P.payoutRequirements(env, S, 'u_maker', { type: 'aba', details: { 'address.country': 'US' } }, spy);
  assert.equal(asked, 1, 'a refresh always asks Wise');
  assert.ok(us.types.find((t) => t.type === 'aba').fields.some((f) => f.key === 'address.state'));
  // the creator switched back to GB: the state field disappeared, and its old value is not sent to Wise
  let sent = null; const spy2 = { ...wise, quote: (...a) => wise.quote(...a), requirements: (...a) => wise.requirements(...a), createRecipient: (a) => { sent = a; return wise.createRecipient(a); } };
  const p = await P.bindRecipient(env, S, 'u_maker', { type: 'aba', details: { abaCode: '026009593', accountNumber: '12345678', accountType: 'CHECKING', 'address.country': 'GB', 'address.state': 'CA', 'address.city': 'London', 'address.firstLine': '1 High St', 'address.postCode': 'N1 1AA' } }, spy2);
  assert.equal(sent.details['address.state'], undefined);
  assert.equal(sent.holder, 'Ann Example');
  assert.equal(p.verification_status, 'fallback', 'USD is not a route Wise verifies: the fallback check');
  assert.deepEqual(nest({ 'address.country': 'GB', 'address.city': 'L', x: '1' }), { address: { country: 'GB', city: 'L' }, x: '1' });
});

test('Wise requirements are parsed into fields; recipient messages are redacted', () => {
  const t = parseRequirements([{ type: 'iban', title: 'IBAN', fields: [{ name: 'Holder', group: [{ key: 'accountHolderName', type: 'text', required: true }] }, { name: 'IBAN', group: [{ key: 'IBAN', type: 'text', required: true, validationRegexp: '^[A-Z]{2}', refreshRequirementsOnChange: false }] }, { name: 'Country', group: [{ key: 'address.country', type: 'select', refreshRequirementsOnChange: true, valuesAllowed: [{ key: 'GB', name: 'UK' }] }] }] }]);
  assert.deepEqual(t[0].fields.map((f) => [f.key, f.required, f.refresh]), [['IBAN', true, false], ['address.country', false, true]]);
  assert.equal(t[0].fields[0].pattern, '^[A-Z]{2}');
  assert.equal(redact('Account 12345678 and sort 04-00-04, IBAN GB29 NWBK 6016 1331 9268 19, alipay a.b@c.cn'), 'Account [redacted] and sort [redacted], IBAN [redacted], alipay [redacted]');
  assert.equal(redact('within 2 days'), 'within 2 days');
});

test('each Wise verification result leads to its action', async () => {
  const A = (v, type = 'sort_code', name = 'Ann Example') => P.verificationAction(v, type, name).status;
  assert.equal(A([{ type: 'NAME_MATCHING', outcome: 'SUCCESS', resolvedName: 'ANN EXAMPLE' }]), 'passed');
  assert.equal(A([{ type: 'NAME_RESOLUTION', outcome: 'SUCCESS', resolvedName: 'Someone Else' }], 'japanese'), 'review', 'a resolved name that is not the payee is reviewed');
  assert.equal(A([{ type: 'NAME_MATCHING', outcome: 'PARTIAL_FAILURE', resolvedName: 'Ann B Example' }]), 'review');
  assert.equal(A([{ type: 'NAME_MATCHING', outcome: 'FAILURE' }]), 'blocked');
  assert.equal(A([{ type: 'NAME_MATCHING', outcome: 'COULD_NOT_CHECK' }]), 'retry');
  assert.equal(A([{ type: 'ACCOUNT_EXISTENCE', outcome: 'SUCCESS' }], 'chinese_alipay'), 'passed', 'Alipay id and name checked as a pair');
  assert.equal(A([{ type: 'ACCOUNT_EXISTENCE', outcome: 'SUCCESS' }], 'south_korean_paygate'), 'fallback', 'existence only');
  assert.equal(A([], 'swift_code'), 'fallback');
  assert.equal(A([], 'aba'), 'fallback');
  assert.ok(P.sameName('José  O\'Neil-Smith', 'jose oneil smith') === false && P.sameName('José O\'Neil', 'JOSE O NEIL'));

  // through binding: a mismatch blocks funding, a close match waits for review, COULD_NOT_CHECK retries then falls back
  const env = world(), wise = mockWise(true), s = { ...S, payout_verification_retries: 2 };
  await fixture(env);
  for (let i = 0; i < 12; i++) await sell(env);
  clear(env);
  wise.verify = { outcome: 'FAILURE' };
  await P.bindRecipient(env, s, 'u_maker', GB, wise);
  assert.equal(prof(env).verification_status, 'blocked');
  env.DB.sql.exec('UPDATE payout_profiles SET recipient_usable_at = 0');
  await assert.rejects(P.requestPayout(env, s, 'u_maker', 10000, wise), (e) => e.code === 'recipient_invalid');
  wise.verify = { outcome: 'PARTIAL_FAILURE', resolvedName: 'Sandbox T Creator' };
  await P.bindRecipient(env, s, 'u_maker', GB, wise);
  assert.equal(prof(env).verification_status, 'review');
  assert.equal(prof(env).verification_resolved_name, 'Sandbox T Creator');
  env.DB.sql.exec('UPDATE payout_profiles SET recipient_usable_at = 0');
  await assert.rejects(P.requestPayout(env, s, 'u_maker', 10000, wise), (e) => e.code === 'recipient_review');
  await P.recordChecks(env, 'u_admin', 'u_maker', { recipient: 'approve' });
  assert.equal(prof(env).verification_status, 'passed');
  wise.verify = { outcome: 'COULD_NOT_CHECK' };
  for (const want of ['retry', 'retry', 'fallback']) { await P.bindRecipient(env, s, 'u_maker', GB, wise); assert.equal(prof(env).verification_status, want); }
  env.DB.sql.exec('UPDATE payout_profiles SET recipient_usable_at = 0');
  // the fallback check: Tier 2 first, then the operator's review of the bank document
  await assert.rejects(P.recordChecks(env, 'u_admin', 'u_maker', { fallback_doc: true }), (e) => e.code === 'identity_check');
  await P.recordChecks(env, 'u_admin', 'u_maker', { tier2: { status: 'approved', ref: 'idv_1' } });
  await P.recordChecks(env, 'u_admin', 'u_maker', { fallback_doc: true });
  assert.equal(prof(env).verification_status, 'fallback_passed');
});

test('a fallback recipient: its first withdrawal waits for review; Alipay only when enabled', async () => {
  const env = world(), wise = mockWise(true);
  await fixture(env, 'USD');
  for (let i = 0; i < 15; i++) await sell(env);
  clear(env);
  await P.bindRecipient(env, S, 'u_maker', { type: 'swift_code', details: { swiftCode: 'CHASUS33', accountNumber: '000123456789', 'address.country': 'GB', 'address.city': 'L', 'address.firstLine': '1', 'address.postCode': 'N1' } }, wise);
  await P.recordChecks(env, 'u_admin', 'u_maker', { tier2: { status: 'approved' }, fallback_doc: true });
  env.DB.sql.exec('UPDATE payout_profiles SET recipient_usable_at = 0');
  const q = await P.requestPayout(env, S, 'u_maker', 10000, wise);
  await P.authorizePayout(env, 'u_maker', q.id, wise);
  await P.runPayouts(env, S, wise);
  assert.equal(env.DB.sql.prepare('SELECT hold_reason FROM payouts WHERE id = ?').get(q.id).hold_reason, 'first_payout_review');
  await P.recordChecks(env, 'u_admin', 'u_maker', { first_payout: true });
  await P.runPayouts(env, S, wise);
  assert.equal(env.DB.sql.prepare('SELECT status FROM payouts WHERE id = ?').get(q.id).status, 'funding');

  // CNY is closed in the launch default currency list (2026-12-12); with every currency open, Alipay still waits for its switch
  const env2 = world(), all = { ...S, payout_recipient_currencies: '' };
  await fixture(env2, 'CNY');
  const types = (await P.payoutRequirements(env2, all, 'u_maker', null, wise)).types;
  assert.equal(types.length, 0, 'Alipay is offered only once enabled');
  await assert.rejects(P.bindRecipient(env2, all, 'u_maker', { type: 'chinese_alipay', details: { accountNumber: 'a@b.cn' } }, wise), (e) => e.code === 'alipay_off');
  const on = { ...all, payout_alipay_enabled: true };
  // Alipay takes a mainland, Hong Kong or Macau individual named in Pinyin (Wise refuses Chinese characters)
  await assert.rejects(P.bindRecipient(env2, on, 'u_maker', { type: 'chinese_alipay', details: { accountNumber: 'a@b.cn' } }, wise), (e) => e.code === 'alipay_country');
  env2.DB.sql.exec("UPDATE payout_profiles SET country = 'CN', legal_name = '张三' WHERE user_id = 'u_maker'");
  await assert.rejects(P.bindRecipient(env2, on, 'u_maker', { type: 'chinese_alipay', details: { accountNumber: 'a@b.cn' } }, wise), (e) => e.code === 'alipay_pinyin_name');
  env2.DB.sql.exec("UPDATE payout_profiles SET legal_name = 'ZHANG San' WHERE user_id = 'u_maker'");
  assert.deepEqual((await P.payoutRequirements(env2, on, 'u_maker', null, wise)).types.map((x) => x.type), ['chinese_alipay'], 'only Alipay is offered for CNY (no WeChat Pay, no Hong Kong account)');
  const p = await P.bindRecipient(env2, on, 'u_maker', { type: 'chinese_alipay', details: { accountNumber: 'a@b.cn' } }, wise);
  assert.equal(p.verification_status, 'passed');
  assert.ok(!dump(env2).includes('a@b.cn'));
  // WeChat Pay is personal-sender only: never offered, refused if sent
  await assert.rejects(P.bindRecipient(env2, on, 'u_maker', { type: 'chinese_wechatpay', details: { accountNumber: '13800138000' } }, wise), (e) => e.code === 'payout_route_unsupported');
  // CNY goes to Alipay only (Wise also offers CNY to Hong Kong and mainland company accounts; untested, not offered)
  await assert.rejects(P.bindRecipient(env2, on, 'u_maker', { type: 'hongkong', details: { bankCode: '004', accountNumber: '231289112' } }, wise), (e) => e.code === 'payout_route_unsupported');
});

test('CNY payout details: mainland/HK/Macau resident, Pinyin name', () => {
  assert.throws(() => P.alipayPayee('GB', 'ZHANG San'), (e) => e.code === 'alipay_country');
  for (const n of ['张三', 'Zhang', 'ZHANG  ', 'Zhāng Sān', 'ZHANG 三']) assert.throws(() => P.alipayPayee('CN', n), (e) => e.code === 'alipay_pinyin_name', n);
  for (const [c, n] of [['CN', 'ZHANG San'], ['CN', 'OUYANG Xiao Ming'], ['HK', 'CHAN Tai Man'], ['MO', "LEI Ka-Wai"], ['CN', 'XI An'], ['CN', 'ZHANG Xiaoming'], ['CN', 'zhang xiaoming'], ['CN', 'LÜ Xiaoming']]) P.alipayPayee(c, n);
});

test('with Alipay on, Hong Kong and Macao residents can be paid in CNY only, mainland residents always', () => {
  const on = { payout_countries: 'GB', payout_alipay_enabled: true }, off = { payout_countries: 'GB', payout_alipay_enabled: false };
  assert.equal(P.payoutCountryOpen(on, 'CN'), true);
  assert.equal(P.payoutCountryOpen(on, 'HK', 'CNY'), true);
  assert.equal(P.payoutCountryOpen(on, 'MO', 'cny'), true);
  assert.equal(P.payoutCountryOpen(on, 'HK', 'HKD'), false);
  assert.equal(P.payoutCountryOpen(on, 'MO'), false);
  assert.equal(P.payoutCountryOpen(off, 'HK', 'CNY'), false);
  assert.equal(P.payoutCountryOpen({ payout_countries: 'GB, HK', payout_alipay_enabled: false }, 'HK', 'HKD'), true);
});

test('an Alipay withdrawal above 50,000 CNY is refused with the most that fits', async () => {
  const env = world(), wise = mockWise(true), on = { ...S, payout_recipient_currencies: '', payout_alipay_enabled: true };
  await fixture(env, 'CNY');
  env.DB.sql.exec("UPDATE payout_profiles SET country = 'CN', legal_name = 'ZHANG Xiaoming' WHERE user_id = 'u_maker'");
  await sell(env, { priceCents: 1000000 });
  clear(env);
  await P.bindRecipient(env, on, 'u_maker', { type: 'chinese_alipay', details: { accountNumber: '13800138000' } }, wise);
  await P.recordChecks(env, 'u_admin', 'u_maker', { tier2: { status: 'approved' }, first_payout: true });
  env.DB.sql.exec('UPDATE payout_profiles SET recipient_usable_at = 0');
  // the in-memory Wise converts at 9.1 CNY a pound: 6,000 pounds is 54,600 CNY
  await assert.rejects(P.requestPayout(env, on, 'u_maker', 600000, wise), (e) => e.code === 'alipay_over_limit' && /at most 50,000 CNY, about £54\d\d\.00 now/.test(e.message));
  const q = await P.requestPayout(env, on, 'u_maker', 500000, wise);
  assert.equal(q.status, 'quoted');
});

test('Alipay payouts stop at 300,000 CNY a year per payee, counting only money paid or on its way', async () => {
  const env = world(), wise = mockWise(true), on = { ...S, payout_recipient_currencies: '', payout_alipay_enabled: true };
  await fixture(env, 'CNY');
  env.DB.sql.exec("UPDATE payout_profiles SET country = 'CN', legal_name = 'ZHANG Xiaoming' WHERE user_id = 'u_maker'");
  await sell(env, { priceCents: 1000000 });
  clear(env);
  await P.bindRecipient(env, on, 'u_maker', { type: 'chinese_alipay', details: { accountNumber: '13800138000' } }, wise);
  await P.recordChecks(env, 'u_admin', 'u_maker', { tier2: { status: 'approved' }, first_payout: true });
  env.DB.sql.exec('UPDATE payout_profiles SET recipient_usable_at = 0');
  const rec = env.DB.sql.prepare("SELECT wise_recipient_id AS r FROM payout_profiles WHERE user_id = 'u_maker'").get().r;
  const t = Date.now(), add = (id, status, fen, at = t, user = 'u_maker', r = rec, sentAt = null) => env.DB.sql.exec(`INSERT INTO payouts (id, user_id, amount_pence, net_pence, status, recipient_id, target_currency, target_estimate, target_sent, requested_at, sent_at, updated_at)
      VALUES ('${id}', '${user}', 1, 1, '${status}', '${r}', 'CNY', ${fen}, ${status === 'delivered' ? fen : 'NULL'}, ${at}, ${sentAt ?? 'NULL'}, ${at})`);
  add('po_a', 'delivered', 20_000_000);           // 200,000 CNY received this year
  add('po_b', 'returned', 5_000_000);             // came back: not counted
  add('po_c', 'delivered', 5_000_000, t - 400 * 86400_000);   // last year: not counted
  add('po_o', 'delivered', 1_000_000, t, 'u_other');          // review 2026-12-15: another account, same Alipay payee: counted
  add('po_x', 'delivered', 9_000_000, t, 'u_other', 'r_someone_else');   // someone else's payee: not counted
  add('po_l', 'delivered', 6_000_000, t - 400 * 86400_000, 'u_maker', rec, t);   // asked for last year, sent this year: counted
  assert.equal(await P.alipayYearFen(env, rec, t), 27_000_000);
  // 4,000 pounds is 36,400 CNY: past the 30,000 left this year, refused with the most that fits (about 3,296 pounds)
  await assert.rejects(P.requestPayout(env, on, 'u_maker', 400000, wise), (e) => e.code === 'alipay_year_limit' && /300,000 CNY a year.*About £32\d\d\.00 is left/.test(e.message));
  const q = await P.requestPayout(env, on, 'u_maker', 300000, wise);
  assert.equal(q.status, 'quoted');
  // checked again right before the money goes: another withdrawal to the same payee went out after the quote
  await P.authorizePayout(env, 'u_maker', q.id, wise);
  add('po_late', 'sent', 2_000_000, t, 'u_other', rec, t);
  await P.runPayouts(env, on, wise);
  const row = env.DB.sql.prepare('SELECT status, note FROM payouts WHERE id = ?').get(q.id);
  assert.equal(row.status, 'canceled');
  assert.match(row.note, /300,000 CNY a year/);
});

test('a sent CNY withdrawal has a printable record naming both parties, the service, the period and the amount', async () => {
  const env = world();
  await fixture(env, 'CNY');
  env.DB.sql.exec("UPDATE payout_profiles SET country = 'CN', legal_name = 'ZHANG <b>Xiaoming</b>', agreement_accepted_at = 1765000000000");
  const add = (id, status, at) => env.DB.sql.exec(`INSERT INTO payouts (id, user_id, amount_pence, net_pence, status, recipient_id, target_currency, target_estimate, target_sent, requested_at, sent_at, updated_at)
      VALUES ('${id}', 'u_maker', 100000, 100000, '${status}', 'r', 'CNY', 910000, 910000, ${at}, ${at}, ${at})`);
  add('po_one', 'delivered', 1765500000000); add('po_two', 'sent', 1765900000000); add('po_wait', 'authorized', 1766000000000);
  const html = await R.payoutRecordHtml(env, 'u_maker', 'po_two');
  for (const want of ['Horylo LLC', 'ZHANG &lt;b&gt;Xiaoming&lt;/b&gt; (CN)', 'software development services', '软件开发服务报酬', 'section 6', 'CNY 9100.00', '£1000.00', '2025-12-12 – 2025-12-16'])
    assert.ok(html.includes(want), want);
  assert.ok(!html.includes('<b>Xiaoming'), 'the name is escaped');
  // the first one's period starts at the agreement's acceptance
  assert.ok((await R.payoutRecordHtml(env, 'u_maker', 'po_one')).includes('2025-12-06 – 2025-12-12'));
  // nothing for a withdrawal not sent yet, or someone else's
  await assert.rejects(R.payoutRecordHtml(env, 'u_maker', 'po_wait'), (e) => e.code === 'not_found');
  await assert.rejects(R.payoutRecordHtml(env, 'u_other', 'po_two'), (e) => e.code === 'not_found');
});

test('allowed recipient currencies limit routes', async () => {
  const env = world(), wise = mockWise(true), s = { ...S, payout_recipient_currencies: 'GBP, EUR' };
  assert.equal(P.currencyAllowed(s, 'eur'), true);
  assert.equal(P.currencyAllowed(s, 'USD'), false);
  assert.equal(P.currencyAllowed(S, 'USD'), true, 'empty allows every route');
  await fixture(env, 'USD');
  await assert.rejects(P.payoutRequirements(env, s, 'u_maker', null, wise), (e) => e.code === 'payout_currency_closed');
  await assert.rejects(P.setProfile(env, 'u_maker', { legal_name: 'Ann', country: 'GB', tax_form: 'W-8BEN', currency: 'USD', confirm: true, accept: true }, s), (e) => e.code === 'payout_currency_closed');
});

// ---- §3.1 fraud controls ---------------------------------------------------------------------------------------------

test('first-payout review: the first live withdrawal waits for the owner; later ones do not', async () => {
  const env = world(), wise = mockWise(true), s = { ...S, payout_first_review: true };
  await fixture(env);
  await P.bindRecipient(env, s, 'u_maker', GB, wise);
  env.DB.sql.exec('UPDATE payout_profiles SET recipient_usable_at = 0');
  for (let i = 0; i < 30; i++) await sell(env);
  clear(env);
  const q = await P.requestPayout(env, s, 'u_maker', 10000, wise);
  await P.authorizePayout(env, 'u_maker', q.id, wise);
  await P.runPayouts(env, s, wise);
  const row = env.DB.sql.prepare('SELECT status, hold_reason, action_due_at FROM payouts WHERE id = ?').get(q.id);
  assert.deepEqual([row.status, row.hold_reason, row.action_due_at], ['held', 'first_payout_review', null], 'an owner step: no creator deadline');
  await P.recordChecks(env, 'u_admin', 'u_maker', { first_payout: true });
  await P.runPayouts(env, s, wise);
  const t = env.DB.sql.prepare('SELECT wise_transfer_id FROM payouts WHERE id = ?').get(q.id).wise_transfer_id;
  wise.simulate(t, 'outgoing_payment_sent');
  await P.runPayouts(env, s, wise);
  const q2 = await P.requestPayout(env, s, 'u_maker', 10000, wise);
  await P.authorizePayout(env, 'u_maker', q2.id, wise);
  await P.runPayouts(env, s, wise);
  assert.equal(env.DB.sql.prepare('SELECT status FROM payouts WHERE id = ?').get(q2.id).status, 'funding');
});

test('in hold mode: buyer–creator links hold a sale\'s earnings until an admin releases them', async () => {
  SALE = HOLD;
  const env = world(), s = HOLD;
  const held = () => env.DB.sql.prepare('SELECT id, risk_hold FROM purchases WHERE risk_hold IS NOT NULL').all();
  await sell(env, { userId: 'u_maker' }, s);                                     // the creator's own account
  await sell(env, { email: 'x@studio.test' }, s);                                // a private domain shared with the creator
  await sell(env, { email: 'y@gmail.com' }, s);                                  // a public mail domain is no link
  assert.deepEqual(held().map((h) => h.risk_hold), ['buyer is the creator', 'buyer and creator share an email domain']);
  // a held sale stays out of the available balance past its review period, until released
  clear(env);
  const before = (await P.balanceOf(env, 'u_maker')).available;
  const h = held()[0];
  assert.equal(await P.releaseRiskHold(env, 'game', h.id, 'checked: a test purchase by the creator'), true);
  assert.equal((await P.balanceOf(env, 'u_maker')).available, before + 850);
  assert.equal(await P.releaseRiskHold(env, 'game', h.id, 'again'), false);
  SALE = S;
});

test('in hold mode: the same network or card as the creator holds the sale', async () => {
  SALE = HOLD;
  const env = world();
  env.DB.sql.exec(`INSERT INTO sessions (id, user_id, created_at, expires_at, ip_hash) VALUES ('s_maker', 'u_maker', ${Date.now() - DAY}, 9e15, 'iphash1')`);
  env.DB.sql.exec("INSERT INTO orders (id, user_id, kind, project_id, beneficiary_id, owner_id, currency, list_pence, amount_pence, commission_bps, fee_policy, platform_pence, creator_pence, created_at, buyer_ip_hash) VALUES ('ord_1', 'u_x', 'game', 'g1', 'u_x', 'u_maker', 'gbp', 1000, 1000, 1500, 'v7', 150, 850, 0, 'iphash1')");
  await sell(env, { userId: 'u_x', orderId: 'ord_1' });
  assert.equal(env.DB.sql.prepare("SELECT risk_hold FROM purchases WHERE user_id = 'u_x'").get().risk_hold, 'buyer and creator share a network or device');
  // the card: the creator once paid with the card a buyer now uses
  env.DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g7', 'u_other', 'g7', 'G7', 'live', 1000, 0, 0)");
  env.DB.sql.exec("INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, status, provider, provider_ref, created_at, card_fp) VALUES ('pur_mine', 'u_maker', 'g7', 'u_other', 1000, 150, 850, 'paid', 'stripe', 'cs_mine', 0, 'fp_card1')");
  await sell(env, { userId: 'u_y' });
  const id = env.DB.sql.prepare("SELECT id FROM purchases WHERE user_id = 'u_y'").get().id;
  assert.equal(await cardLinkCheck(env, 'game', id, 'fp_other', 'hold'), false);
  assert.equal(await cardLinkCheck(env, 'game', id, 'fp_card1', 'hold'), true);
  assert.equal(env.DB.sql.prepare('SELECT risk_hold FROM purchases WHERE id = ?').get(id).risk_hold, 'buyer and creator paid with the same card');
  SALE = S;
});

test('new creators: no withdrawals until the reserve is set; then a share of recent sales stays in reserve', async () => {
  const env = world(), wise = mockWise(true);
  await fixture(env);
  await P.bindRecipient(env, S, 'u_maker', GB, wise);
  env.DB.sql.exec('UPDATE payout_profiles SET recipient_usable_at = 0');
  for (let i = 0; i < 20; i++) await sell(env);
  clear(env);   // 20 × £8.50 = £170 available
  const unset = { ...S, new_creator_reserve_set: false };
  await assert.rejects(P.requestPayout(env, unset, 'u_maker', 10000, wise), (e) => e.code === 'new_creator_reserve_unset');
  const s = { ...S, new_creator_reserve_percent: 20, new_creator_reserve_days: 30 };
  const w = await P.withdrawable(env, s, 'u_maker');
  assert.deepEqual([w.balance.available, w.reserve, w.available], [17000, 3400, 13600]);
  await assert.rejects(P.requestPayout(env, s, 'u_maker', 13700, wise), (e) => e.code === 'payout_amount');
  const q = await P.requestPayout(env, s, 'u_maker', 11000, wise);
  await P.authorizePayout(env, 'u_maker', q.id, wise);
  await P.cancelPayout(env, 'u_maker', q.id);
  // past its period the reserve is released; past the new-creator window the creator is no longer new
  env.DB.sql.exec(`UPDATE creator_ledger SET created_at = ${Date.now() - 31 * DAY}`);
  assert.equal((await P.withdrawable(env, s, 'u_maker')).reserve, 0);
  env.DB.sql.exec(`UPDATE creator_ledger SET created_at = ${Date.now() - 100 * DAY}`);
  assert.equal((await P.newCreatorReserve(env, s, 'u_maker')).isNew, false);
  assert.ok((await P.requestPayout(env, s, 'u_maker', 15000, wise)).id);
});

test('a popular new creator is never held or capped for selling well', async () => {
  const env = world(), wise = mockWise(true);
  await fixture(env);
  await P.bindRecipient(env, S, 'u_maker', GB, wise);
  env.DB.sql.exec('UPDATE payout_profiles SET recipient_usable_at = 0');
  // 60 sales in a few minutes, each from a different buyer: a game going viral, not an anomaly
  for (let i = 0; i < 60; i++) await sell(env);
  assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM purchases WHERE risk_hold IS NOT NULL').get().n, 0);
  clear(env);
  // no per-period withdrawal cap: two withdrawals in a row, the second right after the first was sent
  const q = await P.requestPayout(env, S, 'u_maker', 20000, wise);
  await P.authorizePayout(env, 'u_maker', q.id, wise);
  await P.runPayouts(env, S, wise);
  wise.simulate(env.DB.sql.prepare('SELECT wise_transfer_id FROM payouts WHERE id = ?').get(q.id).wise_transfer_id, 'outgoing_payment_sent');
  await P.runPayouts(env, S, wise);
  assert.ok((await P.requestPayout(env, S, 'u_maker', 20000, wise)).id);
});

test('in hold mode: one buyer behind most of a creator\'s week holds only that buyer\'s sales', async () => {
  SALE = HOLD;
  const env = world();
  env.DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, created_at) VALUES ('u_gifter', 'g@gmail.com', 'G', '', 0)");
  for (let i = 0; i < 4; i++) await sell(env);                                   // four ordinary buyers
  for (let i = 0; i < 6; i++) await sell(env, { giftedBy: 'u_gifter' });          // six gifts paid by one account
  const rows = env.DB.sql.prepare('SELECT gifted_by, risk_hold FROM purchases ORDER BY created_at, id').all();
  assert.equal(rows.filter((r) => r.risk_hold).length, 6);
  assert.ok(rows.filter((r) => r.risk_hold).every((r) => r.gifted_by === 'u_gifter' && /one buyer paid for 6 of the creator's 10 sales/.test(r.risk_hold)));
  // the majority built up before the minimum was reached is found once later sales from others reach it
  const env3 = world();
  for (let i = 0; i < 6; i++) await sell(env3, { giftedBy: 'u_gifter' });
  for (let i = 0; i < 4; i++) await sell(env3);
  assert.equal(env3.DB.sql.prepare("SELECT COUNT(*) AS n FROM purchases WHERE risk_hold LIKE 'one buyer%' AND gifted_by = 'u_gifter'").get().n, 6);
  assert.equal(env3.DB.sql.prepare('SELECT COUNT(*) AS n FROM purchases WHERE risk_hold IS NOT NULL AND gifted_by IS NULL').get().n, 0);
  // below the minimum number of sales, a fan buying a few gifts is normal
  const env2 = world();
  for (let i = 0; i < 3; i++) await sell(env2, { giftedBy: 'u_fan' });
  assert.equal(env2.DB.sql.prepare('SELECT COUNT(*) AS n FROM purchases WHERE risk_hold IS NOT NULL').get().n, 0);
  SALE = S;
});

test('in hold mode: card testing: many cards or failed payments from one buyer hold only that buyer\'s sales', async () => {
  SALE = HOLD;
  const env = world();
  const order = (id, user) => env.DB.sql.exec(`INSERT INTO orders (id, user_id, kind, project_id, beneficiary_id, owner_id, currency, list_pence, amount_pence, commission_bps, fee_policy, platform_pence, creator_pence, created_at) VALUES ('${id}', '${user}', 'game', 'g1', '${user}', 'u_maker', 'gbp', 1000, 1000, 1500, 'v7', 150, 850, ${Date.now()})`);
  order('ord_t', 'u_tester'); order('ord_ok', 'u_ok');
  await sell(env, { userId: 'u_tester', orderId: 'ord_t' });
  await sell(env, { userId: 'u_ok', orderId: 'ord_ok' });
  // four declined attempts: not yet five
  for (let i = 0; i < 4; i++) assert.equal(await recordPaymentFailure(env, HOLD, { eventId: 'evt_' + i, paymentIntent: 'pi_f' + i, orderId: 'ord_t', code: 'card_declined' }), true);
  assert.equal(await recordPaymentFailure(env, HOLD, { eventId: 'evt_0', paymentIntent: 'pi_f0', orderId: 'ord_t' }), false, 'each attempt counts once');
  assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM purchases WHERE risk_hold IS NOT NULL').get().n, 0);
  await recordPaymentFailure(env, HOLD, { eventId: 'evt_9', paymentIntent: 'pi_f9', orderId: 'ord_t' });
  const held = env.DB.sql.prepare('SELECT user_id, risk_hold FROM purchases WHERE risk_hold IS NOT NULL').all();
  assert.deepEqual(held.map((h) => h.user_id), ['u_tester']);
  assert.match(held[0].risk_hold, /card testing: 5 failed card payments/);
  // three different cards from one buyer in a day, read from Stripe's charges
  const env2 = world();
  env2.DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g2', 'u_maker', 'g2', 'G2', 'live', 1000, 0, 0), ('g3', 'u_maker', 'g3', 'G3', 'live', 1000, 0, 0)");
  const ids = [];
  for (const g of ['g1', 'g2', 'g3']) { await recordPurchase(env2, HOLD, { userId: 'u_cards', projectId: g, ownerId: 'u_maker', title: g, priceCents: 1000, provider: 'stripe', providerRef: 'cs_' + g, paymentIntent: 'pi_' + g }); ids.push(env2.DB.sql.prepare('SELECT id FROM purchases WHERE project_id = ?').get(g).id); }
  assert.equal(await chargeRiskCheck(env2, HOLD, 'game', ids[0], { card: 'fp_1', riskLevel: 'normal' }), null);
  assert.equal(await chargeRiskCheck(env2, HOLD, 'game', ids[1], { card: 'fp_2', riskLevel: 'normal' }), null);
  assert.match(await chargeRiskCheck(env2, HOLD, 'game', ids[2], { card: 'fp_3', riskLevel: 'normal' }), /3 different cards/);
  assert.equal(env2.DB.sql.prepare('SELECT COUNT(*) AS n FROM purchases WHERE risk_hold LIKE \'card testing%\'').get().n, 3);
  // three cards 23 hours apart: no 24 hours hold three, so nothing is held, whatever order the charges are read in
  const env3 = world();
  env3.DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g2', 'u_maker', 'g2', 'G2', 'live', 1000, 0, 0), ('g3', 'u_maker', 'g3', 'G3', 'live', 1000, 0, 0)");
  const ids3 = [];
  for (const g of ['g1', 'g2', 'g3']) { await recordPurchase(env3, HOLD, { userId: 'u_slow', projectId: g, ownerId: 'u_maker', title: g, priceCents: 1000, provider: 'stripe', providerRef: 'cs3_' + g, paymentIntent: 'pi3_' + g }); ids3.push(env3.DB.sql.prepare('SELECT id FROM purchases WHERE project_id = ?').get(g).id); }
  ids3.forEach((id, i) => env3.DB.sql.prepare('UPDATE purchases SET created_at = ? WHERE id = ?').run(Date.now() - (2 - i) * 23 * 3600000, id));
  await chargeRiskCheck(env3, HOLD, 'game', ids3[0], { card: 'fp_a', riskLevel: 'normal' });
  await chargeRiskCheck(env3, HOLD, 'game', ids3[2], { card: 'fp_c', riskLevel: 'normal' });
  assert.equal(await chargeRiskCheck(env3, HOLD, 'game', ids3[1], { card: 'fp_b', riskLevel: 'normal' }), null);
  assert.equal(env3.DB.sql.prepare('SELECT COUNT(*) AS n FROM purchases WHERE risk_hold IS NOT NULL').get().n, 0);
  SALE = S;
});

test('in hold mode: Stripe Radar\'s rating holds a risky payment at the level the owner chose', async () => {
  SALE = HOLD;
  const env = world();
  for (let i = 0; i < 4; i++) await sell(env);
  const ids = env.DB.sql.prepare('SELECT id FROM purchases ORDER BY id').all().map((r) => r.id);
  assert.equal(await chargeRiskCheck(env, HOLD, 'game', ids[0], { riskLevel: 'normal', outcome: 'authorized' }), null);
  assert.equal(await chargeRiskCheck(env, HOLD, 'game', ids[1], { riskLevel: 'elevated', outcome: 'authorized' }), 'Stripe Radar rated the payment elevated risk');
  assert.equal(await chargeRiskCheck(env, { ...HOLD, risk_radar_hold: 'highest' }, 'game', ids[2], { riskLevel: 'elevated', outcome: 'authorized' }), null);
  assert.equal(await chargeRiskCheck(env, HOLD, 'game', ids[3], { riskLevel: 'normal', outcome: 'manual_review' }), 'Stripe Radar put the payment in manual review');
  assert.equal(await chargeRiskCheck(env, { ...HOLD, risk_radar_hold: 'off' }, 'game', ids[2], { riskLevel: 'highest' }), null);
  SALE = S;
});

test('by default (design D3) the single facts are flagged on the sale, not held; Radar elevated is flagged, highest holds', async () => {
  const env = world();
  env.DB.sql.exec(`INSERT INTO sessions (id, user_id, created_at, expires_at, ip_hash) VALUES ('s_maker', 'u_maker', ${Date.now() - DAY}, 9e15, 'iphash1')`);
  env.DB.sql.exec("INSERT INTO orders (id, user_id, kind, project_id, beneficiary_id, owner_id, currency, list_pence, amount_pence, commission_bps, fee_policy, platform_pence, creator_pence, created_at, buyer_ip_hash) VALUES ('ord_1', 'u_x', 'game', 'g1', 'u_x', 'u_maker', 'gbp', 1000, 1000, 1500, 'v7', 150, 850, 0, 'iphash1')");
  await sell(env, { userId: 'u_x', orderId: 'ord_1' });
  await sell(env, { email: 'x@studio.test' });
  const rows = env.DB.sql.prepare('SELECT id, risk_hold, risk_flags FROM purchases ORDER BY rowid').all();
  assert.deepEqual(rows.map((r) => [r.risk_hold, JSON.parse(r.risk_flags)]), [[null, ['same_network']], [null, ['same_domain']]]);
  assert.equal(await chargeRiskCheck(env, S, 'game', rows[0].id, { riskLevel: 'elevated', outcome: 'authorized' }), null);
  assert.equal(await chargeRiskCheck(env, S, 'game', rows[1].id, { riskLevel: 'highest', outcome: 'authorized' }), 'Stripe Radar rated the payment highest risk');
});

test('disputes no longer hold every new sale: the risk model looks at fraud-confirmed sales by card and payer (src/risk.ts)', async () => {
  const env = world();
  for (let i = 0; i < 10; i++) await sell(env);
  for (const pi of ['pi_' + (n - 9), 'pi_' + (n - 8), 'pi_' + (n - 3)]) await disputePurchase(env, pi, 'dp_' + pi);
  await sell(env);
  assert.equal(env.DB.sql.prepare('SELECT risk_hold FROM purchases WHERE payment_intent = ?').get('pi_' + n).risk_hold, null);
});

test('an old sign-in network no longer links a buyer to the creator', async () => {
  const env = world();
  env.DB.sql.exec(`INSERT INTO sessions (id, user_id, created_at, expires_at, ip_hash) VALUES ('s_old', 'u_maker', ${Date.now() - 200 * DAY}, 9e15, 'iphash2')`);
  env.DB.sql.exec(`INSERT INTO orders (id, user_id, kind, project_id, beneficiary_id, owner_id, currency, list_pence, amount_pence, commission_bps, fee_policy, platform_pence, creator_pence, created_at, buyer_ip_hash) VALUES ('ord_2', 'u_z', 'game', 'g1', 'u_z', 'u_maker', 'gbp', 1000, 1000, 1500, 'v7', 150, 850, 0, 'iphash2')`);
  await sell(env, { userId: 'u_z', orderId: 'ord_2' });
  assert.equal(env.DB.sql.prepare("SELECT risk_hold FROM purchases WHERE user_id = 'u_z'").get().risk_hold, null);
});

test('a build skill sale is risk checked too', async () => {
  const env = world();
  await recordPurchase(env, S, { userId: 'u_maker', projectId: 'g1', ownerId: 'u_maker', title: 'Game', priceCents: 1000, provider: 'stripe', providerRef: 'cs_skill', paymentIntent: 'pi_skill', item: 'skill' });
  assert.equal(env.DB.sql.prepare('SELECT risk_hold FROM skill_purchases').get().risk_hold, 'buyer is the creator');
});

// ---- §3.2 account takeover ------------------------------------------------------------------------------------------

test('withdrawals wait 48 hours after the sign-in email changes', async () => {
  const env = world(), wise = mockWise(true);
  await fixture(env);
  await P.bindRecipient(env, S, 'u_maker', GB, wise);
  env.DB.sql.exec('UPDATE payout_profiles SET recipient_usable_at = 0');
  for (let i = 0; i < 12; i++) await sell(env);
  clear(env);
  env.DB.sql.prepare("UPDATE users SET email_changed_at = ? WHERE id = 'u_maker'").run(Date.now() - 47 * 3600000);
  await assert.rejects(P.requestPayout(env, S, 'u_maker', 10000, wise), (e) => e.code === 'email_change_hold');
  env.DB.sql.prepare("UPDATE users SET email_changed_at = ? WHERE id = 'u_maker'").run(Date.now() - 49 * 3600000);
  assert.ok((await P.requestPayout(env, S, 'u_maker', 10000, wise)).id);
});

test('MFA: payout and email changes need a second factor used on this sign-in in the last ten minutes', async () => {
  const { requireMfa } = await import('../src/mfa.ts');
  const { markConfirmed } = await import('../src/email-auth.ts');
  const env = world();
  const token = 'tok_abc', id = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)))).map((b) => b.toString(16).padStart(2, '0')).join('');
  env.DB.sql.prepare("INSERT INTO sessions (id, user_id, created_at, expires_at, confirmed_at, method) VALUES (?, 'u_maker', ?, 9e15, ?, 'email')").run(id, Date.now(), Date.now());
  const user = { id: 'u_maker', totp_enabled_at: null };
  const c = { env, get: (k) => (k === 'user' ? user : k === 'site' ? 'main' : undefined), req: { raw: new Request('http://localhost/', { headers: { cookie: `gcp_session=${token}` } }) } };
  await assert.rejects(requireMfa(c), (e) => e.code === 'mfa_setup_required', 'no second factor on the account');
  env.DB.sql.exec("INSERT INTO passkeys (id, user_id, public_key, alg, name, created_at) VALUES ('pk1', 'u_maker', '{}', -7, 'Phone', 0)");
  await assert.rejects(requireMfa(c), (e) => e.code === 'mfa_required', 'an emailed code or a fresh email sign-in is not enough');
  await markConfirmed(env, id, Date.now());
  await assert.rejects(requireMfa(c), (e) => e.code === 'mfa_required');
  await markConfirmed(env, id, Date.now(), true);
  await requireMfa(c);
  await markConfirmed(env, id, Date.now() - 11 * 60000, true);
  await assert.rejects(requireMfa(c), (e) => e.code === 'mfa_required', 'older than ten minutes');
});

// ---- §3 tax --------------------------------------------------------------------------------------------------------

test('tax: a W-9 waits for TIN matching; a missing or mismatched TIN withholds 24% as tax; an expired W-8 blocks funding', async () => {
  assert.equal(new Date(P.w8ExpiresAt(Date.UTC(2026, 2, 1))).toISOString(), '2029-12-31T23:59:59.999Z');
  assert.equal(P.withholdingFor({ tax_form: 'W-9', tin_match: 'missing' }, 10000, S), 2400);
  assert.equal(P.withholdingFor({ tax_form: 'W-9', tin_match: 'matched' }, 10000, S), 0);
  assert.equal(P.withholdingFor({ tax_form: 'W-8BEN', tin_match: 'unchecked' }, 10000, S), 0);

  const env = world(), wise = mockWise(true);
  await P.setProfile(env, 'u_maker', { legal_name: 'Sandbox Test Creator', country: 'US', tax_form: 'W-9', currency: 'GBP', confirm: true, accept: true });
  await P.recordChecks(env, 'u_admin', 'u_maker', { tax: { form_ref: 'tb_123', signed_on: '2026-01-05' } });
  env.DB.sql.exec("INSERT INTO identity_checks (session_id, user_id, status, identity_ref, payee, created_at, updated_at, decided_at) VALUES ('sid_w9', 'u_maker', 'approved', 'idv:w9test', 'US|Sandbox Test Creator', 1, 1, 1)");
  env.DB.sql.exec("UPDATE payout_profiles SET identity_status = 'approved', tier2_status = 'approved', tier2_ref = 'idv:w9test', tier2_at = 1 WHERE user_id = 'u_maker'");
  await P.reviewProfile(env, 'u_admin', 'u_maker', { tax: 'approved' });
  await P.bindRecipient(env, S, 'u_maker', GB, wise);
  env.DB.sql.exec('UPDATE payout_profiles SET recipient_usable_at = 0');
  for (let i = 0; i < 15; i++) await sell(env);
  clear(env);
  await assert.rejects(P.requestPayout(env, S, 'u_maker', 10000, wise), (e) => e.code === 'tin_match_pending');
  await P.recordChecks(env, 'u_admin', 'u_maker', { tax: { form_ref: 'tb_123', signed_on: '2026-01-05', tin_match: 'missing' } });
  const q = await P.requestPayout(env, S, 'u_maker', 10000, wise);
  assert.deepEqual([q.withholding_pence, q.net_pence], [2400, 7600]);
  assert.equal(prof(env).tax_expires_at, null, 'a W-9 does not expire');
  await assert.rejects(P.recordChecks(env, 'u_admin', 'u_maker', { tax: { tin_match: 'bogus' } }), (e) => e.status === 400);

  const env2 = world();
  await fixture(env2);
  await P.bindRecipient(env2, S, 'u_maker', GB, wise);
  env2.DB.sql.exec('UPDATE payout_profiles SET recipient_usable_at = 0');
  for (let i = 0; i < 12; i++) await sell(env2);
  clear(env2);
  await P.recordChecks(env2, 'u_admin', 'u_maker', { tax: { signed_on: '2021-06-01' } });
  assert.equal(new Date(prof(env2).tax_expires_at).toISOString(), '2024-12-31T23:59:59.999Z');
  await assert.rejects(P.requestPayout(env2, S, 'u_maker', 10000, wise), (e) => e.code === 'tax_form_expired');
  await assert.rejects(P.recordChecks(env2, 'u_admin', 'u_maker', { tax: { tin_match: 'matched' } }), (e) => e.status === 400, 'TIN matching is for W-9');
});

test('a W-8 renewal is asked 90 days before it expires, once per form', async () => {
  const env = world();
  await fixture(env);
  const soon = Date.now() + 60 * DAY;
  env.DB.sql.prepare("UPDATE payout_profiles SET tax_signed_at = ?, tax_expires_at = ? WHERE user_id = 'u_maker'").run(Date.now() - 1000 * DAY, soon);
  devOutbox.length = 0;
  assert.equal(await P.taxRenewalNotices(env, S), 1);
  assert.equal(await P.taxRenewalNotices(env, S), 0);
  assert.ok(devOutbox.some((m) => /tax form expires/.test(m.subject || '')));
});

// ---- §7 reserve floor and FIFO alert ----------------------------------------------------------------------------------

test('the reserve floor covers open disputes: the disputed amount and fee, less the creator share held back', async () => {
  const env = world(), wise = mockWise(true);
  await fixture(env);
  await P.bindRecipient(env, S, 'u_maker', GB, wise);
  env.DB.sql.exec('UPDATE payout_profiles SET recipient_usable_at = 0');
  for (let i = 0; i < 13; i++) await sell(env);
  clear(env);
  const q = await P.requestPayout(env, S, 'u_maker', 10000, wise);
  await P.authorizePayout(env, 'u_maker', q.id, wise);
  // a dispute opens on another creator's sale; the floor rises by £10 + £20 fee − £8.50 share
  env.DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, created_at) VALUES ('u_other', 'o@o.test', 'O', '', 0)");
  env.DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g5', 'u_other', 'g5', 'G5', 'live', 1000, 0, 0)");
  await recordPurchase(env, S, { userId: 'u_b_x', projectId: 'g5', ownerId: 'u_other', title: 'G5', priceCents: 1000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_d', paymentIntent: 'pi_d' });
  await disputePurchase(env, 'pi_d', 'dp_9');
  assert.equal(await P.disputeExposure(env, S), 2150);
  const debit = env.DB.sql.prepare('SELECT source_debit_pence FROM payouts WHERE id = ?').get(q.id).source_debit_pence;
  wise.cash = 100000 + debit + 2000;   // enough above the plain floor, not above floor + dispute exposure
  devOutbox.length = 0;
  assert.equal((await P.runPayouts(env, S, wise)).insufficient_cash, 1);
  wise.cash = 100000 + debit + 2150;
  assert.equal((await P.runPayouts(env, S, wise)).funded, 1);
});

test('the oldest withdrawal waiting for cash alerts the owner once after N business days; the queue is not reordered', async () => {
  assert.equal(P.businessDaysBetween(Date.UTC(2026, 11, 4), Date.UTC(2026, 11, 11)), 5);   // Fri → next Fri
  assert.equal(P.businessDaysBetween(Date.UTC(2026, 11, 5), Date.UTC(2026, 11, 6, 23)), 0);   // a weekend
  const env = world(), wise = mockWise(true);
  await fixture(env);
  await P.bindRecipient(env, S, 'u_maker', GB, wise);
  env.DB.sql.exec('UPDATE payout_profiles SET recipient_usable_at = 0');
  for (let i = 0; i < 12; i++) await sell(env);
  clear(env);
  const q = await P.requestPayout(env, S, 'u_maker', 10000, wise);
  await P.authorizePayout(env, 'u_maker', q.id, wise);
  env.DB.sql.prepare('UPDATE payouts SET authorized_at = ? WHERE id = ?').run(Date.now() - 10 * DAY, q.id);
  wise.cash = 0;
  devOutbox.length = 0;
  await P.runPayouts(env, S, wise);
  await P.runPayouts(env, S, wise);
  assert.equal(devOutbox.filter((m) => /waiting for cash/.test(m.subject || '')).length, 1);
  assert.ok(env.DB.sql.prepare('SELECT wait_alerted_at FROM payouts WHERE id = ?').get(q.id).wait_alerted_at);
});

// ---- creator risk model P3: the payout run --------------------------------------------------------------------------

async function readyToWithdraw(s) {
  const env = world(), wise = mockWise(true);
  await fixture(env);
  await P.bindRecipient(env, s, 'u_maker', GB, wise);
  env.DB.sql.exec('UPDATE payout_profiles SET recipient_usable_at = 0');
  for (let i = 0; i < 30; i++) await sell(env);
  clear(env);
  const q = await P.requestPayout(env, s, 'u_maker', 10000, wise);
  await P.authorizePayout(env, 'u_maker', q.id, wise);
  return { env, wise, q };
}

test('risk model: a creator at L3 has their withdrawal wait as risk_review; it goes once the pause ends', async () => {
  const { env, wise, q } = await readyToWithdraw(S);
  env.DB.sql.exec("INSERT INTO risk_cases (creator_id, level, level_since, manual_level, updated_at) VALUES ('u_maker', 3, 0, 3, 0)");
  await P.runPayouts(env, S, wise);
  const row = env.DB.sql.prepare('SELECT status, hold_reason, action_due_at FROM payouts WHERE id = ?').get(q.id);
  assert.deepEqual([row.status, row.hold_reason, row.action_due_at], ['held', 'risk_review', null], 'not a creator step: no deadline that would cancel it');
  env.DB.sql.exec("UPDATE risk_cases SET manual_level = NULL, level = 0");
  await P.runPayouts(env, S, wise);
  assert.equal(env.DB.sql.prepare('SELECT status FROM payouts WHERE id = ?').get(q.id).status, 'funding');
});

test('risk model D1: with the switch on, a clean creator\'s first withdrawal skips the review; off by default', async () => {
  assert.equal(DEFAULTS.risk_first_payout_auto, false);
  const on = { ...S, payout_first_review: true, risk_first_payout_auto: true };
  const a = await readyToWithdraw(on);
  await P.runPayouts(a.env, on, a.wise);
  assert.equal(a.env.DB.sql.prepare('SELECT status FROM payouts WHERE id = ?').get(a.q.id).status, 'funding');
  // any signal ever raised sends it to a person
  const b = await readyToWithdraw(on);
  b.env.DB.sql.exec("INSERT INTO risk_signals (id, creator_id, code, family, strength, status, shadow, redline, episode, first_seen, last_seen) VALUES ('x', 'u_maker', 'payer_concentration', 'SHAPE', 'weak', 'expired', 1, 0, 1, 0, 0)");
  await P.runPayouts(b.env, on, b.wise);
  assert.equal(b.env.DB.sql.prepare('SELECT hold_reason FROM payouts WHERE id = ?').get(b.q.id).hold_reason, 'first_payout_review');
});

// ---- account safety track (risk model §8.4) -------------------------------------------------------------------------
const Sf = await import('../src/safety.ts');
const takeover = (env, ua = 'ua2') => {
  const t = Date.now();
  env.DB.sql.exec(`INSERT INTO account_signins (user_id, at, ip_hash, ua_hash) VALUES ('u_maker', ${t - 10 * 86400000}, 'net1', 'ua1'), ('u_maker', ${t - 3600000}, 'net2', '${ua}')`);
  env.DB.sql.exec(`INSERT INTO account_security (user_id, at, kind, old_email) VALUES ('u_maker', ${t - 1800000}, 'email_changed', 'old@x.test')`);
};

test('safety track: new device + sign-in change + payout change holds the withdrawal and asks; yes lets it go', async () => {
  const { env, wise, q } = await readyToWithdraw(S);
  takeover(env);
  await P.runPayouts(env, S, wise);
  const row = env.DB.sql.prepare('SELECT status, hold_reason, action_due_at FROM payouts WHERE id = ?').get(q.id);
  assert.deepEqual([row.status, row.hold_reason], ['held', 'safety_hold']);
  assert.ok(row.action_due_at > Date.now(), 'no answer: the usual step deadline cancels it');
  const c = await Sf.openSafetyCheck(env, 'u_maker');
  assert.ok(c);
  await P.runPayouts(env, S, wise);
  assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM safety_checks').get().n, 1, 'asked once');
  assert.equal(await Sf.answerSafety(env, 'u_maker', c.id, true), true);
  await P.runPayouts(env, S, wise);
  assert.equal(env.DB.sql.prepare('SELECT status FROM payouts WHERE id = ?').get(q.id).status, 'funding');
  assert.equal(env.DB.sql.prepare("SELECT level FROM risk_cases WHERE creator_id = 'u_maker'").get()?.level ?? 0, 0, 'never a risk matter');
});

test('safety track: "not me" locks payout details and cancels what was not sent', async () => {
  const { env, wise, q } = await readyToWithdraw(S);
  takeover(env);
  await P.runPayouts(env, S, wise);
  const c = await Sf.openSafetyCheck(env, 'u_maker');
  await Sf.answerSafety(env, 'u_maker', c.id, false);
  assert.equal(await P.cancelUnfunded(env, 'u_maker', 'not me'), 1);
  assert.equal(env.DB.sql.prepare('SELECT status FROM payouts WHERE id = ?').get(q.id).status, 'canceled');
  await assert.rejects(P.bindRecipient(env, S, 'u_maker', GB, wise), (e) => e.code === 'payout_details_locked');
  await assert.rejects(P.requestPayout(env, S, 'u_maker', 10000, wise), (e) => e.code === 'payout_details_locked');
});

test('safety track: a sign-in from a known device is not the pattern', async () => {
  const { env, wise, q } = await readyToWithdraw(S);
  takeover(env, 'ua1');
  await P.runPayouts(env, S, wise);
  assert.equal(env.DB.sql.prepare('SELECT status FROM payouts WHERE id = ?').get(q.id).status, 'funding');
});

test('safety track: an open check keeps holding after the 72-hour window; an admin unlock supersedes a "no"', async () => {
  const { env, wise, q } = await readyToWithdraw(S);
  takeover(env);
  await P.runPayouts(env, S, wise);
  // the events age out of the window: the unanswered check still holds
  env.DB.sql.exec(`UPDATE account_signins SET at = at - 5 * 86400000; UPDATE account_security SET at = at - 5 * 86400000; UPDATE payout_recipients SET created_at = created_at - 5 * 86400000; UPDATE payouts SET requested_at = requested_at - 5 * 86400000`);
  await P.runPayouts(env, S, wise);
  assert.equal(env.DB.sql.prepare('SELECT hold_reason FROM payouts WHERE id = ?').get(q.id).hold_reason, 'safety_hold');
  const c = await Sf.openSafetyCheck(env, 'u_maker');
  await Sf.answerSafety(env, 'u_maker', c.id, false);
  await P.cancelUnfunded(env, 'u_maker', 'not me');
  await Sf.unlockPayouts(env, 'u_maker');
  assert.equal(await Sf.safetyGate(env, 'u_maker'), null, 'the "no" no longer cancels withdrawals after the unlock');
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM safety_checks WHERE status = 'unlocked'").get().n, 1);
});

test('safety track: after an admin unlock, the earlier "no" no longer cancels withdrawals while the pattern still matches', async () => {
  const { env, wise } = await readyToWithdraw(S);
  takeover(env);
  await P.runPayouts(env, S, wise);
  await Sf.answerSafety(env, 'u_maker', (await Sf.openSafetyCheck(env, 'u_maker')).id, false);
  assert.equal(await Sf.safetyGate(env, 'u_maker'), 'safety_no');
  await Sf.unlockPayouts(env, 'u_maker');
  assert.equal(await Sf.safetyGate(env, 'u_maker'), null);
});

test('D6: the payout account hash (Wise loose hash) is stored and links two creators paid to one bank account', async () => {
  const env = world(), wise = mockWise(true);
  env.DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, creator, created_at) VALUES ('u_two', 't@x.test', 'Two', '', 'user', 'active', 1, 0)");
  await fixture(env); await fixture(env, 'GBP', 'u_two');
  env.DB.sql.exec("UPDATE payout_profiles SET legal_name = 'Someone Else' WHERE user_id = 'u_two'");
  await P.bindRecipient(env, S, 'u_maker', GB, wise);
  await P.bindRecipient(env, S, 'u_two', { type: 'sort_code', details: { sortCode: '040004', accountNumber: '87654321' } }, wise);
  const h = env.DB.sql.prepare('SELECT user_id, recipient_hash FROM payout_recipients ORDER BY user_id').all();
  assert.ok(h[0].recipient_hash);
  assert.equal(h[0].recipient_hash, h[1].recipient_hash, 'same account, another holder name: same hash');
  const R2 = await import('../src/risk.ts');
  const f = await R2.loadFacts(env, 'u_two');
  assert.deepEqual(f.sharedRecipient, ['u_maker']);
});

// ---- external audit acd110b, R06 (E08, E09): the checks are made again before money is committed ----------------------
const payout = (env, id) => env.DB.sql.prepare('SELECT status, hold_reason, funded_at, action_due_at FROM payouts WHERE id = ?').get(id);

test('E08 (R06): an account suspended after the authorisation waits for an admin; nothing is funded or taken', async () => {
  const { env, wise, q } = await readyToWithdraw(S);
  env.DB.sql.exec("UPDATE users SET status = 'suspended' WHERE id = 'u_maker'");
  await P.runPayouts(env, S, wise);
  const r = payout(env, q.id);
  assert.deepEqual([r.status, r.hold_reason, r.funded_at, r.action_due_at], ['held', 'account_restricted', null, null]);
  env.DB.sql.exec("UPDATE users SET status = 'active' WHERE id = 'u_maker'");
  await P.runPayouts(env, S, wise);
  assert.ok(payout(env, q.id).funded_at, 'funded once the account is active again');
});

test('E08 (R06): a payout country closed after the authorisation waits, with the action period that returns the amount', async () => {
  const { env, wise, q } = await readyToWithdraw(S);
  const closed = { ...S, payout_countries: 'FR' };
  await P.runPayouts(env, closed, wise);
  const r = payout(env, q.id);
  assert.deepEqual([r.status, r.hold_reason, r.funded_at], ['held', 'payout_country_closed', null]);
  assert.ok(r.action_due_at > Date.now());
  // the control: the same withdrawal with the country open is funded
  await P.runPayouts(env, S, wise);
  assert.ok(payout(env, q.id).funded_at);
});

for (const [name, change, settings] of [
  ['a tax form that expired', (env) => env.DB.sql.exec("UPDATE payout_profiles SET tax_form = 'W-8BEN', tax_expires_at = 1 WHERE user_id = 'u_maker'"), S],
  ['withdrawals switched off', () => {}, { ...S, payouts_enabled: false }],
  ['an account suspended', (env) => env.DB.sql.exec("UPDATE users SET status = 'suspended' WHERE id = 'u_maker'"), S],
  ['a currency closed', () => {}, { ...S, payout_recipient_currencies: 'EUR' }],
  ['a risk review', (env) => env.DB.sql.exec("INSERT INTO risk_cases (creator_id, level, level_since, manual_level, updated_at) VALUES ('u_maker', 3, 0, 3, 0)"), S],
]) {
  test(`E09 (R06): a funding retry after a refused funding stops for ${name}`, async () => {
    const { env, wise, q } = await readyToWithdraw(S);
    wise.fundAnswer = { status: 'REJECTED', errorCode: 'security.step_required' };
    await P.runPayouts(env, S, wise);
    const first = payout(env, q.id);
    assert.deepEqual([first.status, first.funded_at], ['funding', null], 'the transfer exists at Wise, unfunded');
    change(env);
    await P.runPayouts(env, settings, wise);
    const r = payout(env, q.id);
    assert.equal(r.funded_at, null, 'not funded on the retry');
    assert.match(r.hold_reason, /^prefund:/);
    const t = [...wise.transfers.values()][0];
    assert.equal(t.funded, false);
    // the control: nothing changed, the retry funds it
    const c = await readyToWithdraw(S);
    c.wise.fundAnswer = { status: 'REJECTED', errorCode: 'security.step_required' };
    await P.runPayouts(c.env, S, c.wise);
    await P.runPayouts(c.env, S, c.wise);
    assert.ok(payout(c.env, c.q.id).funded_at);
  });
}

test('E09 (R06): a retry stopped before funding funds once the reason is gone; a lasting one cancels at Wise after the action period', async () => {
  const { env, wise, q } = await readyToWithdraw(S);
  wise.fundAnswer = { status: 'REJECTED', errorCode: 'security.step_required' };
  await P.runPayouts(env, S, wise);
  env.DB.sql.exec("UPDATE payout_profiles SET tax_form = 'W-8BEN', tax_expires_at = 1 WHERE user_id = 'u_maker'");
  await P.runPayouts(env, S, wise);
  assert.equal(payout(env, q.id).hold_reason, 'prefund:tax_form_expired');
  // the action period ran out: cancelled at Wise, the amount returned once
  env.DB.sql.exec(`UPDATE payouts SET action_due_at = ${Date.now() - 1} WHERE id = '${q.id}'`);
  await P.runPayouts(env, S, wise);
  assert.equal(payout(env, q.id).status, 'canceled');
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM creator_ledger WHERE ref = ? AND amount_cents > 0", ).get(q.id).n, 1);
});

// ---- external audit acd110b, R07 (E10): the new-creator reserve holds until the money leaves --------------------------
const { refundPurchase } = await import('../src/earnings.ts');
const RES = { ...S, new_creator_reserve_percent: 20, new_creator_days: 90, new_creator_reserve_days: 60 };
async function newCreatorQuote(s) {
  const env = world(), wise = mockWise(true);
  await fixture(env);
  await P.bindRecipient(env, s, 'u_maker', GB, wise);
  env.DB.sql.exec('UPDATE payout_profiles SET recipient_usable_at = 0');
  const pis = [];
  for (let i = 0; i < 15; i++) { await sell(env); pis.push('pi_' + n); }
  clear(env);
  const w = await P.withdrawable(env, s, 'u_maker');
  assert.deepEqual([w.balance.available, w.reserve, w.available], [12750, 2550, 10200]);
  const q = await P.requestPayout(env, s, 'u_maker', 10000, wise);
  return { env, wise, q, pis };
}

test('E10 (R07): a refund between the quote and the authorisation: the reserve is kept, the old amount is refused', async () => {
  const { env, wise, q, pis } = await newCreatorQuote(RES);
  await refundPurchase(env, { paymentIntent: pis[0] });
  assert.equal((await P.withdrawable(env, RES, 'u_maker')).available, 9520);
  await assert.rejects(P.authorizePayout(env, 'u_maker', q.id, wise, RES), (e) => e.code === 'payout_amount');
});

test('E10 (R07): a refund after the authorisation: the withdrawal is stopped before funding rather than paid from the reserve', async () => {
  const { env, wise, q, pis } = await newCreatorQuote(RES);
  await P.authorizePayout(env, 'u_maker', q.id, wise, RES);
  await refundPurchase(env, { paymentIntent: pis[0] });
  await P.runPayouts(env, RES, wise);
  const r = env.DB.sql.prepare('SELECT status, funded_at FROM payouts WHERE id = ?').get(q.id);
  assert.deepEqual([r.status, r.funded_at], ['canceled', null]);
  assert.equal(wise.transfers.size, 0);
  // the control: without the refund it is funded
  const c = await newCreatorQuote(RES);
  await P.authorizePayout(c.env, 'u_maker', c.q.id, c.wise, RES);
  await P.runPayouts(c.env, RES, c.wise);
  assert.ok(c.env.DB.sql.prepare('SELECT funded_at FROM payouts WHERE id = ?').get(c.q.id).funded_at);
});

// ---- external audit acd110b, R10 (E12): an event whose lookup failed is not done ---------------------------------------
test('E12 (R10): a Wise event whose transfer lookup fails stays unprocessed, is retried with a wait, and then followed once', async () => {
  const { env, wise, q } = await readyToWithdraw(S);
  await P.runPayouts(env, S, wise);
  const tid = env.DB.sql.prepare('SELECT wise_transfer_id FROM payouts WHERE id = ?').get(q.id).wise_transfer_id;
  wise.transfers.get(tid).status = 'outgoing_payment_sent';
  wise.failNext.getTransfer = 'unknown';
  assert.equal(await P.wiseEvent(env, S, 'dlv_1', tid, 'outgoing_payment_sent', wise), 'unknown');
  const ev = () => env.DB.sql.prepare("SELECT processed_at, attempts, retry_at FROM wise_events WHERE id = 'dlv_1'").get();
  assert.equal(ev().processed_at, null);
  assert.equal(ev().attempts, 1);
  assert.ok(ev().retry_at > Date.now());
  // the same delivery again is a duplicate, and the run leaves it until its retry time
  assert.equal(await P.wiseEvent(env, S, 'dlv_1', tid, 'outgoing_payment_sent', wise), 'duplicate');
  const r1 = await P.runPayouts(env, S, wise);
  assert.equal(r1.event_sent, undefined);
  assert.equal(ev().processed_at, null);
  env.DB.sql.exec("UPDATE wise_events SET retry_at = 0 WHERE id = 'dlv_1'");
  const r2 = await P.runPayouts(env, S, wise);
  assert.equal(r2.event_sent, 1);
  assert.ok(ev().processed_at);
  assert.equal(env.DB.sql.prepare('SELECT status FROM payouts WHERE id = ?').get(q.id).status, 'sent');
});

// ---- external audit acd110b, R11: stable keys, quote versions, one write for the funded mark and its entry ----------
test('R11: an earnings adjustment without its request key is refused; the same key twice counts once', async () => {
  const env = world();
  await assert.rejects(P.adjustEarnings(env, 'u_admin', 'u_maker', 1250, 'Returned outside Wise', undefined), (e) => e.code === 'key_required');
  await assert.rejects(P.adjustEarnings(env, 'u_admin', 'u_maker', 1250, 'Returned outside Wise', ''), (e) => e.code === 'key_required');
  assert.equal(await P.adjustEarnings(env, 'u_admin', 'u_maker', 1250, 'Returned outside Wise', 'form-1'), true);
  assert.equal(await P.adjustEarnings(env, 'u_admin', 'u_maker', 1250, 'Returned outside Wise', 'form-1'), false);
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM creator_ledger WHERE kind = 'adjustment'").get().n, 1);
  assert.equal(env.DB.sql.prepare("SELECT COUNT(DISTINCT entry) AS n FROM finance_journal WHERE kind = 'adjustment'").get().n, 1);
});

async function quotedPayout() {
  const env = world(), wise = mockWise(true);
  await fixture(env);
  await P.bindRecipient(env, S, 'u_maker', GB, wise);
  env.DB.sql.exec('UPDATE payout_profiles SET recipient_usable_at = 0');
  for (let i = 0; i < 30; i++) await sell(env);
  clear(env);
  return { env, wise, q: await P.requestPayout(env, S, 'u_maker', 10000, wise) };
}

test('R11: a withdrawal cancelled while its expired quote is being refreshed stays cancelled; nothing is reserved', async () => {
  const { env, wise, q } = await quotedPayout();
  env.DB.sql.prepare('UPDATE payouts SET quote_expires_at = 1 WHERE id = ?').run(q.id);
  const quote = wise.quote.bind(wise);
  wise.quote = async (a) => { const r = await quote(a); await P.cancelPayout(env, 'u_maker', q.id); return r; };
  await assert.rejects(P.authorizePayout(env, 'u_maker', q.id, wise, S), (e) => e.code === 'payout_changed' || e.code === 'not_found');
  const r = env.DB.sql.prepare('SELECT status FROM payouts WHERE id = ?').get(q.id);
  assert.notEqual(r.status, 'reauth');
  assert.notEqual(r.status, 'authorized');
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM creator_ledger WHERE kind = 'payout'").get().n, 0);
});

test('R11: an authorisation for a quote that was replaced meanwhile does not go through', async () => {
  const { env, wise, q } = await quotedPayout();
  // the creator read quote A; a refresh (another tab) replaced it with quote B before their authorisation landed
  const prepare = env.DB.prepare;
  let swapped = false;
  env.DB.prepare = (sql) => {
    if (!swapped && sql.startsWith("UPDATE payouts SET status = 'authorized'")) { swapped = true; env.DB.sql.prepare("UPDATE payouts SET quote_id = 'q_other' WHERE id = ?").run(q.id); }
    return prepare(sql);
  };
  await assert.rejects(P.authorizePayout(env, 'u_maker', q.id, wise, S), (e) => e.code === 'payout_open');
  env.DB.prepare = prepare;
  assert.equal(env.DB.sql.prepare('SELECT status FROM payouts WHERE id = ?').get(q.id).status, 'quoted');
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM finance_journal WHERE kind = 'payout_reserve'").get().n, 0);
});

test('R11: the funded mark and its journal entry are one write; an older mark without its entry gets only the entry', async () => {
  const { env, wise, q } = await readyToWithdraw(S);
  // the journal write fails: the funded mark is not left behind on its own (the batch is one transaction)
  const prepare = env.DB.prepare;
  env.DB.prepare = (sql) => {
    const w = (st, args = []) => ({ ...st, bind: (...a) => w(st.bind(...a), a), run: async () => { if (args.includes(q.id + ':payout_funded')) throw new Error('injected D1 error'); return st.run(); } });
    return /INTO finance_journal/.test(sql) ? w(prepare(sql)) : prepare(sql);
  };
  await P.runPayouts(env, S, wise).catch(() => 0);
  env.DB.prepare = prepare;
  assert.equal(env.DB.sql.prepare('SELECT funded_at FROM payouts WHERE id = ?').get(q.id).funded_at, null, 'no funded mark without its entry');
  await P.runPayouts(env, S, wise);
  const row = env.DB.sql.prepare('SELECT funded_at FROM payouts WHERE id = ?').get(q.id);
  assert.ok(row.funded_at);
  const entries = () => env.DB.sql.prepare("SELECT COUNT(*) AS n FROM finance_journal WHERE entry = ?").get(q.id + ':payout_funded').n;
  assert.equal(entries(), 3, 'payable, fee and cash lines');
  // a payout funded under the old two-step write, whose entry never landed: the next follow adds just the entry
  env.DB.sql.prepare('DELETE FROM finance_journal WHERE entry = ?').run(q.id + ':payout_funded');
  await P.runPayouts(env, S, wise);
  assert.equal(entries(), 3);
  await P.runPayouts(env, S, wise);
  assert.equal(entries(), 3, 'never twice');
});

test('re-verification F15: earnings that fall after the transfer exists cancel it at Wise and return the amount once', async () => {
  const { env, wise, q } = await readyToWithdraw(S);
  wise.fundAnswer = { status: 'REJECTED', errorCode: 'security.step_required' };
  await P.runPayouts(env, S, wise);
  delete wise.fundAnswer;
  env.DB.sql.exec(`INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('u_maker', 'adjustment', -100000, 'adj1', 'refund', 0, 0, 'gbp', 'adj1')`);
  const r = await P.runPayouts(env, S, wise);
  assert.equal(r.canceled_refund, 1);
  const p = payout(env, q.id);
  assert.equal(p.status, 'canceled');
  assert.equal(p.funded_at, null);
  assert.equal([...wise.transfers.values()][0].status, 'cancelled');
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM creator_ledger WHERE event_key = 'payout_returned:' || ?").get(q.id).n, 1);
  await P.runPayouts(env, S, wise);
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM creator_ledger WHERE event_key = 'payout_returned:' || ?").get(q.id).n, 1, 'returned once');
});

test('re-verification F15: a suspended account after the transfer exists alerts the admins once', async () => {
  const { env, wise, q } = await readyToWithdraw(S);
  wise.fundAnswer = { status: 'REJECTED', errorCode: 'security.step_required' };
  await P.runPayouts(env, S, wise);
  env.DB.sql.exec("UPDATE users SET status = 'suspended' WHERE id = 'u_maker'");
  await P.runPayouts(env, S, wise);
  const p = payout(env, q.id);
  assert.match(p.hold_reason, /^prefund:/);
  assert.match(env.DB.sql.prepare("SELECT alerted_reason FROM payouts WHERE id = ?").get(q.id).alerted_reason, /^prefund:/);
});

// ---- daily payment check 2026-12-13 items 1–2, re-review R06/R10/R12: the last gate before money moves ------------------
const tid = (env, id) => env.DB.sql.prepare('SELECT wise_transfer_id FROM payouts WHERE id = ?').get(id).wise_transfer_id;
for (const [name, change, reason] of [
  ['the account is suspended', (env) => env.DB.sql.exec("UPDATE users SET status = 'suspended' WHERE id = 'u_maker'"), 'prefund:account_restricted'],
  ['the tax form expires', (env) => env.DB.sql.exec("UPDATE payout_profiles SET tax_form = 'W-8BEN', tax_expires_at = 1 WHERE user_id = 'u_maker'"), 'prefund:tax_form_expired'],
  ['the payout account changes', (env) => env.DB.sql.exec(`UPDATE payout_profiles SET recipient_usable_at = ${Date.now() + DAY} WHERE user_id = 'u_maker'`), 'prefund:recipient_change_hold'],
]) {
  test(`R06 re-review: when ${name} while the transfer is being created, the first funding does not go`, async () => {
    const { env, wise, q } = await readyToWithdraw(S);
    const create = wise.createTransfer.bind(wise);
    wise.createTransfer = async (a) => { const t = await create(a); change(env); return t; };
    const cash = wise.cash;
    await P.runPayouts(env, S, wise);
    const r = payout(env, q.id);
    assert.deepEqual([r.status, r.funded_at, r.hold_reason], ['funding', null, reason]);
    assert.equal([...wise.transfers.values()][0].funded, false);
    assert.equal(wise.cash, cash, 'no cash moved');
  });
}

test('R06 re-review: a funding retry keeps the reserve floor; the control with enough cash funds', async () => {
  const { env, wise, q } = await readyToWithdraw(S);
  wise.fundAnswer = { status: 'REJECTED', errorCode: 'security.step_required' };
  await P.runPayouts(env, S, wise);
  const debit = env.DB.sql.prepare('SELECT source_debit_pence FROM payouts WHERE id = ?').get(q.id).source_debit_pence;
  wise.cash = S.payout_reserve_floor_cents + debit - 1;   // one penny short once the floor is kept
  await P.runPayouts(env, S, wise);
  assert.deepEqual([payout(env, q.id).funded_at, payout(env, q.id).hold_reason], [null, 'insufficient_cash']);
  assert.equal(wise.cash, S.payout_reserve_floor_cents + debit - 1);
  wise.cash += 1;
  await P.runPayouts(env, S, wise);
  assert.ok(payout(env, q.id).funded_at, 'funded once the floor is covered');
  assert.equal(wise.cash, S.payout_reserve_floor_cents);
});

test('daily check item 1: a consumer that lost the payouts lease while creating the transfer does not fund', async () => {
  const { env, wise, q } = await readyToWithdraw(S);
  const create = wise.createTransfer.bind(wise);
  // the run's lease ran out during a slow call and another consumer took it
  wise.createTransfer = async (a) => { const t = await create(a); env.DB.sql.exec("UPDATE job_locks SET holder = 'next', expires_at = 9e15 WHERE name = 'payouts'"); return t; };
  const out = await P.runPayouts(env, S, wise);
  assert.equal(out.lease_lost, 1);
  assert.equal(payout(env, q.id).funded_at, null);
  assert.equal([...wise.transfers.values()][0].funded, false);
  // the next holder follows it from Wise's record and funds it once
  env.DB.sql.exec("DELETE FROM job_locks");
  wise.createTransfer = create;
  await P.runPayouts(env, S, wise);
  assert.ok(payout(env, q.id).funded_at);
  assert.equal([...wise.transfers.values()].filter((t) => t.funded).length, 1);
});

test('daily check item 1: a webhook holds the payouts lease as long as a run and renews it before funding', async () => {
  const { env, wise, q } = await readyToWithdraw(S);
  wise.fundAnswer = { status: 'REJECTED', errorCode: 'security.step_required' };
  await P.runPayouts(env, S, wise);
  const seen = [];
  const get = wise.getTransfer.bind(wise);
  wise.getTransfer = async (id) => { seen.push(env.DB.sql.prepare("SELECT expires_at FROM job_locks WHERE name = 'payouts'").get()?.expires_at - Date.now()); return get(id); };
  assert.equal(await P.wiseEvent(env, S, 'dlv_lease', tid(env, q.id), 'incoming_payment_waiting', wise), 'funded');
  assert.ok(seen[0] > 4 * 60000, 'the webhook lease lasts minutes, like a run, not 60 seconds');
});

test('R12 re-review: a lower quote and its wait are one write; a stored quote below the authorised amount is never funded', async () => {
  const { env, wise, q } = await readyToWithdraw(S);
  const min = env.DB.sql.prepare('SELECT min_receipt FROM payouts WHERE id = ?').get(q.id).min_receipt;
  // left by an older run that stopped between the two writes: the lower quote on an authorised payout
  env.DB.sql.exec(`UPDATE payouts SET target_estimate = ${min - 1}, quote_expires_at = ${Date.now() + DAY} WHERE id = '${q.id}'`);
  await P.runPayouts(env, S, wise);
  const r = payout(env, q.id);
  assert.deepEqual([r.status, r.hold_reason, r.funded_at], ['reauth', 'quote_changed', null]);
  assert.ok(r.action_due_at > Date.now());
  assert.equal(wise.transfers.size, 0);
  assert.match(readFileSync(new URL('../src/payouts.ts', import.meta.url), 'utf8'), /\.\.\.quote, status: 'reauth'/);
});

test('daily check item 2: Wise events that keep failing never hold the queue; after 8 tries they are set aside and admins told', async () => {
  const { env, wise, q } = await readyToWithdraw(S);
  await P.runPayouts(env, S, wise);
  const good = tid(env, q.id);
  // 20 older events whose follow-up throws: Wise answers 403 for their transfers
  const cols = env.DB.sql.prepare('PRAGMA table_info(payouts)').all().map((c) => c.name);
  const own = { id: 'po_bad', wise_transfer_id: 'bad', customer_transaction_id: 'ctx_bad', user_id: 'u_bad' };
  const sel = cols.map((c) => own[c] ? '?' : c).join(', ');
  for (let i = 0; i < 20; i++) {
    env.DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES (?, ?, 'X', '', 'user', 'active', 0)").run('u_bad' + i, `x${i}@x.test`);
    env.DB.sql.prepare(`INSERT INTO payouts (${cols.join(', ')}) SELECT ${sel} FROM payouts WHERE id = ?`).run(...cols.filter((c) => own[c]).map((c) => own[c] + i), q.id);
    await P.storeWiseEvent(env, 'dlv_bad' + i, 'bad' + i, 'outgoing_payment_sent');
  }
  const get = wise.getTransfer.bind(wise);
  wise.getTransfer = async (id) => { if (String(id).startsWith('bad')) { const e = new Error('Payout service: forbidden'); e.code = 'wise_error'; e.status = 403; throw e; } return get(id); };
  // then one ordinary event
  wise.transfers.get(good).status = 'outgoing_payment_sent';
  await P.storeWiseEvent(env, 'dlv_good', good, 'outgoing_payment_sent');
  env.DB.sql.exec("UPDATE wise_events SET received_at = received_at + 1000 WHERE id = 'dlv_good'");
  const ev = (id) => env.DB.sql.prepare('SELECT processed_at, attempts, retry_at, dead_at, last_error FROM wise_events WHERE id = ?').get(id);
  await P.runPayouts(env, S, wise);   // the 20 failing ones take the first window and are put back with a wait
  assert.equal(ev('dlv_bad0').attempts, 1);
  assert.ok(ev('dlv_bad0').retry_at > Date.now());
  assert.match(ev('dlv_bad0').last_error, /forbidden/);
  await P.runPayouts(env, S, wise);   // the ordinary event is no longer kept out
  assert.ok(ev('dlv_good').processed_at, 'the ordinary event is followed');
  assert.equal(env.DB.sql.prepare('SELECT status FROM payouts WHERE id = ?').get(q.id).status, 'sent');
  devOutbox.length = 0;
  for (let k = 0; k < 7; k++) { env.DB.sql.exec("UPDATE wise_events SET retry_at = 0 WHERE dead_at IS NULL AND processed_at IS NULL"); await P.runPayouts(env, S, wise); }
  assert.equal(ev('dlv_bad0').attempts, P.WISE_EVENT_TRIES);
  assert.ok(ev('dlv_bad0').dead_at, 'set aside after 8 tries');
  assert.equal(ev('dlv_bad0').processed_at, null);
  assert.ok(devOutbox.some((m) => /set aside/.test(m.subject || '')), 'admins are told');
  const before = ev('dlv_bad0').attempts;
  env.DB.sql.exec("UPDATE wise_events SET retry_at = 0");
  await P.runPayouts(env, S, wise);
  assert.equal(ev('dlv_bad0').attempts, before, 'a set-aside event is not taken again');
});

test('R10 re-review: an event for a transfer the platform does not know yet is kept and retried for a day, then closed', async () => {
  const { env, wise } = await readyToWithdraw(S);
  assert.equal(await P.wiseEvent(env, S, 'dlv_unk', 'not_yet', 'outgoing_payment_sent', wise), 'unmatched');
  const ev = () => env.DB.sql.prepare("SELECT processed_at, attempts FROM wise_events WHERE id = 'dlv_unk'").get();
  assert.equal(ev().processed_at, null);
  assert.equal(ev().attempts, 1);
  env.DB.sql.exec(`UPDATE wise_events SET received_at = ${Date.now() - 2 * DAY}, retry_at = 0 WHERE id = 'dlv_unk'`);
  await P.runPayouts(env, S, wise);
  assert.ok(ev().processed_at, 'closed as not ours after a day');
});

test('R11 re-review: a cancel that read the payout unreserved, with an authorisation landing before its close, books both reversals', async () => {
  const { env, wise, q } = await quotedPayout();
  // the authorisation commits after the cancel has read everything and just before its closing write
  const batch = env.DB.batch;
  let once = false;
  env.DB.batch = async (list) => {
    if (!once) { once = true; env.DB.batch = batch; await P.authorizePayout(env, 'u_maker', q.id, wise, S); }
    return batch(list);
  };
  await P.cancelPayout(env, 'u_maker', q.id);
  env.DB.batch = batch;
  assert.equal(env.DB.sql.prepare('SELECT status FROM payouts WHERE id = ?').get(q.id).status, 'canceled');
  const led = env.DB.sql.prepare("SELECT COALESCE(SUM(amount_cents), 0) AS n FROM creator_ledger WHERE ref = ? AND kind IN ('payout', 'payout_returned')").get(q.id).n;
  assert.equal(led, 0, 'the creator ledger is square');
  const payable = env.DB.sql.prepare("SELECT COALESCE(SUM(amount), 0) AS n FROM finance_journal WHERE ref = ? AND account = 'payout_payable'").get(q.id).n;
  assert.equal(payable, 0, 'payout_payable is closed for the cancelled withdrawal');
  // the control: a cancel of a withdrawal never authorised books nothing
  const c = await quotedPayout();
  await P.cancelPayout(c.env, 'u_maker', c.q.id);
  assert.equal(c.env.DB.sql.prepare("SELECT COUNT(*) AS n FROM finance_journal WHERE ref = ?").get(c.q.id).n, 0);
});

test('R11 re-review: the same adjustment key with a different amount or creator is refused', async () => {
  const env = world();
  env.DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_two', 't@x.test', 'Two', '', 'user', 'active', 0)");
  assert.equal(await P.adjustEarnings(env, 'u_admin', 'u_maker', 1250, 'Returned outside Wise', 'form-9'), true);
  assert.equal(await P.adjustEarnings(env, 'u_admin', 'u_maker', 1250, 'Returned outside Wise', 'form-9'), false);
  await assert.rejects(P.adjustEarnings(env, 'u_admin', 'u_maker', 1300, 'Returned outside Wise', 'form-9'), (e) => e.code === 'key_conflict');
  await assert.rejects(P.adjustEarnings(env, 'u_admin', 'u_two', 1250, 'Returned outside Wise', 'form-9'), (e) => e.code === 'key_conflict');
});

test('R07 re-review: the admin final settlement offers what can be withdrawn (reserve kept), which requestPayout accepts', async () => {
  const env = world(), wise = mockWise(true);
  await fixture(env);
  await P.bindRecipient(env, RES, 'u_maker', GB, wise);
  env.DB.sql.exec('UPDATE payout_profiles SET recipient_usable_at = 0');
  for (let i = 0; i < 15; i++) await sell(env);
  clear(env);
  const bal = await P.balanceOf(env, 'u_maker'), w = await P.withdrawable(env, RES, 'u_maker');
  assert.deepEqual([bal.available, w.available], [12750, 10200]);
  // the old button amount (balance.available) was refused
  await assert.rejects(P.requestPayout(env, RES, 'u_maker', bal.available, wise, { final: true }), (e) => e.code === 'payout_amount');
  const q = await P.requestPayout(env, RES, 'u_maker', w.available, wise, { final: true });
  assert.equal(q.amount_pence ?? env.DB.sql.prepare('SELECT amount_pence FROM payouts WHERE id = ?').get(q.id).amount_pence, 10200);
  // the final settlement (src/settlement.ts) pays no more than a withdrawal allows: tests/settlement.mjs
  assert.match(readFileSync(new URL('../src/settlement.ts', import.meta.url), 'utf8'), /payable = hold \? 0 : Math\.min\(sum\('now'\), w\.available\)/);
});

// ---- Individual-only payouts & Wise PRIVATE lockdown (2026-12-16) ----------------------------------------------------

test('individual-only payout profiles: no entity column, W-8BEN-E rejected, US -> W-9, non-US -> W-8BEN, migration 0148 cleans legacy rows', async () => {
  const env = world();
  const cols = env.DB.sql.prepare('PRAGMA table_info(payout_profiles)').all().map((c) => c.name);
  assert.ok(!cols.includes('entity'), 'payout_profiles has no entity column after migration 0148');

  // checkProfile rejects W-8BEN-E and enforces country -> tax_form
  assert.throws(() => P.checkProfile({ legal_name: 'Alice Maker', country: 'GB', tax_form: 'W-8BEN-E', currency: 'GBP' }, S), (e) => e.status === 400 && /W-9 or W-8BEN/.test(e.message));
  assert.throws(() => P.checkProfile({ legal_name: 'Alice Maker', country: 'US', tax_form: 'W-8BEN', currency: 'GBP' }, S), (e) => e.code === 'tax_form' && /W-9/.test(e.message));
  assert.throws(() => P.checkProfile({ legal_name: 'Alice Maker', country: 'GB', tax_form: 'W-9', currency: 'GBP' }, S), (e) => e.code === 'tax_form' && /W-8BEN/.test(e.message));
  assert.deepEqual(P.checkProfile({ legal_name: 'Alice Maker', country: 'US', tax_form: 'W-9', currency: 'GBP' }, S), { legal_name: 'Alice Maker', country: 'US', tax_form: 'W-9', currency: 'GBP' });
  assert.deepEqual(P.checkProfile({ legal_name: 'Alice Maker', country: 'GB', tax_form: 'W-8BEN', currency: 'GBP' }, S), { legal_name: 'Alice Maker', country: 'GB', tax_form: 'W-8BEN', currency: 'GBP' });

  const saved = await P.setProfile(env, 'u_maker', { legal_name: 'Alice Maker', country: 'GB', tax_form: 'W-8BEN', currency: 'GBP', confirm: true, accept: true }, S);
  assert.equal('entity' in saved, false, 'saved payout profile has no entity property');

  // Verify migration 0148 data cleanup against a pre-0148 schema snapshot
  const preSql = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  const allMigs = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  for (const f of allMigs.filter((x) => x < '0148_')) preSql.exec(readFileSync(new URL(f, dir), 'utf8'));
  preSql.exec(`INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_ind', 'i@x.test', 'I', '', 'user', 'active', 0), ('u_co', 'c@x.test', 'C', '', 'user', 'active', 0)`);
  preSql.exec(`INSERT INTO payout_profiles (user_id, legal_name, entity, country, tax_form, currency, submitted_at, updated_at) VALUES ('u_ind', 'Alice Maker', 'individual', 'GB', 'W-8BEN', 'GBP', 1, 1), ('u_co', 'Acme Ltd', 'company', 'GB', 'W-8BEN-E', 'GBP', 1, 1)`);
  preSql.exec(`INSERT INTO identity_checks (session_id, user_id, status, payee, created_at, updated_at) VALUES ('s1', 'u_ind', 'approved', 'individual|GB|Alice Maker', 1, 1)`);
  preSql.exec(`INSERT INTO wise_requirements (currency, body, fetched_at) VALUES ('GBP', '[{"type":"sort_code","fields":[{"key":"legalType"}]}]', 1)`);
  preSql.exec(`INSERT INTO payout_changes (id, owner_id, project_id, by_user, kind, payload, summary, status, created_at, expires_at) VALUES
    ('pc_co', 'u_co', 'g1', 'u_fin', 'profile', '{"legal_name":"Acme Ltd","entity":"company","country":"GB","tax_form":"W-8BEN-E","currency":"GBP"}', 'co', 'pending', 1, 9999999999999),
    ('pc_ok', 'u_ind', 'g1', 'u_fin', 'profile', '{"legal_name":"Alice M","entity":"individual","country":"GB","tax_form":"W-8BEN","currency":"GBP"}', 'ind', 'pending', 1, 9999999999999)`);
  for (const f of allMigs.filter((x) => x >= '0148_')) preSql.exec(readFileSync(new URL(f, dir), 'utf8'));
  assert.deepEqual(preSql.prepare('SELECT user_id FROM payout_profiles').all().map((r) => r.user_id), ['u_ind']);
  assert.ok(!preSql.prepare('PRAGMA table_info(payout_profiles)').all().some((c) => c.name === 'entity'));
  assert.equal(preSql.prepare("SELECT payee FROM identity_checks WHERE session_id = 's1'").get().payee, 'GB|Alice Maker');
  assert.equal(preSql.prepare('SELECT COUNT(*) AS n FROM wise_requirements').get().n, 0);
  assert.equal(preSql.prepare("SELECT status FROM payout_changes WHERE id = 'pc_co'").get().status, 'void');
  assert.equal(preSql.prepare("SELECT status FROM payout_changes WHERE id = 'pc_ok'").get().status, 'pending');
});

test('parseRequirements drops email, business-only types (by name or legalType.valuesAllowed), and strips legalType + accountHolderName', () => {
  assert.equal(isBusinessAccountType('south_korean_paygate_business'), true);
  assert.equal(isBusinessAccountType('chinese_local_business'), true);
  assert.equal(isBusinessAccountType('south_korean_paygate'), false);
  const parsed = parseRequirements([
    { type: 'email', title: 'Email', fields: [{ name: 'Email', group: [{ key: 'email', type: 'text', required: true }] }] },
    { type: 'south_korean_paygate_business', title: 'KR Business', fields: [{ name: 'Account', group: [{ key: 'accountNumber', type: 'text', required: true }] }] },
    { type: 'chinese_local_business', title: 'CN Business', fields: [{ name: 'Account', group: [{ key: 'accountNumber', type: 'text', required: true }] }] },
    {
      type: 'corporate_only_route',
      title: 'Corporate only (not named business)',
      fields: [
        { name: 'Legal type', group: [{ key: 'legalType', type: 'radio', required: true, valuesAllowed: [{ key: 'BUSINESS', name: 'Business' }] }] },
        { name: 'IBAN', group: [{ key: 'IBAN', type: 'text', required: true }] },
      ],
    },
    {
      type: 'sort_code',
      title: 'Local bank account',
      fields: [
        { name: 'Holder', group: [{ key: 'accountHolderName', type: 'text', required: true }] },
        { name: 'Legal type', group: [{ key: 'legalType', type: 'radio', required: true, refreshRequirementsOnChange: true, valuesAllowed: [{ key: 'PRIVATE', name: 'Person' }, { key: 'BUSINESS', name: 'Business' }] }] },
        { name: 'Sort code', group: [{ key: 'sortCode', type: 'text', required: true }] },
      ],
    },
  ]);
  assert.deepEqual(parsed.map((t) => t.type), ['sort_code']);
  assert.deepEqual(parsed[0].fields.map((f) => f.key), ['sortCode']);
});

test('real wise() client refreshes PRIVATE-conditional fields (e.g. dateOfBirth) on initial fetch and forces legalType=PRIVATE on POST & createRecipient', async () => {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url), method = init.method || 'GET', body = init.body ? JSON.parse(String(init.body)) : null;
    calls.push({ method, path: new URL(u).pathname, body });
    if (method === 'GET' && u.endsWith('/account-requirements')) {
      return new Response(JSON.stringify([
        {
          type: 'south_korean_paygate',
          title: 'Bank account',
          fields: [
            { name: 'Recipient type', group: [{ key: 'legalType', type: 'radio', required: true, refreshRequirementsOnChange: true, valuesAllowed: [{ key: 'PRIVATE', name: 'Person' }, { key: 'BUSINESS', name: 'Business' }] }] },
            { name: 'Bank', group: [{ key: 'bankCode', type: 'select', required: true }] },
          ],
        },
        {
          type: 'south_korean_paygate_business',
          title: 'Business bank account',
          fields: [
            { name: 'Recipient type', group: [{ key: 'legalType', type: 'radio', required: true, refreshRequirementsOnChange: true, valuesAllowed: [{ key: 'BUSINESS', name: 'Business' }] }] },
          ],
        },
        { type: 'email', title: 'Email', fields: [] },
      ]), { status: 200 });
    }
    if (method === 'POST' && u.endsWith('/account-requirements')) {
      return new Response(JSON.stringify([
        {
          type: body.type,
          title: 'Bank account',
          fields: [
            { name: 'Recipient type', group: [{ key: 'legalType', type: 'radio', required: true, refreshRequirementsOnChange: true, valuesAllowed: [{ key: 'PRIVATE', name: 'Person' }, { key: 'BUSINESS', name: 'Business' }] }] },
            { name: 'Bank', group: [{ key: 'bankCode', type: 'select', required: true }] },
            { name: 'Date of birth', group: [{ key: 'dateOfBirth', type: 'date', required: true }] },
          ],
        },
      ]), { status: 200 });
    }
    if (method === 'POST' && u.endsWith('/v1/accounts')) {
      return new Response(JSON.stringify({ id: 99001, currency: body.currency, type: body.type, country: 'KR', confirmations: { outcomes: [] } }), { status: 200 });
    }
    if (method === 'GET' && u.includes('/v2/accounts/99001')) {
      return new Response(JSON.stringify({ details: { hashedByLooseHashAlgorithm: 'hash_kr_1' } }), { status: 200 });
    }
    throw new Error(`unexpected Wise call ${method} ${u}`);
  };
  try {
    const api = wiseClient({ WISE_API_BASE: 'https://api.wise-sandbox.com', WISE_API_TOKEN: 'tok', WISE_PROFILE_ID: '12345' });
    // Initial requirements fetch triggers POST with legalType: PRIVATE for allowed refreshing types only (never business/email)
    const reqs = await api.requirements('q_krw');
    assert.deepEqual(reqs.map((t) => t.type), ['south_korean_paygate']);
    assert.deepEqual(reqs[0].fields.map((f) => f.key), ['bankCode', 'dateOfBirth'], 'PRIVATE-only dateOfBirth preserved and legalType stripped');
    const postReqs = calls.filter((c) => c.method === 'POST' && c.path.endsWith('/account-requirements'));
    assert.equal(postReqs.length, 1, 'business and email types were not POST-refreshed');
    assert.deepEqual(postReqs[0].body, { type: 'south_korean_paygate', details: { legalType: 'PRIVATE' } });

    // Dynamic requirements refresh with current values always forces legalType: PRIVATE
    await api.requirements('q_krw', { type: 'south_korean_paygate', holder: 'Kim Min', details: { bankCode: '001' } });
    assert.equal(calls.at(-1).body.details.legalType, 'PRIVATE');

    // createRecipient always injects legalType: PRIVATE on the wire even if caller omitted it or tried another casing
    await api.createRecipient({ currency: 'KRW', type: 'south_korean_paygate', holder: 'Kim Min', details: { bankCode: '001', dateOfBirth: '1990-01-01' } });
    const createCall = calls.find((c) => c.method === 'POST' && c.path === '/v1/accounts');
    assert.equal(createCall.body.details.legalType, 'PRIVATE');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('payoutRequirements and prepareRecipient reject business types & non-PRIVATE legalType (flat/dotted/nested) before any Wise call, and sanitize stale cache', async () => {
  const env = world(), wise = mockWise(true);
  await fixture(env, 'KRW');
  const krOpen = { ...S, payout_recipient_currencies: 'GBP,KRW' };

  // Seed a stale wise_requirements cache row containing legalType, email, and south_korean_paygate_business
  env.DB.sql.prepare('INSERT OR REPLACE INTO wise_requirements (currency, body, fetched_at) VALUES (?, ?, ?)').run(
    'KRW',
    JSON.stringify([
      { type: 'south_korean_paygate', title: 'Local', fields: [{ key: 'legalType', name: 'Type', type: 'radio', required: true, refresh: false }, { key: 'bankCode', name: 'Bank', type: 'text', required: true, refresh: false }] },
      { type: 'south_korean_paygate_business', title: 'Business', fields: [{ key: 'bankCode', name: 'Bank', type: 'text', required: true, refresh: false }] },
      { type: 'email', title: 'Email', fields: [{ key: 'email', name: 'Email', type: 'text', required: true, refresh: false }] },
    ]),
    Date.now(),
  );
  let wiseCalls = 0;
  const spy = {
    ...wise,
    quote: (...a) => { wiseCalls++; return wise.quote(...a); },
    requirements: (...a) => { wiseCalls++; return wise.requirements(...a); },
    createRecipient: (...a) => { wiseCalls++; return wise.createRecipient(...a); },
  };

  // Cached read is sanitized without calling Wise
  const cached = await P.payoutRequirements(env, krOpen, 'u_maker', null, spy);
  assert.equal(wiseCalls, 0);
  assert.deepEqual(cached.types.map((t) => t.type), ['south_korean_paygate']);
  assert.deepEqual(cached.types[0].fields.map((f) => f.key), ['bankCode'], 'legalType stripped even from stale cache');

  // Business types and non-PRIVATE legalType rejected with 400 personal_account_only BEFORE any Wise call
  for (const badBody of [
    { type: 'south_korean_paygate_business', details: { bankCode: '001', accountNumber: '12345678' } },
    { type: 'chinese_local_business', details: { accountNumber: '12345678' } },
    { type: 'south_korean_paygate', details: { legalType: 'BUSINESS', bankCode: '001', accountNumber: '12345678' } },
    { type: 'south_korean_paygate', details: { legaltype: 'business', bankCode: '001', accountNumber: '12345678' } },
    { type: 'south_korean_paygate', details: { 'details.legalType': 'BUSINESS', bankCode: '001', accountNumber: '12345678' } },
    { type: 'south_korean_paygate', details: { nested: { legalType: 'BUSINESS' }, bankCode: '001', accountNumber: '12345678' } },
  ]) {
    await assert.rejects(P.prepareRecipient(env, krOpen, 'u_maker', badBody, spy), (e) => e.status === 400 && e.code === 'personal_account_only', JSON.stringify(badBody));
    await assert.rejects(P.payoutRequirements(env, krOpen, 'u_maker', badBody, spy), (e) => e.status === 400 && e.code === 'personal_account_only', `req ${JSON.stringify(badBody)}`);
  }
  assert.equal(wiseCalls, 0, 'zero Wise calls made for any business type or non-PRIVATE legalType');

  // Valid personal bind succeeds (with or without explicit legalType: PRIVATE) and sends legalType: PRIVATE to Wise
  let sentToWise = null;
  const captureSpy = { ...wise, createRecipient: (a) => { sentToWise = a; return wise.createRecipient(a); } };
  const prep = await P.prepareRecipient(env, krOpen, 'u_maker', { type: 'south_korean_paygate', details: { bankCode: '001', accountNumber: '12345678' } }, captureSpy);
  assert.equal(sentToWise.details.legalType, 'PRIVATE');
  assert.equal(wise.recipients.get(prep.r.id)?.legalType, 'PRIVATE');

  // Direct mockWise rejects non-PRIVATE legalType and business types
  const q = await wise.quote({ target: 'KRW', sourcePence: 10000 });
  assert.deepEqual((await wise.requirements(q.id)).map((t) => t.type), ['south_korean_paygate']);
  assert.deepEqual((await wise.requirements(q.id, { type: 'south_korean_paygate', holder: 'Kim', details: { legalType: 'PRIVATE' } })).map((t) => t.type), ['south_korean_paygate']);
  await assert.rejects(wise.requirements(q.id, { type: 'south_korean_paygate', holder: 'Kim', details: { legalType: 'BUSINESS' } }), (e) => e.code === 'wise_fields');
  await assert.rejects(wise.createRecipient({ currency: 'KRW', type: 'south_korean_paygate', holder: 'Kim', details: { legalType: 'BUSINESS', bankCode: '001', accountNumber: '12345678' } }), (e) => e.code === 'wise_fields');
  await assert.rejects(wise.createRecipient({ currency: 'KRW', type: 'south_korean_paygate_business', holder: 'Kim', details: { bankCode: '001', accountNumber: '12345678' } }), (e) => e.code === 'wise_error');
});

test('free-game & individual payout gating: creators without payout profile can manage free or priced games (#655), W-8BEN-E is rejected, and payouts require an individual profile + tax + KYC', async () => {
  const { updateProjectMeta, getProject } = await import('../src/projects.ts');
  const { sellerBlock } = await import('../src/earnings.ts');
  const env = world(), wise = mockWise(true);
  env.DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_free', 'free@indie.test', 'Free Indie', '', 'user', 'active', 0)");
  env.DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, skill_price_cents, created_at, updated_at) VALUES ('g_free', 'u_free', 'free-game', 'Free Game', 'draft', 0, 0, 0, 0)");

  // Zero payout profile and no creator license: free game updates (price_cents = 0) work; setting a paid price requires a creator license (#658)
  assert.equal(prof(env, 'u_free'), undefined);
  await updateProjectMeta(env, await getProject(env, 'g_free'), { title: 'Free Indie Game', price_cents: 0 });
  const freeProj = await getProject(env, 'g_free');
  assert.equal(freeProj.title, 'Free Indie Game');
  assert.equal(freeProj.price_cents, 0);
  assert.equal(freeProj.skill_price_cents, 0);
  assert.equal(await sellerBlock(env, 'u_free'), null);
  await assert.rejects(updateProjectMeta(env, freeProj, { price_cents: 499 }), (e) => e.code === 'license_required');

  // With a creator license and still zero payout profile: setting a paid price (> 0) works without payout/KYC/tax details (#655)
  env.DB.sql.exec("UPDATE users SET creator = 1 WHERE id = 'u_free'");
  await updateProjectMeta(env, freeProj, { price_cents: 499 });
  assert.equal((await getProject(env, 'g_free')).price_cents, 499);

  // Payout setup / withdrawals still fail closed without an individual payout profile
  await assert.rejects(P.requestPayout(env, S, 'u_free', 10000, wise), (e) => e.code === 'payout_profile_required');

  // Attempting to submit W-8BEN-E is rejected and leaves no payout profile
  await assert.rejects(P.setProfile(env, 'u_free', { legal_name: 'Jane Doe', country: 'GB', tax_form: 'W-8BEN-E', currency: 'GBP', confirm: true, accept: true }, S), (e) => e.status === 400);
  assert.equal(prof(env, 'u_free'), undefined);

  // An individual creator submits a valid W-8BEN profile; payouts still wait for tax + KYC approval
  await P.setProfile(env, 'u_free', { legal_name: 'Jane Doe', country: 'GB', tax_form: 'W-8BEN', currency: 'GBP', confirm: true, accept: true }, S);
  assert.equal(P.eligible(env, await P.profileOf(env, 'u_free')).reason, 'payout_review_pending');
  await assert.rejects(P.requestPayout(env, S, 'u_free', 10000, wise), (e) => e.code === 'payout_review_pending');
});

test('migration 0148 full cleanup: unbinds business recipients, retires orphaned/business payout_recipients, abandons company identity_checks, voids all open account changes, preserves FK & DB integrity', async () => {
  const preSql = new DatabaseSync(':memory:');
  preSql.exec('PRAGMA foreign_keys = ON;');
  const dir = new URL('../migrations/', import.meta.url);
  const allMigs = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  for (const f of allMigs.filter((x) => x < '0148_')) preSql.exec(readFileSync(new URL(f, dir), 'utf8'));

  preSql.exec(`INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES
    ('u_ind', 'ind@x.test', 'Ind', '', 'user', 'active', 0),
    ('u_ind_biz', 'indbiz@x.test', 'IndBiz', '', 'user', 'active', 0),
    ('u_co', 'co@x.test', 'Co', '', 'user', 'active', 0),
    ('u_fin', 'fin@x.test', 'Fin', '', 'user', 'active', 0)`);
  preSql.exec(`INSERT INTO payout_profiles (user_id, legal_name, entity, country, tax_form, currency, wise_recipient_id, recipient_currency, recipient_type, recipient_summary, recipient_verified_at, verification_status, submitted_at, updated_at) VALUES
    ('u_ind', 'Alice Maker', 'individual', 'GB', 'W-8BEN', 'GBP', 'r_ind_ok', 'GBP', 'sort_code', 'sort code ••1234', 100, 'passed', 1, 1),
    ('u_ind_biz', 'Kim Min', 'individual', 'KR', 'W-8BEN', 'KRW', 'r_ind_biz', 'KRW', 'south_korean_paygate_business', 'south korean paygate business ••8888', 100, 'passed', 1, 1),
    ('u_co', 'Acme Ltd', 'company', 'GB', 'W-8BEN-E', 'GBP', 'r_co', 'GBP', 'sort_code', 'sort code ••9999', 100, 'passed', 1, 1)`);
  preSql.exec(`INSERT INTO payout_recipients (id, user_id, currency, type, country, holder, last4, created_at) VALUES
    ('r_ind_ok', 'u_ind', 'GBP', 'sort_code', 'GB', 'Alice Maker', '1234', 100),
    ('r_ind_biz', 'u_ind_biz', 'KRW', 'south_korean_paygate_business', 'KR', 'Kim Min', '8888', 100),
    ('r_co', 'u_co', 'GBP', 'sort_code', 'GB', 'Acme Ltd', '9999', 100)`);
  preSql.exec(`INSERT INTO identity_checks (session_id, user_id, status, url, payee, created_at, updated_at) VALUES
    ('s_ind', 'u_ind', 'approved', NULL, 'individual|GB|Alice Maker', 1, 1),
    ('s_ind_pipe', 'u_ind_biz', 'review', NULL, 'individual|KR|Kim|Min', 1, 1),
    ('s_co_rev', 'u_co', 'review', 'https://didit.example/rev', 'company|GB|Acme Ltd', 1, 1),
    ('s_co_start', 'u_co', 'started', 'https://didit.example/start', 'company|GB|Acme Ltd', 2, 2)`);
  preSql.exec(`INSERT INTO wise_requirements (currency, body, fetched_at) VALUES ('KRW', '[]', 1)`);
  preSql.exec(`INSERT INTO payout_changes (id, owner_id, project_id, by_user, kind, payload, summary, status, created_at, expires_at) VALUES
    ('pc_prof_co', 'u_co', 'g1', 'u_fin', 'profile', '{"legal_name":"Acme Ltd","entity":"company","country":"GB","tax_form":"W-8BEN-E","currency":"GBP"}', 'co', 'pending', 1, 9999999999999),
    ('pc_prof_ok', 'u_ind', 'g1', 'u_fin', 'profile', '{"legal_name":"Alice M","entity":"individual","country":"GB","tax_form":"W-8BEN","currency":"GBP"}', 'ind', 'pending', 1, 9999999999999),
    ('pc_acct_biz', 'u_ind_biz', 'g1', 'u_fin', 'account', '{"r":{"id":"r_chg_biz","type":"south_korean_paygate_business","currency":"KRW"},"type":"south_korean_paygate_business","holder":"Kim Min","currency":"KRW"}', 'biz', 'pending', 1, 9999999999999),
    ('pc_acct_sc', 'u_ind', 'g1', 'u_fin', 'account', '{"r":{"id":"r_chg_sc","type":"sort_code","currency":"GBP"},"type":"sort_code","holder":"Alice Maker","currency":"GBP"}', 'sc', 'applying', 1, 9999999999999),
    ('pc_acct_co', 'u_co', 'g1', 'u_fin', 'account', '{"r":{"id":"r_chg_co","type":"sort_code","currency":"GBP"},"type":"sort_code","holder":"Acme Ltd","currency":"GBP"}', 'coacct', 'pending', 1, 9999999999999)`);

  for (const f of allMigs.filter((x) => x >= '0148_')) preSql.exec(readFileSync(new URL(f, dir), 'utf8'));

  assert.deepEqual(preSql.prepare('PRAGMA integrity_check').all().map((r) => r.integrity_check), ['ok']);
  assert.deepEqual(preSql.prepare('PRAGMA foreign_key_check').all(), []);
  assert.ok(!preSql.prepare('PRAGMA table_info(payout_profiles)').all().some((c) => c.name === 'entity'));

  // u_co deleted; u_ind kept intact; u_ind_biz kept with business recipient unbound
  assert.deepEqual(preSql.prepare('SELECT user_id FROM payout_profiles ORDER BY user_id').all().map((r) => r.user_id), ['u_ind', 'u_ind_biz']);
  const pInd = preSql.prepare("SELECT * FROM payout_profiles WHERE user_id = 'u_ind'").get();
  assert.equal(pInd.wise_recipient_id, 'r_ind_ok');
  const pBiz = preSql.prepare("SELECT * FROM payout_profiles WHERE user_id = 'u_ind_biz'").get();
  assert.deepEqual(
    [pBiz.wise_recipient_id, pBiz.recipient_currency, pBiz.recipient_type, pBiz.recipient_summary, pBiz.recipient_verified_at, pBiz.verification_status],
    [null, null, null, null, null, null],
  );

  // Orphaned company and unbound business payout_recipients are stamped replaced_at and cleanly retired
  const rcpts = Object.fromEntries(preSql.prepare('SELECT id, replaced_at, deactivated_at FROM payout_recipients').all().map((r) => [r.id, r]));
  assert.equal(rcpts.r_ind_ok.replaced_at, null);
  assert.ok(rcpts.r_ind_biz.replaced_at > 0);
  assert.ok(rcpts.r_co.replaced_at > 0);
  const deactivated = [];
  const stmt = (q, args = []) => ({
    bind: (...a) => stmt(q, a),
    first: async () => preSql.prepare(q).get(...args) ?? null,
    all: async () => ({ results: preSql.prepare(q).all(...args) }),
    run: async () => { const r = preSql.prepare(q).run(...args); return { meta: { changes: Number(r.changes) } }; },
  });
  const retiredCount = await P.retireRecipients({ DB: { prepare: (q) => stmt(q) } }, { deactivateRecipient: async (id) => { deactivated.push(id); } });
  assert.equal(retiredCount, 2);
  assert.deepEqual(deactivated.sort(), ['r_co', 'r_ind_biz']);

  // identity_checks: individual| stripped (preserving pipe in name), company|% open checks abandoned & url cleared
  assert.equal(preSql.prepare("SELECT payee FROM identity_checks WHERE session_id = 's_ind'").get().payee, 'GB|Alice Maker');
  assert.equal(preSql.prepare("SELECT payee FROM identity_checks WHERE session_id = 's_ind_pipe'").get().payee, 'KR|Kim|Min');
  for (const sid of ['s_co_rev', 's_co_start']) {
    const row = preSql.prepare('SELECT status, url, reason FROM identity_checks WHERE session_id = ?').get(sid);
    assert.equal(row.status, 'abandoned');
    assert.equal(row.url, null);
    assert.match(row.reason, /individual/i);
  }

  // wise_requirements purged; all open kind='account' changes and company/W-8BEN-E profile changes voided
  assert.equal(preSql.prepare('SELECT COUNT(*) AS n FROM wise_requirements').get().n, 0);
  const statuses = Object.fromEntries(preSql.prepare('SELECT id, status, recipient_retired_at FROM payout_changes').all().map((r) => [r.id, r]));
  assert.equal(statuses.pc_prof_co.status, 'void');
  assert.equal(statuses.pc_prof_ok.status, 'pending');
  assert.equal(statuses.pc_acct_biz.status, 'void');
  assert.equal(statuses.pc_acct_biz.recipient_retired_at, null);
  assert.equal(statuses.pc_acct_sc.status, 'void');
  assert.equal(statuses.pc_acct_co.status, 'void');
});

test('prototype pollution resistance: nest() and payoutRequirements() reject __proto__/constructor/prototype and empty dot segments with zero Object.prototype mutation', async () => {
  const nested = nest({
    '__proto__.polluted_nest': 'YES',
    'constructor.prototype.polluted_ctor': 'YES',
    'CONSTRUCTOR.PROTOTYPE.polluted_upper': 'YES',
    'a.__proto__.polluted_mid': 'YES',
    'a..b': 'empty_mid',
    '.leading': 'empty_lead',
    'trailing.': 'empty_trail',
    '': 'empty',
    'address.city': 'London',
    bankCode: '001',
  });
  assert.equal(({}).polluted_nest, undefined);
  assert.equal(({}).polluted_ctor, undefined);
  assert.equal(({}).polluted_upper, undefined);
  assert.equal(({}).polluted_mid, undefined);
  assert.deepEqual(nested, { address: { city: 'London' }, bankCode: '001' });

  // End-to-end through payoutRequirements -> cleanDetails -> live wise().requirements() -> nest()
  const env = world();
  await fixture(env, 'GBP');
  const sentBodies = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url), method = init.method || 'GET', body = init.body ? JSON.parse(String(init.body)) : null;
    sentBodies.push({ method, path: new URL(u).pathname, body });
    if (u.includes('/quotes') && !u.endsWith('/account-requirements')) {
      return new Response(JSON.stringify({ id: 'q_proto_1', sourceCurrency: 'GBP', targetCurrency: 'GBP', rate: 1, expirationTime: new Date(Date.now() + 600000).toISOString(), paymentOptions: [{ payIn: 'BALANCE', payOut: 'BANK_TRANSFER', sourceAmount: 100.2, targetAmount: 100, fee: { total: 0.2 }, disabled: false }] }), { status: 200 });
    }
    if (u.endsWith('/account-requirements')) {
      return new Response(JSON.stringify([{ type: 'sort_code', title: 'Local', fields: [{ name: 'Sort code', group: [{ key: 'sortCode', type: 'text', required: true }] }] }]), { status: 200 });
    }
    throw new Error(`unexpected fetch ${method} ${u}`);
  };
  try {
    const liveApi = wiseClient({ WISE_API_BASE: 'https://api.wise-sandbox.com', WISE_API_TOKEN: 'tok', WISE_PROFILE_ID: '12345' });
    await P.payoutRequirements(env, S, 'u_maker', {
      type: 'sort_code',
      details: {
        '__proto__.polluted_via_payoutRequirements': 'YES',
        'constructor.prototype.polluted_via_ctor': 'YES',
        'legalType.': 'PRIVATE',
        'legalType.x': 'PRIVATE',
        'a..b': 'drop',
        sortCode: '040004',
      },
    }, liveApi);
    assert.equal(({}).polluted_via_payoutRequirements, undefined);
    assert.equal(({}).polluted_via_ctor, undefined);
    const reqPost = sentBodies.find((c) => c.method === 'POST' && c.path.endsWith('/account-requirements'));
    assert.deepEqual(reqPost.body.details, { sortCode: '040004', legalType: 'PRIVATE' });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('live wise() enforces business-type and flat/dotted/nested/padded legalType guards before any HTTP call (parity with mockWise)', async () => {
  let fetchCalls = 0;
  const wireBodies = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    fetchCalls++;
    const body = init.body ? JSON.parse(String(init.body)) : null;
    wireBodies.push({ path: new URL(String(url)).pathname, body });
    if (String(url).endsWith('/account-requirements')) {
      return new Response(JSON.stringify([{ type: 'south_korean_paygate', title: 'Bank', fields: [] }]), { status: 200 });
    }
    if (String(url).endsWith('/v1/accounts')) {
      return new Response(JSON.stringify({ id: 77701, currency: body.currency, type: body.type, country: 'KR', confirmations: { outcomes: [] } }), { status: 200 });
    }
    if (String(url).includes('/v2/accounts/77701')) {
      return new Response(JSON.stringify({ details: { hashedByLooseHashAlgorithm: 'h_77701' } }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  try {
    const liveApi = wiseClient({ WISE_API_BASE: 'https://api.wise-sandbox.com', WISE_API_TOKEN: 'tok', WISE_PROFILE_ID: '12345' });
    for (const bizType of ['south_korean_paygate_business', 'chinese_local_business', 'BUSINESS_WIRE']) {
      await assert.rejects(liveApi.requirements('q1', { type: bizType, holder: 'Kim', details: { bankCode: '001' } }), (e) => e.status === 400 && e.code === 'wise_error');
      await assert.rejects(liveApi.createRecipient({ currency: 'KRW', type: bizType, holder: 'Kim', details: { bankCode: '001' } }), (e) => e.status === 400 && e.code === 'wise_error');
    }
    for (const badDetails of [
      { legalType: 'BUSINESS', bankCode: '001' },
      { 'details.legalType': 'BUSINESS', bankCode: '001' },
      { details: { legalType: 'BUSINESS' }, bankCode: '001' },
      { items: [{ legalType: 'BUSINESS' }], bankCode: '001' },
      { ' legalType ': 'BUSINESS', bankCode: '001' },
      { 'legalType.x': 'BUSINESS', bankCode: '001' },
      { 'legalType.': 'BUSINESS', bankCode: '001' },
      { legalType: 'PRIVATE', 'details.legalType': 'BUSINESS', bankCode: '001' },
      { legalType: { value: 'BUSINESS' }, bankCode: '001' },
    ]) {
      await assert.rejects(liveApi.requirements('q1', { type: 'south_korean_paygate', holder: 'Kim', details: badDetails }), (e) => e.status === 400 && e.code === 'wise_fields');
      await assert.rejects(liveApi.createRecipient({ currency: 'KRW', type: 'south_korean_paygate', holder: 'Kim', details: badDetails }), (e) => e.status === 400 && e.code === 'wise_fields');
    }
    assert.equal(fetchCalls, 0, 'zero HTTP calls made for any business type or non-PRIVATE legalType');

    // Valid call with redundant dotted/nested PRIVATE legalType strips nested copies and sends only top-level legalType=PRIVATE
    await liveApi.createRecipient({ currency: 'KRW', type: 'south_korean_paygate', holder: 'Kim', details: { 'details.legalType': 'PRIVATE', details: { legalType: 'PRIVATE' }, bankCode: '001' } });
    const createBody = wireBodies.find((b) => b.path === '/v1/accounts')?.body;
    assert.equal(createBody.details.legalType, 'PRIVATE');
    assert.equal(createBody.details.details?.legalType, undefined);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('stale cache sanitization drops non-PRIVATE types not named *business*, input hardening rejects padded/dotted legalType & non-string type, and applyRecipient/recipientBlock lock down business routes', async () => {
  const env = world(), wise = mockWise(true);
  await fixture(env, 'KRW');
  const krOpen = { ...S, payout_recipient_currencies: 'GBP,KRW' };

  // Seed stale cache with corporate_only_route (values=['BUSINESS']) and corporate_only_raw (valuesAllowed=['business'])
  env.DB.sql.prepare('INSERT OR REPLACE INTO wise_requirements (currency, body, fetched_at) VALUES (?, ?, ?)').run(
    'KRW',
    JSON.stringify([
      { type: 'south_korean_paygate', title: 'Local', fields: [{ key: 'legalType', name: 'Type', type: 'radio', required: true, refresh: false, values: [{ key: 'PRIVATE', name: 'Person' }, { key: 'BUSINESS', name: 'Business' }] }, { key: 'bankCode', name: 'Bank', type: 'text', required: true, refresh: false }] },
      { type: 'corporate_only_route', title: 'Corporate', fields: [{ key: 'legalType', name: 'Type', type: 'radio', required: true, refresh: false, values: [{ key: 'BUSINESS', name: 'Business' }] }, { key: 'accountNumber', name: 'Account', type: 'text', required: true, refresh: false }] },
      { type: 'corporate_only_raw', title: 'Corporate Raw', fields: [{ key: 'LegalType', name: 'Type', type: 'radio', required: true, refresh: false, valuesAllowed: [{ key: 'business', name: 'Business' }] }, { key: 'accountNumber', name: 'Account', type: 'text', required: true, refresh: false }] },
    ]),
    Date.now(),
  );
  let wiseCalls = 0;
  const spy = {
    ...wise,
    quote: (...a) => { wiseCalls++; return wise.quote(...a); },
    requirements: (...a) => { wiseCalls++; return wise.requirements(...a); },
    createRecipient: (...a) => { wiseCalls++; return wise.createRecipient(...a); },
    transferRequirements: (...a) => { wiseCalls++; return wise.transferRequirements(...a); },
  };

  const cached = await P.payoutRequirements(env, krOpen, 'u_maker', null, spy);
  assert.equal(wiseCalls, 0);
  assert.deepEqual(cached.types.map((t) => t.type), ['south_korean_paygate']);
  assert.deepEqual(cached.types[0].fields.map((f) => f.key), ['bankCode']);

  // Input hardening: padded key, dotted legalType.* keys, and non-string current.type fail closed with 0 Wise calls
  for (const badBody of [
    { type: 'south_korean_paygate', details: { ' legalType ': 'BUSINESS', bankCode: '001' } },
    { type: 'south_korean_paygate', details: { 'legalType.': 'BUSINESS', bankCode: '001' } },
    { type: 'south_korean_paygate', details: { 'legalType.x': 'BUSINESS', bankCode: '001' } },
    { type: ['south_korean_paygate_business'], details: {} },
  ]) {
    await assert.rejects(P.payoutRequirements(env, krOpen, 'u_maker', badBody, spy), (e) => e.status === 400 && e.code === 'personal_account_only', JSON.stringify(badBody));
  }
  await assert.rejects(P.payoutRequirements(env, krOpen, 'u_maker', { type: 123, details: {} }, spy), (e) => e.status === 400 && e.code === 'bad_request');
  for (const badDetails of [
    { ' legalType ': 'BUSINESS', bankCode: '001', accountNumber: '12345678' },
    { 'legalType.': 'BUSINESS', bankCode: '001', accountNumber: '12345678' },
    { 'legalType.x': 'BUSINESS', bankCode: '001', accountNumber: '12345678' },
  ]) {
    await assert.rejects(P.prepareRecipient(env, krOpen, 'u_maker', { type: 'south_korean_paygate', details: badDetails }, spy), (e) => e.status === 400 && e.code === 'personal_account_only');
  }
  assert.equal(wiseCalls, 0, 'zero Wise calls for all malformed/hardened inputs');

  // Empty/missing current.type ({} and { type: '' }) still performs initial GET
  const emptyObj = await P.payoutRequirements(env, krOpen, 'u_maker', {}, wise);
  assert.deepEqual(emptyObj.types.map((t) => t.type), ['south_korean_paygate']);
  const emptyStr = await P.payoutRequirements(env, krOpen, 'u_maker', { type: '' }, wise);
  assert.deepEqual(emptyStr.types.map((t) => t.type), ['south_korean_paygate']);

  // Direct applyRecipient lockdown: rejects business types (prep.type or prep.r.type) and disallowed routes before Wise/DB write
  const basePrep = { r: { id: '888001', currency: 'KRW', type: 'south_korean_paygate_business', country: 'KR', verifications: [] }, type: 'south_korean_paygate_business', last4: '4321', holder: 'Sandbox Test Creator', currency: 'KRW', quoteId: 'q1', at: Date.now() };
  await assert.rejects(P.applyRecipient(env, krOpen, 'u_maker', basePrep, spy), (e) => e.status === 400 && e.code === 'personal_account_only');
  await assert.rejects(P.applyRecipient(env, krOpen, 'u_maker', { ...basePrep, type: 'chinese_local_business', r: { ...basePrep.r, type: 'chinese_local_business' } }, spy), (e) => e.status === 400 && e.code === 'personal_account_only');
  await assert.rejects(P.applyRecipient(env, krOpen, 'u_maker', { ...basePrep, type: 'south_korean_paygate', r: { ...basePrep.r, type: 'south_korean_paygate_business' } }, spy), (e) => e.status === 400 && e.code === 'personal_account_only');
  await assert.rejects(P.applyRecipient(env, krOpen, 'u_maker', { ...basePrep, type: 'email', r: { ...basePrep.r, type: 'email' } }, spy), (e) => e.status === 409 && e.code === 'payout_route_unsupported');
  await assert.rejects(P.applyRecipient(env, krOpen, 'u_maker', { ...basePrep, type: 'chinese_wechatpay', r: { ...basePrep.r, type: 'chinese_wechatpay' } }, spy), (e) => e.status === 409 && e.code === 'payout_route_unsupported');
  assert.equal(wiseCalls, 0);
  assert.equal(prof(env).wise_recipient_id, null);

  // recipientBlock: even if a profile somehow already carries a business recipient_type, requestPayout refuses with recipient_invalid
  await sell(env, { priceCents: 20000 });
  clear(env);
  env.DB.sql.exec("UPDATE payout_profiles SET wise_recipient_id = '777111', recipient_currency = 'KRW', recipient_type = 'south_korean_paygate_business', recipient_summary = 'biz', recipient_verified_at = 1, recipient_usable_at = 0, verification_status = 'passed' WHERE user_id = 'u_maker'");
  await assert.rejects(P.requestPayout(env, krOpen, 'u_maker', 10000, spy), (e) => e.status === 409 && e.code === 'recipient_invalid');
});



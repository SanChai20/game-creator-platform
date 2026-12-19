// Regression tests for the 2026-12-19 review of payouts, balances, identity and tax review (zone A).
// Real migrations, in-memory SQLite, the in-memory Wise (src/wise.ts mockWise). No network: fetch throws.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);
globalThis.fetch = async (u) => { throw new Error(`no network in tests: ${u}`); };
const { recordPurchase } = await import('../src/earnings.ts');
const P = await import('../src/payouts.ts');
const { mockWise } = await import('../src/wise.ts');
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
  const batch = async (list) => { sql.exec('BEGIN'); try { const out = []; for (const s of list) out.push(await s.run()); sql.exec('COMMIT'); return out; } catch (e) { sql.exec('ROLLBACK'); throw e; } };
  return { prepare: (q) => stmt(q), batch, sql };
}
const DEFAULTS = Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v]));
const S = { ...DEFAULTS, payouts_enabled: true, payout_reserve_floor_set: true, payout_reserve_floor_cents: 100000, payout_first_review: false, new_creator_reserve_set: true };
/** Settings with cash prizes on (jam-prizes.ts and the payout gates also read the stored switches). */
const SP = { ...S, jam_cash_prizes_enabled: true, wise_prize_purpose: 'verification.transfers.purpose.other' };

function world() {
  const DB = d1();
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_maker', 'm@x.test', 'Maker', '', 'user', 'active', 0)");
  DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'Game', 'live', 1000, 0, 0)");
  return { DB, WISE_API_BASE: 'mock', STRIPE_SECRET_KEY: 'sk_test_x' };
}
let n = 0;
const sell = (env, s = S) => { ++n; env.DB.sql.prepare("INSERT OR IGNORE INTO users (id, email, name, pw_hash, role, status, created_at) VALUES (?, ?, 'Buyer', '', 'user', 'active', 0)").run('u_b' + n, 'b' + n + '@buyer.test'); return recordPurchase(env, s, { userId: 'u_b' + n, projectId: 'g1', ownerId: 'u_maker', title: 'Game', priceCents: 1000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_' + n, paymentIntent: 'pi_' + n }); };
const clear = (env) => env.DB.sql.exec('UPDATE creator_ledger SET available_at = 0');
const payout = (env, id) => env.DB.sql.prepare('SELECT * FROM payouts WHERE id = ?').get(id);
/** A creator ready to withdraw: the sandbox fixture, a GBP sort-code account, `sales` sales of £10 cleared. */
async function ready(env, wise, sales = 12, s = S) {
  await P.seedFixtureCreator(env, 'admin', 'u_maker');
  await P.bindRecipient(env, s, 'u_maker', { type: 'sort_code', details: { sortCode: '040004', accountNumber: '12345678' } }, wise);
  for (let i = 0; i < sales; i++) await sell(env, s);
  clear(env);
}
const code = (c) => (e) => e.code === c;

// ---- A6 (= F1): real surnames are not company names --------------------------------------------------------------

test('A6: personal names that are also company words pass; abbreviated legal forms are still refused', () => {
  const base = { country: 'GB', tax_form: 'W-8BEN', currency: 'GBP' };
  for (const n of ['Michael Holding', 'Thomas Holding', 'Mary Holdings', 'Ronald Corp', 'Corp Nguyen', 'Anna Company', 'Li Studio', 'John Studios',
    'Sam Foundation', 'Anna Limited', 'Pty Singh', 'Grace Enterprise', 'Jane Smith']) {
    assert.equal(P.looksLikeCompany(n), false, n);
    assert.equal(P.checkProfile({ ...base, legal_name: n }, S).legal_name, n);
  }
  for (const n of ['Holding Ventures Ltd', 'Acme Ltd.', 'Foo, Inc.', 'Bar LLC', 'Baz L.L.C.', 'Qux LLP', 'Nova PLC', 'Baz GmbH', 'Pixel S.r.l.', 'Jean-Luc S.A.R.L', 'Qux Pty Ltd']) {
    assert.throws(() => P.checkProfile({ ...base, legal_name: n }, S), code('company_legal_name'), n);
  }
});

// ---- shared helpers for the cash-prize cases ----------------------------------------------------------------------
const F = await import('../src/settlement.ts');
const J = await import('../src/jam-prizes.ts');
const { createHash } = await import('node:crypto');
/** The settings table as src/settlement.ts and the prize gates read it: payouts and cash prizes on. */
function storeSettings(env, s = SP) {
  for (const k of ['jam_cash_prizes_enabled', 'payouts_enabled', 'payout_reserve_floor_set', 'payout_reserve_floor_cents', 'payout_first_review', 'new_creator_reserve_set', 'wise_prize_purpose'])
    env.DB.sql.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, 0) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, JSON.stringify(s[k]));
}
let an = 0;
/** A fulfilled cash award of `pence` for u_maker's game g1, credited through the real claim flow and cleared. */
async function prize(env, pence = 20000) {
  const id = 'aw_' + (++an), t = Date.now() - 40 * 86400000;
  env.DB.sql.exec(`INSERT OR IGNORE INTO jams (id, slug, host_id, kind, title, starts_at, ends_at, voting_ends_at, featured, status, created_at, judging_mode, results_status, results_frozen_at) VALUES ('jam1', 'jam1', 'admin', 'jam', 'Winter Jam', ${t - 9e8}, ${t - 5e8}, ${t - 1e8}, 1, 'active', ${t - 9e8}, 'jury', 'frozen', ${t})`);
  env.DB.sql.exec(`INSERT INTO jam_prizes (id, jam_id, slot_key, track, rank_from, rank_to, kind, label_i18n, amount_pence, created_at) VALUES ('pz_${an}', 'jam1', 'slot${an}', 'overall', ${an}, ${an}, 'cash_gbp', '{"en":"Cash"}', ${pence}, ${t})`);
  env.DB.sql.exec(`INSERT INTO jam_awards (id, jam_id, prize_id, project_id, user_id, rank, kind, amount_pence, status, claim_due_at, created_at, updated_at) VALUES ('${id}', 'jam1', 'pz_${an}', 'g1', 'u_maker', ${an}, 'cash_gbp', ${pence}, 'awaiting_claim', ${Date.now() + 9e9}, ${t}, ${t})`);
  await J.claimCashAward(env, 'u_maker', id, { rulesAccepted: true, age18Confirmed: true, mfaVerified: true });
  clear(env);
  return id;
}
/** Points the open settlement's link at a known token (the real one is only in the email). */
function linkToken(env, tok = 'tok123tok123tok123tok123tok1') {
  env.DB.sql.prepare("UPDATE final_settlements SET link_hash = ?, link_expires_at = ? WHERE user_id = 'u_maker' AND status = 'open'").run(createHash('sha256').update(tok).digest('hex'), Date.now() + 9e8);
  return tok;
}

// ---- A1: a final settlement pays sales earnings and an unclaimed cash prize as two payments -----------------------

test('A1: a final settlement with a cleared cash prize pays sales earnings, then the prize, each as its own final withdrawal', async () => {
  const env = world(), wise = mockWise(true);
  env.DEV_MAIL = '1'; env.DEPLOY_DRIVER = 'local';
  storeSettings(env);
  await ready(env, wise, 12, SP);           // £102 of sales
  await prize(env, 20000);                  // £200 cash prize
  const a = await F.allocation(env, SP, 'u_maker', null);
  assert.equal(a.payable_now, 30200);
  assert.deepEqual(a.payable_parts, { royalty: 10200, prize: 20000 });
  await F.startSettlement(env, 'admin', 'u_maker', 'Agreement ended');
  const tok = linkToken(env);
  // first payment: the sales earnings (it used to ask for £302 as one sales withdrawal and was refused)
  const q1 = await F.linkQuote(env, tok, wise);
  assert.equal(q1.payout_kind, 'royalty');
  assert.equal(q1.amount_pence, 10200);
  assert.equal((await F.linkAuthorize(env, tok, q1.id, wise)).authorized, true);
  await P.runPayouts(env, SP, wise);
  assert.ok(['funding', 'sent'].includes(payout(env, q1.id).status), payout(env, q1.id).status);
  env.DB.sql.prepare("UPDATE payouts SET status = 'sent', sent_at = ? WHERE id = ?").run(Date.now(), q1.id);
  // the round sends the second link at once, not a week after the first
  const r = await F.settlementRounds(env, SP);
  assert.equal(r.links, 1, JSON.stringify(r));
  const tok2 = linkToken(env, 'tok456tok456tok456tok456tok4');
  // second payment: the prize, below the £150 prize floor would not matter either (a final withdrawal has no minimum)
  const q2 = await F.linkQuote(env, tok2, wise);
  assert.equal(q2.payout_kind, 'prize');
  assert.equal(q2.amount_pence, 20000);
  assert.equal(payout(env, q2.id).final, 1);
  assert.equal((await F.linkAuthorize(env, tok2, q2.id, wise)).authorized, true);
});

test('A1: the final prize payment is not held to the £150 prize floor', async () => {
  const env = world(), wise = mockWise(true);
  env.DEV_MAIL = '1'; env.DEPLOY_DRIVER = 'local';
  storeSettings(env);
  await ready(env, wise, 0, SP);
  await prize(env, 20000);
  // £150 of the £200 prize was withdrawn before the account ended: £50 is left
  const w = await P.requestPayout(env, SP, 'u_maker', 15000, wise, { payoutKind: 'prize' });
  await P.authorizePayout(env, 'u_maker', w.id, wise, SP);
  env.DB.sql.prepare("UPDATE payouts SET status = 'sent', sent_at = ? WHERE id = ?").run(Date.now(), w.id);
  const a = await F.allocation(env, SP, 'u_maker', null);
  assert.deepEqual(a.payable_parts, { royalty: 0, prize: 5000 });
  await F.startSettlement(env, 'admin', 'u_maker', 'Agreement ended');
  const q = await F.linkQuote(env, linkToken(env), wise);
  assert.equal(q.payout_kind, 'prize');
  assert.equal(q.amount_pence, 5000);
});

// ---- A2: a quote that expires while a transfer waits for cash is quoted again, not cancelled as "below" ----------

for (const variant of ['floating', 'fixed']) test(`A2: a EUR withdrawal waiting for cash past its ${variant} quote is quoted again and sent once cash is there`, async () => {
  const env = world(), wise = mockWise(true);
  await ready(env, wise);
  env.DB.sql.exec("UPDATE payout_profiles SET currency = 'EUR'");
  await P.bindRecipient(env, S, 'u_maker', { type: 'iban', details: { IBAN: 'DE89370400440532013000' } }, wise);
  env.DB.sql.exec('UPDATE payout_profiles SET recipient_usable_at = 0');
  const q = await P.requestPayout(env, S, 'u_maker', 10200, wise);
  await P.authorizePayout(env, 'u_maker', q.id, wise, S);
  // Wise's GET quote, as the real client answers it: the first quote's rate guarantee runs out, its amount does not change
  const stale = new Set();
  wise.getQuote = async (id) => ({ ...wise.quotes.get(id), status: 'ACCEPTED', rateType: stale.has(id) && variant === 'floating' ? 'FLOATING' : 'FIXED', rateExpiresAt: stale.has(id) ? Date.now() - 60000 : Date.now() + 3600000 });
  wise.fundAnswer = { status: 'REJECTED', errorCode: 'balance.insufficient-funds' };
  assert.deepEqual(await P.runPayouts(env, S, wise), { insufficient_cash: 1 });
  const first = payout(env, q.id);
  assert.equal(first.status, 'funding');
  stale.add(first.quote_id);
  if (variant === 'floating') env.DB.sql.exec(`UPDATE payouts SET quote_expires_at = ${Date.now() - 13 * 3600000} WHERE id = '${q.id}'`);
  wise.cash = 0;
  await P.runPayouts(env, S, wise);
  const mid = payout(env, q.id);
  assert.notEqual(mid.status, 'canceled', mid.note);
  assert.equal(mid.wise_transfer_id, null, 'the expired transfer was cancelled at Wise');
  assert.notEqual(mid.customer_transaction_id, first.customer_transaction_id, 'a new transfer gets a new idempotency key');
  assert.equal(wise.transfers.get(String(first.wise_transfer_id)).status, 'cancelled');
  // the reservation stays: nothing was given back
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM creator_ledger WHERE kind = 'payout_returned'").get().n, 0);
  // the platform's cash is back: a new quote, a new transfer, funded
  wise.cash = 1_000_000_00;
  await P.runPayouts(env, S, wise);
  const done = payout(env, q.id);
  assert.ok(['funding', 'sent'].includes(done.status) && done.funded_at, JSON.stringify({ s: done.status, h: done.hold_reason }));
  assert.notEqual(done.wise_transfer_id, first.wise_transfer_id);
});

test('A2: a transfer whose live quote delivers less than authorised is still cancelled as below', async () => {
  const env = world(), wise = mockWise(true);
  await ready(env, wise);
  env.DB.sql.exec("UPDATE payout_profiles SET currency = 'EUR'");
  await P.bindRecipient(env, S, 'u_maker', { type: 'iban', details: { IBAN: 'DE89370400440532013000' } }, wise);
  env.DB.sql.exec('UPDATE payout_profiles SET recipient_usable_at = 0');
  const q = await P.requestPayout(env, S, 'u_maker', 10200, wise);
  await P.authorizePayout(env, 'u_maker', q.id, wise, S);
  let less = false;
  wise.getQuote = async (id) => { const x = wise.quotes.get(id); return { ...x, targetAmount: less ? x.targetAmount - 50 : x.targetAmount, status: 'ACCEPTED', rateType: 'FIXED', rateExpiresAt: Date.now() + 3600000 }; };
  wise.fundAnswer = { status: 'REJECTED', errorCode: 'balance.insufficient-funds' };
  await P.runPayouts(env, S, wise);
  less = true;
  await P.runPayouts(env, S, wise);
  assert.equal(payout(env, q.id).status, 'canceled');
  assert.match(payout(env, q.id).note, /fell below/);
});

// ---- A3: a tax review is written only onto the payee the admin was looking at -------------------------------------

test('A3: a tax form record and a tax approval for the payee the admin opened are refused once the creator changed the payee', async () => {
  const env = world();
  const form = (name) => ({ legal_name: name, country: 'GB', tax_form: 'W-8BEN', currency: 'GBP', confirm: true, accept: true });
  const prof = () => env.DB.sql.prepare("SELECT legal_name, tax_form_ref, tax_signed_at, tax_status FROM payout_profiles WHERE user_id = 'u_maker'").get();
  await P.setProfile(env, 'u_maker', form('Alice Example'));
  const seen = { legal_name: 'Alice Example', country: 'GB', tax_form: 'W-8BEN' };
  await P.setProfile(env, 'u_maker', form('Bob Other'));          // the creator changes the payee while the admin looks
  await assert.rejects(P.recordChecks(env, 'admin', 'u_maker', { tax: { form_ref: 'W8-ALICE-001', signed_on: '2026-12-01' } }, undefined, seen), code('payee_changed'));
  await assert.rejects(P.reviewProfile(env, 'admin', 'u_maker', { tax: 'approved' }, seen), code('payee_changed'));
  const p = prof();
  assert.equal(p.legal_name, 'Bob Other');
  assert.equal(p.tax_form_ref, null);
  assert.equal(p.tax_signed_at, null);
  assert.notEqual(p.tax_status, 'approved');
  // the payee the admin is looking at now: recorded and approved
  const bob = { legal_name: 'Bob Other', country: 'GB', tax_form: 'W-8BEN' };
  await P.recordChecks(env, 'admin', 'u_maker', { tax: { form_ref: 'W8-BOB-001', signed_on: '2026-12-01' } }, undefined, bob);
  await P.reviewProfile(env, 'admin', 'u_maker', { tax: 'approved' }, bob);
  assert.equal(prof().tax_form_ref, 'W8-BOB-001');
  assert.equal(prof().tax_status, 'approved');
});

test('A3: a payee change between the read and the write of a tax record still misses', async () => {
  const env = world();
  await P.setProfile(env, 'u_maker', { legal_name: 'Alice Example', country: 'GB', tax_form: 'W-8BEN', currency: 'GBP', confirm: true, accept: true });
  // the creator's change lands between recordChecks reading the profile and writing it
  const DB = env.DB, prep = DB.prepare;
  let fired = false;
  env.DB = { ...DB, batch: async (list) => { if (!fired) { fired = true; DB.sql.exec("UPDATE payout_profiles SET legal_name = 'Bob Other' WHERE user_id = 'u_maker'"); } return DB.batch(list); }, prepare: prep, sql: DB.sql };
  await assert.rejects(P.recordChecks(env, 'admin', 'u_maker', { tax: { form_ref: 'W8-ALICE-001' } }), code('payee_changed'));
  assert.equal(DB.sql.prepare("SELECT tax_form_ref FROM payout_profiles WHERE user_id = 'u_maker'").get().tax_form_ref, null);
});

test('A3: the admin routes refuse a tax review or record that does not say which payee it was for', () => {
  const src = readFileSync(new URL('../src/routes/admin.ts', import.meta.url), 'utf8');
  assert.match(src, /seenPayee\(\(b as \{ payee\?: unknown \}\)\.payee\)/);
  assert.match(src, /recordChecks\(c\.env, me\.id, c\.req\.param\('user'\), b, undefined, seen\)/);
  const ui = readFileSync(new URL('../web/src/pages/Admin.tsx', import.meta.url), 'utf8');
  assert.match(ui, /\/review`, \{ body: \{ \.\.\.\(on \? .*payee: payeeOf\(f\) \}/);
  assert.match(ui, /\/checks`, \{ body: \{ \.\.\.body, payee: payeeOf\(chk\.f\) \} \}/);
});

// ---- A4: what is left of a cash prize below the prize floor can be withdrawn whole -------------------------------

test('A4: £50 left of a £200 prize after a £150 withdrawal is withdrawn whole; a part of it is refused; the floor is unchanged', async () => {
  const env = world(), wise = mockWise(true);
  storeSettings(env);
  await ready(env, wise, 12, SP);
  await prize(env, 20000);
  // the floor still holds for a part withdrawal of a prize above it
  await assert.rejects(P.requestPayout(env, SP, 'u_maker', 10000, wise, { payoutKind: 'prize' }), code('payout_amount'));
  const w = await P.requestPayout(env, SP, 'u_maker', 15000, wise, { payoutKind: 'prize' });
  await P.authorizePayout(env, 'u_maker', w.id, wise, SP);
  env.DB.sql.prepare("UPDATE payouts SET status = 'sent', sent_at = ? WHERE id = ?").run(Date.now(), w.id);
  assert.equal((await P.withdrawable(env, SP, 'u_maker', Date.now(), 'prize')).available, 5000);
  await assert.rejects(P.requestPayout(env, SP, 'u_maker', 3000, wise, { payoutKind: 'prize' }), code('payout_amount'));
  const rest = await P.requestPayout(env, SP, 'u_maker', 5000, wise, { payoutKind: 'prize' });
  assert.equal(rest.amount_pence, 5000);
  assert.equal(rest.payout_kind, 'prize');
  assert.equal((await P.authorizePayout(env, 'u_maker', rest.id, wise, SP)).authorized, true);
  assert.equal(P.PRIZE_MIN_PENCE, 15000);
});

// ---- A5: a sandbox identity result never passes identity on a deployment that pays real money --------------------

test('A5: a simulated sandbox pass goes to review on a live deployment, and still passes on a sandbox one', async () => {
  const I = await import('../src/identity.ts');
  const run = async (live) => {
    const env = { ...world(), ...(live ? { WISE_API_BASE: 'https://api.wise.com', STRIPE_SECRET_KEY: 'sk_live_x' } : { WISE_API_BASE: 'https://api.sandbox.transferwise.tech', STRIPE_SECRET_KEY: 'sk_test_x' }), IDENTITY_REF_KEY: 'k'.repeat(32), DIDIT_API_KEY: 'x', DIDIT_WORKFLOW_ID: 'w' };
    await P.setProfile(env, 'u_maker', { legal_name: 'Alice Example', country: 'GB', tax_form: 'W-8BEN', currency: 'GBP', confirm: true, accept: true });
    env.DB.sql.exec("INSERT INTO identity_checks (session_id, user_id, status, url, payee, created_at, updated_at) VALUES ('s1', 'u_maker', 'started', 'https://x', 'GB|Alice Example', 1, 1)");
    const r = await I.applyDecision(env, { session_id: 's1', vendor_data: 'u_maker', status: 'Approved', environment: 'sandbox' });
    return { r, p: env.DB.sql.prepare("SELECT identity_status, tier2_status FROM payout_profiles WHERE user_id = 'u_maker'").get() };
  };
  assert.equal(P.fixturesAllowed({ WISE_API_BASE: 'https://api.wise.com', STRIPE_SECRET_KEY: 'sk_live_x' }), false);
  const live = await run(true);
  assert.equal(live.r.status, 'review');
  assert.notEqual(live.p.identity_status, 'approved');
  assert.notEqual(live.p.tier2_status, 'approved');
  const sandbox = await run(false);
  assert.equal(sandbox.r.status, 'approved');
  assert.equal(sandbox.p.tier2_status, 'approved');
});

// ---- A7: a funding Wise answered CREATED drops a deadline left by an earlier reason -------------------------------

test('A7: a transfer whose funding Wise answered CREATED is not cancelled under the deadline of the creator step before it', async () => {
  const env = world(), wise = mockWise(true);
  await ready(env, wise);
  const q = await P.requestPayout(env, S, 'u_maker', 10200, wise);
  await P.authorizePayout(env, 'u_maker', q.id, wise, S);
  wise.fundAnswer = { status: 'REJECTED', errorCode: 'balance.insufficient-funds' };
  await P.runPayouts(env, S, wise);
  // a creator step held it before funding, with its deadline
  env.DB.sql.exec(`UPDATE payouts SET hold_reason = 'prefund:identity_check', action_due_at = ${Date.now() + 60000} WHERE id = '${q.id}'`);
  wise.fundAnswer = { status: 'CREATED' };
  await P.runPayouts(env, S, wise);
  assert.match(payout(env, q.id).hold_reason, /^fund_created:/);
  assert.equal(payout(env, q.id).action_due_at, null, 'the old deadline is gone');
  // even a deadline put back on the row (an older run) does not cancel a payment in progress
  env.DB.sql.exec(`UPDATE payouts SET action_due_at = ${Date.now() - 1000} WHERE id = '${q.id}'`);
  await P.runPayouts(env, S, wise);
  const p = payout(env, q.id);
  assert.equal(p.status, 'funding');
  assert.notEqual((await wise.getTransfer(p.wise_transfer_id)).status, 'cancelled');
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM creator_ledger WHERE kind = 'payout_returned'").get().n, 0);
});

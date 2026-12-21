// External payment review, 2026-12-13 (progress notes before the final report). Each test reproduces one finding against
// main as it was and holds the fix. Real migrations, in-memory SQLite, the in-memory Wise; Stripe is stubbed. Races are
// reproduced by letting another caller run between a read and the write that depends on it (hook below).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';
import { readApiSources } from './helpers/read-api-sources.mjs';

register('./ts-hook.mjs', import.meta.url);
const E = await import('../src/earnings.ts');
const { settleStripeRefunds } = await import('../src/refunds.ts');
const P = await import('../src/payouts.ts');
const W = await import('../src/wise.ts');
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
  // D1 runs one batch at a time, as one transaction: concurrent batches queue here the same way
  let chain = Promise.resolve();
  const one = async (list) => { sql.exec('BEGIN'); try { const out = []; for (const s of list) out.push(await s.run()); sql.exec('COMMIT'); return out; } catch (e) { sql.exec('ROLLBACK'); throw e; } };
  const batch = (list) => { const r = chain.then(() => one(list)); chain = r.catch(() => 0); return r; };
  return { prepare: (q) => stmt(q), batch, sql };
}
const DEFAULTS = Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v]));
const S = { ...DEFAULTS, platform_fee_percent: 15, refund_window_hours: 0, earnings_hold_days: 14, payouts_enabled: true, payout_reserve_floor_set: true, payout_reserve_floor_cents: 100000, payout_first_review: false, new_creator_reserve_set: true };

async function sale() {
  const DB = d1();
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_maker', 'm@x.test', 'Maker', '', 'user', 'active', 0), ('u_buyer', 'b@buyer.test', 'Buyer', '', 'user', 'active', 0)");
  DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'G', 'live', 1000, 0, 0)");
  const env = { DB, WISE_API_BASE: 'mock' };
  await E.recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 1000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_1', paymentIntent: 'pi_1' });
  return env;
}
const row = (env) => env.DB.sql.prepare("SELECT * FROM purchases WHERE payment_intent = 'pi_1'").get();
const kinds = (env) => env.DB.sql.prepare('SELECT kind, amount_cents FROM creator_ledger WHERE ref = ? ORDER BY id').all(row(env).id).map((r) => [r.kind, r.amount_cents]);
const share = (env) => env.DB.sql.prepare('SELECT COALESCE(SUM(amount_cents), 0) AS n FROM creator_ledger WHERE ref = ?').get(row(env).id).n;
const sales = (env) => env.DB.sql.prepare("SELECT sales FROM projects WHERE id = 'g1'").get().sales;
function balanced(env) { for (const r of env.DB.sql.prepare('SELECT entry, SUM(amount) AS s FROM finance_journal GROUP BY entry').all()) assert.equal(r.s, 0, `journal ${r.entry} balances`); }
const dispute = (status, o = {}) => ({ id: 'dp_1', status, amount: 1000, currency: 'gbp', payment_intent: 'pi_1', balance_transactions: [], ...o });
const withdrawn = [{ amount: -1000 }];

// ---- S1: refunds while a dispute or inquiry is open ---------------------------------------------------------------
const R = await import('../src/refunds.ts');
const journalBy = (env) => Object.fromEntries(env.DB.sql.prepare('SELECT account, SUM(amount) AS s FROM finance_journal GROUP BY account').all().map((r) => [r.account, r.s]));
const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');

/** The first read (first/all) whose SQL matches `re` returns what it read, after `fn` has run: another caller commits
 *  between this caller's read and its write. */
function between(env, re, fn) {
  const prep = env.DB.prepare; let done = false;
  env.DB.prepare = (q) => {
    const s = prep(q);
    if (done || !re.test(q)) return s;
    const wrap = (st) => ({ ...st, bind: (...a) => wrap(st.bind(...a)),
      first: async () => { const v = await st.first(); if (!done) { done = true; await fn(); } return v; },
      all: async () => { const v = await st.all(); if (!done) { done = true; await fn(); } return v; } });
    return wrap(s);
  };
}
const SUMS = /SUM\(amount\), 0\) AS n FROM stripe_refunds/;
const succeeded = (env, id, amount) => R.recordStripeRefund(env, { id, status: 'succeeded', amount, currency: 'gbp', payment_intent: 'pi_1' });

// ---- Stripe refunds and disputes ------------------------------------------------------------------------------------

test('two partial refunds (200p, 300p) settled at once: the sale ends at 500p and the creator gives back the share of 500p', async () => {
  const env = await sale();
  await succeeded(env, 're_a', 200);
  // the first settle reads 200p; the second refund succeeds and settles before the first one writes
  between(env, SUMS, async () => { await succeeded(env, 're_b', 300); await settleStripeRefunds(env, 'pi_1'); });
  await settleStripeRefunds(env, 'pi_1');
  assert.equal(row(env).refunded_cents, 500, 'before the fix the stale 200p was written back last');
  assert.equal(share(env), 850 - 425);
  balanced(env);
});

test('a full refund racing a 400p partial refund leaves no residue in the books (was stripe_clearing -400)', async () => {
  const env = await sale();
  between(env, /SELECT \* FROM purchases WHERE id = \? AND status = 'paid'$/, async () => { assert.equal(await E.partialRefund(env, 'pi_1', 400), true); });
  assert.equal(await E.refundPurchase(env, { id: row(env).id }), true);
  assert.equal(row(env).status, 'refunded');
  assert.equal(share(env), 0);
  const j = journalBy(env);
  for (const a of ['creator_payable', 'platform_commission', 'stripe_clearing']) assert.equal(j[a] || 0, 0, a);
  balanced(env);
});

test('an inquiry opened while a £10 refund of a £25 sale is being booked: the creator ends with £12.75, not £4.25', async () => {
  const env = await sale();
  env.DB.sql.exec('UPDATE purchases SET price_cents = 2500, fee_cents = 375, net_cents = 2125'); env.DB.sql.exec('UPDATE creator_ledger SET amount_cents = 2125');
  between(env, /SELECT \* FROM purchases WHERE payment_intent = \? AND status IN \('paid', 'dispute_lost'\)/, async () => { assert.equal(await E.applyDispute(env, dispute('warning_needs_response', { amount: 2500 })), 'held'); });
  assert.equal(await E.partialRefund(env, 'pi_1', 1000), true);
  assert.equal(share(env), 0, 'the inquiry holds the whole share; the refund is only recorded');
  assert.equal(await E.applyDispute(env, dispute('warning_closed', { amount: 2500 })), 'won');
  assert.equal(row(env).refunded_cents, 1000);
  assert.equal(share(env), 1275);
  balanced(env);
});

test('a dispute that read the sale before a partial refund committed does not reverse the refunded part twice', async () => {
  const env = await sale();
  between(env, /SELECT \* FROM purchases WHERE payment_intent = \? AND status = 'paid' AND dispute_open_at IS NULL/, async () => { assert.equal(await E.partialRefund(env, 'pi_1', 400), true); });
  assert.equal(await E.applyDispute(env, dispute('needs_response')), 'held');
  assert.equal(share(env), 0);
  assert.equal(await E.applyDispute(env, dispute('lost')), 'lost');
  const j = journalBy(env);
  assert.equal(j.stripe_clearing, 0, 'the sale is fully reversed once: refund 400 + dispute 600');
  assert.equal(j.creator_payable || 0, 0);
  balanced(env);
});

test('refund.failed handled before the refund request was written: the request goes back to an admin, not stuck refunding', async () => {
  const env = await sale();
  const p = row(env);
  env.DB.sql.prepare("INSERT INTO refund_requests (id, purchase_id, user_id, project_id, owner_id, price_cents, status, played_seconds, bought_at, created_at) VALUES ('rq1', ?, 'u_buyer', 'g1', 'u_maker', 1000, 'pending', 0, 0, 0)").run(p.id);
  const pay = { refund: async () => ({ id: 're_x', status: 'pending', amount: 1000, currency: 'gbp' }) };
  between(env, /SELECT status FROM stripe_refunds WHERE id = \?/, () => R.syncRefund(env, { id: 're_x', object: 'refund', status: 'failed', failure_reason: 'expired_or_canceled_card', amount: 1000, currency: 'gbp', payment_intent: 'pi_1', metadata: { purchase: p.id } }));
  await assert.rejects(R.settleRefund(env, S, p, 'rq1', 'buyer', pay), /failed/);
  const q = env.DB.sql.prepare("SELECT status, review_reason, stripe_refund_status FROM refund_requests WHERE id = 'rq1'").get();
  assert.equal(q.status, 'pending');
  assert.equal(q.review_reason, 'refund_failed');
  assert.equal(q.stripe_refund_status, 'failed');
  assert.equal(row(env).status, 'paid', 'the buyer keeps the game');
});

test('a duplicate payment given back is refunded only when Stripe says so; a pending refund is recorded and shown pending', async () => {
  const env = await sale();
  env.DB.sql.exec("INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, payment_intent, status, created_at, refunded_at, duplicate, currency) VALUES ('pur_dup', 'u_buyer', 'g1', 'u_maker', 1000, 0, 0, 'stripe', 'cs_2', 'pi_2', 'refunded', 0, NULL, 1, 'gbp')");
  await R.recordStripeRefund(env, { id: 're_dup', status: 'pending', amount: 1000, currency: 'gbp', payment_intent: 'pi_2' });
  await settleStripeRefunds(env, 'pi_2');
  assert.equal(env.DB.sql.prepare("SELECT refunded_at FROM purchases WHERE id = 'pur_dup'").get().refunded_at, null);
  await R.syncRefund(env, { id: 're_dup', object: 'refund', status: 'succeeded', amount: 1000, currency: 'gbp', payment_intent: 'pi_2' });
  assert.ok(env.DB.sql.prepare("SELECT refunded_at FROM purchases WHERE id = 'pur_dup'").get().refunded_at > 0);
  const api = readApiSources();
  assert.match(api, /const doneAt = pi \? await giveBackDuplicate\(env, pi, session, m\.user_id\) : null;/, 'every duplicate records its refund');
  assert.doesNotMatch(api, /await refundDuplicate\(env, pi, session\.id\);\n/, 'no duplicate is marked refunded without its refund recorded');
});

test('two checkouts for the same item at once: the second waits for the first instead of opening a second session', () => {
  const api = readApiSources();
  const body = api.slice(api.indexOf('async function checkout('), api.indexOf('export async function blockedRefund('));
  assert.match(body, /await acquire\(c\.env, `checkout:\$\{u\.id\}:\$\{saleKind\}:/);
  assert.ok(body.indexOf('await acquire(') < body.indexOf('const prev ='), 'the lease is taken before the open session is looked up');
  assert.match(body, /finally\s*\{\s*await release\(c\.env, slot\)/);
});

test('a seller confirmed as a sanctions match: nothing more is sold, and a payment that arrives late is refunded, not fulfilled', () => {
  const api = readApiSources();
  assert.match(api, /pp\.sanctions_status = 'blocked'\) AS sanctions_blocked/, 'checkout refuses the seller');
  const b = api.slice(api.indexOf('async function blockedRefund('), api.indexOf('async function applySession('));
  assert.match(b, /await sellerBarred\(env, order\.owner_id\)/);
  assert.match(b, /sanctions_status = 'blocked'/);
  const rs = api.slice(api.indexOf('async function recordSession('));
  assert.ok(rs.indexOf('await blockedRefund(') < rs.indexOf('recordPurchase('), 'checked before anything is granted or credited');
});

// ---- Wise payouts and cash -------------------------------------------------------------------------------------------

const C = await import('../src/cash.ts');
const F = await import('../src/settlement.ts');
let nb = 0;
const sellW = (env) => { ++nb; env.DB.sql.prepare("INSERT OR IGNORE INTO users (id, email, name, pw_hash, role, status, created_at) VALUES (?, ?, 'Buyer', '', 'user', 'active', 0)").run('u_x' + nb, 'x' + nb + '@buyer.test'); return E.recordPurchase(env, S, { userId: 'u_x' + nb, projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 1000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_x' + nb, paymentIntent: 'pi_x' + nb }); };
const payout = (env, id) => env.DB.sql.prepare('SELECT * FROM payouts WHERE id = ?').get(id);
async function wiseWorld() { const env = await sale(); env.DB.sql.exec('DELETE FROM purchases; DELETE FROM creator_ledger; DELETE FROM finance_journal'); return env; }
/** A creator with an authorised £102 withdrawal from 12 cleared sales; `before` runs between the fixture and the request. */
async function authorised(env, wise, before = () => {}) {
  await P.seedFixtureCreator(env, 'admin', 'u_maker');
  before();
  await P.bindRecipient(env, S, 'u_maker', { type: 'sort_code', details: { sortCode: '040004', accountNumber: '12345678' } }, wise);
  for (let i = 0; i < 12; i++) await sellW(env);
  env.DB.sql.exec('UPDATE creator_ledger SET available_at = 0');
  const q = await P.requestPayout(env, S, 'u_maker', 10200, wise);
  await P.authorizePayout(env, 'u_maker', q.id, wise);
  return q.id;
}

test('a W-9 TIN that stops matching after the authorisation is not funded with nothing withheld', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true);
  const id = await authorised(env, wise, () => env.DB.sql.exec("UPDATE payout_profiles SET tax_form = 'W-9', tin_match = 'matched'"));
  assert.equal(payout(env, id).withholding_pence, 0);
  env.DB.sql.exec("UPDATE payout_profiles SET tin_match = 'mismatch'");
  const cash = wise.cash;
  assert.equal((await P.runPayouts(env, S, wise)).withholding_changed, 1);
  assert.equal(payout(env, id).status, 'canceled');
  assert.equal(payout(env, id).funded_at, null);
  assert.equal(wise.cash, cash, 'nothing left the balance');
  assert.equal((await P.balanceOf(env, 'u_maker')).available, 10200, 'the amount is back; a new request withholds 24%');
  balanced(env);
});

test('a transfer created before the TIN changed is cancelled at Wise before funding', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true);
  const id = await authorised(env, wise, () => env.DB.sql.exec("UPDATE payout_profiles SET tax_form = 'W-9', tin_match = 'matched'"));
  wise.fundAnswer = { status: 'REJECTED', errorCode: 'balance.insufficient-funds' };
  await P.runPayouts(env, S, wise);
  assert.ok(payout(env, id).wise_transfer_id);
  env.DB.sql.exec("UPDATE payout_profiles SET tin_match = 'mismatch'");
  assert.equal((await P.runPayouts(env, S, wise)).withholding_changed, 1);
  assert.equal(payout(env, id).status, 'canceled');
  assert.equal(payout(env, id).funded_at, null);
  balanced(env);
});

test('a transfer that would now deliver less than authorised (rate guarantee ran out while waiting for cash) is not funded', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true), id = await authorised(env, wise);
  wise.fundAnswer = { status: 'REJECTED', errorCode: 'balance.insufficient-funds' };
  await P.runPayouts(env, S, wise);
  const t = payout(env, id).wise_transfer_id;
  wise.transfers.get(t).targetValue = payout(env, id).min_receipt - 500;   // EUR 117 authorised, 112 at Wise
  const cash = wise.cash;
  assert.equal((await P.runPayouts(env, S, wise)).below_authorized, 1);
  assert.equal(payout(env, id).status, 'canceled');
  assert.equal(payout(env, id).funded_at, null);
  assert.equal(wise.cash, cash);
  assert.equal(wise.transfers.get(t).status, 'cancelled');
  balanced(env);
});

test('a return booked at one amount is corrected when Wise reports that less came back', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true), id = await authorised(env, wise);
  await P.runPayouts(env, S, wise);
  const t = payout(env, id).wise_transfer_id;
  wise.simulate(t, 'outgoing_payment_sent'); await P.runPayouts(env, S, wise);
  wise.simulate(t, 'funds_refunded');
  assert.equal(await P.wiseEvent(env, S, 'd_r1', t, 'funds_refunded', wise, { type: 'transfers#refund', refundAmount: 102.00, refundCurrency: 'GBP' }), 'returned');
  assert.equal((await P.balanceOf(env, 'u_maker')).available, 10200);
  assert.equal(await P.wiseEvent(env, S, 'd_r2', t, 'funds_refunded', wise, { type: 'transfers#refund', refundAmount: 95.00, refundCurrency: 'GBP' }), 'returned');
  assert.equal(payout(env, id).returned_pence, 9500);
  assert.equal((await P.balanceOf(env, 'u_maker')).available, 9500, 'the creator gets what came back');
  assert.equal(await P.wiseEvent(env, S, 'd_r3', t, 'funds_refunded', wise, { type: 'transfers#refund', refundAmount: 95.00, refundCurrency: 'GBP' }), 'returned');
  assert.equal((await P.balanceOf(env, 'u_maker')).available, 9500, 'corrected once');
  balanced(env);
});

test('a final settlement closed after its payment was sent reopens when the payment comes back (£170)', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true);
  for (const [k, v] of Object.entries({ payouts_enabled: true, payout_reserve_floor_set: true, payout_reserve_floor_cents: 100000, payout_first_review: false, new_creator_reserve_set: true }))
    env.DB.sql.prepare('INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, 0)').run(k, JSON.stringify(v));
  env.DB.sql.exec("UPDATE users SET email = 'm@studio.test' WHERE id = 'u_maker'");
  await P.seedFixtureCreator(env, 'admin', 'u_maker');
  await P.bindRecipient(env, S, 'u_maker', { type: 'sort_code', details: { sortCode: '040004', accountNumber: '12345678' } }, wise);
  env.DB.sql.exec('UPDATE payout_profiles SET recipient_usable_at = 0');
  for (let i = 0; i < 20; i++) await sellW(env);
  env.DB.sql.exec('UPDATE creator_ledger SET available_at = 0, created_at = 0');
  const row = await F.startSettlement(env, 'admin', 'u_maker', 'Agreement ended');
  const q = await P.requestPayout(env, S, 'u_maker', 17000, wise, { final: true });
  await P.authorizePayout(env, 'u_maker', q.id, wise);
  env.DB.sql.exec("DELETE FROM creator_ledger WHERE kind = 'sale' AND id NOT IN (SELECT id FROM creator_ledger WHERE kind = 'sale' ORDER BY id LIMIT 20)");
  env.DB.sql.prepare("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('u_maker', 'adjustment', ?, 'adj', 'rest', 0, 0, 'gbp', 'adj:1')").run(-(20 * 850 - 17000));
  await P.runPayouts(env, S, wise);
  const t = payout(env, q.id).wise_transfer_id;
  wise.simulate(t, 'outgoing_payment_sent'); await P.runPayouts(env, S, wise);
  assert.equal(payout(env, q.id).status, 'sent');
  assert.equal((await F.settlementRounds(env, S)).done, 1, 'closes once nothing is owed and nothing is open');
  wise.simulate(t, 'funds_refunded');
  await P.wiseEvent(env, S, 'd_b', t, 'funds_refunded', wise, { type: 'transfers#refund', refundAmount: 170.00, refundCurrency: 'GBP' });
  assert.equal(payout(env, q.id).status, 'returned');
  const r = await F.settlementRounds(env, S);
  assert.equal(r.reopened, 1);
  assert.equal(r.alerts, 1, 'the admins are told');
  assert.equal(env.DB.sql.prepare('SELECT status FROM final_settlements WHERE id = ?').get(row.id).status, 'open');
  assert.equal((await F.settlementRounds(env, S)).reopened, 0, 'once');
});

test('one Wise credit delivered again under a new delivery id is not matched to a second Stripe payout of the same amount', async () => {
  const env = await sale();
  // occurred_at must sit near the payouts' arrival (now): a fixed date ages out of the matching window
  const at = new Date(Math.floor(Date.now() / 1000) * 1000).toISOString().replace('.000Z', 'Z');
  const credit = { amount: 50, currency: 'GBP', transaction_type: 'credit', channel_name: 'TRANSFER', balance_id: 111, step_id: 987654, occurred_at: at, transfer_reference: 'BNK-1' };
  await C.stripePayoutPaid(env, { id: 'po_a', amount: 5000, currency: 'gbp', arrival_date: Math.floor(Date.now() / 1000) });
  assert.equal(await C.wiseBalanceUpdate(env, 'd_1', credit), 'matched');
  await C.stripePayoutPaid(env, { id: 'po_b', amount: 5000, currency: 'gbp', arrival_date: Math.floor(Date.now() / 1000) });
  assert.equal(await C.wiseBalanceUpdate(env, 'd_manual_redelivery', credit), 'duplicate');
  assert.equal(env.DB.sql.prepare("SELECT status FROM stripe_payouts WHERE id = 'po_b'").get().status, 'paid', 'still in transit');
  assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM wise_credits').get().n, 1);
  // without a step id, the transfer reference, time and amount identify it
  const { step_id, ...noStep } = credit;
  assert.equal(C.creditKey(noStep, 5000), `ref:BNK-1:${at}:5000`);
  balanced(env);
});

// ---- risk controls and the ledger ------------------------------------------------------------------------------------

const RA = await import('../src/risk-admin.ts');

test('a first content finding holds what is left of a sale only partly withdrawn (£70 of £170), not only later sales', async () => {
  const env = await wiseWorld();
  env.DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g2', 'u_maker', 'g2', 'Other', 'live', 1000, 0, 0)");
  await E.recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 20000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_big', paymentIntent: 'pi_big' });
  env.DB.sql.exec("UPDATE creator_ledger SET amount_cents = 17000, available_at = 0, created_at = 1"); env.DB.sql.exec("UPDATE purchases SET created_at = 1");
  // £100 of it withdrawn and sent
  env.DB.sql.exec("INSERT INTO payouts (id, user_id, amount_pence, withholding_pence, net_pence, status, recipient_id, target_currency, final, requested_at, updated_at, funded_at, sent_at) VALUES ('po_1', 'u_maker', 10000, 0, 10000, 'sent', 'r1', 'GBP', 0, 2, 3, 3, 3)");
  env.DB.sql.exec("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('u_maker', 'payout', -10000, 'po_1', 'Withdrawal', 2, 2, 'gbp', 'payout:po_1')");
  assert.equal((await P.balanceOf(env, 'u_maker')).available, 7000);
  const r = await RA.riskAction(env, S, 'admin', 'u_maker', { action: 'finding', finding: 'content_first', game: 'g1', category: 'infringing', note: 'policy breach' });
  assert.equal(r.held, 1, 'the partly withdrawn sale is held');
  assert.equal((await P.balanceOf(env, 'u_maker')).available, 0, 'its remaining £70 is no longer available');
});

test('exact freeze (owner decision 2026-12-13): a first finding holds £70 of a £170 sale with £100 withdrawn, and the creator\'s other £50 stays available', async () => {
  const env = await wiseWorld();
  env.DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g2', 'u_maker', 'g2', 'Other', 'live', 1000, 0, 0)");
  await E.recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 20000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_big', paymentIntent: 'pi_big' });
  env.DB.sql.exec("UPDATE creator_ledger SET amount_cents = 17000, available_at = 0, created_at = 1"); env.DB.sql.exec("UPDATE purchases SET created_at = 1");
  env.DB.sql.exec("INSERT INTO payouts (id, user_id, amount_pence, withholding_pence, net_pence, status, recipient_id, target_currency, final, requested_at, updated_at, funded_at, sent_at) VALUES ('po_1', 'u_maker', 10000, 0, 10000, 'sent', 'r1', 'GBP', 0, 2, 3, 3, 3)");
  env.DB.sql.exec("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('u_maker', 'payout', -10000, 'po_1', 'Withdrawal', 2, 2, 'gbp', 'payout:po_1')");
  // a later sale of the other game: £50, cleared
  env.DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_b2', 'b2@buyer.test', 'B2', '', 'user', 'active', 0)");
  await E.recordPurchase(env, S, { userId: 'u_b2', projectId: 'g2', ownerId: 'u_maker', title: 'Other', priceCents: 1000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_g2', paymentIntent: 'pi_g2' });
  const g2 = env.DB.sql.prepare("SELECT id FROM purchases WHERE project_id = 'g2'").get().id;
  env.DB.sql.exec(`UPDATE creator_ledger SET amount_cents = 5000, available_at = 0, created_at = 5 WHERE ref = '${g2}'`);
  assert.equal((await P.balanceOf(env, 'u_maker')).available, 12000);
  await RA.riskAction(env, S, 'admin', 'u_maker', { action: 'finding', finding: 'content_first', game: 'g1', category: 'infringing', note: 'policy breach' });
  const b = await P.balanceOf(env, 'u_maker');
  assert.equal(b.available, 5000, 'only the £70 left of the sale is held; the other game\'s £50 is not pressed by it (was £0)');
  assert.equal(b.held, 7000);
  assert.equal(env.DB.sql.prepare("SELECT hold_free_pence FROM purchases WHERE payment_intent = 'pi_big'").get().hold_free_pence, 10000);
  // the per-sale allocation agrees with the balance
  const SET = await import('../src/settlement.ts');
  const al = await SET.allocation(env, S, 'u_maker');
  const big = al.sales.find((x) => x.ref === env.DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_big'").get().id);
  assert.equal(big.paid, 10000); assert.equal(big.held + big.now + big.reserve + big.clearing, 7000);
  // released: everything counts again, nothing counted twice (the sale is older than the takedown's refund window, so
  // it is released when the takedown's refunds are done, as with a direct takedown: review 2026-12-19 B4)
  assert.equal(await E.releaseTakedownHold(env, 'g1'), 1);
  // less the risk penalty part (sanchai 2026-12-21): 20% of the £70 held, never of the £100 already withdrawn; it stays
  // held for its 30-day appeal window (src/risk-penalty.ts)
  assert.equal((await P.balanceOf(env, 'u_maker')).available, 12000 - 1400);
});

test('a commission change from 8% to 12% is refused when the past-sales look-up times out, not applied', async () => {
  const env = await sale();
  const ST = await import('../src/settings.ts');
  await ST.putSettings(env, { platform_fee_percent: 8 });
  env.DB.sql.exec("INSERT INTO orders (id, user_id, kind, currency, list_pence, amount_pence, commission_bps, fee_policy, platform_pence, creator_pence, status, created_at) VALUES ('o1', 'u_buyer', 'game', 'gbp', 1000, 1000, 800, 'v7.3', 80, 920, 'paid', 0)");
  await assert.rejects(ST.putSettings(env, { platform_fee_percent: 12 }), /notice/, 'refused when the look-up answers');
  const prep = env.DB.prepare;
  env.DB.prepare = (q) => /FROM orders WHERE status != 'open'/.test(q) ? { first: async () => { throw new Error('D1_ERROR: timeout'); } } : prep(q);
  await assert.rejects(ST.putSettings(env, { platform_fee_percent: 12 }), (e) => e.code === 'commission_check_failed');
  env.DB.prepare = prep;
  assert.equal((await ST.getSettings(env, true)).platform_fee_percent, 8);
});

test('a legacy USD sale partly refunded reduces the creator\'s USD share; the new-creator reserve never counts USD as pence', async () => {
  const env = await wiseWorld();
  env.DB.sql.exec("INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, payment_intent, status, created_at, currency) VALUES ('pur_usd', 'u_buyer', 'g1', 'u_maker', 1000, 150, 850, 'stripe', 'cs_usd', 'pi_usd', 'paid', 0, 'usd')");
  env.DB.sql.prepare("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('u_maker', 'sale', 850, 'pur_usd', 'Sale', 0, ?, 'usd', 'sale:pur_usd')").run(Date.now());
  assert.equal(await E.partialRefund(env, 'pi_usd', 400), true);
  const usd = env.DB.sql.prepare("SELECT SUM(amount_cents) AS n FROM creator_ledger WHERE ref = 'pur_usd' AND currency = 'usd'").get().n;
  assert.equal(usd, 850 - 340);
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM creator_ledger WHERE ref = 'pur_usd' AND currency = 'gbp'").get().n, 0, 'nothing in GBP');
  assert.equal((await P.newCreatorReserve(env, { new_creator_days: 60, new_creator_reserve_percent: 10, new_creator_reserve_days: 30 }, 'u_maker')).reserve, 0, 'no GBP sales, no GBP reserve');
  // a sale recorded in another currency as evidence only (no share credited) gets no share taken back either
  env.DB.sql.exec("INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, payment_intent, status, created_at, currency) VALUES ('pur_eur', 'u_maker2', 'g1', 'u_maker', 1000, 150, 850, 'stripe', 'cs_eur', 'pi_eur', 'paid', 0, 'eur')");
  await E.partialRefund(env, 'pi_eur', 400);
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM creator_ledger WHERE ref = 'pur_eur'").get().n, 0);
});

// ---- queries and recovery --------------------------------------------------------------------------------------------

test('a buyer with 101 games: the refund state query binds at most 100 parameters (D1\'s limit)', async () => {
  const env = await sale();
  const list = [];
  for (let i = 0; i < 101; i++) {
    env.DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES (?, 'u_maker', ?, 'G', 'live', 1000, 0, 0)").run('gx' + i, 'gx' + i);
    list.push({ id: 'px' + i, user_id: 'u_buyer', project_id: 'gx' + i, owner_id: 'u_maker', price_cents: 1000, fee_cents: 150, net_cents: 850, provider: 'stripe', payment_intent: 'pi_x' + i, status: 'paid', created_at: Date.now() });
  }
  const prep = env.DB.prepare;
  env.DB.prepare = (q) => { const s = prep(q), wrap = (st) => ({ ...st, bind: (...a) => { if (a.length > 100) throw new Error(`D1_ERROR: too many SQL variables (${a.length})`); return wrap(st.bind(...a)); } }); return wrap(s); };
  const states = await R.refundStates(env, { refund_window_hours: 24, refund_max_play_minutes: 10 }, 'u_buyer', list);
  assert.equal(states.size, 101);
});

test('a Worker stopped right after a refund was booked: the buyer\'s open session is already ended', async () => {
  const env = await sale();
  const t = Date.now();
  env.DB.sql.prepare("INSERT INTO plays (id, project_id, version, user_id, env, kind, started_at, last_beat_at) VALUES ('pl1', 'g1', 1, 'u_buyer', 'live', 'player', ?, ?)").run(t - 60000, t);
  // the stop: everything after the refund's own write fails
  const prep = env.DB.prepare;
  env.DB.prepare = (q) => /^SELECT 1 FROM purchases WHERE user_id = \? AND project_id = \? AND status = 'paid'$/.test(q) ? { bind: () => ({ first: async () => { throw new Error('worker stopped'); } }) } : prep(q);
  await assert.rejects(E.refundPurchase(env, { id: row(env).id }), /worker stopped/);
  env.DB.prepare = prep;
  assert.equal(row(env).status, 'refunded');
  assert.equal(env.DB.sql.prepare("SELECT login_id FROM plays WHERE id = 'pl1'").get().login_id, 'revoked');
});

test('a quote refresh left waiting with nothing reserved (the Worker stopped before the authorisation) does not block the next withdrawal', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true);
  await P.seedFixtureCreator(env, 'admin', 'u_maker');
  await P.bindRecipient(env, S, 'u_maker', { type: 'sort_code', details: { sortCode: '040004', accountNumber: '12345678' } }, wise);
  for (let i = 0; i < 12; i++) await sellW(env);
  env.DB.sql.exec('UPDATE creator_ledger SET available_at = 0');
  const q = await P.requestPayout(env, S, 'u_maker', 10200, wise);
  // the refresh wrote 'reauth' with a new quote, then the Worker stopped; that quote expired too
  env.DB.sql.prepare("UPDATE payouts SET status = 'reauth', quote_expires_at = 1 WHERE id = ?").run(q.id);
  const again = await P.requestPayout(env, S, 'u_maker', 10200, wise);
  assert.notEqual(again.id, q.id);
  assert.equal(payout(env, q.id).status, 'canceled');
  balanced(env);
});

// ---- who can sell a paid game: no payout-profile or tax-form gate; only hard account/sanctions/L4 stops ------------
test('selling needs no payout profile, tax form or identity check; suspended accounts, confirmed sanctions and L4 findings stop sales', async () => {
  const env = await sale();
  // no payout profile at all: an active creator can price and sell right away
  await E.requireSeller(env, 'u_maker');
  // payout profile with no tax form, rejected tax/eligibility, pending/rejected KYC, or sanctions under review: still sells (withdrawals are gated separately)
  env.DB.sql.exec("INSERT INTO payout_profiles (user_id, legal_name, country, tax_form, currency, submitted_at, updated_at) VALUES ('u_maker', 'Maker', 'GB', 'W-8BEN', 'GBP', 1, 1)");
  await E.requireSeller(env, 'u_maker');
  env.DB.sql.exec("UPDATE payout_profiles SET tax_status = 'rejected', eligibility = 'rejected', tier2_status = 'rejected', sanctions_status = 'review'");
  await E.requireSeller(env, 'u_maker');
  // confirmed sanctions match stops sales
  env.DB.sql.exec("UPDATE payout_profiles SET sanctions_status = 'blocked'");
  await assert.rejects(E.requireSeller(env, 'u_maker'), (e) => e.code === 'seller_barred');
  env.DB.sql.exec("UPDATE payout_profiles SET sanctions_status = 'clear'");
  await E.requireSeller(env, 'u_maker');
  // L4 risk finding stops sales; L3 only pauses withdrawals
  env.DB.sql.exec("INSERT INTO risk_cases (creator_id, level_since, finding_level, updated_at) VALUES ('u_maker', 1, 4, 1)");
  await assert.rejects(E.requireSeller(env, 'u_maker'), (e) => e.code === 'seller_barred');
  env.DB.sql.exec("UPDATE risk_cases SET finding_level = 3 WHERE creator_id = 'u_maker'");
  await E.requireSeller(env, 'u_maker');
  // suspended account stops sales
  env.DB.sql.exec("UPDATE users SET status = 'suspended' WHERE id = 'u_maker'");
  await assert.rejects(E.requireSeller(env, 'u_maker'), (e) => e.code === 'account_suspended');
});

test('a paid game release gate, checkout and store check active status, confirmed sanctions and sale-stopping risk findings', async () => {
  const gate = src('release-gate.ts');
  assert.match(gate, /id: 'seller'.*modes: \['publish', 'rollback', 'restore'\], waivable: false/);
  assert.match(gate, /p\.price_cents > 0 \? await sellerBlock\(env, p\.owner_id\) : null/);
  const api = readApiSources();
  assert.match(api, /o\.status === 'active' &&\s*!o\.sanctions_blocked &&\s*!saleStopped\(o\.hidden_reason, o\.finding_level\) &&\s*!\(await sellerBlock\(env, o\.owner_id\)\)/);
  // a suspended creator: no new checkout opens (sellerOf), but a late payment of one already open is fulfilled; only a
  // sanctions match or an L4 finding gives it back
  assert.match(api, /async function sellerBarred[\s\S]{0,300}sanctions_status = 'blocked'[\s\S]{0,120}finding_level >= 4/);
  assert.doesNotMatch(api.slice(api.indexOf('async function sellerBarred'), api.indexOf('async function applySession')), /status != 'active'|suspended/);
});

// ---- owner decisions, 2026-12-13: unlisting and takedowns -----------------------------------------------------------
test('a creator may take a bought game offline: it stops being sold, and its buyers keep playing it', async () => {
  const TD = await import('../src/takedown.ts');
  const env = await sale();
  const game = () => env.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get();
  env.DB.sql.exec("UPDATE projects SET live_version = 1");
  await TD.takeOffline(env, game(), 'console');
  assert.deepEqual([game().status, game().owners_only], ['offline', 1], 'bought: buyers keep it');
  const api = readApiSources();
  assert.match(api, /async function ownersOnly[\s\S]{0,200}p\.status === 'offline' && !!p\.owners_only && !!p\.live_version && !p\.copyright_hold && !!u && \(u\.id === p\.owner_id \|\| u\.role === 'admin' \|\| await owns\(env, u\.id, p\.id\)\)/);
  assert.match(api, /if \(!p\.live_version \|\| \(p\.status !== 'live' && !\(await ownersOnly\(c\.env, p, c\.get\('user'\)\)\)\)\)[\s\S]{0,20}throw new AppError\(409, 'This game is offline\.'/);
  assert.match(api, /api\.post\('\/games\/:slug\/buy'[\s\S]{0,250}if \(p\.status !== 'live'\) throw new AppError\(409, 'This game is offline\.'/, 'buying stays closed');
  assert.match(src('deploy.ts'), /\(p\.status = 'live' OR \(p\.status = 'offline' AND p\.owners_only = 1\)\)/);
  assert.match(src('copyright.ts'), /owners_only = 0[\s\S]{0,300}p\.status === 'offline' && p\.owners_only\)\) await undeployGame/);
  // nobody bought it: taken down
  env.DB.sql.exec("UPDATE purchases SET status = 'refunded'"); env.DB.sql.exec("UPDATE projects SET status = 'live'");
  await TD.takeOffline(env, game(), 'console');
  assert.deepEqual([game().status, game().owners_only], ['offline', 0]);
});

test('violation categories (owner decision 2026-12-13): serious removes, buyer harm takes offline, both refund 60 days and hold; minor refunds nothing', async () => {
  const TD = await import('../src/takedown.ts');
  assert.deepEqual(Object.entries(TD.VIOLATIONS).map(([k, v]) => [k, v.severity]), [['illegal', 'serious'], ['infringing', 'serious'], ['fraud', 'serious'], ['malware', 'serious'], ['hate', 'serious'],
    ['undeclared_mature', 'buyer_harm'], ['misleading', 'buyer_harm'], ['broken', 'buyer_harm'], ['offplatform_money', 'buyer_harm'], ['minor', 'minor']]);
  const run = async (cat) => {
    const env = await sale(), holds = [];
    env.DB.sql.exec("UPDATE projects SET live_version = 2");
    const p = env.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get();
    const r = await TD.takedownGame(env, p, cat, 'checked', 'admin', async (o, g) => { holds.push(g); return 1; }, 1_000_000_000_000);
    return { r, holds, g: env.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get() };
  };
  let x = await run('fraud');
  assert.deepEqual([x.g.status, x.g.removal_refunds, x.g.removal_refund_since, x.holds.length], ['removed', 1, 1_000_000_000_000 - 60 * 86400000, 1]);
  x = await run('misleading');
  assert.deepEqual([x.g.status, x.g.owners_only, x.g.violation_version, x.g.removal_refunds, x.holds.length], ['offline', 1, 2, 1, 1], 'offline until a newer version; recent buyers refunded; older ones keep playing');
  x = await run('minor');
  assert.deepEqual([x.g.status, x.g.violation_version, x.g.removal_refunds, x.holds.length], ['offline', 2, 0, 0]);
  // a content finding needs a category; sexualised minors is always illegal content
  const ra = src('risk-admin.ts');
  assert.match(ra, /f === 'minors' \? 'illegal' : isCategory\(category\) \? category : null/);
});

test('the payment fee of a takedown refund is the platform\'s: never charged, an old charge given back once; a suspended buyer is not refunded', async () => {
  const TD = await import('../src/takedown.ts');
  const env = await sale();
  env.DB.sql.exec("UPDATE purchases SET processing_cents = 35, status = 'refunded', refunded_at = 2000, created_at = 500, refund_token = 'tk1'");
  env.DB.sql.exec("INSERT INTO refund_requests (id, purchase_id, user_id, project_id, owner_id, price_cents, status, played_seconds, bought_at, created_at, origin) SELECT 'rq_rm', id, user_id, project_id, owner_id, price_cents, 'refunded', 0, 0, 0, 'removal' FROM purchases");
  env.DB.sql.exec("UPDATE projects SET status = 'removed', takedown_category = 'fraud', takedown_at = 1000, removal_refund_since = 0");
  const fees = () => env.DB.sql.prepare("SELECT COALESCE(SUM(amount_cents), 0) AS n FROM creator_ledger WHERE ref LIKE 'takedown_fee:%'").get().n;
  assert.equal(await TD.returnTakedownFees(env), 0);
  assert.equal(fees(), 0, 'nothing charged (sanchai, 2026-12-14; v7.5)');
  // a fee charged before the rule changed comes back once, balanced in the books
  const pid = env.DB.sql.prepare('SELECT id FROM purchases').get().id;
  env.DB.sql.prepare("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('u_maker', 'adjustment', -35, ?, 'old', 0, 0, 'gbp', ?)").run(`takedown_fee:${pid}:tk1`, `takedown_fee:${pid}:tk1`);
  env.DB.sql.exec("INSERT INTO finance_journal (entry, ref, kind, account, amount, created_at) VALUES ('old:adjustment', 'old', 'adjustment', 'creator_payable', 35, 0), ('old:adjustment', 'old', 'adjustment', 'platform_adjustment', -35, 0)");
  assert.equal(await TD.returnTakedownFees(env), 1);
  assert.equal(await TD.returnTakedownFees(env), 0, 'once');
  assert.equal(fees(), 0);
  balanced(env);
  assert.match(src('refunds.ts'), /g3\.takedown_category IS NOT NULL\) AND EXISTS \(SELECT 1 FROM users bu WHERE bu\.id = COALESCE\(p\.gifted_by, p\.user_id\) AND bu\.status = 'suspended'\)/);
});

test('retest 2026-12-14: a return booked before a stop frees no held sale: the next withdrawal brings the freeze up to date first', async () => {
  const env = await wiseWorld();
  await E.recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 20000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_big', paymentIntent: 'pi_big' });
  env.DB.sql.exec("UPDATE creator_ledger SET amount_cents = 17000, available_at = 0, created_at = 1"); env.DB.sql.exec("UPDATE purchases SET created_at = 1");
  env.DB.sql.exec("INSERT INTO payouts (id, user_id, amount_pence, withholding_pence, net_pence, status, recipient_id, target_currency, final, requested_at, updated_at, funded_at, sent_at) VALUES ('po_1', 'u_maker', 10000, 0, 10000, 'sent', 'r1', 'GBP', 0, 2, 3, 3, 3)");
  env.DB.sql.exec("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('u_maker', 'payout', -10000, 'po_1', 'Withdrawal', 2, 2, 'gbp', 'payout:po_1')");
  await RA.riskAction(env, S, 'admin', 'u_maker', { action: 'finding', finding: 'content_first', game: 'g1', category: 'infringing', note: 'policy breach' });
  assert.equal((await P.balanceOf(env, 'u_maker')).available, 0);
  // the bank returns the £100; the Worker stops after the return is booked, before the freeze is recomputed
  env.DB.sql.exec("UPDATE payouts SET status = 'returned', returned_pence = 10000, closed_at = 9 WHERE id = 'po_1'");
  env.DB.sql.exec("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('u_maker', 'payout_returned', 10000, 'po_1', 'Returned', 9, 9, 'gbp', 'payout_returned:po_1')");
  // a withdrawal request brings it up to date before offering anything (it may then refuse for other reasons here)
  await P.requestPayout(env, S, 'u_maker', 10000, W.mockWise()).catch(() => null);
  assert.equal(env.DB.sql.prepare("SELECT hold_free_pence FROM purchases WHERE payment_intent = 'pi_big'").get().hold_free_pence, 0, 'the returned £100 is held again');
  assert.equal((await P.balanceOf(env, 'u_maker')).available, 0, 'nothing of the held sale can be withdrawn again');
});

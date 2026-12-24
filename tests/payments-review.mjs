// Fixes from the 2026-12-12 payments review (/mnt/project-files/payments-review-2026-12-12/fix-list.md). Stripe side:
// a refund while an inquiry is open ends the sale once and a later close never gives the earnings back (S1); every
// dispute status is handled, including prevented, a late win and a second dispute (S2); a checkout paid at another amount
// than its order is held (S4). Wise side: a quote without a usable balance option is refused (W1); a funding answered
// CREATED or payment.exists is never read as a rejection (W2); funding needs cleared earnings (W7); sent transfers are
// polled on a decaying schedule (W4); a return is booked only when the money is back, at what came back (W5).
// Real migrations, in-memory SQLite, the in-memory Wise.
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

test('S1: an inquiry, then a full refund, then the inquiry closes: the sale stays refunded and nothing comes back', async () => {
  const env = await sale();
  assert.equal(await E.applyDispute(env, dispute('warning_needs_response')), 'held');
  assert.equal(share(env), 0, 'the inquiry holds the share');
  assert.equal(await E.refundPurchase(env, { paymentIntent: 'pi_1' }), true, 'an inquiry stays refundable; the refund ends the sale');
  assert.equal(row(env).status, 'refunded');
  assert.equal(row(env).dispute_open_at, null);
  assert.equal(await E.owns(env, 'u_buyer', 'g1'), false, 'access ends');
  assert.equal(sales(env), 0);
  assert.equal(await E.applyDispute(env, dispute('warning_closed')), 'none', 'closing the inquiry gives nothing back');
  assert.equal(share(env), 0);
  assert.deepEqual(kinds(env), [['sale', 850], ['dispute', -850]], 'the share was taken back once');
  assert.equal(await E.owns(env, 'u_buyer', 'g1'), false);
  balanced(env);
});

test('S1: an inquiry, a partial refund, then the inquiry closes: the share comes back less the refunded part', async () => {
  const env = await sale();
  await E.applyDispute(env, dispute('warning_needs_response'));
  assert.equal(await E.partialRefund(env, 'pi_1', 300), true);
  assert.equal(row(env).refunded_cents, 300);
  assert.equal(share(env), 0, 'not taken a second time while the dispute holds it');
  assert.equal(await E.applyDispute(env, dispute('warning_closed')), 'won');
  assert.equal(share(env), 850 - 255, 'the share less 85% of the £3 refund');
  assert.equal(await E.owns(env, 'u_buyer', 'g1'), true);
  assert.equal(await E.partialRefund(env, 'pi_1', 300), false, 'a replay of the same refund changes nothing');
  assert.equal(share(env), 595);
  balanced(env);
});

test('S1: an inquiry, a partial refund, then a lost dispute: the creator is debited once, not twice', async () => {
  const env = await sale();
  await E.applyDispute(env, dispute('warning_needs_response'));
  await E.partialRefund(env, 'pi_1', 300);
  assert.equal(await E.applyDispute(env, dispute('lost', { balance_transactions: withdrawn })), 'lost');
  assert.equal(row(env).status, 'dispute_lost');
  assert.equal(share(env), 0);
  balanced(env);
});

test('S1: a partial refund, then a dispute lost: the creator ends at zero, never below', async () => {
  const env = await sale();
  await E.partialRefund(env, 'pi_1', 300);
  assert.equal(share(env), 595);
  await E.applyDispute(env, dispute('needs_response', { amount: 700, balance_transactions: [{ amount: -700 }] }));
  assert.equal(await E.applyDispute(env, dispute('lost', { amount: 700, balance_transactions: [{ amount: -700 }] })), 'lost');
  assert.equal(share(env), 0);
  balanced(env);
});

test('S1: a refund that ended a disputed sale and then failed reopens the dispute hold', async () => {
  const env = await sale();
  await E.applyDispute(env, dispute('warning_needs_response'));
  await E.refundPurchase(env, { paymentIntent: 'pi_1' });
  assert.equal(await E.restoreRefund(env, row(env).id), true);
  assert.equal(row(env).status, 'paid');
  assert.ok(row(env).dispute_open_at, 'held again by the dispute');
  assert.equal(share(env), 0);
  assert.equal(await E.applyDispute(env, dispute('warning_closed')), 'won');
  assert.equal(share(env), 850);
  balanced(env);
});

test('S1: settling Stripe refunds on a disputed sale goes through the same rules', async () => {
  const env = await sale();
  await E.applyDispute(env, dispute('warning_needs_response'));
  env.DB.sql.exec("INSERT INTO stripe_refunds (id, payment_intent, purchase_id, amount, currency, status, requested_by, created_at, updated_at) VALUES ('re_1', 'pi_1', NULL, 1000, 'gbp', 'succeeded', 'stripe', 0, 0)");
  assert.equal(await settleStripeRefunds(env, 'pi_1'), 'refunded');
  assert.equal(row(env).status, 'refunded');
  assert.equal(share(env), 0);
  balanced(env);
});

test('daily check: a partial refund that failed while a dispute was open gives its share back when the dispute is won', async () => {
  const env = await sale();
  assert.equal(await E.partialRefund(env, 'pi_1', 300), true);
  assert.equal(share(env), 595);
  await E.applyDispute(env, dispute('warning_needs_response', { amount: 700 }));
  assert.equal(share(env), 0, 'held');
  // the earlier partial refund fails while the dispute is open: nothing of it reached the buyer
  await E.partialRefund(env, 'pi_1', 0);
  assert.equal(row(env).refunded_cents, 0);
  assert.equal(await E.applyDispute(env, dispute('warning_closed', { amount: 700 })), 'won');
  assert.equal(share(env), 850, 'the whole share comes back, the failed refund\'s part included');
  assert.equal(await E.applyDispute(env, dispute('warning_closed', { amount: 700 })), 'none');
  assert.equal(share(env), 850, 'once');
  balanced(env);
});

// ---- S2: every dispute status --------------------------------------------------------------------------------------

test('S2: prevented with no money taken releases the hold; prevented with money taken ends the sale', async () => {
  let env = await sale();
  await E.applyDispute(env, dispute('needs_response'));
  assert.equal(await E.applyDispute(env, dispute('prevented')), 'won');
  assert.equal(row(env).dispute_open_at, null);
  assert.equal(share(env), 850);
  env = await sale();
  await E.applyDispute(env, dispute('needs_response', { balance_transactions: withdrawn }));
  assert.equal(await E.applyDispute(env, dispute('prevented', { balance_transactions: withdrawn })), 'lost');
  assert.equal(row(env).status, 'dispute_lost');
  assert.equal(share(env), 0);
  balanced(env);
});

test('S2: a late win after a loss makes the sale count again, once', async () => {
  const env = await sale();
  await E.applyDispute(env, dispute('needs_response', { balance_transactions: withdrawn }));
  await E.applyDispute(env, dispute('lost', { balance_transactions: withdrawn }));
  assert.equal(await E.applyDispute(env, dispute('appeal_under_review', { balance_transactions: withdrawn })), 'dispute_lost', 'an appeal changes nothing until decided');
  assert.equal(await E.applyDispute(env, dispute('won', { balance_transactions: [...withdrawn, { amount: 1000 }] })), 'won');
  assert.equal(await E.applyDispute(env, dispute('won', { balance_transactions: [...withdrawn, { amount: 1000 }] })), 'none');
  assert.equal(row(env).status, 'paid');
  assert.equal(await E.owns(env, 'u_buyer', 'g1'), true);
  assert.equal(sales(env), 1);
  assert.equal(share(env), 850);
  balanced(env);
});

test('S2: a dispute first seen closed as lost is held then lost (a missed created event)', async () => {
  const env = await sale();
  assert.equal(await E.applyDispute(env, dispute('lost', { balance_transactions: withdrawn })), 'lost');
  assert.equal(share(env), 0);
  assert.deepEqual(kinds(env), [['sale', 850], ['dispute', -850]]);
  balanced(env);
});

test('S2: a second dispute while one is open changes nothing and is reported', async () => {
  const env = await sale();
  await E.applyDispute(env, dispute('needs_response'));
  assert.equal(await E.applyDispute(env, dispute('needs_response', { id: 'dp_2' })), 'second_dispute');
  assert.equal(await E.applyDispute(env, dispute('won', { id: 'dp_2' })), 'second_dispute');
  assert.equal(row(env).dispute_ref, 'dp_1');
  assert.equal(share(env), 0);
});

test('S2: a partial dispute records its amount', async () => {
  const env = await sale();
  assert.equal(await E.applyDispute(env, dispute('needs_response', { amount: 400 })), 'held');
  assert.equal(row(env).dispute_amount, 400);
});

// ---- S4: the paid amount is checked against the order -------------------------------------------------------------

test('S4: a checkout paid at another amount than its order is recorded with its earnings held', async () => {
  const env = await sale();
  await E.recordPurchase(env, S, { userId: 'u_other', projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 700, currency: 'gbp', provider: 'stripe', providerRef: 'cs_2', paymentIntent: 'pi_2', amountMismatch: 'checkout amount 700 differs from order o_1 (1000)' });
  const r = env.DB.sql.prepare("SELECT id, risk_hold FROM purchases WHERE payment_intent = 'pi_2'").get();
  assert.match(r.risk_hold, /differs from order/);
  assert.equal(env.DB.sql.prepare('SELECT evidence_hold FROM creator_ledger WHERE ref = ?').get(r.id).evidence_hold, 1);
});

// ---- Wise ------------------------------------------------------------------------------------------------------------

let n = 0;
const sell = (env, at) => { ++n; env.DB.sql.prepare("INSERT OR IGNORE INTO users (id, email, name, pw_hash, role, status, created_at) VALUES (?, ?, 'Buyer', '', 'user', 'active', 0)").run('u_b' + n, 'b' + n + '@buyer.test'); return E.recordPurchase(env, S, { userId: 'u_b' + n, projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 1000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_w' + n, paymentIntent: 'pi_w' + n }); };
const payout = (env, id) => env.DB.sql.prepare('SELECT * FROM payouts WHERE id = ?').get(id);
/** A creator with an authorised £102 withdrawal from 12 cleared sales. */
async function authorised(env, wise) {
  await P.seedFixtureCreator(env, 'admin', 'u_maker');
  await P.bindRecipient(env, S, 'u_maker', { type: 'sort_code', details: { sortCode: '040004', accountNumber: '12345678' } }, wise);
  for (let i = 0; i < 12; i++) await sell(env);
  env.DB.sql.exec('UPDATE creator_ledger SET available_at = 0');
  const q = await P.requestPayout(env, S, 'u_maker', 10200, wise);
  await P.authorizePayout(env, 'u_maker', q.id, wise);
  return q.id;
}
async function wiseWorld() { const env = await sale(); env.DB.sql.exec("DELETE FROM purchases; DELETE FROM creator_ledger; DELETE FROM finance_journal"); return env; }

test('W1: a quote is read only from the BALANCE pay-in; none usable means no quote', () => {
  const base = { id: 'q1', sourceCurrency: 'GBP', targetCurrency: 'EUR', payOut: 'BANK_TRANSFER', rate: 1.17, sourceAmount: 100, targetAmount: 116 };
  const bank = { payIn: 'BANK_TRANSFER', payOut: 'BANK_TRANSFER', disabled: false, sourceAmount: 100, targetAmount: 110, fee: { total: 5 } };
  assert.throws(() => W.quoteFromWise({ ...base, paymentOptions: [bank] }), (e) => e.code === 'payout_route_unavailable');
  assert.throws(() => W.quoteFromWise({ ...base, paymentOptions: [bank, { payIn: 'BALANCE', payOut: 'BANK_TRANSFER', disabled: true, disabledReason: { code: 'error.payInmethod.disabled', message: 'Not available' }, sourceAmount: 100, targetAmount: 116, fee: { total: 0.5 } }] }),
    (e) => e.code === 'payout_route_unavailable' && /disabled/.test(e.hint));
  const q = W.quoteFromWise({ ...base, paymentOptions: [bank, { payIn: 'BALANCE', payOut: 'BANK_TRANSFER', disabled: false, sourceAmount: 100, targetAmount: 116, fee: { total: 0.5 } }] });
  assert.equal(q.fee, 50);
  assert.equal(q.targetAmount, 11600);
  // a balance short today still prices the balance route (funding then waits for cash)
  const short = W.quoteFromWise({ ...base, paymentOptions: [bank, { payIn: 'BALANCE', payOut: 'BANK_TRANSFER', disabled: true, disabledReason: { code: 'error.payInmethod.disabled', message: "You don't have any GBP in your account." }, sourceAmount: 100, targetAmount: 116, fee: { total: 0.5 } }] });
  assert.equal(short.fee, 50);
});

test('W2: a funding answered CREATED stays in funding, is not funded again, and is booked once when Wise moves on', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true), id = await authorised(env, wise), cash = wise.cash;
  wise.fundAnswer = { status: 'CREATED' };
  assert.equal((await P.runPayouts(env, S, wise)).fund_created, 1);
  let p = payout(env, id);
  assert.equal(p.status, 'funding');
  assert.equal(p.funded_at, null);
  assert.match(p.hold_reason, /^fund_created:/);
  assert.equal((await P.runPayouts(env, S, wise)).fund_pending, 1, 'never funded a second time while Wise processes it');
  wise.simulate(p.wise_transfer_id, 'processing');
  await P.runPayouts(env, S, wise);
  p = payout(env, id);
  assert.ok(p.funded_at);
  assert.equal(cash - wise.cash, 10220, 'debited once');
  assert.equal(env.DB.sql.prepare("SELECT COUNT(DISTINCT entry) AS n FROM finance_journal WHERE ref = ? AND kind = 'payout_funded'").get(id).n, 1);
  balanced(env);
});

test('W2: payment.exists is looked up like transfer.invalid-state, never given back', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true), id = await authorised(env, wise);
  wise.fundAnswer = { status: 'REJECTED', errorCode: 'payment.exists' };
  await P.runPayouts(env, S, wise);
  const p = payout(env, id);
  assert.notEqual(p.status, 'canceled');
  assert.notEqual(p.status, 'failed');
  assert.equal((await P.balanceOf(env, 'u_maker')).reserved, 10200, 'still reserved');
});

test('W7: a withdrawal is not funded from earnings still in their review period', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true), id = await authorised(env, wise);
  // £60 of the cleared sales behind it are refunded; newer sales are still in their 14-day hold
  const ids = env.DB.sql.prepare("SELECT id FROM purchases WHERE status = 'paid' ORDER BY created_at LIMIT 7").all().map((r) => r.id);
  for (const pid of ids) await E.refundPurchase(env, { id: pid });
  for (let i = 0; i < 10; i++) await sell(env);
  assert.ok((await P.balanceOf(env, 'u_maker')).total >= 0, 'the total alone would have let it through');
  assert.equal((await P.runPayouts(env, S, wise)).canceled_refund, 1);
  assert.equal(payout(env, id).status, 'canceled');
  assert.equal(wise.transfers.size, 0);
});

test('W3: a route that needs details HearthCade cannot fill waits before any transfer is made', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true), id = await authorised(env, wise);
  wise.transferFields.GBP = [{ key: 'transferPurpose', required: true }];
  await P.runPayouts(env, S, wise);
  assert.equal(payout(env, id).hold_reason, 'transfer_details_required');
  assert.equal(wise.transfers.size, 0);
  wise.transferFields.GBP = [];
  assert.equal((await P.runPayouts(env, S, wise)).funded, 1);
  assert.equal([...wise.transfers.values()][0].status, 'processing');
});

test('W3: a required transfer purpose (THB, INR, CNY sub-purpose) is filled with the platform\'s own answer', async () => {
  const fields = { THB: [
    { key: 'transferPurpose', required: true, refresh: true, values: [{ key: 'verification.transfers.purpose.pay.bills', name: 'Rent' }, { key: 'verification.transfers.purpose.services', name: 'Services' }, { key: 'verification.transfers.purpose.other', name: 'Other' }] },
    { key: 'transferPurposeSubTransferPurpose', required: true, when: 'transferPurpose', values: [{ key: 'TRANSLATION_SERVICE', name: 'Translation service' }, { key: 'SOFTWARE_DEVELOPMENT_SERVICE', name: 'Software development service' }] },
  ] };
  const wise = W.mockWise(true); wise.transferFields = fields;
  const q = await wise.quote({ target: 'THB', sourcePence: 10000 });
  const r = await W.transferDetails(wise, { recipientId: '1', quoteId: q.id, reference: W.TRANSFER_REFERENCE });
  assert.deepEqual(r.details, { transferPurpose: 'verification.transfers.purpose.services', transferPurposeSubTransferPurpose: 'SOFTWARE_DEVELOPMENT_SERVICE' });
  assert.deepEqual(r.missing, []);
  // a free-text field (an invoice number) cannot be filled: the payout waits for an admin
  wise.transferFields = { THB: [{ key: 'transferPurposeInvoiceNumber', required: true }] };
  assert.deepEqual((await W.transferDetails(wise, { recipientId: '1', quoteId: q.id, reference: W.TRANSFER_REFERENCE })).missing, ['transferPurposeInvoiceNumber']);
});

test('W4: a sent transfer is looked at again on a schedule, not on every run', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true), id = await authorised(env, wise);
  await P.runPayouts(env, S, wise);
  wise.simulate(payout(env, id).wise_transfer_id, 'outgoing_payment_sent');
  await P.runPayouts(env, S, wise);
  assert.equal(payout(env, id).status, 'sent');
  assert.ok(payout(env, id).next_check_at > Date.now() + 50 * 60000, 'next look in about an hour');
  let calls = 0; const api = Object.assign(Object.create(wise), { async getTransfer(t) { calls++; return wise.getTransfer(t); } });
  await P.runPayouts(env, S, api);
  assert.equal(calls, 0, 'not due yet');
  env.DB.sql.prepare('UPDATE payouts SET next_check_at = 0 WHERE id = ?').run(id);
  await P.runPayouts(env, S, api);
  assert.equal(calls, 1);
});

test('W5: a funded transfer cancelled by Wise is booked back only when refunded, at what came back', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true), id = await authorised(env, wise);
  await P.runPayouts(env, S, wise);
  const t = payout(env, id).wise_transfer_id;
  wise.simulate(t, 'outgoing_payment_sent');
  await P.runPayouts(env, S, wise);
  wise.simulate(t, 'cancelled');
  assert.equal(await P.wiseEvent(env, S, 'd_c', t, 'cancelled', wise), 'returning');
  assert.notEqual(payout(env, id).status, 'returned', 'not booked back before the money is');
  assert.equal((await P.balanceOf(env, 'u_maker')).available, 0);
  wise.simulate(t, 'funds_refunded');
  assert.equal(await P.wiseEvent(env, S, 'd_r', t, 'funds_refunded', wise, { type: 'transfers#refund', refundAmount: 100.00, refundCurrency: 'GBP' }), 'returned');
  const p = payout(env, id);
  assert.equal(p.status, 'returned');
  assert.equal(p.returned_pence, 10000);
  assert.equal((await P.balanceOf(env, 'u_maker')).available, 10000, 'the creator gets back what came back (the owner\'s decision)');
  const j = Object.fromEntries(env.DB.sql.prepare("SELECT account, amount FROM finance_journal WHERE ref = ? AND kind = 'payout_returned'").all(id).map((r) => [r.account, r.amount]));
  assert.equal(j.wise_cash, 10000);
  assert.equal(j.creator_payable, -10000);
  balanced(env);
});

test('W8: the reserve floor counts a disputed share as covered only while the creator still has it', async () => {
  const env = await sale();
  await E.applyDispute(env, dispute('needs_response'));
  assert.equal(await P.disputeExposure(env, { dispute_fee_cents: 2000 }), 1000 + 2000 - 850, 'held: the share covers part of it');
  // the share had already been paid out: the dispute's debit took the balance below zero
  env.DB.sql.prepare("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('u_maker', 'payout', -850, 'po_x', 'x', 0, 0, 'gbp', 'payout:po_x')").run();
  assert.equal(await P.disputeExposure(env, { dispute_fee_cents: 2000 }), 1000 + 2000, 'nothing held: the whole amount and fee');
});

// ---- the owner's decisions (2026-12-12) -------------------------------------------------------------------------------

test('decision 1: an early fraud warning or inquiry on a sale at or below the dispute fee is refunded in full; a larger one alerts', async () => {
  const { autoRefundSmall } = await import('../src/refunds.ts');
  const env = await sale();
  Object.assign(env, { STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_API_BASE: 'https://stripe.test' });
  const calls = [], real = globalThis.fetch;
  globalThis.fetch = async (url, init) => { calls.push({ url: String(url), key: init.headers['idempotency-key'], body: init.body }); return new Response(JSON.stringify({ id: 're_auto', status: 'succeeded', amount: 1000, currency: 'gbp', payment_intent: 'pi_1' }), { status: 200 }); };
  try {
    await E.applyDispute(env, dispute('warning_needs_response'));
    assert.equal(await autoRefundSmall(env, 'pi_1', 'inquiry', 'dp_1', 1000), 'refunded');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].key, 'auto:inquiry:dp_1');
    assert.equal(row(env).status, 'refunded');
    assert.equal(share(env), 0);
    assert.equal(await E.applyDispute(env, dispute('warning_closed')), 'none', 'the inquiry closing gives nothing back');
    const big = await sale();
    Object.assign(big, { STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_API_BASE: 'https://stripe.test' });
    assert.equal(await autoRefundSmall(big, 'pi_1', 'early_fraud_warning', 'issfr_1', 999), 'alerted');
    assert.equal(calls.length, 1, 'no refund above the dispute fee');
  } finally { globalThis.fetch = real; }
  balanced(env);
});

test('decision 4: binding a payout account checks the live transfer requirements and refuses a route that cannot be filled', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true);
  await P.seedFixtureCreator(env, 'admin', 'u_maker');
  wise.transferFields.GBP = [{ key: 'transferPurposeInvoiceNumber', required: true }];
  await assert.rejects(P.bindRecipient(env, S, 'u_maker', { type: 'sort_code', details: { sortCode: '040004', accountNumber: '12345678' } }, wise), (e) => e.code === 'payout_route_unsupported');
  assert.equal([...wise.recipients.values()].filter((r) => r.active).length, 0, 'the recipient made at Wise is deactivated');
  wise.transferFields.GBP = [{ key: 'transferPurpose', required: true, values: [{ key: 'other', name: 'Other' }, { key: 'royalties', name: 'Royalties' }] }];
  const prof = await P.bindRecipient(env, S, 'u_maker', { type: 'sort_code', details: { sortCode: '040004', accountNumber: '12345678' } }, wise);
  assert.ok(prof.wise_recipient_id);
});

test('R1: the live Wise client funds a transfer from the GBP balance, reading the balance id once', async () => {
  const env = { WISE_API_BASE: 'https://api.wise-sandbox.com', WISE_API_TOKEN: 't', WISE_PROFILE_ID: '42' };
  const calls = [], real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: init.body });
    if (String(url).includes('/balances')) return new Response(JSON.stringify([{ id: 7, currency: 'GBP', amount: { value: 10, currency: 'GBP' } }]), { status: 200 });
    return new Response(JSON.stringify({ type: 'BALANCE', status: 'COMPLETED', errorCode: null }), { status: 201 });
  };
  try {
    const api = W.wise(env);
    assert.deepEqual(await api.fund('1'), { status: 'COMPLETED' });
    assert.deepEqual(await api.fund('2'), { status: 'COMPLETED' });
    assert.equal(calls.filter((c) => c.url.includes('/balances')).length, 1, 'the balance id is cached per client');
    assert.equal(JSON.parse(calls.at(-1).body).balanceId, 7);
  } finally { globalThis.fetch = real; }
});

test('decision 1: a small inquiry whose refund failed is refunded when the event is retried, and a large one alerts only once', async () => {
  const { autoRefundSmall } = await import('../src/refunds.ts');
  const env = await sale();
  Object.assign(env, { STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_API_BASE: 'https://stripe.test' });
  assert.equal(await E.applyDispute(env, dispute('warning_needs_response')), 'held');
  // the event is retried: the hold already exists, so applyDispute answers open, and the refund is tried again
  assert.equal(await E.applyDispute(env, dispute('warning_needs_response')), 'open');
  const real = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ id: 're_auto', status: 'succeeded', amount: 1000, currency: 'gbp', payment_intent: 'pi_1' }), { status: 200 });
  try { assert.equal(await autoRefundSmall(env, 'pi_1', 'inquiry', 'dp_1', 1000, false), 'refunded'); }
  finally { globalThis.fetch = real; }
  assert.equal(row(env).status, 'refunded');
  const big = await sale();
  assert.equal(await autoRefundSmall(big, 'pi_1', 'inquiry', 'dp_2', 999, false), 'none', 'a later event on a large inquiry sends no second alert');
});

// ---- W10: cash between Stripe and Wise, and dispute fees, in the books ------------------------------------------------
const C = await import('../src/cash.ts');
const acct = (env, a) => env.DB.sql.prepare('SELECT COALESCE(SUM(amount), 0) AS n FROM finance_journal WHERE account = ?').get(a).n;

test('W10: a Stripe payout is in transit until the matching Wise credit, once; a credit that came first is matched later', async () => {
  const env = await sale();
  const clearing = acct(env, 'stripe_clearing');
  assert.equal(await C.stripePayoutPaid(env, { id: 'po_1', amount: 5000, currency: 'gbp', arrival_date: Math.floor(Date.now() / 1000) }), true);
  assert.equal(await C.stripePayoutPaid(env, { id: 'po_1', amount: 5000, currency: 'gbp' }), false, 'a replay books nothing');
  assert.equal(acct(env, 'cash_in_transit'), 5000);
  assert.equal(acct(env, 'stripe_clearing'), clearing - 5000);
  assert.equal(await C.wiseBalanceUpdate(env, 'd_debit', { amount: 50, currency: 'GBP', transaction_type: 'debit' }), 'ignored');
  assert.equal(await C.wiseBalanceUpdate(env, 'd_other', { step_id: 'd_other', amount: 12.34, currency: 'GBP', transaction_type: 'credit', channel_name: 'TRANSFER' }), 'unmatched');
  assert.equal(await C.wiseBalanceUpdate(env, 'd_1', { step_id: 'd_1', amount: 50, currency: 'GBP', transaction_type: 'credit', channel_name: 'TRANSFER' }), 'matched');
  assert.equal(await C.wiseBalanceUpdate(env, 'd_1', { step_id: 'd_1', amount: 50, currency: 'GBP', transaction_type: 'credit', channel_name: 'TRANSFER' }), 'duplicate');
  assert.equal(acct(env, 'cash_in_transit'), 0);
  assert.equal(acct(env, 'wise_cash'), 5000);
  // Wise's credit arrives before Stripe's event
  assert.equal(await C.wiseBalanceUpdate(env, 'd_2', { step_id: 'd_2', amount: 70, currency: 'GBP', transaction_type: 'credit', channel_name: 'TRANSFER' }), 'unmatched');
  await C.stripePayoutPaid(env, { id: 'po_2', amount: 7000, currency: 'gbp' });
  assert.equal(acct(env, 'cash_in_transit'), 0);
  assert.equal(acct(env, 'wise_cash'), 12000);
  balanced(env);
});

test('W10: a payout that fails after it was paid goes back to clearing; one that never arrives alerts once', async () => {
  const env = await sale();
  const clearing = acct(env, 'stripe_clearing');
  await C.stripePayoutPaid(env, { id: 'po_1', amount: 5000, currency: 'gbp' });
  assert.equal(await C.stripePayoutFailed(env, { id: 'po_1', amount: 5000, currency: 'gbp' }), true);
  assert.equal(await C.stripePayoutFailed(env, { id: 'po_1', amount: 5000, currency: 'gbp' }), false);
  assert.equal(acct(env, 'cash_in_transit'), 0);
  assert.equal(acct(env, 'stripe_clearing'), clearing);
  await C.stripePayoutPaid(env, { id: 'po_late', amount: 900, currency: 'gbp', arrival_date: 1 });
  assert.equal(await C.reconcileCash(env), 1);
  assert.equal(await C.reconcileCash(env), 0, 'told once');
  balanced(env);
});

test('W10: dispute fees from the dispute balance transactions are a provider expense, booked once', async () => {
  const env = await sale();
  const before = acct(env, 'provider_expense');
  const d = dispute('needs_response', { balance_transactions: [{ id: 'txn_d1', amount: -1000, fee: 2000, currency: 'gbp' }] });
  assert.equal(await C.disputeFees(env, d), 2);
  await C.disputeFees(env, d);
  assert.equal(acct(env, 'provider_expense') - before, 2000);
  await C.disputeFees(env, dispute('won', { balance_transactions: [{ id: 'txn_d1', amount: -1000, fee: 2000, currency: 'gbp' }, { id: 'txn_d2', amount: 1000, fee: -2000, currency: 'gbp' }] }));
  assert.equal(acct(env, 'provider_expense') - before, 0, 'a returned fee reverses it');
  balanced(env);
});

test('W10: one Wise credit is matched to at most one Stripe payout, even when two payouts of that amount are paid at once', async () => {
  const env = await sale();
  assert.equal(await C.wiseBalanceUpdate(env, 'd_x', { step_id: 'd_x', amount: 50, currency: 'GBP', transaction_type: 'credit', channel_name: 'TRANSFER' }), 'unmatched');
  await Promise.all([C.stripePayoutPaid(env, { id: 'po_a', amount: 5000, currency: 'gbp' }), C.stripePayoutPaid(env, { id: 'po_b', amount: 5000, currency: 'gbp' })]);
  const arrived = env.DB.sql.prepare("SELECT COUNT(*) AS n FROM stripe_payouts WHERE status = 'arrived'").get().n;
  assert.ok(arrived <= 1);
  assert.equal(acct(env, 'wise_cash'), 5000 * arrived);
  assert.equal(acct(env, 'cash_in_transit'), 10000 - 5000 * arrived);
  balanced(env);
});

test('R13: a credit is matched only when the pair is the one answer: near the expected arrival, and no second candidate', async () => {
  const env = await sale(), DAY = 86400000, sec = (ms) => Math.floor(ms / 1000);
  // an owner's top-up of the same amount, three weeks after a payout's expected arrival, is not taken for its settlement
  await C.stripePayoutPaid(env, { id: 'po_old', amount: 5000, currency: 'gbp', arrival_date: sec(Date.now() - 21 * DAY) });
  assert.equal(await C.wiseBalanceUpdate(env, 'd_topup', { step_id: 'd_topup', amount: 50, currency: 'GBP', transaction_type: 'credit', channel_name: 'TRANSFER' }), 'unmatched');
  // two open payouts of one amount near the credit: left for an admin, nothing booked
  await C.stripePayoutPaid(env, { id: 'po_1', amount: 7000, currency: 'gbp' });
  await C.stripePayoutPaid(env, { id: 'po_2', amount: 7000, currency: 'gbp' });
  assert.equal(await C.wiseBalanceUpdate(env, 'd_7', { step_id: 'd_7', amount: 70, currency: 'GBP', transaction_type: 'credit', channel_name: 'TRANSFER' }), 'unmatched');
  assert.equal(acct(env, 'wise_cash'), 0);
  // two credits of one amount near one payout: the same
  await C.wiseBalanceUpdate(env, 'd_9a', { step_id: 'd_9a', amount: 90, currency: 'GBP', transaction_type: 'credit', channel_name: 'TRANSFER' });
  await C.wiseBalanceUpdate(env, 'd_9b', { step_id: 'd_9b', amount: 90, currency: 'GBP', transaction_type: 'credit', channel_name: 'TRANSFER' });
  await C.stripePayoutPaid(env, { id: 'po_9', amount: 9000, currency: 'gbp' });
  await C.reconcileCash(env);
  assert.equal(acct(env, 'wise_cash'), 0);
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM stripe_payouts WHERE status = 'arrived'").get().n, 0);
  // the one answer is still matched
  await C.stripePayoutPaid(env, { id: 'po_3', amount: 3000, currency: 'gbp' });
  assert.equal(await C.wiseBalanceUpdate(env, 'd_3', { step_id: 'd_3', amount: 30, currency: 'GBP', transaction_type: 'credit', channel_name: 'TRANSFER' }), 'matched');
  assert.equal(acct(env, 'wise_cash'), 3000);
  balanced(env);
});

test('W10: a failure handled before its paid event books nothing; a returned creator transfer is never a settlement', async () => {
  const env = await sale();
  const clearing = acct(env, 'stripe_clearing');
  assert.equal(await C.stripePayoutFailed(env, { id: 'po_f', amount: 5000, currency: 'gbp' }), false);
  assert.equal(await C.stripePayoutPaid(env, { id: 'po_f', amount: 5000, currency: 'gbp' }), false);
  assert.equal(acct(env, 'stripe_clearing'), clearing);
  assert.equal(acct(env, 'cash_in_transit'), 0);
  env.DB.sql.exec("INSERT INTO payouts (id, user_id, amount_pence, net_pence, status, recipient_id, target_currency, requested_at, updated_at, wise_transfer_id) VALUES ('pay_1', 'u_maker', 3000, 3000, 'sent', 'r1', 'GBP', 0, 0, '777')");
  await C.stripePayoutPaid(env, { id: 'po_2', amount: 3000, currency: 'gbp' });
  assert.equal(await C.wiseBalanceUpdate(env, 'd_ret', { step_id: 'd_ret', amount: 30, currency: 'GBP', transaction_type: 'credit', transfer_reference: '777' }), 'returned_transfer');
  assert.equal(acct(env, 'cash_in_transit'), 3000, 'the Stripe payout is still in transit');
  assert.equal(await C.wiseBalanceUpdate(env, 'd_set', { step_id: 'd_set', amount: 30, currency: 'GBP', transaction_type: 'credit', transfer_reference: 'BNK-1', channel_name: 'TRANSFER' }), 'matched');
  balanced(env);
});

test('W10: a credit stored before its match failed is matched on redelivery, and by the cron', async () => {
  const env = await sale();
  await C.stripePayoutPaid(env, { id: 'po_r', amount: 4000, currency: 'gbp' });
  // a stored credit whose match never ran (the Worker stopped after storing it)
  env.DB.sql.prepare("INSERT INTO wise_credits (id, amount, currency, settlement, received_at) VALUES ('d_r', 4000, 'GBP', 1, ?)").run(Date.now());
  assert.equal(await C.wiseBalanceUpdate(env, 'd_r', { step_id: 'd_r', amount: 40, currency: 'GBP', transaction_type: 'credit', channel_name: 'TRANSFER' }), 'matched');
  assert.equal(await C.wiseBalanceUpdate(env, 'd_r', { step_id: 'd_r', amount: 40, currency: 'GBP', transaction_type: 'credit', channel_name: 'TRANSFER' }), 'duplicate');
  await C.stripePayoutPaid(env, { id: 'po_s', amount: 6000, currency: 'gbp' });
  env.DB.sql.prepare("INSERT INTO wise_credits (id, amount, currency, settlement, received_at) VALUES ('d_s', 6000, 'GBP', 1, ?)").run(Date.now());
  await C.reconcileCash(env);
  assert.equal(acct(env, 'cash_in_transit'), 0);
  assert.equal(acct(env, 'wise_cash'), 10000);
  balanced(env);
});

// ---- 2026-12-12 re-verification follow-ups (N1 to N9) -----------------------------------------------------------------

test('N1: a Stripe event that keeps failing does not block the others, and is given up after a few attempts', async () => {
  const { retryInbox } = await import('../src/stripe-inbox.ts');
  const processed = [];
  const retryStripeEvents = (env) => retryInbox(env, async (env, ev) => { processed.push(ev.id); await env.DB.prepare('UPDATE stripe_events SET processed_at = 1, attempts = attempts + 1 WHERE id = ?').bind(ev.id).run(); });
  const env = await sale();
  Object.assign(env, { STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_API_BASE: 'https://stripe.test' });
  env.DB.sql.exec("INSERT INTO stripe_events (id, type, received_at) VALUES ('evt_bad', 'charge.dispute.created', 0), ('evt_ok', 'customer.created', 1)");
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => String(url).includes('evt_bad')
    ? new Response(JSON.stringify({ error: { message: 'No such event' } }), { status: 404 })
    : new Response(JSON.stringify({ id: 'evt_ok', type: 'customer.created', data: { object: {} } }), { status: 200 });
  try {
    assert.equal(await retryStripeEvents(env), 1, 'the good event is processed behind the bad one');
    assert.ok(env.DB.sql.prepare("SELECT processed_at FROM stripe_events WHERE id = 'evt_ok'").get().processed_at);
    for (let i = 0; i < 10; i++) await retryStripeEvents(env);
    const bad = env.DB.sql.prepare("SELECT attempts, failed_at FROM stripe_events WHERE id = 'evt_bad'").get();
    assert.equal(bad.attempts, 8);
    assert.ok(bad.failed_at, 'given up');
  } finally { globalThis.fetch = real; }
});

test('N2: a transfer purpose is taken only on a whole match, never "Rent or other property expenses" for "Other"', () => {
  const guide = [['buy.property', 'Buying property abroad'], ['rent.property', 'Rent or other property expenses'], ['mortgage', 'Mortgage payment'],
    ['tuition', 'Tuition fees or studying expenses'], ['family', 'Sending money home to family'], ['living', 'General monthly living expenses'], ['other', 'Other']]
    .map(([k, n]) => ({ key: `verification.transfers.purpose.${k}`, name: n }));
  assert.equal(W.pickPurpose(guide), null, 'neither royalties nor services: held (the owner\'s rule), never "Other"');
  assert.equal(W.pickPurpose([...guide, { key: 'x.services', name: 'Services' }, { key: 'x.royalties', name: 'Royalties' }]).key, 'x.royalties', 'royalties first');
  assert.equal(W.pickPurpose([{ key: 'GOODS', name: 'Goods' }, { key: 'SERVICES', name: 'Services' }]).key, 'SERVICES');
  // CNY to Alipay from a business profile (Wise sandbox, 2026-12-13): purpose SALARY_PAYMENT or SERVICES, then a required
  // sub-purpose; the owner chose Software development service (2026-12-13)
  assert.equal(W.pickPurpose([{ key: 'SALARY_PAYMENT', name: 'Salary payment' }, { key: 'SERVICES', name: 'Pay for services' }]).key, 'SERVICES');
  const alipaySub = ['INTERPRETATION_SERVICE=Interpretation service', 'TRANSLATION_SERVICE=Translation service', 'HUMAN_RESOURCE_SERVICE=Human resource service', 'ESTATE_AGENCY_SERVICE=Estate agency service', 'SOFTWARE_DEVELOPMENT_SERVICE=Software development service', 'WEB_DESIGN_OR_DEVELOPMENT_SERVICE=Web design or development service', 'DRAFTING_LEGAL_SERVICE=Drafting legal service', 'LEGAL_RELATED_CERTIFICATION_SERVICE=Legal related certification service', 'ACCOUNTING_SERVICE=Accounting service', 'ARCHITECTURAL_DECORATION_DESIGN_SERVICE=Architectural decoration design service', 'ADVERTISING_SERVICE=Advertising service', 'MARKET_RESEARCH_SERVICE=Market research service', 'EXHIBITION_BOOTH_SERVICE=Exhibition booth service', 'ECOMMERCE_PROMOTION_SERVICE=Commission from online sales'].map((x) => { const [key, name] = x.split('='); return { key, name }; });
  assert.equal(W.pickPurpose(alipaySub).key, 'SOFTWARE_DEVELOPMENT_SERVICE');
  assert.equal(W.pickPurpose([{ key: 'x', name: 'Interpretation service' }, { key: 'y', name: 'Financial services' }]), null);
  assert.equal(W.pickPurpose([{ key: 'verification.transfers.purpose.financial.services', name: 'Financial services' },
    { key: 'verification.transfers.purpose.pay.for.goods.or.services', name: 'Paying for goods or services' }]), null, 'dotted keys match only as a whole');
  assert.equal(W.pickPurpose([{ key: 'verification.transfers.purpose.services', name: 'Business services' }]).key, 'verification.transfers.purpose.services');
  assert.equal(W.pickPurpose(guide.slice(0, 6)), null, 'nothing accepted: the payout is held');
});

test('N3: a refund state handled before the refund event waits for the amount, then books what came back', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true), id = await authorised(env, wise);
  await P.runPayouts(env, S, wise);
  const t = payout(env, id).wise_transfer_id;
  wise.simulate(t, 'outgoing_payment_sent');
  await P.runPayouts(env, S, wise);
  wise.simulate(t, 'funds_refunded');
  assert.equal(await P.wiseEvent(env, S, 'd_s', t, 'funds_refunded', wise, { type: 'transfers#state-change' }), 'refund_pending');
  assert.notEqual(payout(env, id).status, 'returned');
  assert.equal(await P.wiseEvent(env, S, 'd_r', t, 'funds_refunded', wise, { type: 'transfers#refund', refundAmount: 95.00, refundCurrency: 'GBP' }), 'returned');
  assert.equal(payout(env, id).returned_pence, 9500);
  balanced(env);
});

test('N4: a payout whose route needs details the platform cannot give is held with an end, and admins are told once', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true), id = await authorised(env, wise);
  wise.transferFields.GBP = [{ key: 'transferPurpose', name: 'Purpose', type: 'select', required: true, refresh: false, values: [{ key: 'rent', name: 'Rent or other property expenses' }] }];
  await P.runPayouts(env, S, wise);
  let p = payout(env, id);
  assert.equal(p.hold_reason, 'transfer_details_required');
  assert.ok(p.action_due_at > Date.now(), 'the hold has an end');
  assert.equal(p.alerted_reason, 'transfer_details_required');
  await P.runPayouts(env, S, wise);
  env.DB.sql.exec(`UPDATE payouts SET action_due_at = 1 WHERE id = '${id}'`);
  await P.runPayouts(env, S, wise);
  p = payout(env, id);
  assert.equal(p.status, 'canceled', 'cancelled at the end, its amount returned');
  balanced(env);
});

test('N2: the purpose declared to Wise is kept on the payout', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true), id = await authorised(env, wise);
  wise.transferFields.GBP = [{ key: 'transferPurpose', name: 'Purpose', type: 'select', required: true, refresh: false, values: [{ key: 'rent', name: 'Rent or other property expenses' }, { key: 'SERVICES', name: 'Services' }] }];
  await P.runPayouts(env, S, wise);
  assert.deepEqual(JSON.parse(payout(env, id).transfer_details), { transferPurpose: 'SERVICES' });
});

test('N7: a prevented dispute follows its case type: block releases, resolution ends the sale', async () => {
  const a = await sale();
  await E.applyDispute(a, dispute('needs_response', { balance_transactions: withdrawn }));
  assert.equal(await E.applyDispute(a, dispute('prevented', { balance_transactions: withdrawn, payment_method_details: { card: { case_type: 'block' } } })), 'won');
  const b = await sale();
  await E.applyDispute(b, dispute('needs_response'));
  assert.equal(await E.applyDispute(b, dispute('prevented', { payment_method_details: { card: { case_type: 'resolution' } } })), 'lost');
});

test('N1: an outage never makes an event give up', async () => {
  const { retryInbox } = await import('../src/stripe-inbox.ts');
  const env = await sale();
  Object.assign(env, { STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_API_BASE: 'https://stripe.test' });
  env.DB.sql.exec("INSERT INTO stripe_events (id, type, received_at) VALUES ('evt_x', 'charge.refunded', 0)");
  const real = globalThis.fetch;
  globalThis.fetch = async () => new Response('{}', { status: 503 });
  try { for (let i = 0; i < 10; i++) await retryInbox(env, async () => {}); }
  finally { globalThis.fetch = real; }
  const r = env.DB.sql.prepare("SELECT attempts, failed_at FROM stripe_events WHERE id = 'evt_x'").get();
  assert.equal(r.failed_at, null);
});

test('N3: a returned transfer older than the polling window is still looked at while it waits for its refund amount', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true), id = await authorised(env, wise);
  await P.runPayouts(env, S, wise);
  const t = payout(env, id).wise_transfer_id;
  wise.simulate(t, 'outgoing_payment_sent');
  await P.runPayouts(env, S, wise);
  env.DB.sql.exec(`UPDATE payouts SET sent_at = 1, next_check_at = 0 WHERE id = '${id}'`);
  wise.simulate(t, 'funds_refunded');
  await P.runPayouts(env, S, wise);
  const p = payout(env, id);
  assert.match(p.hold_reason, /^refund_wait:/);
  assert.ok(p.next_check_at < Date.now() + 3600000, 'polled again soon, not parked');
});

test('F1: a payout that leaves a route hold for a waiting reason loses the deadline and is not cancelled', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true), id = await authorised(env, wise);
  wise.transferFields.GBP = [{ key: 'transferPurpose', name: 'Purpose', type: 'select', required: true, refresh: false, values: [{ key: 'rent', name: 'Rent or other property expenses' }] }];
  await P.runPayouts(env, S, wise);
  assert.ok(payout(env, id).action_due_at);
  // the route is usable again, but the balance is short: it waits for cash with no deadline
  wise.transferFields.GBP = [];
  wise.cash = 0;
  await P.runPayouts(env, S, wise);
  const p = payout(env, id);
  assert.equal(p.hold_reason, 'insufficient_cash');
  assert.equal(p.action_due_at, null);
});

test('F4: an outage during processing is not counted towards giving an event up', async () => {
  const { retryInbox } = await import('../src/stripe-inbox.ts');
  const env = await sale();
  Object.assign(env, { STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_API_BASE: 'https://stripe.test' });
  env.DB.sql.exec("INSERT INTO stripe_events (id, type, received_at, attempts) VALUES ('evt_y', 'charge.refunded', 0, 7)");
  const real = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ id: 'evt_y', type: 'charge.refunded', data: { object: {} } }), { status: 200 });
  const outage = Object.assign(new Error('The payment service could not be reached'), { code: 'stripe_unknown' });
  try { await retryInbox(env, async () => { throw outage; }); }
  finally { globalThis.fetch = real; }
  assert.equal(env.DB.sql.prepare("SELECT failed_at FROM stripe_events WHERE id = 'evt_y'").get().failed_at, null);
});

test('F5: an event whose processing keeps meeting a Stripe error does not hold up the events behind it', async () => {
  const { retryInbox } = await import('../src/stripe-inbox.ts');
  const env = await sale();
  Object.assign(env, { STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_API_BASE: 'https://stripe.test' });
  env.DB.sql.exec("INSERT INTO stripe_events (id, type, received_at) VALUES ('evt_stuck', 'charge.refunded', 0), ('evt_next', 'charge.refunded', 1)");
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => new Response(JSON.stringify({ id: String(url).split('/').pop(), type: 'charge.refunded', data: { object: {} } }), { status: 200 });
  const done = [];
  try {
    await retryInbox(env, async (env, ev) => {
      if (ev.id === 'evt_stuck') throw Object.assign(new Error('Payment service: HTTP 500'), { code: 'stripe_unknown' });
      done.push(ev.id); await env.DB.prepare('UPDATE stripe_events SET processed_at = 1 WHERE id = ?').bind(ev.id).run();
    });
  } finally { globalThis.fetch = real; }
  assert.deepEqual(done, ['evt_next']);
});

// ---- Wise sandbox findings (2026-12-12) --------------------------------------------------------------------------------

test('sandbox F8: two creators Wise gives the same recipient keep their own rows, and it is not deactivated while one uses it', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true);
  let shared = true;
  const api = Object.assign(Object.create(wise), { async createRecipient(a) { const r = await wise.createRecipient(a); if (!shared) return r; wise.recipients.set('r_same', { ...wise.recipients.get(r.id) }); return { ...r, id: 'r_same' }; } });
  for (const u of ['u_maker', 'u_buyer']) {
    await P.seedFixtureCreator(env, 'admin', u);
    await P.bindRecipient(env, S, u, { type: 'sort_code', details: { sortCode: '040004', accountNumber: '12345678' } }, api);
  }
  assert.deepEqual(env.DB.sql.prepare("SELECT user_id FROM payout_recipients WHERE id = 'r_same' ORDER BY user_id").all().map((r) => r.user_id), ['u_buyer', 'u_maker']);
  shared = false;
  await P.bindRecipient(env, S, 'u_buyer', { type: 'sort_code', details: { sortCode: '200000', accountNumber: '55779911' } }, api);
  assert.equal(wise.recipients.get('r_same').active, true, 'still used by u_maker');
  assert.equal(env.DB.sql.prepare("SELECT deactivated_at FROM payout_recipients WHERE id = 'r_same' AND user_id = 'u_maker'").get().deactivated_at, null);
});

test('sandbox F9: Wise\'s email recipient type is never offered and cannot be bound', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true);
  await P.seedFixtureCreator(env, 'admin', 'u_maker');
  await assert.rejects(P.bindRecipient(env, S, 'u_maker', { type: 'email', details: { email: 'x@y.test' } }, wise), (e) => e.code === 'payout_route_unsupported');
  assert.equal(wise.recipients.size, 0, 'nothing was created at Wise');
  const parsed = W.parseRequirements([{ type: 'sort_code', title: 'UK', fields: [] }, { type: 'email', title: 'Email', fields: [{ name: 'Email', group: [{ key: 'email' }] }] }, { type: 'EMAIL', fields: [] }]);
  assert.deepEqual(parsed.map((x) => x.type), ['sort_code']);
  const r = await P.payoutRequirements(env, S, 'u_maker', wise);
  assert.ok(r.types.length > 0);
  assert.ok(!r.types.some((x) => x.type === 'email'));
});

test('sandbox F3: a funding Wise refuses outright alerts once, waits an hour, and has an end', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true), id = await authorised(env, wise);
  let calls = 0;
  const api = Object.assign(Object.create(wise), { async fund() { calls++; throw Object.assign(new (await import('../src/env.ts')).AppError(502, 'Payout service: forbidden', 'wise_error', 'forbidden')); } });
  await P.runPayouts(env, S, api);
  let p = payout(env, id);
  assert.match(p.hold_reason, /^fund_refused:/);
  assert.equal(p.alerted_reason, 'fund_refused');
  assert.ok(p.action_due_at > Date.now());
  await P.runPayouts(env, S, api);
  assert.equal(calls, 1, 'not called again within the hour');
});

test('sandbox F12: a transfer Wise refuses to create alerts once, is asked again hourly, and has an end', async () => {
  const { AppError } = await import('../src/env.ts');
  const env = await wiseWorld(), wise = W.mockWise(true), id = await authorised(env, wise);
  let calls = 0;
  const api = Object.assign(Object.create(wise), { async createTransfer() { calls++; throw Object.assign(new AppError(502, 'Payout service: this route is closed', 'wise_error', 'transfer.not.allowed'), { httpStatus: 422 }); } });
  await P.runPayouts(env, S, api);
  let p = payout(env, id);
  assert.equal(p.hold_reason, 'transfer_refused');
  assert.equal(p.alerted_reason, 'transfer_refused');
  assert.ok(p.action_due_at > Date.now(), 'it ends');
  await P.runPayouts(env, S, api);
  assert.equal(calls, 1, 'not created again within the hour');
});

test('sandbox F12: a bank-details refusal asks the creator to correct the payout account', async () => {
  const { AppError } = await import('../src/env.ts');
  const env = await wiseWorld(), wise = W.mockWise(true), id = await authorised(env, wise);
  const api = Object.assign(Object.create(wise), { async createTransfer() { throw Object.assign(new AppError(502, 'Payout service: We could not send to this payee as we are unable to recognise the bank', 'wise_error', 'validation.failure.bankDetails.missing'), { httpStatus: 422, field: 'account' }); } });
  await P.runPayouts(env, S, api);
  const p = payout(env, id);
  assert.equal(p.hold_reason, 'recipient_invalid');
  assert.ok(p.action_due_at > Date.now());
});

test('sandbox F11: a return refunded with Wise\'s fee books the fee back, and the creator gets their net', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true), id = await authorised(env, wise);
  await P.runPayouts(env, S, wise);
  const p0 = payout(env, id), t = p0.wise_transfer_id;
  env.DB.sql.prepare('UPDATE payouts SET source_debit_pence = net_pence + 145 WHERE id = ?').run(id);
  env.DB.sql.prepare("UPDATE finance_journal SET amount = amount + (CASE account WHEN 'provider_expense' THEN 145 WHEN 'wise_cash' THEN -145 ELSE 0 END) WHERE ref = ? AND kind = 'payout_funded'").run(id);
  balanced(env);
  const expense0 = env.DB.sql.prepare("SELECT COALESCE(SUM(amount), 0) AS n FROM finance_journal WHERE ref = ? AND account = 'provider_expense'").get(id).n;
  assert.ok(expense0 >= 145);
  wise.simulate(t, 'outgoing_payment_sent');
  await P.runPayouts(env, S, wise);
  wise.simulate(t, 'cancelled');
  await P.wiseEvent(env, S, 'd_c', t, 'cancelled', wise);
  wise.simulate(t, 'funds_refunded');
  assert.equal(await P.wiseEvent(env, S, 'd_r', t, 'funds_refunded', wise, { type: 'transfers#refund', refundAmount: (p0.net_pence + 145) / 100, refundCurrency: 'GBP' }), 'returned');
  const j = Object.fromEntries(env.DB.sql.prepare("SELECT account, amount FROM finance_journal WHERE ref = ? AND kind = 'payout_returned'").all(id).map((r) => [r.account, r.amount]));
  assert.equal(j.wise_cash, p0.net_pence + 145, 'everything Wise refunded is in Wise cash');
  assert.equal(j.provider_expense, -145, 'the refunded fee is no longer an expense');
  assert.equal(payout(env, id).returned_pence, p0.net_pence);
  assert.equal((await P.balanceOf(env, 'u_maker')).available, p0.amount_pence, 'the creator gets back their own amount, not the fee');
  balanced(env);
});

test('sandbox F10: a check result Wise wants accepted waits for an operator, and approving accepts it at Wise', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true);
  await P.seedFixtureCreator(env, 'admin', 'u_maker');
  wise.verify = { outcome: 'SUCCESS', requiresAcceptance: true, quoteId: 'q_conf' };
  await P.bindRecipient(env, S, 'u_maker', { type: 'sort_code', details: { sortCode: '200000', accountNumber: '55779911' } }, wise);
  let prof = env.DB.sql.prepare("SELECT * FROM payout_profiles WHERE user_id = 'u_maker'").get();
  assert.equal(prof.verification_status, 'review', 'never passed automatically');
  assert.equal(prof.recipient_accept_required, 1);
  const refusing = Object.assign(Object.create(wise), { async acceptConfirmation() { throw new (await import('../src/env.ts')).AppError(502, 'Payout service: forbidden', 'wise_error'); } });
  await assert.rejects(P.recordChecks(env, 'u_admin', 'u_maker', { recipient: 'approve' }, refusing), /forbidden/);
  assert.equal(env.DB.sql.prepare("SELECT verification_status FROM payout_profiles WHERE user_id = 'u_maker'").get().verification_status, 'review', 'nothing approved when Wise refuses');
  await P.recordChecks(env, 'u_admin', 'u_maker', { recipient: 'approve' }, wise);
  prof = env.DB.sql.prepare("SELECT * FROM payout_profiles WHERE user_id = 'u_maker'").get();
  assert.equal(prof.verification_status, 'passed');
  assert.equal(prof.recipient_accept_required, 0);
  assert.deepEqual(wise.accepted, [{ id: prof.wise_recipient_id, quoteId: 'q_conf' }]);
});

test('sandbox F10: an approval does not carry over to an account linked while Wise was being asked', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true);
  await P.seedFixtureCreator(env, 'admin', 'u_maker');
  wise.verify = { outcome: 'SUCCESS', requiresAcceptance: true };
  await P.bindRecipient(env, S, 'u_maker', { type: 'sort_code', details: { sortCode: '200000', accountNumber: '55779911' } }, wise);
  const racing = Object.assign(Object.create(wise), { async acceptConfirmation(id, q) {
    await wise.acceptConfirmation(id, q);
    wise.verify = { outcome: 'FAILURE' };
    await P.bindRecipient(env, S, 'u_maker', { type: 'sort_code', details: { sortCode: '200000', accountNumber: '11223344' } }, wise);
  } });
  await assert.rejects(P.recordChecks(env, 'u_admin', 'u_maker', { recipient: 'approve' }, racing), (e) => e.code === 'payout_state');
  const prof = env.DB.sql.prepare("SELECT * FROM payout_profiles WHERE user_id = 'u_maker'").get();
  assert.equal(prof.verification_status, 'blocked', 'the new account keeps its own result');
  const first = env.DB.sql.prepare("SELECT id FROM payout_recipients WHERE user_id = 'u_maker' AND id != ?").get(prof.wise_recipient_id).id;
  assert.equal(env.DB.sql.prepare('SELECT verification_status FROM payout_recipients WHERE id = ? AND user_id = ?').get(first, 'u_maker').verification_status, 'review', 'the old account\'s history is left as it was');
});

test('sandbox F5: a sale whose fee cannot be read goes to the settlement holds, and releasing it looks the fee up again', async () => {
  const env = await sale();
  Object.assign(env, { STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_API_BASE: 'https://stripe.test' });
  const real = globalThis.fetch;
  let good = false;
  globalThis.fetch = async () => new Response(JSON.stringify({ id: 'pi_1', latest_charge: good ? { balance_transaction: { id: 'txn_1', amount: 1000, fee: 35, net: 965, currency: 'gbp', available_on: 0 } } : { balance_transaction: null } }), { status: 200 });
  try {
    for (let i = 0; i < 25; i++) await P.fillProcessingFees(env);
    assert.equal(row(env).fee_attempts, 20, 'no more tries once out of them');
    assert.match(row(env).settlement_issue, /^fee unreadable: /);
    assert.ok((await P.adminPayouts(env)).settlement_holds.some((h) => h.id === row(env).id), 'shown to admins');
    assert.equal(env.DB.sql.prepare("SELECT evidence_hold FROM creator_ledger WHERE ref = ? AND kind = 'sale'").get(row(env).id).evidence_hold, 1, 'its earnings wait');
    assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM creator_ledger WHERE ref = ? AND evidence_hold = 0 AND amount_cents != 0').get(row(env).id).n, 0, 'every line of the sale waits');
    assert.equal(await P.releaseSettlementHold(env, 'game', row(env).id, 'checked in Stripe'), true);
    assert.equal(row(env).settlement_issue, null);
    assert.equal(row(env).fee_attempts, 0);
    env.DB.sql.prepare('UPDATE purchases SET created_at = 0 WHERE id = ?').run(row(env).id); // older than the 30-day window
    good = true;
    assert.equal(await P.fillProcessingFees(env), 1, 'a released sale is looked up whatever its age');
    assert.equal(row(env).processing_cents, 35);
  } finally { globalThis.fetch = real; }
});

test('sandbox F5: a refunded sale held for its fee does not take the refund out of the creator\'s other sales', async () => {
  const env = await sale();
  Object.assign(env, { STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_API_BASE: 'https://stripe.test' });
  env.DB.sql.prepare("INSERT INTO creator_ledger (user_id, kind, amount_cents, currency, ref, note, available_at, created_at, event_key) VALUES ('u_maker', 'sale_refund', -(SELECT SUM(amount_cents) FROM creator_ledger WHERE ref = ?1), 'gbp', ?1, 'refund', 0, 0, 'test:refund')").run(row(env).id);
  env.DB.sql.prepare("INSERT INTO creator_ledger (user_id, kind, amount_cents, currency, ref, note, available_at, created_at, event_key) VALUES ('u_maker', 'sale', 1000, 'gbp', 'other_sale', 'other', 0, 0, 'test:other')").run();
  env.DB.sql.prepare('UPDATE creator_ledger SET available_at = 0').run();
  const before = (await P.balanceOf(env, 'u_maker'));
  assert.equal(before.available, 1000);
  const real = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ id: 'pi_1', latest_charge: { balance_transaction: null } }), { status: 200 });
  try { for (let i = 0; i < 20; i++) await P.fillProcessingFees(env); } finally { globalThis.fetch = real; }
  assert.match(row(env).settlement_issue, /^fee unreadable: /);
  const after = await P.balanceOf(env, 'u_maker');
  assert.equal(after.available, 1000, 'the other sale is still withdrawable in full');
});

test('a refund booked after a sale\'s earnings were held waits with them', async () => {
  const env = await sale();
  env.DB.sql.prepare("INSERT INTO creator_ledger (user_id, kind, amount_cents, currency, ref, note, available_at, created_at, event_key) VALUES ('u_maker', 'sale', 1000, 'gbp', 'other_sale', 'other', 0, 0, 'test:other')").run();
  env.DB.sql.prepare('UPDATE creator_ledger SET available_at = 0').run();
  await P.holdForSettlement(env, 'game', row(env).id, 'test hold');
  env.DB.sql.prepare("INSERT INTO creator_ledger (user_id, kind, amount_cents, currency, ref, note, available_at, created_at, event_key) VALUES ('u_maker', 'refund', -(SELECT SUM(amount_cents) FROM creator_ledger WHERE ref = ?1), 'gbp', ?1, 'refund', 0, 0, 'test:refund')").run(row(env).id);
  assert.equal((await P.balanceOf(env, 'u_maker')).available, 1000);
  env.DB.sql.prepare("INSERT INTO creator_ledger (user_id, kind, amount_cents, currency, ref, note, available_at, created_at, event_key) VALUES ('u_maker', 'dispute_won', -(SELECT amount_cents FROM creator_ledger WHERE event_key = 'test:refund'), 'gbp', ?1, 'won', 0, 0, 'test:won')").run(row(env).id);
  assert.equal((await P.balanceOf(env, 'u_maker')).available, 1000, 'a restoration waits with the held sale too');
  env.DB.sql.prepare("DELETE FROM creator_ledger WHERE event_key = 'test:won'").run();
  await P.releaseSettlementHold(env, 'game', row(env).id, 'checked');
  assert.equal((await P.balanceOf(env, 'u_maker')).available, 1000, 'released: the sale and its refund cancel out');
});

test('sandbox F7: a returned payout keeps no hold reason or next check', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true), id = await authorised(env, wise);
  await P.runPayouts(env, S, wise);
  const t = payout(env, id).wise_transfer_id;
  wise.simulate(t, 'funds_refunded');
  await P.wiseEvent(env, S, 'd_r', t, 'funds_refunded', wise, { type: 'transfers#refund', refundAmount: 102.00, refundCurrency: 'GBP' });
  const p = payout(env, id);
  assert.equal(p.status, 'returned');
  assert.equal(p.hold_reason, null);
  assert.equal(p.next_check_at, null);
  assert.equal(p.note, 'Cancelled before it was sent, and refunded');
});

test('sandbox F1: a payout failure event is kept with its reason on the payout', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true), id = await authorised(env, wise);
  await P.runPayouts(env, S, wise);
  const t = payout(env, id).wise_transfer_id;
  assert.equal(await P.storeWiseEvent(env, 'd_f', t, '', { type: 'transfers#payout-failure', failureCode: 'ACCOUNT_CLOSED', failureDescription: 'The account is closed' }), true);
  // the first attempt fails (Wise down): the event stays unprocessed and the reason is recorded when it is retried
  const down = Object.assign(Object.create(wise), { async transfer() { throw new W.WiseUnknown('down'); }, async getTransfer() { throw new W.WiseUnknown('down'); } });
  await P.processWiseEvent(env, S, 'd_f', t, down).catch(() => {});
  if (env.DB.sql.prepare("SELECT processed_at FROM wise_events WHERE id = 'd_f'").get().processed_at == null) await P.processWiseEvent(env, S, 'd_f', t, wise);
  assert.equal(payout(env, id).wise_failure, 'ACCOUNT_CLOSED: The account is closed');
  assert.equal(env.DB.sql.prepare("SELECT failure_code FROM wise_events WHERE id = 'd_f'").get().failure_code, 'ACCOUNT_CLOSED');
  assert.ok(env.DB.sql.prepare("SELECT processed_at FROM wise_events WHERE id = 'd_f'").get().processed_at != null);
  assert.equal(await P.storeWiseEvent(env, 'd_f', t, '', { type: 'transfers#payout-failure', failureCode: 'ACCOUNT_CLOSED' }), false, 'a redelivery is a duplicate');
});

test('Wise webhooks: the missing profile subscriptions are listed, then added to the public webhook URL', async () => {
  const env = { WISE_API_BASE: 'https://api.wise-sandbox.com', WISE_API_TOKEN: 't', WISE_PROFILE_ID: '42' };
  const url = 'https://hearthcade.com/api/wise/webhook', real = globalThis.fetch, posts = [];
  globalThis.fetch = async (u, init) => {
    assert.equal(String(u), 'https://api.wise-sandbox.com/v3/profiles/42/subscriptions');
    if (init.method === 'POST') { const b = JSON.parse(init.body); posts.push(b); return new Response(JSON.stringify({ id: 's_' + posts.length, ...b }), { status: 200 }); }
    return new Response(JSON.stringify([{ id: 's0', trigger_on: 'transfers#state-change', delivery: { version: '4.0.0', url } }, { id: 'sx', trigger_on: 'balances#credit', delivery: { url: 'https://elsewhere.test/h' } }]), { status: 200 });
  };
  try {
    const seen = await W.wiseWebhookSetup(env, url, false);
    assert.deepEqual(seen.events.map((e) => e.status), ['subscribed', 'missing', 'missing', 'missing']);
    assert.equal(posts.length, 0, 'a check changes nothing');
    assert.deepEqual(seen.others, [{ event: 'balances#credit', url: 'https://elsewhere.test/h' }]);
    const done = await W.wiseWebhookSetup(env, url, true);
    assert.deepEqual(done.events.map((e) => e.status), ['subscribed', 'created', 'created', 'created']);
    assert.deepEqual(posts.map((p) => p.trigger_on), ['transfers#refund', 'transfers#payout-failure', 'balances#update']);
    assert.ok(posts.every((p) => p.delivery.url === url && p.delivery.version === '4.0.0'));
  } finally { globalThis.fetch = real; }
});

test('Wise webhooks: a 429 is waited out once, then reported as too many requests', async () => {
  const env = { WISE_API_BASE: 'https://api.wise-sandbox.com', WISE_API_TOKEN: 't', WISE_PROFILE_ID: '42' };
  const real = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Response('{}', { status: 429, headers: { 'retry-after': '0' } }); };
  try { await assert.rejects(W.wiseWebhookSetup(env, 'https://hearthcade.com/api/wise/webhook', true), (e) => e.status === 429); }
  finally { globalThis.fetch = real; }
  assert.equal(calls, 2);
});

test('re-verification F13: older holds a run cannot clear do not starve a newer fundable withdrawal', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true), id = await authorised(env, wise);
  // two older withdrawals held for a creator with no payout profile: every run holds them again
  for (const h of ['po_old1', 'po_old2']) {
    env.DB.sql.exec(`INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_${h}', '${h}@x.test', 'H', '', 'user', 'active', 0)`);
    env.DB.sql.exec(`INSERT INTO payouts (id, user_id, amount_pence, withholding_pence, net_pence, status, recipient_id, target_currency, hold_reason, requested_at, updated_at)
      VALUES ('${h}', 'u_${h}', 500, 0, 500, 'held', 'r_none', 'GBP', 'first_payout_review', 1, 1)`);
  }
  await P.runPayouts(env, S, wise, 2);
  if (!payout(env, id).funded_at) await P.runPayouts(env, S, wise, 2);
  assert.ok(payout(env, id).funded_at, 'funded within two runs');
  assert.equal(payout(env, 'po_old1').status, 'held');
  assert.equal(payout(env, 'po_old2').status, 'held');
});

test('re-verification observations: a non-cash REJECTED funding alerts once; a later funding clears its deadline', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true), id = await authorised(env, wise);
  wise.fundAnswer = { status: 'REJECTED', errorCode: 'sca.required' };
  assert.equal((await P.runPayouts(env, S, wise)).fund_rejected, 1);
  let p = payout(env, id);
  assert.equal(p.alerted_reason, 'fund_rejected');
  assert.ok(p.action_due_at, 'the action period started');
  delete wise.fundAnswer;
  await P.runPayouts(env, S, wise);
  p = payout(env, id);
  assert.ok(p.funded_at);
  assert.equal(p.action_due_at, null, 'no deadline left on a funded withdrawal');
  balanced(env);
});

test('re-verification F14: linking the same account again changes nothing: no wait, no reset, no mail', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true);
  await P.seedFixtureCreator(env, 'admin', 'u_maker');
  const acct = { type: 'sort_code', details: { sortCode: '040004', accountNumber: '12345678' } };
  const first = await P.bindRecipient(env, S, 'u_maker', acct, wise);
  env.DB.sql.exec("UPDATE payout_profiles SET recipient_usable_at = 0, verification_status = 'fallback_passed', fallback_doc_reviewed_at = 5, fallback_doc_reviewed_by = 'admin'");
  const make = wise.createRecipient.bind(wise);
  wise.createRecipient = async (a) => ({ ...(await make(a)), id: first.wise_recipient_id });   // Wise: same account, same recipient
  const again = await P.bindRecipient(env, S, 'u_maker', acct, wise);
  assert.equal(again.wise_recipient_id, first.wise_recipient_id);
  assert.equal(again.recipient_usable_at, 0, 'no new wait');
  assert.equal(again.verification_status, 'fallback_passed', 'passed checks kept');
  assert.equal(again.fallback_doc_reviewed_at, 5);
  assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM payout_recipients WHERE replaced_at IS NOT NULL').get().n, 0);
  // another account is still a change: it waits
  wise.createRecipient = make;
  const other = await P.bindRecipient(env, S, 'u_maker', { type: 'sort_code', details: { sortCode: '040004', accountNumber: '87654321' } }, wise);
  assert.ok(other.recipient_usable_at > Date.now() + 47 * 3600000);
});

test('re-verification 09 AC6: a withdrawal in a currency closed after authorisation is cancelled before Wise, amount returned', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true), id = await authorised(env, wise);
  const r = await P.runPayouts(env, { ...S, payout_recipient_currencies: 'EUR,USD' }, wise);
  assert.equal(r.currency_closed, 1);
  const p = payout(env, id);
  assert.equal(p.status, 'canceled');
  assert.equal(p.wise_transfer_id, null, 'nothing went to Wise');
  assert.equal((await P.balanceOf(env, 'u_maker')).reserved, 0);
  balanced(env);
});

test('audit R09/E11: the fallback review also accepts a check result at Wise first; an unaccepted result is never paid', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true);
  await P.seedFixtureCreator(env, 'admin', 'u_maker');
  await P.bindRecipient(env, S, 'u_maker', { type: 'sort_code', details: { sortCode: '200000', accountNumber: '55779911' } }, wise);
  // the combination the audit built by hand: a fallback check whose result Wise wants accepted
  env.DB.sql.exec("UPDATE payout_profiles SET verification_status = 'fallback', recipient_accept_required = 1, recipient_accept_quote = 'q_fb', recipient_holder = legal_name, tier2_status = 'approved' WHERE user_id = 'u_maker'");
  const pr = () => env.DB.sql.prepare("SELECT * FROM payout_profiles WHERE user_id = 'u_maker'").get();
  assert.equal((await P.payoutGate(env, S, pr()))?.reason, 'recipient_review');
  const refusing = Object.assign(Object.create(wise), { async acceptConfirmation() { throw new (await import('../src/env.ts')).AppError(502, 'Payout service: forbidden', 'wise_error'); } });
  await assert.rejects(P.recordChecks(env, 'u_admin', 'u_maker', { fallback_doc: true }, refusing), /forbidden/);
  assert.deepEqual([pr().verification_status, pr().recipient_accept_required], ['fallback', 1], 'nothing passed when Wise refuses');
  await P.recordChecks(env, 'u_admin', 'u_maker', { fallback_doc: true }, wise);
  assert.deepEqual([pr().verification_status, pr().recipient_accept_required], ['fallback_passed', 0]);
  assert.deepEqual(wise.accepted, [{ id: pr().wise_recipient_id, quoteId: 'q_fb' }]);
  // even a passed status is not paid while a result still waits for acceptance
  env.DB.sql.exec("UPDATE payout_profiles SET verification_status = 'passed', recipient_accept_required = 1 WHERE user_id = 'u_maker'");
  assert.equal((await P.payoutGate(env, S, pr()))?.reason, 'recipient_review');
});

for (const ahead of [20, 1000]) {
  test(`audit R08 (F13 regression): ${ahead} older held withdrawals ahead do not stop a fundable one in the first run`, async () => {
    const env = await wiseWorld(), wise = W.mockWise(true), id = await authorised(env, wise);
    env.DB.sql.exec('BEGIN');
    for (let i = 0; i < ahead; i++) {
      env.DB.sql.exec(`INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_h${i}', 'h${i}@x.test', 'H', '', 'user', 'active', 0)`);
      env.DB.sql.exec(`INSERT INTO payouts (id, user_id, amount_pence, withholding_pence, net_pence, status, recipient_id, target_currency, hold_reason, requested_at, updated_at)
        VALUES ('po_h${i}', 'u_h${i}', 500, 0, 500, 'held', 'r_none', 'GBP', 'first_payout_review', ${i + 1}, ${i + 1})`);
    }
    env.DB.sql.exec('COMMIT');
    await P.runPayouts(env, S, wise);
    assert.ok(payout(env, id).funded_at, 'funded in the first run');
    assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM payouts WHERE status = 'held'").get().n, ahead, 'the holds stay held');
  });
}

test('R09 re-review: the same account linked again with a new check result that needs acceptance is checked again', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true);
  await P.seedFixtureCreator(env, 'admin', 'u_maker');
  const acct = { type: 'sort_code', details: { sortCode: '040004', accountNumber: '12345678' } };
  const first = await P.bindRecipient(env, S, 'u_maker', acct, wise);
  assert.equal(first.verification_status, 'passed');
  env.DB.sql.exec("UPDATE payout_profiles SET recipient_usable_at = 0");
  const make = wise.createRecipient.bind(wise);
  wise.createRecipient = async (a) => ({ ...(await make(a)), id: first.wise_recipient_id });
  wise.verify = { outcome: 'PARTIAL_FAILURE', requiresAcceptance: true, quoteId: 'q2', resolvedName: 'M Maker' };
  const again = await P.bindRecipient(env, S, 'u_maker', acct, wise);
  assert.equal(again.wise_recipient_id, first.wise_recipient_id);
  assert.deepEqual([again.verification_status, again.recipient_accept_required, again.recipient_accept_quote], ['review', 1, 'q2'], 'the new duty is recorded');
  assert.equal(again.recipient_usable_at <= Date.now(), true, 'still no new wait for the same account');
  assert.equal((await P.payoutGate(env, S, again))?.reason, 'recipient_review');
  // the same answer once more, after an admin approved it (and accepted q2 at Wise): nothing is reopened
  await P.recordChecks(env, 'u_admin', 'u_maker', { recipient: 'approve' }, wise);
  const third = await P.bindRecipient(env, S, 'u_maker', acct, wise);
  assert.deepEqual([third.verification_status, third.recipient_accept_required], ['passed', 0]);
});

test('R09 re-review: a fallback review of account A is not recorded on account B linked meanwhile', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true);
  await P.seedFixtureCreator(env, 'admin', 'u_maker');
  await P.bindRecipient(env, S, 'u_maker', { type: 'sort_code', details: { sortCode: '200000', accountNumber: '55779911' } }, wise);
  env.DB.sql.exec("UPDATE payout_profiles SET verification_status = 'fallback', recipient_accept_required = 1, recipient_accept_quote = 'q_a', recipient_holder = legal_name, tier2_status = 'approved' WHERE user_id = 'u_maker'");
  const pr = () => env.DB.sql.prepare("SELECT * FROM payout_profiles WHERE user_id = 'u_maker'").get();
  const a = pr().wise_recipient_id;
  // while the admin's review of A is accepted at Wise, the creator links B
  const accepting = Object.assign(Object.create(wise), { async acceptConfirmation(id, q) {
    await wise.acceptConfirmation(id, q);
    await P.bindRecipient(env, S, 'u_maker', { type: 'sort_code', details: { sortCode: '200000', accountNumber: '11223344' } }, wise);
    env.DB.sql.exec("UPDATE payout_profiles SET verification_status = 'review', recipient_accept_required = 1, recipient_accept_quote = 'q_b' WHERE user_id = 'u_maker'");
  } });
  await assert.rejects(P.recordChecks(env, 'u_admin', 'u_maker', { fallback_doc: true }, accepting), (e) => e.code === 'payout_state');
  const b = pr();
  assert.notEqual(b.wise_recipient_id, a);
  assert.deepEqual([b.verification_status, b.recipient_accept_required, b.recipient_accept_quote, b.fallback_doc_reviewed_at], ['review', 1, 'q_b', null], 'B keeps its own open checks');
});

test('R09 re-review: changing payee name or country keeps none of the old tax form, document check or payout account', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true);
  await P.seedFixtureCreator(env, 'admin', 'u_maker');
  await P.bindRecipient(env, S, 'u_maker', { type: 'sort_code', details: { sortCode: '040004', accountNumber: '12345678' } }, wise);
  env.DB.sql.exec("UPDATE payout_profiles SET tax_form_ref = 'tb_1', tax_signed_at = 1, tax_expires_at = 9e15, tin_match = 'matched', tier2_status = 'approved', tier2_ref = 'dd_1', tier2_at = 1 WHERE user_id = 'u_maker'");
  const base = { legal_name: 'Sandbox Test Creator', country: 'GB', currency: 'GBP', confirm: true, accept: true };
  // the same payee again keeps everything
  await P.setProfile(env, 'u_maker', { ...base, tax_form: 'W-8BEN' });
  let p = env.DB.sql.prepare("SELECT * FROM payout_profiles WHERE user_id = 'u_maker'").get();
  assert.deepEqual([p.tax_form_ref, p.tier2_status, !!p.wise_recipient_id], ['tb_1', 'approved', true]);
  await P.setProfile(env, 'u_maker', { ...base, legal_name: 'New Legal Name', country: 'US', tax_form: 'W-9' });
  p = env.DB.sql.prepare("SELECT * FROM payout_profiles WHERE user_id = 'u_maker'").get();
  assert.deepEqual([p.eligibility, p.tax_form_ref, p.tax_expires_at, p.tin_match, p.tier2_status, p.tier2_ref, p.wise_recipient_id], ['pending', null, null, 'unchecked', 'none', null, null]);
});

// ---- audit R14 re-review (54b6312): refunds out of order and at the same time ---------------------------------------

test('R14: succeeded and failed for one refund at the same time end as failed, and the sale gets its share back', async () => {
  const { recordStripeRefund, settleStripeRefunds: settle } = await import('../src/refunds.ts');
  const env = await sale();
  await recordStripeRefund(env, { id: 're_c', status: 'pending', amount: 400, currency: 'gbp', payment_intent: 'pi_1' });
  // the failed event reads 'pending'; before its guarded write lands, the succeeded event moves the refund on
  const prep = env.DB.prepare;
  let once = true;
  const racy = { ...env, DB: { ...env.DB, prepare: (q) => {
    if (once && q.startsWith('UPDATE stripe_refunds SET status')) { once = false; env.DB.sql.exec("UPDATE stripe_refunds SET status = 'succeeded' WHERE id = 're_c'"); }
    return prep(q);
  } } };
  await recordStripeRefund(racy, { id: 're_c', status: 'failed', amount: 400, currency: 'gbp', payment_intent: 'pi_1' });
  assert.equal(env.DB.sql.prepare("SELECT status FROM stripe_refunds WHERE id = 're_c'").get().status, 'failed', 'failed ranks after succeeded');
  await settle(env, 'pi_1');
  assert.equal(row(env).refunded_cents, 0); assert.equal(share(env), 850);
  balanced(env);
});

test('R14: 400p and 600p succeed (a full refund) and then both fail: the sale is paid again with nothing refunded', async () => {
  const { recordStripeRefund, settleStripeRefunds: settle } = await import('../src/refunds.ts');
  const env = await sale();
  await recordStripeRefund(env, { id: 're_a', status: 'succeeded', amount: 400, currency: 'gbp', payment_intent: 'pi_1' });
  await settle(env, 'pi_1');
  assert.equal(row(env).refunded_cents, 400); assert.equal(share(env), 510);
  await recordStripeRefund(env, { id: 're_b', status: 'succeeded', amount: 600, currency: 'gbp', payment_intent: 'pi_1' });
  await settle(env, 'pi_1');
  assert.equal(row(env).status, 'refunded'); assert.equal(share(env), 0);
  await recordStripeRefund(env, { id: 're_a', status: 'failed', amount: 400, currency: 'gbp', payment_intent: 'pi_1' });
  await recordStripeRefund(env, { id: 're_b', status: 'failed', amount: 600, currency: 'gbp', payment_intent: 'pi_1' });
  assert.equal(await settle(env, 'pi_1'), 'restored');
  assert.equal(row(env).status, 'paid'); assert.equal(row(env).refunded_cents, 0, 'not the old 400p');
  assert.equal(share(env), 850);
  balanced(env);
});

test('R14: a refund pending at Stripe with no request here (made in the Dashboard) holds the sale\'s credit', async () => {
  const env = await sale();
  const later = Date.now() + 60 * 86400000;
  assert.equal((await P.balanceOf(env, 'u_maker', later)).available, 850);
  env.DB.sql.exec(`INSERT INTO stripe_refunds (id, payment_intent, purchase_id, amount, currency, status, requested_by, created_at, updated_at) VALUES ('re_dash', 'pi_1', '${row(env).id}', 400, 'gbp', 'pending', 'stripe', 1, 1)`);
  assert.equal((await P.balanceOf(env, 'u_maker', later)).available, 0, 'held while the refund is in flight');
  env.DB.sql.exec("UPDATE stripe_refunds SET status = 'failed' WHERE id = 're_dash'");
  assert.equal((await P.balanceOf(env, 'u_maker', later)).available, 850);
});

test('R14: an admin, a creator or a takedown cannot refund a sale in a formal dispute, like the buyer', async () => {
  const { adminRefund } = await import('../src/refunds.ts');
  const env = await sale();
  Object.assign(env, { STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_API_BASE: 'https://stripe.test' });
  env.DB.sql.exec("UPDATE purchases SET dispute_open_at = 1, dispute_ref = 'dp_1' WHERE payment_intent = 'pi_1'");
  const calls = [], pay = { async refund(pi) { calls.push(pi); return { id: 're_x', status: 'succeeded' }; } };
  const real = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ id: 'dp_1', status: 'needs_response' }), { status: 200 });
  try {
    for (const o of [{}, { as: 'creator' }, { origin: 'removal' }])
      await assert.rejects(adminRefund(env, S, 'adm', row(env).id, pay, undefined, o), (e) => e.code === 'refund_disputed');
  } finally { globalThis.fetch = real; }
  assert.equal(calls.length, 0, 'no refund sent');
  assert.equal(row(env).status, 'paid');
});

test('R14: a checkout recorded after its refunds were reported applies them at once', () => {
  const api = readApiSources();
  const fn = api.slice(api.indexOf('async function applySession('), api.indexOf('async function recordSession('));
  assert.match(fn, /recordSession\(env, session\)/);
  assert.match(fn, /SELECT 1 FROM stripe_refunds WHERE payment_intent = \?/);
  assert.match(fn, /settleStripeRefunds\(env, pi\)/);
  assert.match(fn, /followLicenseRefunds\(\s*env,\s*pay,\s*pi/);
});

test('R13: only a bank transfer credit (channel TRANSFER) can be a Stripe payout; a card top-up or a credit without a channel never is', async () => {
  const env = await sale();
  await C.stripePayoutPaid(env, { id: 'po_r13', amount: 4200, currency: 'gbp', arrival_date: Math.floor(Date.now() / 1000) });
  // the Wise sandbox's top-up simulation arrives as CARD with a placeholder reference (seen 2026-12-13)
  assert.equal(await C.wiseBalanceUpdate(env, 'd_card', { step_id: 'd_card', amount: 42, currency: 'GBP', transaction_type: 'credit', channel_name: 'CARD', transfer_reference: 'BNK-1234567' }), 'not_settlement');
  assert.equal(await C.wiseBalanceUpdate(env, 'd_none', { step_id: 'd_none', amount: 42, currency: 'GBP', transaction_type: 'credit' }), 'not_settlement');
  assert.equal(env.DB.sql.prepare("SELECT status FROM stripe_payouts WHERE id = 'po_r13'").get().status, 'paid', 'still in transit');
  // the stored non-settlement credits never stand in the way of the real one, nor get matched by the run's sweep
  await C.reconcileCash(env);
  assert.equal(env.DB.sql.prepare("SELECT status FROM stripe_payouts WHERE id = 'po_r13'").get().status, 'paid');
  assert.equal(await C.wiseBalanceUpdate(env, 'd_bank', { step_id: 'd_bank', amount: 42, currency: 'GBP', transaction_type: 'credit', channel_name: 'TRANSFER', transfer_reference: 'BNK-9' }), 'matched');
  assert.equal(env.DB.sql.prepare("SELECT wise_credit FROM stripe_payouts WHERE id = 'po_r13'").get().wise_credit, 'd_bank');
});

// ---- PR-0A [PAY-P0-1], [LEDGER-P1-2], [LEDGER-P1-3] ------------------------------------------------------------------

async function eurSale(priceCents = 1999, eurAmount = 2491) {
  const DB = d1();
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_maker', 'm@x.test', 'Maker', '', 'user', 'active', 0), ('u_buyer', 'b@buyer.test', 'Buyer', '', 'user', 'active', 0), ('u_admin', 'a@hc.test', 'Admin', '', 'admin', 'active', 0)");
  DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'G', 'live', 1999, 0, 0)");
  const env = { DB, WISE_API_BASE: 'mock', DEV_MAIL: '1', DEPLOY_DRIVER: 'local' };
  await E.recordPurchase(env, S, {
    userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'G',
    priceCents, currency: 'gbp', provider: 'stripe', providerRef: 'cs_eur', paymentIntent: 'pi_eur',
    presentment: { currency: 'EUR', amount: eurAmount },
  });
  return env;
}
const acctSum = (env, a) => env.DB.sql.prepare('SELECT COALESCE(SUM(amount), 0) AS n FROM finance_journal WHERE account = ?').get(a).n;
const rowByPi = (env, pi) => env.DB.sql.prepare('SELECT * FROM purchases WHERE payment_intent = ?').get(pi);
const shareByPi = (env, pi) => env.DB.sql.prepare('SELECT COALESCE(SUM(amount_cents), 0) AS n FROM creator_ledger WHERE ref = ?').get(rowByPi(env, pi).id).n;

test('PR-0A: Adaptive Pricing full dispute with GBP appreciation (1959p on £19.99 / EUR 24.91) gives NO chargeback_kept, full loss, and zero dispute_suspense', async () => {
  const env = await eurSale();
  const baseOutbox = devOutbox.length;
  const bt = [{ id: 'txn_w1', amount: -1959, currency: 'gbp' }];
  assert.equal(await E.applyDispute(env, { id: 'dp_eur1', status: 'needs_response', amount: 2491, currency: 'eur', payment_intent: 'pi_eur', balance_transactions: bt }), 'held');
  assert.equal(devOutbox.slice(baseOutbox).some((m) => /partial dispute/i.test(m.subject)), false, 'full EUR dispute is not treated as partial');
  assert.equal(await E.applyDispute(env, { id: 'dp_eur1', status: 'lost', amount: 2491, currency: 'eur', payment_intent: 'pi_eur', balance_transactions: bt }), 'lost');

  assert.equal(rowByPi(env, 'pi_eur').status, 'dispute_lost');
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM purchases WHERE provider = 'chargeback_kept'").get().n, 0, 'NO chargeback_kept copy');
  assert.equal(await E.owns(env, 'u_buyer', 'g1'), false, 'buyer loses access');
  assert.equal(shareByPi(env, 'pi_eur'), 0, 'full creator share reversed');
  assert.equal(acctSum(env, 'dispute_suspense'), 0, 'dispute_suspense nets to 0');
  assert.equal(acctSum(env, 'provider_expense'), -40, '40p FX gain booked to provider_expense');
  assert.equal(acctSum(env, 'stripe_clearing'), 40);
  balanced(env);
});

test('PR-0A: Adaptive Pricing full dispute with GBP depreciation (2039p on £19.99 / EUR 24.91) nets dispute_suspense to 0 via provider_expense', async () => {
  const env = await eurSale();
  const bt = [{ id: 'txn_w2', amount: -2039, currency: 'gbp' }];
  await E.applyDispute(env, { id: 'dp_eur2', status: 'needs_response', amount: 2491, currency: 'eur', payment_intent: 'pi_eur', balance_transactions: bt });
  assert.equal(await E.applyDispute(env, { id: 'dp_eur2', status: 'lost', amount: 2491, currency: 'eur', payment_intent: 'pi_eur', balance_transactions: bt }), 'lost');

  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM purchases WHERE provider = 'chargeback_kept'").get().n, 0);
  assert.equal(await E.owns(env, 'u_buyer', 'g1'), false);
  assert.equal(shareByPi(env, 'pi_eur'), 0);
  assert.equal(acctSum(env, 'dispute_suspense'), 0, 'dispute_suspense nets to 0');
  assert.equal(acctSum(env, 'provider_expense'), 40, '40p FX loss booked to provider_expense');
  assert.equal(acctSum(env, 'stripe_clearing'), -40);
  balanced(env);
});

test('PR-0A: Adaptive Pricing full dispute after prior partial refund (remaining EUR) gives full loss of remaining with NO chargeback_kept; true partial EUR dispute alerts', async () => {
  const env = await eurSale();
  assert.equal(await E.partialRefund(env, 'pi_eur', 500), true);
  // Remaining GBP = 1499p; remaining EUR = Math.round(2491 * 1499 / 1999) = 1868
  const baseOutbox = devOutbox.length;
  const bt = [{ id: 'txn_w3', amount: -1468, currency: 'gbp' }];
  assert.equal(await E.applyDispute(env, { id: 'dp_eur3', status: 'needs_response', amount: 1868, currency: 'eur', payment_intent: 'pi_eur', balance_transactions: bt }), 'held');
  assert.equal(devOutbox.slice(baseOutbox).some((m) => /partial dispute/i.test(m.subject)), false, 'remaining EUR full dispute does not trigger partial alert');
  assert.equal(await E.applyDispute(env, { id: 'dp_eur3', status: 'lost', amount: 1868, currency: 'eur', payment_intent: 'pi_eur', balance_transactions: bt }), 'lost');

  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM purchases WHERE provider = 'chargeback_kept'").get().n, 0);
  assert.equal(await E.owns(env, 'u_buyer', 'g1'), false);
  assert.equal(shareByPi(env, 'pi_eur'), 0);
  assert.equal(acctSum(env, 'dispute_suspense'), 0);
  assert.equal(acctSum(env, 'provider_expense'), -31);
  balanced(env);

  // True partial EUR dispute (EUR 10.00 of EUR 24.91) triggers the partial dispute alert
  const env2 = await eurSale();
  const base2 = devOutbox.length;
  assert.equal(await E.applyDispute(env2, { id: 'dp_eur_part', status: 'needs_response', amount: 1000, currency: 'eur', payment_intent: 'pi_eur', balance_transactions: [] }), 'held');
  assert.equal(devOutbox.slice(base2).some((m) => /partial dispute/i.test(m.subject)), true, 'true partial EUR dispute alerts');
});

test('PR-0A: appeal win after :final (with and without positive reinstatement BT) restores sale and nets dispute_suspense to 0', async () => {
  // 1) Lost without BTs (:final booked), then won without BTs -> :final reversed
  const env1 = await eurSale();
  await E.applyDispute(env1, { id: 'dp_app1', status: 'lost', amount: 2491, currency: 'eur', payment_intent: 'pi_eur', balance_transactions: [] });
  assert.equal(acctSum(env1, 'stripe_clearing'), 0);
  assert.equal(await E.applyDispute(env1, { id: 'dp_app1', status: 'won', amount: 2491, currency: 'eur', payment_intent: 'pi_eur', balance_transactions: [] }), 'won');
  assert.equal(rowByPi(env1, 'pi_eur').status, 'paid');
  assert.equal(acctSum(env1, 'dispute_suspense'), 0);
  assert.equal(acctSum(env1, 'stripe_clearing'), 1999);
  assert.equal(shareByPi(env1, 'pi_eur'), 1699);
  balanced(env1);

  // 2) Lost without BTs (:final booked), then appeal won with positive reinstatement BT (+2020p)
  const env2 = await eurSale();
  await E.applyDispute(env2, { id: 'dp_app2', status: 'lost', amount: 2491, currency: 'eur', payment_intent: 'pi_eur', balance_transactions: [] });
  assert.equal(acctSum(env2, 'stripe_clearing'), 0);
  assert.equal(await E.applyDispute(env2, { id: 'dp_app2', status: 'won', amount: 2491, currency: 'eur', payment_intent: 'pi_eur', balance_transactions: [{ id: 'txn_win2', amount: 2020, currency: 'gbp' }] }), 'won');
  assert.equal(rowByPi(env2, 'pi_eur').status, 'paid');
  assert.equal(acctSum(env2, 'dispute_suspense'), 0, 'dispute_suspense cleared to 0 after positive reinstatement BT');
  assert.equal(acctSum(env2, 'stripe_clearing'), 2020);
  assert.equal(acctSum(env2, 'provider_expense'), -21);
  assert.equal(shareByPi(env2, 'pi_eur'), 1699);
  balanced(env2);
});

test('PR-0A: disputeLostOnce and disputeWonOnce preserve original 14-day available_at (MAX(sale.available_at, t))', async () => {
  // 1) Partial dispute loss preserves 14-day available_at on dispute_lost ledger credit
  const env1 = await sale();
  const orig1 = env1.DB.sql.prepare("SELECT available_at FROM creator_ledger WHERE kind = 'sale' AND ref = ?").get(row(env1).id).available_at;
  assert.ok(orig1 > Date.now() + 13 * 86400000, 'original sale has 14-day hold');
  await E.applyDispute(env1, dispute('lost', { amount: 400, balance_transactions: [{ id: 'txn_p', amount: -400, currency: 'gbp' }] }));
  const lostRow = env1.DB.sql.prepare("SELECT available_at, amount_cents FROM creator_ledger WHERE kind = 'dispute_lost' AND ref = ?").get(row(env1).id);
  assert.equal(lostRow.amount_cents, 510);
  assert.equal(lostRow.available_at, orig1, 'dispute_lost preserves 14-day available_at');
  assert.equal((await P.balanceOf(env1, 'u_maker')).available, 0, 'not withdrawable before 14-day clearing');
  assert.equal((await P.balanceOf(env1, 'u_maker', orig1)).available, 510);

  // 2) Won dispute preserves 14-day available_at on dispute_won ledger credit
  const env2 = await sale();
  const orig2 = env2.DB.sql.prepare("SELECT available_at FROM creator_ledger WHERE kind = 'sale' AND ref = ?").get(row(env2).id).available_at;
  await E.applyDispute(env2, dispute('needs_response'));
  await E.applyDispute(env2, dispute('won'));
  const wonRow = env2.DB.sql.prepare("SELECT available_at, amount_cents FROM creator_ledger WHERE kind = 'dispute_won' AND ref = ?").get(row(env2).id);
  assert.equal(wonRow.amount_cents, 850);
  assert.equal(wonRow.available_at, orig2, 'dispute_won preserves 14-day available_at');
  assert.equal((await P.balanceOf(env2, 'u_maker')).available, 0, 'not withdrawable before 14-day clearing');
  assert.equal((await P.balanceOf(env2, 'u_maker', orig2)).available, 850);
});

test('PR-0A Gate 2 regression: JPY 0-decimal and USD Adaptive Pricing full dispute after prior partial refund must not mint chargeback_kept or alert as partial dispute', async () => {
  for (const c of [
    { cur: 'JPY', amt: 2005, refund: 9, bt: -980 },
    { cur: 'USD', amt: 1350, refund: 6, bt: -980 },
  ]) {
    const DB = d1();
    DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_maker', 'm@x.test', 'Maker', '', 'user', 'active', 0), ('u_buyer', 'b@buyer.test', 'Buyer', '', 'user', 'active', 0), ('u_admin', 'a@hc.test', 'Admin', '', 'admin', 'active', 0)");
    DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'G', 'live', 1000, 0, 0)");
    const env = { DB, WISE_API_BASE: 'mock', DEV_MAIL: '1', DEPLOY_DRIVER: 'local' };
    const pi = `pi_${c.cur}`;
    await E.recordPurchase(env, S, {
      userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'G',
      priceCents: 1000, currency: 'gbp', provider: 'stripe', providerRef: `cs_${c.cur}`, paymentIntent: pi,
      presentment: { currency: c.cur, amount: c.amt },
    });
    const p = DB.sql.prepare('SELECT id FROM purchases WHERE payment_intent = ?').get(pi);
    DB.sql.prepare("INSERT INTO stripe_refunds (id, payment_intent, purchase_id, amount, currency, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'succeeded', 1, 1)")
      .run(`re_${c.cur}`, pi, p.id, c.refund, c.cur.toLowerCase());
    await settleStripeRefunds(env, pi);

    const remainingCur = c.amt - c.refund;
    const bt = [{ id: `txn_${c.cur}`, amount: c.bt, currency: 'gbp' }];
    const baseOut = devOutbox.length;
    await E.applyDispute(env, { id: `dp_${c.cur}`, status: 'needs_response', amount: remainingCur, currency: c.cur.toLowerCase(), payment_intent: pi, balance_transactions: bt });
    assert.equal(devOutbox.slice(baseOut).some((m) => /partial dispute/i.test(m.subject)), false, `${c.cur}: full remaining dispute must not send partial dispute alert`);
    await E.applyDispute(env, { id: `dp_${c.cur}`, status: 'lost', amount: remainingCur, currency: c.cur.toLowerCase(), payment_intent: pi, balance_transactions: bt });
    assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM purchases WHERE provider = 'chargeback_kept'").get().n, 0, `${c.cur}: must not mint chargeback_kept`);
    assert.equal(await E.owns(env, 'u_buyer', 'g1'), false, `${c.cur}: buyer must lose access`);
  }
});

test('D1 regression: disputeWon / disputeLost with long real-format dref and pur_ id never trigger SQLITE_MAX_LIKE_PATTERN_LENGTH (50 bytes)', async () => {
  const enforceD1LikeLimit = (db) => {
    const origPrepare = db.prepare.bind(db);
    const wrapStmt = (q, s) => ({
      bind(...args) {
        if (/\b(LIKE|GLOB)\b/i.test(q)) {
          for (const a of args) {
            if (typeof a === 'string' && Buffer.byteLength(a, 'utf8') > 50) {
              throw new Error('D1_ERROR: LIKE or GLOB pattern too complex: SQLITE_ERROR');
            }
          }
        }
        return wrapStmt(q, s.bind(...args));
      },
      first: () => s.first(),
      all: () => s.all(),
      run: () => s.run(),
    });
    db.prepare = (q) => wrapStmt(q, origPrepare(q));
    return db;
  };

  for (const dref of ['du_1UmZsIFQN3vs6qOuaFiw8sFZ', 'du_1UmZsIFQN3vs6qOuaFiw8sFZ_long_dispute_ref_over_50_bytes']) {
    const env = await sale();
    enforceD1LikeLimit(env.DB);
    const p = row(env);
    assert.match(p.id, /^pur_[a-f0-9]{20}$/);

    // 1) Full lifecycle via applyDispute: open -> lost (with BT) -> late won (with reinstatement BT)
    const wd = [{ id: 'txn_wd_long', amount: -1000, currency: 'gbp' }];
    const reinst = [{ id: 'txn_reinst_long', amount: 1000, currency: 'gbp' }];
    assert.equal(await E.applyDispute(env, dispute('needs_response', { id: dref, balance_transactions: wd })), 'held');
    assert.equal(await E.applyDispute(env, dispute('lost', { id: dref, balance_transactions: wd })), 'lost');
    assert.equal(row(env).status, 'dispute_lost');
    assert.equal(await E.applyDispute(env, dispute('won', { id: dref, balance_transactions: [...wd, ...reinst] })), 'won');
    assert.equal(row(env).status, 'paid');
    assert.equal(share(env), 850);
    assert.equal(acctSum(env, 'dispute_suspense'), 0);
    assert.equal(acctSum(env, 'stripe_clearing'), 1000);
    balanced(env);

    // 2) Direct disputePurchase -> disputeLost -> disputeWon (without BTs, exercising :final path)
    const env2 = await sale();
    enforceD1LikeLimit(env2.DB);
    assert.equal(await E.disputePurchase(env2, 'pi_1', dref), true);
    assert.equal(await E.disputeLost(env2, 'pi_1', dref, 1000, 'gbp', 1000), true);
    assert.equal(row(env2).status, 'dispute_lost');
    assert.equal(await E.disputeWon(env2, 'pi_1', dref), true);
    assert.equal(row(env2).status, 'paid');
    assert.equal(share(env2), 850);
    assert.equal(acctSum(env2, 'dispute_suspense'), 0);
    assert.equal(acctSum(env2, 'stripe_clearing'), 1000);
    balanced(env2);
  }

  // Verify static/source invariants across earnings.ts, mcp/tools.ts, and routes/api.ts
  const earningsSrc = readFileSync(new URL('../src/earnings.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(earningsSrc, /dispute_funds:[^'"`]*%|\bLIKE\b[^\n]*dispute_funds:|dispute_funds:[^\n]*\bLIKE\b/);
  assert.match(earningsSrc, /instr\(entry, \?\) = 1/);
  assert.match(earningsSrc, /instr\(kind, \?\) = 1/);

  for (const rel of ['../src/mcp/tools.ts', 'api']) {
    const fileSrc = rel === 'api' ? readApiSources() : readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.doesNotMatch(fileSrc, /listing_i18n\s+LIKE\b/i);
    assert.match(fileSrc, /instr\(listing_i18n,\s*\?\)\s*>\s*0/);
  }
});

test('transferBelowAuthorized (getQuote): provisional lower BANK_TRANSFER targetValue on unfunded transfer does not falsely cancel when BALANCE quote >= min_receipt', async () => {
  // 1) step() path (initial createTransfer + fund)
  const env1 = await wiseWorld(), wise1 = W.mockWise(true), id1 = await authorised(env1, wise1);
  let quoteReads1 = 0;
  const api1 = Object.assign(Object.create(wise1), {
    async createTransfer(a) {
      const tr = await wise1.createTransfer(a);
      return { ...tr, targetValue: tr.targetValue - 500 };
    },
    async getQuote(qid) {
      quoteReads1++;
      return wise1.quotes.get(qid);
    },
  });
  const res1 = await P.runPayouts(env1, S, api1);
  assert.equal(res1.funded, 1);
  assert.equal(quoteReads1, 1);
  assert.equal(payout(env1, id1).status, 'funding');
  assert.ok(payout(env1, id1).funded_at != null);
  balanced(env1);

  // 2) follow() path (transfer waited for cash, then getTransfer reports provisional lower BANK_TRANSFER targetValue)
  const env2 = await wiseWorld(), wise2 = W.mockWise(true), id2 = await authorised(env2, wise2);
  wise2.fundAnswer = { status: 'REJECTED', errorCode: 'balance.insufficient-funds' };
  await P.runPayouts(env2, S, wise2);
  const tid2 = payout(env2, id2).wise_transfer_id;
  assert.ok(tid2);
  wise2.transfers.get(tid2).targetValue = payout(env2, id2).min_receipt - 500;
  let quoteReads2 = 0;
  const api2 = Object.assign(Object.create(wise2), {
    async getQuote(qid) {
      quoteReads2++;
      return wise2.quotes.get(qid);
    },
  });
  const res2 = await P.runPayouts(env2, S, api2);
  assert.equal(res2.funded, 1);
  assert.equal(quoteReads2, 1);
  assert.equal(payout(env2, id2).status, 'funding');
  assert.ok(payout(env2, id2).funded_at != null);
  balanced(env2);
});

test('transferBelowAuthorized (getQuote): BALANCE targetAmount below min_receipt cancels as below_authorized without funding', async () => {
  // 1) step() path
  const env1 = await wiseWorld(), wise1 = W.mockWise(true), id1 = await authorised(env1, wise1), cash1 = wise1.cash;
  const api1 = Object.assign(Object.create(wise1), {
    async getQuote(qid) {
      const q = wise1.quotes.get(qid);
      return { ...q, targetAmount: q.targetAmount - 500 };
    },
  });
  const res1 = await P.runPayouts(env1, S, api1);
  assert.equal(res1.below_authorized, 1);
  assert.equal(payout(env1, id1).status, 'canceled');
  assert.equal(payout(env1, id1).funded_at, null);
  assert.equal(wise1.cash, cash1);
  assert.equal(wise1.transfers.get(payout(env1, id1).wise_transfer_id).status, 'cancelled');
  assert.equal((await P.balanceOf(env1, 'u_maker')).available, 10200);
  balanced(env1);

  // 2) follow() path (rate dropped while waiting for cash)
  const env2 = await wiseWorld(), wise2 = W.mockWise(true), id2 = await authorised(env2, wise2), cash2 = wise2.cash;
  wise2.fundAnswer = { status: 'REJECTED', errorCode: 'balance.insufficient-funds' };
  await P.runPayouts(env2, S, wise2);
  const tid2 = payout(env2, id2).wise_transfer_id;
  const api2 = Object.assign(Object.create(wise2), {
    async getQuote(qid) {
      const q = wise2.quotes.get(qid);
      return { ...q, targetAmount: q.targetAmount - 500 };
    },
  });
  const res2 = await P.runPayouts(env2, S, api2);
  assert.equal(res2.below_authorized, 1);
  assert.equal(payout(env2, id2).status, 'canceled');
  assert.equal(payout(env2, id2).funded_at, null);
  assert.equal(wise2.cash, cash2);
  assert.equal(wise2.transfers.get(tid2).status, 'cancelled');
  assert.equal((await P.balanceOf(env2, 'u_maker')).available, 10200);
  balanced(env2);
});

test('transferBelowAuthorized (getQuote): allows fresh FIXED and natively-FLOATING quotes >= min_receipt, cancels expired FIXED locks, aged degraded FLOATING quotes, and EXPIRED quotes', async () => {
  const authorisedFx = async (env, wise, cur = 'EUR') => {
    await P.seedFixtureCreator(env, 'admin', 'u_maker');
    env.DB.sql.exec(`UPDATE payout_profiles SET currency = '${cur}' WHERE user_id = 'u_maker'`);
    const iban = cur === 'TRY' ? 'TR830006200000000012345678' : 'DE89370400440532013000';
    await P.bindRecipient(env, S, 'u_maker', { type: 'iban', details: { IBAN: iban } }, wise);
    for (let i = 0; i < 12; i++) await sell(env);
    env.DB.sql.exec('UPDATE creator_ledger SET available_at = 0');
    const q = await P.requestPayout(env, S, 'u_maker', 10200, wise);
    await P.authorizePayout(env, 'u_maker', q.id, wise);
    return q.id;
  };

  // 1) step() path: FIXED + future rateExpiresAt + BALANCE targetAmount >= min_receipt funds even if provisional BANK_TRANSFER tr.targetValue < min_receipt
  const envOk = await wiseWorld(), wiseOk = W.mockWise(true), idOk = await authorisedFx(envOk, wiseOk, 'EUR');
  const apiOk = Object.assign(Object.create(wiseOk), {
    async createTransfer(a) {
      const tr = await wiseOk.createTransfer(a);
      return { ...tr, targetValue: tr.targetValue - 500 };
    },
    async getQuote(qid) {
      const q = wiseOk.quotes.get(qid);
      return { ...q, status: 'ACCEPTED', rateType: 'FIXED', rateExpiresAt: Date.now() + 24 * 3600_000 };
    },
  });
  const resOk = await P.runPayouts(envOk, S, apiOk);
  assert.equal(resOk.funded, 1);
  assert.equal(payout(envOk, idOk).status, 'funding');
  assert.ok(payout(envOk, idOk).funded_at != null);
  balanced(envOk);

  // 2) step() path: fresh natively-FLOATING corridor (e.g. TRY, rateExpirationTime == now) with live targetAmount >= min_receipt funds cleanly
  const envTryOk = await wiseWorld(), wiseTryOk = W.mockWise(true), idTryOk = await authorisedFx(envTryOk, wiseTryOk, 'EUR');
  const apiTryOk = Object.assign(Object.create(wiseTryOk), {
    async getQuote(qid) {
      const q = wiseTryOk.quotes.get(qid);
      return { ...q, status: 'ACCEPTED', rateType: 'FLOATING', rateExpiresAt: Date.now() };
    },
  });
  const resTryOk = await P.runPayouts(envTryOk, S, apiTryOk);
  assert.equal(resTryOk.funded, 1);
  assert.equal(payout(envTryOk, idTryOk).status, 'funding');
  assert.ok(payout(envTryOk, idTryOk).funded_at != null);
  balanced(envTryOk);

  // 3) follow() path: transfer waited for cash past rateExpirationTime with stale FIXED lock -> cancels without funding
  const envExp = await wiseWorld(), wiseExp = W.mockWise(true), idExp = await authorisedFx(envExp, wiseExp, 'EUR'), cashExp = wiseExp.cash;
  wiseExp.fundAnswer = { status: 'REJECTED', errorCode: 'balance.insufficient-funds' };
  await P.runPayouts(envExp, S, wiseExp);
  const tidExp = payout(envExp, idExp).wise_transfer_id;
  assert.ok(tidExp);
  const qidExp = payout(envExp, idExp).quote_id;   // only the quote the transfer waited on is stale; a new one is fresh
  const apiExp = Object.assign(Object.create(wiseExp), {
    async getQuote(qid) {
      const q = wiseExp.quotes.get(qid);
      return { ...q, status: 'ACCEPTED', rateType: 'FIXED', rateExpiresAt: qid === qidExp ? Date.now() - 1000 : Date.now() + 3600_000 };
    },
  });
  // review 2026-12-19 A2: the stale transfer is cancelled, but the withdrawal is quoted again, not ended as "below"
  const resExp = await P.runPayouts(envExp, S, apiExp);
  assert.equal(resExp.requoted, 1);
  assert.notEqual(payout(envExp, idExp).status, 'canceled');
  assert.equal(wiseExp.transfers.get(tidExp).status, 'cancelled');
  assert.equal(wiseExp.transfers.get(tidExp).funded, false, 'never funded on the stale quote');
  // the same run quotes it again and, with cash there now, funds a new transfer
  assert.notEqual(payout(envExp, idExp).wise_transfer_id, tidExp);
  assert.ok(payout(envExp, idExp).funded_at);
  assert.equal(cashExp - wiseExp.cash, wiseExp.transfers.get(payout(envExp, idExp).wise_transfer_id).source);
  balanced(envExp);

  // 4) follow() path: aged transfer (>12h past quote_expires_at) whose quote degraded from FIXED -> FLOATING cancels even if live targetAmount >= min_receipt
  const envAged = await wiseWorld(), wiseAged = W.mockWise(true), idAged = await authorisedFx(envAged, wiseAged, 'EUR'), cashAged = wiseAged.cash;
  wiseAged.fundAnswer = { status: 'REJECTED', errorCode: 'balance.insufficient-funds' };
  await P.runPayouts(envAged, S, wiseAged);
  const tidAged = payout(envAged, idAged).wise_transfer_id;
  envAged.DB.sql.prepare('UPDATE payouts SET quote_expires_at = ? WHERE id = ?').run(Date.now() - 25 * 3600_000, idAged);
  const qidAged = payout(envAged, idAged).quote_id;   // only the quote the transfer waited on is aged; a new one is fresh
  const apiAged = Object.assign(Object.create(wiseAged), {
    async getQuote(qid) {
      const q = wiseAged.quotes.get(qid);
      return { ...q, status: 'ACCEPTED', rateType: qid === qidAged ? 'FLOATING' : 'FIXED', rateExpiresAt: qid === qidAged ? Date.now() : Date.now() + 3600_000 };
    },
  });
  // review 2026-12-19 A2: cancelled at Wise and quoted again, not ended as "below"
  const resAged = await P.runPayouts(envAged, S, apiAged);
  assert.equal(resAged.requoted, 1);
  assert.notEqual(payout(envAged, idAged).status, 'canceled');
  assert.equal(wiseAged.transfers.get(tidAged).status, 'cancelled');
  assert.equal(wiseAged.transfers.get(tidAged).funded, false, 'never funded on the stale quote');
  // the same run quotes it again and, with cash there now, funds a new transfer
  assert.notEqual(payout(envAged, idAged).wise_transfer_id, tidAged);
  assert.ok(payout(envAged, idAged).funded_at);
  assert.equal(cashAged - wiseAged.cash, wiseAged.transfers.get(payout(envAged, idAged).wise_transfer_id).source);
  balanced(envAged);

  // 5) step() path: quote status EXPIRED cancels without funding
  const envDead = await wiseWorld(), wiseDead = W.mockWise(true), idDead = await authorisedFx(envDead, wiseDead, 'EUR'), cashDead = wiseDead.cash;
  const apiDead = Object.assign(Object.create(wiseDead), {
    async getQuote(qid) {
      const q = wiseDead.quotes.get(qid);
      return { ...q, status: 'EXPIRED', rateType: 'FIXED', rateExpiresAt: Date.now() + 3600_000 };
    },
  });
  const resDead = await P.runPayouts(envDead, S, apiDead);
  assert.equal(resDead.quote_expired, 1);   // review 2026-12-19 A2: ended with a note that says the quote expired
  assert.match(payout(envDead, idDead).note, /expired/);
  assert.equal(payout(envDead, idDead).status, 'canceled');
  assert.equal(wiseDead.cash, cashDead);
  balanced(envDead);

  // 6) step() path: fresh natively-FLOATING corridor whose live targetAmount dropped below min_receipt still cancels without funding
  const envTryLow = await wiseWorld(), wiseTryLow = W.mockWise(true), idTryLow = await authorisedFx(envTryLow, wiseTryLow, 'EUR'), cashTryLow = wiseTryLow.cash;
  const apiTryLow = Object.assign(Object.create(wiseTryLow), {
    async getQuote(qid) {
      const q = wiseTryLow.quotes.get(qid);
      return { ...q, targetAmount: q.targetAmount - 10, status: 'ACCEPTED', rateType: 'FLOATING', rateExpiresAt: Date.now() };
    },
  });
  const resTryLow = await P.runPayouts(envTryLow, S, apiTryLow);
  assert.equal(resTryLow.below_authorized, 1);
  assert.equal(payout(envTryLow, idTryLow).status, 'canceled');
  assert.equal(payout(envTryLow, idTryLow).funded_at, null);
  assert.equal(wiseTryLow.cash, cashTryLow);
  balanced(envTryLow);

  // 7) same-currency GBP -> GBP: non-FX quote still funds when targetAmount >= min_receipt
  const envGbp = await wiseWorld(), wiseGbp = W.mockWise(true), idGbp = await authorised(envGbp, wiseGbp);
  const apiGbp = Object.assign(Object.create(wiseGbp), {
    async getQuote(qid) {
      const q = wiseGbp.quotes.get(qid);
      return { ...q, status: 'ACCEPTED', rateType: 'FLOATING', rateExpiresAt: Date.now() - 1000 };
    },
  });
  const resGbp = await P.runPayouts(envGbp, S, apiGbp);
  assert.equal(resGbp.funded, 1);
  assert.equal(payout(envGbp, idGbp).status, 'funding');
  assert.ok(payout(envGbp, idGbp).funded_at != null);
  balanced(envGbp);
});

test('sent transfer bounced to funds_refunded without transfers#refund waits 1h via refund_wait and returns once polled after expiry', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true);
  const id = await authorised(env, wise);
  await P.runPayouts(env, S, wise);
  const tid = payout(env, id).wise_transfer_id;
  // Transfer completes to outgoing_payment_sent -> platform marks payout 'sent'
  wise.transfers.get(tid).status = 'outgoing_payment_sent';
  await P.runPayouts(env, S, wise);
  assert.equal(payout(env, id).status, 'sent');
  // Later bounces and is refunded at Wise, with transfers#refund missing
  wise.transfers.get(tid).status = 'funds_refunded';
  env.DB.sql.prepare('UPDATE payouts SET next_check_at = ? WHERE id = ?').run(Date.now() - 1000, id);
  const r1 = await P.runPayouts(env, S, wise);
  const p1 = payout(env, id);
  assert.equal(r1.refund_pending, 1);
  assert.equal(p1.status, 'sent');
  assert.match(p1.hold_reason || '', /^refund_wait:\d+$/);
  assert.ok(p1.next_check_at > Date.now());
  // Aging both refund_wait and next_check_at by >1h lets polled pick it up and return full net amount once
  const mark = Number(/^refund_wait:(\d+)$/.exec(p1.hold_reason)[1]);
  env.DB.sql.prepare('UPDATE payouts SET hold_reason = ?, next_check_at = next_check_at - 3700000 WHERE id = ?').run(`refund_wait:${mark - 3700000}`, id);
  const r2 = await P.runPayouts(env, S, wise);
  const p2 = payout(env, id);
  assert.equal(r2.returned, 1);
  assert.equal(p2.status, 'returned');
  assert.equal(p2.returned_pence, p2.net_pence);
  assert.equal((await P.balanceOf(env, 'u_maker')).available, 10200);
  balanced(env);
});



// ---- review 2026-12-19: checkouts that must not become a sale, fraud refunds without an answer, inbox replay ----
const shim19 = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim19)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
const O = await import('../src/services/orders.ts');
const RA19 = await import('../src/risk-admin.ts');
function shop() {
  const DB = d1();
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_maker', 'm@x.test', 'Maker', '', 'user', 'active', 0), ('u_buyer', 'b@buyer.test', 'Buyer', '', 'user', 'active', 0), ('u_friend', 'f@buyer.test', 'Friend', '', 'user', 'active', 0)");
  DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'G', 'live', 1000, 0, 0)");
  return { DB, WISE_API_BASE: 'mock', STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_API_BASE: 'https://stripe.invalid' };
}
function order19(env, id, kind, o = {}) {
  env.DB.sql.prepare(`INSERT INTO orders (id, user_id, kind, project_id, beneficiary_id, owner_id, currency, list_pence, amount_pence, commission_bps, fee_policy, platform_pence, creator_pence, status, created_at)
    VALUES (?, 'u_buyer', ?, 'g1', ?, 'u_maker', 'gbp', 1000, 1000, 1500, 'v7.3', 150, 850, ?, 0)`).run(id, kind, o.beneficiary || 'u_buyer', o.status || 'open');
}
const checkout19 = (id, pi, meta, country = 'GB') => ({ id, payment_status: 'paid', status: 'complete', payment_intent: pi, currency: 'gbp', amount_total: 1000, customer_details: { address: { country } }, metadata: meta });
/** Stripe stub: refunds succeed in full; every call is kept with its idempotency key. */
async function stripe19(fn, other = () => Response.json({})) {
  const calls = [], real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    calls.push({ u, method: init?.method, key: init?.headers?.['idempotency-key'] });
    if (u.includes('/v1/refunds') && init?.method === 'POST') {
      const b = new URLSearchParams(String(init.body || ''));
      return Response.json({ id: 're_' + calls.length, status: 'succeeded', amount: Number(b.get('amount') || 1000), currency: 'gbp', payment_intent: b.get('payment_intent') });
    }
    return other(u, init);
  };
  try { await fn(calls); } finally { globalThis.fetch = real; }
}
const refundCalls = (calls) => calls.filter((c) => c.u.includes('/v1/refunds') && c.method === 'POST');

test('2026-12-19: a paid gift that cannot be delivered after the checks is given back in full, once, instead of the event failing', async () => {
  const env = shop();
  order19(env, 'ord_g', 'gift', { beneficiary: 'u_friend' });
  // the recipient's account is closed between the checkout checks and the delivery
  const prepare = env.DB.prepare;
  env.DB.prepare = (q) => { if (q.includes('AS recipient_status')) env.DB.sql.exec("UPDATE users SET status = 'suspended' WHERE id = 'u_friend'"); return prepare(q); };
  const s = checkout19('cs_g', 'pi_g', { kind: 'gift', user_id: 'u_buyer', recipient_id: 'u_friend', project_id: 'g1', order_id: 'ord_g' });
  await stripe19(async (calls) => {
    assert.equal(await O.applySession(env, s, false), 'unavailable_refunded');
    assert.equal(await O.applySession(env, s, false), 'unavailable_refunded', 'a replay answers the same');
    assert.equal(refundCalls(calls).length, 1, 'refunded once');
    assert.equal(refundCalls(calls)[0].key, 'blocked:cs_g:0');
  });
  assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM purchases').get().n, 0, 'nothing delivered');
  assert.equal(env.DB.sql.prepare("SELECT status FROM orders WHERE id = 'ord_g'").get().status, 'blocked_seller');
  assert.equal(env.DB.sql.prepare("SELECT status FROM payments WHERE kind = 'give_back' AND provider_ref = 'cs_g'").get().status, 'refunded', 'the give-back is recorded and settled');
});

test('2026-12-19: a prohibited billing place is refunded when the order expired or its row is missing', async () => {
  const env = shop();
  order19(env, 'ord_x', 'game', { status: 'expired' });
  await stripe19(async (calls) => {
    assert.equal(await O.applySession(env, checkout19('cs_x', 'pi_x', { kind: 'game', user_id: 'u_buyer', project_id: 'g1', order_id: 'ord_x' }, 'IR'), false), 'blocked_refunded');
    assert.equal(await O.applySession(env, checkout19('cs_m', 'pi_m', { kind: 'game', user_id: 'u_buyer', project_id: 'g1', order_id: 'ord_missing' }, 'IR'), false), 'blocked_refunded');
    assert.equal(await O.applySession(env, checkout19('cs_n', 'pi_n', { kind: 'game', user_id: 'u_buyer', project_id: 'g1' }, 'IR'), false), 'blocked_refunded');
    assert.equal(refundCalls(calls).length, 3);
  });
  assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM purchases').get().n, 0);
  assert.equal(env.DB.sql.prepare("SELECT status FROM orders WHERE id = 'ord_x'").get().status, 'blocked');
});

test('2026-12-19: a barred seller is refunded without an order row, and the decision holds on a replay after the bar is lifted', async () => {
  const env = shop();
  env.DB.sql.exec("INSERT INTO risk_cases (creator_id, level, level_since, finding_level, updated_at) VALUES ('u_maker', 4, 0, 4, 0)");
  const s = checkout19('cs_b', 'pi_b', { kind: 'game', user_id: 'u_buyer', project_id: 'g1' });
  await stripe19(async (calls) => {
    assert.equal(await O.applySession(env, s, false), 'unavailable_refunded');
    env.DB.sql.exec('DELETE FROM risk_cases');
    assert.equal(await O.applySession(env, s, false), 'unavailable_refunded', 'remembered for the checkout');
    assert.equal(refundCalls(calls).length, 1);
  });
  assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM purchases').get().n, 0);
  // an ordinary checkout without an order still becomes a sale, and a recorded sale is never undone by a later bar
  const ok = checkout19('cs_ok', 'pi_ok', { kind: 'game', user_id: 'u_friend', project_id: 'g1' });
  assert.equal(await O.applySession(env, ok, false), 'game');
  env.DB.sql.exec("INSERT INTO risk_cases (creator_id, level, level_since, finding_level, updated_at) VALUES ('u_maker', 4, 0, 4, 0)");
  assert.equal(await O.applySession(env, ok, false), 'game');
  assert.equal(env.DB.sql.prepare("SELECT status FROM purchases WHERE provider_ref = 'cs_ok'").get().status, 'paid');
});

test('2026-12-19: a fraud refund with no answer keeps the mark and may be sent again with the same key; a recorded one is not', async () => {
  const env = shop();
  await E.recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 1000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_f', paymentIntent: 'pi_f' });
  const id = env.DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_f'").get().id;
  const real = globalThis.fetch;
  globalThis.fetch = async () => { throw new TypeError('timed out'); };
  try { await assert.rejects(RA19.refundAsFraud(env, { item: 'game', id }, 'u_adm'), (e) => e.code === 'stripe_unknown'); }
  finally { globalThis.fetch = real; }
  assert.equal(env.DB.sql.prepare('SELECT fraud_refund FROM purchases WHERE id = ?').get(id).fraud_refund, 1, 'Stripe may have refunded: the mark stays');
  await stripe19(async (calls) => {
    assert.equal(await RA19.refundAsFraud(env, { item: 'game', id }, 'u_adm'), true, 'sent again');
    assert.equal(refundCalls(calls)[0].key, `risk:fraud:${id}`);
    assert.equal(await RA19.refundAsFraud(env, { item: 'game', id }, 'u_adm'), false, 'the refund is recorded: not sent a third time');
    assert.equal(refundCalls(calls).length, 1);
  });
  assert.equal(env.DB.sql.prepare('SELECT status FROM purchases WHERE id = ?').get(id).status, 'refunded');
});

test('2026-12-19: the inbox keeps each event\'s payment, and confirming a checkout reads back only that payment\'s waiting events', async () => {
  const env = shop();
  const ev = (id, pi, type = 'charge.dispute.created') => ({ id, type, created: Math.floor(Date.now() / 1000), data: { object: { id: 'dp_' + id, object: 'dispute', payment_intent: pi } } });
  for (let i = 0; i < 12; i++) await O.inboxStripeEvent(env, ev('evt_other' + i, 'pi_other' + i));
  await O.inboxStripeEvent(env, ev('evt_mine', 'pi_c'));
  await O.inboxStripeEvent(env, { id: 'evt_efw', type: 'radar.early_fraud_warning.created', data: { object: { id: 'issfr_1', object: 'radar.early_fraud_warning', charge: { id: 'ch_1', payment_intent: 'pi_e' } } } });
  assert.equal(env.DB.sql.prepare("SELECT payment_intent FROM stripe_events WHERE id = 'evt_mine'").get().payment_intent, 'pi_c');
  assert.equal(env.DB.sql.prepare("SELECT payment_intent FROM stripe_events WHERE id = 'evt_efw'").get().payment_intent, 'pi_e', 'from an expanded charge');
  order19(env, 'ord_c', 'game');
  await stripe19(async (calls) => {
    assert.equal(await O.applySession(env, checkout19('cs_c', 'pi_c', { kind: 'game', user_id: 'u_buyer', project_id: 'g1', order_id: 'ord_c' })), 'game');
    assert.deepEqual(calls.filter((c) => c.u.includes('/v1/events/')).map((c) => c.u.split('/v1/events/')[1]), ['evt_mine'], 'one read, of this payment\'s own event');
  }, (u) => (u.includes('/v1/events/evt_mine') ? Response.json(ev('evt_mine', 'pi_c')) : Response.json({})));
});

test('PR #715 TRY 6: transferBelowAuthorized cancels when transfer.rate < quote.rate drops receipt below min_receipt', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true);
  await P.seedFixtureCreator(env, 'admin', 'u_maker');
  env.DB.sql.exec("UPDATE payout_profiles SET currency = 'EUR' WHERE user_id = 'u_maker'");
  await P.bindRecipient(env, S, 'u_maker', { type: 'iban', details: { IBAN: 'DE89370400440532013000' } }, wise);
  for (let i = 0; i < 12; i++) await sell(env);
  env.DB.sql.exec('UPDATE creator_ledger SET available_at = 0');
  const q0 = await P.requestPayout(env, S, 'u_maker', 10200, wise);
  await P.authorizePayout(env, 'u_maker', q0.id, wise);
  const id = q0.id, cash0 = wise.cash;
  const realCreate = wise.createTransfer.bind(wise);
  const api = Object.assign(Object.create(wise), {
    async createTransfer(a) {
      const tr = await realCreate(a);
      const q = wise.quotes.get(a.quoteId);
      // Mirror TRY 6: live BALANCE quote meets min_receipt, transfer carries slightly lower floating rate
      return { ...tr, rate: q.rate * 0.9999 };
    },
    async getQuote(qid) {
      const q = wise.quotes.get(qid);
      return { ...q, status: 'ACCEPTED', rateType: 'FLOATING', rateExpiresAt: Date.now() + 60_000 };
    },
  });
  const res = await P.runPayouts(env, S, api);
  assert.equal(res.below_authorized, 1);
  assert.equal(payout(env, id).status, 'canceled');
  assert.equal(payout(env, id).funded_at, null);
  assert.equal(wise.cash, cash0);
  balanced(env);
});

test('#678: quoteUnreadable does not overwrite fund_created or fund_unknown markers', async () => {
  for (const marker of [`fund_created:${Date.now() - 25 * 3600_000}`, 'fund_unknown']) {
    const env = await wiseWorld(), wise = W.mockWise(true);
    await P.seedFixtureCreator(env, 'admin', 'u_maker');
    env.DB.sql.exec("UPDATE payout_profiles SET currency = 'EUR' WHERE user_id = 'u_maker'");
    await P.bindRecipient(env, S, 'u_maker', { type: 'iban', details: { IBAN: 'DE89370400440532013000' } }, wise);
    for (let i = 0; i < 12; i++) await sell(env);
    env.DB.sql.exec('UPDATE creator_ledger SET available_at = 0');
    const q0 = await P.requestPayout(env, S, 'u_maker', 10200, wise);
    await P.authorizePayout(env, 'u_maker', q0.id, wise);
    const id = q0.id;
    wise.fundAnswer = { status: 'REJECTED', errorCode: 'balance.insufficient-funds' };
    await P.runPayouts(env, S, wise);
    const st = marker === 'fund_unknown' ? 'unknown' : 'funding';
    env.DB.sql.prepare('UPDATE payouts SET status = ?, hold_reason = ? WHERE id = ?').run(st, marker, id);
    const api = Object.assign(Object.create(wise), {
      async getQuote() { throw new Error('Wise 500'); },
    });
    const res = await P.runPayouts(env, S, api);
    assert.equal(res.quote_unreadable, 1);
    const p = payout(env, id);
    assert.equal(p.hold_reason, marker, `marker ${marker} must be preserved`);
    assert.equal(p.status, st, `status ${st} must be preserved`);
  }
});

test('#668: wiseBalanceUpdate ignores events missing profile_id when WISE_PROFILE_ID is set', async () => {
  const { wiseBalanceUpdate } = await import('../src/cash.ts');
  const env = { ...(await wiseWorld()), WISE_PROFILE_ID: '31972527' };
  const out = await wiseBalanceUpdate(env, 'del_missing_prof', {
    amount: 100,
    currency: 'GBP',
    transaction_type: 'CREDIT',
    channel_name: 'TRANSFER',
    step_id: 99,
  });
  assert.equal(out, 'ignored');
});

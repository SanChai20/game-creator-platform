// Money safety (2026-12-11 payments check, payments v7.5 §6 and §7): the payout queue has one consumer at a time and
// every payout is claimed before Wise is called, so two runs never fund twice; a payout whose transfer id was never saved
// is settled from Wise's own record; a refused second funding (transfer.invalid-state) is looked up, never given back;
// refunds are compared with the charge in its own currency; each refund attempt has its own idempotency key and a
// replayed failed refund is never taken as success. Real migrations, in-memory SQLite, the in-memory Wise, Stripe stubbed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);
const { recordPurchase, owns, withdrawnBySale, retrySaleRisk, RISK_PENDING } = await import('../src/earnings.ts');
const P = await import('../src/payouts.ts');
const R = await import('../src/refunds.ts');
const L = await import('../src/locks.ts');
const { mockWise, retryAfterMs } = await import('../src/wise.ts');
const { SETTING_DEFS } = await import('../src/settings.ts');
const { holdGameEarnings, riskAction } = await import('../src/risk-admin.ts');
const { takedownGame } = await import('../src/takedown.ts');
const { projectFigures } = await import('../src/project-ledger.ts');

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

function world() {
  const DB = d1();
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_maker', 'm@x.test', 'Maker', '', 'user', 'active', 0), ('u_buyer', 'b@buyer.test', 'Buyer', '', 'user', 'active', 0)");
  DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'Game', 'live', 1000, 0, 0)");
  return { DB, WISE_API_BASE: 'mock', STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_API_BASE: 'https://stripe.test' };
}
let n = 0;
const sell = (env, extra = {}) => { ++n; env.DB.sql.prepare("INSERT OR IGNORE INTO users (id, email, name, pw_hash, role, status, created_at) VALUES (?, ?, 'Buyer', '', 'user', 'active', 0)").run('u_b' + n, 'b' + n + '@buyer.test'); return recordPurchase(env, S, { userId: 'u_b' + n, projectId: 'g1', ownerId: 'u_maker', title: 'Game', priceCents: 1000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_' + n, paymentIntent: 'pi_' + n, ...extra }); };
const payout = (env, id) => env.DB.sql.prepare('SELECT * FROM payouts WHERE id = ?').get(id);
const fundedEntries = (env, id) => env.DB.sql.prepare("SELECT COUNT(DISTINCT entry) AS n FROM finance_journal WHERE ref = ? AND kind = 'payout_funded'").get(id).n;
function balanced(env) { for (const r of env.DB.sql.prepare('SELECT entry, SUM(amount) AS s FROM finance_journal GROUP BY entry').all()) assert.equal(r.s, 0, `journal ${r.entry} balances`); }

/** A creator with an authorised £102 withdrawal, ready to be funded. */
async function authorised(env, wise) {
  await P.seedFixtureCreator(env, 'admin', 'u_maker');
  await P.bindRecipient(env, S, 'u_maker', { type: 'sort_code', details: { sortCode: '040004', accountNumber: '12345678' } }, wise);
  for (let i = 0; i < 12; i++) await sell(env);
  env.DB.sql.exec('UPDATE creator_ledger SET available_at = 0');
  const q = await P.requestPayout(env, S, 'u_maker', 10200, wise);
  await P.authorizePayout(env, 'u_maker', q.id, wise);
  return q.id;
}
/** The Wise mock with a hook run inside createTransfer, after Wise made the transfer and before we hear back. */
function hooked(wise, hook) {
  return Object.assign(Object.create(wise), { async createTransfer(a) { const t = await wise.createTransfer(a); await hook(t); return t; } });
}

// ---- withdrawals ----------------------------------------------------------------------------------------------------

test('a second run started between creating the transfer and saving its id finds the queue busy: funded once', async () => {
  const env = world(), wise = mockWise(true), id = await authorised(env, wise), cash = wise.cash;
  let second = null;
  const api = hooked(wise, async () => { if (!second) second = await P.runPayouts(env, S, wise); });
  const first = await P.runPayouts(env, S, api);
  assert.deepEqual(second, { locked: 1 }, 'the other run does nothing while one holds the queue');
  assert.equal(first.funded, 1);
  const p = payout(env, id);
  assert.ok(p.wise_transfer_id && p.funded_at);
  assert.equal(p.status, 'funding');
  assert.equal(cash - wise.cash, 10220, 'Wise debited once');
  assert.equal(fundedEntries(env, id), 1, 'one funding entry in the books');
  assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM job_locks').get().n, 0, 'the lease is given back');
  balanced(env);
});

test('even when the lease ran out, a second run never moves a payout being funded and never funds it twice', async () => {
  const env = world(), wise = mockWise(true), id = await authorised(env, wise), cash = wise.cash;
  let second = null;
  const api = hooked(wise, async () => {
    if (second) return;
    env.DB.sql.exec('UPDATE job_locks SET expires_at = 0');   // the first run's lease ran out mid-call
    second = await P.runPayouts(env, S, wise);
  });
  await P.runPayouts(env, S, api);
  assert.ok(second && !second.locked, 'the second run did run');
  const p = payout(env, id);
  assert.notEqual(p.status, 'held', 'never paused while at Wise');
  assert.ok(p.wise_transfer_id && p.funded_at, 'ends funded, with its transfer');
  assert.equal(wise.transfers.size, 1);
  assert.equal(cash - wise.cash, 10220, 'Wise debited once');
  assert.equal(fundedEntries(env, id), 1);
  await assert.rejects(P.cancelPayout(env, 'u_maker', id), (e) => e.code === 'payout_locked');
  balanced(env);
});

test('a Worker killed after Wise made the transfer: the next run finds it by its customerTransactionId and funds it once', async () => {
  const env = world(), wise = mockWise(true), id = await authorised(env, wise), cash = wise.cash;
  // the run claimed it and Wise made the transfer, then the Worker stopped before the id was saved (and its lease stayed)
  let p = payout(env, id);
  env.DB.sql.prepare("UPDATE payouts SET status = 'funding' WHERE id = ?").run(id);
  await wise.createTransfer({ recipientId: p.recipient_id, quoteId: p.quote_id, customerTransactionId: p.customer_transaction_id, reference: 'HearthCade earnings' });
  env.DB.sql.exec("INSERT OR REPLACE INTO job_locks (name, holder, expires_at) VALUES ('payouts', 'dead', 0)");
  await assert.rejects(P.cancelPayout(env, 'u_maker', id), (e) => e.code === 'payout_locked', 'never cancellable while at Wise');
  const r = await P.runPayouts(env, S, wise);
  assert.equal(r.funded, 1);
  p = payout(env, id);
  assert.equal(p.wise_transfer_id, [...wise.transfers.keys()][0], 'the transfer Wise already had, not a new one');
  assert.ok(p.funded_at);
  assert.equal(wise.transfers.size, 1);
  assert.equal(cash - wise.cash, 10220);
  assert.equal(fundedEntries(env, id), 1);
  balanced(env);
});

test('an unexpected error from the create call is treated as unknown, never as "no transfer"', async () => {
  const env = world(), wise = mockWise(true), id = await authorised(env, wise), cash = wise.cash;
  await P.runPayouts(env, S, hooked(wise, async () => { throw new Error('connection dropped'); }));
  assert.deepEqual([payout(env, id).status, payout(env, id).wise_transfer_id], ['unknown', null]);
  await P.runPayouts(env, S, wise);
  assert.ok(payout(env, id).funded_at);
  assert.equal(wise.transfers.size, 1);
  assert.equal(cash - wise.cash, 10220);
});

test('a funded withdrawal cannot be cancelled, so its amount never comes back to the balance', async () => {
  const env = world(), wise = mockWise(true), id = await authorised(env, wise);
  await P.runPayouts(env, S, wise);
  const before = await P.balanceOf(env, 'u_maker');
  // even a row that looks cancellable by status is refused once anything exists at Wise
  env.DB.sql.prepare("UPDATE payouts SET status = 'held' WHERE id = ?").run(id);
  await assert.rejects(P.cancelPayout(env, 'u_maker', id), (e) => e.code === 'payout_locked');
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM creator_ledger WHERE kind = 'payout_returned'").get().n, 0);
  assert.deepEqual(await P.balanceOf(env, 'u_maker'), before);
});

test('a cancel that loses the race with the run claiming the payout changes nothing', async () => {
  const env = world(), wise = mockWise(true), id = await authorised(env, wise);
  // the creator's cancel read the payout as authorised; the run claimed it before the cancel wrote
  env.DB.sql.prepare("UPDATE payouts SET status = 'funding' WHERE id = ?").run(id);
  const row = { ...payout(env, id), status: 'authorized' };
  const real = env.DB.prepare;
  env.DB.prepare = (q) => /SELECT \* FROM payouts WHERE id = \? AND user_id = \?/.test(q) ? { bind: () => ({ first: async () => row }) } : real(q);
  await assert.rejects(P.cancelPayout(env, 'u_maker', id), (e) => e.code === 'payout_locked');
  env.DB.prepare = real;
  assert.equal(payout(env, id).status, 'funding');
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM creator_ledger WHERE kind = 'payout_returned'").get().n, 0);
});

test('a funding refused with transfer.invalid-state is looked up at Wise: recorded as funded, never given back or repeated', async () => {
  for (const how of ['error', 'rejected']) {
    const env = world(), wise = mockWise(true), id = await authorised(env, wise), cash = wise.cash;
    // an earlier funding went through at Wise but its answer never reached us
    const api = Object.assign(Object.create(wise), {
      async createTransfer(a) { const t = await wise.createTransfer(a); await wise.fund(t.id); return t; },
      async fund(tid) { if (how === 'rejected') return { status: 'REJECTED', errorCode: 'transfer.invalid-state' }; return wise.fund(tid); },
    });
    await P.runPayouts(env, S, api);
    const p = payout(env, id);
    assert.ok(p.funded_at, how);
    assert.equal(p.status, 'funding', how);
    assert.equal(cash - wise.cash, 10220, `${how}: debited once`);
    assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM creator_ledger WHERE kind = 'payout_returned'").get().n, 0, `${how}: nothing given back`);
    assert.equal(fundedEntries(env, id), 1, how);
    balanced(env);
  }
});

test('a refused funding on a transfer still waiting is kept for the next run, not retried in a loop', async () => {
  const env = world(), wise = mockWise(true), id = await authorised(env, wise);
  let calls = 0;
  const api = Object.assign(Object.create(wise), { async fund() { calls++; throw Object.assign(new Error('Wise: transfer state'), { hint: 'transfer.invalid-state' }); } });
  const r = await P.runPayouts(env, S, api);
  assert.equal(r.fund_refused, 1);
  assert.equal(calls, 1, 'one funding call, then the state decides');
  const p = payout(env, id);
  assert.deepEqual([p.status, p.funded_at, p.hold_reason], ['funding', null, 'transfer.invalid-state']);
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM creator_ledger WHERE kind = 'payout_returned'").get().n, 0);
});

test('a Wise webhook that arrives while a run holds the queue waits for it; the same delivery twice counts once', async () => {
  const env = world(), wise = mockWise(true), id = await authorised(env, wise);
  await P.runPayouts(env, S, wise);
  const t = payout(env, id).wise_transfer_id;
  wise.simulate(t, 'outgoing_payment_sent');
  const lease = await L.acquire(env, P.PAYOUT_LEASE, 60000);
  assert.equal(await P.wiseEvent(env, S, 'd1', t, 'outgoing_payment_sent', wise), 'queued');
  assert.equal(await P.wiseEvent(env, S, 'd1', t, 'outgoing_payment_sent', wise), 'duplicate');
  assert.equal(payout(env, id).status, 'funding', 'nothing done while the run holds the queue');
  await L.release(env, lease);
  const r = await P.runPayouts(env, S, wise);
  assert.equal(r.event_sent, 1);
  assert.equal(payout(env, id).status, 'sent');
  assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM wise_events WHERE processed_at IS NULL').get().n, 0);
});

test('leases: one holder at a time, renewable by its holder, taken over once expired', async () => {
  const env = world();
  const a = await L.acquire(env, 'x', 60000);
  assert.ok(a);
  assert.equal(await L.acquire(env, 'x', 60000), null);
  assert.equal(await L.renew(env, a), true);
  env.DB.sql.exec("UPDATE job_locks SET expires_at = 0 WHERE name = 'x'");
  const b = await L.acquire(env, 'x', 60000);
  assert.ok(b && b.holder !== a.holder);
  assert.equal(await L.renew(env, a), false, 'the old holder learns it lost the lease');
  await L.release(env, a);
  assert.equal(env.DB.sql.prepare("SELECT holder FROM job_locks WHERE name = 'x'").get().holder, b.holder, 'and cannot release the new one');
});

test('Wise Retry-After is read as seconds or as a date', () => {
  assert.equal(retryAfterMs('30'), 30000);
  assert.equal(retryAfterMs(null), 2000);
  assert.equal(retryAfterMs(new Date(Date.now() + 5000).toUTCString(), Date.now()) > 3000, true);
});

// ---- refunds --------------------------------------------------------------------------------------------------------

/** A £10 game the buyer paid as $12.70 (Adaptive Pricing). */
async function usdSale(env, pi = 'pi_usd') {
  await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 1000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_' + pi, paymentIntent: pi, presentment: { currency: 'USD', amount: 1270 } });
  return env.DB.sql.prepare('SELECT * FROM purchases WHERE payment_intent = ?').get(pi);
}
const credit = (env) => env.DB.sql.prepare("SELECT COALESCE(SUM(amount_cents), 0) AS n FROM creator_ledger WHERE user_id = 'u_maker'").get().n;
function pay(script) {
  const calls = [];
  return { calls, async refund(pi, purchaseId, by, attempt) { calls.push({ pi, purchaseId, attempt, key: R.refundKey(purchaseId, attempt) }); return script(attempt, calls.length); } };
}

test('a full $12.70 refund stays a full refund when Stripe then reports the 1270-cent charge', async () => {
  const env = world(), p = await usdSale(env);
  const r = await R.requestRefund(env, S, 'u_buyer', p.id, '', pay(() => ({ id: 're_full', status: 'succeeded', amount: 1270, currency: 'usd' })));
  assert.equal(r.status, 'refunded');
  assert.equal(env.DB.sql.prepare('SELECT amount, currency FROM stripe_refunds').get().currency, 'usd');
  // charge.refunded: amount 1270 USD, refund listed again with the same state
  await R.recordStripeRefund(env, { id: 're_full', status: 'succeeded', amount: 1270, currency: 'usd', payment_intent: 'pi_usd' });
  assert.equal(await R.settleStripeRefunds(env, 'pi_usd', 1270, 'usd'), 'none');
  const after = env.DB.sql.prepare('SELECT status, refunded_cents FROM purchases WHERE id = ?').get(p.id);
  assert.deepEqual({ ...after }, { status: 'refunded', refunded_cents: 1000 });
  assert.equal(await owns(env, 'u_buyer', 'g1'), false, 'access stays ended');
  assert.equal(credit(env), 0, 'the creator\'s earnings fully taken back, once');
  balanced(env);
});

test('a $10 partial refund of a $12.70 charge takes back 78.7% and keeps access', async () => {
  const env = world(), p = await usdSale(env);
  // made in the Stripe Dashboard: refund.created reaches the webhook
  await R.syncRefund(env, { id: 're_part', status: 'succeeded', amount: 1000, currency: 'usd', payment_intent: 'pi_usd' });
  const after = env.DB.sql.prepare('SELECT status, refunded_cents FROM purchases WHERE id = ?').get(p.id);
  assert.deepEqual({ ...after }, { status: 'paid', refunded_cents: 787 });
  assert.equal(await owns(env, 'u_buyer', 'g1'), true);
  assert.equal(credit(env), 850 - Math.floor(850 * 787 / 1000));
  // charge.refunded follows with the charge total: nothing changes
  assert.equal(await R.settleStripeRefunds(env, 'pi_usd', 1270, 'usd'), 'none');
  assert.equal(env.DB.sql.prepare('SELECT refunded_cents FROM purchases WHERE id = ?').get(p.id).refunded_cents, 787);
  balanced(env);
});

test('a refund Stripe reports in the order\'s GBP for an Adaptive Pricing sale is compared in GBP', async () => {
  const env = world(), p = await usdSale(env);
  await R.syncRefund(env, { id: 're_gbp', status: 'succeeded', amount: 1000, currency: 'gbp', payment_intent: 'pi_usd' });
  assert.equal(env.DB.sql.prepare('SELECT status FROM purchases WHERE id = ?').get(p.id).status, 'refunded');
});

test('a later event with the same state corrects an amount we only estimated', async () => {
  const env = world(), p = await usdSale(env);
  // Stripe's answer carried no amount: what is left of the order (GBP) is estimated, then Stripe's own figure wins
  await R.requestRefund(env, S, 'u_buyer', p.id, '', pay(() => ({ id: 're_e', status: 'pending' })));
  assert.deepEqual({ ...env.DB.sql.prepare('SELECT amount, currency FROM stripe_refunds').get() }, { amount: 1000, currency: 'gbp' });
  await R.syncRefund(env, { id: 're_e', status: 'pending', amount: 1270, currency: 'usd', payment_intent: 'pi_usd' });
  assert.deepEqual({ ...env.DB.sql.prepare('SELECT amount, currency FROM stripe_refunds').get() }, { amount: 1270, currency: 'usd' });
});

test('the exchange difference of a foreign-currency refund is booked once as a platform expense', async () => {
  const env = world(), p = await usdSale(env);
  await R.requestRefund(env, S, 'u_buyer', p.id, '', pay(() => ({ id: 're_fx', status: 'succeeded', amount: 1270, currency: 'usd' })));
  const real = globalThis.fetch, seen = [];
  globalThis.fetch = async (url) => { seen.push(String(url)); return Response.json({ id: 're_fx', balance_transaction: { id: 'txn_1', amount: -1032, currency: 'gbp' } }); };
  try {
    assert.equal(await R.fillRefundFx(env), 1);
    assert.equal(await R.fillRefundFx(env), 0, 'once');
  } finally { globalThis.fetch = real; }
  assert.match(seen[0], /refunds\/re_fx\?expand%5B%5D=balance_transaction/);
  assert.equal(env.DB.sql.prepare('SELECT fx_cents FROM stripe_refunds').get().fx_cents, 32);
  assert.equal(env.DB.sql.prepare("SELECT amount FROM finance_journal WHERE kind = 'refund_fx:re_fx' AND account = 'provider_expense'").get().amount, 32);
  balanced(env);
});

test('a retry after a failed refund uses a new idempotency key and makes a new refund', async () => {
  const env = world(), p = await usdSale(env);
  const stub = pay((attempt) => { if (attempt === 1) throw new Error('Stripe: card_declined'); return { id: 're_2', status: 'succeeded', amount: 1270, currency: 'usd' }; });
  const r = await R.requestRefund(env, S, 'u_buyer', p.id, '', stub);
  assert.deepEqual([r.status, r.review_reason], ['pending', 'refund_failed']);
  assert.equal(await owns(env, 'u_buyer', 'g1'), true);
  assert.equal(await R.decideRefund(env, S, 'admin', r.id, 'approve', '', stub), 'refunded');
  assert.deepEqual(stub.calls.map((c) => c.key), [`refund:${p.id}:1`, `refund:${p.id}:2`]);
  assert.equal(env.DB.sql.prepare('SELECT status, refund_attempts, refund_ref FROM refund_requests WHERE id = ?').get(r.id).refund_ref, 're_2');
  assert.equal(await owns(env, 'u_buyer', 'g1'), false);
});

test('Stripe handing back the earlier failed refund is not a refund: nothing is marked refunded and no email goes', async () => {
  const env = world(), p = await usdSale(env);
  const first = pay(() => ({ id: 're_old', status: 'pending', amount: 1270, currency: 'usd' }));
  const r = await R.requestRefund(env, S, 'u_buyer', p.id, '', first);
  await R.syncRefund(env, { id: 're_old', status: 'failed', failure_reason: 'expired_or_canceled_card', amount: 1270, currency: 'usd', payment_intent: 'pi_usd' });
  assert.equal(env.DB.sql.prepare('SELECT status FROM refund_requests WHERE id = ?').get(r.id).status, 'pending');
  // a replay of the first answer (the old refund, as it looked when it was made)
  const replay = pay(() => ({ id: 're_old', status: 'succeeded', amount: 1270, currency: 'usd' }));
  const mails = [];
  env.RESEND_API_KEY = 're_test';
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => { mails.push(String(url)); return Response.json({ id: 'm' }); };
  try { await assert.rejects(R.decideRefund(env, S, 'admin', r.id, 'approve', '', replay), (e) => e.code === 'refund_replayed'); }
  finally { globalThis.fetch = real; }
  assert.equal(mails.length, 0, 'no "refunded" email');
  assert.equal(env.DB.sql.prepare('SELECT status FROM purchases WHERE id = ?').get(p.id).status, 'paid');
  assert.equal(env.DB.sql.prepare('SELECT status, review_reason FROM refund_requests WHERE id = ?').get(r.id).status, 'pending', 'back with an admin');
  assert.equal(await owns(env, 'u_buyer', 'g1'), true);
});

test('two approvals of one request at once send one refund', async () => {
  const env = world(), p = await usdSale(env);
  const r = await R.requestRefund(env, { ...S, refund_auto: false }, 'u_buyer', p.id, '', pay(() => ({ id: 'x', status: 'succeeded' })));
  const stub = pay(async () => { await new Promise((ok) => setTimeout(ok, 5)); return { id: 're_once', status: 'succeeded', amount: 1270, currency: 'usd' }; });
  const out = await Promise.allSettled([R.decideRefund(env, S, 'a1', r.id, 'approve', '', stub), R.decideRefund(env, S, 'a2', r.id, 'approve', '', stub)]);
  assert.equal(stub.calls.length, 1, 'one call to Stripe');
  assert.equal(out.filter((x) => x.status === 'fulfilled').length, 1);
  assert.equal(env.DB.sql.prepare('SELECT status FROM purchases WHERE id = ?').get(p.id).status, 'refunded');
});

test('an admin refund never reopens a request that is already refunding', async () => {
  const env = world(), p = await usdSale(env);
  await R.requestRefund(env, S, 'u_buyer', p.id, '', pay(() => ({ id: 're_p', status: 'pending', amount: 1270, currency: 'usd' })));
  const stub = pay(() => ({ id: 're_dup', status: 'succeeded' }));
  await assert.rejects(R.adminRefund(env, S, 'admin', p.id, stub), (e) => e.code === 'refund_in_progress');
  assert.equal(stub.calls.length, 0);
});

test('a retry never takes an earlier partial refund made in the Dashboard for its own: nothing marked refunded, no email', async () => {
  const env = world(), p = await usdSale(env);
  await R.syncRefund(env, { id: 're_dash', status: 'succeeded', amount: 500, currency: 'usd', payment_intent: 'pi_usd' });
  const r = await R.requestRefund(env, S, 'u_buyer', p.id, '', pay(() => { throw new Error('Stripe: card_declined'); }));
  assert.equal(r.status, 'pending');
  const stub = pay(() => { throw new Error('Stripe: card_declined'); });
  stub.list = async () => [{ id: 're_dash', status: 'succeeded', amount: 500, currency: 'usd' }];
  const mails = [], real = globalThis.fetch;
  env.RESEND_API_KEY = 're_test';
  globalThis.fetch = async (url) => { mails.push(String(url)); return Response.json({ id: 'm' }); };
  try { await assert.rejects(R.decideRefund(env, S, 'admin', r.id, 'approve', '', stub)); }
  finally { globalThis.fetch = real; }
  assert.equal(stub.calls.length, 1, 'a new refund was asked for, the Dashboard one was not adopted');
  assert.equal(mails.length, 0);
  assert.equal(env.DB.sql.prepare('SELECT status FROM refund_requests WHERE id = ?').get(r.id).status, 'pending');
  assert.equal(env.DB.sql.prepare('SELECT status FROM purchases WHERE id = ?').get(p.id).status, 'paid');
  assert.equal(await owns(env, 'u_buyer', 'g1'), true);
});

test('a refund claim left by a stopped Worker is taken again after a while and finds its own refund instead of a second', async () => {
  const env = world(), p = await usdSale(env);
  const r = await R.requestRefund(env, { ...S, refund_auto: false }, 'u_buyer', p.id, '', pay(() => ({ id: 'x', status: 'succeeded' })));
  // the Worker claimed attempt 1 and stopped before saving Stripe's answer
  const t = Date.now();
  env.DB.sql.prepare("UPDATE refund_requests SET status = 'refunding', refund_attempts = 1, refund_claimed_at = ? WHERE id = ?").run(t, r.id);
  const stub = pay(() => ({ id: 're_second', status: 'succeeded', amount: 1270, currency: 'usd' }));
  stub.list = async () => [{ id: 're_first', status: 'succeeded', amount: 1270, currency: 'usd', metadata: { purchase: p.id } }];
  await assert.rejects(R.decideRefund(env, S, 'admin', r.id, 'approve', '', stub), 'a fresh claim is left alone');
  env.DB.sql.prepare('UPDATE refund_requests SET refund_claimed_at = ? WHERE id = ?').run(t - R.STALE_CLAIM_MS - 1000, r.id);
  await assert.rejects(R.decideRefund(env, S, 'admin', r.id, 'deny', '', stub), (e) => e.code === 'refund_in_progress', 'money may have moved: no deny');
  assert.equal(await R.decideRefund(env, S, 'admin', r.id, 'approve', '', stub), 'refunded');
  assert.equal(stub.calls.length, 0, 'no second refund');
  assert.equal(env.DB.sql.prepare('SELECT refund_ref FROM refund_requests WHERE id = ?').get(r.id).refund_ref, 're_first');
  assert.equal(env.DB.sql.prepare('SELECT status FROM purchases WHERE id = ?').get(p.id).status, 'refunded');
});

test('a Stripe 429 is sent again with the same idempotency key after a short backoff', async () => {
  const env = world(), seen = [], real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    seen.push(init.headers['idempotency-key']);
    return seen.length === 1 ? new Response('{}', { status: 429, headers: { 'stripe-rate-limited-reason': 'endpoint-rate' } }) : Response.json({ id: 're_1', status: 'succeeded', amount: 1000, currency: 'gbp' });
  };
  try { assert.deepEqual(await R.stripePay(env).refund('pi_1', 'pur_1', 'buyer', 1), { id: 're_1', status: 'succeeded', amount: 1000, currency: 'gbp' }); }
  finally { globalThis.fetch = real; }
  assert.deepEqual(seen, ['refund:pur_1:1', 'refund:pur_1:1']);
});

// ---- external audit acd110b, R15: refund jobs per order, with backoff and a dead letter -------------------------------
test('R15: a removal refund that keeps failing waits and is set aside; it never holds back the other buyers', async () => {
  const env = world();
  for (let i = 0; i < 6; i++) await sell(env);
  env.DB.sql.exec("UPDATE projects SET status = 'removed', removal_refunds = 1 WHERE id = 'g1'");
  const bad = new Set(env.DB.sql.prepare("SELECT id FROM purchases ORDER BY rowid LIMIT 3").all().map((r) => r.id));
  const stub = { calls: 0, async refund(pi, purchaseId) { this.calls++; if (bad.has(purchaseId)) throw new Error('Stripe: charge_disputed'); return { id: 're_' + purchaseId, status: 'succeeded', amount: 1000, currency: 'gbp' }; } };
  assert.equal(await R.removalRefunds(env, stub, 3), 0, 'the first three fail');
  assert.equal(await R.removalRefunds(env, stub, 3), 3, 'the next run refunds the healthy ones instead of retrying the failures at once');
  const paid = () => env.DB.sql.prepare("SELECT COUNT(*) AS n FROM purchases WHERE status = 'paid'").get().n;
  assert.equal(paid(), 3);
  // they come due again and, past the attempts, are set aside: the game is done and an admin is told
  env.DB.sql.prepare(`UPDATE purchases SET refund_job_attempts = ?, refund_job_retry_at = 0 WHERE status = 'paid'`).run(R.REFUND_JOB_TRIES - 1);
  await R.removalRefunds(env, stub, 10);
  assert.equal(paid(), 3, 'still unrefunded, for an admin');
  assert.equal(env.DB.sql.prepare("SELECT removal_refunds FROM projects WHERE id = 'g1'").get().removal_refunds, 0);
  const calls = stub.calls;
  await R.removalRefunds(env, stub, 10);
  assert.equal(stub.calls, calls, 'set-aside purchases are not tried again');
  assert.ok(R.refundJobWait(1) < R.refundJobWait(5) && R.refundJobWait(30) === 6 * 3600000);
});

test('R15: an exchange check that cannot be done waits; one that never can is set aside, and others still run', async () => {
  const env = world();
  const ids = [];
  for (let i = 0; i < 3; i++) {
    env.DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES (?, ?, 'B', '', 'user', 'active', 0)").run('u_fx' + i, `fx${i}@buyer.test`);
    await recordPurchase(env, S, { userId: 'u_fx' + i, projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 1000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_fx' + i, paymentIntent: 'pi_fx' + i, presentment: { currency: 'USD', amount: 1270 } });
    ids.push(env.DB.sql.prepare('SELECT id FROM purchases WHERE payment_intent = ?').get('pi_fx' + i).id);
  }
  // a refund in a currency that is neither the order's nor the buyer's: can never be checked
  env.DB.sql.prepare("INSERT INTO stripe_refunds (id, purchase_id, payment_intent, status, amount, currency, created_at, updated_at) VALUES ('re_odd', ?, 'pi_fx0', 'succeeded', 900, 'eur', 0, 0)").run(ids[0]);
  // one not settled yet, and one that settles
  env.DB.sql.prepare("INSERT INTO stripe_refunds (id, purchase_id, payment_intent, status, amount, currency, created_at, updated_at) VALUES ('re_wait', ?, 'pi_fx1', 'succeeded', 1270, 'usd', 0, 0)").run(ids[1]);
  env.DB.sql.prepare("INSERT INTO stripe_refunds (id, purchase_id, payment_intent, status, amount, currency, created_at, updated_at) VALUES ('re_ok', ?, 'pi_fx2', 'succeeded', 1270, 'usd', 0, 0)").run(ids[2]);
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => String(url).includes('re_ok') ? Response.json({ id: 're_ok', balance_transaction: { id: 'txn_ok', amount: -1000, currency: 'gbp' } }) : Response.json({ id: 're_wait', balance_transaction: null });
  try {
    assert.equal(await R.fillRefundFx(env, 2), 0, 'the first two cannot be checked now');
    assert.equal(await R.fillRefundFx(env, 2), 1, 'the next run reaches the third');
  } finally { globalThis.fetch = real; }
  const row = (id) => env.DB.sql.prepare('SELECT fx_attempts, fx_retry_at FROM stripe_refunds WHERE id = ?').get(id);
  assert.ok(row('re_odd').fx_retry_at > Date.now() + 365 * 86400000, 'set aside');
  assert.ok(row('re_wait').fx_retry_at > Date.now() && row('re_wait').fx_retry_at < Date.now() + 86400000, 'waits a little');
});

// ---- audit R15 re-review (54b6312): waiting for Stripe is not a failure -----------------------------------------------
test('R15: a removal refund pending at Stripe for a day is not counted as a failure, never set aside, and is checked with Stripe', async () => {
  const env = world();
  Object.assign(env, { STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_API_BASE: 'https://stripe.test' });
  await sell(env);
  env.DB.sql.exec("UPDATE projects SET status = 'removed', removal_refunds = 1 WHERE id = 'g1'");
  const stub = { calls: 0, async refund(pi, purchaseId) { this.calls++; return { id: 're_' + purchaseId, status: 'pending', amount: 1000, currency: 'gbp' }; } };
  assert.equal(await R.removalRefunds(env, stub, 5), 1, 'sent');
  const p = () => env.DB.sql.prepare('SELECT status, refund_job_attempts AS n FROM purchases ORDER BY rowid LIMIT 1').get();
  const q = () => env.DB.sql.prepare('SELECT status FROM refund_requests LIMIT 1').get().status;
  assert.equal(q(), 'refunding');
  // the scheduled job runs every 10 minutes for two days of pending: no new refund, no failure counted, still on the list
  const seen = [], real = globalThis.fetch;
  globalThis.fetch = async (url) => { seen.push(String(url)); return Response.json({ data: [{ id: 're_' + env.DB.sql.prepare('SELECT id FROM purchases LIMIT 1').get().id, status: 'pending', amount: 1000, currency: 'gbp' }] }); };
  try {
    for (let i = 0; i < 300; i++) await R.removalRefunds(env, stub, 5);
    assert.equal(stub.calls, 1, 'one refund only');
    assert.equal(p().n, 0, 'no failure counted');
    assert.equal(p().status, 'paid'); assert.equal(q(), 'refunding');
    assert.equal(env.DB.sql.prepare("SELECT removal_refunds FROM projects WHERE id = 'g1'").get().removal_refunds, 1, 'the game is still being refunded');
    // a day later the refund is checked with Stripe once
    env.DB.sql.exec('UPDATE refund_requests SET refund_claimed_at = 0');
    await R.removalRefunds(env, stub, 5); await R.removalRefunds(env, stub, 5);
    assert.equal(seen.filter((u) => u.includes('/v1/refunds')).length, 1, 'checked once a day');
  } finally { globalThis.fetch = real; }
});

test('R15: a removal refund of a sale in a formal dispute waits for the dispute, without counting as a failure', async () => {
  const env = world();
  Object.assign(env, { STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_API_BASE: 'https://stripe.test' });
  await sell(env);
  env.DB.sql.exec("UPDATE projects SET status = 'removed', removal_refunds = 1 WHERE id = 'g1'; UPDATE purchases SET dispute_open_at = 1, dispute_ref = 'dp_1'");
  const stub = { calls: 0, async refund() { this.calls++; return { id: 're_x', status: 'succeeded' }; } };
  const real = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ id: 'dp_1', status: 'under_review' });
  try { for (let i = 0; i < 10; i++) { env.DB.sql.exec('UPDATE purchases SET refund_job_retry_at = 0'); await R.removalRefunds(env, stub, 5); } }
  finally { globalThis.fetch = real; }
  assert.equal(stub.calls, 0);
  assert.equal(env.DB.sql.prepare('SELECT refund_job_attempts AS n FROM purchases LIMIT 1').get().n, 0);
});

test('a takedown for infringing, illegal or fraudulent content refunds only the buyers of its last 60 days (owner decision 2026-12-13)', async () => {
  const env = world();
  for (let i = 0; i < 4; i++) await sell(env);
  const ids = env.DB.sql.prepare('SELECT id FROM purchases ORDER BY rowid').all().map((r) => r.id);
  const DAY = 86400000, t = Date.now();
  // two bought 90 days ago, two last week
  env.DB.sql.prepare('UPDATE purchases SET created_at = ? WHERE id IN (?, ?)').run(t - 90 * DAY, ids[0], ids[1]);
  env.DB.sql.prepare('UPDATE purchases SET created_at = ? WHERE id IN (?, ?)').run(t - 7 * DAY, ids[2], ids[3]);
  env.DB.sql.prepare("UPDATE projects SET status = 'removed', removal_refunds = 1, removal_refund_since = ? WHERE id = 'g1'").run(t - 60 * DAY);
  const stub = { calls: [], async refund(pi, purchaseId) { this.calls.push(purchaseId); return { id: 're_' + purchaseId, status: 'succeeded', amount: 1000, currency: 'gbp' }; } };
  assert.equal(await R.removalRefunds(env, stub, 10), 2);
  assert.deepEqual(stub.calls.sort(), [ids[2], ids[3]].sort());
  assert.deepEqual(env.DB.sql.prepare("SELECT id FROM purchases WHERE status = 'paid' ORDER BY rowid").all().map((r) => r.id), [ids[0], ids[1]], 'older buyers keep their game');
  assert.equal(env.DB.sql.prepare("SELECT removal_refunds FROM projects WHERE id = 'g1'").get().removal_refunds, 0, 'the job is done');
});

// ---- PR-0A [LEDGER-P0-2], [RISK-P1-6], [LEDGER-P0-3], [RISK-P0-6] -----------------------------------------------------

test('PR-0A: Day 1 positive adjustment + Day 2 withdrawal + Day 10 fraud takedown -> hold_free_pence === 0 and fraud earnings stay unwithdrawable', async () => {
  const env = world(), DAY = 86400000, t0 = Date.now(), day1 = t0 - 10 * DAY, day2 = t0 - 9 * DAY, day10 = t0 - 1 * DAY;
  // Day 1: positive account-level adjustment of £10 (1000p)
  env.DB.sql.prepare("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('u_maker', 'adjustment', 1000, NULL, 'Goodwill credit', ?, ?, 'gbp', 'adj:day1')").run(day1, day1);
  // Day 2: £10 (1000p) funded withdrawal
  env.DB.sql.prepare("INSERT INTO payouts (id, user_id, amount_pence, withholding_pence, net_pence, status, recipient_id, target_currency, requested_at, updated_at, funded_at, sent_at) VALUES ('po_day2', 'u_maker', 1000, 0, 1000, 'sent', 'r1', 'GBP', ?, ?, ?, ?)").run(day2, day2, day2, day2);
  env.DB.sql.prepare("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('u_maker', 'payout', -1000, 'po_day2', 'Withdrawal', ?, ?, 'gbp', 'payout:po_day2')").run(day2, day2);
  // Day 10: sale of fraudulent game g1 (£10 -> 850p share), available at Day 10
  await sell(env);
  const p = env.DB.sql.prepare('SELECT id FROM purchases ORDER BY rowid DESC LIMIT 1').get();
  env.DB.sql.prepare('UPDATE purchases SET created_at = ?, risk_hold = NULL WHERE id = ?').run(day10, p.id);
  env.DB.sql.prepare('UPDATE creator_ledger SET created_at = ?, available_at = ?, evidence_hold = 0 WHERE ref = ?').run(day10, day10, p.id);

  // Day 10 fraud takedown
  const g = env.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get();
  await takedownGame(env, g, 'fraud', 'scam', 'admin', (o, gid, why) => holdGameEarnings(env, o, gid, why), t0);

  const row = env.DB.sql.prepare('SELECT risk_hold, hold_free_pence FROM purchases WHERE id = ?').get(p.id);
  assert.match(row.risk_hold, /^takedown: fraud/);
  assert.equal(row.hold_free_pence, 0, 'Day 2 withdrawal came from Day 1 adjustment, not Day 10 fraud sale');
  const alloc = (await withdrawnBySale(env, 'u_maker')).find((x) => x.ref === p.id);
  assert.equal(alloc.covered, 0);
  const bal = await P.balanceOf(env, 'u_maker', t0 + 30 * DAY);
  assert.equal(bal.available, 0, 'fraudulent game earnings cannot be withdrawn');
  assert.equal(bal.held, 850);
});

test('PR-0A: settlement_issue sales are excluded from HOLD_FREE, project FREE, and withdrawnBySale allocation', async () => {
  const env = world(), DAY = 86400000, t0 = Date.now(), day1 = t0 - 10 * DAY, day2 = t0 - 9 * DAY;
  env.DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g_settle', 'u_maker', 'gs', 'Settle', 'live', 1000, 0, 0)");
  env.DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_s1', 's1@b.test', 'B', '', 'user', 'active', 0), ('u_s2', 's2@b.test', 'B', '', 'user', 'active', 0)").run();

  // Sale 1 on g_settle: cleared at day1, but has an active settlement_issue AND risk_hold + non-zero hold_free_pence
  await recordPurchase(env, S, { userId: 'u_s1', projectId: 'g_settle', ownerId: 'u_maker', title: 'Settle', priceCents: 1000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_s1', paymentIntent: 'pi_s1' });
  const pSettle = env.DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_s1'").get().id;
  env.DB.sql.prepare("UPDATE purchases SET created_at = ?, settlement_issue = 'settled in USD: txn_1', risk_hold = 'risk model: test', hold_free_pence = 850 WHERE id = ?").run(day1, pSettle);
  env.DB.sql.prepare('UPDATE creator_ledger SET created_at = ?, available_at = ?, evidence_hold = 1 WHERE ref = ?').run(day1, day1, pSettle);

  // Sale 2 on g1: healthy cleared sale (£10 -> 850p)
  await recordPurchase(env, S, { userId: 'u_s2', projectId: 'g1', ownerId: 'u_maker', title: 'Game', priceCents: 1000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_s2', paymentIntent: 'pi_s2' });
  const pOk = env.DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_s2'").get().id;
  env.DB.sql.prepare('UPDATE purchases SET created_at = ?, risk_hold = NULL WHERE id = ?').run(day1 + 1000, pOk);
  env.DB.sql.prepare('UPDATE creator_ledger SET created_at = ?, available_at = ?, evidence_hold = 0 WHERE ref = ?').run(day1 + 1000, day1 + 1000, pOk);

  // HOLD_FREE must NOT unfreeze the settlement_issue sale: available must only be pOk (850), never 1700
  const bal = await P.balanceOf(env, 'u_maker', t0);
  assert.equal(bal.available, 850, 'HOLD_FREE excludes settlement_issue sales');
  assert.equal(bal.held, 850);
  const pf = await projectFigures(env, 'u_maker', 'g_settle', t0);
  assert.equal(pf.cleared, 0, 'project FREE excludes settlement_issue sales');
  assert.equal(pf.held, 850);

  // A Day 2 withdrawal of 500p must skip pSettle (settlement_issue) and allocate onto pOk
  env.DB.sql.prepare("INSERT INTO payouts (id, user_id, amount_pence, withholding_pence, net_pence, status, recipient_id, target_currency, requested_at, updated_at, funded_at, sent_at) VALUES ('po_s', 'u_maker', 500, 0, 500, 'sent', 'r1', 'GBP', ?, ?, ?, ?)").run(day2, day2, day2, day2);
  const bySale = await withdrawnBySale(env, 'u_maker');
  assert.equal(bySale.find((x) => x.ref === pSettle).covered, 0, 'settlement_issue sale absorbs 0 of withdrawal');
  assert.equal(bySale.find((x) => x.ref === pOk).covered, 500, 'healthy sale absorbs the withdrawal');
});

test('PR-0A: holdGameEarnings overwrites pending/model/resolved holds; releaseModelHolds, saleRisk & fillProcessingFees cannot unhold; SALE_HELD catches active takedown window', async () => {
  const env = world(), DAY = 86400000, t0 = Date.now();
  // Create 4 paid sales with different pre-existing risk_hold states
  const holds = [
    { pi: 'pi_h1', hold: RISK_PENDING },
    { pi: 'pi_h2', hold: P.CHARGE_RISK_PENDING },
    { pi: 'pi_h3', hold: 'risk model: fraud_cluster' },
    { pi: 'pi_h4', hold: 'resolved: old check' },
  ];
  const saleIds = [];
  for (const h of holds) {
    await sell(env, { paymentIntent: h.pi, providerRef: 'cs_' + h.pi });
    const sid = env.DB.sql.prepare('SELECT id FROM purchases WHERE payment_intent = ?').get(h.pi).id;
    env.DB.sql.prepare('UPDATE purchases SET risk_hold = ?, created_at = 0 WHERE id = ?').run(h.hold, sid);
    env.DB.sql.prepare('UPDATE creator_ledger SET available_at = 0, evidence_hold = ? WHERE ref = ?').run(h.hold.startsWith('resolved:') ? 0 : 1, sid);
    saleIds.push(sid);
  }

  // Take down g1 for fraud and hold its earnings
  env.DB.sql.prepare("UPDATE projects SET status = 'removed', takedown_category = 'fraud', takedown_at = ?, removal_refund_since = ? WHERE id = 'g1'").run(t0, t0 - 60 * DAY);
  const heldCount = await holdGameEarnings(env, 'u_maker', 'g1', 'takedown: fraud');
  assert.equal(heldCount, 4, 'all 4 sales (pending, charge pending, risk model, resolved) are overwritten');
  for (const sid of saleIds) {
    const r = env.DB.sql.prepare('SELECT risk_hold FROM purchases WHERE id = ?').get(sid);
    assert.match(r.risk_hold, /^takedown: fraud( \|\| was: .*)?$/, 'the takedown first; an earlier unresolved reason is kept after it (review 2026-12-15)');
    assert.equal(env.DB.sql.prepare('SELECT evidence_hold FROM creator_ledger WHERE ref = ?').get(sid).evidence_hold, 1);
  }
  assert.equal((await P.balanceOf(env, 'u_maker', t0)).available, 0);

  // 1) releaseModelHolds via riskAction('clear') and riskAction('answer_appeal' overturned) cannot unhold takedown sales
  env.DB.sql.exec(`INSERT INTO risk_signals (id, creator_id, code, family, strength, status, shadow, redline, episode, first_seen, last_seen) VALUES ('sig_fc', 'u_maker', 'fraud_cluster', 'FRAUD', 'strong', 'active', 0, 0, 1, 0, 0)`);
  env.DB.sql.prepare("INSERT INTO risk_signal_sales (signal_id, item, sale_id) VALUES ('sig_fc', 'game', ?)").run(saleIds[2]);
  await riskAction(env, S, 'admin', 'u_maker', { action: 'clear', signal: 'sig_fc', note: 'legitimate buyer' });
  env.DB.sql.exec("INSERT INTO risk_appeals (id, creator_id, statement, status, created_at) VALUES ('ap_1', 'u_maker', 'please review', 'open', 0)");
  await riskAction(env, S, 'admin', 'u_maker', { action: 'answer_appeal', appeal: 'ap_1', outcome: 'overturned', note: 'overturned appeal' });

  // 2) saleRisk via retrySaleRisk cannot unhold takedown sales
  await retrySaleRisk(env, 10);

  // 3) fillProcessingFees records the fee but cannot unhold takedown sales
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({
    id: 'pi_any',
    latest_charge: { outcome: { risk_level: 'normal', type: 'authorized' }, payment_method_details: { card: { fingerprint: 'fp_ok' } }, balance_transaction: { id: 'txn_ok', amount: 1000, fee: 35, net: 965, currency: 'gbp', available_on: 0 } },
  });
  try {
    assert.equal(await P.fillProcessingFees(env, 10), 4);
  } finally { globalThis.fetch = realFetch; }

  for (const sid of saleIds) {
    const r = env.DB.sql.prepare('SELECT risk_hold, processing_cents FROM purchases WHERE id = ?').get(sid);
    assert.match(r.risk_hold, /^takedown: fraud( \|\| was: .*)?$/, `${sid}: takedown hold survives clear, appeal, retrySaleRisk, and fillProcessingFees`);
    assert.equal(r.processing_cents, 35);
    assert.equal(env.DB.sql.prepare('SELECT evidence_hold FROM creator_ledger WHERE ref = ?').get(sid).evidence_hold, 1);
  }
  assert.equal((await P.balanceOf(env, 'u_maker', t0)).available, 0);

  // 4) SALE_HELD catches any paid sale inside an active non-minor takedown window even before holdSale / evidence_hold runs
  env.DB.sql.prepare("UPDATE projects SET takedown_held_at = ? WHERE id = 'g1'").run(t0);
  await sell(env, { paymentIntent: 'pi_win', providerRef: 'cs_pi_win' });
  const winId = env.DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_win'").get().id;
  env.DB.sql.prepare('UPDATE purchases SET created_at = ?, risk_hold = NULL WHERE id = ?').run(t0 - 1000, winId);
  env.DB.sql.prepare('UPDATE creator_ledger SET available_at = 0, evidence_hold = 0 WHERE ref = ?').run(winId);
  assert.equal((await P.balanceOf(env, 'u_maker', t0)).available, 0, 'SALE_HELD catches paid sale inside active takedown window');

  // A sale made AFTER takedown_at (e.g. a fixed version) is NOT caught by SALE_HELD
  await sell(env, { paymentIntent: 'pi_after', providerRef: 'cs_pi_after' });
  const afterId = env.DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_after'").get().id;
  env.DB.sql.prepare('UPDATE purchases SET created_at = ?, risk_hold = NULL WHERE id = ?').run(t0 + 1000, afterId);
  env.DB.sql.prepare('UPDATE creator_ledger SET available_at = 0, evidence_hold = 0 WHERE ref = ?').run(afterId);
  assert.equal((await P.balanceOf(env, 'u_maker', t0)).available, 850, 'sale after takedown_at is available');
});

test('PR-0A Gate 2 regression: withdrawnBySale must not let a post-payout negative adjustment reduce hold_free_pence of an already-withdrawn sale', async () => {
  const env = world(), DAY = 86400000, t0 = Date.now();
  const d1 = t0 - 20 * DAY, d2 = t0 - 15 * DAY, d10 = t0 - 10 * DAY, d11 = t0 - 5 * DAY;
  env.DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g2', 'u_maker', 'g2', 'Game 2', 'live', 1000, 0, 0)");

  // Day 1: sale p1 on g1 (850p), withdrawn in full on Day 2
  await sell(env, { paymentIntent: 'pi_d1', providerRef: 'cs_d1' });
  const p1 = env.DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_d1'").get().id;
  env.DB.sql.prepare('UPDATE purchases SET created_at = ?, risk_hold = NULL WHERE id = ?').run(d1, p1);
  env.DB.sql.prepare('UPDATE creator_ledger SET created_at = ?, available_at = ?, evidence_hold = 0 WHERE ref = ?').run(d1, d1, p1);
  env.DB.sql.prepare("INSERT INTO payouts (id, user_id, amount_pence, withholding_pence, net_pence, status, recipient_id, target_currency, requested_at, updated_at, funded_at, sent_at) VALUES ('po_d2', 'u_maker', 850, 0, 850, 'sent', 'r1', 'GBP', ?, ?, ?, ?)").run(d2, d2, d2, d2);
  env.DB.sql.prepare("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('u_maker', 'payout', -850, 'po_d2', 'Withdrawal', ?, ?, 'gbp', 'payout:po_d2')").run(d2, d2);

  // Day 10: healthy sale p2 on g2 (850p), Day 11: negative account adjustment -600p (balance = 250p)
  await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g2', ownerId: 'u_maker', title: 'Game 2', priceCents: 1000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_d10', paymentIntent: 'pi_d10' });
  const p2 = env.DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_d10'").get().id;
  env.DB.sql.prepare('UPDATE purchases SET created_at = ?, risk_hold = NULL WHERE id = ?').run(d10, p2);
  env.DB.sql.prepare('UPDATE creator_ledger SET created_at = ?, available_at = ?, evidence_hold = 0 WHERE ref = ?').run(d10, d10, p2);
  env.DB.sql.prepare("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('u_maker', 'adjustment', -600, NULL, 'Manual debit', ?, ?, 'gbp', 'adj:d11')").run(d11, d11);

  // Day 12: g1 takedown — p1 was already 100% withdrawn on Day 2, so g2's 250p must stay available
  const g1 = env.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get();
  await takedownGame(env, g1, 'fraud', 'scam', 'admin', (o, gid, why) => holdGameEarnings(env, o, gid, why), t0);
  const p1After = env.DB.sql.prepare('SELECT hold_free_pence FROM purchases WHERE id = ?').get(p1);
  assert.equal(p1After.hold_free_pence, 850, 'p1 was already 100% withdrawn before the Day 11 negative adjustment');
  assert.equal((await P.balanceOf(env, 'u_maker', t0)).available, 250, 'healthy g2 balance remains withdrawable');
});

test('PR-0A Gate 2 regression: releaseModelHolds racing holdGameEarnings in non-minor takedown must not overwrite takedown hold with resolved:', async () => {
  const env = world();
  await sell(env, { paymentIntent: 'pi_race', providerRef: 'cs_race' });
  const pid = env.DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_race'").get().id;
  env.DB.sql.prepare("UPDATE purchases SET risk_hold = 'risk model: fraud_cluster', created_at = 0 WHERE id = ?").run(pid);
  env.DB.sql.prepare('UPDATE creator_ledger SET available_at = 0, evidence_hold = 1 WHERE ref = ?').run(pid);
  env.DB.sql.exec("INSERT INTO risk_signals (id, creator_id, code, family, strength, status, shadow, redline, episode, first_seen, last_seen) VALUES ('sig_race', 'u_maker', 'fraud_cluster', 'FRAUD', 'strong', 'active', 0, 0, 1, 0, 0)");
  env.DB.sql.prepare("INSERT INTO risk_signal_sales (signal_id, item, sale_id) VALUES ('sig_race', 'game', ?)").run(pid);

  const origPrepare = env.DB.prepare.bind(env.DB);
  let injected = false;
  const racyEnv = {
    ...env,
    DB: {
      ...env.DB,
      prepare(q) {
        if (!injected && q.startsWith("UPDATE purchases SET risk_hold = 'resolved: '")) {
          injected = true;
          const t = Date.now();
          env.DB.sql.prepare("UPDATE projects SET status = 'removed', takedown_category = 'fraud', takedown_at = ?, removal_refund_since = ?, takedown_held_at = ? WHERE id = 'g1'").run(t, 0, t);
          env.DB.sql.prepare("UPDATE purchases SET risk_hold = 'takedown: fraud', hold_free_pence = 0 WHERE id = ?").run(pid);
        }
        return origPrepare(q);
      },
    },
  };

  await riskAction(racyEnv, S, 'u_admin', 'u_maker', { action: 'clear', signal: 'sig_race', note: 'legitimate' });
  const row = env.DB.sql.prepare('SELECT risk_hold FROM purchases WHERE id = ?').get(pid);
  assert.match(row.risk_hold, /^takedown:/, 'takedown hold must not be overwritten by concurrent releaseRiskHold');
  assert.equal((await P.balanceOf(env, 'u_maker')).available, 0, 'takedown sale must stay held');
});

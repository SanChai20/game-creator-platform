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
const { recordPurchase, owns } = await import('../src/earnings.ts');
const P = await import('../src/payouts.ts');
const R = await import('../src/refunds.ts');
const L = await import('../src/locks.ts');
const { mockWise, retryAfterMs } = await import('../src/wise.ts');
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

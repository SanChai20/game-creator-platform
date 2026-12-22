// The platform's commission going back (src/platform-fees.ts, docs/connect-usd.md): the commission is a payment's application
// fee, and Stripe leaves two cases to the platform: a refund the creator makes in their own Stripe dashboard, and a lost
// dispute. Both give back only what is still missing, in proportion, once, whatever order the events arrive in and however
// often. Real migrations, in-memory SQLite, Stripe stubbed with an application fee that remembers its refunds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACCT, mountApi, postEvent, withStripe, world } from './helpers/connect.mjs';

const { returnDisputeFee, returnRefundFees } = await import('../src/platform-fees.ts');
const { recordPurchase } = await import('../src/earnings.ts');
const { SETTING_DEFS } = await import('../src/settings.ts');
const S = Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v]));

/** A $10 sale with a $1 commission, paid on the creator's account. */
async function sold(o = {}) {
  const env = await world(o);
  await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'Game One', priceCents: 1000, feeCents: 100, currency: 'usd', provider: 'stripe', providerRef: 'cs_1', paymentIntent: 'pi_1', stripeAccount: ACCT });
  return env;
}
const refunded = (env, cents, by = 'stripe', status = 'succeeded') => {
  env.DB.sql.prepare("INSERT INTO stripe_refunds (id, payment_intent, purchase_id, amount, currency, status, requested_by, created_at, updated_at, stripe_account) VALUES (?, 'pi_1', NULL, ?, 'usd', ?, ?, 0, 0, ?)").run(`re_${by}_${cents}_${status}`, cents, status, by, ACCT);
};
const saleRefunded = (env, cents) => env.DB.sql.prepare("UPDATE purchases SET refunded_cents = ?1, status = CASE WHEN ?1 >= price_cents THEN 'refunded' ELSE status END WHERE payment_intent = 'pi_1'").run(cents);

/** Stripe with one application fee: the payment is read on the creator's account, the fee on the platform's own. */
function stripeWithFee(fee = { id: 'fee_1', amount: 100, amount_refunded: 0, refunds: { data: [] } }, charge = {}) {
  const keys = new Set();
  const answer = (c) => {
    if (c.path === '/v1/payment_intents/pi_1') return { id: 'pi_1', latest_charge: { application_fee: fee?.id ?? null, application_fee_amount: fee?.amount ?? null, ...charge } };
    if (fee && c.path === `/v1/application_fees/${fee.id}`) return structuredClone(fee);
    if (fee && c.path === `/v1/application_fees/${fee.id}/refunds`) {
      const amount = Number(c.params.amount);
      if (!keys.has(c.key)) {
        keys.add(c.key);
        fee.amount_refunded += amount;
        fee.refunds.data.push({ id: `fr_${keys.size}`, amount, metadata: Object.fromEntries(Object.entries(c.params).flatMap(([k, v]) => { const m = /^metadata\[(\w+)\]$/.exec(k); return m ? [[m[1], v]] : []; })) });
      }
      return { id: `fr_${keys.size}`, amount };
    }
  };
  return { fee, answer };
}
const posts = (calls) => calls.filter((c) => c.method === 'POST').map((c) => [c.path, Number(c.params.amount), c.account]);

test('a refund the creator made in their own dashboard brings the commission on that part back, and only what is missing', async () => {
  const env = await sold(), st = stripeWithFee();
  await withStripe(st.answer, async (calls) => {
    refunded(env, 300); saleRefunded(env, 300);
    assert.equal(await returnRefundFees(env, 'pi_1', ACCT), 30, '30% of the sale, 30% of the commission');
    assert.deepEqual(calls.map((c) => [c.method, c.path, c.account]), [
      ['GET', '/v1/payment_intents/pi_1', ACCT],
      ['GET', '/v1/application_fees/fee_1', null],
      ['POST', '/v1/application_fees/fee_1/refunds', null],
    ]);
    assert.equal(calls[2].params['metadata[payment]'], 'pi_1');
    assert.equal(await returnRefundFees(env, 'pi_1', ACCT), 0, 'the same event again returns nothing');
    refunded(env, 700); saleRefunded(env, 1000);
    assert.equal(await returnRefundFees(env, 'pi_1', ACCT), 70, 'the rest with the rest of the refund');
    assert.equal(await returnRefundFees(env, 'pi_1', ACCT), 0);
    assert.equal(st.fee.amount_refunded, 100, 'never more than the commission');
  });
});

test('the platform\'s own refunds took the commission along already: Stripe is not even asked', async () => {
  const env = await sold();
  refunded(env, 1000, 'u_maker'); saleRefunded(env, 1000);
  refunded(env, 400, 'stripe', 'pending'); refunded(env, 500, 'stripe', 'failed');
  await withStripe(stripeWithFee().answer, async (calls) => {
    assert.equal(await returnRefundFees(env, 'pi_1', ACCT), 0);
    assert.equal(calls.length, 0);
  });
});

test('a dashboard refund after one of the platform\'s own counts what that one already brought back', async () => {
  const env = await sold(), st = stripeWithFee({ id: 'fee_1', amount: 100, amount_refunded: 30, refunds: { data: [] } });
  refunded(env, 300, 'u_maker'); refunded(env, 200); saleRefunded(env, 500);
  await withStripe(st.answer, async (calls) => {
    assert.equal(await returnRefundFees(env, 'pi_1', ACCT), 20);
    assert.deepEqual(posts(calls), [['/v1/application_fees/fee_1/refunds', 20, null]]);
  });
});

test('a small share is rounded down, so a creator\'s partial refunds never return more than the sale\'s part', async () => {
  const env = await sold(), st = stripeWithFee({ id: 'fee_1', amount: 55, amount_refunded: 0, refunds: { data: [] } });
  refunded(env, 333); saleRefunded(env, 333);
  await withStripe(st.answer, async () => {
    assert.equal(await returnRefundFees(env, 'pi_1', ACCT), 18, '33.3% of 55 cents is 18.3');
  });
  // a refund so small that nothing of the commission belongs to it asks for no refund of nothing
  const tiny = await sold(), one = stripeWithFee({ id: 'fee_1', amount: 55, amount_refunded: 0, refunds: { data: [] } });
  refunded(tiny, 10); saleRefunded(tiny, 10);
  await withStripe(one.answer, async (calls) => { assert.equal(await returnRefundFees(tiny, 'pi_1', ACCT), 0); assert.deepEqual(posts(calls), []); });
});

test('a commission Stripe has not booked yet is waited for; a payment without one has nothing to return', async () => {
  const env = await sold();
  refunded(env, 1000); saleRefunded(env, 1000);
  await withStripe(stripeWithFee(null, { application_fee_amount: 100 }).answer, async () => {
    await assert.rejects(returnRefundFees(env, 'pi_1', ACCT), (e) => e.code === 'stripe_unknown' && !/stripe/i.test(e.message), 'the event is tried again later');
  });
  await withStripe(stripeWithFee(null).answer, async (calls) => {
    assert.equal(await returnRefundFees(env, 'pi_1', ACCT), 0);
    assert.deepEqual(posts(calls), []);
  });
});

test('a payment given back at checkout, then refunded once more by hand, returns its commission in full', async () => {
  const env = await sold();
  env.DB.sql.exec("DELETE FROM purchases; INSERT INTO payments (id, user_id, kind, amount_cents, currency, provider, provider_ref, status, created_at, payment_intent, stripe_account) VALUES ('pay_1', 'u_buyer', 'give_back', 1000, 'usd', 'stripe', 'cs_1', 'refunded', 0, 'pi_1', 'acct_maker')");
  refunded(env, 1000);
  await withStripe(stripeWithFee().answer, async () => { assert.equal(await returnRefundFees(env, 'pi_1', ACCT), 100); });
});

test('a lost dispute brings back the commission on the part that was lost, once per dispute', async () => {
  const env = await sold(), st = stripeWithFee();
  const lost = (share) => ({ item: 'game', id: 'pur_1', stripe_account: ACCT, share });
  await withStripe(st.answer, async (calls) => {
    assert.equal(await returnDisputeFee(env, { id: 'dp_1', payment_intent: 'pi_1' }, lost(0.4), ACCT), 40);
    assert.equal(calls.at(-1).key, 'dispute-fee:dp_1');
    assert.equal(calls.at(-1).params['metadata[dispute]'], 'dp_1');
    assert.equal(await returnDisputeFee(env, { id: 'dp_1', payment_intent: 'pi_1' }, lost(0.4), ACCT), 0, 'reported again: the fee refund names the dispute');
    assert.equal(await returnDisputeFee(env, { id: 'dp_2', payment_intent: { id: 'pi_1' } }, lost(1), ACCT), 60, 'the rest of it with a second one');
    assert.equal(st.fee.amount_refunded, 100);
    assert.equal(await returnDisputeFee(env, { id: 'dp_3', payment_intent: 'pi_1' }, lost(1), ACCT), 0, 'nothing is left');
    assert.equal(await returnDisputeFee(env, { id: 'dp_4', payment_intent: null }, lost(1), ACCT), 0);
  });
});

// ---- through the events ------------------------------------------------------------------------------------------------

const SECRET = 'whsec_connect_fees';
/** Adds the objects the event handler reads back to the stub. */
const withObjects = (st, objects) => (c) => st.answer(c) ?? objects[`${c.method} ${c.path}`]?.(c);

test('events: a refund made in the creator\'s dashboard ends the sale and returns the commission, however often it is reported', async () => {
  const env = await sold({ STRIPE_CONNECT_WEBHOOK_SECRET: SECRET }), st = stripeWithFee(), call = await mountApi(env, null, { site: 'play' });
  const refund = { id: 're_dash', object: 'refund', status: 'succeeded', amount: 1000, currency: 'usd', payment_intent: 'pi_1' };
  await withStripe(withObjects(st, { 'GET /v1/refunds': () => ({ data: [refund] }) }), async (calls) => {
    const refundedEvent = { id: 'evt_1', type: 'charge.refunded', account: ACCT, data: { object: { object: 'charge', id: 'ch_1', payment_intent: 'pi_1', amount: 1000, amount_refunded: 1000, currency: 'usd' } } };
    assert.equal((await postEvent(call, SECRET, refundedEvent)).status, 200);
    const sale = env.DB.sql.prepare("SELECT status, refunded_cents FROM purchases WHERE payment_intent = 'pi_1'").get();
    assert.deepEqual({ ...sale }, { status: 'refunded', refunded_cents: 1000 });
    assert.equal(env.DB.sql.prepare("SELECT requested_by FROM stripe_refunds WHERE id = 're_dash'").get().requested_by, 'stripe');
    assert.equal(st.fee.amount_refunded, 100);
    await postEvent(call, SECRET, { id: 'evt_2', type: 'refund.updated', account: ACCT, data: { object: refund } });
    assert.deepEqual((await postEvent(call, SECRET, refundedEvent)).body, { received: true, duplicate: true });
    assert.equal(posts(calls).length, 1);
    assert.ok(calls.filter((c) => /refunds$|payment_intents/.test(c.path) && c.method === 'GET').every((c) => c.account === ACCT));
  });
});

test('events: a lost dispute ends the sale and returns the commission once; a won one returns nothing', async () => {
  const env = await sold({ STRIPE_CONNECT_WEBHOOK_SECRET: SECRET }), st = stripeWithFee(), call = await mountApi(env, null, { site: 'play' });
  const dispute = { id: 'dp_1', object: 'dispute', status: 'needs_response', amount: 1000, currency: 'usd', payment_intent: 'pi_1', balance_transactions: [{ amount: -1000 }] };
  const event = (id, type) => ({ id, type, account: ACCT, data: { object: { id: 'dp_1', object: 'dispute', payment_intent: 'pi_1' } } });
  await withStripe(withObjects(st, { 'GET /v1/disputes/dp_1': () => dispute }), async (calls) => {
    await postEvent(call, SECRET, event('evt_1', 'charge.dispute.created'));
    assert.deepEqual(posts(calls), [], 'nothing goes back while the bank decides');
    dispute.status = 'lost';
    await postEvent(call, SECRET, event('evt_2', 'charge.dispute.closed'));
    await postEvent(call, SECRET, event('evt_3', 'charge.dispute.updated'));
    assert.deepEqual(posts(calls), [['/v1/application_fees/fee_1/refunds', 100, null]]);
    assert.equal(env.DB.sql.prepare("SELECT status FROM purchases WHERE payment_intent = 'pi_1'").get().status, 'dispute_lost');
  });
  const other = await sold({ STRIPE_CONNECT_WEBHOOK_SECRET: SECRET }), won = stripeWithFee(), callWon = await mountApi(other, null, { site: 'play' });
  const d = { ...dispute, status: 'needs_response' };
  await withStripe(withObjects(won, { 'GET /v1/disputes/dp_1': () => d }), async (calls) => {
    await postEvent(callWon, SECRET, event('evt_1', 'charge.dispute.created'));
    d.status = 'won';
    await postEvent(callWon, SECRET, event('evt_2', 'charge.dispute.closed'));
    assert.deepEqual(posts(calls), []);
    assert.equal(other.DB.sql.prepare("SELECT status FROM purchases WHERE payment_intent = 'pi_1'").get().status, 'paid');
  });
});

test('events: the commission refund failing keeps the event, so it is tried again', async () => {
  const env = await sold({ STRIPE_CONNECT_WEBHOOK_SECRET: SECRET }), st = stripeWithFee(), call = await mountApi(env, null, { site: 'play' });
  const dispute = { id: 'dp_1', status: 'lost', amount: 1000, currency: 'usd', payment_intent: 'pi_1', balance_transactions: [{ amount: -1000 }] };
  let down = true;
  const answer = (c) => c.method === 'POST' && down ? new Response('{}', { status: 503, headers: { 'stripe-should-retry': 'false' } }) : st.answer(c) ?? (c.path === '/v1/disputes/dp_1' ? dispute : c.path === '/v1/events/evt_1' ? { id: 'evt_1', type: 'charge.dispute.closed', data: { object: { id: 'dp_1', object: 'dispute', payment_intent: 'pi_1' } } } : undefined);
  await withStripe(answer, async () => {
    await postEvent(call, SECRET, { id: 'evt_1', type: 'charge.dispute.closed', account: ACCT, data: { object: { id: 'dp_1', object: 'dispute', payment_intent: 'pi_1' } } });
    const row = () => env.DB.sql.prepare("SELECT processed_at, attempts, stripe_account FROM stripe_events WHERE id = 'evt_1'").get();
    assert.deepEqual({ ...row() }, { processed_at: null, attempts: 0, stripe_account: ACCT });
    assert.equal(env.DB.sql.prepare("SELECT status FROM purchases WHERE payment_intent = 'pi_1'").get().status, 'dispute_lost', 'the sale is settled already');
    down = false;
    env.DB.sql.exec('UPDATE stripe_events SET received_at = 0');
    const { retryStripeEvents } = await import('../src/services/orders.ts');
    assert.equal(await retryStripeEvents(env), 1);
    assert.ok(row().processed_at);
    assert.equal(st.fee.amount_refunded, 100);
  });
});

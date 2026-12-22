// Fixes from the 2026-12-12 payments review (/mnt/project-files/payments-review-2026-12-12/fix-list.md), on Stripe direct
// charges: a refund while an inquiry is open ends the sale once and a later close never brings it back (S1); every dispute
// status is handled, including prevented, a late win and a second dispute, and a lost one names the part that was lost, so
// the platform's commission on it goes back once (S2); a checkout paid at another amount than its order is recorded and
// an admin is told (S4); an event that keeps failing never blocks the others (N1, F4, F5); refunds that arrive out of order
// (R14); full and partial disputes in the buyer's own currency (PR-0A); checkouts that must not become a sale, fraud
// refunds without an answer and the inbox (2026-12-19). Real migrations, in-memory SQLite, Stripe stubbed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';
import { readApiSources } from './helpers/read-api-sources.mjs';

register('./ts-hook.mjs', import.meta.url);
const E = await import('../src/earnings.ts');
const { settleStripeRefunds } = await import('../src/refunds.ts');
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
const S = { ...DEFAULTS, refund_window_hours: 0 };

async function sale() {
  const DB = d1();
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_maker', 'm@x.test', 'Maker', '', 'user', 'active', 0), ('u_buyer', 'b@buyer.test', 'Buyer', '', 'user', 'active', 0)");
  DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'G', 'live', 1000, 0, 0)");
  const env = { DB };
  await E.recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 1000, currency: 'usd', provider: 'stripe', providerRef: 'cs_1', paymentIntent: 'pi_1', stripeAccount: 'acct_maker' });
  return env;
}
const row = (env) => env.DB.sql.prepare("SELECT * FROM purchases WHERE payment_intent = 'pi_1'").get();
const sales = (env) => env.DB.sql.prepare("SELECT sales FROM projects WHERE id = 'g1'").get().sales;
const dispute = (status, o = {}) => ({ id: 'dp_1', status, amount: 1000, currency: 'usd', payment_intent: 'pi_1', balance_transactions: [], ...o });
const withdrawn = [{ amount: -1000 }];
/** applyDispute with the losses it reported (each one gives the platform's commission on that part back). */
async function disputed(env, d) { const lost = []; return { out: await E.applyDispute(env, d, async (l) => { lost.push(l); }), lost }; }

// ---- S1: refunds while a dispute or inquiry is open ---------------------------------------------------------------

test('S1: an inquiry, then a full refund, then the inquiry closes: the sale stays refunded and nothing comes back', async () => {
  const env = await sale();
  assert.equal(await E.applyDispute(env, dispute('warning_needs_response')), 'opened');
  assert.equal(await E.owns(env, 'u_buyer', 'g1'), true, 'the buyer keeps the game while it is open');
  assert.equal(await E.refundPurchase(env, { paymentIntent: 'pi_1' }), true, 'an inquiry stays refundable; the refund ends the sale');
  assert.equal(row(env).status, 'refunded');
  assert.equal(row(env).dispute_open_at, null);
  assert.equal(await E.owns(env, 'u_buyer', 'g1'), false, 'access ends');
  assert.equal(sales(env), 0);
  assert.equal(await E.applyDispute(env, dispute('warning_closed')), 'none', 'closing the inquiry gives nothing back');
  assert.equal(row(env).status, 'refunded');
  assert.equal(row(env).dispute_outcome, 'won', 'its outcome is noted');
  assert.equal(sales(env), 0);
  assert.equal(await E.owns(env, 'u_buyer', 'g1'), false);
});

test('S1: an inquiry, a partial refund, then the inquiry closes: the sale counts again, less the refunded part', async () => {
  const env = await sale();
  await E.applyDispute(env, dispute('warning_needs_response'));
  assert.equal(await E.partialRefund(env, 'pi_1', 300), true);
  assert.equal(row(env).refunded_cents, 300);
  assert.equal(await E.applyDispute(env, dispute('warning_closed')), 'won');
  assert.deepEqual([row(env).status, row(env).refunded_cents, row(env).dispute_open_at], ['paid', 300, null]);
  assert.equal(await E.owns(env, 'u_buyer', 'g1'), true);
  assert.equal(await E.partialRefund(env, 'pi_1', 300), false, 'a replay of the same refund changes nothing');
  assert.equal(row(env).refunded_cents, 300);
});

test('S1: a partial refund, then a lost dispute over the rest: the whole rest is lost, reported once', async () => {
  const env = await sale();
  await E.partialRefund(env, 'pi_1', 300);
  const rest = { amount: 700, balance_transactions: [{ amount: -700 }] };
  assert.deepEqual(await disputed(env, dispute('needs_response', rest)), { out: 'opened', lost: [] });
  const r = await disputed(env, dispute('lost', rest));
  assert.equal(r.out, 'lost');
  assert.deepEqual(r.lost, [{ item: 'game', id: row(env).id, stripe_account: 'acct_maker', share: 1 }]);
  assert.equal(row(env).status, 'dispute_lost');
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM purchases WHERE provider = 'chargeback_kept'").get().n, 0);
  assert.equal(await E.owns(env, 'u_buyer', 'g1'), false);
  assert.equal(sales(env), 0);
});

test('S1: an inquiry, a partial refund, then a lost dispute: the sale ends once', async () => {
  const env = await sale();
  await E.applyDispute(env, dispute('warning_needs_response'));
  await E.partialRefund(env, 'pi_1', 300);
  const r = await disputed(env, dispute('lost', { balance_transactions: withdrawn }));
  assert.equal(r.out, 'lost');
  assert.equal(r.lost[0].share, 1);
  assert.equal(row(env).status, 'dispute_lost');
  assert.equal(sales(env), 0);
});

test('S1: a refund that ended a disputed sale and then failed opens the dispute mark again', async () => {
  const env = await sale();
  await E.applyDispute(env, dispute('warning_needs_response'));
  await E.refundPurchase(env, { paymentIntent: 'pi_1' });
  assert.equal(await E.restoreRefund(env, row(env).id), true);
  assert.equal(row(env).status, 'paid');
  assert.ok(row(env).dispute_open_at, 'marked again by the dispute');
  assert.equal(sales(env), 1);
  assert.equal(await E.applyDispute(env, dispute('warning_closed')), 'won');
  assert.equal(row(env).dispute_open_at, null);
});

test('S1: settling Stripe refunds on a disputed sale goes through the same rules', async () => {
  const env = await sale();
  await E.applyDispute(env, dispute('warning_needs_response'));
  env.DB.sql.exec("INSERT INTO stripe_refunds (id, payment_intent, purchase_id, amount, currency, status, requested_by, created_at, updated_at) VALUES ('re_1', 'pi_1', NULL, 1000, 'usd', 'succeeded', 'stripe', 0, 0)");
  assert.equal(await settleStripeRefunds(env, 'pi_1'), 'refunded');
  assert.equal(row(env).status, 'refunded');
  assert.equal(await E.owns(env, 'u_buyer', 'g1'), false);
});

test('daily check: a partial refund that failed while a dispute was open leaves nothing refunded when the dispute is won', async () => {
  const env = await sale();
  assert.equal(await E.partialRefund(env, 'pi_1', 300), true);
  await E.applyDispute(env, dispute('warning_needs_response', { amount: 700 }));
  // the earlier partial refund fails while the dispute is open: nothing of it reached the buyer
  await E.partialRefund(env, 'pi_1', 0);
  assert.equal(row(env).refunded_cents, 0);
  assert.equal(await E.applyDispute(env, dispute('warning_closed', { amount: 700 })), 'won');
  assert.deepEqual([row(env).status, row(env).refunded_cents], ['paid', 0]);
  assert.equal(await E.applyDispute(env, dispute('warning_closed', { amount: 700 })), 'none', 'once');
});

// ---- S2: every dispute status --------------------------------------------------------------------------------------

test('S2: prevented with no money taken takes the mark off; prevented with money taken ends the sale', async () => {
  let env = await sale();
  await E.applyDispute(env, dispute('needs_response'));
  assert.equal(await E.applyDispute(env, dispute('prevented')), 'won');
  assert.equal(row(env).dispute_open_at, null);
  env = await sale();
  await E.applyDispute(env, dispute('needs_response', { balance_transactions: withdrawn }));
  const r = await disputed(env, dispute('prevented', { balance_transactions: withdrawn }));
  assert.deepEqual([r.out, r.lost.length], ['lost', 1]);
  assert.equal(row(env).status, 'dispute_lost');
});

test('S2: a late win after a loss makes the sale count again, once', async () => {
  const env = await sale();
  await E.applyDispute(env, dispute('needs_response', { balance_transactions: withdrawn }));
  await E.applyDispute(env, dispute('lost', { balance_transactions: withdrawn }));
  assert.equal(await E.applyDispute(env, dispute('appeal_under_review', { balance_transactions: withdrawn })), 'dispute_lost', 'an appeal changes nothing until decided');
  const won = dispute('won', { balance_transactions: [...withdrawn, { amount: 1000 }] });
  assert.equal(await E.applyDispute(env, won), 'won');
  assert.equal(await E.applyDispute(env, won), 'none');
  assert.equal(row(env).status, 'paid');
  assert.equal(await E.owns(env, 'u_buyer', 'g1'), true);
  assert.equal(sales(env), 1);
});

test('S2: a dispute first seen closed as lost is marked, then lost (a missed created event); a replay reports the same loss', async () => {
  const env = await sale(), d = dispute('lost', { balance_transactions: withdrawn });
  const first = await disputed(env, d);
  assert.deepEqual([first.out, first.lost.length], ['lost', 1]);
  assert.equal(row(env).dispute_ref, 'dp_1');
  // the Worker may have stopped before the commission went back: the same loss is reported again, and the caller's
  // return of the commission is once per dispute (tests/platform-fees.mjs)
  const again = await disputed(env, d);
  assert.deepEqual([again.out, again.lost], ['lost', first.lost]);
  assert.equal(sales(env), 0, 'the sale came off the count once');
});

test('S2: a second dispute while one is open changes nothing and is reported', async () => {
  const env = await sale();
  await E.applyDispute(env, dispute('needs_response'));
  assert.equal(await E.applyDispute(env, dispute('needs_response', { id: 'dp_2' })), 'second_dispute');
  assert.equal(await E.applyDispute(env, dispute('won', { id: 'dp_2' })), 'second_dispute');
  assert.equal(row(env).dispute_ref, 'dp_1');
  assert.ok(row(env).dispute_open_at);
});

test('S2: a partial dispute records its amount; losing it keeps a no-charge copy and reports only that part', async () => {
  const env = await sale();
  assert.equal(await E.applyDispute(env, dispute('needs_response', { amount: 400 })), 'opened');
  assert.equal(row(env).dispute_amount, 400);
  const r = await disputed(env, dispute('lost', { amount: 400, balance_transactions: [{ amount: -400 }] }));
  assert.deepEqual([r.out, r.lost.map((x) => x.share)], ['lost', [0.4]]);
  assert.equal(row(env).status, 'dispute_lost');
  assert.equal(await E.owns(env, 'u_buyer', 'g1'), true, 'the buyer keeps the game (sanchai, 2026-12-14)');
  assert.deepEqual({ ...env.DB.sql.prepare("SELECT price_cents, net_cents, status FROM purchases WHERE provider = 'chargeback_kept'").get() }, { price_cents: 0, net_cents: 0, status: 'paid' });
});

test('N7: a prevented dispute follows its case type: block takes the mark off, resolution ends the sale', async () => {
  const a = await sale();
  await E.applyDispute(a, dispute('needs_response', { balance_transactions: withdrawn }));
  assert.equal(await E.applyDispute(a, dispute('prevented', { balance_transactions: withdrawn, payment_method_details: { card: { case_type: 'block' } } })), 'won');
  const b = await sale();
  await E.applyDispute(b, dispute('needs_response'));
  assert.equal(await E.applyDispute(b, dispute('prevented', { payment_method_details: { card: { case_type: 'resolution' } } })), 'lost');
});

// ---- S4: the paid amount is checked against the order -------------------------------------------------------------

test('S4: a checkout paid at another amount than its order is recorded as paid, and an admin is told', async () => {
  const env = await sale();
  Object.assign(env, { DEV_MAIL: '1', DEPLOY_DRIVER: 'local' });
  env.DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_admin', 'a@hc.test', 'Admin', '', 'admin', 'active', 0)");
  const base = devOutbox.length;
  await E.recordPurchase(env, S, { userId: 'u_other', projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 700, currency: 'usd', provider: 'stripe', providerRef: 'cs_2', paymentIntent: 'pi_2', stripeAccount: 'acct_maker', amountMismatch: 'checkout amount 700 differs from order o_1 (1000)' });
  assert.deepEqual({ ...env.DB.sql.prepare("SELECT status, price_cents FROM purchases WHERE payment_intent = 'pi_2'").get() }, { status: 'paid', price_cents: 700 });
  assert.equal(devOutbox.slice(base).some((m) => /another amount than its order/i.test(m.subject + m.text)), true);
});

// ---- the event inbox ------------------------------------------------------------------------------------------------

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

test('an event of a creator\'s sale is read back from that creator\'s account, and its account is put back on it', async () => {
  const { retryInbox } = await import('../src/stripe-inbox.ts');
  const env = await sale();
  Object.assign(env, { STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_API_BASE: 'https://stripe.test' });
  env.DB.sql.exec("INSERT INTO stripe_events (id, type, received_at, stripe_account) VALUES ('evt_sale', 'charge.refunded', 0, 'acct_maker'), ('evt_own', 'charge.refunded', 1, NULL)");
  const seen = [], got = [], real = globalThis.fetch;
  globalThis.fetch = async (url, init) => { seen.push([String(url).split('/').pop(), init.headers['stripe-account']]); return Response.json({ id: String(url).split('/').pop(), type: 'charge.refunded', data: { object: {} } }); };
  try { await retryInbox(env, async (env, ev) => { got.push([ev.id, ev.account]); await env.DB.prepare('UPDATE stripe_events SET processed_at = 1 WHERE id = ?').bind(ev.id).run(); }); }
  finally { globalThis.fetch = real; }
  assert.deepEqual(seen, [['evt_sale', 'acct_maker'], ['evt_own', undefined]]);
  assert.deepEqual(got, [['evt_sale', 'acct_maker'], ['evt_own', undefined]]);
});

// ---- audit R14 re-review (54b6312): refunds out of order and at the same time ---------------------------------------

test('R14: succeeded and failed for one refund at the same time end as failed, and the sale has nothing refunded', async () => {
  const { recordStripeRefund, settleStripeRefunds: settle } = await import('../src/refunds.ts');
  const env = await sale();
  await recordStripeRefund(env, { id: 're_c', status: 'pending', amount: 400, currency: 'usd', payment_intent: 'pi_1' });
  // the failed event reads 'pending'; before its guarded write lands, the succeeded event moves the refund on
  const prep = env.DB.prepare;
  let once = true;
  const racy = { ...env, DB: { ...env.DB, prepare: (q) => {
    if (once && q.startsWith('UPDATE stripe_refunds SET status')) { once = false; env.DB.sql.exec("UPDATE stripe_refunds SET status = 'succeeded' WHERE id = 're_c'"); }
    return prep(q);
  } } };
  await recordStripeRefund(racy, { id: 're_c', status: 'failed', amount: 400, currency: 'usd', payment_intent: 'pi_1' });
  assert.equal(env.DB.sql.prepare("SELECT status FROM stripe_refunds WHERE id = 're_c'").get().status, 'failed', 'failed ranks after succeeded');
  await settle(env, 'pi_1');
  assert.deepEqual([row(env).status, row(env).refunded_cents], ['paid', 0]);
});

test('R14: $4 and $6 succeed (a full refund) and then both fail: the sale is paid again with nothing refunded', async () => {
  const { recordStripeRefund, settleStripeRefunds: settle } = await import('../src/refunds.ts');
  const env = await sale();
  await recordStripeRefund(env, { id: 're_a', status: 'succeeded', amount: 400, currency: 'usd', payment_intent: 'pi_1' });
  await settle(env, 'pi_1');
  assert.equal(row(env).refunded_cents, 400);
  await recordStripeRefund(env, { id: 're_b', status: 'succeeded', amount: 600, currency: 'usd', payment_intent: 'pi_1' });
  await settle(env, 'pi_1');
  assert.equal(row(env).status, 'refunded');
  await recordStripeRefund(env, { id: 're_a', status: 'failed', amount: 400, currency: 'usd', payment_intent: 'pi_1' });
  await recordStripeRefund(env, { id: 're_b', status: 'failed', amount: 600, currency: 'usd', payment_intent: 'pi_1' });
  assert.equal(await settle(env, 'pi_1'), 'restored');
  assert.equal(row(env).status, 'paid'); assert.equal(row(env).refunded_cents, 0, 'not the old 400 cents');
  assert.equal(sales(env), 1);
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
  assert.match(fn, /recordSession\(env, session, account\)/);
  assert.match(fn, /SELECT 1 FROM stripe_refunds WHERE payment_intent = \?/);
  assert.match(fn, /settleStripeRefunds\(env, pi\)/);
  assert.match(fn, /followLicenseRefunds\(\s*env,\s*pay,\s*pi/);
});

// ---- PR-0A: disputes in the buyer's own currency (Adaptive Pricing) ----------------------------------------------------

async function eurSale(priceCents = 1999, eurAmount = 1849) {
  const DB = d1();
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_maker', 'm@x.test', 'Maker', '', 'user', 'active', 0), ('u_buyer', 'b@buyer.test', 'Buyer', '', 'user', 'active', 0), ('u_admin', 'a@hc.test', 'Admin', '', 'admin', 'active', 0)");
  DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'G', 'live', 1999, 0, 0)");
  const env = { DB, DEV_MAIL: '1', DEPLOY_DRIVER: 'local' };
  await E.recordPurchase(env, S, {
    userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'G',
    priceCents, currency: 'usd', provider: 'stripe', providerRef: 'cs_eur', paymentIntent: 'pi_eur', stripeAccount: 'acct_maker',
    presentment: { currency: 'EUR', amount: eurAmount },
  });
  return env;
}
const rowByPi = (env, pi) => env.DB.sql.prepare('SELECT * FROM purchases WHERE payment_intent = ?').get(pi);
const kept = (env) => env.DB.sql.prepare("SELECT COUNT(*) AS n FROM purchases WHERE provider = 'chargeback_kept'").get().n;
const partialAlert = (from) => devOutbox.slice(from).some((m) => /partial chargeback/i.test(m.subject + m.text));

test('PR-0A: a full dispute in euros ($19.99 paid as EUR 18.49) is a full loss: no no-charge copy, access ends', async () => {
  const env = await eurSale(), base = devOutbox.length;
  const d = { id: 'dp_eur1', amount: 1849, currency: 'eur', payment_intent: 'pi_eur', balance_transactions: [{ id: 'txn_w1', amount: -1959, currency: 'usd' }] };
  assert.equal(await E.applyDispute(env, { ...d, status: 'needs_response' }), 'opened');
  const r = await disputed(env, { ...d, status: 'lost' });
  assert.deepEqual([r.out, r.lost.map((x) => x.share)], ['lost', [1]]);
  assert.equal(rowByPi(env, 'pi_eur').status, 'dispute_lost');
  assert.equal(kept(env), 0);
  assert.equal(await E.owns(env, 'u_buyer', 'g1'), false, 'the buyer loses access');
  assert.equal(partialAlert(base), false);
});

test('PR-0A: after a partial refund, a dispute over the rest in euros is a full loss of the rest; a smaller one is a partial loss', async () => {
  const env = await eurSale(), base = devOutbox.length;
  assert.equal(await E.partialRefund(env, 'pi_eur', 500), true);
  // $14.99 of $19.99 is left: EUR 18.49 * 1499 / 1999 = EUR 13.86
  const d = { id: 'dp_eur3', amount: 1386, currency: 'eur', payment_intent: 'pi_eur', balance_transactions: [{ id: 'txn_w3', amount: -1468, currency: 'usd' }] };
  assert.equal(await E.applyDispute(env, { ...d, status: 'needs_response' }), 'opened');
  assert.deepEqual((await disputed(env, { ...d, status: 'lost' })).lost.map((x) => x.share), [1]);
  assert.equal(kept(env), 0);
  assert.equal(await E.owns(env, 'u_buyer', 'g1'), false);
  assert.equal(partialAlert(base), false);
  // a true partial dispute (EUR 10.00 of EUR 18.49): the buyer keeps the game and an admin is told
  const env2 = await eurSale(), base2 = devOutbox.length;
  const part = { id: 'dp_eur_part', amount: 1000, currency: 'eur', payment_intent: 'pi_eur', balance_transactions: [] };
  assert.equal(await E.applyDispute(env2, { ...part, status: 'needs_response' }), 'opened');
  const r = await disputed(env2, { ...part, status: 'lost' });
  assert.ok(Math.abs(r.lost[0].share - 1000 / 1849) < 1e-9);
  assert.equal(kept(env2), 1);
  assert.equal(await E.owns(env2, 'u_buyer', 'g1'), true);
  assert.equal(partialAlert(base2), true);
});

test('PR-0A Gate 2 regression: a full dispute over what a partial refund left, in a currency without decimals too, keeps no copy and is not taken for a partial one', async () => {
  for (const c of [{ cur: 'JPY', amt: 1555, refund: 9 }, { cur: 'CAD', amt: 1350, refund: 6 }]) {
    const DB = d1();
    DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_maker', 'm@x.test', 'Maker', '', 'user', 'active', 0), ('u_buyer', 'b@buyer.test', 'Buyer', '', 'user', 'active', 0), ('u_admin', 'a@hc.test', 'Admin', '', 'admin', 'active', 0)");
    DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'G', 'live', 1000, 0, 0)");
    const env = { DB, DEV_MAIL: '1', DEPLOY_DRIVER: 'local' }, pi = `pi_${c.cur}`;
    await E.recordPurchase(env, S, {
      userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'G',
      priceCents: 1000, currency: 'usd', provider: 'stripe', providerRef: `cs_${c.cur}`, paymentIntent: pi, stripeAccount: 'acct_maker',
      presentment: { currency: c.cur, amount: c.amt },
    });
    DB.sql.prepare("INSERT INTO stripe_refunds (id, payment_intent, purchase_id, amount, currency, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'succeeded', 1, 1)")
      .run(`re_${c.cur}`, pi, rowByPi(env, pi).id, c.refund, c.cur.toLowerCase());
    await settleStripeRefunds(env, pi);
    const base = devOutbox.length, d = { id: `dp_${c.cur}`, amount: c.amt - c.refund, currency: c.cur.toLowerCase(), payment_intent: pi, balance_transactions: [] };
    await E.applyDispute(env, { ...d, status: 'needs_response' });
    const r = await disputed(env, { ...d, status: 'lost' });
    assert.deepEqual(r.lost.map((x) => x.share), [1], c.cur);
    assert.equal(partialAlert(base), false, `${c.cur}: no partial alert`);
    assert.equal(kept(env), 0, `${c.cur}: no no-charge copy`);
    assert.equal(await E.owns(env, 'u_buyer', 'g1'), false, `${c.cur}: the buyer loses access`);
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

    // 1) Full lifecycle via applyDispute: open -> lost -> late won
    const wd = [{ id: 'txn_wd_long', amount: -1000, currency: 'usd' }];
    const reinst = [{ id: 'txn_reinst_long', amount: 1000, currency: 'usd' }];
    assert.equal(await E.applyDispute(env, dispute('needs_response', { id: dref, balance_transactions: wd })), 'opened');
    assert.equal(await E.applyDispute(env, dispute('lost', { id: dref, balance_transactions: wd })), 'lost');
    assert.equal(row(env).status, 'dispute_lost');
    assert.equal(await E.applyDispute(env, dispute('won', { id: dref, balance_transactions: [...wd, ...reinst] })), 'won');
    assert.equal(row(env).status, 'paid');

    // 2) Direct disputePurchase -> disputeLost -> disputeWon
    const env2 = await sale();
    enforceD1LikeLimit(env2.DB);
    assert.equal(await E.disputePurchase(env2, 'pi_1', dref), true);
    assert.equal((await E.disputeLost(env2, 'pi_1', dref, 'usd', 1000)).share, 1);
    assert.equal(row(env2).status, 'dispute_lost');
    assert.equal(await E.disputeWon(env2, 'pi_1', dref), true);
    assert.equal(row(env2).status, 'paid');
  }

  // no LIKE pattern on an id in earnings.ts, mcp/tools.ts and routes/api.ts
  assert.doesNotMatch(readFileSync(new URL('../src/earnings.ts', import.meta.url), 'utf8'), /\bLIKE\b/);
  for (const rel of ['../src/mcp/tools.ts', 'api']) {
    const fileSrc = rel === 'api' ? readApiSources() : readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.doesNotMatch(fileSrc, /listing_i18n\s+LIKE\b/i);
    assert.match(fileSrc, /instr\(listing_i18n,\s*\?\)\s*>\s*0/);
  }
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
  return { DB, STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_API_BASE: 'https://stripe.invalid' };
}
function order19(env, id, kind, o = {}) {
  env.DB.sql.prepare(`INSERT INTO orders (id, user_id, kind, project_id, beneficiary_id, owner_id, currency, list_cents, amount_cents, commission_bps, fee_policy, platform_cents, creator_cents, stripe_account, status, created_at)
    VALUES (?, 'u_buyer', ?, 'g1', ?, 'u_maker', 'usd', 1000, 1000, 1000, 'connect-1', 100, 900, 'acct_maker', ?, 0)`).run(id, kind, o.beneficiary || 'u_buyer', o.status || 'open');
}
const checkout19 = (id, pi, meta, country = 'GB') => ({ id, payment_status: 'paid', status: 'complete', payment_intent: pi, currency: 'usd', amount_total: 1000, customer_details: { address: { country } }, metadata: meta });
/** Stripe stub: refunds succeed in full; every call is kept with its idempotency key. */
async function stripe19(fn, other = () => Response.json({})) {
  const calls = [], real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    calls.push({ u, method: init?.method, key: init?.headers?.['idempotency-key'], account: init?.headers?.['stripe-account'], fee: /refund_application_fee=true/.test(String(init?.body || '')) });
    if (u.includes('/v1/refunds') && init?.method === 'POST') {
      const b = new URLSearchParams(String(init.body || ''));
      return Response.json({ id: 're_' + calls.length, status: 'succeeded', amount: Number(b.get('amount') || 1000), currency: 'usd', payment_intent: b.get('payment_intent') });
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
    assert.equal(await O.applySession(env, s, 'acct_maker', false), 'unavailable_refunded');
    assert.equal(await O.applySession(env, s, 'acct_maker', false), 'unavailable_refunded', 'a replay answers the same');
    assert.equal(refundCalls(calls).length, 1, 'refunded once');
    assert.deepEqual([refundCalls(calls)[0].key, refundCalls(calls)[0].account, refundCalls(calls)[0].fee], ['blocked:cs_g:0', 'acct_maker', true], 'from the creator\'s account, with the commission given back');
  });
  assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM purchases').get().n, 0, 'nothing delivered');
  assert.equal(env.DB.sql.prepare("SELECT status FROM orders WHERE id = 'ord_g'").get().status, 'blocked_seller');
  assert.equal(env.DB.sql.prepare("SELECT status FROM payments WHERE kind = 'give_back' AND provider_ref = 'cs_g'").get().status, 'refunded', 'the give-back is recorded and settled');
});

test('2026-12-19: a prohibited billing place is refunded when the order expired', async () => {
  const env = shop();
  order19(env, 'ord_x', 'game', { status: 'expired' });
  await stripe19(async (calls) => {
    assert.equal(await O.applySession(env, checkout19('cs_x', 'pi_x', { kind: 'game', user_id: 'u_buyer', project_id: 'g1', order_id: 'ord_x' }, 'IR'), 'acct_maker', false), 'blocked_refunded');
    assert.equal(refundCalls(calls).length, 1);
  });
  assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM purchases').get().n, 0);
  assert.equal(env.DB.sql.prepare("SELECT status FROM orders WHERE id = 'ord_x'").get().status, 'blocked');
});

test('a payment on a creator\'s account that no order here opened is left alone: the creator may take payments of their own', async () => {
  const env = shop();
  order19(env, 'ord_mine', 'game');
  await stripe19(async (calls) => {
    // no order, an unknown order, an order opened on another account, and a creator licence "paid" on a creator's account
    for (const [meta, account] of [[{ kind: 'game', user_id: 'u_buyer', project_id: 'g1' }, 'acct_maker'], [{ kind: 'game', user_id: 'u_buyer', project_id: 'g1', order_id: 'ord_none' }, 'acct_maker'],
      [{ kind: 'game', user_id: 'u_buyer', project_id: 'g1', order_id: 'ord_mine' }, 'acct_other'], [{ kind: 'creator_fee', user_id: 'u_buyer', plan: 'lifetime', order_id: 'ord_mine' }, 'acct_maker']])
      assert.equal(await O.applySession(env, checkout19('cs_' + calls.length + account, 'pi_z', meta), account, false), 'ignored', JSON.stringify(meta));
    assert.equal(calls.length, 0, 'nothing refunded, nothing asked');
  });
  assert.equal(env.DB.sql.prepare('SELECT (SELECT COUNT(*) FROM purchases) + (SELECT COUNT(*) FROM payments) AS n').get().n, 0);
  assert.equal(env.DB.sql.prepare("SELECT creator FROM users WHERE id = 'u_buyer'").get().creator, 0, 'no licence from a payment to a creator');
});

test('a game paid on the platform\'s own account is given back: only a payment to its creator can sell it', async () => {
  const env = shop();
  await stripe19(async (calls) => {
    const s = checkout19('cs_old', 'pi_old', { kind: 'game', user_id: 'u_buyer', project_id: 'g1' });
    assert.equal(await O.applySession(env, s, null, false), 'unavailable_refunded');
    assert.equal(await O.applySession(env, s, null, false), 'unavailable_refunded', 'remembered for the checkout');
    assert.deepEqual(refundCalls(calls).map((c) => [c.account, c.fee]), [[undefined, false]], 'once, from the platform\'s own account');
  });
  assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM purchases').get().n, 0);
});

test('2026-12-19: a barred seller\'s payment is given back, and the decision holds on a replay after the bar is lifted', async () => {
  const env = shop();
  order19(env, 'ord_b', 'game'); order19(env, 'ord_ok', 'game');
  env.DB.sql.exec("INSERT INTO risk_cases (creator_id, level, level_since, finding_level, updated_at) VALUES ('u_maker', 4, 0, 4, 0)");
  const s = checkout19('cs_b', 'pi_b', { kind: 'game', user_id: 'u_buyer', project_id: 'g1', order_id: 'ord_b' });
  await stripe19(async (calls) => {
    assert.equal(await O.applySession(env, s, 'acct_maker', false), 'unavailable_refunded');
    env.DB.sql.exec('DELETE FROM risk_cases');
    assert.equal(await O.applySession(env, s, 'acct_maker', false), 'unavailable_refunded', 'kept on the order');
    assert.equal(refundCalls(calls).length, 1);
  });
  assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM purchases').get().n, 0);
  // an ordinary checkout becomes a sale, and a recorded sale is never undone by a later bar
  const ok = checkout19('cs_ok', 'pi_ok', { kind: 'game', user_id: 'u_buyer', project_id: 'g1', order_id: 'ord_ok' });
  assert.equal(await O.applySession(env, ok, 'acct_maker', false), 'game');
  env.DB.sql.exec("INSERT INTO risk_cases (creator_id, level, level_since, finding_level, updated_at) VALUES ('u_maker', 4, 0, 4, 0)");
  assert.equal(await O.applySession(env, ok, 'acct_maker', false), 'game');
  assert.deepEqual({ ...env.DB.sql.prepare("SELECT status, fee_cents, net_cents, stripe_account FROM purchases WHERE provider_ref = 'cs_ok'").get() }, { status: 'paid', fee_cents: 100, net_cents: 900, stripe_account: 'acct_maker' });
});

test('2026-12-19: a fraud refund with no answer keeps the mark and may be sent again with the same key; a recorded one is not', async () => {
  const env = shop();
  await E.recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 1000, currency: 'usd', provider: 'stripe', providerRef: 'cs_f', paymentIntent: 'pi_f', stripeAccount: 'acct_maker' });
  const id = env.DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_f'").get().id;
  const real = globalThis.fetch;
  globalThis.fetch = async () => { throw new TypeError('timed out'); };
  try { await assert.rejects(RA19.refundAsFraud(env, { item: 'game', id }, 'u_adm'), (e) => e.code === 'stripe_unknown'); }
  finally { globalThis.fetch = real; }
  assert.equal(env.DB.sql.prepare('SELECT fraud_refund FROM purchases WHERE id = ?').get(id).fraud_refund, 1, 'Stripe may have refunded: the mark stays');
  await stripe19(async (calls) => {
    assert.equal(await RA19.refundAsFraud(env, { item: 'game', id }, 'u_adm'), true, 'sent again');
    assert.deepEqual([refundCalls(calls)[0].key, refundCalls(calls)[0].account, refundCalls(calls)[0].fee], [`risk:fraud:${id}`, 'acct_maker', true]);
    assert.equal(await RA19.refundAsFraud(env, { item: 'game', id }, 'u_adm'), false, 'the refund is recorded: not sent a third time');
    assert.equal(refundCalls(calls).length, 1);
  });
  assert.equal(env.DB.sql.prepare('SELECT status FROM purchases WHERE id = ?').get(id).status, 'refunded');
});

test('2026-12-19: the inbox keeps each event\'s payment, and confirming a checkout reads back only that payment\'s waiting events', async () => {
  const env = shop();
  const ev = (id, pi, type = 'charge.dispute.created') => ({ id, type, account: 'acct_maker', created: Math.floor(Date.now() / 1000), data: { object: { id: 'dp_' + id, object: 'dispute', payment_intent: pi } } });
  for (let i = 0; i < 12; i++) await O.inboxStripeEvent(env, ev('evt_other' + i, 'pi_other' + i));
  await O.inboxStripeEvent(env, ev('evt_mine', 'pi_c'));
  await O.inboxStripeEvent(env, { id: 'evt_efw', type: 'radar.early_fraud_warning.created', data: { object: { id: 'issfr_1', object: 'radar.early_fraud_warning', charge: { id: 'ch_1', payment_intent: 'pi_e' } } } });
  assert.deepEqual({ ...env.DB.sql.prepare("SELECT payment_intent, stripe_account FROM stripe_events WHERE id = 'evt_mine'").get() }, { payment_intent: 'pi_c', stripe_account: 'acct_maker' });
  assert.equal(env.DB.sql.prepare("SELECT payment_intent FROM stripe_events WHERE id = 'evt_efw'").get().payment_intent, 'pi_e', 'from an expanded charge');
  order19(env, 'ord_c', 'game');
  await stripe19(async (calls) => {
    assert.equal(await O.applySession(env, checkout19('cs_c', 'pi_c', { kind: 'game', user_id: 'u_buyer', project_id: 'g1', order_id: 'ord_c' }), 'acct_maker'), 'game');
    assert.deepEqual(calls.filter((c) => c.u.includes('/v1/events/')).map((c) => [c.u.split('/v1/events/')[1], c.account]), [['evt_mine', 'acct_maker']], 'one read, of this payment\'s own event, on the creator\'s account');
  }, (u) => (u.includes('/v1/events/evt_mine') ? Response.json(ev('evt_mine', 'pi_c')) : Response.json({})));
});

// Money safety (2026-12-11 payments check, payments v7.5 §6 and §7): a job that moves money has one holder at a time;
// refunds are compared with the charge in its own currency; each refund attempt has its own idempotency key and a
// replayed failed refund is never taken as success; refunds are made on the creator's Stripe account the sale was paid to,
// with the platform's commission given back; a removal refund that keeps failing never holds back the other buyers. Real
// migrations, in-memory SQLite, Stripe stubbed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);
const { recordPurchase, owns } = await import('../src/earnings.ts');
const R = await import('../src/refunds.ts');
const L = await import('../src/locks.ts');
const { retryAfterMs } = await import('../src/stripe.ts');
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
const S = { ...DEFAULTS };

function world() {
  const DB = d1();
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_maker', 'm@x.test', 'Maker', '', 'user', 'active', 0), ('u_buyer', 'b@buyer.test', 'Buyer', '', 'user', 'active', 0)");
  DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'Game', 'live', 1000, 0, 0)");
  return { DB, STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_API_BASE: 'https://stripe.test' };
}
let n = 0;
const sell = (env, extra = {}) => { ++n; env.DB.sql.prepare("INSERT OR IGNORE INTO users (id, email, name, pw_hash, role, status, created_at) VALUES (?, ?, 'Buyer', '', 'user', 'active', 0)").run('u_b' + n, 'b' + n + '@buyer.test'); return recordPurchase(env, S, { userId: 'u_b' + n, projectId: 'g1', ownerId: 'u_maker', title: 'Game', priceCents: 1000, currency: 'usd', provider: 'stripe', providerRef: 'cs_' + n, paymentIntent: 'pi_' + n, stripeAccount: 'acct_maker', ...extra }); };

// ---- leases ---------------------------------------------------------------------------------------------------------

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

test('Retry-After is read as seconds or as a date', () => {
  assert.equal(retryAfterMs('30'), 30000);
  assert.equal(retryAfterMs(null), 0);
  assert.equal(retryAfterMs('soon'), 0, 'nothing readable: our own backoff decides');
  assert.equal(retryAfterMs(new Date(Date.now() + 5000).toUTCString(), Date.now()) > 3000, true);
});

// ---- refunds --------------------------------------------------------------------------------------------------------

/** A $10 game the buyer paid as CA$12.70 (Adaptive Pricing). */
async function cadSale(env, pi = 'pi_cad') {
  await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 1000, currency: 'usd', provider: 'stripe', providerRef: 'cs_' + pi, paymentIntent: pi, stripeAccount: 'acct_maker', presentment: { currency: 'CAD', amount: 1270 } });
  return env.DB.sql.prepare('SELECT * FROM purchases WHERE payment_intent = ?').get(pi);
}
function pay(script) {
  const calls = [];
  return { calls, async refund(pi, purchaseId, by, attempt, at) { calls.push({ pi, purchaseId, attempt, at, key: R.refundKey(purchaseId, attempt) }); return script(attempt, calls.length); } };
}

test('a full CA$12.70 refund stays a full refund when Stripe then reports the 1270-cent charge', async () => {
  const env = world(), p = await cadSale(env);
  const r = await R.requestRefund(env, S, 'u_buyer', p.id, '', pay(() => ({ id: 're_full', status: 'succeeded', amount: 1270, currency: 'cad' })));
  assert.equal(r.status, 'refunded');
  assert.equal(env.DB.sql.prepare('SELECT amount, currency FROM stripe_refunds').get().currency, 'cad');
  // charge.refunded: amount 1270 CAD, refund listed again with the same state
  await R.recordStripeRefund(env, { id: 're_full', status: 'succeeded', amount: 1270, currency: 'cad', payment_intent: 'pi_cad' });
  assert.equal(await R.settleStripeRefunds(env, 'pi_cad', 1270, 'cad'), 'none');
  const after = env.DB.sql.prepare('SELECT status, refunded_cents FROM purchases WHERE id = ?').get(p.id);
  assert.deepEqual({ ...after }, { status: 'refunded', refunded_cents: 1000 });
  assert.equal(await owns(env, 'u_buyer', 'g1'), false, 'access stays ended');
});

test('a CA$10 partial refund of a CA$12.70 charge counts as 78.7% of the sale and keeps access', async () => {
  const env = world(), p = await cadSale(env);
  // made in the Stripe Dashboard: refund.created reaches the webhook
  await R.syncRefund(env, { id: 're_part', status: 'succeeded', amount: 1000, currency: 'cad', payment_intent: 'pi_cad' });
  const after = env.DB.sql.prepare('SELECT status, refunded_cents FROM purchases WHERE id = ?').get(p.id);
  assert.deepEqual({ ...after }, { status: 'paid', refunded_cents: 787 });
  assert.equal(await owns(env, 'u_buyer', 'g1'), true);
  // charge.refunded follows with the charge total: nothing changes
  assert.equal(await R.settleStripeRefunds(env, 'pi_cad', 1270, 'cad'), 'none');
  assert.equal(env.DB.sql.prepare('SELECT refunded_cents FROM purchases WHERE id = ?').get(p.id).refunded_cents, 787);
});

test('a refund Stripe reports in the order\'s US dollars for an Adaptive Pricing sale is compared in US dollars', async () => {
  const env = world(), p = await cadSale(env);
  await R.syncRefund(env, { id: 're_usd', status: 'succeeded', amount: 1000, currency: 'usd', payment_intent: 'pi_cad' });
  assert.equal(env.DB.sql.prepare('SELECT status FROM purchases WHERE id = ?').get(p.id).status, 'refunded');
});

test('a later event with the same state corrects an amount we only estimated', async () => {
  const env = world(), p = await cadSale(env);
  // Stripe's answer carried no amount: what is left of the order (USD) is estimated, then Stripe's own figure wins
  await R.requestRefund(env, S, 'u_buyer', p.id, '', pay(() => ({ id: 're_e', status: 'pending' })));
  assert.deepEqual({ ...env.DB.sql.prepare('SELECT amount, currency FROM stripe_refunds').get() }, { amount: 1000, currency: 'usd' });
  await R.syncRefund(env, { id: 're_e', status: 'pending', amount: 1270, currency: 'cad', payment_intent: 'pi_cad' });
  assert.deepEqual({ ...env.DB.sql.prepare('SELECT amount, currency FROM stripe_refunds').get() }, { amount: 1270, currency: 'cad' });
});

test('a retry after a failed refund uses a new idempotency key and makes a new refund', async () => {
  const env = world(), p = await cadSale(env);
  const stub = pay((attempt) => { if (attempt === 1) throw new Error('Stripe: card_declined'); return { id: 're_2', status: 'succeeded', amount: 1270, currency: 'cad' }; });
  const r = await R.requestRefund(env, S, 'u_buyer', p.id, '', stub);
  assert.deepEqual([r.status, r.review_reason], ['pending', 'refund_failed']);
  assert.equal(await owns(env, 'u_buyer', 'g1'), true);
  assert.equal(await R.decideRefund(env, S, 'admin', r.id, 'approve', '', stub), 'refunded');
  assert.deepEqual(stub.calls.map((c) => c.key), [`refund:${p.id}:1`, `refund:${p.id}:2`]);
  assert.equal(env.DB.sql.prepare('SELECT status, refund_attempts, refund_ref FROM refund_requests WHERE id = ?').get(r.id).refund_ref, 're_2');
  assert.equal(await owns(env, 'u_buyer', 'g1'), false);
});

test('Stripe handing back the earlier failed refund is not a refund: nothing is marked refunded and no email goes', async () => {
  const env = world(), p = await cadSale(env);
  const first = pay(() => ({ id: 're_old', status: 'pending', amount: 1270, currency: 'cad' }));
  const r = await R.requestRefund(env, S, 'u_buyer', p.id, '', first);
  await R.syncRefund(env, { id: 're_old', status: 'failed', failure_reason: 'expired_or_canceled_card', amount: 1270, currency: 'cad', payment_intent: 'pi_cad' });
  assert.equal(env.DB.sql.prepare('SELECT status FROM refund_requests WHERE id = ?').get(r.id).status, 'pending');
  // a replay of the first answer (the old refund, as it looked when it was made)
  const replay = pay(() => ({ id: 're_old', status: 'succeeded', amount: 1270, currency: 'cad' }));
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
  const env = world(), p = await cadSale(env);
  const r = await R.requestRefund(env, { ...S, refund_auto: false }, 'u_buyer', p.id, '', pay(() => ({ id: 'x', status: 'succeeded' })));
  const stub = pay(async () => { await new Promise((ok) => setTimeout(ok, 5)); return { id: 're_once', status: 'succeeded', amount: 1270, currency: 'cad' }; });
  const out = await Promise.allSettled([R.decideRefund(env, S, 'a1', r.id, 'approve', '', stub), R.decideRefund(env, S, 'a2', r.id, 'approve', '', stub)]);
  assert.equal(stub.calls.length, 1, 'one call to Stripe');
  assert.equal(out.filter((x) => x.status === 'fulfilled').length, 1);
  assert.equal(env.DB.sql.prepare('SELECT status FROM purchases WHERE id = ?').get(p.id).status, 'refunded');
});

test('an admin refund never reopens a request that is already refunding', async () => {
  const env = world(), p = await cadSale(env);
  await R.requestRefund(env, S, 'u_buyer', p.id, '', pay(() => ({ id: 're_p', status: 'pending', amount: 1270, currency: 'cad' })));
  const stub = pay(() => ({ id: 're_dup', status: 'succeeded' }));
  await assert.rejects(R.adminRefund(env, S, 'admin', p.id, stub), (e) => e.code === 'refund_in_progress');
  assert.equal(stub.calls.length, 0);
});

test('a retry never takes an earlier partial refund made in the Dashboard for its own: nothing marked refunded, no email', async () => {
  const env = world(), p = await cadSale(env);
  await R.syncRefund(env, { id: 're_dash', status: 'succeeded', amount: 500, currency: 'cad', payment_intent: 'pi_cad' });
  const r = await R.requestRefund(env, S, 'u_buyer', p.id, '', pay(() => { throw new Error('Stripe: card_declined'); }));
  assert.equal(r.status, 'pending');
  const stub = pay(() => { throw new Error('Stripe: card_declined'); });
  stub.list = async () => [{ id: 're_dash', status: 'succeeded', amount: 500, currency: 'cad' }];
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
  const env = world(), p = await cadSale(env);
  const r = await R.requestRefund(env, { ...S, refund_auto: false }, 'u_buyer', p.id, '', pay(() => ({ id: 'x', status: 'succeeded' })));
  // the Worker claimed attempt 1 and stopped before saving Stripe's answer
  const t = Date.now();
  env.DB.sql.prepare("UPDATE refund_requests SET status = 'refunding', refund_attempts = 1, refund_claimed_at = ? WHERE id = ?").run(t, r.id);
  const stub = pay(() => ({ id: 're_second', status: 'succeeded', amount: 1270, currency: 'cad' }));
  stub.list = async () => [{ id: 're_first', status: 'succeeded', amount: 1270, currency: 'cad', metadata: { purchase: p.id } }];
  await assert.rejects(R.decideRefund(env, S, 'admin', r.id, 'approve', '', stub), 'a fresh claim is left alone');
  env.DB.sql.prepare('UPDATE refund_requests SET refund_claimed_at = ? WHERE id = ?').run(t - R.STALE_CLAIM_MS - 1000, r.id);
  await assert.rejects(R.decideRefund(env, S, 'admin', r.id, 'deny', '', stub), (e) => e.code === 'refund_in_progress', 'money may have moved: no deny');
  assert.equal(await R.decideRefund(env, S, 'admin', r.id, 'approve', '', stub), 'refunded');
  assert.equal(stub.calls.length, 0, 'no second refund');
  assert.equal(env.DB.sql.prepare('SELECT refund_ref FROM refund_requests WHERE id = ?').get(r.id).refund_ref, 're_first');
  assert.equal(env.DB.sql.prepare('SELECT status FROM purchases WHERE id = ?').get(p.id).status, 'refunded');
});

test('a refund is made on the creator\'s account the sale was paid to, with the commission given back when one was taken', async () => {
  const env = world(), p = await cadSale(env), stub = pay(() => ({ id: 're_at', status: 'succeeded', amount: 1270, currency: 'cad' }));
  await R.requestRefund(env, S, 'u_buyer', p.id, '', stub);
  assert.deepEqual(stub.calls[0].at, { account: 'acct_maker', fee: true });
  assert.deepEqual({ ...env.DB.sql.prepare('SELECT stripe_account, requested_by FROM stripe_refunds').get() }, { stripe_account: 'acct_maker', requested_by: 'buyer' });
  // on the wire: the account in the header, the commission returned; a sale without one asks for nothing Stripe would refuse
  const sent = [], real = globalThis.fetch;
  globalThis.fetch = async (url, init) => { sent.push({ url: String(url), account: init.headers['stripe-account'], body: String(init.body) }); return Response.json({ id: 're_w', status: 'succeeded', amount: 1000, currency: 'usd' }); };
  try {
    await R.stripePay(env).refund('pi_1', 'pur_1', 'buyer', 1, { account: 'acct_maker', fee: true });
    await R.stripePay(env).refund('pi_2', 'pur_2', 'buyer', 1, { account: 'acct_maker', fee: false });
    await R.stripePay(env).refund('pi_3', 'pur_3', 'buyer', 1, { account: null, fee: true });
  } finally { globalThis.fetch = real; }
  assert.deepEqual(sent.map((x) => x.account), ['acct_maker', 'acct_maker', undefined]);
  assert.deepEqual(sent.map((x) => /refund_application_fee=true/.test(x.body)), [true, false, false]);
});

test('a Stripe 429 is sent again with the same idempotency key after a short backoff', async () => {
  const env = world(), seen = [], real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    seen.push(init.headers['idempotency-key']);
    return seen.length === 1 ? new Response('{}', { status: 429, headers: { 'stripe-rate-limited-reason': 'endpoint-rate' } }) : Response.json({ id: 're_1', status: 'succeeded', amount: 1000, currency: 'usd' });
  };
  try { assert.deepEqual(await R.stripePay(env).refund('pi_1', 'pur_1', 'buyer', 1), { id: 're_1', status: 'succeeded', amount: 1000, currency: 'usd' }); }
  finally { globalThis.fetch = real; }
  assert.deepEqual(seen, ['refund:pur_1:1', 'refund:pur_1:1']);
});

// ---- external audit acd110b, R15: refund jobs per order, with backoff and a dead letter -------------------------------
test('R15: a removal refund that keeps failing waits and is set aside; it never holds back the other buyers', async () => {
  const env = world();
  for (let i = 0; i < 6; i++) await sell(env);
  env.DB.sql.exec("UPDATE projects SET status = 'removed', removal_refunds = 1 WHERE id = 'g1'");
  const bad = new Set(env.DB.sql.prepare("SELECT id FROM purchases ORDER BY rowid LIMIT 3").all().map((r) => r.id));
  const stub = { calls: 0, async refund(pi, purchaseId) { this.calls++; if (bad.has(purchaseId)) throw new Error('Stripe: charge_disputed'); return { id: 're_' + purchaseId, status: 'succeeded', amount: 1000, currency: 'usd' }; } };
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

// ---- audit R15 re-review (54b6312): waiting for Stripe is not a failure -----------------------------------------------
test('R15: a removal refund pending at Stripe for a day is not counted as a failure, never set aside, and is checked with Stripe', async () => {
  const env = world();
  Object.assign(env, { STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_API_BASE: 'https://stripe.test' });
  await sell(env);
  env.DB.sql.exec("UPDATE projects SET status = 'removed', removal_refunds = 1 WHERE id = 'g1'");
  const stub = { calls: 0, async refund(pi, purchaseId) { this.calls++; return { id: 're_' + purchaseId, status: 'pending', amount: 1000, currency: 'usd' }; } };
  assert.equal(await R.removalRefunds(env, stub, 5), 1, 'sent');
  const p = () => env.DB.sql.prepare('SELECT status, refund_job_attempts AS n FROM purchases ORDER BY rowid LIMIT 1').get();
  const q = () => env.DB.sql.prepare('SELECT status FROM refund_requests LIMIT 1').get().status;
  assert.equal(q(), 'refunding');
  // the scheduled job runs every 10 minutes for two days of pending: no new refund, no failure counted, still on the list
  const seen = [], real = globalThis.fetch;
  globalThis.fetch = async (url) => { seen.push(String(url)); return Response.json({ data: [{ id: 're_' + env.DB.sql.prepare('SELECT id FROM purchases LIMIT 1').get().id, status: 'pending', amount: 1000, currency: 'usd' }] }); };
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
  const stub = { calls: [], async refund(pi, purchaseId) { this.calls.push(purchaseId); return { id: 're_' + purchaseId, status: 'succeeded', amount: 1000, currency: 'usd' }; } };
  assert.equal(await R.removalRefunds(env, stub, 10), 2);
  assert.deepEqual(stub.calls.sort(), [ids[2], ids[3]].sort());
  assert.deepEqual(env.DB.sql.prepare("SELECT id FROM purchases WHERE status = 'paid' ORDER BY rowid").all().map((r) => r.id), [ids[0], ids[1]], 'older buyers keep their game');
  assert.equal(env.DB.sql.prepare("SELECT removal_refunds FROM projects WHERE id = 'g1'").get().removal_refunds, 0, 'the job is done');
});

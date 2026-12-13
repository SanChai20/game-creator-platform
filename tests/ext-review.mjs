// External payment review, 2026-12-13 (progress notes before the final report). Each test reproduces one finding against
// main as it was and holds the fix. Real migrations, in-memory SQLite, the in-memory Wise; Stripe is stubbed. Races are
// reproduced by letting another caller run between a read and the write that depends on it (hook below).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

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
  between(env, /SELECT \* FROM purchases WHERE payment_intent = \? AND status = 'paid'$/, async () => { assert.equal(await E.applyDispute(env, dispute('warning_needs_response', { amount: 2500 })), 'held'); });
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
  const api = src('routes/api.ts');
  assert.match(api, /const doneAt = pi \? await giveBackDuplicate\(env, pi, session\.id\) : null;/, 'every duplicate records its refund');
  assert.doesNotMatch(api, /await refundDuplicate\(env, pi, session\.id\);\n/, 'no duplicate is marked refunded without its refund recorded');
});

test('two checkouts for the same item at once: the second waits for the first instead of opening a second session', () => {
  const api = src('routes/api.ts');
  const body = api.slice(api.indexOf('async function checkout('), api.indexOf("api.get('/license'"));
  assert.match(body, /await acquire\(c\.env, `checkout:\$\{u\.id\}:\$\{saleKind\}:/);
  assert.ok(body.indexOf('await acquire(') < body.indexOf('const prev ='), 'the lease is taken before the open session is looked up');
  assert.match(body, /finally \{ await release\(c\.env, slot\)/);
});

test('a seller confirmed as a sanctions match: nothing more is sold, and a payment that arrives late is refunded, not fulfilled', () => {
  const api = src('routes/api.ts');
  assert.match(api, /COALESCE\(pp\.sanctions_status, ''\) != 'blocked'\) AS payout_ready/, 'checkout refuses the seller');
  const b = api.slice(api.indexOf('async function blockedRefund('), api.indexOf('async function applySession('));
  assert.match(b, /await sellerBarred\(env, order\.owner_id\)/);
  assert.match(b, /sanctions_status = 'blocked'/);
  const rs = api.slice(api.indexOf('async function recordSession('));
  assert.ok(rs.indexOf('await blockedRefund(') < rs.indexOf('recordPurchase('), 'checked before anything is granted or credited');
});

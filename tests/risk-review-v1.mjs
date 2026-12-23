// Risk and money review v1 (2026-12-13, base 72280ec). Each test reproduces one reported finding against main as it was
// and holds the fix. Real migrations, in-memory SQLite, the in-memory Wise; Stripe is stubbed. Races are reproduced by
// letting another caller run between a read and the write that depends on it (`between`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { load } from './audit-harness.mjs';
import { readApiSources } from './helpers/read-api-sources.mjs';
const E = await import('../src/earnings.ts');
const R = await import('../src/refunds.ts');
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
  let chain = Promise.resolve();
  const one = async (list) => { sql.exec('BEGIN'); try { const out = []; for (const s of list) out.push(await s.run()); sql.exec('COMMIT'); return out; } catch (e) { sql.exec('ROLLBACK'); throw e; } };
  const batch = (list) => { const r = chain.then(() => one(list)); chain = r.catch(() => 0); return r; };
  return { prepare: (q) => stmt(q), batch, sql };
}
const DEFAULTS = Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v]));
const S = { ...DEFAULTS, platform_fee_percent: 15, refund_window_hours: 0, earnings_hold_days: 14, payouts_enabled: true, payout_reserve_floor_set: true, payout_reserve_floor_cents: 100000, payout_first_review: false, new_creator_reserve_set: true };

async function sale(price = 1000, o = {}) {
  const DB = d1();
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_maker', 'm@x.test', 'Maker', '', 'user', 'active', 0), ('u_buyer', 'b@buyer.test', 'Buyer', '', 'user', 'active', 0)");
  DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'G', 'live', 1000, 0, 0)");
  const env = { DB, WISE_API_BASE: 'mock' };
  await E.recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: price, currency: 'gbp', provider: 'stripe', providerRef: 'cs_1', paymentIntent: 'pi_1', ...o });
  return env;
}
const row = (env, pi = 'pi_1') => env.DB.sql.prepare('SELECT * FROM purchases WHERE payment_intent = ?').get(pi);
const share = (env, pi = 'pi_1') => env.DB.sql.prepare('SELECT COALESCE(SUM(amount_cents), 0) AS n FROM creator_ledger WHERE ref = ?').get(row(env, pi).id).n;
const journalBy = (env) => Object.fromEntries(env.DB.sql.prepare('SELECT account, SUM(amount) AS s FROM finance_journal GROUP BY account').all().map((r) => [r.account, r.s]));
function balanced(env) { for (const r of env.DB.sql.prepare('SELECT entry, SUM(amount) AS s FROM finance_journal GROUP BY entry').all()) assert.equal(r.s, 0, `journal ${r.entry} balances`); }
const dispute = (status, o = {}) => ({ id: 'dp_1', status, amount: 1000, currency: 'gbp', payment_intent: 'pi_1', balance_transactions: [], ...o });
// nothing leaves the process: Stripe reads and mail answer empty
globalThis.fetch = async () => Response.json({});
const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');

/** The first read (first/all) whose SQL matches `re` returns what it read, after `fn` has run. */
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

// ---- P0-01 ----------------------------------------------------------------------------------------------------------
test('P0-01: a £10 refund committed while a £25 inquiry closes in the seller\'s favour: the creator ends with £12.75, not £21.25', async () => {
  const env = await sale(2500);
  assert.equal(await E.applyDispute(env, dispute('warning_needs_response', { amount: 2500 })), 'held');
  // the win reads the dispute's journal lines; the refund commits before the win's write
  between(env, /SELECT account, amount FROM finance_journal WHERE entry = \?/, async () => { assert.equal(await E.partialRefund(env, 'pi_1', 1000), true); });
  assert.equal(await E.applyDispute(env, dispute('warning_closed', { amount: 2500 })), 'won');
  // replays change nothing
  await E.partialRefund(env, 'pi_1', 1000);
  await E.applyDispute(env, dispute('warning_closed', { amount: 2500 }));
  assert.equal(row(env).refunded_cents, 1000);
  assert.equal(share(env), 1275);
  const j = journalBy(env);
  assert.equal(j.creator_payable, -1275);
  assert.equal(j.platform_commission, -225);
  assert.equal(j.stripe_clearing, 1500);
  assert.equal(row(env).status, 'paid', 'the buyer keeps the game');
  balanced(env);
});

test('P1-09: a legacy USD sale refunded in half while disputed keeps $4 of its $8 share after a win', async () => {
  const env = await sale();
  env.DB.sql.exec("INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, payment_intent, status, created_at, currency) VALUES ('pur_usd', 'u_other', 'g1', 'u_maker', 1000, 200, 800, 'stripe', 'cs_usd', 'pi_usd', 'paid', 0, 'usd')");
  env.DB.sql.prepare("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('u_maker', 'sale', 800, 'pur_usd', 'Sale', 0, 0, 'usd', 'sale:pur_usd')").run();
  assert.equal(await E.applyDispute(env, { id: 'dp_u', status: 'needs_response', amount: 1000, currency: 'usd', payment_intent: 'pi_usd' }), 'held');
  assert.equal(await E.partialRefund(env, 'pi_usd', 500), true);
  assert.equal(await E.applyDispute(env, { id: 'dp_u', status: 'won', amount: 1000, currency: 'usd', payment_intent: 'pi_usd' }), 'won');
  assert.equal(share(env, 'pi_usd'), 400);
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM creator_ledger WHERE ref = 'pur_usd' AND currency != 'usd'").get().n, 0);
});

// ---- P0-02 ----------------------------------------------------------------------------------------------------------
const C = await import('../src/cash.ts');
test('P0-02: a £2 chargeback on a £10 sale (lost first, £15 fee): clearing ends at £10 - £2 - £15 and the creator keeps the share of £8', async () => {
  const env = await sale();
  const d = dispute('lost', { amount: 200, balance_transactions: [{ id: 'txn_d1', amount: -200, fee: 1500, currency: 'gbp' }] });
  await C.disputeFees(env, d);
  assert.equal(await E.applyDispute(env, d), 'lost');
  await E.applyDispute(env, d); await C.disputeFees(env, d);   // replay
  const j = journalBy(env);
  assert.equal(j.stripe_clearing, 1000 - 200 - 1500);
  assert.equal(j.dispute_suspense || 0, 0);
  assert.equal(share(env), 850 - 170, 'only the share of the £2 is taken back');
  assert.equal(j.creator_payable, -(850 - 170));
  balanced(env);
});

test('P0-02: an inquiry (nothing withdrawn) holds the earnings but leaves Stripe clearing alone; closing it restores everything', async () => {
  const env = await sale();
  assert.equal(await E.applyDispute(env, dispute('warning_needs_response')), 'held');
  assert.equal(share(env), 0);
  assert.equal(journalBy(env).stripe_clearing, 1000, 'nothing left Stripe');
  assert.equal(await E.applyDispute(env, dispute('warning_closed')), 'won');
  const j = journalBy(env);
  assert.equal(j.stripe_clearing, 1000); assert.equal(j.dispute_suspense || 0, 0); assert.equal(share(env), 850);
  balanced(env);
});

test('P0-02: a full chargeback withdrawn, then reinstated by a late win, nets to zero in suspense and clearing', async () => {
  const env = await sale();
  const wd = [{ id: 'txn_w', amount: -1000, fee: 0, currency: 'gbp' }];
  assert.equal(await E.applyDispute(env, dispute('needs_response', { balance_transactions: wd })), 'held');
  assert.equal(journalBy(env).stripe_clearing, 0);
  assert.equal(await E.applyDispute(env, dispute('lost', { balance_transactions: wd })), 'lost');
  assert.equal(share(env), 0);
  let j = journalBy(env);
  assert.equal(j.stripe_clearing, 0); assert.equal(j.dispute_suspense || 0, 0);
  assert.equal(await E.applyDispute(env, dispute('won', { balance_transactions: [...wd, { id: 'txn_r', amount: 1000, fee: 0, currency: 'gbp' }] })), 'won');
  j = journalBy(env);
  assert.equal(j.stripe_clearing, 1000); assert.equal(j.dispute_suspense || 0, 0); assert.equal(share(env), 850);
  balanced(env);
});

test('P0-02: a partial chargeback lost, then won late, gives back exactly the share that was taken', async () => {
  const env = await sale();
  const wd = [{ id: 'txn_w', amount: -200, fee: 0, currency: 'gbp' }];
  await E.applyDispute(env, dispute('needs_response', { amount: 200, balance_transactions: wd }));
  await E.applyDispute(env, dispute('lost', { amount: 200, balance_transactions: wd }));
  assert.equal(share(env), 680);
  await E.applyDispute(env, dispute('won', { amount: 200, balance_transactions: [...wd, { id: 'txn_r', amount: 200, currency: 'gbp' }] }));
  assert.equal(share(env), 850);
  const j = journalBy(env);
  assert.equal(j.stripe_clearing, 1000); assert.equal(j.dispute_suspense || 0, 0);
  balanced(env);
});

// ---- P0-03 / P1-11 --------------------------------------------------------------------------------------------------
const TD = await import('../src/takedown.ts');
function refundPay(env) {
  let n = 0;
  return { calls: () => n, refund: async (pi) => { n++; return { id: 're_' + pi, status: 'succeeded', amount: 1000, currency: 'gbp' }; } };
}
async function buy(env, user, pi, at) {
  env.DB.sql.prepare("INSERT OR IGNORE INTO users (id, email, name, pw_hash, role, status, created_at) VALUES (?, ?, 'B', '', 'user', 'active', 0)").run(user, user + '@buyer.test');
  await E.recordPurchase(env, S, { userId: user, projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 1000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_' + pi, paymentIntent: pi });
  env.DB.sql.prepare('UPDATE purchases SET created_at = ?, processing_cents = 35 WHERE payment_intent = ?').run(at, pi);
}
test('P0-03: a takedown\'s refund job refunds the buyers from before it, not a buyer of the fixed version that came back', async () => {
  const env = await sale();
  env.DB.sql.exec("DELETE FROM purchases; DELETE FROM creator_ledger; DELETE FROM finance_journal");
  const t0 = Date.now();
  await buy(env, 'u_a', 'pi_a', t0 - 5000);
  env.DB.sql.exec("UPDATE projects SET live_version = 1");
  const g = env.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get();
  await TD.takedownGame(env, g, 'broken', 'core feature broken', 'admin', async () => 0, t0 - 4000);
  // fixed and back on sale; buyer B buys the new version
  env.DB.sql.exec("UPDATE projects SET status = 'live', owners_only = 0, live_version = 2");
  await buy(env, 'u_b', 'pi_b', t0 - 1000);
  const pay = refundPay(env);
  await R.removalRefunds(env, pay, 40);
  assert.equal(row(env, 'pi_a').status, 'refunded', 'the buyer from before the takedown is refunded');
  assert.equal(row(env, 'pi_b').status, 'paid', 'the new buyer keeps the game');
  assert.equal(pay.calls(), 1);
  // the payment fee of a takedown refund is the platform's (sanchai, 2026-12-14): nothing charged to the creator
  await TD.returnTakedownFees(env);
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM creator_ledger WHERE event_key LIKE 'takedown_fee:%'").get().n, 0);
  balanced(env);
});

test('P1-11: a game made free before a fraud takedown still refunds its paid buyers; nothing of the payment fee is charged to the creator', async () => {
  const env = await sale();
  env.DB.sql.exec("DELETE FROM purchases; DELETE FROM creator_ledger; DELETE FROM finance_journal");
  const t0 = Date.now();
  await buy(env, 'u_a', 'pi_a', t0 - 5000);
  env.DB.sql.exec("UPDATE projects SET price_cents = 0");
  const g = env.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get();
  await TD.takedownGame(env, g, 'fraud', 'scam', 'admin', async () => 0, t0 - 4000);
  assert.equal(env.DB.sql.prepare("SELECT removal_refunds FROM projects WHERE id = 'g1'").get().removal_refunds, 1);
  await R.removalRefunds(env, refundPay(env), 40);
  assert.equal(row(env, 'pi_a').status, 'refunded');
  await TD.returnTakedownFees(env);
  const bal = () => env.DB.sql.prepare("SELECT COALESCE(SUM(amount_cents), 0) AS n FROM creator_ledger WHERE event_key LIKE 'takedown_fee:%' OR event_key LIKE 'back:takedown_fee:%'").get().n;
  assert.equal(bal(), 0, 'no takedown fee is charged (sanchai, 2026-12-14)');
  // the refund failed after succeeding: the sale is paid again
  await R.syncRefund(env, { id: 're_pi_a', object: 'refund', status: 'failed', amount: 1000, currency: 'gbp', payment_intent: 'pi_a', metadata: { purchase: row(env, 'pi_a').id } });
  assert.equal(row(env, 'pi_a').status, 'paid');
  assert.equal(bal(), 0);
  balanced(env);
});

// ---- P0-04 / A-09 ---------------------------------------------------------------------------------------------------
const RA = await import('../src/risk-admin.ts');
let nb = 0;
const sellW = (env, price = 1000) => { ++nb; env.DB.sql.prepare("INSERT OR IGNORE INTO users (id, email, name, pw_hash, role, status, created_at) VALUES (?, ?, 'Buyer', '', 'user', 'active', 0)").run('u_x' + nb, 'x' + nb + '@buyer.test'); return E.recordPurchase(env, S, { userId: 'u_x' + nb, projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: price, currency: 'gbp', provider: 'stripe', providerRef: 'cs_x' + nb, paymentIntent: 'pi_x' + nb }); };
const payout = (env, id) => env.DB.sql.prepare('SELECT * FROM payouts WHERE id = ?').get(id);
async function wiseWorld() { const env = await sale(); env.DB.sql.exec('DELETE FROM purchases; DELETE FROM creator_ledger; DELETE FROM finance_journal'); return env; }
async function sentPayout(env, wise, pence, nSales = 12) {
  await P.seedFixtureCreator(env, 'admin', 'u_maker');
  await P.bindRecipient(env, S, 'u_maker', { type: 'sort_code', details: { sortCode: '040004', accountNumber: '12345678' } }, wise);
  env.DB.sql.exec('UPDATE payout_profiles SET recipient_usable_at = 0');
  for (let i = 0; i < nSales; i++) await sellW(env);
  env.DB.sql.exec('UPDATE creator_ledger SET available_at = 0, created_at = id');
  const q = await P.requestPayout(env, S, 'u_maker', pence, wise);
  await P.authorizePayout(env, 'u_maker', q.id, wise);
  await P.runPayouts(env, S, wise);
  const t = payout(env, q.id).wise_transfer_id;
  wise.simulate(t, 'outgoing_payment_sent'); await P.runPayouts(env, S, wise);
  return { id: q.id, t };
}
test('P0-04: earnings withdrawn before a fraud takedown and then returned by the bank stay held; they are not paid out again', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true);
  const { id, t } = await sentPayout(env, wise, 10200, 20);   // 20 sales of £8.50 = £170; £102 withdrawn
  assert.equal(payout(env, id).status, 'sent');
  const g = env.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get();
  await RA.riskAction(env, S, 'admin', 'u_maker', { action: 'finding', finding: 'content_first', game: 'g1', category: 'fraud', note: 'scam' });
  void g;
  assert.equal((await P.balanceOf(env, 'u_maker')).available, 0, '£68 left is held');
  wise.simulate(t, 'funds_refunded');
  assert.equal(await P.wiseEvent(env, S, 'd_r', t, 'funds_refunded', wise, { type: 'transfers#refund', refundAmount: 102.00, refundCurrency: 'GBP' }), 'returned');
  const b = await P.balanceOf(env, 'u_maker');
  assert.equal(b.available, 0, 'the returned £102 is not available again (was £102)');
  assert.equal(b.held, 17000);
  await assert.rejects(P.requestPayout(env, S, 'u_maker', 10000, wise));
});

test('A-09: a build skill sale older than the game\'s sales counts in what a withdrawal covered, so the game\'s unwithdrawn earnings are held', async () => {
  const env = await wiseWorld();
  // an older £100 skill sale, then a £100 game sale; £100 withdrawn (covers the skill sale, oldest first)
  env.DB.sql.exec("INSERT INTO skill_purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, payment_intent, status, created_at, currency) VALUES ('spur_1', 'u_buyer', 'g1', 'u_maker', 12000, 2000, 10000, 'stripe', 'cs_s', 'pi_s', 'paid', 1, 'gbp')");
  env.DB.sql.exec("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('u_maker', 'skill_sale', 10000, 'spur_1', 's', 0, 1, 'gbp', 'skill_sale:spur_1')");
  await E.recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 12000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_g', paymentIntent: 'pi_g' });
  env.DB.sql.exec("UPDATE creator_ledger SET amount_cents = 10000, available_at = 0, created_at = 5 WHERE ref LIKE 'pur_%'"); env.DB.sql.exec("UPDATE purchases SET risk_hold = NULL, created_at = 5");
  env.DB.sql.exec("INSERT INTO payouts (id, user_id, amount_pence, withholding_pence, net_pence, status, recipient_id, target_currency, final, requested_at, updated_at, funded_at, sent_at) VALUES ('po_1', 'u_maker', 10000, 0, 10000, 'sent', 'r1', 'GBP', 0, 6, 6, 6, 6)");
  env.DB.sql.exec("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('u_maker', 'payout', -10000, 'po_1', 'Withdrawal', 6, 6, 'gbp', 'payout:po_1')");
  assert.equal(await RA.holdGameEarnings(env, 'u_maker', 'g1', 'takedown: fraud'), 1);
  assert.equal(row(env, 'pi_g').hold_free_pence, 0, 'none of the game sale was withdrawn');
  assert.equal((await P.balanceOf(env, 'u_maker')).available, 0, 'the game\'s £100 is held (was available)');
});

// ---- P0-05 ----------------------------------------------------------------------------------------------------------
const radarFetch = (level) => async (url) => String(url).includes('/payment_intents/')
  ? Response.json({ latest_charge: { outcome: { risk_level: level, type: 'authorized' }, payment_method_details: { card: { fingerprint: null } }, balance_transaction: { id: 'txn_1', amount: 1000, fee: 35, net: 965, currency: 'gbp', available_on: 0 } } })
  : Response.json({});
test('P0-05/R03: Radar says highest, then the risk check fails: the fee is not booked, the sale stays held, and the next run holds it for Radar', async () => {
  const env = await sale();
  Object.assign(env, { STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_API_BASE: 'https://stripe.test' });
  assert.equal(row(env).risk_hold, null, 'the sale risk check passed');
  env.DB.sql.exec('UPDATE creator_ledger SET available_at = 0');
  const real = globalThis.fetch; globalThis.fetch = radarFetch('highest');
  try {
    const prep = env.DB.prepare; let fail = true;
    env.DB.prepare = (q) => fail && /SET radar_level = \?/.test(q) ? { bind: () => ({ run: async () => { throw new Error('D1_ERROR: timeout'); } }) } : prep(q);
    await P.fillProcessingFees(env, 10);
    assert.equal(row(env).processing_cents, null, 'the fee waits for the check');
    assert.equal((await P.balanceOf(env, 'u_maker')).available, 0, 'held meanwhile (was £8.50 available)');
    fail = false; env.DB.prepare = prep;
    await P.fillProcessingFees(env, 10);
  } finally { globalThis.fetch = real; }
  assert.match(row(env).risk_hold, /Radar rated the payment highest/);
  assert.equal(row(env).processing_cents, 35);
  assert.equal((await P.balanceOf(env, 'u_maker')).available, 0);
});

test('P0-05/R04: a risk re-check that clears does not release a sale still held for being settled in USD', async () => {
  const env = await sale();
  env.DB.sql.exec('UPDATE creator_ledger SET available_at = 0');
  // the risk check failed (pending), and the sale is also settled in USD
  env.DB.sql.exec(`UPDATE purchases SET risk_hold = '${E.RISK_PENDING}', created_at = 0`); env.DB.sql.exec('UPDATE creator_ledger SET evidence_hold = 1');
  await P.holdForSettlement(env, 'game', row(env).id, 'settled in USD: txn_x');
  await E.retrySaleRisk(env, 10);
  assert.equal(row(env).risk_hold, null);
  assert.match(row(env).settlement_issue, /settled in USD/);
  assert.equal((await P.balanceOf(env, 'u_maker')).available, 0, 'still held for the settlement (was £8.50)');
  await P.releaseSettlementHold(env, 'game', row(env).id, 'checked');
  assert.equal((await P.balanceOf(env, 'u_maker')).available, 850);
});

// ---- P0-06 / P0-07 / P0-08 / P1-15 ----------------------------------------------------------------------------------
const F = await import('../src/settlement.ts');
const L = await import('../src/locks.ts');
const ST = await import('../src/settings.ts');
async function authorisedW(env, wise, pence = 10200) {
  await P.seedFixtureCreator(env, 'admin', 'u_maker');
  await P.bindRecipient(env, S, 'u_maker', { type: 'sort_code', details: { sortCode: '040004', accountNumber: '12345678' } }, wise);
  env.DB.sql.exec('UPDATE payout_profiles SET recipient_usable_at = 0');
  for (let i = 0; i < 12; i++) await sellW(env);
  env.DB.sql.exec('UPDATE creator_ledger SET available_at = 0');
  const q = await P.requestPayout(env, S, 'u_maker', pence, wise);
  await P.authorizePayout(env, 'u_maker', q.id, wise);
  return q.id;
}
test('P0-06: a run whose lease ran out (and another run took it) during the last balance call does not fund', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true), id = await authorisedW(env, wise);
  const cash = wise.cash, real = wise.gbpBalance.bind(wise);
  // the last outside call before funding: the lease runs out and another consumer takes it; an admin suspends the account
  let calls = 0;
  wise.gbpBalance = async () => { const v = await real(); if (++calls < 2) return v; env.DB.sql.exec("UPDATE job_locks SET expires_at = 0"); await L.acquire(env, 'payouts', 300000); env.DB.sql.exec("UPDATE users SET status = 'suspended' WHERE id = 'u_maker'"); return v; };
  const out = await P.runPayouts(env, S, wise);
  assert.equal(payout(env, id).funded_at, null, 'not funded (was funded £100.20)');
  assert.equal(wise.cash, cash);
  assert.ok(out.lease_lost || out.prefund_hold || out.raced, JSON.stringify(out));
});

test('P0-06: payouts switched off while the transfer was being created: not funded', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true), id = await authorisedW(env, wise);
  const cash = wise.cash, real = wise.createTransfer.bind(wise);
  await ST.putSettings(env, { payouts_enabled: true });
  wise.createTransfer = async (a) => { const t = await real(a); await ST.putSettings(env, { payouts_enabled: false }); return t; };
  await P.runPayouts(env, S, wise);
  assert.equal(payout(env, id).funded_at, null);
  assert.equal(wise.cash, cash);
});

test('P0-07: a quote that fell from £102 to less waits for its own confirmation; sending the old request again does not authorise it', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true);
  await P.seedFixtureCreator(env, 'admin', 'u_maker');
  await P.bindRecipient(env, S, 'u_maker', { type: 'sort_code', details: { sortCode: '040004', accountNumber: '12345678' } }, wise);
  for (let i = 0; i < 12; i++) await sellW(env);
  env.DB.sql.exec('UPDATE creator_ledger SET available_at = 0');
  const q = await P.requestPayout(env, S, 'u_maker', 10200, wise);
  env.DB.sql.prepare('UPDATE payouts SET quote_expires_at = 1, target_estimate = target_estimate + 500 WHERE id = ?').run(q.id);   // the quote they saw delivered £5 more
  const first = await P.authorizePayout(env, 'u_maker', q.id, wise, S, { quote: q.quote_ref, receive: q.estimated_receipt + 500 });
  assert.equal(first.authorized, false);
  // the same request again: refused, nothing reserved
  await assert.rejects(P.authorizePayout(env, 'u_maker', q.id, wise, S, { quote: q.quote_ref, receive: q.estimated_receipt + 500 }), (e) => e.code === 'quote_changed');
  await assert.rejects(P.authorizePayout(env, 'u_maker', q.id, wise, S), (e) => e.code === 'quote_changed');
  assert.equal(payout(env, q.id).status, 'reauth');
  // confirming the new quote they were shown authorises it
  assert.equal((await P.authorizePayout(env, 'u_maker', q.id, wise, S, { quote: first.quote.quote_ref })).authorized, true);
});

test('P0-07: the transfer Wise creates delivers less than authorised (EUR 117 → 112): its first funding does not happen', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true), id = await authorisedW(env, wise);
  const cash = wise.cash, real = wise.createTransfer.bind(wise);
  wise.createTransfer = async (a) => { const t = await real(a); t.targetValue = payout(env, id).min_receipt - 500; return t; };
  assert.equal((await P.runPayouts(env, S, wise)).below_authorized, 1);
  assert.equal(payout(env, id).status, 'canceled');
  assert.equal(payout(env, id).funded_at, null);
  assert.equal(wise.cash, cash);
  assert.equal((await P.balanceOf(env, 'u_maker')).available, 10200);
  balanced(env);
});

test('P0-07 / A-11: a refreshed quote whose fee jumped from 20p to £20 is not used', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true), id = await authorisedW(env, wise);
  env.DB.sql.prepare('UPDATE payouts SET quote_expires_at = 1 WHERE id = ?').run(id);
  const real = wise.quote.bind(wise);
  wise.quote = async (a) => { const q = await real(a); return { ...q, fee: 2000 }; };
  const cash = wise.cash;
  const out = await P.runPayouts(env, S, wise);
  assert.equal(out.route_cost, 1, JSON.stringify(out));
  assert.equal(payout(env, id).status, 'canceled');
  assert.equal(wise.cash, cash);
  assert.equal((await P.balanceOf(env, 'u_maker')).available, 10200);
});

async function settling(env, wise) {
  for (const [k, v] of Object.entries({ payouts_enabled: true, payout_reserve_floor_set: true, payout_reserve_floor_cents: 100000, payout_first_review: false, new_creator_reserve_set: true }))
    env.DB.sql.prepare('INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, 0)').run(k, JSON.stringify(v));
  env.DB.sql.exec("UPDATE users SET email = 'm@studio.test' WHERE id = 'u_maker'");
  await P.seedFixtureCreator(env, 'admin', 'u_maker');
  await P.bindRecipient(env, S, 'u_maker', { type: 'sort_code', details: { sortCode: '040004', accountNumber: '12345678' } }, wise);
  env.DB.sql.exec('UPDATE payout_profiles SET recipient_usable_at = 0');
  for (let i = 0; i < 20; i++) await sellW(env);
  env.DB.sql.exec('UPDATE creator_ledger SET available_at = 0, created_at = 0');
  await F.startSettlement(env, 'admin', 'u_maker', 'Agreement ended');
  const q = await P.requestPayout(env, S, 'u_maker', 17000, wise, { final: true });
  await P.authorizePayout(env, 'u_maker', q.id, wise);
  return q;
}
test('P0-08: a final settlement cancelled after its £170 payment was authorised: nothing is paid', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true), q = await settling(env, wise);
  const cash = wise.cash;
  await F.cancelSettlement(env, 'admin', 'u_maker', 'mistake');
  await P.runPayouts(env, S, wise);
  assert.equal(payout(env, q.id).status, 'canceled');
  assert.equal(payout(env, q.id).funded_at, null);
  assert.equal(wise.cash, cash, 'was funded £170.20');
  balanced(env);
});

test('P0-08: cancelled after the transfer was created but before funding: cancelled at Wise, nothing paid', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true), q = await settling(env, wise);
  wise.fundAnswer = { status: 'REJECTED', errorCode: 'balance.insufficient-funds' };
  await P.runPayouts(env, S, wise);
  assert.ok(payout(env, q.id).wise_transfer_id);
  const cash = wise.cash;
  await F.cancelSettlement(env, 'admin', 'u_maker', 'mistake');
  await P.runPayouts(env, S, wise);
  assert.equal(payout(env, q.id).status, 'canceled');
  assert.equal(payout(env, q.id).funded_at, null);
  assert.equal(wise.cash, cash);
});

test('P1-15: a final payment whose new amount waits for confirmation gets a fresh one-time link', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true), q = await settling(env, wise);
  const before = env.DB.sql.prepare("SELECT link_hash, link_sent_at FROM final_settlements").get();
  env.DB.sql.exec("UPDATE final_settlements SET link_hash = NULL, link_expires_at = NULL");   // spent by the authorisation
  env.DB.sql.prepare("UPDATE payouts SET status = 'reauth', hold_reason = 'quote_changed', action_due_at = ? WHERE id = ?").run(Date.now() + 86400000, q.id);
  await F.settlementRounds(env, S);
  const after = env.DB.sql.prepare("SELECT link_hash, links_sent FROM final_settlements").get();
  assert.ok(after.link_hash, 'a new link (was none: the creator could not confirm)');
  assert.equal(after.links_sent, 2);
  void before;
});

// ---- second report (full audit, base ba65f61): A-04 / A-05 ----------------------------------------------------------
test('A-04: one creator\'s withdrawal held before funding for a risk review does not take the cash another creator\'s withdrawal needs', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true), id = await authorisedW(env, wise);
  env.DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_bad', 'bad@x.test', 'Bad', '', 'user', 'active', 0)");
  env.DB.sql.exec("INSERT INTO payouts (id, user_id, amount_pence, withholding_pence, net_pence, status, recipient_id, target_currency, final, requested_at, updated_at, source_debit_pence, wise_transfer_id, hold_reason) VALUES ('po_bad', 'u_bad', 50000, 0, 50000, 'funding', 'r_bad', 'GBP', 0, 1, 1, 50020, '999999', 'prefund:risk_review')");
  wise.cash = 100000 + 10220 + 100;   // the floor, this withdrawal and a little
  await P.runPayouts(env, S, wise);
  assert.ok(payout(env, id).funded_at, 'funded (was held for insufficient cash)');
});

test('A-04: a transfer made earlier that waits for cash keeps its place: a newer, smaller withdrawal does not go first', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true), id = await authorisedW(env, wise);
  wise.fundAnswer = { status: 'REJECTED', errorCode: 'balance.insufficient-funds' };
  await P.runPayouts(env, S, wise);
  env.DB.sql.prepare("UPDATE payouts SET hold_reason = 'insufficient_cash', requested_at = 1, authorized_at = ? WHERE id = ?").run(Date.now() - 10 * 86400000, id);
  // a newer request by another creator, fundable by itself
  env.DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_new', 'new@x.test', 'New', '', 'user', 'active', 0)");
  env.DB.sql.exec(`INSERT INTO payouts (id, user_id, amount_pence, withholding_pence, net_pence, status, recipient_id, target_currency, final, requested_at, updated_at, source_debit_pence, quote_id, quote_expires_at) VALUES ('po_new', 'u_new', 5000, 0, 5000, 'authorized', 'r_new', 'GBP', 0, ${Date.now()}, ${Date.now()}, 5020, 'q', ${Date.now() + 3600000})`);
  wise.cash = 100000 + 6000;   // room for the newer £50, not for the older £102
  const out = await P.runPayouts(env, S, wise);
  assert.equal(payout(env, id).funded_at, null);
  assert.equal(env.DB.sql.prepare("SELECT status FROM payouts WHERE id = 'po_new'").get().status, 'authorized', 'waits behind the older one');
  assert.ok(out.queued >= 1, JSON.stringify(out));
  assert.ok(payout(env, id).wait_alerted_at, 'the long wait is reported');
});

test('review 2026-12-15: a funding retried out of order (after a refusal) leaves the cash an older waiting withdrawal needs', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true), id = await authorisedW(env, wise);
  wise.fundAnswer = { status: 'REJECTED', errorCode: 'balance.insufficient-funds' };
  await P.runPayouts(env, S, wise);
  assert.ok(payout(env, id).wise_transfer_id);
  // its funding was refused for another reason and is retried on its own, ahead of the cash queue
  env.DB.sql.prepare("UPDATE payouts SET hold_reason = 'fund_refused:1' WHERE id = ?").run(id);
  // an older withdrawal by another creator, its transfer made, waiting only for cash (£500)
  env.DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_old', 'old@x.test', 'Old', '', 'user', 'active', 0)");
  env.DB.sql.exec("INSERT INTO payouts (id, user_id, amount_pence, withholding_pence, net_pence, status, recipient_id, target_currency, final, requested_at, updated_at, source_debit_pence, wise_transfer_id, hold_reason) VALUES ('po_old', 'u_old', 50000, 0, 50000, 'funding', 'r_old', 'GBP', 0, 1, 1, 50020, '777777', 'insufficient_cash')");
  wise.cash = 100000 + 10220 + 100;   // the floor and the newer £102 only, not the older £500 as well
  await P.runPayouts(env, S, wise);
  assert.equal(payout(env, id).funded_at, null, 'the newer one does not take the cash first');
  assert.equal(payout(env, id).hold_reason, 'insufficient_cash');
  // with cash for both, it goes
  env.DB.sql.exec("UPDATE payouts SET status = 'canceled' WHERE id = 'po_old'");
  await P.runPayouts(env, S, wise);
  assert.ok(payout(env, id).funded_at);
});

test('A-05: a funding whose answer was lost, then cancelled at Wise, is not given back as unfunded; the refund books what came back', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true), id = await authorisedW(env, wise);
  wise.failNext.fund = 'unknown';
  await P.runPayouts(env, S, wise);
  const t = payout(env, id).wise_transfer_id;
  assert.equal(payout(env, id).hold_reason, 'fund_unknown');
  wise.simulate(t, 'cancelled');
  await P.runPayouts(env, S, wise);
  assert.notEqual(payout(env, id).status, 'failed', 'not closed as never funded');
  assert.equal((await P.balanceOf(env, 'u_maker')).available, 0, 'nothing given back yet (was £102)');
  // Wise refunds £85 of it (intermediary fees kept)
  wise.simulate(t, 'funds_refunded');
  assert.equal(await P.wiseEvent(env, S, 'd_x', t, 'funds_refunded', wise, { type: 'transfers#refund', refundAmount: 85.00, refundCurrency: 'GBP' }), 'returned');
  assert.equal(payout(env, id).status, 'returned');
  assert.equal((await P.balanceOf(env, 'u_maker')).available, 8500);
  balanced(env);
});

// ==== Stage 2: checkout, licenses, refunds and disputes ===============================================================
const LC = await import('../src/license.ts');
const G = await import('../src/give-back.ts');
const CP = await import('../src/coupons.js');
const { orderMismatch } = await import('../src/checkout-checks.ts');
const api = () => readApiSources();
const LS = { ...S, license_term_cents: 1000, license_lifetime_cents: 5000, license_term_days: 365 };

test('P1-01: a previous checkout that cannot be read is not followed by a second order and session', () => {
  const a = api(), body = a.slice(a.indexOf('async function openCheckout()'), a.indexOf('export async function blockedRefund('));
  assert.match(body, /if \(!old\) \{\s+throw new AppError\(503, [^)]*'checkout_unknown'\)/);
  assert.ok(body.indexOf("'checkout_unknown'") < body.indexOf('INSERT INTO orders'), 'refused before a new order is written');
});

test('P1-02: a session paid at another total, or for another buyer or item, does not match its order', () => {
  const order = { amount_pence: 1000, kind: 'game', user_id: 'u_b', project_id: 'g1', beneficiary_id: 'u_b', currency: 'gbp' };
  const ses = (o = {}) => ({ id: 'cs_1', amount_subtotal: 1000, amount_total: 1000, metadata: { kind: 'game', user_id: 'u_b', project_id: 'g1' }, ...o });
  assert.equal(orderMismatch(ses(), order, 'ord_1', 'gbp'), null);
  assert.match(orderMismatch(ses({ amount_total: 500 }), order, 'ord_1', 'gbp'), /total 500/, 'a £10 subtotal charged £5');
  assert.ok(orderMismatch(ses({ metadata: { kind: 'game', user_id: 'u_x', project_id: 'g1' } }), order, 'ord_1', 'gbp'));
  assert.ok(orderMismatch(ses({ metadata: { kind: 'game', user_id: 'u_b', project_id: 'g2' } }), order, 'ord_1', 'gbp'));
  const lic = { ...order, kind: 'license', project_id: null, amount_pence: 5000 };
  assert.match(orderMismatch({ id: 'cs_l', amount_subtotal: 1000, amount_total: 1000, metadata: { kind: 'creator_fee', user_id: 'u_b', plan: 'lifetime' } }, lic, 'ord_l', 'gbp'), /differs/, 'a £50 lifetime order paid £10');
  // a license payment that does not match is refunded, not granted
  assert.match(api(), /const r = off\s*\?\s*'already_licensed'\s*:\s*await grantLicense\(/);
});

test('P1-03 / A-13: a duplicate payment given back is in the books until its refund succeeds; a refund that fails puts it back', async () => {
  const env = await sale();
  await G.recordGiveBack(env, { userId: 'u_buyer', sessionId: 'cs_2', paymentIntent: 'pi_2', amount: 1000, currency: 'gbp' });
  await G.recordGiveBack(env, { userId: 'u_buyer', sessionId: 'cs_2', paymentIntent: 'pi_2', amount: 1000, currency: 'gbp' });   // a replay adds nothing
  const before = journalBy(env).stripe_clearing;
  assert.equal(journalBy(env).refund_payable, -1000, 'owed back to the buyer');
  await R.recordStripeRefund(env, { id: 're_2', status: 'pending', amount: 1000, currency: 'gbp', payment_intent: 'pi_2' });
  assert.equal(await G.followGiveBack(env, 'pi_2'), 'refunding', 'pending is not refunded');
  await R.recordStripeRefund(env, { id: 're_2', status: 'succeeded', amount: 1000, currency: 'gbp', payment_intent: 'pi_2' });
  assert.equal(await G.followGiveBack(env, 'pi_2'), 'refunded');
  assert.equal(journalBy(env).refund_payable, 0);
  assert.equal(journalBy(env).stripe_clearing, before - 1000);
  await R.recordStripeRefund(env, { id: 're_2', status: 'failed', amount: 1000, currency: 'gbp', payment_intent: 'pi_2' });
  assert.equal(await G.followGiveBack(env, 'pi_2'), 'refunding');
  assert.equal(journalBy(env).refund_payable, -1000, 'the money is still the buyer\'s');
  balanced(env);
  // the second payment's own insert cannot fail on a race with the return page
  assert.doesNotMatch(api(), /await env\.DB\.prepare\("INSERT INTO (skill_)?purchases \(id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, payment_intent, status, created_at, refunded_at/);
});

test('A-13: Stripe\'s processing fee is booked for a license and for a payment given back', async () => {
  const env = await sale();
  await LC.grantLicense(env, LS, 'u_buyer', 'term', 'stripe', 'cs_lic', 1000, false, { currency: 'gbp', paymentIntent: 'pi_lic' });
  await G.recordGiveBack(env, { userId: 'u_buyer', sessionId: 'cs_2', paymentIntent: 'pi_2', amount: 1000, currency: 'gbp' });
  const was = globalThis.fetch, base = { ...env, STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_API_BASE: 'https://stripe.test' };
  globalThis.fetch = async () => Response.json({ latest_charge: { balance_transaction: { id: 'txn', amount: 1000, fee: 35, net: 965, currency: 'gbp' } } });
  try { assert.equal(await P.fillPaymentFees(base), 2); assert.equal(await P.fillPaymentFees(base), 0, 'once'); }
  finally { globalThis.fetch = was; }
  assert.equal(env.DB.sql.prepare("SELECT COALESCE(SUM(amount), 0) AS n FROM finance_journal WHERE kind = 'stripe_fee' AND ref IN (SELECT id FROM payments)").get().n, 0);
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM finance_journal WHERE kind = 'stripe_fee' AND account = 'provider_expense' AND amount = 35 AND ref IN (SELECT id FROM payments)").get().n, 2);
  balanced(env);
});

test('A-03: a license paid in USD under Adaptive Pricing and refunded in full ends the license and its books', async () => {
  const env = await sale();
  await LC.grantLicense(env, LS, 'u_buyer', 'lifetime', 'stripe', 'cs_lic', 1000, false, { currency: 'gbp', taxCents: 167, paymentIntent: 'pi_lic', presentment: { currency: 'usd', amount: 1300 } });
  const pay = env.DB.sql.prepare("SELECT id, user_id, status, amount_cents, currency FROM payments WHERE provider_ref = 'cs_lic'").get();
  assert.equal(env.DB.sql.prepare("SELECT creator FROM users WHERE id = 'u_buyer'").get().creator, 1);
  // two USD refunds: $6.50 then $6.50
  await R.recordStripeRefund(env, { id: 're_a', status: 'succeeded', amount: 650, currency: 'usd', payment_intent: 'pi_lic' });
  assert.equal(await LC.followLicenseRefunds(env, pay, 'pi_lic'), 'none', 'half refunded keeps the license');
  assert.equal(env.DB.sql.prepare("SELECT SUM(amount) AS n FROM finance_journal WHERE ref = ? AND account = 'stripe_clearing'").get(pay.id).n, 500, 'half of £10 booked out (was nothing)');
  await R.recordStripeRefund(env, { id: 're_b', status: 'succeeded', amount: 650, currency: 'usd', payment_intent: 'pi_lic' });
  assert.equal(await LC.followLicenseRefunds(env, pay, 'pi_lic'), 'revoked');
  assert.equal(env.DB.sql.prepare("SELECT creator FROM users WHERE id = 'u_buyer'").get().creator, 0);
  const lic = Object.fromEntries(env.DB.sql.prepare("SELECT account, SUM(amount) AS s FROM finance_journal WHERE ref = ? GROUP BY account").all(pay.id).map((r) => [r.account, r.s]));
  assert.deepEqual(lic, { platform_license: 0, stripe_clearing: 0, tax_payable: 0 });
});

test('P1-06: a license grant recorded by a call that stopped before the account was updated is applied by the next delivery', async () => {
  const env = await sale();
  assert.equal(await LC.grantLicense(env, LS, 'u_buyer', 'lifetime', 'stripe', 'cs_lic', 5000, false, { currency: 'gbp' }), 'granted');
  env.DB.sql.exec("UPDATE users SET creator = 0, creator_plan = NULL WHERE id = 'u_buyer'");   // the stop
  assert.equal(await LC.grantLicense(env, LS, 'u_buyer', 'lifetime', 'stripe', 'cs_lic', 5000, false, { currency: 'gbp' }), 'exists');
  const u = env.DB.sql.prepare("SELECT creator, creator_plan FROM users WHERE id = 'u_buyer'").get();
  assert.deepEqual([u.creator, u.creator_plan], [1, 'lifetime']);
  // the grant and the account are one batch
  assert.match(src('license.ts'), /\[r\] = await env\.DB\.batch\(\[ins, [^\n]*syncLicenseStmt\(env, userId\)\]\)/);
});

test('P1-06: a second chargeback after a won first one takes the license sale out of the books again', async () => {
  const env = await sale();
  await LC.grantLicense(env, LS, 'u_buyer', 'lifetime', 'stripe', 'cs_lic', 5000, false, { currency: 'gbp' });
  const id = env.DB.sql.prepare("SELECT id FROM payments WHERE provider_ref = 'cs_lic'").get().id;
  const lic = () => env.DB.sql.prepare("SELECT COALESCE(SUM(amount), 0) AS n FROM finance_journal WHERE ref = ? AND account = 'stripe_clearing'").get(id).n;
  await LC.bookLicenseChange(env, id, 'license_dispute', 'dp_1');
  await LC.bookLicenseChange(env, id, 'license_dispute_won', 'dp_1');
  assert.equal(lic(), 5000);
  await LC.bookLicenseChange(env, id, 'license_dispute', 'dp_2');
  assert.equal(lic(), 0, 'was £50 left in Stripe clearing');
  balanced(env);
});

test('P1-04: an older checkout expiring does not end the code\'s hold of the buyer\'s newer checkout', async () => {
  const env = await sale(), db = env.DB;
  db.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_b2', 'b2@x.test', 'B2', '', 'user', 'active', 0)");
  const game = db.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get();
  const cp = await CP.createDiscount(db, game, { code: 'ONCE', percent_off: 25, max_uses: 1, days: 30 });
  await CP.checkDiscount(db, 'once', game, 'u_buyer');
  await CP.holdFor(db, cp.id, 'u_buyer', 'cs_old').run();
  await CP.checkDiscount(db, 'once', game, 'u_buyer');          // a new checkout later
  await CP.holdFor(db, cp.id, 'u_buyer', 'cs_new').run();
  await CP.releaseHold(db, cp.id, 'u_buyer', 'cs_old');           // the old session's expiry event
  await assert.rejects(CP.checkDiscount(db, 'once', game, 'u_b2'), (e) => e.code === 'bad_code', 'the one use stays held for the newer checkout');
  await CP.releaseHold(db, cp.id, 'u_buyer', 'cs_new');
  assert.ok(await CP.checkDiscount(db, 'once', game, 'u_b2'), 'its own expiry frees it');
});

test('P1-05: a Worker stopped while redeeming a key leaves the key unused, and the retry gets the game', async () => {
  const env = await sale(), db = env.DB;
  db.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_k', 'k@x.test', 'K', '', 'user', 'active', 0)");
  const game = db.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get();
  const { codes } = await CP.createKeys(db, game, { count: 1 });
  const real = db.prepare;
  db.prepare = (q) => { const st = real(q); if (/INSERT INTO purchases|uses = uses - 1/.test(q)) { const w = (s) => ({ ...s, bind: (...a) => w(s.bind(...a)), run: async () => { throw new Error('worker stopped'); } }); return w(st); } return st; };
  await assert.rejects(CP.redeemKey(db, codes[0], 'u_k'));
  db.prepare = real;
  assert.equal(db.sql.prepare("SELECT uses FROM coupons WHERE kind = 'key'").get().uses, 0, 'the key was not used up');
  const r = await CP.redeemKey(db, codes[0], 'u_k');
  assert.equal(r.project_id, 'g1');
  assert.equal(db.sql.prepare("SELECT COUNT(*) AS n FROM purchases WHERE user_id = 'u_k' AND status = 'paid'").get().n, 1);
});

test('P1-07: a dispute event is acted on only from the dispute as Stripe has it now; a failed read retries the event', () => {
  const a = api();
  assert.doesNotMatch(a, /\/disputes\/\$\{encodeURIComponent\(o\.id\)\}`\)\.catch\(\(\) => o as StripeDispute\)/);
  assert.match(a, /const d = await stripe<StripeDispute>\(env, 'GET', `\/disputes\/\$\{encodeURIComponent\(o\.id\)\}`\);/);
});

test('P1-08 / A-12: a chargeback won late after the buyer bought the game again restores the creator\'s share without failing', async () => {
  const env = await sale();
  assert.equal(await E.applyDispute(env, dispute('needs_response')), 'held');
  assert.equal(await E.applyDispute(env, dispute('lost', { balance_transactions: [{ id: 'txn_d', amount: -1000, currency: 'gbp' }] })), 'lost');
  await E.recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 1000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_2', paymentIntent: 'pi_2' });
  await E.applyDispute(env, dispute('won', { balance_transactions: [{ id: 'txn_d', amount: -1000, currency: 'gbp' }, { id: 'txn_w', amount: 1000, currency: 'gbp' }] }));
  assert.equal(row(env).status, 'won_duplicate');
  assert.equal(share(env), 850, 'the first sale\'s share is back');
  assert.equal(row(env, 'pi_2').status, 'paid', 'the buyer keeps the newer copy');
  balanced(env);
});

test('P1-10: a refund mail that failed is sent again later, and only the one that failed', async () => {
  const { devOutbox } = await import('../src/mail.ts');
  const env = await sale(), p = row(env);
  env.DB.sql.prepare("INSERT INTO refund_requests (id, purchase_id, user_id, project_id, owner_id, price_cents, status, played_seconds, bought_at, created_at, decided_at) VALUES ('rq', ?, 'u_buyer', 'g1', 'u_maker', 1000, 'refunded', 0, 0, ?, ?)").run(p.id, Date.now() - 3600_000, Date.now() - 3600_000);
  // no mail service: nothing goes out, nothing is marked sent
  await R.notifyRefundDecision(env, 'rq');
  assert.equal(env.DB.sql.prepare("SELECT notice_sent FROM refund_requests WHERE id = 'rq'").get().notice_sent, 0);
  // ten minutes on, with mail working
  Object.assign(env, { DEV_MAIL: '1', DEPLOY_DRIVER: 'local', PUBLIC_ORIGIN: 'https://hearthcade.test' });
  env.DB.sql.exec(`UPDATE refund_requests SET notified_at = ${Date.now() - 11 * 60_000}`);
  const n0 = devOutbox.length;
  assert.equal(await R.refundNoticesDue(env), 1);
  assert.equal(devOutbox.length - n0, 2, 'buyer and creator');
  env.DB.sql.exec(`UPDATE refund_requests SET notified_at = ${Date.now() - 11 * 60_000}`);
  assert.equal(await R.refundNoticesDue(env), 0, 'nothing twice');
});

test('P1-12: a half-refunded sale waiting on a new refund request does not take its earlier refund out of another sale', async () => {
  const env = await sale();
  await E.recordPurchase(env, S, { userId: 'u_other', projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 1400, currency: 'gbp', provider: 'stripe', providerRef: 'cs_9', paymentIntent: 'pi_9' });
  assert.equal(await E.partialRefund(env, 'pi_1', 500), true);
  env.DB.sql.prepare("INSERT INTO refund_requests (id, purchase_id, user_id, project_id, owner_id, price_cents, status, played_seconds, bought_at, created_at) VALUES ('rq', ?, 'u_buyer', 'g1', 'u_maker', 1000, 'pending', 0, 0, 0)").run(row(env).id);
  env.DB.sql.exec('UPDATE creator_ledger SET evidence_hold = 0');
  const b = await P.balanceOf(env, 'u_maker', Date.now() + 90 * 86400000);
  assert.equal(b.available, share(env, 'pi_9'), 'the other sale is available in full (was £7.65 of £11.90)');
  assert.equal(b.held, share(env, 'pi_1'), 'what is held is what is left of the waiting sale');
});

// ==== Stage 3: payouts, cash matching, sanctions, takedown holds, risk jobs ==========================================
const CA = await import('../src/cash.ts');
const SX = await import('../src/sanctions.ts');
const RK = await import('../src/risk.ts');
const TK = await import('../src/takedown.ts');
const withStripe = (env) => Object.assign(env, { STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_API_BASE: 'https://stripe.test' });
const chargeOf = (amount, fee = 35) => async () => Response.json({ latest_charge: { balance_transaction: { id: 'txn', amount, fee, net: amount - fee, currency: 'gbp' }, outcome: { risk_level: 'normal' } } });

test('P1-13: a sale older than 30 days whose fee was never read is checked; a charge that settled less than the sale is held', async () => {
  const env = withStripe(await sale(20000));
  env.DB.sql.exec(`UPDATE purchases SET created_at = ${Date.now() - 40 * 86400000}`);
  const was = globalThis.fetch;
  globalThis.fetch = chargeOf(10000);
  try { await P.fillProcessingFees(env); } finally { globalThis.fetch = was; }
  const r = row(env);
  assert.match(String(r.settlement_issue), /settled £100\.00, not the sale's £200\.00/, 'was never looked at');
  env.DB.sql.exec('UPDATE creator_ledger SET available_at = 0, evidence_hold = 0');
  assert.equal((await P.balanceOf(env, 'u_maker')).available, 0, 'not paid out');
});

test('P1-14 / A-10: a return booked before its amount was known follows Wise\'s figure: the fee that came back too, and £95 → £90 → £95 → £90', async () => {
  const env = await wiseWorld(), wise = W.mockWise(true);
  const { id, t } = await sentPayout(env, wise, 10200, 20);
  wise.simulate(t, 'funds_refunded');
  assert.equal(await P.wiseEvent(env, S, 'd_r0', t, 'funds_refunded', wise, {}), 'refund_pending');
  env.DB.sql.prepare('UPDATE payouts SET hold_reason = ? WHERE id = ?').run(`refund_wait:${Date.now() - 2 * 3600_000}`, id);
  assert.equal(await P.wiseEvent(env, S, 'd_r0b', t, 'funds_refunded', wise, {}), 'returned');   // no amount after an hour: the net is booked
  const p0 = payout(env, id), cashBack = () => env.DB.sql.prepare("SELECT COALESCE(SUM(amount), 0) AS n FROM finance_journal WHERE ref = ? AND account = 'wise_cash' AND (kind = 'payout_returned' OR kind LIKE 'payout_return_fix:%')").get(id).n;
  const all = p0.source_debit_pence / 100;
  assert.ok(p0.source_debit_pence > p0.net_pence, 'the mock charges a fee');
  await P.wiseEvent(env, S, 'd_r1', t, 'funds_refunded', wise, { type: 'transfers#refund', refundAmount: all, refundCurrency: 'GBP' });
  assert.equal(cashBack(), p0.source_debit_pence, 'all of it is back in Wise cash (was the net only)');
  assert.equal(payout(env, id).returned_pence, p0.net_pence, 'the creator gets their net');
  for (const [k, v] of [['d_a', 95], ['d_b', 90], ['d_c', 95], ['d_d', 90]]) await P.wiseEvent(env, S, k, t, 'funds_refunded', wise, { type: 'transfers#refund', refundAmount: v, refundCurrency: 'GBP' });
  assert.equal(cashBack(), 9000);
  assert.equal(payout(env, id).returned_pence, 9000);
  assert.equal(env.DB.sql.prepare("SELECT COALESCE(SUM(amount_cents), 0) AS n FROM creator_ledger WHERE ref = ? AND kind = 'payout_returned'").get(id).n, p0.amount_pence - (p0.net_pence - 9000));
  balanced(env);
});

test('P1-16: a Wise credit that landed 12 days ago and reached us late is not taken for today\'s Stripe payout of the same amount', async () => {
  const env = await sale();
  await CA.stripePayoutPaid(env, { id: 'po_1', amount: 20000, currency: 'gbp', arrival_date: Math.floor(Date.now() / 1000) });
  const old = new Date(Date.now() - 12 * 86400000).toISOString();
  assert.equal(await CA.wiseBalanceUpdate(env, 'd_old', { step_id: 's_old', occurred_at: old, amount: 200, currency: 'GBP', transaction_type: 'credit', channel_name: 'TRANSFER' }), 'unmatched');
  assert.equal(await CA.wiseBalanceUpdate(env, 'd_new', { step_id: 's_new', occurred_at: new Date().toISOString(), amount: 200, currency: 'GBP', transaction_type: 'credit', channel_name: 'TRANSFER' }), 'matched');
  assert.equal(env.DB.sql.prepare("SELECT wise_credit FROM stripe_payouts WHERE id = 'po_1'").get().wise_credit, 'd_new');
});

test('P1-17: a credit with no stable identity is never matched automatically, so two deliveries cannot claim two payouts', async () => {
  const env = await sale();
  await CA.stripePayoutPaid(env, { id: 'po_a', amount: 5000, currency: 'gbp', arrival_date: Math.floor(Date.now() / 1000) });
  const c = { amount: 50, currency: 'GBP', transaction_type: 'credit', channel_name: 'TRANSFER' };
  assert.equal(await CA.wiseBalanceUpdate(env, 'd_1', c), 'unmatched_no_reference');
  await CA.stripePayoutPaid(env, { id: 'po_b', amount: 5000, currency: 'gbp', arrival_date: Math.floor(Date.now() / 1000) });
  assert.equal(await CA.wiseBalanceUpdate(env, 'd_2', c), 'unmatched_no_reference');
  await CA.reconcileCash(env);
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM stripe_payouts WHERE status = 'arrived'").get().n, 0);
});

test('P1-18: a list read while a refresh replaced it (fewer names than stored) is no list, never a clear screening', async () => {
  const env = await sale();
  env.DB.sql.exec("INSERT INTO sanctions_lists (version, hash, entries, names, source, fetched_at, current) VALUES ('v2', 'h', 3, 3, 'csl', 0, 1)");
  env.DB.sql.exec("INSERT INTO sanctions_names (version, uid, list, etype, name, norm, countries, programs, primary_name) VALUES ('v2', '1', 'SDN', 'individual', 'A B', 'a b', 'IR', 'X', 'A B')");
  assert.equal(await SX.currentList(env), null, 'one of three names read');
});

test('P1-19: a takedown whose hold failed half way holds the game\'s earnings until the scheduled job finishes it', async () => {
  const env = await sale();
  env.DB.sql.exec('UPDATE creator_ledger SET available_at = 0');
  const g = env.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get();
  await assert.rejects(TK.takedownGame(env, g, 'fraud', 'scam', 'admin', async () => { throw new Error('database error'); }));
  assert.equal(env.DB.sql.prepare("SELECT status FROM projects WHERE id = 'g1'").get().status, 'removed');
  assert.equal((await P.balanceOf(env, 'u_maker')).available, 0, 'not available while the hold is unfinished (was £8.50)');
  assert.equal(await RA.finishTakedownHolds(env), 1);
  assert.ok(row(env).risk_hold, 'held now');
  assert.equal((await P.balanceOf(env, 'u_maker')).available, 0);
});

const RS = { ...S, risk_model_enabled: true };
test('P1-20: an L3 case with a red line is due by the red line\'s review time', async () => {
  const env = await sale(), at = Date.now();
  env.DB.sql.exec(`INSERT INTO risk_signals (id, creator_id, code, family, strength, status, shadow, redline, episode, first_seen, last_seen) VALUES ('rs1', 'u_maker', 'x', 'payment', 'strong', 'active', 0, 1, 1, ${at}, ${at})`);
  env.DB.sql.exec(`INSERT INTO risk_cases (creator_id, level, manual_level, level_since, updated_at) VALUES ('u_maker', 0, 3, 0, 0)`);
  await RK.updateCase(env, 'u_maker', null, RS, at);
  const c = env.DB.sql.prepare('SELECT level, review_due_at FROM risk_cases').get();
  assert.equal(c.level, 3);
  assert.equal(c.review_due_at, at + RK.businessHours(at, Math.min(RS.risk_review_sla_hours_redline, RS.risk_review_sla_hours_l3)));
});

test('P1-21: money held on a case below L2 has a review deadline and shows as overdue when it passes', async () => {
  const env = await sale(), at = Date.now();
  env.DB.sql.exec("UPDATE purchases SET risk_hold = 'risk model: two weak facts on one sale'");
  env.DB.sql.exec(`INSERT INTO risk_cases (creator_id, level, level_since, updated_at) VALUES ('u_maker', 0, 0, 0)`);
  await RK.updateCase(env, 'u_maker', null, RS, at - 181 * 86400000);
  const c = env.DB.sql.prepare('SELECT level, review_due_at FROM risk_cases').get();
  assert.equal(c.level, 0);
  assert.ok(c.review_due_at && c.review_due_at < at, 'due long ago');
  assert.equal((await RA.riskQueue(env, {})).overdue, 1);
});

test('P1-22: a risk evaluation that fails stays queued and runs again; the plays query binds at most 100 values', async () => {
  const env = await sale();
  await RK.enqueueRisk(env, 'u_maker', 'sale');
  const real = env.DB.prepare;
  env.DB.prepare = (q) => { if (/FROM payout_recipients WHERE user_id/.test(q)) throw new Error('D1 too many SQL variables'); return real(q); };
  await RK.runRiskQueue(env, RS);
  env.DB.prepare = real;
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM risk_jobs WHERE creator_id = 'u_maker'").get().n, 1, 'kept (was deleted)');
  assert.match(src('risk.ts'), /const u = users\.slice\(i, i \+ 50\), g = projects\.slice\(j, j \+ 50\);/);
});

test('P1-23: a 429 asking for 60 seconds is not sent again at once; an event Stripe cannot answer for does not stop the others', async () => {
  const env = withStripe(await sale());
  let calls = 0;
  const was = globalThis.fetch;
  globalThis.fetch = async () => { calls++; return new Response('{}', { status: 429, headers: { 'retry-after': '60' } }); };
  const { stripe } = await import('../src/stripe.ts');
  try { await assert.rejects(stripe(env, 'GET', '/charges/ch_1'), (e) => e.code === 'stripe_unknown'); } finally { globalThis.fetch = was; }
  assert.equal(calls, 1, 'was 3 calls within 2 seconds');
  // the inbox: ev_bad's read times out, ev_ok behind it is still processed
  const { retryInbox } = await import('../src/stripe-inbox.ts');
  const old = Date.now() - 3600_000;
  env.DB.sql.exec(`INSERT INTO stripe_events (id, type, received_at, attempts) VALUES ('ev_bad', 'charge.refunded', ${old - 1}, 0), ('ev_ok', 'charge.refunded', ${old}, 0)`);
  const done = [];
  globalThis.fetch = async (u) => String(u).includes('ev_bad') ? (() => { throw new Error('timeout'); })() : Response.json({ id: 'ev_ok', type: 'charge.refunded' });
  try { await retryInbox(env, async (_e, ev) => { done.push(ev.id); }); } finally { globalThis.fetch = was; }
  assert.deepEqual(done, ['ev_ok']);
  assert.ok(env.DB.sql.prepare("SELECT retry_at FROM stripe_events WHERE id = 'ev_bad'").get().retry_at > Date.now(), 'waits its own time');
});

test('A-06: a transfer lookup that cannot read to the end of Wise\'s list is unknown, never "no transfer"', async () => {
  const env = { WISE_API_BASE: 'https://api.wise.test', WISE_API_TOKEN: 't', WISE_PROFILE_ID: '1' };
  const was = globalThis.fetch;
  let pages = 0;
  globalThis.fetch = async () => { pages++; return Response.json(Array.from({ length: 100 }, (_, i) => ({ id: pages * 1000 + i, status: 'outgoing_payment_sent', customerTransactionId: 'other' }))); };
  try { await assert.rejects(W.wise(env).findTransfer({ customerTransactionId: 'mine', quoteId: null, since: Date.now() }), (e) => e.code === 'wise_unknown'); }
  finally { globalThis.fetch = was; }
  assert.ok(pages > 5, 'reads past five pages');
});

test('A-07: a final settlement stays open while a sale is in dispute, and one closed before a late win opens again', async () => {
  const SE = await import('../src/settlement.ts');
  const env = await sale();
  env.DB.sql.exec(`INSERT INTO final_settlements (id, user_id, status, reason, recipient_id, email, created_by, created_at) VALUES ('fs1', 'u_maker', 'open', 'ended', 'r1', 'm@x.test', 'admin', 0)`);
  assert.equal(await E.applyDispute(env, dispute('needs_response')), 'held');
  // the sale's £8.50 is all there was, and the dispute took it: the balance is nil
  await SE.settlementRounds(env, S);
  assert.equal(env.DB.sql.prepare("SELECT status FROM final_settlements WHERE id = 'fs1'").get().status, 'open', 'not closed while the dispute is open');
  // closed earlier by the old rule, then the dispute is won
  env.DB.sql.exec(`UPDATE final_settlements SET status = 'done', closed_at = ${Date.now() - 1000}`);
  env.DB.sql.exec(`INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('u_maker', 'dispute_won', 850, 'x', 'won', 0, ${Date.now()}, 'gbp', 'won:x')`);
  const r = await SE.settlementRounds(env, S);
  assert.equal(r.reopened, 1);
  assert.equal(env.DB.sql.prepare("SELECT status FROM final_settlements WHERE id = 'fs1'").get().status, 'open');
});

// ----- stage 4: team members' payout changes (P1-24..P1-26, P2-09), admin MFA (P1-27/A-02), MCP scope (P1-28/A-14) -----
const D = await import('../src/payout-delegation.ts');
const FIN = JSON.stringify({ dev: 0, store: 0, buyers: 0, data: 0, pricing: 0, finance: 2, merge: false, publish: false });
async function team() {
  const DB = d1();
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_maker', 'm@x.test', 'Maker', '', 'user', 'active', 0), ('u_fin', 'f@x.test', 'Mei', '', 'user', 'active', 0)");
  DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'G', 'live', 1000, 0, 0)");
  DB.sql.prepare("INSERT INTO project_members (project_id, user_id, role, perms, added_by, created_at, updated_at) VALUES ('g1', 'u_fin', 'member', ?, 'u_maker', 0, 0)").run(FIN);
  const env = { DB, WISE_API_BASE: 'mock', STRIPE_SECRET_KEY: 'sk_test_x', DEV_MAIL: '1', DEPLOY_DRIVER: 'local' }, wise = W.mockWise(true);
  await P.seedFixtureCreator(env, 'admin', 'u_maker');
  await P.bindRecipient(env, S, 'u_maker', { type: 'sort_code', details: { sortCode: '040004', accountNumber: '87654321' } }, wise);
  return { env, wise, linked: env.DB.sql.prepare("SELECT wise_recipient_id AS r FROM payout_profiles WHERE user_id = 'u_maker'").get().r };
}
const IBAN = { type: 'iban', details: { IBAN: 'GB29NWBK60161331926819' } };
const pchange = (env, id) => env.DB.sql.prepare('SELECT * FROM payout_changes WHERE id = ?').get(id);
const linkedNow = (env) => env.DB.sql.prepare("SELECT wise_recipient_id AS r FROM payout_profiles WHERE user_id = 'u_maker'").get().r;

test('P1-24: a reject that arrives while a confirm is applying loses; the record matches what is linked', async () => {
  const { env, wise } = await team();
  const c = await D.prepareAccountChange(env, S, 'u_maker', 'g1', 'u_fin', IBAN, wise);
  const rid = JSON.parse(c.payload).r.id;
  let rejected = null;
  between(env, /FROM final_settlements WHERE user_id = \? AND status = 'open'/, async () => {
    rejected = await D.decideChange(env, S, 'u_maker', c.id, false, {}, wise).then((r) => r.status, (e) => e.code);
  });
  const r = await D.decideChange(env, S, 'u_maker', c.id, true, {}, wise).then((x) => x.status, (e) => e.code);
  assert.equal(r, 'confirmed');
  assert.notEqual(rejected, 'rejected', 'only one decision wins');
  assert.equal(pchange(env, c.id).status, 'confirmed');
  assert.equal(linkedNow(env), rid, 'the confirmed account is the linked one');
  assert.equal(wise.recipients.get(rid).active, true, 'and it was not deactivated');
});

test('P1-24: a confirm that stopped half way is settled by what was actually linked', async () => {
  const { env, wise, linked } = await team();
  const c = await D.prepareAccountChange(env, S, 'u_maker', 'g1', 'u_fin', IBAN, wise);
  // claimed, the process died before anything was linked
  env.DB.sql.prepare("UPDATE payout_changes SET status = 'applying', decided_at = ? WHERE id = ?").run(Date.now() - D.APPLY_MS - 1000, c.id);
  await D.ownerChanges(env, 'u_maker', wise);
  assert.equal(pchange(env, c.id).status, 'void');
  assert.equal(linkedNow(env), linked);
  assert.equal(wise.recipients.get(JSON.parse(c.payload).r.id).active, false, 'its recipient retired');
});

test('P1-25: two changes of a kind prepared at once: one waits, never two', async () => {
  const { env, wise } = await team();
  const f = { legal_name: 'Alice Maker', country: 'GB', tax_form: 'W-8BEN', currency: 'GBP' };
  const out = await Promise.allSettled([D.prepareProfileChange(env, S, 'u_maker', 'g1', 'u_fin', f, wise), D.prepareProfileChange(env, S, 'u_maker', 'g1', 'u_fin', { ...f, legal_name: 'Bob Maker' }, wise)]);
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM payout_changes WHERE status = 'pending'").get().n, 1);
  assert.ok(out.some((o) => o.status === 'fulfilled'));
});

test('P1-25: the same account entered again keeps its recipient active for the newer change', async () => {
  const { env, wise } = await team();
  const make = wise.createRecipient.bind(wise);
  let first = null;
  // Wise answers with the recipient already on file for the same holder and account
  wise.createRecipient = async (a) => { const r = await make(a); if (!first) first = r; else { wise.recipients.delete(r.id); return { ...r, id: first.id }; } return r; };
  const a = await D.prepareAccountChange(env, S, 'u_maker', 'g1', 'u_fin', IBAN, wise);
  const b = await D.prepareAccountChange(env, S, 'u_maker', 'g1', 'u_fin', IBAN, wise);
  assert.equal(pchange(env, a.id).status, 'void');
  assert.equal(JSON.parse(b.payload).r.id, first.id);
  assert.equal(wise.recipients.get(first.id).active, true, 'still used by the newer change');
  await D.decideChange(env, S, 'u_maker', b.id, true, {}, wise);
  assert.equal(linkedNow(env), first.id);
});

test('P1-26: a final settlement that starts during the last partner call keeps the old account', async () => {
  const { env, wise, linked } = await team();
  const c = await D.prepareAccountChange(env, S, 'u_maker', 'g1', 'u_fin', IBAN, wise);
  const tr = wise.transferRequirements.bind(wise);
  wise.transferRequirements = async (a) => {
    env.DB.sql.exec(`INSERT INTO final_settlements (id, user_id, status, reason, recipient_id, email, created_by, created_at) VALUES ('fs1', 'u_maker', 'open', 'ended', '${linked}', 'm@x.test', 'admin', 0)`);
    return tr(a);
  };
  await assert.rejects(D.decideChange(env, S, 'u_maker', c.id, true, {}, wise), (e) => e.code === 'settlement_account_locked');
  assert.equal(linkedNow(env), linked, 'the settlement\'s account stays linked');
  assert.equal(pchange(env, c.id).status, 'void');
  // the owner's own payee form loses the same race
  env.DB.sql.exec("DELETE FROM final_settlements");
  const sel = env.DB.prepare;
  let once = false;
  env.DB.prepare = (q) => { if (!once && /INSERT INTO payout_profiles \(user_id, legal_name/.test(q)) { once = true; env.DB.sql.exec(`INSERT INTO final_settlements (id, user_id, status, reason, recipient_id, email, created_by, created_at) VALUES ('fs2', 'u_maker', 'open', 'ended', '${linked}', 'm@x.test', 'admin', 0)`); } return sel(q); };
  await assert.rejects(P.setProfile(env, 'u_maker', { legal_name: 'Someone Else', country: 'GB', tax_form: 'W-8BEN', currency: 'GBP', confirm: true, accept: true }, S), (e) => e.code === 'settlement_account_locked');
  env.DB.prepare = sel;
  assert.equal(linkedNow(env), linked);
});

test('P2-09: a deactivation the partner did not answer is tried again by the job', async () => {
  const { env, wise } = await team();
  const c = await D.prepareAccountChange(env, S, 'u_maker', 'g1', 'u_fin', IBAN, wise);
  const rid = JSON.parse(c.payload).r.id, off = wise.deactivateRecipient.bind(wise);
  wise.deactivateRecipient = async () => { throw new W.WiseUnknown('Wise: timeout'); };
  await D.decideChange(env, S, 'u_maker', c.id, false, {}, wise);
  assert.equal(wise.recipients.get(rid).active, true);
  wise.deactivateRecipient = off;
  assert.equal(await D.retireChangeRecipients(env, wise), 1);
  assert.equal(wise.recipients.get(rid).active, false);
  assert.equal(await D.retireChangeRecipients(env, wise), 0, 'once');
});

test('P1-27 / A-02: sanctions and copyright decisions need a fresh second factor', async () => {
  const { adminSensitive } = await import('../src/admin-confirm.ts');
  assert.match(src('routes/admin.ts'), /adminSensitive\(path\)/, 'the admin router uses the list');
  for (const p of ['/sanctions/hits/h1', '/copyright/n1', '/game-reports/g1', '/payouts/risk-holds/sale/1/release', '/payouts/profiles/u1/unlock', '/settings']) assert.ok(adminSensitive(p), p);
  assert.ok(!adminSensitive('/collections/x'));
});

test('A-02: adding or removing a factor, and the payee form, need the factor once the account has one', () => {
  const api = readApiSources();
  const route = (m) => { const i = api.indexOf(m); assert.ok(i >= 0, m); return api.slice(i, api.indexOf('\napi.', i + 10)); };
  for (const m of ["api.post('/account/passkeys/options'", "api.post('/account/passkeys', ", "api.post('/account/2fa/setup'", "api.post('/account/2fa/enable'", "api.put('/console/payout-profile'"]) assert.match(route(m), /requireMfaIfStrong\(c\)/, m);
  assert.match(route("api.post('/account/passkeys/:id/delete'"), /requireMfa\(c\)/);
  assert.match(route("api.post('/account/2fa/enable'"), /recordSecurity\(c\.env, u\.id, 'two_factor_on'\)/);
});

test('P1-28 / A-14: a connection limited to one game sees only that game\'s bundles and buyer counts; dev read cannot ask for storage', async () => {
  const tools = src('mcp/tools.ts');
  assert.match(tools, /myBundles\(c\.env\.DB, c\.user\.id\)\)\.filter\(\(b: any\) => b\.games\.every\(\(g: any\) => isProjectAllowed\(c\.allowedProjects, g\.id\)\)\)/);
  assert.match(tools, /if \(action === 'request'\) assertCan\(roleIn\(c, p\), 'push_branch'/);
  assert.match(tools, /jamEligible\(c\.env\.DB, j, c\.user\.id\)\)\.filter/);
  const PH = await import('../src/purchase-help.ts');
  const DB = d1();
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_maker', 'm@x.test', 'Maker', '', 'user', 'active', 0), ('u_buyer', 'b@x.test', 'B', '', 'user', 'active', 0)");
  DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('pA', 'u_maker', 'a', 'A', 'live', 1000, 0, 0), ('pB', 'u_maker', 'b', 'B', 'live', 1000, 0, 0)");
  const cols = DB.sql.prepare('PRAGMA table_info(purchase_cases)').all().map((c) => c.name);
  const base = { owner_id: 'u_maker', buyer_id: 'u_buyer', status: 'open', last_from: 'buyer', created_at: 1, updated_at: 1 };
  for (const [id, pid] of [['k1', 'pA'], ['k2', 'pB'], ['k3', 'pB']]) {
    const r = { ...base, id, project_id: pid, purchase_id: 'pu_' + id };
    for (const c of DB.sql.prepare('PRAGMA table_info(purchase_cases)').all()) if (c.notnull && r[c.name] === undefined && c.dflt_value == null) r[c.name] = c.type === 'INTEGER' ? 0 : 'x';
    const keys = Object.keys(r).filter((k) => cols.includes(k));
    DB.sql.prepare(`INSERT INTO purchase_cases (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...keys.map((k) => r[k]));
  }
  const r = await PH.creatorCases({ DB }, 'u_maker', { limit: 20, offset: 0, projects: ['pA'] });
  assert.equal(r.total, 1); assert.equal(r.cases.length, 1); assert.equal(r.cases[0].project_id, 'pA');
});

// ----- stage 5: P2 items of review v1 and the small items of the second audit -----
test('P2-01 / A-18: sales summaries count what is left after partial refunds and only GBP sales', async () => {
  const SK = await import('../src/skills.ts');
  const DB = d1();
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_maker', 'm@x.test', 'Maker', '', 'user', 'active', 0)");
  DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at, open_implementation) VALUES ('g1', 'u_maker', 'g', 'G', 'live', 1000, 0, 0, 1)");
  DB.sql.exec(`INSERT INTO skill_purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, status, created_at, currency, refunded_cents) VALUES
    ('s1', 'u_b', 'g1', 'u_maker', 1000, 150, 850, 'stripe', 'cs_a', 'paid', 1, 'gbp', 500), ('s2', 'u_c', 'g1', 'u_maker', 800, 0, 800, 'stripe', 'cs_b', 'paid', 1, 'usd', 0)`);
  const r = await SK.skillSalesOf({ DB }, 'u_maker');
  assert.deepEqual([r.total.n, r.total.gross, r.total.net], [1, 500, 425], 'half of £10 left; the old USD sale is not added as pence');
  assert.equal(r.by_game[0].net, 425);
  const api = readApiSources();
  for (const q of ["/console/earnings/by-game'", "/console/earnings/by-skill'"]) {
    const i = api.indexOf(q); const body = api.slice(i, api.indexOf('\napi.', i + 10));
    assert.match(body, /MAX\(0, x\.price_cents - x\.refunded_cents\)/, q); assert.match(body, /COALESCE\(x\.currency, 'gbp'\) = 'gbp'/, q);
  }
  assert.match(src('routes/admin.ts'), /AS fees30 FROM purchases WHERE status = 'paid' AND COALESCE\(currency, 'gbp'\) = 'gbp'/);
  assert.match(src('mcp/tools.ts'), /SUM\(net_cents \* MAX\(0, price_cents - refunded_cents\) \/ MAX\(price_cents, 1\)\), 0\) AS net FROM purchases WHERE project_id = \? AND status = 'paid' AND COALESCE\(currency, 'gbp'\) = 'gbp'/);
});

test('P2-02: the order keeps the tax, commission and creator share the sale was booked with', async () => {
  const DB = d1();
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_maker', 'm@x.test', 'Maker', '', 'user', 'active', 0), ('u_buyer', 'b@x.test', 'B', '', 'user', 'active', 0)");
  DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'G', 'live', 1000, 0, 0)");
  DB.sql.exec("INSERT INTO orders (id, user_id, kind, project_id, beneficiary_id, owner_id, list_pence, amount_pence, tax_pence, commission_bps, fee_policy, platform_pence, creator_pence, status, created_at) VALUES ('ord1', 'u_buyer', 'game', 'g1', 'u_buyer', 'u_maker', 1000, 1000, 0, 1500, 'v1', 150, 850, 'open', 1)");
  const env = { DB, WISE_API_BASE: 'mock' };
  await E.recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 1000, taxCents: 167, currency: 'gbp', provider: 'stripe', providerRef: 'cs_1', paymentIntent: 'pi_1', orderId: 'ord1' });
  const o = DB.sql.prepare("SELECT * FROM orders WHERE id = 'ord1'").get(), p = row(env);
  assert.equal(o.status, 'paid');
  assert.deepEqual([o.tax_pence, o.platform_pence, o.creator_pence], [p.tax_cents, p.fee_cents, p.net_cents]);
  assert.equal(o.tax_pence, 167);
});

test('P2-03: deliveries of one gift that run at once notify each side once', async () => {
  const GF = await import('../src/gifts.ts');
  const DB = d1();
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_a', 'a@x.test', 'A', '', 'user', 'active', 0), ('u_b', 'b@x.test', 'B', '', 'user', 'active', 0)");
  const env = { DB }, a = { purchaseId: 'pur_1', giver: 'u_a', recipient: 'u_b', project: { id: 'g1', slug: 'g', title: 'G' } };
  await Promise.all([GF.giftDelivered(env, a), GF.giftDelivered(env, a), GF.giftDelivered(env, a)]);
  const n = DB.sql.prepare("SELECT kind, COUNT(*) AS n FROM notifications GROUP BY kind ORDER BY kind").all().map((r) => [r.kind, r.n]);
  assert.deepEqual(n, [['gift_received', 1], ['gift_sent', 1]]);
});

test('P2-04: a refund made in the Stripe Dashboard and still on its way does not earn a bundle discount', () => {
  assert.match(src('bundles.js'), /NOT EXISTS \(SELECT 1 FROM stripe_refunds r WHERE r\.payment_intent = x\.payment_intent AND r\.status IN \('pending', 'requires_action'\)\)/);
});

test('P2-06: ¥1,999 refunded of ¥2,000 is a partial refund: the buyer keeps the game', async () => {
  const env = await sale(1000, { presentment: { currency: 'jpy', amount: 2000 } });
  env.DB.sql.exec(`INSERT INTO stripe_refunds (id, payment_intent, purchase_id, amount, status, created_at, updated_at, currency) VALUES ('re_1', 'pi_1', '${row(env).id}', 1999, 'succeeded', 1, 1, 'jpy')`);
  assert.equal(await R.settleStripeRefunds(env, 'pi_1', 2000, 'jpy'), 'partial');
  assert.equal(row(env).status, 'paid');
  assert.ok(row(env).refunded_cents < 1000);
});

test('A-16: an overturned appeal clears confirmed signals too (the finding level stays apart)', () => {
  assert.match(src('risk-admin.ts'), /outcome === 'overturned'\) \{\s+const live = \(await env\.DB\.prepare\(`SELECT \* FROM risk_signals WHERE creator_id = \? AND status IN \('active', 'confirmed'\)/);
});

test('A-19 / A-20: no "you are the seller" to creators; a fraud warning on a license reaches an admin', () => {
  assert.ok(!/You are the seller/.test(src('purchase-help.ts')));
  assert.match(readApiSources(), /early fraud warning on a creator license/);
});

test('A-21: a sale under the lowest paid price is refused; a closed session is not written again; webhooks are machine paths', async () => {
  const SA = await import('../src/sales.ts');
  const rules = { ...S, paid_games_enabled: true, sales_enabled: true, min_paid_price_cents: 199, sale_price_min_cents: 99, sale_min_percent_off: 10, sale_max_days: 14, sale_gap_days: 0 };
  assert.throws(() => SA.planSale({ price_cents: 1000 }, rules, { price_cents: 150, days: 3 }), /at least 199 pence/);
  assert.ok(SA.planSale({ price_cents: 1000 }, rules, { price_cents: 199, days: 3 }));
  const CC = await import('../src/clock-core.ts');
  const book = CC.emptyBook(), t = Date.now();
  const s = CC.openInBook(book, { id: 'pl1', user_id: 'u', project_id: 'g', env: 'live', started_at: t, seen_at: t, seconds: 0 }, t);
  s.closed = 1;
  CC.markFlushed(book, CC.dirtySessions(book), t);
  assert.deepEqual(CC.dirtySessions(book), []);
  assert.match(src('index.ts'), /(?:api\\\/(?:\(\?:v1\\\/\)\?)?wise\\\/webhook\$|api\\\/(?:\(\?:v1\\\/\)\?)?\(\?:[^)]*wise[^)]*\)\\\/webhook\$)/);
  const { canonicalRedirect } = await load('src/index.ts');
  const canonEnv = { PUBLIC_ORIGIN: 'https://hearthcade.com', CREATOR_ORIGIN: 'https://creator.hearthcade.com', ADMIN_ORIGIN: 'https://admin.hearthcade.com' };
  for (const p of ['/api/wise/webhook', '/api/v1/wise/webhook']) {
    assert.equal(canonicalRedirect(canonEnv, new URL(`https://other.workers.dev${p}`), 'POST'), null, p);
  }
});

// ----- daily payment check, list 3 -----
async function listed(env, names = [['1', 'Ivan Petrov', 'ivan petrov', 'RU']]) {
  env.DB.sql.exec(`INSERT INTO sanctions_lists (version, hash, entries, names, source, fetched_at, current) VALUES ('v1', 'h', ${names.length}, ${names.length}, 'csl', 0, 1)`);
  for (const [uid, name, norm, cc] of names) env.DB.sql.prepare("INSERT INTO sanctions_names (version, uid, list, etype, name, norm, countries, programs, primary_name) VALUES ('v1', ?, 'SDN', 'individual', ?, ?, ?, 'X', ?)").run(uid, name, norm, cc, name);
  env.DB.sql.exec(`INSERT OR REPLACE INTO sanctions_state (id, last_ok_at) VALUES (1, ${Date.now()})`);
}
test('List 3: a non-Latin name is transliterated for screening and held on country match or untestable script (D2)', async () => {
  const env = await sale();
  await listed(env);
  env.DB.sql.exec("INSERT INTO payout_profiles (user_id, legal_name, country, tax_form, currency, agreement_version, agreement_accepted_at, submitted_at, updated_at) VALUES ('u_maker', 'Иван Петров', 'RU', 'W-8BEN', 'GBP', 'v', 0, 0, 0)");
  const r = await SX.screenCreator(env, 'u_maker', 'admin');
  assert.equal(r.status, 'review');
  assert.equal(await SX.sanctionsHold(env, 'u_maker'), 'sanctions_review');
  // untestable script still goes to review, never clear
  env.DB.sql.exec("DELETE FROM sanctions_hits; UPDATE payout_profiles SET legal_name = 'अजय शर्मा', country = 'GB', name_check_status = NULL");
  assert.equal((await SX.screenCreator(env, 'u_maker', 'admin')).status, 'review');
  // a Latin name is screened as before
  env.DB.sql.exec("DELETE FROM sanctions_hits; UPDATE payout_profiles SET legal_name = 'Maker Person', country = 'GB', name_check_status = NULL");
  assert.equal((await SX.screenCreator(env, 'u_maker', 'admin')).status, 'clear');
});

test('List 3: an overdue sanctions list alerts admins without blanket-blocking clean screened creators; unscreened profiles still wait', async () => {
  const env = { ...(await sale()), WISE_API_BASE: 'https://api.wise.com' };
  await listed(env);
  env.DB.sql.exec("INSERT INTO payout_profiles (user_id, legal_name, country, tax_form, currency, agreement_version, agreement_accepted_at, submitted_at, updated_at) VALUES ('u_maker', 'Maker Person', 'GB', 'W-8BEN', 'GBP', 'v', 0, 0, 0)");
  assert.equal(await SX.sanctionsHold(env, 'u_maker'), null);
  env.DB.sql.exec(`UPDATE sanctions_state SET last_ok_at = ${Date.now() - 8 * 86400000}`);
  assert.equal(await SX.sanctionsHold(env, 'u_maker'), null);
  env.DB.sql.exec("UPDATE payout_profiles SET sanctions_status = 'unscreened'");
  assert.equal(await SX.sanctionsHoldOnRecord(env, 'u_maker'), 'sanctions_list_unavailable');
});

test('List 3: the final settlement page reads the screening on record and writes nothing', async () => {
  const SE = await import('../src/settlement.ts');
  const env = await sale();
  await listed(env);
  await P.seedFixtureCreator(env, 'admin', 'u_maker');
  env.DB.sql.exec("UPDATE payout_profiles SET legal_name = 'Ivan Petrov', country = 'RU', wise_recipient_id = 'r1', recipient_verified_at = 1, verification_status = 'passed', sanctions_status = 'unscreened'");
  env.DB.sql.exec("INSERT INTO settings (key, value, updated_at) VALUES ('payouts_enabled', 'true', 0)");
  await (await import('../src/settings.ts')).getSettings(env, true);   // the 15 s settings cache may hold an earlier test's values
  const v = await SE.settlementView(env, 'u_maker');
  assert.notEqual(v.allocation.hold, 'payouts_off');
  assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM sanctions_hits').get().n, 0, 'no screening from a page view');
  assert.equal(env.DB.sql.prepare("SELECT sanctions_status FROM payout_profiles").get().sanctions_status, 'unscreened');
});

test('List 3: a buyer\'s session of a game taken offline for buyers only is renewed', () => {
  const rt = src('routes/rt.ts');
  assert.match(rt, /const buyersOnly = !!p && p\.status === 'offline' && !!p\.owners_only/);
  assert.match(rt, /p\.status !== 'live' && !buyersOnly\)\) throw new AppError\(409, 'This game is offline\.'/);
  assert.match(rt, /UPDATE plays SET renewed_at = \? WHERE id = \? AND user_id = \?/);
});

test('D-6 (sanchai, 2026-12-14): a discount below the lowest paid price is charged at that price; a free key has no floor', async () => {
  const { atPaidFloor } = await import('../src/sales.ts');
  assert.equal(atPaidFloor(150, 500, 299), 299, 'a 70% code on £5 is charged £2.99');
  assert.equal(atPaidFloor(350, 500, 299), 350, 'above the floor: unchanged');
  assert.equal(atPaidFloor(150, 500, 0), 150, 'no floor set: unchanged (checkout stays closed)');
  assert.equal(atPaidFloor(199, 199, 299), 199, 'a regular price below the floor is left for checkout to refuse');
  const api = readApiSources();
  assert.match(api, /amount = atPaidFloor\(amount, o\.listPence \?\? amount, settings\.min_paid_price_cents\);\s+if \(amount < settings\.min_paid_price_cents\)/);
  assert.match(api, /const withCode = cp \? atPaidFloor\(discounted\(/);
  assert.match(api, /price_cents: atPaidFloor\(\s*discounted\(p\.price_cents, cp\.percent_off/, 'the code preview shows the price charged');
  assert.match(src('coupons.js'), /Its purchase is recorded at\s*\n\/\/\s+no charge/, 'keys stay free and outside Stripe');
});

test('partial chargeback (sanchai, 2026-12-14, option B): the buyer keeps the game as a no-charge copy until an admin takes it back; a late win retires that copy', async () => {
  const env = await sale();
  const buyer = row(env).user_id, pid = row(env).project_id;
  const owns = () => E.owns(env, buyer, pid);
  const wd = [{ id: 'txn_w', amount: -200, fee: 0, currency: 'gbp' }];
  await E.applyDispute(env, dispute('needs_response', { amount: 200, balance_transactions: wd }));
  assert.equal(await E.applyDispute(env, dispute('lost', { amount: 200, balance_transactions: wd })), 'lost');
  await E.applyDispute(env, dispute('lost', { amount: 200, balance_transactions: wd }));   // replay
  assert.equal(row(env).status, 'dispute_lost');
  const kept = env.DB.sql.prepare("SELECT * FROM purchases WHERE provider = 'chargeback_kept'").all();
  assert.equal(kept.length, 1);
  assert.deepEqual([kept[0].price_cents, kept[0].status, kept[0].provider_ref], [0, 'paid', `kept:${row(env).id}`]);
  assert.equal(await owns(), true, 'access kept');
  assert.equal(share(env), 680, 'the books are those of the loss');
  balanced(env);
  // a late win brings the sale back and retires the copy: one paid copy, no "paid twice" case
  await E.applyDispute(env, dispute('won', { amount: 200, balance_transactions: [...wd, { id: 'txn_r', amount: 200, currency: 'gbp' }] }));
  assert.equal(row(env).status, 'paid');
  assert.equal(env.DB.sql.prepare("SELECT status FROM purchases WHERE provider = 'chargeback_kept'").get().status, 'refunded');
  assert.equal(share(env), 850);
  balanced(env);
});

test('partial chargeback option B: an admin taking the kept copy back ends access; a full chargeback still ends it at once', async () => {
  let env = await sale();
  const buyer = row(env).user_id, pid = row(env).project_id;
  const wd = [{ id: 'txn_w', amount: -200, fee: 0, currency: 'gbp' }];
  await E.applyDispute(env, dispute('needs_response', { amount: 200, balance_transactions: wd }));
  await E.applyDispute(env, dispute('lost', { amount: 200, balance_transactions: wd }));
  const kept = env.DB.sql.prepare("SELECT id FROM purchases WHERE provider = 'chargeback_kept'").get().id;
  const sales = () => env.DB.sql.prepare('SELECT sales FROM projects WHERE id = ?').get(pid).sales;
  const salesAfterLoss = sales();
  assert.equal(env.DB.sql.prepare('SELECT currency FROM purchases WHERE id = ?').get(kept).currency, 'gbp', 'review 2026-12-15: the copy is in pounds');
  await R.adminRefund(env, S, 'admin', kept, refundPay(env));
  assert.equal(await E.owns(env, buyer, pid), false);
  assert.equal(sales(), salesAfterLoss, 'review 2026-12-15: the copy never counted as a sale, so taking it back leaves the count');
  assert.equal(env.DB.sql.prepare('SELECT currency FROM refund_requests WHERE purchase_id = ?').get(kept).currency, 'gbp');
  balanced(env);
  env = await sale();
  const full = [{ id: 'txn_w', amount: -1000, fee: 0, currency: 'gbp' }];
  await E.applyDispute(env, dispute('needs_response', { balance_transactions: full }));
  await E.applyDispute(env, dispute('lost', { balance_transactions: full }));
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM purchases WHERE provider = 'chargeback_kept'").get().n, 0);
  assert.equal(await E.owns(env, buyer, pid), false);
});

test('retest 2026-12-14: raising the lowest paid price lifts a running sale to it, and ends one no longer below the regular price', async () => {
  const ST = await import('../src/settings.ts');
  const env = await sale();
  const t = Date.now();
  env.DB.sql.exec(`UPDATE projects SET sale_price_cents = 200, sale_starts_at = ${t - 1000}, sale_ends_at = ${t + 86400000} WHERE id = 'g1'`);
  env.DB.sql.exec(`INSERT INTO projects (id, owner_id, slug, title, status, price_cents, sale_price_cents, sale_starts_at, sale_ends_at, created_at, updated_at) VALUES ('g2', 'u_maker', 'g2', 'G2', 'live', 250, 199, ${t - 1000}, ${t + 86400000}, 0, 0)`);
  await ST.putSettings(env, { min_paid_price_cents: 299 });
  const g = (id) => env.DB.sql.prepare('SELECT * FROM projects WHERE id = ?').get(id);
  assert.equal(g('g1').sale_price_cents, 299, 'the page shows what checkout charges');
  assert.ok(g('g2').sale_ends_at <= Date.now(), 'a £2.50 game cannot be on sale above its price');
  await ST.putSettings(env, { min_paid_price_cents: 0 });
  assert.equal(g('g1').sale_price_cents, 299, 'lowering the floor changes no sale');
});

test('retest 2026-12-14: a £5 refund and a £2 partial chargeback lost give the creator the share of £3 in every order, and a late win the share of £5', async () => {
  const wd = [{ id: 'txn_w', amount: -200, fee: 0, currency: 'gbp' }];
  const D = (s) => dispute(s, { amount: 200, balance_transactions: wd });
  const runs = {
    before: async (env) => { await E.partialRefund(env, 'pi_1', 500); await E.applyDispute(env, D('needs_response')); await E.applyDispute(env, D('lost')); },
    during: async (env) => { await E.applyDispute(env, D('needs_response')); await E.partialRefund(env, 'pi_1', 500); await E.applyDispute(env, D('lost')); },
    racing: async (env) => { await E.applyDispute(env, D('needs_response')); between(env, /SELECT \* FROM purchases WHERE payment_intent = \? AND status = 'paid' AND dispute_open_at/, async () => { await E.partialRefund(env, 'pi_1', 500); }); await E.applyDispute(env, D('lost')); },
    after: async (env) => { await E.applyDispute(env, D('needs_response')); await E.applyDispute(env, D('lost')); await E.partialRefund(env, 'pi_1', 500); },
  };
  for (const [name, run] of Object.entries(runs)) {
    const env = await sale();
    await run(env);
    await E.applyDispute(env, D('lost')); await E.partialRefund(env, 'pi_1', 500);   // replays
    assert.equal(share(env), 255, name);
    assert.equal(journalBy(env).stripe_clearing, 300, name);
    balanced(env);
    if (name === 'after') {
      await E.applyDispute(env, dispute('won', { amount: 200, balance_transactions: [...wd, { id: 'txn_r', amount: 200, currency: 'gbp' }] }));
      assert.equal(share(env), 425); assert.equal(journalBy(env).stripe_clearing, 500); balanced(env);
    }
  }
});

test('retest 2026-12-14: a £25 refund that ended an inquiry and then failed puts the money back in Stripe clearing, not dispute suspense', async () => {
  const env = await sale(2500);
  await E.applyDispute(env, dispute('warning_needs_response', { amount: 2500 }));
  const ev = (status) => ({ id: 're_1', object: 'refund', status, amount: 2500, currency: 'gbp', payment_intent: 'pi_1', metadata: { purchase: row(env).id } });
  await R.syncRefund(env, ev('succeeded'));
  assert.equal(journalBy(env).stripe_clearing, 0);
  await R.syncRefund(env, ev('failed'));
  await R.syncRefund(env, ev('failed'));
  assert.equal(journalBy(env).stripe_clearing, 2500);
  assert.equal(await E.applyDispute(env, dispute('warning_closed', { amount: 2500 })), 'won');
  const j = journalBy(env);
  assert.deepEqual([j.stripe_clearing, j.dispute_suspense || 0, share(env)], [2500, 0, 2125]);
  balanced(env);
});

test('retest 2026-12-14: the Wise HTTP client keeps what a created transfer delivers, and funding calls nothing but the funding after the balance read', async () => {
  const env = { WISE_API_BASE: 'https://api.wise.test', WISE_API_TOKEN: 't', WISE_PROFILE_ID: '1' };
  const was = globalThis.fetch, calls = [];
  globalThis.fetch = async (u, init = {}) => {
    const path = new URL(String(u)).pathname; calls.push(`${init.method} ${path}`);
    if (path === '/v1/transfers') return Response.json({ id: 77, status: 'incoming_payment_waiting', customerTransactionId: 'ctx', targetValue: 112.0, targetCurrency: 'EUR' });
    if (path.endsWith('/balances')) return Response.json([{ id: 9, currency: 'GBP', amount: { value: 500.5 } }]);
    if (path.endsWith('/payments')) return Response.json({ status: 'COMPLETED' });
    return Response.json({});
  };
  try {
    const api = W.wise(env);
    const tr = await api.createTransfer({ recipientId: '5', quoteId: 'q', customerTransactionId: 'ctx', reference: 'ref' });
    assert.deepEqual([tr.targetValue, tr.targetCurrency], [11200, 'EUR'], 'EUR 112 delivered is compared with what was authorised');
    assert.equal(await api.gbpBalance(), 50050);
    calls.length = 0;
    await api.fund('77');
    assert.deepEqual(calls, ['POST /v3/profiles/1/transfers/77/payments'], 'no Wise call after the last checks but the funding itself');
  } finally { globalThis.fetch = was; }
});

test('retest 2026-12-14: a payment for a checkout opened before a violation takedown is given back, not fulfilled', () => {
  const api = readApiSources();
  assert.match(api, /\(!!order\.project_id && \(await takenDownSince\(env, order\.project_id, order\.created_at\)\)\)/);
  assert.match(api, /async function takenDownSince[\s\S]{0,200}status = 'removed' OR \(takedown_category IS NOT NULL AND takedown_category != 'minor' AND takedown_at >= \?\)/);
});

test('retest 2026-12-14: a minor takedown of the fixed version does not widen the earlier takedown\'s refund window to its new buyers', async () => {
  const env = await sale();
  env.DB.sql.exec("DELETE FROM purchases; DELETE FROM creator_ledger; DELETE FROM finance_journal");
  const t0 = Date.now();
  await buy(env, 'u_a', 'pi_a', t0 - 5000);
  env.DB.sql.exec("UPDATE projects SET live_version = 1");
  await TD.takedownGame(env, env.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get(), 'broken', 'core feature broken', 'admin', async () => 0, t0 - 4000);
  env.DB.sql.exec("UPDATE projects SET status = 'live', owners_only = 0, live_version = 2");
  await buy(env, 'u_b', 'pi_b', t0 - 1000);
  // the fixed version is taken offline for a minor issue before the old refund job has run
  await TD.takedownGame(env, env.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get(), 'minor', 'cover gap', 'admin', async () => 0, t0 - 500);
  const pay = refundPay(env);
  await R.removalRefunds(env, pay, 40);
  assert.equal(row(env, 'pi_a').status, 'refunded');
  assert.equal(row(env, 'pi_b').status, 'paid', 'the buyer of the fixed version is not refunded by the old takedown');
  assert.equal(pay.calls(), 1);
});

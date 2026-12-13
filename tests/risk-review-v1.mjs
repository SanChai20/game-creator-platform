// Risk and money review v1 (2026-12-13, base 72280ec). Each test reproduces one reported finding against main as it was
// and holds the fix. Real migrations, in-memory SQLite, the in-memory Wise; Stripe is stubbed. Races are reproduced by
// letting another caller run between a read and the write that depends on it (`between`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);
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
  await TD.chargeTakedownFees(env);
  const fees = env.DB.sql.prepare("SELECT amount_cents FROM creator_ledger WHERE event_key LIKE 'takedown_fee:%'").all().map((r) => r.amount_cents);
  assert.deepEqual(fees, [-35], 'only the takedown\'s refund is charged its fee');
  // D2: the new buyer's own normal refund is not charged to the creator as a takedown fee
  env.DB.sql.exec("UPDATE purchases SET status = 'refunded', refunded_at = " + (t0) + " WHERE payment_intent = 'pi_b'");
  await TD.chargeTakedownFees(env);
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM creator_ledger WHERE event_key LIKE 'takedown_fee:%'").get().n, 1);
  balanced(env);
});

test('P1-11: a game made free before a fraud takedown still refunds its paid buyers; a takedown refund that later fails gives its fee back', async () => {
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
  await TD.chargeTakedownFees(env);
  const bal = () => env.DB.sql.prepare("SELECT COALESCE(SUM(amount_cents), 0) AS n FROM creator_ledger WHERE event_key LIKE 'takedown_fee:%' OR event_key LIKE 'back:takedown_fee:%'").get().n;
  assert.equal(bal(), -35);
  // the refund failed after succeeding: the sale is paid again, and the fee comes back
  const failed = await R.syncRefund(env, { id: 're_pi_a', object: 'refund', status: 'failed', amount: 1000, currency: 'gbp', payment_intent: 'pi_a', metadata: { purchase: row(env, 'pi_a').id } });
  void failed;
  assert.equal(row(env, 'pi_a').status, 'paid');
  await TD.chargeTakedownFees(env); await TD.chargeTakedownFees(env);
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
const api = () => src('routes/api.ts');
const LS = { ...S, license_term_cents: 1000, license_lifetime_cents: 5000, license_term_days: 365 };

test('P1-01: a previous checkout that cannot be read is not followed by a second order and session', () => {
  const a = api(), body = a.slice(a.indexOf('async function openCheckout()'), a.indexOf("api.get('/license'"));
  assert.match(body, /if \(!old\) throw new AppError\(503, [^)]*'checkout_unknown'\)/);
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
  assert.match(api(), /const r = off \? 'already_licensed' : await grantLicense\(/);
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

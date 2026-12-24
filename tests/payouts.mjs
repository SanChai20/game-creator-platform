// Payments v7.3 (docs/payments-gbp.md, /legal/creators, /legal/payouts): GBP is the only business currency. One commission
// (15%, 8% for Open Implementation games) comes off the discounted, pre-tax GBP sale and covers the Stripe and Wise fees;
// the creator's share is held 14 days, refunds and disputes reverse both shares in proportion, and an already-paid share
// becomes an offset. Withdrawals from £100 go out through Wise automatically: quote, authorisation, reservation, funding
// once from the GBP balance (oldest first, above the reserve floor), and reconciliation of timeouts, duplicates and returns.
// Real migrations, in-memory SQLite, the in-memory Wise (src/wise.ts mockWise).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);
const { recordPurchase, splitSale, splitSkillSale, holdMs, setProcessingFee, refundPurchase, disputePurchase, disputeWon, partialRefund, owns } = await import('../src/earnings.ts');
const P = await import('../src/payouts.ts');
const { mockWise, WiseRateLimited } = await import('../src/wise.ts');
const { devOutbox } = await import('../src/mail.ts');
const M = await import('../src/money.ts');
const { SETTING_DEFS, putSettings, applyCommissionChange } = await import('../src/settings.ts');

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
// payouts on, an approved reserve floor of £1,000
// (the v7.5 first-payout review and new-creator reserve have their own tests below; here they are off / set to nothing)
const S = { ...DEFAULTS, payouts_enabled: true, payout_reserve_floor_set: true, payout_reserve_floor_cents: 100000, payout_first_review: false, new_creator_reserve_set: true };
const DAY = 86400000;

function world() {
  const DB = d1();
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_maker', 'm@x.test', 'Maker', '', 'user', 'active', 0), ('u_maker2', 'm2@x.test', 'Maker 2', '', 'user', 'active', 0), ('u_buyer', 'b@buyer.test', 'Buyer', '', 'user', 'active', 0)");
  DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'Game', 'live', 1000, 0, 0), ('g2', 'u_maker2', 'g2', 'Game 2', 'live', 1000, 0, 0)");
  return { DB, WISE_API_BASE: 'mock', STRIPE_SECRET_KEY: 'sk_test_x' };
}
let n = 0;
/** A paid £10 order of g1 (or the given terms), as the Checkout webhook records it. */
const sell = (env, extra = {}) => { ++n; env.DB.sql.prepare("INSERT OR IGNORE INTO users (id, email, name, pw_hash, role, status, created_at) VALUES (?, ?, 'Buyer', '', 'user', 'active', 0)").run('u_b' + n, 'b' + n + '@buyer.test'); return recordPurchase(env, S, { userId: 'u_b' + n, projectId: 'g1', ownerId: 'u_maker', title: 'Game', priceCents: 1000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_' + n, paymentIntent: 'pi_' + n, ...extra }); };
const ledger = (env, user = 'u_maker') => env.DB.sql.prepare('SELECT kind, amount_cents FROM creator_ledger WHERE user_id = ? ORDER BY id').all(user).map((r) => [r.kind, r.amount_cents]);
const clear = (env) => env.DB.sql.exec('UPDATE creator_ledger SET available_at = 0');
const purchase = (env, pi) => env.DB.sql.prepare('SELECT * FROM purchases WHERE payment_intent = ?').get(pi);
/** Every finance_journal entry balances to zero. */
function balanced(env) {
  for (const r of env.DB.sql.prepare('SELECT entry, SUM(amount) AS s FROM finance_journal GROUP BY entry').all()) assert.equal(r.s, 0, `journal ${r.entry} balances`);
}
const payout = (env, id) => env.DB.sql.prepare('SELECT * FROM payouts WHERE id = ?').get(id);

/** A creator ready to withdraw: the phase 1 sandbox fixture, a GBP sort-code account, `sales` sales of £10 cleared. */
async function ready(env, wise, sales = 12, user = 'u_maker') {
  await P.seedFixtureCreator(env, 'admin', user);
  await P.bindRecipient(env, S, user, { type: 'sort_code', details: { sortCode: '040004', accountNumber: '12345678' } }, wise);
  for (let i = 0; i < sales; i++) await sell(env, user === 'u_maker' ? {} : { projectId: 'g2', ownerId: user });
  clear(env);
}

// ---- the commission ------------------------------------------------------------------------------------------------

test('£10 split base: £8.50 to the creator at the 15% standard rate, £9.20 at the 8% Open Implementation rate', () => {
  assert.equal(SETTING_DEFS.platform_fee_percent.v, 15);
  assert.equal(SETTING_DEFS.platform_fee_open_percent.v, 8);
  assert.equal(SETTING_DEFS.skill_fee_percent.v, 15);
  assert.equal(SETTING_DEFS.payout_min_cents.v, 10000);
  assert.equal(SETTING_DEFS.earnings_hold_days.v, 14);
  assert.deepEqual(M.split(1000, M.commissionBps(DEFAULTS, 'game')), { platform: 150, creator: 850 });
  assert.deepEqual(M.split(1000, M.commissionBps(DEFAULTS, 'gift')), { platform: 150, creator: 850 });   // a gift inherits the game's rate
  assert.deepEqual(M.split(1000, M.commissionBps(DEFAULTS, 'game', true)), { platform: 80, creator: 920 });
  assert.deepEqual(M.split(1000, M.commissionBps(DEFAULTS, 'gift', true)), { platform: 80, creator: 920 });
  assert.deepEqual(splitSkillSale(1000, DEFAULTS), { fee: 150, net: 850, cut: 150, cut_percent: 15, bps: 1500 });
  assert.deepEqual(M.split(5000, M.commissionBps(DEFAULTS, 'license')), { platform: 5000, creator: 0 });   // Horylo's own sale
  // half pennies round up for the platform, and the two sides always add up to the base
  assert.deepEqual(M.split(10, 1500), { platform: 2, creator: 8 });     // 1.5p
  assert.deepEqual(M.split(30, 1500), { platform: 5, creator: 25 });    // 4.5p
  assert.deepEqual(M.split(29, 1500), { platform: 4, creator: 25 });    // 4.35p
  for (let b = 0; b < 3000; b += 7) { const s = M.split(b, 1500); assert.equal(s.platform + s.creator, b); }
});

test('GBP display and entry: pence formatted as pounds; pounds typed by people parsed into pence', () => {
  assert.equal(M.gbp(850), '£8.50');
  assert.equal(M.gbp(10000), '£100.00');
  assert.equal(M.parsePounds('100'), 10000);
  assert.equal(M.parsePounds('£12.5'), 1250);
  assert.equal(M.parsePounds('12.345'), null);
  assert.equal(M.MIN_CHARGE_PENCE, 30);
});

test('a sale credits the GBP share on hold for 14 days; later Stripe fees never change it', async () => {
  const env = world();
  assert.equal(await sell(env, { paymentIntent: 'pi_a', providerRef: 'cs_a', presentment: { currency: 'EUR', amount: 1172 } }), true);
  assert.equal(await sell(env, { paymentIntent: 'pi_a', providerRef: 'cs_a' }), false, 'the same Checkout recorded twice counts once');
  const p = purchase(env, 'pi_a');
  assert.deepEqual([p.price_cents, p.fee_cents, p.net_cents, p.currency, p.commission_bps, p.fee_policy], [1000, 150, 850, 'gbp', 1500, 'v7.3']);
  assert.deepEqual([p.presentment_currency, p.presentment_amount], ['eur', 1172], 'what the buyer paid locally is kept as evidence only');
  assert.deepEqual(ledger(env), [['sale', 850]]);
  // the review period: 14 days from the payment, to the millisecond
  const row = env.DB.sql.prepare('SELECT available_at, created_at FROM creator_ledger').get();
  assert.equal(row.available_at - row.created_at, 14 * DAY);
  assert.equal(holdMs(DEFAULTS), 14 * DAY);
  assert.equal((await P.balanceOf(env, 'u_maker', row.available_at - 1)).available, 0);
  assert.equal((await P.balanceOf(env, 'u_maker', row.available_at)).available, 850);
  // Stripe's fee arrives later: a platform expense; the creator's £8.50 is untouched, and it is booked once
  assert.equal(await setProcessingFee(env, 'game', p.id, 35, 'txn_1'), true);
  assert.equal(await setProcessingFee(env, 'game', p.id, 35, 'txn_1'), false);
  assert.deepEqual(ledger(env), [['sale', 850]]);
  assert.equal(purchase(env, 'pi_a').net_cents, 850);
  assert.equal(env.DB.sql.prepare("SELECT amount FROM finance_journal WHERE kind = 'stripe_fee' AND account = 'provider_expense'").get().amount, 35);
  balanced(env);
});

test('the order locks its rate: an Open Implementation sale stays at 8%, tax stays outside the split base', async () => {
  const env = world();
  await sell(env, { paymentIntent: 'pi_o', openImplementation: true });
  await sell(env, { paymentIntent: 'pi_t', priceCents: 1200, taxCents: 200, commissionBps: 1500 });   // £10 + £2 VAT
  await sell(env, { paymentIntent: 'pi_l', commissionBps: 1500 });
  DB_rates: {
    const later = { ...S, platform_fee_percent: 30 };
    await recordPurchase(env, later, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 1000, provider: 'stripe', providerRef: 'cs_locked', paymentIntent: 'pi_locked', commissionBps: 1500 });
  }
  assert.deepEqual([purchase(env, 'pi_o').fee_cents, purchase(env, 'pi_o').net_cents], [80, 920]);
  assert.deepEqual([purchase(env, 'pi_t').fee_cents, purchase(env, 'pi_t').net_cents, purchase(env, 'pi_t').tax_cents], [150, 850, 200]);
  assert.equal(purchase(env, 'pi_locked').net_cents, 850, 'a rate changed after the order does not reach it');
  balanced(env);
});

test('a discount HearthCade funds keeps the creator\'s split base; the subsidy is the platform\'s and comes back on a refund', async () => {
  const env = world();
  // list £10, a £2 platform-funded coupon: the buyer pays £8, the creator still earns on £10
  await sell(env, { paymentIntent: 'pi_s', priceCents: 800, subsidyPence: 200, commissionBps: 1500 });
  assert.deepEqual([purchase(env, 'pi_s').fee_cents, purchase(env, 'pi_s').net_cents], [150, 850]);
  assert.equal(env.DB.sql.prepare("SELECT amount FROM finance_journal WHERE kind = 'sale' AND account = 'platform_subsidy'").get().amount, 200);
  assert.equal(await partialRefund(env, 'pi_s', 400), true);
  assert.equal(await refundPurchase(env, { paymentIntent: 'pi_s' }), true);
  assert.deepEqual(ledger(env).reduce((a, [, c]) => a + c, 0), 0);
  const sum = (acct) => env.DB.sql.prepare('SELECT COALESCE(SUM(amount), 0) AS s FROM finance_journal WHERE account = ?').get(acct).s;
  assert.equal(sum('platform_subsidy'), 0); assert.equal(sum('creator_payable'), 0); assert.equal(sum('platform_commission'), 0); assert.equal(sum('stripe_clearing'), 0);
  balanced(env);
});

// ---- refunds, disputes, offsets ------------------------------------------------------------------------------------

test('refunds: a partial refund takes back its proportion and keeps access; completing it reverses exactly the original', async () => {
  const env = world();
  const PI = 'pi_r';
  await sell(env, { paymentIntent: 'pi_r', priceCents: 999 });
  const p = purchase(env, 'pi_r');
  assert.deepEqual([p.fee_cents, p.net_cents], [150, 849]);
  assert.equal(await partialRefund(env, 'pi_r', 333), true);
  assert.equal(await partialRefund(env, 'pi_r', 333), false, 'the same refunded total arriving twice counts once');
  assert.equal(await owns(env, purchase(env, PI).user_id, 'g1'), true, 'a partial refund leaves access in place');
  assert.deepEqual(ledger(env), [['sale', 849], ['partial_refund', -283]]);   // floor(849 * 333 / 999)
  assert.equal(await partialRefund(env, 'pi_r', 666), true);
  assert.deepEqual(ledger(env), [['sale', 849], ['partial_refund', -283], ['partial_refund', -283]]);
  assert.equal(await partialRefund(env, 'pi_r', 999), true);   // the rest: a complete refund
  assert.equal(await owns(env, purchase(env, PI).user_id, 'g1'), false, 'a completed full refund ends access');
  assert.equal(ledger(env).reduce((a, [, c]) => a + c, 0), 0, 'the creator gives back exactly what they were credited');
  const plat = env.DB.sql.prepare("SELECT SUM(amount) AS s FROM finance_journal WHERE account = 'platform_commission'").get().s;
  assert.equal(plat, 0, 'and the platform exactly its commission');
  assert.equal(await refundPurchase(env, { paymentIntent: 'pi_r' }), false, 'reversed once');
  balanced(env);
});

test('a dispute takes both shares back and holds them; winning it restores them once', async () => {
  const env = world();
  const PI = 'pi_d';
  await sell(env, { paymentIntent: 'pi_d' });
  assert.equal(await disputePurchase(env, 'pi_d'), true);
  assert.equal(await disputePurchase(env, 'pi_d'), false);
  assert.deepEqual(ledger(env), [['sale', 850], ['dispute', -850]]);
  assert.equal(await disputeWon(env, 'pi_d'), true);
  assert.equal(await disputeWon(env, 'pi_d'), false);
  assert.equal(ledger(env).reduce((a, [, c]) => a + c, 0), 850);
  assert.equal(await owns(env, purchase(env, PI).user_id, 'g1'), true);
  balanced(env);
});

test('an open refund request keeps the sale\'s earnings on hold past the review period', async () => {
  const env = world();
  await sell(env, { paymentIntent: 'pi_h' });
  clear(env);
  const p = purchase(env, 'pi_h');
  env.DB.sql.prepare("INSERT INTO refund_requests (id, purchase_id, user_id, project_id, owner_id, price_cents, status, played_seconds, bought_at, created_at) VALUES ('rr1', ?, ?, 'g1', 'u_maker', 1000, 'pending', 0, 0, 0)").run(p.id, p.user_id);
  assert.equal((await P.balanceOf(env, 'u_maker')).available, 0);
  env.DB.sql.exec("UPDATE refund_requests SET status = 'denied'");
  assert.equal((await P.balanceOf(env, 'u_maker')).available, 850);
});

test('a sale recorded in another currency (a Checkout opened before GBP) is evidence only: no creator share, never relabelled', async () => {
  const env = world();
  await sell(env, { paymentIntent: 'pi_usd', currency: 'usd', priceCents: 999 });
  const p = purchase(env, 'pi_usd');
  assert.deepEqual([p.currency, p.fee_policy, p.net_cents], ['usd', 'legacy', 0]);
  assert.deepEqual(ledger(env), []);
  assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM finance_journal').get().n, 0);
});

test('a sale whose Stripe settlement was not in GBP stays on hold until an admin reconciles it', async () => {
  const env = world();
  await sell(env, { paymentIntent: 'pi_x' });
  clear(env);
  const p = purchase(env, 'pi_x');
  await P.holdForSettlement(env, 'game', p.id, 'settled in USD');
  assert.equal((await P.balanceOf(env, 'u_maker')).available, 0);
  assert.equal(await P.releaseSettlementHold(env, 'game', p.id, 'matched txn_9'), true);
  assert.equal(await P.releaseSettlementHold(env, 'game', p.id, 'again'), false);
  assert.equal((await P.balanceOf(env, 'u_maker')).available, 850);
});

// ---- commission changes ---------------------------------------------------------------------------------------------

test('a commission change needs 30 days\' notice, applies to orders from its date, and becomes the rate once due', async () => {
  const env = world(), day = (d) => new Date(Date.now() + d * DAY).toISOString().slice(0, 10);
  const s0 = { ...DEFAULTS, commission_change_on: day(40), platform_fee_percent_next: 12 };
  assert.equal(M.commissionBps(s0, 'game', false, Date.now()), 1500);
  assert.equal(M.commissionBps(s0, 'game', false, Date.now() + 41 * DAY), 1200);
  await assert.rejects(putSettings(env, { commission_change_on: day(10), platform_fee_percent_next: 12 }), /30 days/);
  await putSettings(env, { commission_change_on: day(31), platform_fee_percent_next: 12 });
  // once anything has sold, the current rates are only changed by a scheduled change
  env.DB.sql.exec("INSERT INTO orders (id, user_id, kind, currency, list_pence, amount_pence, commission_bps, fee_policy, platform_pence, creator_pence, status, created_at) VALUES ('ord_1', 'u_buyer', 'game', 'gbp', 1000, 1000, 1500, 'v7.3', 150, 850, 'paid', 0)");
  await assert.rejects(putSettings(env, { platform_fee_percent: 20 }), /with notice/);
  await assert.rejects(putSettings(env, { platform_fee_percent_next: 20 }), /already been announced/);
  // the date comes: the job makes the new rate current
  env.DB.sql.prepare("UPDATE settings SET value = ? WHERE key = 'commission_change_on'").run(JSON.stringify(day(-1)));
  assert.equal(await applyCommissionChange(env), true);
  const cur = Object.fromEntries(env.DB.sql.prepare('SELECT key, value FROM settings').all().map((r) => [r.key, JSON.parse(r.value)]));
  assert.equal(cur.platform_fee_percent, 12);
  assert.equal(cur.commission_change_on, '');
  assert.equal(await applyCommissionChange(env), false);
});

// ---- withdrawals ----------------------------------------------------------------------------------------------------

test('phase 1 fixtures: a pre-approved test creator only against the Wise sandbox and a Stripe test key, never live', async () => {
  const env = world();
  assert.equal(P.fixturesAllowed(env), true);
  assert.equal(P.fixturesAllowed({ ...env, STRIPE_SECRET_KEY: 'sk_live_x' }), false);
  assert.equal(P.fixturesAllowed({ ...env, WISE_API_BASE: 'https://api.wise.com' }), false);
  await assert.rejects(P.seedFixtureCreator({ ...env, STRIPE_SECRET_KEY: 'sk_live_x' }, 'admin', 'u_maker'), (e) => e.code === 'fixture_live');
  await P.seedFixtureCreator(env, 'admin', 'u_maker');
  const prof = await P.profileOf(env, 'u_maker');
  assert.equal(P.eligible(env, prof).ok, true);
  // the same fixture row does not count on a live deployment
  assert.equal(P.eligible({ ...env, STRIPE_SECRET_KEY: 'sk_live_x' }, prof).ok, false);
});

test('phase 2: payee details need the agreement; checks are recorded by review; changing the payee needs a new check', async () => {
  const env = world(), ok = { legal_name: 'Maker Person', country: 'GB', tax_form: 'W-8BEN', currency: 'GBP', confirm: true };
  await assert.rejects(P.setProfile(env, 'u_maker', ok), (e) => e.code === 'agreement_required');
  await assert.rejects(P.setProfile(env, 'u_maker', { ...ok, tax_form: 'W-9', accept: true }), /W-8BEN/);
  await assert.rejects(P.setProfile(env, 'u_maker', { ...ok, country: 'IR', accept: true }), (e) => e.code === 'payout_country');
  let p = await P.setProfile(env, 'u_maker', { ...ok, accept: true });
  assert.deepEqual(P.eligible(env, p), { ok: false, reason: 'payout_review_pending' });
  // tax approval needs the form ref and (for W-8) its signing date; identity approval needs a passed Didit check
  await assert.rejects(P.reviewProfile(env, 'admin', 'u_maker', { tax: 'approved' }), (e) => e.code === 'tax_form_required');
  env.DB.sql.prepare("UPDATE payout_profiles SET tax_form_ref = 'tf_1' WHERE user_id = 'u_maker'").run();
  await assert.rejects(P.reviewProfile(env, 'admin', 'u_maker', { tax: 'approved' }), (e) => e.code === 'tax_date_required');
  assert.equal((await P.payoutGate(env, S, { ...p, verification_status: 'passed', tax_status: 'approved', tax_expires_at: null, eligibility_source: 'review', tier2_status: 'approved' }))?.reason, 'payout_review_pending', 'an undated W-8 waits');
  env.DB.sql.prepare("UPDATE payout_profiles SET tax_signed_at = ?, tax_expires_at = ? WHERE user_id = 'u_maker'").run(Date.now() - 86400000, Date.now() + 365 * 86400000);
  await assert.rejects(P.reviewProfile(env, 'admin', 'u_maker', { identity: 'approved', tax: 'approved' }), (e) => e.code === 'identity_check_required');
  env.DB.sql.exec("INSERT INTO identity_checks (session_id, user_id, status, identity_ref, payee, created_at, updated_at, decided_at) VALUES ('sid_p2', 'u_maker', 'approved', 'idv:p2test', 'GB|Maker Person', 1, 1, 1)");
  env.DB.sql.exec("UPDATE payout_profiles SET identity_status = 'approved', tier2_status = 'approved', tier2_ref = 'idv:p2test', tier2_at = 1 WHERE user_id = 'u_maker'");
  await P.reviewProfile(env, 'admin', 'u_maker', { identity: 'approved', tax: 'approved' });
  p = await P.profileOf(env, 'u_maker');
  assert.equal(P.eligible({ ...env, STRIPE_SECRET_KEY: 'sk_live_x', WISE_API_BASE: 'https://api.wise.com' }, p).ok, true, 'a recorded review with passed identity check counts live');
  p = await P.setProfile(env, 'u_maker', { ...ok, legal_name: 'Someone Else', accept: true });
  assert.equal(p.eligibility, 'pending');
  assert.equal(p.tax_status, 'pending', 'changing legal_name resets tax_status too');
  assert.equal(p.identity_status, 'pending');
  assert.equal(p.tier2_status, 'none');
});

test('£100 minimum and the available balance bound a withdrawal; the quote keeps Wise\'s fee off the creator', async () => {
  const env = world(), wise = mockWise(true);
  await ready(env, wise, 11);   // 11 × £8.50 = £93.50
  await assert.rejects(P.requestPayout(env, { ...S, payouts_enabled: false }, 'u_maker', 9350, wise), (e) => e.code === 'payouts_off');
  await assert.rejects(P.requestPayout(env, S, 'u_maker', 9350, wise), (e) => e.code === 'payout_below_minimum' && /£100\.00/.test(e.message));
  await sell(env); await sell(env); clear(env);   // £110.50
  await assert.rejects(P.requestPayout(env, S, 'u_maker', 9999, wise), (e) => e.code === 'payout_amount');
  await assert.rejects(P.requestPayout(env, S, 'u_maker', 11051, wise), (e) => e.code === 'payout_amount');
  const q = await P.requestPayout(env, S, 'u_maker', 10000, wise);   // exactly the minimum
  assert.equal(q.status, 'quoted');
  assert.deepEqual([q.amount_pence, q.net_pence, q.receive_currency, q.estimated_receipt, q.fee_paid_by_hearthcade_pence], [10000, 10000, 'GBP', 10000, 20]);
  assert.equal(payout(env, q.id).source_debit_pence, 10020, 'Horylo\'s debit is the principal plus Wise\'s fee');
  await assert.rejects(P.requestPayout(env, S, 'u_maker', 10000, wise), (e) => e.code === 'payout_open', 'one at a time');
});

test('the full GBP journey: authorise, reserve, fund once above the reserve floor, sent, delivered', async () => {
  const env = world(), wise = mockWise(true);
  await ready(env, wise, 24);   // £204
  const q = await P.requestPayout(env, S, 'u_maker', 20000, wise);
  assert.deepEqual(await P.authorizePayout(env, 'u_maker', q.id, wise), { authorized: true, id: q.id });
  await assert.rejects(P.authorizePayout(env, 'u_maker', q.id, wise), (e) => e.code === 'not_found');
  let b = await P.balanceOf(env, 'u_maker');
  assert.deepEqual([b.available, b.reserved], [400, 20000], 'the £200 is reserved at once');
  // no approved reserve floor: nothing is funded
  assert.equal((await P.runPayouts(env, { ...S, payout_reserve_floor_set: false }, wise)).reserve_floor_unset, 1);
  assert.equal(payout(env, q.id).hold_reason, 'reserve_floor_unset');
  const cash0 = wise.cash;
  const r = await P.runPayouts(env, S, wise);
  assert.equal(r.funded, 1);
  const p = payout(env, q.id);
  assert.ok(p.wise_transfer_id && p.funded_at && p.customer_transaction_id);
  assert.equal(cash0 - wise.cash, 20020, 'Wise debits the principal and its fee once');
  await P.runPayouts(env, S, wise);
  assert.equal(cash0 - wise.cash, 20020, 'a second run never funds again');
  wise.simulate(p.wise_transfer_id, 'outgoing_payment_sent');
  assert.equal((await P.runPayouts(env, S, wise)).sent, 1);
  assert.equal(payout(env, q.id).status, 'sent');
  await P.confirmReceipt(env, 'u_maker', q.id);
  assert.equal(payout(env, q.id).status, 'delivered');
  b = await P.balanceOf(env, 'u_maker');
  assert.deepEqual([b.total, b.available, b.reserved], [400, 400, 0]);
  const exp = env.DB.sql.prepare("SELECT amount FROM finance_journal WHERE kind = 'payout_funded' AND account = 'provider_expense'").get().amount;
  assert.equal(exp, 20, 'the Wise fee is the platform\'s expense');
  balanced(env);
});

test('another currency: Wise converts the whole GBP amount and its fee is added on top of Horylo\'s debit', async () => {
  const env = world(), wise = mockWise(true);
  await P.seedFixtureCreator(env, 'admin', 'u_maker');
  env.DB.sql.exec("UPDATE payout_profiles SET currency = 'EUR'");
  await P.bindRecipient(env, S, 'u_maker', { type: 'iban', details: { IBAN: 'DE89370400440532013000' } }, wise);
  for (let i = 0; i < 12; i++) await sell(env);
  clear(env);
  const q = await P.requestPayout(env, S, 'u_maker', 10200, wise);
  assert.equal(q.receive_currency, 'EUR');
  assert.equal(q.estimated_receipt, Math.round(10200 * 1.17), 'the creator\'s full £102 is converted');
  assert.ok(payout(env, q.id).source_debit_pence > 10200);
});

test('an expired quote is refreshed; one that now gives less waits for the creator to authorise again', async () => {
  const env = world(), wise = mockWise(true);
  await P.seedFixtureCreator(env, 'admin', 'u_maker');
  env.DB.sql.exec("UPDATE payout_profiles SET currency = 'EUR'");
  await P.bindRecipient(env, S, 'u_maker', { type: 'iban', details: { IBAN: 'DE89370400440532013000' } }, wise);
  for (let i = 0; i < 12; i++) await sell(env);
  clear(env);
  const q = await P.requestPayout(env, S, 'u_maker', 10200, wise);
  env.DB.sql.prepare('UPDATE payouts SET quote_expires_at = 0 WHERE id = ?').run(q.id);
  wise.rate.EUR = 1.10;   // the euro got cheaper for the creator
  const r = await P.authorizePayout(env, 'u_maker', q.id, wise);
  assert.equal(r.authorized, false); assert.equal(r.reason, 'quote_changed');
  assert.equal(payout(env, q.id).status, 'reauth');
  // risk review v1, P0-07: the same request again does not authorise the new amount; confirming the new quote does
  await assert.rejects(P.authorizePayout(env, 'u_maker', q.id, wise), (e) => e.code === 'quote_changed');
  assert.deepEqual(await P.authorizePayout(env, 'u_maker', q.id, wise, undefined, { quote: r.quote.quote_ref }), { authorized: true, id: q.id }, 'accepted once the new quote is confirmed');
});

test('R12: a quote that drops after the authorisation waits for the creator with an email and a deadline, then ends with the amount back', async () => {
  const env = { ...world(), DEV_MAIL: '1', DEPLOY_DRIVER: 'local' }, wise = mockWise(true);
  await P.seedFixtureCreator(env, 'admin', 'u_maker');
  env.DB.sql.exec("UPDATE payout_profiles SET currency = 'EUR'");
  await P.bindRecipient(env, S, 'u_maker', { type: 'iban', details: { IBAN: 'DE89370400440532013000' } }, wise);
  env.DB.sql.exec('UPDATE payout_profiles SET recipient_usable_at = 0');
  for (let i = 0; i < 12; i++) await sell(env);
  clear(env);
  const q = await P.requestPayout(env, S, 'u_maker', 10200, wise);
  await P.authorizePayout(env, 'u_maker', q.id, wise);
  const before = (await P.balanceOf(env, 'u_maker')).available;
  env.DB.sql.prepare('UPDATE payouts SET quote_expires_at = 0 WHERE id = ?').run(q.id);
  wise.rate.EUR = 1.10;
  const sent = devOutbox.length;
  await P.runPayouts(env, S, wise);
  let row = payout(env, q.id);
  assert.deepEqual([row.status, row.hold_reason], ['reauth', 'quote_changed']);
  assert.ok(row.action_due_at > Date.now(), 'the action period starts');
  assert.ok(devOutbox.slice(sent).some((m) => /confirm the new amount/.test(m.text)), 'the creator is emailed');
  assert.equal(wise.transfers.size, 0);
  // a later run before the deadline leaves it alone
  await P.runPayouts(env, S, wise);
  assert.equal(payout(env, q.id).status, 'reauth');
  // past the deadline: cancelled, the reservation returned once
  env.DB.sql.prepare('UPDATE payouts SET action_due_at = 1 WHERE id = ?').run(q.id);
  await P.runPayouts(env, S, wise);
  await P.runPayouts(env, S, wise);
  row = payout(env, q.id);
  assert.equal(row.status, 'canceled');
  assert.equal((await P.balanceOf(env, 'u_maker')).available, before + 10200);
});

test('R12: authorising the new amount clears the action period', async () => {
  const env = world(), wise = mockWise(true);
  await P.seedFixtureCreator(env, 'admin', 'u_maker');
  env.DB.sql.exec("UPDATE payout_profiles SET currency = 'EUR'");
  await P.bindRecipient(env, S, 'u_maker', { type: 'iban', details: { IBAN: 'DE89370400440532013000' } }, wise);
  env.DB.sql.exec('UPDATE payout_profiles SET recipient_usable_at = 0');
  for (let i = 0; i < 12; i++) await sell(env);
  clear(env);
  const q = await P.requestPayout(env, S, 'u_maker', 10200, wise);
  await P.authorizePayout(env, 'u_maker', q.id, wise);
  env.DB.sql.prepare('UPDATE payouts SET quote_expires_at = 0 WHERE id = ?').run(q.id);
  wise.rate.EUR = 1.10;
  await P.runPayouts(env, S, wise);
  assert.equal(payout(env, q.id).status, 'reauth');
  await P.authorizePayout(env, 'u_maker', q.id, wise, undefined, { receive: payout(env, q.id).target_estimate });
  const row = payout(env, q.id);
  assert.deepEqual([row.status, row.action_due_at, row.hold_reason], ['authorized', null, null]);
});

test('oldest request first: when it does not fit in the cash above the floor, it and every later one wait', async () => {
  const env = world(), wise = mockWise(true);
  await ready(env, wise, 24, 'u_maker');
  await ready(env, wise, 12, 'u_maker2');
  const a = await P.requestPayout(env, S, 'u_maker', 20000, wise);
  await P.authorizePayout(env, 'u_maker', a.id, wise);
  env.DB.sql.prepare('UPDATE payouts SET requested_at = 1 WHERE id = ?').run(a.id);
  const b = await P.requestPayout(env, S, 'u_maker2', 10000, wise);
  await P.authorizePayout(env, 'u_maker2', b.id, wise);
  wise.cash = 100000 + 15000;   // the floor plus £150: enough for the £100, not for the older £200
  const r = await P.runPayouts(env, S, wise);
  assert.deepEqual([r.insufficient_cash, r.queued], [1, 1]);
  assert.equal(payout(env, a.id).hold_reason, 'insufficient_cash');
  assert.equal(payout(env, b.id).status, 'authorized', 'the smaller, later request waits its turn');
  wise.cash = 100000 + 40000;
  const r2 = await P.runPayouts(env, S, wise);
  assert.equal(r2.funded, 2);
});

test('a refund after authorisation but before funding stops the withdrawal and returns the amount once', async () => {
  const env = world(), wise = mockWise(true);
  await ready(env, wise, 12);   // £102
  const q = await P.requestPayout(env, S, 'u_maker', 10200, wise);
  await P.authorizePayout(env, 'u_maker', q.id, wise);
  await refundPurchase(env, { paymentIntent: env.DB.sql.prepare('SELECT payment_intent FROM purchases LIMIT 1').get().payment_intent });
  assert.equal((await P.runPayouts(env, S, wise)).canceled_refund, 1);
  assert.equal(payout(env, q.id).status, 'canceled');
  assert.equal(wise.transfers.size, 0, 'nothing was sent');
  const b = await P.balanceOf(env, 'u_maker');
  assert.deepEqual([b.total, b.reserved], [10200 - 850, 0]);
  balanced(env);
});

test('a refund of a sale already paid out becomes an offset: £8.50 owed back, taken from future earnings', async () => {
  const env = world(), wise = mockWise(true);
  await ready(env, wise, 12);   // £102 from twelve standard sales
  const q = await P.requestPayout(env, S, 'u_maker', 10200, wise);
  await P.authorizePayout(env, 'u_maker', q.id, wise);
  await P.runPayouts(env, S, wise);
  wise.simulate(payout(env, q.id).wise_transfer_id, 'outgoing_payment_sent');
  await P.runPayouts(env, S, wise);
  assert.equal((await P.balanceOf(env, 'u_maker')).total, 0);
  await refundPurchase(env, { paymentIntent: env.DB.sql.prepare('SELECT payment_intent FROM purchases LIMIT 1').get().payment_intent });
  let b = await P.balanceOf(env, 'u_maker');
  assert.deepEqual([b.offset, b.available], [850, 0]);
  await sell(env); clear(env);   // the next sale pays it back first
  b = await P.balanceOf(env, 'u_maker');
  assert.deepEqual([b.offset, b.total, b.available], [0, 0, 0]);
});

test('a create call that times out is resolved by Wise\'s idempotency: one transfer, funded once', async () => {
  const env = world(), wise = mockWise(true);
  await ready(env, wise, 12);
  const q = await P.requestPayout(env, S, 'u_maker', 10200, wise);
  await P.authorizePayout(env, 'u_maker', q.id, wise);
  wise.failNext.createTransfer = 'unknown';   // created at Wise, the answer lost
  assert.equal((await P.runPayouts(env, S, wise)).unknown, 1);
  assert.equal(payout(env, q.id).status, 'unknown');
  const cash = wise.cash;
  assert.equal((await P.runPayouts(env, S, wise)).funded, 1);
  assert.equal(wise.transfers.size, 1, 'the retry found the same transfer');
  assert.equal(cash - wise.cash, 10220);
  await P.runPayouts(env, S, wise);
  assert.equal(cash - wise.cash, 10220);
});

test('a funding call that times out is looked up, never repeated blindly', async () => {
  const env = world(), wise = mockWise(true);
  await ready(env, wise, 12);
  const q = await P.requestPayout(env, S, 'u_maker', 10200, wise);
  await P.authorizePayout(env, 'u_maker', q.id, wise);
  const cash = wise.cash;
  wise.failNext.fund = 'unknown';   // funded at Wise, the answer lost
  assert.equal((await P.runPayouts(env, S, wise)).unknown, 1);
  await P.runPayouts(env, S, wise);
  const p = payout(env, q.id);
  assert.ok(p.funded_at, 'recorded as funded from Wise\'s own record');
  assert.equal(cash - wise.cash, 10220, 'and funded once');
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM finance_journal WHERE kind = 'payout_funded'").get().n, 3);
  balanced(env);
});

test('returned funds come back to the creator once; a duplicate webhook is ignored', async () => {
  const env = world(), wise = mockWise(true);
  await ready(env, wise, 12);
  const q = await P.requestPayout(env, S, 'u_maker', 10200, wise);
  await P.authorizePayout(env, 'u_maker', q.id, wise);
  await P.runPayouts(env, S, wise);
  const t = payout(env, q.id).wise_transfer_id;
  wise.simulate(t, 'funds_refunded');
  // Wise's state change came first: the refund amount is waited for (N3), then booked when transfers#refund names it
  assert.equal(await P.wiseEvent(env, S, 'dlv_0', t, 'funds_refunded', wise), 'refund_pending');
  const refund = { type: 'transfers#refund', refundAmount: 102.00, refundCurrency: 'GBP' };
  assert.equal(await P.wiseEvent(env, S, 'dlv_1', t, 'funds_refunded', wise, refund), 'returned');
  assert.equal(await P.wiseEvent(env, S, 'dlv_1', t, 'funds_refunded', wise, refund), 'duplicate');
  assert.equal(await P.wiseEvent(env, S, 'dlv_2', t, 'funds_refunded', wise), 'returned');   // a second delivery: still once
  assert.equal(payout(env, q.id).status, 'returned');
  assert.deepEqual(ledger(env).filter(([k]) => k.startsWith('payout')), [['payout', -10200], ['payout_returned', 10200]]);
  assert.equal((await P.balanceOf(env, 'u_maker')).available, 10200);
  balanced(env);
});

test('a changed payout account waits 48 hours; a step not taken within 7 days cancels an unfunded withdrawal', async () => {
  const env = world(), wise = mockWise(true);
  await ready(env, wise, 24);
  // the account changes: usable 48 hours later
  await P.bindRecipient(env, S, 'u_maker', { type: 'sort_code', details: { sortCode: '200000', accountNumber: '55779911' } }, wise);
  const prof = await P.profileOf(env, 'u_maker');
  assert.ok(Math.abs(prof.recipient_usable_at - (Date.now() + 48 * 3600000)) < 5000);
  await assert.rejects(P.requestPayout(env, S, 'u_maker', 10000, wise), (e) => e.code === 'payout_account_hold');
  env.DB.sql.exec('UPDATE payout_profiles SET recipient_usable_at = 0');
  const q = await P.requestPayout(env, S, 'u_maker', 10000, wise);
  await P.authorizePayout(env, 'u_maker', q.id, wise);
  // the creator's check lapses before funding: the withdrawal waits, with 7 days to act
  env.DB.sql.exec("UPDATE payout_profiles SET identity_status = 'pending', eligibility = 'pending'");
  await P.runPayouts(env, S, wise);
  let p = payout(env, q.id);
  assert.equal(p.status, 'held'); assert.equal(p.hold_reason, 'payout_review_pending');
  assert.ok(Math.abs(p.action_due_at - (Date.now() + 7 * DAY)) < 5000);
  env.DB.sql.prepare('UPDATE payouts SET action_due_at = 1 WHERE id = ?').run(q.id);
  assert.equal((await P.runPayouts(env, S, wise)).action_expired, 1);
  p = payout(env, q.id);
  assert.equal(p.status, 'canceled');
  assert.equal((await P.balanceOf(env, 'u_maker')).reserved, 0);
  assert.equal(wise.transfers.size, 0);
});

test('a final settlement can pay what is left below the £100 minimum', async () => {
  const env = world(), wise = mockWise(true);
  await ready(env, wise, 3);   // £25.50
  await assert.rejects(P.requestPayout(env, S, 'u_maker', 2550, wise), (e) => e.code === 'payout_below_minimum');
  const q = await P.requestPayout(env, S, 'u_maker', 2550, wise, { final: true });
  assert.equal(payout(env, q.id).final, 1);
  // a final payment belongs to an open final settlement to the locked account (risk review v1, P0-08)
  env.DB.sql.prepare("INSERT INTO final_settlements (id, user_id, status, reason, recipient_id, email, created_by, created_at) VALUES ('fs_1', 'u_maker', 'open', 'ended', ?, 'm@x.test', 'admin', 0)").run(payout(env, q.id).recipient_id);
  await P.authorizePayout(env, 'u_maker', q.id, wise);
  assert.equal((await P.runPayouts(env, S, wise)).funded, 1);
});

test('the creator\'s view: balance, eligibility and withdrawals in GBP', async () => {
  const env = world(), wise = mockWise(true);
  await ready(env, wise, 12);
  const v = await P.payoutView(env, 'u_maker');
  assert.equal(v.balance.currency, 'gbp');
  assert.equal(v.balance.available, 10200);
  assert.equal(v.eligibility.ok, true);
  assert.ok(v.ledger.every((l) => l.currency === 'gbp'));
});

test('a transfer Wise returns after it was sent and confirmed delivered still gives the amount back, once', async () => {
  const env = world(), wise = mockWise(true);
  await ready(env, wise, 12);
  const q = await P.requestPayout(env, S, 'u_maker', 10200, wise);
  await P.authorizePayout(env, 'u_maker', q.id, wise);
  await P.runPayouts(env, S, wise);
  const t = payout(env, q.id).wise_transfer_id;
  wise.simulate(t, 'outgoing_payment_sent');
  await P.runPayouts(env, S, wise);
  await P.confirmReceipt(env, 'u_maker', q.id);
  assert.equal(payout(env, q.id).status, 'delivered');
  assert.equal((await P.balanceOf(env, 'u_maker')).total, 0);
  wise.simulate(t, 'funds_refunded');   // the receiving bank sent it back days later
  assert.equal(await P.wiseEvent(env, S, 'dlv_late0', t, 'funds_refunded', wise), 'refund_pending');
  // no refund event within the hour: the whole net amount is given back, with an admin alert
  env.DB.sql.exec(`UPDATE payouts SET hold_reason = 'refund_wait:1' WHERE wise_transfer_id = '${t}'`);
  assert.equal(await P.wiseEvent(env, S, 'dlv_late', t, 'funds_refunded', wise), 'returned');
  assert.equal(await P.wiseEvent(env, S, 'dlv_late2', t, 'funds_refunded', wise), 'returned');
  assert.equal(payout(env, q.id).status, 'returned');
  assert.equal((await P.balanceOf(env, 'u_maker')).available, 10200);
  assert.deepEqual(ledger(env).filter(([k]) => k.startsWith('payout')), [['payout', -10200], ['payout_returned', 10200]]);
  balanced(env);
});

test('an admin adjustment is one ledger row and one balanced entry, with a note, and the same key counts once', async () => {
  const env = world();
  await assert.rejects(P.adjustEarnings(env, 'u_admin', 'u_maker', 1250, ''), (e) => e.code === 'note_required');
  await assert.rejects(P.adjustEarnings(env, 'u_admin', 'u_maker', 0, 'x'), (e) => e.code === 'amount_nonzero');
  assert.equal(await P.adjustEarnings(env, 'u_admin', 'u_maker', 1250, 'Returned outside Wise reports', 'k1'), true);
  assert.equal(await P.adjustEarnings(env, 'u_admin', 'u_maker', 1250, 'Returned outside Wise reports', 'k1'), false);
  assert.equal(await P.adjustEarnings(env, 'u_admin', 'u_maker', -250, 'Correction', 'k2'), true);
  assert.deepEqual(ledger(env), [['adjustment', 1250], ['adjustment', -250]]);
  assert.equal((await P.balanceOf(env, 'u_maker')).available, 1000);
  balanced(env);
});

// ---- Game Jam prizes are never withdrawable (sanchai, 2026-12-22); paying them: tests/prize-payments.mjs -------------

const oldPrizeLine = (env, pence = 25000) => env.DB.sql.prepare("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('u_maker', 'jam_prize', ?, 'aw_old', 'Prize', 0, 0, 'gbp', 'jam_prize:aw_old')").run(pence);

test('only royalties can be withdrawn: a prize line in the ledger adds nothing to the balance, a withdrawal or a final settlement', async () => {
  const F = await import('../src/settlement.ts');
  const env = world(), wise = mockWise(true);
  await P.seedFixtureCreator(env, 'admin', 'u_maker');
  await P.bindRecipient(env, S, 'u_maker', { type: 'sort_code', details: { sortCode: '040004', accountNumber: '12345678' } }, wise);
  env.DB.sql.exec('UPDATE payout_profiles SET recipient_usable_at = 0');
  for (let i = 0; i < 20; i++) await sell(env); // 20 x £8.50 = £170
  clear(env);
  const before = await P.balanceOf(env, 'u_maker');
  oldPrizeLine(env);
  assert.deepEqual(await P.balanceOf(env, 'u_maker'), before);
  assert.equal(before.available, 17000);
  const al = await F.allocation(env, S, 'u_maker');
  assert.ok(!al.sales.some((s) => s.ref === 'aw_old'));
  assert.equal(al.totals.now + al.totals.reserve + al.totals.clearing + al.totals.held, before.total);
  await assert.rejects(P.requestPayout(env, S, 'u_maker', 17001, wise), (e) => e.code === 'payout_amount');
  const q = await P.requestPayout(env, S, 'u_maker', 17000, wise);
  assert.equal(q.amount_pence, 17000);
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM payouts WHERE payout_kind = 'prize' OR award_id IS NOT NULL").get().n, 0);
});

test('IRS buckets: royalties Box 2, prizes Box 3 ($2,000 from 2026), prizes to non-US winners 1042-S income code 23', async () => {
  const TB = await import('../src/taxbandits.ts');
  assert.deepEqual(TB.taxBucketFor({ taxForm: 'W-9', payoutKind: 'royalty', taxYear: 2026, annualUsdCents: 1000 }), { bucket: '1099_misc_box2', form: 'Form1099MISC', box: 'Box 2', threshold_usd_cents: 1000, reportable: true });
  assert.equal(TB.taxBucketFor({ taxForm: 'W-9', payoutKind: 'prize', taxYear: 2026, annualUsdCents: 199999 }).reportable, false);
  assert.equal(TB.taxBucketFor({ taxForm: 'W-9', payoutKind: 'prize', taxYear: 2026, annualUsdCents: 200000 }).reportable, true);
  assert.equal(TB.taxBucketFor({ taxForm: 'W-9', payoutKind: 'prize', taxYear: 2025, annualUsdCents: 60000 }).reportable, true);
  assert.equal(TB.taxBucketFor({ taxForm: 'W-8BEN', payoutKind: 'prize', taxYear: 2026, annualUsdCents: 5000 }).box, 'Income Code 23');
  const sum = TB.summarizeTaxBuckets('W-9', [
    { payout_kind: 'royalty', amount_pence: 1000, withholding_pence: 0, gbp_usd_rate: '1.25' },
    { payout_kind: 'prize', amount_pence: 100000, withholding_pence: 0, gbp_usd_rate: '1.25' },
  ], 2026);
  assert.equal(sum.royalty.reportable, true);
  assert.equal(sum.prize.reportable, false);
});

test('Wise HTTP 429 honors Retry-After backoff on retry and stops queue when persistent', async () => {
  const { wise, WiseRateLimited } = await import('../src/wise.ts');
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    if (calls === 1) return new Response('slow down', { status: 429, headers: { 'retry-after': '0' } });
    return Response.json([{ currency: 'GBP', amount: { value: 500 } }]);
  };
  try {
    const api = wise({ WISE_API_TOKEN: 'tok', WISE_PROFILE_ID: '123', WISE_API_BASE: 'https://wise.test' });
    assert.equal(await api.gbpBalance(), 50000, 'retries once after honoring Retry-After and succeeds');
    assert.equal(calls, 2);
    assert.ok(!api.rateLimited);

    // Persistent 429 marks api.rateLimited = true and throws WiseRateLimited
    globalThis.fetch = async () => new Response('slow down', { status: 429, headers: { 'retry-after': '0' } });
    await assert.rejects(api.gbpBalance(), (e) => e instanceof WiseRateLimited && e.status === 429);
    assert.equal(api.rateLimited, true);
  } finally { globalThis.fetch = realFetch; }
});

test('a takedown stops the jam prizes of that game and leaves the creator\'s royalties alone; an interrupted one is finished', async () => {
  const { takedownGame } = await import('../src/takedown.ts');
  const { holdGameEarnings, finishTakedownHolds } = await import('../src/risk-admin.ts');
  const env = world(), t0 = Date.now();
  for (let i = 0; i < 20; i++) await sell(env);
  clear(env);
  const award = (id, pid, status) => {
    env.DB.sql.prepare("INSERT OR IGNORE INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES (?, 'u_maker', ?, 'Jam Entry', 'live', 0, 0, 0)").run(pid, pid);
    env.DB.sql.exec("INSERT OR IGNORE INTO jams (id, slug, host_id, title, starts_at, ends_at, voting_ends_at, featured, status, created_at) VALUES ('jam_off', 'winter-jam', 'admin', 'Winter Jam', 0, 100, 200, 1, 'active', 0)");
    env.DB.sql.prepare("INSERT INTO jam_prizes (id, jam_id, slot_key, track, recipient_role, rank_from, rank_to, kind, label_i18n, amount_pence, created_at) VALUES (?, 'jam_off', ?, 'overall', 'creator', 1, 1, 'cash_gbp', '{}', 25000, 0)").run('jp_' + id, id);
    env.DB.sql.prepare("INSERT INTO jam_awards (id, jam_id, prize_id, project_id, user_id, recipient_role, rank, kind, amount_pence, status, created_at, updated_at) VALUES (?, 'jam_off', ?, ?, 'u_maker', 'creator', 1, 'cash_gbp', 25000, ?, ?, ?)").run(id, 'jp_' + id, pid, status, t0, t0);
  };
  const st = (id) => env.DB.sql.prepare('SELECT status FROM jam_awards WHERE id = ?').get(id).status, game = (id) => env.DB.sql.prepare('SELECT * FROM projects WHERE id = ?').get(id);
  const hold = (o, g, r) => holdGameEarnings(env, o, g, r);
  award('aw_a', 'g_jam', 'fulfilled'); // paid earlier
  award('aw_b', 'g_jam2', 'checking');
  await takedownGame(env, game('g_jam'), 'minor', 'cover gap', 'admin', hold, t0);
  assert.equal(st('aw_a'), 'fulfilled');
  await takedownGame(env, game('g_jam'), 'misleading', 'fake screenshots', 'admin', hold, t0 + 1000);
  assert.equal(st('aw_a'), 'held');
  await takedownGame(env, game('g_jam'), 'fraud', 'stolen entry', 'admin', hold, t0 + 2 * DAY);
  assert.equal(st('aw_a'), 'revoked');
  assert.equal((await P.balanceOf(env, 'u_maker', t0 + 30 * DAY)).available, 17000);
  // a takedown that crashed half way is finished later
  await assert.rejects(takedownGame(env, game('g_jam2'), 'fraud', 'scam', 'admin', async () => { throw new Error('boom'); }, t0 + 3 * DAY));
  assert.equal(await finishTakedownHolds(env), 1);
  assert.equal(st('aw_b'), 'revoked');
  assert.equal((await P.balanceOf(env, 'u_maker', t0 + 30 * DAY)).available, 17000);
  balanced(env);
});

test('individuals only: a company, LLC or studio name is refused as the legal name; personal names pass', () => {
  const base = { country: 'GB', tax_form: 'W-8BEN', currency: 'GBP' };
  for (const n of ['Acme Ltd', 'Acme Ltd.', 'Foo, Inc.', 'Bar LLC', 'Baz GmbH', 'Qux Pty Ltd', 'Holding Ventures Ltd', 'Nova PLC']) {
    assert.throws(() => P.checkProfile({ ...base, legal_name: n }, S), (e) => e.code === 'company_legal_name', n);
  }
  for (const n of ['Linda Incorvaia', 'Studdard Jones', 'Maria Limiteda', 'Corporan Diaz', 'K.K. Lee', 'Jean-Luc Picard']) {
    assert.equal(P.looksLikeCompany(n), false, n);
  }
  for (const n of ['某某有限公司', '株式会社テスト', '주식회사 테스트', '像素工作室']) assert.equal(P.looksLikeCompany(n), true, n);
});

test('creator license declaration: individual, a country and true answers are required; closed payout countries need an acknowledgement', async () => {
  const D = await import('../src/license-declaration.ts');
  const open = { payout_countries: 'GB,US', payout_alipay_enabled: false };
  const ok = { individual: true, country: 'gb', truthful: true };
  assert.deepEqual(D.checkDeclaration(open, ok), { country: 'GB', tax_form: 'W-8BEN', payout_supported: true, unsupported_ack: false });
  assert.equal(D.checkDeclaration(open, { ...ok, country: 'US' }).tax_form, 'W-9');
  const code = (raw) => { try { D.checkDeclaration(open, raw); return null; } catch (e) { return e.code; } };
  assert.equal(code(undefined), 'individual_required');
  assert.equal(code({ ...ok, individual: false }), 'individual_required');
  assert.equal(code({ ...ok, country: '' }), 'declaration_country');
  assert.equal(code({ ...ok, truthful: false }), 'declaration_truthful');
  assert.equal(code({ ...ok, country: 'FR' }), 'declaration_unsupported_ack');
  assert.deepEqual(D.checkDeclaration(open, { ...ok, country: 'FR', unsupported_ack: true }), { country: 'FR', tax_form: 'W-8BEN', payout_supported: false, unsupported_ack: true });
  assert.equal(code({ ...ok, country: 'IR', unsupported_ack: true }), null);   // sanctioned: never a payout country
  assert.equal(D.checkDeclaration(open, { ...ok, country: 'IR', unsupported_ack: true }).payout_supported, false);
  const e = world();
  const id = await D.recordDeclaration(e, 'u_maker', 'term', D.checkDeclaration(open, { ...ok, country: 'FR', unsupported_ack: true }));
  const row = e.DB.sql.prepare('SELECT * FROM license_declarations WHERE id = ?').get(id);
  assert.equal(row.user_id, 'u_maker'); assert.equal(row.country, 'FR'); assert.equal(row.payout_supported, 0); assert.equal(row.unsupported_ack, 1); assert.equal(row.version, D.DECLARATION_VERSION);
  const src = readFileSync(new URL('../src/routes/api/purchases.ts', import.meta.url), 'utf8');
  assert.match(src, /recordDeclaration\(c\.env, u\.id, b\.plan, checkDeclaration\(s, b\.declaration\)\)/);
  assert.match(src, /declaration_id: declaration/);
});

// ---- re-verification 2026-12-19 ------------------------------------------------------------------------------------

/** Money alerts raised while `fn` runs (moneyAlertMail logs each one with its subject). */
async function alertsDuring(fn) {
  const warn = console.warn, seen = [];
  console.warn = (...a) => { if (a[0] === 'money alert') seen.push(String(a[1])); };
  try { await fn(); } finally { console.warn = warn; }
  return seen;
}

/** A creator with an authorised £102 withdrawal to a EUR account (a cross-currency quote). */
async function authorisedEur(env, wise) {
  await P.seedFixtureCreator(env, 'admin', 'u_maker');
  env.DB.sql.exec("UPDATE payout_profiles SET currency = 'EUR'");
  await P.bindRecipient(env, S, 'u_maker', { type: 'iban', details: { IBAN: 'DE89370400440532013000' } }, wise);
  for (let i = 0; i < 12; i++) await sell(env);
  clear(env);
  const q = await P.requestPayout(env, S, 'u_maker', 10200, wise);
  await P.authorizePayout(env, 'u_maker', q.id, wise);
  return q.id;
}

test('a quote Wise answers with an error is not a below-authorised cancel: the transfer waits unfunded and is funded once readable', async () => {
  // step(): the provisional transfer amount (priced on bank transfer) is below the authorisation; the quote read fails
  const env = world(), wise = mockWise(true), id = await authorisedEur(env, wise), cash = wise.cash;
  let broken = true, reads = 0;
  const api = Object.assign(Object.create(wise), {
    async createTransfer(a) { const tr = await wise.createTransfer(a); return { ...tr, targetValue: tr.targetValue - 500 }; },
    async getQuote(qid) {
      reads++;
      if (broken) throw Object.assign(new Error('quote not found'), { code: 'wise_error' });
      return { ...wise.quotes.get(qid), status: 'ACCEPTED', rateType: 'FIXED', rateExpiresAt: Date.now() + 3600000 };
    },
  });
  let r1;
  const alerts = await alertsDuring(async () => { r1 = await P.runPayouts(env, S, api); });
  assert.equal(r1.quote_unreadable, 1);
  let p = payout(env, id);
  assert.deepEqual([p.status, p.hold_reason, p.funded_at], ['funding', 'prefund:quote_unreadable', null]);
  assert.equal(wise.transfers.get(p.wise_transfer_id).status, 'incoming_payment_waiting', 'not cancelled at Wise');
  assert.equal(wise.cash, cash);
  // follow(): still unreadable on the next run, still waiting, the admins told once
  let r2;
  alerts.push(...await alertsDuring(async () => { r2 = await P.runPayouts(env, S, api); }));
  assert.equal(r2.quote_unreadable, 1);
  assert.equal(payout(env, id).status, 'funding');
  assert.equal(alerts.filter((m) => /quote could not be read/.test(m)).length, 1, 'the admins are told once');
  // readable again: funded
  broken = false;
  const r3 = await P.runPayouts(env, S, api);
  assert.equal(r3.funded, 1);
  p = payout(env, id);
  assert.ok(p.funded_at);
  assert.equal(reads, 3);
  balanced(env);
});

test('a charge risk check that keeps failing goes to the settlement holds and the admins once, never drops out silently', async () => {
  const env = world();
  Object.assign(env, { STRIPE_API_BASE: 'https://stripe.test' });
  await sell(env, { paymentIntent: 'pi_rc', providerRef: 'cs_rc' });
  const id = purchase(env, 'pi_rc').id;
  const prepare = env.DB.prepare;
  env.DB.prepare = (q) => { if (/^UPDATE purchases SET radar_level/.test(q)) throw new Error('D1 timeout'); return prepare(q); };
  const real = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ id: 'pi_rc', latest_charge: { balance_transaction: { id: 'txn_rc', amount: 1000, fee: 35, net: 965, currency: 'gbp', available_on: 0 }, outcome: { risk_level: 'normal', type: 'authorized' } } }), { status: 200 });
  let alerts;
  try { alerts = await alertsDuring(async () => { for (let i = 0; i < 25; i++) await P.fillProcessingFees(env); }); } finally { globalThis.fetch = real; env.DB.prepare = prepare; }
  const row = purchase(env, 'pi_rc');
  assert.equal(row.fee_attempts, 20, 'every failed check counts, and none after the last');
  assert.match(row.settlement_issue, /^fee unreadable: the charge risk check/);
  assert.equal(row.processing_cents, null);
  assert.ok((await P.adminPayouts(env)).settlement_holds.some((h) => h.id === id), 'shown to admins');
  assert.equal(alerts.filter((m) => /charge risk check keeps failing/.test(m)).length, 1, 'told once');
  // released by an admin: checked again, and booked
  assert.equal(await P.releaseSettlementHold(env, 'game', id, 'checked in Stripe'), true);
  globalThis.fetch = async () => new Response(JSON.stringify({ id: 'pi_rc', latest_charge: { balance_transaction: { id: 'txn_rc', amount: 1000, fee: 35, net: 965, currency: 'gbp', available_on: 0 }, outcome: { risk_level: 'normal', type: 'authorized' } } }), { status: 200 });
  try { assert.equal(await P.fillProcessingFees(env), 1); } finally { globalThis.fetch = real; }
  assert.equal(purchase(env, 'pi_rc').processing_cents, 35);
});

test('stripVendor takes out the vendor name as a word only', async () => {
  const { stripVendor } = await import('../src/wise.ts');
  assert.equal(stripVendor('Wise said no; TransferWise too. wise.com'), 'the payout service said no; the payout service too. the payout service.com');
  assert.equal(stripVendor("Wise's answer"), "the payout service's answer");
  assert.equal(stripVendor('otherwise likewise clockwise Wiseman'), 'otherwise likewise clockwise Wiseman');
  assert.equal(stripVendor('wise_error', 'provider'), 'provider_error');
});

test('#668: reserveFloor includes unremitted GBP withholding and pending/refunding GBP refunds', async () => {
  const env = world();
  const base = { payout_reserve_floor_cents: 5000, dispute_fee_cents: 1500 };
  assert.equal(await P.reserveFloor(env, base), 5000);
  // 2400p unremitted withholding liability (credit = negative in finance_journal)
  env.DB.sql.prepare("INSERT INTO finance_journal (entry, ref, kind, account, amount, currency, created_at) VALUES ('e1', 'po_w1', 'payout_reserve', 'withholding', -2400, 'gbp', 1)").run();
  // 1200p pending Stripe refund in GBP (USD pending refund excluded from GBP floor)
  env.DB.sql.prepare("INSERT INTO stripe_refunds (id, payment_intent, purchase_id, amount, currency, status, requested_by, created_at, updated_at) VALUES ('re_p1', 'pi_p1', 'pur_p1', 1200, 'gbp', 'pending', 'buyer', 1, 1), ('re_usd', 'pi_u1', 'pur_u1', 900, 'usd', 'pending', 'buyer', 1, 1)").run();
  // 800p refunding request with no stripe_refunds row yet
  env.DB.sql.prepare("INSERT INTO refund_requests (id, purchase_id, user_id, project_id, owner_id, price_cents, status, played_seconds, bought_at, created_at, origin) VALUES ('rr_1', 'pur_r1', 'u_b', 'g1', 'u_maker', 800, 'refunding', 0, 0, 1, 'buyer')").run();
  assert.equal(await P.reserveFloor(env, base), 5000 + 2400 + 1200 + 800);
});

test('#668: stuck authorized payout throwing in step() is held as step_error so newer fundings proceed', async () => {
  const env = world(), wise = mockWise(true);
  await ready(env, wise, 12, 'u_maker');
  await ready(env, wise, 12, 'u_maker2');
  env.DB.sql.exec('UPDATE payout_profiles SET recipient_usable_at = 0');
  const q1 = await P.requestPayout(env, S, 'u_maker', 10000, wise);
  const q2 = await P.requestPayout(env, S, 'u_maker2', 10000, wise);
  await P.authorizePayout(env, 'u_maker', q1.id, wise, S);
  await P.authorizePayout(env, 'u_maker2', q2.id, wise, S);
  // Force q1 older and make its transferRequirements throw; q2 fits only if q1 does NOT stay in olderWaiting
  env.DB.sql.prepare('UPDATE payouts SET requested_at = requested_at - 10000, quote_expires_at = ? WHERE id = ?').run(Date.now() + 3600_000, q1.id);
  wise.cash = S.payout_reserve_floor_cents + payout(env, q2.id).source_debit_pence;
  const origReq = wise.transferRequirements.bind(wise);
  const q1Quote = payout(env, q1.id).quote_id;
  wise.transferRequirements = async (a) => {
    if (a.quoteId === q1Quote) throw new Error('simulated route crash');
    return origReq(a);
  };
  const res = await P.runPayouts(env, S, wise);
  assert.equal(res.error, 1);
  assert.equal(res.funded, 1, 'newer payout q2 must fund without being blocked by stuck q1');
  assert.equal(payout(env, q1.id).status, 'held');
  assert.equal(payout(env, q1.id).hold_reason, 'step_error');
  assert.ok(payout(env, q2.id).funded_at != null);
});

test('FB13: WiseRateLimited in step() stops runPayouts cleanly and keeps authorized payouts authorized', async () => {
  const env = world(), wise = mockWise(true);
  await ready(env, wise, 12, 'u_maker');
  await ready(env, wise, 12, 'u_maker2');
  env.DB.sql.exec('UPDATE payout_profiles SET recipient_usable_at = 0');
  const q1 = await P.requestPayout(env, S, 'u_maker', 10000, wise);
  const q2 = await P.requestPayout(env, S, 'u_maker2', 10000, wise);
  await P.authorizePayout(env, 'u_maker', q1.id, wise, S);
  await P.authorizePayout(env, 'u_maker2', q2.id, wise, S);
  env.DB.sql.prepare('UPDATE payouts SET quote_expires_at = ? WHERE id IN (?, ?)').run(Date.now() - 1000, q1.id, q2.id);
  wise.quote = async () => { wise.rateLimited = true; throw new WiseRateLimited('Rate limited.'); };
  const res = await P.runPayouts(env, S, wise);
  assert.equal(res.rate_limited, 1);
  assert.equal(payout(env, q1.id).status, 'authorized');
  assert.equal(payout(env, q1.id).hold_reason, null);
  assert.equal(payout(env, q2.id).status, 'authorized');
  assert.equal(payout(env, q2.id).hold_reason, null);
});

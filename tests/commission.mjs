// The platform's commission (src/money.ts, docs/connect-usd.md): one rate comes off the discounted US dollar price as the
// payment's application fee, 10% for a game or a gift of one, 5% while the game shares its build skill for free and for a
// paid build skill, all of it for a creator license. The rate and the fee are fixed on the order when its checkout opens; a
// discount HearthCade funds comes out of the fee; a change of the rates needs 30 days' notice. Real migrations, in-memory
// SQLite.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACCT, world } from './helpers/connect.mjs';

const M = await import('../src/money.ts');
const { recordPurchase, refundParts, refundPurchase, partialRefund, splitSale, splitSkillSale } = await import('../src/earnings.ts');
const { orderSplit } = await import('../src/services/orders.ts');
const { SETTING_DEFS, applyCommissionChange, putSettings } = await import('../src/settings.ts');
const S = Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v]));
const DAY = 86400000;

let n = 0;
/** A paid order of g1 for $10, or with the given terms, as the checkout's event records it. */
async function sell(env, extra = {}, s = S) {
  const i = ++n;
  env.DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES (?, ?, 'B', '', 'user', 'active', 0)").run(`u_b${i}`, `b${i}@buyer.test`);
  const pi = extra.paymentIntent || `pi_${i}`;
  const added = await recordPurchase(env, s, { userId: `u_b${i}`, projectId: 'g1', ownerId: 'u_maker', title: 'Game One', priceCents: 1000, currency: 'usd', provider: 'stripe', providerRef: `cs_${i}`, stripeAccount: ACCT, ...extra, paymentIntent: pi });
  return { added, row: () => env.DB.sql.prepare('SELECT * FROM purchases WHERE payment_intent = ?').get(pi) };
}

test('a $10 sale: $9.00 to the creator at the standard rate, $9.50 when the game shares its build skill or a build skill is sold', () => {
  assert.deepEqual([S.platform_fee_percent, S.platform_fee_open_percent, S.skill_fee_percent], [10, 5, 5]);
  assert.deepEqual(M.split(1000, M.commissionBps(S, 'game')), { platform: 100, creator: 900 });
  assert.deepEqual(M.split(1000, M.commissionBps(S, 'gift')), { platform: 100, creator: 900 }, 'a gift has the game\'s rate');
  assert.deepEqual(M.split(1000, M.commissionBps(S, 'game', true)), { platform: 50, creator: 950 });
  assert.deepEqual(M.split(1000, M.commissionBps(S, 'gift', true)), { platform: 50, creator: 950 });
  assert.deepEqual(splitSale(1000, S), { fee: 100, net: 900, cut: 100, cut_percent: 10, bps: 1000 });
  assert.deepEqual(splitSkillSale(1000, S), { fee: 50, net: 950, cut: 50, cut_percent: 5, bps: 500 });
  assert.deepEqual(M.split(5000, M.commissionBps(S, 'license')), { platform: 5000, creator: 0 }, 'a license is the platform\'s own sale');
  // half cents go to the platform, and the two sides always add up to the price
  assert.deepEqual(M.split(5, 1000), { platform: 1, creator: 4 });
  assert.deepEqual(M.split(14, 1000), { platform: 1, creator: 13 });
  for (let b = 0; b < 3000; b += 7) { const s = M.split(b, 1000); assert.equal(s.platform + s.creator, b); }
});

test('US dollars as shown and as typed', () => {
  assert.equal(M.CURRENCY, 'usd');
  assert.equal(M.usd(850), '$8.50');
  assert.equal(M.usd(10000), '$100.00');
  assert.equal(M.usd(-5), '−$0.05');
  assert.equal(M.parseDollars('100'), 10000);
  assert.equal(M.parseDollars('$12.5'), 1250);
  assert.equal(M.parseDollars('12.345'), null);
  assert.equal(M.parseDollars('£12'), null);
  assert.equal(M.MIN_CHARGE_CENTS, 50, 'Stripe\'s smallest card charge in US dollars');
});

test('a sale is recorded once, with the fee, the creator\'s part and what the buyer paid in their own currency as evidence', async () => {
  const env = await world();
  const a = await sell(env, { paymentIntent: 'pi_a', providerRef: 'cs_a', presentment: { currency: 'EUR', amount: 920 } });
  assert.equal(a.added, true);
  assert.equal((await sell(env, { paymentIntent: 'pi_a', providerRef: 'cs_a' })).added, false, 'the same checkout twice is one sale');
  const p = a.row();
  assert.deepEqual([p.price_cents, p.fee_cents, p.net_cents, p.currency, p.commission_bps, p.fee_policy, p.stripe_account], [1000, 100, 900, 'usd', 1000, M.FEE_POLICY, ACCT]);
  assert.deepEqual([p.presentment_currency, p.presentment_amount], ['eur', 920]);
});

test('the order fixes the rate and the fee: a change made after it reaches neither', async () => {
  const env = await world(), later = { ...S, platform_fee_percent: 30 };
  assert.equal((await sell(env, { openImplementation: true })).row().fee_cents, 50);
  assert.deepEqual((({ fee_cents, net_cents, commission_bps }) => [fee_cents, net_cents, commission_bps])((await sell(env, { commissionBps: 1000 }, later)).row()), [100, 900, 1000]);
  // the application fee taken with the payment is what is recorded, never a recalculation
  assert.deepEqual((({ fee_cents, net_cents }) => [fee_cents, net_cents])((await sell(env, { commissionBps: 1000, feeCents: 80 }, later)).row()), [80, 920]);
});

test('a discount HearthCade funds comes out of its commission: the creator gets what the full price gives', async () => {
  // list $10, HearthCade gives $0.60 of its $1.00: the buyer pays $9.40, the creator still gets $9.00
  assert.deepEqual(orderSplit(940, 60, 1000), { fee: 40, creator: 900 });
  assert.deepEqual(orderSplit(900, 100, 1000), { fee: 0, creator: 900 }, 'at most the whole commission');
  assert.deepEqual(orderSplit(800, 200, 1000), { fee: 0, creator: 800 }, 'never a fee below zero: Stripe has nothing to take it from');
  assert.deepEqual(orderSplit(50, 0, 10000), { fee: 49, creator: 1 }, 'an application fee stays below the payment');
  const env = await world(), s = await sell(env, { priceCents: 940, subsidyCents: 60, commissionBps: 1000 });
  assert.deepEqual([s.row().fee_cents, s.row().net_cents], [40, 900]);
});

test('a refund takes back both parts in proportion, and a complete one exactly the original', async () => {
  assert.deepEqual(refundParts({ price_cents: 1000, net_cents: 900 }, 333), { refunded: 333, creator: 299, platform: 34 }, 'the platform\'s part takes the rounding');
  assert.deepEqual(refundParts({ price_cents: 1000, net_cents: 900 }, 1000), { refunded: 1000, creator: 900, platform: 100 });
  assert.deepEqual(refundParts({ price_cents: 1000, net_cents: 900 }, 5000), { refunded: 1000, creator: 900, platform: 100 });
  const env = await world(), s = await sell(env);
  assert.equal(await partialRefund(env, s.row().payment_intent, 400), true);
  assert.deepEqual([s.row().status, s.row().refunded_cents], ['paid', 400]);
  assert.equal(await refundPurchase(env, { paymentIntent: s.row().payment_intent }), true);
  assert.deepEqual([s.row().status, s.row().refunded_cents], ['refunded', 1000]);
});

test('a commission change needs 30 days\' notice, applies to orders from its date, and becomes the rate once due', async () => {
  const env = await world(), day = (d) => new Date(Date.now() + d * DAY).toISOString().slice(0, 10);
  const s0 = { ...S, commission_change_on: day(40), platform_fee_percent_next: 12 };
  assert.equal(M.commissionBps(s0, 'game', false, Date.now()), 1000);
  assert.equal(M.commissionBps(s0, 'game', false, Date.now() + 41 * DAY), 1200);
  await assert.rejects(putSettings(env, { commission_change_on: day(10), platform_fee_percent_next: 12 }), /30 days/);
  await putSettings(env, { commission_change_on: day(31), platform_fee_percent_next: 12 });
  // once anything has sold, the current rates are only changed by a scheduled change
  env.DB.sql.exec("INSERT INTO orders (id, user_id, kind, currency, list_cents, amount_cents, commission_bps, fee_policy, platform_cents, creator_cents, status, created_at) VALUES ('ord_1', 'u_buyer', 'game', 'usd', 1000, 1000, 1000, 'connect-1', 100, 900, 'paid', 0)");
  await assert.rejects(putSettings(env, { platform_fee_percent: 20 }), /with notice/);
  await assert.rejects(putSettings(env, { platform_fee_percent_next: 20 }), /already been announced/);
  // the date comes: the job makes the new rate current
  env.DB.sql.prepare("UPDATE settings SET value = ? WHERE key = 'commission_change_on'").run(JSON.stringify(day(-1)));
  assert.equal(await applyCommissionChange(env), true);
  const cur = Object.fromEntries(env.DB.sql.prepare('SELECT key, value FROM settings').all().map((r) => [r.key, JSON.parse(r.value)]));
  assert.deepEqual([cur.platform_fee_percent, cur.commission_change_on], [12, '']);
  assert.equal(await applyCommissionChange(env), false);
});

// The payment processing fee passed on to creators (admin settings sale_processing_percent and
// sale_processing_fixed_cents, set to Stripe's 2.9% + $0.30). Proves, with the live rates (10% cut, 5% for a game that
// shares its build skill for free): the creator is credited price - cut - processing in integer cents and never below
// zero, the fee is kept on the purchase as its own line, a full refund takes back exactly what was credited (so the
// creator ends at zero), and what the daily payout reserves for creators is the credit after both fees.
// Real migrations, in-memory SQLite.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);
const { recordPurchase, refundPurchase, partialRefund, balanceOf, splitSale, splitSkillSale } = await import('../src/earnings.ts');
const { owedToCreators } = await import('../src/platform-payouts.ts');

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

const LIVE = { platform_fee_percent: 10, platform_fee_open_percent: 5, skill_fee_percent: 5, sale_processing_percent: 2.9, sale_processing_fixed_cents: 30, earnings_hold_days: 0, refund_window_hours: 0 };

test('a $4.99 sale: 50¢ platform fee, 44¢ processing, $4.05 to the creator', () => {
  assert.deepEqual(splitSale(499, LIVE), { fee: 94, net: 405, cut: 50, processing: 44, cut_percent: 10 });
  // a game that shares its build skill for free: 5% cut, same processing fee
  assert.deepEqual(splitSale(499, LIVE, true), { fee: 69, net: 430, cut: 25, processing: 44, cut_percent: 5 });
  assert.deepEqual(splitSale(19999, LIVE), { fee: 2000 + 610, net: 19999 - 2610, cut: 2000, processing: 610, cut_percent: 10 });
  assert.deepEqual(splitSkillSale(1000, LIVE), { fee: 50 + 59, net: 891, cut: 50, processing: 59, cut_percent: 5 });
});

test('the creator never goes below zero, and every amount is whole cents', () => {
  for (let price = 0; price <= 1000; price += 7) {
    for (const open of [false, true]) {
      const x = splitSale(price, LIVE, open);
      assert.ok(x.net >= 0 && x.fee <= price, `price ${price}`);
      assert.equal(x.fee + x.net, price);
      for (const v of [x.fee, x.net, x.cut, x.processing]) assert.ok(Number.isInteger(v), `price ${price}: ${v}`);
    }
  }
  assert.deepEqual(splitSale(20, LIVE), { fee: 20, net: 0, cut: 2, processing: 31, cut_percent: 10 });
});

async function sale(env, ref, price, extra = {}) {
  await recordPurchase(env, LIVE, { userId: 'u_buyer' + ref, projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: price, provider: 'stripe', providerRef: 'cs_' + ref, paymentIntent: 'pi_' + ref, ...extra });
}
function setup() {
  const DB = d1();
  DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'G', 'live', 499, 0, 0)").run();
  return { DB };
}

test('a recorded sale keeps the processing fee as its own line and credits price - cut - processing', async () => {
  const env = setup();
  await sale(env, '1', 499);
  const p = env.DB.sql.prepare("SELECT price_cents, fee_cents, processing_cents, net_cents FROM purchases WHERE provider_ref = 'cs_1'").get();
  assert.deepEqual({ ...p }, { price_cents: 499, fee_cents: 94, processing_cents: 44, net_cents: 405 });
  assert.equal((await balanceOf(env, 'u_maker')).total, 405);
  // a build skill sale too
  await recordPurchase(env, LIVE, { userId: 'u_b2', projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 1000, provider: 'stripe', providerRef: 'cs_s', paymentIntent: 'pi_s', item: 'skill' });
  const sp = env.DB.sql.prepare("SELECT fee_cents, processing_cents, net_cents FROM skill_purchases WHERE provider_ref = 'cs_s'").get();
  assert.deepEqual({ ...sp }, { fee_cents: 109, processing_cents: 59, net_cents: 891 });
  assert.equal((await balanceOf(env, 'u_maker')).total, 405 + 891);
});

test('a full refund takes back exactly what was credited: the creator ends at zero for that sale', async () => {
  const env = setup();
  await sale(env, '1', 499);
  await sale(env, '2', 499);
  assert.equal(await refundPurchase(env, { paymentIntent: 'pi_1' }), true);
  assert.equal((await balanceOf(env, 'u_maker')).total, 405);
  // a partial refund of half the price takes back half of the credit (after both fees)
  assert.equal(await partialRefund(env, 'pi_2', 250), true);
  assert.equal((await balanceOf(env, 'u_maker')).total, 405 - Math.round(405 * 250 / 499));
});

test('the daily payout reserves the creator credit after both fees, never the price', async () => {
  const env = setup();
  await sale(env, '1', 499);
  await sale(env, '2', 999, { openImplementation: true });
  const second = splitSale(999, LIVE, true).net;
  assert.equal(await owedToCreators(env), 405 + second);
  await refundPurchase(env, { paymentIntent: 'pi_1' });
  assert.equal(await owedToCreators(env), second);
});

// Payments v5 (docs/stripe.md, /legal/payouts): the platform sells every game on its own Stripe account and owes the
// creator their share, kept in creator_ledger (src/earnings.ts) and paid out through Wise (src/payouts.ts). Covers the
// credit of a sale after Stripe's processing fee, the review period, refunds, partial refunds and disputes taking the
// share back, sales made on a creator's own Stripe account before v5 crediting nothing, payout details and their checks,
// and asking for, sending and returning a payout. Real migrations, in-memory SQLite.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);
const { recordPurchase, splitSale, processingShare, holdMs, setProcessingFee, refundPurchase, disputePurchase, disputeWon, partialRefund } = await import('../src/earnings.ts');
const { balanceOf, setProfile, requestPayout, decidePayout, verifyProfile, payoutView } = await import('../src/payouts.ts');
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
const S = { ...Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v])) };

function world() {
  const DB = d1();
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_maker', 'm@x.test', 'Maker', '', 'user', 'active', 0), ('u_buyer', 'b@x.test', 'Buyer', '', 'user', 'active', 0), ('u_b2', 'b2@x.test', 'Buyer 2', '', 'user', 'active', 0)");
  DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'Game', 'live', 15000, 0, 0)");
  return { DB };
}
let n = 0;
const sell = (env, extra = {}) => recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'Game', priceCents: 15000, provider: 'stripe', providerRef: 'cs_' + ++n, paymentIntent: 'pi_' + n, ...extra });
const ledger = (env) => env.DB.sql.prepare("SELECT kind, amount_cents FROM creator_ledger WHERE user_id = 'u_maker' ORDER BY id").all().map((r) => [r.kind, r.amount_cents]);
const total = (env) => ledger(env).reduce((a, [, c]) => a + c, 0);
const clear = (env) => env.DB.sql.exec('UPDATE creator_ledger SET available_at = 0');
const later = Date.now() + holdMs(S) + 60000;

test('a sale credits the creator\'s share after Stripe\'s fee, available after the review period', async () => {
  const env = world(), { net } = splitSale(15000, S, false), share = processingShare(15000, net, 465);
  assert.ok(await sell(env, { processingCents: 465 }));
  assert.deepEqual(ledger(env), [['sale', net], ['processing_fee', -share]]);
  const p = env.DB.sql.prepare('SELECT * FROM purchases').get();
  assert.equal(p.processing_cents, 465);
  assert.equal(p.net_cents, net - share);
  assert.equal(p.fee_cents + p.net_cents + p.processing_cents, 15000, 'platform, creator and Stripe add up to the price');
  const now = await balanceOf(env, 'u_maker');
  assert.equal(now.available, 0);
  assert.equal(now.pending, net - share);
  assert.equal((await balanceOf(env, 'u_maker', later)).available, net - share);
  assert.ok(holdMs(S) >= S.refund_window_hours * 3600000, 'never shorter than the refund window');
});

test('Stripe\'s fee filled in later comes off once; a sale on the creator\'s own Stripe account (before v5) credits nothing', async () => {
  const env = world(), { net } = splitSale(15000, S, false);
  await sell(env);
  const id = env.DB.sql.prepare('SELECT id FROM purchases').get().id;
  assert.ok(await setProcessingFee(env, 'game', id, 465));
  assert.equal(await setProcessingFee(env, 'game', id, 465), false, 'once');
  assert.equal(total(env), net - processingShare(15000, net, 465));
  await sell(env, { userId: 'u_b2', stripeAccount: 'acct_old', processingCents: 465 });
  assert.equal(ledger(env).length, 2, 'nothing owed on a direct charge');
});

test('a refund takes the share back once; a partial refund takes its part', async () => {
  const env = world();
  await sell(env, { processingCents: 465 });
  assert.ok(await partialRefund(env, 'pi_' + n, 0.5));
  const half = total(env);
  assert.ok(half > 0 && half < splitSale(15000, S, false).net);
  assert.equal(await partialRefund(env, 'pi_' + n, 0.5), false, 'a replay adds nothing');
  assert.ok(await refundPurchase(env, { paymentIntent: 'pi_' + n }));
  assert.equal(await refundPurchase(env, { paymentIntent: 'pi_' + n }), false);
  assert.equal(total(env), 0);
  assert.equal((await balanceOf(env, 'u_maker', later)).available, 0);
});

test('a dispute holds the share back, and winning it gives it back', async () => {
  const env = world();
  await sell(env, { processingCents: 465 });
  const owed = total(env);
  assert.ok(await disputePurchase(env, 'pi_' + n));
  assert.equal(total(env), 0);
  assert.ok(await disputeWon(env, 'pi_' + n));
  assert.equal(total(env), owed);
});

test('payout details: the right tax form, no sanctioned countries, confirmed; a change needs a new check', async () => {
  const env = world(), ok = { legal_name: 'Maker Person', entity: 'individual', country: 'GB', tax_form: 'W-8BEN', wise_email: 'M@x.test', currency: 'gbp', confirm: true };
  await assert.rejects(setProfile(env, 'u_maker', { ...ok, tax_form: 'W-9' }), (e) => e.code === 'tax_form');
  await assert.rejects(setProfile(env, 'u_maker', { ...ok, country: 'US', tax_form: 'W-8BEN' }), (e) => e.code === 'tax_form');
  await assert.rejects(setProfile(env, 'u_maker', { ...ok, country: 'IR' }), (e) => e.code === 'payout_country');
  await assert.rejects(setProfile(env, 'u_maker', { ...ok, confirm: false }), /Confirm/);
  const p = await setProfile(env, 'u_maker', ok);
  assert.equal(p.wise_email, 'm@x.test');
  assert.equal(p.currency, 'GBP');
  await verifyProfile(env, 'u_admin', 'u_maker', true);
  await setProfile(env, 'u_maker', ok);
  assert.ok((await payoutView(env, 'u_maker')).profile.verified_at, 'the same details keep the check');
  await setProfile(env, 'u_maker', { ...ok, wise_email: 'other@x.test' });
  assert.equal((await payoutView(env, 'u_maker')).profile.verified_at, null, 'new details are checked again');
});

test('asking for a payout: checked details, the minimum, one at a time; a failed payout comes back', async () => {
  const env = world(), ok = { legal_name: 'Maker Person', entity: 'individual', country: 'GB', tax_form: 'W-8BEN', wise_email: 'm@x.test', currency: 'GBP', confirm: true };
  await assert.rejects(requestPayout(env, S, 'u_maker'), (e) => e.code === 'payout_profile_required');
  await setProfile(env, 'u_maker', ok);
  await assert.rejects(requestPayout(env, S, 'u_maker'), (e) => e.code === 'payout_profile_unverified');
  await verifyProfile(env, 'u_admin', 'u_maker', true);
  await sell(env, { processingCents: 465 });
  await assert.rejects(requestPayout(env, S, 'u_maker'), (e) => e.code === 'payout_below_minimum', 'still in its review period');
  clear(env);
  const owed = total(env);
  const small = { ...S, payout_min_cents: owed + 1 };
  await assert.rejects(requestPayout(env, small, 'u_maker'), (e) => e.code === 'payout_below_minimum');
  const min = { ...S, payout_min_cents: Math.min(S.payout_min_cents, owed) };
  const r = await requestPayout(env, min, 'u_maker');
  assert.equal(r.amount_cents, owed);
  assert.equal((await balanceOf(env, 'u_maker')).available, 0, 'reserved at once');
  await assert.rejects(requestPayout(env, min, 'u_maker'), (e) => e.code === 'payout_open' || e.code === 'payout_below_minimum');
  await assert.rejects(decidePayout(env, 'u_admin', r.id, 'paid', '', ''), /Wise transfer id/);
  await decidePayout(env, 'u_admin', r.id, 'failed', '', 'bounced');
  await assert.rejects(decidePayout(env, 'u_admin', r.id, 'paid', 'T1', ''), (e) => e.code === 'payout_decided');
  assert.equal((await balanceOf(env, 'u_maker')).available, owed, 'a failed payout gives the amount back');
  const r2 = await requestPayout(env, min, 'u_maker');
  await decidePayout(env, 'u_admin', r2.id, 'paid', 'T-123', '');
  assert.equal(total(env), 0);
  assert.equal(env.DB.sql.prepare('SELECT wise_ref FROM payouts WHERE id = ?').get(r2.id).wise_ref, 'T-123');
});

test('a refund of a sale already paid out comes off future earnings, never below zero available', async () => {
  const env = world();
  await env.DB.sql.exec("INSERT INTO payout_profiles (user_id, legal_name, entity, country, tax_form, wise_email, currency, submitted_at, updated_at, verified_at) VALUES ('u_maker', 'M', 'individual', 'GB', 'W-8BEN', 'm@x.test', 'GBP', 0, 0, 1)");
  await sell(env, { processingCents: 465 });
  clear(env);
  const r = await requestPayout(env, { ...S, payout_min_cents: 1 }, 'u_maker');
  await decidePayout(env, 'u_admin', r.id, 'paid', 'T-1', '');
  await refundPurchase(env, { paymentIntent: 'pi_' + n });
  const b = await balanceOf(env, 'u_maker', later);
  assert.ok(b.total < 0);
  assert.equal(b.available, 0);
});

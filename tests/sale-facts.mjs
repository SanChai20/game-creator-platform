// What a sale records for the creator risk model (src/earnings.ts "sale risk checks", src/risk.ts): links between the buyer
// and the creator (own account, private email domain, a recent sign-in network, a shared card), card testing by one buyer,
// Stripe Radar's rating and the 3D Secure result, read back from the creator's account. Each is a fact on the sale: nothing
// here holds money or stops a sale. Real migrations, in-memory SQLite, Stripe stubbed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACCT, refused, withStripe, world } from './helpers/connect.mjs';

const { cardLinkCheck, chargeRiskCheck, disputePurchase, readSaleCharges, recordPaymentFailure, recordPurchase, retrySaleRisk } = await import('../src/earnings.ts');
const { SETTING_DEFS } = await import('../src/settings.ts');
const { devOutbox } = await import('../src/mail.ts');
const S = Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v]));
const DAY = 86400000;

let n = 0;
/** A sale of the creator's game to a buyer with this email (their own new account unless `userId` is given). */
async function sell(env, { email, userId = `u_s${++n}`, projectId = 'g1', ...extra } = {}) {
  const i = ++n;
  env.DB.sql.prepare("INSERT OR IGNORE INTO users (id, email, name, pw_hash, role, status, created_at) VALUES (?, ?, 'B', '', 'user', 'active', 0)").run(userId, email || `${userId}@mail${i}.test`);
  const ref = extra.paymentIntent || `pi_${i}`;
  await recordPurchase(env, S, { userId, projectId, ownerId: 'u_maker', title: 'Game', priceCents: 1000, currency: 'usd', provider: 'stripe', providerRef: `cs_${i}`, stripeAccount: ACCT, ...extra, paymentIntent: ref });
  return env.DB.sql.prepare('SELECT id FROM purchases WHERE payment_intent = ?1 UNION ALL SELECT id FROM skill_purchases WHERE payment_intent = ?1').get(ref)?.id;
}
const flags = (env, id, table = 'purchases') => JSON.parse(env.DB.sql.prepare(`SELECT risk_flags FROM ${table} WHERE id = ?`).get(id).risk_flags || '[]');
const order = (env, id, user, { ip = null, at = Date.now() } = {}) =>
  env.DB.sql.prepare("INSERT INTO orders (id, user_id, kind, project_id, beneficiary_id, owner_id, currency, list_cents, amount_cents, commission_bps, fee_policy, platform_cents, creator_cents, stripe_account, created_at, buyer_ip_hash) VALUES (?1, ?2, 'game', 'g1', ?2, 'u_maker', 'usd', 1000, 1000, 1000, 'connect-1', 100, 900, 'acct_maker', ?3, ?4)").run(id, user, at, ip);

test('a buyer linked to the creator is a fact on the sale: their own account, or a private email domain they share', async () => {
  const env = await world();
  const own = await sell(env, { userId: 'u_maker' });
  assert.deepEqual(flags(env, own), ['buyer_is_creator', 'same_domain']);
  assert.deepEqual(flags(env, await sell(env, { email: 'x@studio.test' })), ['same_domain']);
  env.DB.sql.exec("UPDATE users SET email = 'maker@gmail.com' WHERE id = 'u_maker'");
  assert.deepEqual(flags(env, await sell(env, { email: 'y@gmail.com' })), [], 'a public mail provider is no link');
  assert.equal(env.DB.sql.prepare("SELECT status FROM purchases WHERE id = ?").get(own).status, 'paid', 'the sale stands');
});

test('a network the creator signed in from in the last 90 days links a buyer; an older one does not', async () => {
  const env = await world();
  env.DB.sql.exec(`INSERT INTO sessions (id, user_id, created_at, expires_at, ip_hash) VALUES ('s_new', 'u_maker', ${Date.now() - DAY}, 9e15, 'net_new'), ('s_old', 'u_maker', ${Date.now() - 200 * DAY}, 9e15, 'net_old')`);
  env.DB.sql.exec(`INSERT INTO account_signins (user_id, at, ip_hash, ua_hash) VALUES ('u_maker', ${Date.now() - 80 * DAY}, 'net_seen', 'ua')`);
  for (const [ip, want] of [['net_new', ['same_network']], ['net_seen', ['same_network']], ['net_old', []]]) {
    order(env, `ord_${ip}`, `u_${ip}`, { ip });
    assert.deepEqual(flags(env, await sell(env, { userId: `u_${ip}`, orderId: `ord_${ip}` })), want, ip);
  }
});

test('a card the creator has paid with links the sale paid with it', async () => {
  const env = await world();
  env.DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g7', 'u_friend', 'g7', 'G7', 'live', 1000, 0, 0)");
  env.DB.sql.exec("INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, status, provider, provider_ref, created_at, card_fp) VALUES ('pur_mine', 'u_maker', 'g7', 'u_friend', 1000, 100, 900, 'paid', 'stripe', 'cs_mine', 0, 'fp_mine')");
  const id = await sell(env);
  assert.equal(await cardLinkCheck(env, 'game', id, 'fp_other'), false);
  assert.deepEqual(flags(env, id), []);
  assert.equal(await cardLinkCheck(env, 'game', id, 'fp_mine'), true);
  assert.equal(await cardLinkCheck(env, 'game', id, 'fp_mine'), true);
  assert.deepEqual(flags(env, id), ['same_card'], 'noted once');
});

test('card testing: five failed payments in a day flag only that buyer\'s sales, and an admin is told', async () => {
  const env = await world();
  order(env, 'ord_t', 'u_tester'); order(env, 'ord_ok', 'u_ok');
  const tested = await sell(env, { userId: 'u_tester', orderId: 'ord_t' }), ok = await sell(env, { userId: 'u_ok', orderId: 'ord_ok' });
  const fail = (i) => recordPaymentFailure(env, S, { eventId: `evt_${i}`, paymentIntent: `pi_f${i}`, orderId: 'ord_t', code: 'card_declined' });
  devOutbox.length = 0;
  for (let i = 0; i < 4; i++) assert.equal(await fail(i), true);
  assert.equal(await fail(0), false, 'each attempt counts once');
  assert.deepEqual(flags(env, tested), []);
  assert.equal(await fail(9), true);
  assert.deepEqual([flags(env, tested), flags(env, ok)], [['card_testing'], []]);
  const mail = devOutbox.filter((m) => m.to === 'a@hc.test' && /testing cards/.test(m.subject));
  assert.equal(mail.length, 1);
  assert.match(mail[0].text, /5 failed card payments in 24 hours/);
  assert.equal(await recordPaymentFailure(env, S, { eventId: 'evt_x', paymentIntent: 'pi_x', orderId: 'ord_unknown' }), false, 'a payment no order here made');
  assert.equal(await recordPaymentFailure(env, S, { eventId: 'evt_y', paymentIntent: 'pi_y' }), false);
});

test('card testing: as many cards of one buyer as the setting allows within 24 hours; spread over days they are nothing', async () => {
  assert.equal(S.risk_buyer_cards_per_day, 4);
  const env = await world(), s = { ...S, risk_buyer_cards_per_day: 3 };
  env.DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g3', 'u_maker', 'g3', 'G3', 'live', 1000, 0, 0)");
  const buys = async (user) => { const ids = []; for (const projectId of ['g1', 'g2', 'g3']) ids.push(await sell(env, { userId: user, projectId })); return ids; };
  const quick = await buys('u_cards');
  await chargeRiskCheck(env, s, 'game', quick[0], { card: 'fp_1' });
  await chargeRiskCheck(env, s, 'game', quick[1], { card: 'fp_2' });
  assert.deepEqual(quick.map((id) => flags(env, id)), [[], [], []]);
  await chargeRiskCheck(env, s, 'game', quick[2], { card: 'fp_3' });
  assert.deepEqual(quick.map((id) => flags(env, id)), [['card_testing'], ['card_testing'], ['card_testing']]);
  // three cards 23 hours apart: no 24 hours hold three, whatever order the charges are read in
  const slow = await buys('u_slow');
  slow.forEach((id, i) => env.DB.sql.prepare('UPDATE purchases SET created_at = ? WHERE id = ?').run(Date.now() - (2 - i) * 23 * 3600000, id));
  for (const [i, card] of [[0, 'fp_a'], [2, 'fp_c'], [1, 'fp_b']]) await chargeRiskCheck(env, s, 'game', slow[i], { card });
  assert.deepEqual(slow.map((id) => flags(env, id)), [[], [], []]);
});

test('Radar\'s rating and the 3D Secure result are kept as Stripe gave them, and stop nothing', async () => {
  const env = await world(), id = await sell(env);
  const kept = () => { const r = env.DB.sql.prepare('SELECT radar_level, three_ds, status FROM purchases WHERE id = ?').get(id); return [r.radar_level, r.three_ds, r.status]; };
  await chargeRiskCheck(env, S, 'game', id, { riskLevel: 'highest', outcome: 'authorized', threeDs: 'authenticated' });
  assert.deepEqual(kept(), ['highest', 'authenticated', 'paid']);
  await chargeRiskCheck(env, S, 'game', id, { riskLevel: 'normal', outcome: 'manual_review' });
  assert.deepEqual(kept(), ['review', null, 'paid']);
});

test('a build skill sale is checked too, and a check that failed runs again on schedule', async () => {
  const env = await world();
  const id = await sell(env, { userId: 'u_maker', item: 'skill' });
  assert.deepEqual(flags(env, id, 'skill_purchases'), ['buyer_is_creator', 'same_domain']);
  env.DB.sql.prepare('UPDATE skill_purchases SET risk_flags = NULL, risk_checked_at = NULL, created_at = ? WHERE id = ?').run(Date.now() - 11 * 60000, id);
  assert.equal(await retrySaleRisk(env), 1);
  assert.deepEqual(flags(env, id, 'skill_purchases'), ['buyer_is_creator', 'same_domain']);
  assert.equal(await retrySaleRisk(env), 0);
});

test('a game selling well, or a few disputes among many sales, flags none of the sales', async () => {
  const env = await world(), ids = [];
  for (let i = 0; i < 40; i++) ids.push(await sell(env));
  for (const i of [0, 1, 2]) await disputePurchase(env, env.DB.sql.prepare('SELECT payment_intent FROM purchases WHERE id = ?').get(ids[i]).payment_intent, `dp_${i}`);
  ids.push(await sell(env));
  assert.ok(ids.every((id) => !flags(env, id).length));
});

test('each new sale\'s charge is read back once from the account it was paid on', async () => {
  const env = await world(), game = await sell(env, { paymentIntent: 'pi_g' }), skill = await sell(env, { paymentIntent: 'pi_k', item: 'skill' });
  const charge = (fingerprint) => ({ latest_charge: { payment_method_details: { card: { fingerprint, three_d_secure: { result: 'authenticated' } } }, outcome: { risk_level: 'elevated', type: 'authorized' } } });
  await withStripe((c) => charge(c.path.endsWith('pi_g') ? 'fp_g' : 'fp_k'), async (calls) => {
    assert.equal(await readSaleCharges(env), 2);
    assert.deepEqual(calls.map((c) => [c.path, c.account, c.params['expand[]']]), [['/v1/payment_intents/pi_g', ACCT, 'latest_charge'], ['/v1/payment_intents/pi_k', ACCT, 'latest_charge']]);
    assert.equal(await readSaleCharges(env), 0, 'read once');
  });
  assert.deepEqual({ ...env.DB.sql.prepare('SELECT card_fp, radar_level, three_ds FROM purchases WHERE id = ?').get(game) }, { card_fp: 'fp_g', radar_level: 'elevated', three_ds: 'authenticated' });
  assert.equal(env.DB.sql.prepare('SELECT card_fp FROM skill_purchases WHERE id = ?').get(skill).card_fp, 'fp_k');
});

test('an outage stops the reading without counting against a sale; a charge that cannot be read is given up in the end', async () => {
  const env = await world(), a = await sell(env, { paymentIntent: 'pi_a' }), b = await sell(env, { paymentIntent: 'pi_b' });
  const tries = (id) => env.DB.sql.prepare('SELECT charge_tries FROM purchases WHERE id = ?').get(id).charge_tries;
  await withStripe(() => new Response('{}', { status: 503, headers: { 'stripe-should-retry': 'false' } }), async (calls) => {
    assert.equal(await readSaleCharges(env), 0);
    assert.equal(calls.length, 1, 'the run stops');
    assert.deepEqual([tries(a), tries(b)], [0, 0]);
  });
  await withStripe((c) => c.path.endsWith('pi_a') ? refused('No such payment_intent', { status: 404 }) : { latest_charge: { outcome: { risk_level: 'normal' } } }, async (calls) => {
    assert.equal(await readSaleCharges(env), 1, 'the other sale is not held up');
    for (let i = 0; i < 30; i++) await readSaleCharges(env);
    assert.equal(calls.filter((c) => c.path.endsWith('pi_a')).length, 20);
    assert.equal(tries(a), 20);
  });
});

// Money after a sale, with Stripe direct charges: every sale is paid on the creator's own Stripe account, so the platform
// keeps no balance for creators. Proves: a sale records the platform's application fee, the creator's part and the account
// it was paid on; a refund and a chargeback take access away exactly once whatever order the events arrive in, a won
// chargeback gives it back once, and a sale won and disputed again is marked again; webhooks are told apart by the secret
// that signed them (platform, connected accounts, account changes) and a wrong, missing or stale signature is refused;
// every Stripe request names one pinned API version, and a creator's requests carry the Stripe-Account header. Real
// migrations, in-memory SQLite.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);
const { recordPurchase, refundPurchase, disputePurchase, disputeWon, disputeLost, owns, playedSeconds, splitSale, splitSkillSale } = await import('../src/earnings.ts');
const { gameRefundState } = await import('../src/refunds.ts');
const { verifyWebhook, stripe, stripeV2, STRIPE_API_VERSION } = await import('../src/stripe.ts');
const { hmacHex } = await import('../src/util.ts');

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

const S = { platform_fee_percent: 10, platform_fee_open_percent: 5, skill_fee_percent: 5, refund_window_hours: 0 };
async function setup() {
  const DB = d1();
  DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'G', 'live', 1000, 0, 0)").run();
  const env = { DB };
  await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 1000, provider: 'stripe', providerRef: 'cs_1', paymentIntent: 'pi_1', stripeAccount: 'acct_maker' });
  return env;
}
const row = (env, pi = 'pi_1') => env.DB.sql.prepare('SELECT id, price_cents, fee_cents, net_cents, status, currency, stripe_account, dispute_open_at, dispute_outcome, efw_ref FROM purchases WHERE payment_intent = ?').get(pi);
const sales = (env) => env.DB.sql.prepare("SELECT sales FROM projects WHERE id = 'g1'").get().sales;

test('a sale records the application fee, the creator\'s part in US dollars and the account it was paid on', async () => {
  const env = await setup();
  assert.deepEqual((({ id, dispute_open_at, dispute_outcome, efw_ref, ...r }) => r)(row(env)), { price_cents: 1000, fee_cents: 100, net_cents: 900, status: 'paid', currency: 'usd', stripe_account: 'acct_maker' });
  assert.equal(sales(env), 1);
  assert.deepEqual(splitSale(1000, S, true), { fee: 50, net: 950, cut: 50, cut_percent: 5, bps: 500 });
  assert.deepEqual(splitSkillSale(1000, S), { fee: 50, net: 950, cut: 50, cut_percent: 5, bps: 500 });
});

test('the recorded fee is the one fixed on the payment, whatever the commission is when the sale is recorded', async () => {
  const env = await setup();
  env.DB.sql.exec("DELETE FROM purchases");
  await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 1000, feeCents: 80, commissionBps: 800, provider: 'stripe', providerRef: 'cs_2', paymentIntent: 'pi_2', stripeAccount: 'acct_maker' });
  assert.deepEqual([row(env, 'pi_2').fee_cents, row(env, 'pi_2').net_cents], [80, 920]);
});

test('a full refund takes access away once', async () => {
  const env = await setup();
  assert.equal(await refundPurchase(env, { paymentIntent: 'pi_1' }), true);
  assert.equal(await refundPurchase(env, { paymentIntent: 'pi_1' }), false);   // the webhook after an admin refund
  assert.equal(row(env).status, 'refunded');
  assert.equal(await owns(env, 'u_buyer', 'g1'), false);
  assert.equal(sales(env), 0);
});

test('the buyer keeps access while a chargeback is open, and winning it clears the mark once', async () => {
  const env = await setup();
  assert.equal(await disputePurchase(env, 'pi_1'), true);
  assert.equal(await disputePurchase(env, 'pi_1'), false);
  assert.equal(await owns(env, 'u_buyer', 'g1'), true, 'access stays while the dispute is open');
  assert.equal(row(env).status, 'paid');
  assert.ok(row(env).dispute_open_at);
  assert.equal(await disputeWon(env, 'pi_1'), true);
  assert.equal(await disputeWon(env, 'pi_1'), false);
  assert.equal(await owns(env, 'u_buyer', 'g1'), true);
  assert.equal(row(env).dispute_open_at, null);
  assert.equal(row(env).dispute_outcome, 'won');
  assert.equal(sales(env), 1);
});

test('each dispute is its own event: disputed, won, then disputed again is marked again', async () => {
  const env = await setup();
  assert.equal(await disputePurchase(env, 'pi_1', 'dp_1'), true);
  assert.equal(await disputePurchase(env, 'pi_1', 'dp_1'), false, 'a replayed dispute.created counts once');
  assert.equal(await disputeWon(env, 'pi_1', 'dp_other'), false, 'the outcome of another dispute changes nothing');
  assert.equal(await disputeWon(env, 'pi_1', 'dp_1'), true);
  assert.equal(await disputePurchase(env, 'pi_1', 'dp_2'), true, 'a second dispute after a win');
  assert.ok(row(env).dispute_open_at, 'the sale is marked again while it is open');
  assert.equal(await owns(env, 'u_buyer', 'g1'), true);
  assert.equal(await disputeLost(env, 'pi_1', 'dp_1'), null, 'the outcome of an earlier dispute changes nothing');
  const { id: saleId } = row(env);
  assert.deepEqual(await disputeLost(env, 'pi_1', 'dp_2'), { item: 'game', id: saleId, stripe_account: 'acct_maker', share: 1 }, 'the caller learns what was lost, to give the commission back');
  assert.equal(await owns(env, 'u_buyer', 'g1'), false, 'a lost dispute ends access');
});

test('a lost chargeback is marked lost once, ends access and stops counting as a sale', async () => {
  const env = await setup();
  assert.equal(await disputeLost(env, 'pi_1'), null);   // nothing disputed yet
  await disputePurchase(env, 'pi_1');
  assert.equal(sales(env), 1, 'still a sale while the dispute is open');
  assert.equal((await disputeLost(env, 'pi_1'))?.share, 1);
  assert.equal(await disputeLost(env, 'pi_1'), null);
  assert.equal(row(env).status, 'dispute_lost');
  assert.equal(await owns(env, 'u_buyer', 'g1'), false);
  assert.equal(sales(env), 0);
  // a late win (the issuer reverses its decision, docs.stripe.com/disputes/how-disputes-work): the sale counts again
  assert.equal(await disputeWon(env, 'pi_1'), true);
  assert.equal(await disputeWon(env, 'pi_1'), false);
  assert.equal(row(env).status, 'paid');
  assert.equal(await owns(env, 'u_buyer', 'g1'), true);
  assert.equal(sales(env), 1);
});

test('an early fraud warning is kept on the sale and changes nothing for the buyer', async () => {
  const { earlyFraudWarning } = await import('../src/earnings.ts');
  const env = await setup();
  assert.equal(await earlyFraudWarning(env, 'pi_1', 'issfr_1'), true);
  assert.equal(await earlyFraudWarning(env, 'pi_other', 'issfr_2'), false);
  assert.equal(row(env).efw_ref, 'issfr_1');
  assert.equal(row(env).status, 'paid');
  assert.equal(await owns(env, 'u_buyer', 'g1'), true);
});

test('webhook signatures: only a fresh, correct signature is accepted', async () => {
  const env = { STRIPE_WEBHOOK_SECRET: 'whsec_test' };
  const body = JSON.stringify({ id: 'evt_1', type: 'checkout.session.completed' });
  const t = Math.floor(Date.now() / 1000);
  const sig = await hmacHex('whsec_test', `${t}.${body}`);
  assert.equal((await verifyWebhook(env, body, `t=${t},v1=${sig}`)).event.id, 'evt_1');
  assert.equal((await verifyWebhook(env, body, `t=${t},v1=deadbeef,v1=${sig}`)).event.id, 'evt_1');   // rolled secrets send two
  await assert.rejects(verifyWebhook(env, body, `t=${t},v1=${'0'.repeat(64)}`));
  await assert.rejects(verifyWebhook(env, body + ' ', `t=${t},v1=${sig}`));
  await assert.rejects(verifyWebhook(env, body, null));
  const old = t - 600, oldSig = await hmacHex('whsec_test', `${old}.${body}`);
  await assert.rejects(verifyWebhook(env, body, `t=${old},v1=${oldSig}`));
  await assert.rejects(verifyWebhook({}, body, `t=${t},v1=${sig}`));
});

test('webhook signatures: each endpoint has its own secret, and the event says which one signed it', async () => {
  const env = { STRIPE_WEBHOOK_SECRET: 'whsec_platform', STRIPE_CONNECT_WEBHOOK_SECRET: 'whsec_connect', STRIPE_ACCOUNTS_WEBHOOK_SECRET: 'whsec_accounts' };
  const body = JSON.stringify({ id: 'evt_2', type: 'charge.refunded', account: 'acct_1' });
  const t = Math.floor(Date.now() / 1000);
  for (const [k, source] of [['whsec_platform', 'platform'], ['whsec_connect', 'connect'], ['whsec_accounts', 'accounts']]) {
    const v = await verifyWebhook(env, body, `t=${t},v1=${await hmacHex(k, `${t}.${body}`)}`);
    assert.equal(v.event.id, 'evt_2');
    assert.equal(v.source, source);
  }
  await assert.rejects(verifyWebhook(env, body, `t=${t},v1=${await hmacHex('whsec_other', `${t}.${body}`)}`));
});

test('every Stripe request names one pinned API version', () => {
  assert.match(STRIPE_API_VERSION, /^\d{4}-\d{2}-\d{2}\.[a-z]+$/);
  assert.match(readFileSync(new URL('../src/stripe.ts', import.meta.url), 'utf8'), /'stripe-version': STRIPE_API_VERSION/);
});

test('a request for a creator\'s account carries the Stripe-Account header; a bad id is never sent', async () => {
  const env = { STRIPE_SECRET_KEY: 'rk_test_x', STRIPE_API_BASE: 'https://stripe.test' };
  const calls = [], real = globalThis.fetch;
  globalThis.fetch = async (url, init) => { calls.push({ url: String(url), headers: init.headers, body: init.body }); return Response.json({ id: 'cs_1' }); };
  try {
    await stripe(env, 'POST', '/checkout/sessions', { mode: 'payment' }, { account: 'acct_123', idempotencyKey: 'k1' });
    await stripe(env, 'POST', '/checkout/sessions', { mode: 'payment' }, 'k2');   // the platform's own (a creator licence)
    await stripeV2(env, 'POST', '/core/accounts', { contact_email: 'm@x.test' }, 'k3');
    await assert.rejects(stripe(env, 'POST', '/refunds', {}, { account: 'acct_1/../x' }));
    await assert.rejects(stripe(env, 'POST', '/refunds', {}, { account: '' }));
  } finally { globalThis.fetch = real; }
  assert.equal(calls.length, 3);
  for (const c of calls) assert.equal(c.headers['stripe-version'], STRIPE_API_VERSION);
  assert.equal(calls[0].headers['stripe-account'], 'acct_123');
  assert.equal(calls[0].headers['idempotency-key'], 'k1');
  assert.equal(calls[1].headers['stripe-account'], undefined);
  assert.equal(calls[1].headers['idempotency-key'], 'k2');
  assert.equal(calls[2].url, 'https://stripe.test/v2/core/accounts');
  assert.equal(calls[2].headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[2].body), { contact_email: 'm@x.test' });
});

test('a buyer can refund within the window, under the play limit, and once per game (play time is the platform clock)', async () => {
  const env = await setup(), R = { refund_window_hours: 24, refund_max_play_minutes: 10 }, db = env.DB.sql;
  // the full rules, requests and books are in tests/refunds.mjs; here, what counts as play time
  const ok = async (u = 'u_buyer') => { const st = await gameRefundState(env, R, u, 'g1'); return !!st?.refundable; };
  const x = await gameRefundState(env, R, 'u_buyer', 'g1');
  assert.ok(x.refundable);
  assert.ok(x.until > Date.now() + 23 * 3600000);
  assert.equal(await gameRefundState(env, R, 'u_other', 'g1'), null);           // not their purchase
  assert.deepEqual((await gameRefundState(env, { ...R, refund_window_hours: 0 }, 'u_buyer', 'g1')).reasons, ['off']);
  // 9 minutes of play (a trial before buying counts too) still qualifies; 10 does not
  const t = Date.now();
  db.prepare("INSERT INTO plays (id, project_id, version, env, user_id, started_at, last_beat_at, seen_at, seconds) VALUES ('pl1', 'g1', 1, 'live', 'u_buyer', ?, ?, ?, 0)").run(t - 3600000, t - 3600000, t - 3600000 + 540000);
  assert.ok(await ok());
  db.prepare("INSERT INTO plays (id, project_id, version, env, user_id, started_at, last_beat_at, seen_at, seconds) VALUES ('pl2', 'g1', 1, 'live', 'u_buyer', ?, ?, ?, 60)").run(t - 60000, t - 60000, t);
  assert.equal(await ok(), false);
  db.exec("DELETE FROM plays");
  // a game reporting a huge play time of its own changes nothing: only the platform's clock counts
  db.prepare("INSERT INTO plays (id, project_id, version, env, user_id, started_at, last_beat_at, seconds) VALUES ('pl4', 'g1', 1, 'live', 'u_buyer', ?, ?, 99999)").run(t - 120000, t - 60000);
  assert.ok(await ok());
  db.exec("DELETE FROM plays");
  // heartbeats never add play time (when they run well past the page's last check-in the refund goes to the platform,
  // see tests/refunds.mjs)
  db.prepare("INSERT INTO plays (id, project_id, version, env, user_id, started_at, last_beat_at, seen_at, seconds) VALUES ('pl5', 'g1', 1, 'live', 'u_buyer', ?, ?, ?, 0)").run(t - 2400000, t, t - 2340000);
  assert.equal(await playedSeconds(env, 'u_buyer', 'g1'), 60);
  db.exec("DELETE FROM plays");
  db.prepare("INSERT INTO plays (id, project_id, version, env, user_id, started_at, last_beat_at, seconds) VALUES ('pl6', 'g1', 1, 'live', 'u_buyer', ?, ?, 0)").run(t - 2400000, t);
  assert.equal(await playedSeconds(env, 'u_buyer', 'g1'), 0);
  db.exec("DELETE FROM plays");
  // the platform's own clock: a session whose game sent no heartbeats but stayed open on the store page for 11 minutes
  db.prepare("INSERT INTO plays (id, project_id, version, env, user_id, started_at, last_beat_at, seen_at, seconds) VALUES ('pl3', 'g1', 1, 'live', 'u_buyer', ?, ?, ?, 0)").run(t - 660000, t - 660000, t);
  assert.equal(await ok(), false);
  db.exec("DELETE FROM plays");
  // past the window
  db.prepare("UPDATE purchases SET created_at = ? WHERE payment_intent = 'pi_1'").run(t - 25 * 3600000);
  assert.deepEqual((await gameRefundState(env, R, 'u_buyer', 'g1')).reasons, ['window']);
  db.prepare("UPDATE purchases SET created_at = ? WHERE payment_intent = 'pi_1'").run(t);
  // refunded once, bought again: the second purchase is final
  await refundPurchase(env, { paymentIntent: 'pi_1' });
  await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 1000, provider: 'stripe', providerRef: 'cs_2', paymentIntent: 'pi_2', stripeAccount: 'acct_maker' });
  assert.deepEqual((await gameRefundState(env, R, 'u_buyer', 'g1')).reasons, ['refunded_before']);
});

test('project_promos subsidy_pool: a sale commits what HearthCade funded and frees the hold; refunds give it back in proportion, and a failed refund takes it again past the cap', async () => {
  const { partialRefund, restoreRefund } = await import('../src/earnings.ts');
  const DB = d1(), env = { DB }, t = Date.now();
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_maker', 'm@x.test', 'Maker', '', 'user', 'active', 0), ('u_buyer', 'b@x.test', 'Buyer', '', 'user', 'active', 0), ('u_buyer2', 'b2@x.test', 'Buyer2', '', 'user', 'active', 0)");
  DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'G', 'live', 1000, 0, 0)");
  DB.sql.prepare("INSERT INTO project_promos (id, project_id, kind, status, value_int, cap_cents, spent_cents, starts_at, ends_at) VALUES ('pr_sub', 'g1', 'subsidy_pool', 'active', 10, 90, 0, ?, ?)").run(t - 1000, t + 86400000);
  // a $10.00 game sold for $9.40: HearthCade funds 60¢ of the discount out of its 10% commission on the full price
  const order = (id, user) => DB.sql.prepare("INSERT INTO orders (id, user_id, kind, project_id, beneficiary_id, owner_id, currency, list_cents, amount_cents, platform_subsidy_cents, commission_bps, fee_policy, platform_cents, creator_cents, stripe_account, status, promo_id, created_at) VALUES (?, ?, 'game', 'g1', ?, 'u_maker', 'usd', 1000, 940, 60, 1000, 'connect-1', 40, 900, 'acct_maker', 'open', 'pr_sub', ?)").run(id, user, user, t);
  order('ord_sub1', 'u_buyer');
  DB.sql.prepare("INSERT INTO promo_holds (id, promo_id, order_id, user_id, held_cents, expires_at, created_at) VALUES ('ph_1', 'pr_sub', 'ord_sub1', 'u_buyer', 60, ?, ?)").run(t + 3600000, t);

  const spent = () => DB.sql.prepare("SELECT spent_cents FROM project_promos WHERE id = 'pr_sub'").get().spent_cents;
  const holds = () => DB.sql.prepare("SELECT COUNT(*) AS n FROM promo_holds WHERE order_id = 'ord_sub1'").get().n;
  const sale = (n, user) => ({ userId: user, projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 940, subsidyCents: 60, feeCents: 40, commissionBps: 1000, orderId: `ord_sub${n}`, provider: 'stripe', providerRef: `cs_sub${n}`, paymentIntent: `pi_sub${n}`, stripeAccount: 'acct_maker' });

  assert.equal(await recordPurchase(env, S, sale(1, 'u_buyer')), true);
  assert.equal(spent(), 60, 'subsidy_pool spent_cents committed atomically');
  assert.equal(holds(), 0, 'promo_holds row deleted in same atomic batch');
  assert.deepEqual([row(env, 'pi_sub1').fee_cents, row(env, 'pi_sub1').net_cents], [40, 900], 'the creator gets what the full price gives');

  // a refund of half (470 of 940) gives 30¢ of the promo back
  assert.equal(await partialRefund(env, 'pi_sub1', 470), true);
  assert.equal(spent(), 30);

  // another sale fills the remaining cap (60¢: spent_cents = 90 == cap_cents)
  order('ord_sub2', 'u_buyer2');
  await recordPurchase(env, S, sale(2, 'u_buyer2'));
  assert.equal(spent(), 90);

  // that refund fails afterwards (the refunded total drops 470 to 0): its 30¢ are spent again, even past the cap
  assert.equal(await partialRefund(env, 'pi_sub1', 0), true);
  assert.equal(spent(), 120, 'a failed partial refund restores spent_cents without tripping on cap_cents');

  // a full refund gives the whole 60¢ back, and restoreRefund takes it again
  const p1 = DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_sub1'").get().id;
  assert.equal(await refundPurchase(env, { paymentIntent: 'pi_sub1' }), true);
  assert.equal(spent(), 60);
  assert.equal(await restoreRefund(env, p1), true);
  assert.equal(spent(), 120);
});

test('project_promos commission_bps: a sale commits the commission it saved, and refunds give it back in proportion', async () => {
  const { partialRefund } = await import('../src/earnings.ts');
  const DB = d1(), env = { DB }, t = Date.now();
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_maker', 'm@x.test', 'Maker', '', 'user', 'active', 0), ('u_buyer', 'b@x.test', 'Buyer', '', 'user', 'active', 0)");
  DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'G', 'live', 1200, 0, 0)");
  // a 5% promo instead of the standard 10%, worth at most $1.00
  DB.sql.prepare("INSERT INTO project_promos (id, project_id, kind, status, value_int, cap_cents, spent_cents, starts_at, ends_at) VALUES ('pr_com', 'g1', 'commission_bps', 'active', 500, 100, 0, ?, ?)").run(t - 1000, t + 86400000);
  DB.sql.prepare("INSERT INTO orders (id, user_id, kind, project_id, beneficiary_id, owner_id, currency, list_cents, amount_cents, commission_bps, fee_policy, platform_cents, creator_cents, stripe_account, status, promo_id, created_at) VALUES ('ord_com1', 'u_buyer', 'game', 'g1', 'u_buyer', 'u_maker', 'usd', 1200, 1200, 500, 'connect-1', 60, 1140, 'acct_maker', 'open', 'pr_com', ?)").run(t);
  DB.sql.prepare("INSERT INTO promo_holds (id, promo_id, order_id, user_id, held_cents, expires_at, created_at) VALUES ('ph_com', 'pr_com', 'ord_com1', 'u_buyer', 60, ?, ?)").run(t + 3600000, t);

  const spent = () => DB.sql.prepare("SELECT spent_cents FROM project_promos WHERE id = 'pr_com'").get().spent_cents;
  assert.equal(await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 1200, feeCents: 60, commissionBps: 500, orderId: 'ord_com1', provider: 'stripe', providerRef: 'cs_com1', paymentIntent: 'pi_com1', stripeAccount: 'acct_maker' }), true);
  assert.equal(spent(), 60, 'commits the commission saved: 10% less 5% of $12.00');
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM promo_holds WHERE order_id = 'ord_com1'").get().n, 0);

  // a refund of half (600 of 1200) gives half of the saved commission back
  assert.equal(await partialRefund(env, 'pi_com1', 600), true);
  assert.equal(spent(), 30);

  // that refund fails: the saving counts in full again
  assert.equal(await partialRefund(env, 'pi_com1', 0), true);
  assert.equal(spent(), 60);

  // a full refund brings it to 0 (and never below)
  assert.equal(await refundPurchase(env, { paymentIntent: 'pi_com1' }), true);
  assert.equal(spent(), 0);
});

// Money after a sale, on the platform's own Stripe account (no Connect). Proves: a sale records the commission and the
// creator's share in GBP; a refund and a chargeback take access away exactly once whatever order the events arrive in, a
// won chargeback gives it back once, and a sale won and disputed again is taken back again; the one webhook secret is
// checked and a wrong, missing or stale signature is refused; every Stripe request names one pinned API version and never
// a connected account. Real migrations, in-memory SQLite.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);
const { recordPurchase, refundPurchase, disputePurchase, disputeWon, disputeLost, owns, playedSeconds, splitSale, splitSkillSale } = await import('../src/earnings.ts');
const { gameRefundState } = await import('../src/refunds.ts');
const { verifyWebhook, stripe, STRIPE_API_VERSION } = await import('../src/stripe.ts');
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

const S = { platform_fee_percent: 15, platform_fee_open_percent: 8, skill_fee_percent: 20, refund_window_hours: 0, earnings_hold_days: 14 };
async function setup() {
  const DB = d1();
  DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'G', 'live', 1000, 0, 0)").run();
  const env = { DB };
  await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 1000, provider: 'stripe', providerRef: 'cs_1', paymentIntent: 'pi_1' });
  return env;
}
const row = (env, pi = 'pi_1') => env.DB.sql.prepare('SELECT id, price_cents, fee_cents, net_cents, status, currency, dispute_open_at FROM purchases WHERE payment_intent = ?').get(pi);
const ledger = (env) => env.DB.sql.prepare('SELECT kind, amount_cents FROM creator_ledger ORDER BY id').all().map((r) => [r.kind, r.amount_cents]);
const sales = (env) => env.DB.sql.prepare("SELECT sales FROM projects WHERE id = 'g1'").get().sales;

test('a sale on the platform account records the 15% commission and the creator\'s GBP share', async () => {
  const env = await setup();
  assert.deepEqual((({ id, dispute_open_at, ...r }) => r)(row(env)), { price_cents: 1000, fee_cents: 150, net_cents: 850, status: 'paid', currency: 'gbp' });
  assert.equal(sales(env), 1);
  assert.deepEqual(ledger(env), [['sale', 850]]);
  assert.deepEqual(splitSale(1000, S, true), { fee: 80, net: 920, cut: 80, cut_percent: 8, bps: 800 });
  assert.deepEqual(splitSkillSale(1000, S), { fee: 200, net: 800, cut: 200, cut_percent: 20, bps: 2000 });
});

test('a full refund takes access away once', async () => {
  const env = await setup();
  assert.equal(await refundPurchase(env, { paymentIntent: 'pi_1' }), true);
  assert.equal(await refundPurchase(env, { paymentIntent: 'pi_1' }), false);   // the webhook after an admin refund
  assert.equal(row(env).status, 'refunded');
  assert.equal(await owns(env, 'u_buyer', 'g1'), false);
  assert.equal(sales(env), 0);
});

test('v7.5 §6: the buyer keeps access while a chargeback is open; its earnings are held, and winning gives them back once', async () => {
  const env = await setup(), total = () => ledger(env).reduce((a, [, c]) => a + c, 0);
  assert.equal(await disputePurchase(env, 'pi_1'), true);
  assert.equal(await disputePurchase(env, 'pi_1'), false);
  assert.equal(await owns(env, 'u_buyer', 'g1'), true, 'access stays while the dispute is open');
  assert.equal(row(env).status, 'paid');
  assert.ok(row(env).dispute_open_at);
  assert.equal(total(), 0, 'the creator share is held');
  assert.equal(await disputeWon(env, 'pi_1'), true);
  assert.equal(await disputeWon(env, 'pi_1'), false);
  assert.equal(await owns(env, 'u_buyer', 'g1'), true);
  assert.equal(row(env).dispute_open_at, null);
  assert.equal(total(), 850);
  assert.equal(sales(env), 1);
});

test('each dispute is its own event: disputed, won, then disputed again takes the share back again', async () => {
  const env = await setup(), total = () => ledger(env).reduce((a, [, c]) => a + c, 0);
  assert.equal(await disputePurchase(env, 'pi_1', 'dp_1'), true);
  assert.equal(await disputePurchase(env, 'pi_1', 'dp_1'), false, 'a replayed dispute.created counts once');
  assert.equal(total(), 0);
  assert.equal(await disputeWon(env, 'pi_1', 'dp_other'), false, 'the outcome of another dispute changes nothing');
  assert.equal(await disputeWon(env, 'pi_1', 'dp_1'), true);
  assert.equal(total(), 850);
  assert.equal(await disputePurchase(env, 'pi_1', 'dp_2'), true, 'a second dispute after a win');
  assert.equal(total(), 0, 'the creator\'s share is held again while it is open');
  assert.equal(await owns(env, 'u_buyer', 'g1'), true);
  assert.equal(await disputeLost(env, 'pi_1', 'dp_1'), false, 'the outcome of an earlier dispute changes nothing');
  assert.equal(await disputeLost(env, 'pi_1', 'dp_2'), true);
  assert.equal(await owns(env, 'u_buyer', 'g1'), false, 'a lost dispute ends access');
  assert.equal(total(), 0, 'and stays taken back when it is lost');
  assert.deepEqual(ledger(env).map(([k]) => k), ['sale', 'dispute', 'dispute_won', 'dispute']);
  for (const r of env.DB.sql.prepare('SELECT entry, SUM(amount) AS s FROM finance_journal GROUP BY entry').all()) assert.equal(r.s, 0, r.entry);
});

test('a lost chargeback is marked lost once, ends access and stops counting as a sale', async () => {
  const env = await setup();
  assert.equal(await disputeLost(env, 'pi_1'), false);   // nothing disputed yet
  await disputePurchase(env, 'pi_1');
  assert.equal(sales(env), 1, 'still a sale while the dispute is open');
  assert.equal(await disputeLost(env, 'pi_1'), true);
  assert.equal(await disputeLost(env, 'pi_1'), false);
  assert.equal(row(env).status, 'dispute_lost');
  assert.equal(await owns(env, 'u_buyer', 'g1'), false);
  assert.equal(sales(env), 0);
  // a late win (the issuer reverses its decision, docs.stripe.com/disputes/how-disputes-work): the sale counts again
  assert.equal(await disputeWon(env, 'pi_1'), true);
  assert.equal(await disputeWon(env, 'pi_1'), false);
  assert.equal(row(env).status, 'paid');
  assert.equal(await owns(env, 'u_buyer', 'g1'), true);
  assert.equal(sales(env), 1);
  assert.deepEqual(ledger(env), [['sale', 850], ['dispute', -850], ['dispute_won', 850]]);
});

test('a radar early fraud warning holds the sale like an open dispute until an admin releases it', async () => {
  const { earlyFraudWarning } = await import('../src/earnings.ts');
  const { releaseRiskHold, balanceOf, disputeExposure } = await import('../src/payouts.ts');
  const env = await setup();
  env.DB.sql.exec('UPDATE creator_ledger SET available_at = 0');
  assert.equal((await balanceOf(env, 'u_maker')).available, 850);
  assert.equal(await earlyFraudWarning(env, 'pi_1', 'issfr_1'), true);
  assert.equal((await balanceOf(env, 'u_maker')).available, 0, 'held');
  assert.equal(await owns(env, 'u_buyer', 'g1'), true);
  assert.equal(await disputeExposure(env, { dispute_fee_cents: 2000 }), 1000 + 2000 - 850, 'counted in the reserve floor');
  assert.equal(await releaseRiskHold(env, 'game', row(env).id, 'no dispute came'), true);
  assert.equal((await balanceOf(env, 'u_maker')).available, 850);
  assert.equal(await disputeExposure(env, { dispute_fee_cents: 2000 }), 0);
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

test('every Stripe request names one pinned API version', () => {
  assert.match(STRIPE_API_VERSION, /^\d{4}-\d{2}-\d{2}\.[a-z]+$/);
  assert.match(readFileSync(new URL('../src/stripe.ts', import.meta.url), 'utf8'), /'stripe-version': STRIPE_API_VERSION/);
});

test('Stripe requests go to the platform\'s own account only, with the idempotency key and pinned version', async () => {
  const env = { STRIPE_SECRET_KEY: 'rk_test_x', STRIPE_API_BASE: 'https://stripe.test' };
  const calls = [], real = globalThis.fetch;
  globalThis.fetch = async (url, init) => { calls.push({ url: String(url), headers: init.headers }); return Response.json({ id: 'cs_1' }); };
  try {
    await stripe(env, 'POST', '/checkout/sessions', { mode: 'payment' }, 'k2');
    await stripe(env, 'POST', '/checkout/sessions', { mode: 'payment' }, { idempotencyKey: 'k3', account: 'acct_123' });   // an old option is ignored
  } finally { globalThis.fetch = real; }
  assert.equal(calls.length, 2);
  for (const c of calls) { assert.equal(c.headers['stripe-account'], undefined); assert.equal(c.headers['stripe-version'], STRIPE_API_VERSION); }
  assert.equal(calls[0].headers['idempotency-key'], 'k2');
  assert.doesNotMatch(readFileSync(new URL('../src/stripe.ts', import.meta.url), 'utf8'), /stripe-account|\/v2\/core\/account/i);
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
  await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 1000, provider: 'stripe', providerRef: 'cs_2', paymentIntent: 'pi_2' });
  assert.deepEqual((await gameRefundState(env, R, 'u_buyer', 'g1')).reasons, ['refunded_before']);
});

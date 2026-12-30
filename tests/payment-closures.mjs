// PR-1C acceptance and regression tests (2026-12-14) for the parts of the money code the Connect + USD plan keeps
// (docs/connect-usd.md): currencies with no and with three decimals; refund states (a disputed sale, play time after an
// unclosed session, refunds of deleted accounts), a refund that settles before its own event, and the removal refund job;
// a gift or a game that can no longer be delivered, open and expired checkouts, the confirmation page's owner and rate
// limit; partial refunds and disputes in the buyer's currency; Stripe's Retry-After, retries and error texts that never
// name a vendor; events that arrive before their sale. Real migrations, in-memory SQLite, Stripe stubbed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);
globalThis.Cloudflare ??= { compatibilityFlags: { global_fetch_strictly_public: true } };

const { Hono } = await import('hono');
const { AppError } = await import('../src/env.ts');
const Money = await import('../src/money.ts');
const { recordPurchase, partialRefund, applyDispute } = await import('../src/earnings.ts');
const R = await import('../src/refunds.ts');
const H = await import('../src/purchase-help.ts');
const StripeMod = await import('../src/stripe.ts');
const { abuseHash } = await import('../src/account.ts');
const { takedownGame } = await import('../src/takedown.ts');
const { createDiscount, checkDiscount, holdFor } = await import('../src/coupons.js');
const { devOutbox } = await import('../src/mail.ts');
const { SETTING_DEFS, putSettings } = await import('../src/settings.ts');
const { api, processStripeEvent } = await import('../src/routes/api.ts');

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
  const one = async (list) => {
    sql.exec('BEGIN');
    try { const out = []; for (const s of list) out.push(await s.run()); sql.exec('COMMIT'); return out; }
    catch (e) { sql.exec('ROLLBACK'); throw e; }
  };
  const batch = (list) => { const r = chain.then(() => one(list)); chain = r.catch(() => 0); return r; };
  return { prepare: (q) => stmt(q), batch, sql };
}

const DEFAULTS = Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v]));
const S = { ...DEFAULTS };
/** the creator's selling account every sale here is paid to */
const ACCT = 'acct_maker';
const SITES = { play: 'https://hearthcade.test', creator: 'https://creator.hearthcade.test', admin: 'https://admin.hearthcade.test', split: true, rootDomain: 'hearthcade.test' };

function world(extra = {}) {
  const DB = d1();
  DB.sql.exec(`
    INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES
      ('u_maker', 'm@studio.test', 'Maker', '', 'user', 'active', 0),
      ('u_buyer', 'b@buyer.test', 'Buyer', '', 'user', 'active', 0),
      ('u_friend', 'fr@buyer.test', 'Friend', '', 'user', 'active', 0),
      ('u_admin', 'a@hc.test', 'Admin', '', 'admin', 'active', 0);
    INSERT INTO projects (id, owner_id, slug, title, status, price_cents, open_implementation, skill_price_cents, created_at, updated_at) VALUES
      ('g1', 'u_maker', 'g1', 'Game One', 'live', 1000, 1, 500, 0, 0),
      ('g2', 'u_maker', 'g2', 'Game Two', 'live', 2000, 0, 0, 0, 0);
    UPDATE users SET stripe_account = '${ACCT}', stripe_country = 'GB', stripe_charges_enabled = 1 WHERE id = 'u_maker';
  `);
  return {
    DB,
    STRIPE_SECRET_KEY: 'sk_test_x',
    STRIPE_API_BASE: 'https://stripe.test',
    SESSION_SECRET: 'sec_pr1c_closures_123456',
    DEV_MAIL: '1',
    DEPLOY_DRIVER: 'local',
    PUBLIC_ORIGIN: 'https://hearthcade.test',
    ...extra,
  };
}

/** An order of the buyer's for a game, as the checkout leaves it on the creator's account. */
function order(env, id, o = {}) {
  const r = { user: 'u_buyer', game: 'g2', list: 2000, amount: o.list ?? 2000, status: 'open', session: null, discount: null, at: Date.now(), ...o };
  const fee = Math.round(r.amount * (r.game === 'g1' ? 0.05 : 0.1));
  env.DB.sql.prepare(`INSERT INTO orders (id, user_id, kind, project_id, beneficiary_id, owner_id, currency, list_cents, amount_cents, discount, commission_bps, fee_policy, platform_cents, creator_cents, status, session_id, consent_at, created_at, stripe_account)
    VALUES (?, ?, 'game', ?, ?, 'u_maker', 'usd', ?, ?, ?, ?, 'connect-1', ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, r.user, r.game, r.user, r.list, r.amount, r.discount, r.game === 'g1' ? 500 : 1000, fee, r.amount - fee, r.status, r.session, r.at, r.at, ACCT);
}
/** The paid Checkout Session of an order, as Stripe sends it from the creator's account. */
const paidSession = (id, orderId, pi, amount, user, game, extra = {}) =>
  ({ id, payment_status: 'paid', payment_intent: pi, amount_total: amount, currency: 'usd', metadata: { kind: 'game', user_id: user, project_id: game, order_id: orderId, ...extra } });

function mountApi(env, user) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    if (user) c.set('user', user);
    c.set('sites', SITES);
    c.set('site', 'play');
    c.set('origin', SITES.play);
    c.set('reqOrigin', SITES.play);
    await next();
  });
  app.route('/api', api);
  app.onError((e) => Response.json({ error: e.message, code: e.code }, { status: e.status || 500 }));
  return async (method, path, body, headers = {}) => {
    const res = await app.request(SITES.play + '/api' + path, {
      method,
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
    }, env);
    return { status: res.status, body: await res.json().catch(() => null) };
  };
}

test('money.ts: amounts from Stripe are read in the unit Stripe counts them in', () => {
  // docs.stripe.com/currencies: IDR has two decimals, and UGX is still sent with two although it has none
  for (const c of ['JPY', 'KRW', 'VND']) assert.equal(Money.minorDecimals(c), 0, c);
  for (const c of ['IDR', 'UGX', 'ISK', 'HUF', 'TWD']) assert.equal(Money.minorDecimals(c), 2, c);
  for (const c of ['BHD', 'JOD', 'KWD', 'OMR', 'TND']) {
    assert.equal(Money.minorDecimals(c), 3, c);
    assert.equal(Money.minorUnits(c.toLowerCase()), 3, c);
  }
  assert.equal(Money.minorDecimals('GBP'), 2);
  assert.equal(Money.money(1500000, 'IDR'), 'IDR 15000.00');
  assert.equal(Money.money(500, 'jpy'), 'JPY 500');
  assert.equal(Money.money(1500, 'KWD'), 'KWD 1.500');
  assert.equal(Money.minorDecimals('USD'), 2);
  assert.equal(Money.money(1234, 'usd'), '$12.34');
});

test('refunds.ts: disputed reason, playTimes clean vs stale tail, accountReview deleted_abuse_hashes, syncRefund & removalRefunds sweep/coalesce', async () => {
  // 1) refundReasons 'disputed' & reasonText
  {
    const at = Date.now();
    const reasons = R.refundReasons(S, { status: 'paid', provider: 'stripe', payment_intent: 'pi_1', price_cents: 1000, created_at: at, dispute_open_at: at }, 0, at);
    assert.deepEqual(reasons, ['disputed']);
    assert.match(R.reasonText(S, 'disputed'), /disputed/i);
  }

  // 2) playTimes: clean ended session is confirmed (not unconfirmed), stale unclosed session >= CLOSED_SINCE is unconfirmed
  {
    const env = world();
    await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'Game One', priceCents: 1000, provider: 'stripe', providerRef: 'cs_pt1', paymentIntent: 'pi_pt1', stripeAccount: ACCT });
    await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g2', ownerId: 'u_maker', title: 'Game Two', priceCents: 2000, provider: 'stripe', providerRef: 'cs_pt2', paymentIntent: 'pi_pt2', stripeAccount: ACCT });
    const t = Date.now();
    // g1: clean closed session (started after CLOSED_SINCE, closed = 1, renewed_at <= seen_at)
    env.DB.sql.prepare("INSERT INTO plays (id, project_id, version, env, user_id, started_at, last_beat_at, seen_at, closed, renewed_at, seconds) VALUES ('pl_clean', 'g1', 1, 'live', 'u_buyer', ?, ?, ?, 1, ?, 120)")
      .run(t - 300_000, t - 180_000, t - 180_000, t - 240_000);
    // g2: stale unclosed session (closed = 0, last seen > TAIL_GRACE_MS ago)
    env.DB.sql.prepare("INSERT INTO plays (id, project_id, version, env, user_id, started_at, last_beat_at, seen_at, closed, seconds) VALUES ('pl_stale', 'g2', 1, 'live', 'u_buyer', ?, ?, ?, 0, 60)")
      .run(t - 300_000, t - 240_000, t - 240_000);

    const p1 = env.DB.sql.prepare("SELECT * FROM purchases WHERE project_id = 'g1'").get();
    const p2 = env.DB.sql.prepare("SELECT * FROM purchases WHERE project_id = 'g2'").get();
    const states = await R.refundStates(env, S, 'u_buyer', [p1, p2]);
    assert.equal(states.get(p1.id).unconfirmed, false, 'clean closed session stays confirmed');
    assert.equal(states.get(p2.id).unconfirmed, true, 'stale unclosed session triggers unconfirmed');
  }

  // 3) accountReview reads deleted_abuse_hashes across deleted & recreated accounts
  {
    const env = world();
    await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'Game One', priceCents: 1000, provider: 'stripe', providerRef: 'cs_ab1', paymentIntent: 'pi_ab1', stripeAccount: ACCT });
    const hEmail = await abuseHash(env, 'email', 'b@buyer.test');
    env.DB.sql.prepare("INSERT INTO deleted_abuse_hashes (kind, hash, deleted_at, refunds_30d, ban_flag) VALUES ('email', ?, ?, 3, 0)").run(hEmail, Date.now() - 86400_000);
    const st = await R.gameRefundState(env, S, 'u_buyer', 'g1');
    assert.equal(st.review, true, 'carried refunds_30d triggers frequent review');
    env.DB.sql.prepare("UPDATE deleted_abuse_hashes SET refunds_30d = 0, ban_flag = 1 WHERE hash = ?").run(hEmail);
    const stBan = await R.gameRefundState(env, S, 'u_buyer', 'g1');
    assert.equal(stBan.review, true, 'ban_flag=1 triggers account review');
  }

  // 4) syncRefund calls caseRefundOutcome when charge.refunded already settled purchase before refund.updated arrives
  {
    const env = world();
    await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'Game One', priceCents: 1000, provider: 'stripe', providerRef: 'cs_sr', paymentIntent: 'pi_sr', stripeAccount: ACCT });
    const p = env.DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_sr'").get();
    const c = await H.buyerWrite(env, 'u_buyer', p.id, { body: 'Refund please' });
    // Send pending refund from case (records 'refund_sent' message)
    await H.adminAct(env, S, 'u_admin', c.id, 'refund', '', { async refund(_pi, id) { return { id: 're_' + id, status: 'pending' }; } });
    // Simulate charge.refunded marking purchase 'refunded' directly before refund.updated arrives
    env.DB.sql.prepare("UPDATE purchases SET status = 'refunded', refunded_at = ? WHERE id = ?").run(Date.now(), p.id);
    await R.syncRefund(env, { id: 're_' + p.id, status: 'succeeded', amount: 1000, currency: 'usd', payment_intent: 'pi_sr' });
    const afterCase = await H.caseById(env, c.id);
    assert.equal(afterCase.status, 'resolved');
    assert.equal(afterCase.resolution, 'refunded');
  }

  // 5) removalRefunds: sweeps non-takedown pending/refunding rows, ignores stripe_unknown in retry count, coalesces creator mail
  {
    const env = world();
    await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'Game One', priceCents: 1000, provider: 'stripe', providerRef: 'cs_m1', paymentIntent: 'pi_m1', stripeAccount: ACCT });
    await recordPurchase(env, S, { userId: 'u_friend', projectId: 'g1', ownerId: 'u_maker', title: 'Game One', priceCents: 1000, provider: 'stripe', providerRef: 'cs_m2', paymentIntent: 'pi_m2', stripeAccount: ACCT });
    await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g2', ownerId: 'u_maker', title: 'Game Two', priceCents: 2000, provider: 'stripe', providerRef: 'cs_live', paymentIntent: 'pi_live', stripeAccount: ACCT });
    const pLive = env.DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_live'").get();
    // Stuck non-takedown refund_request + stripe_refunds + creator_fee payment on live g2
    const oldTs = Date.now() - 2 * 86400_000;
    env.DB.sql.prepare("INSERT INTO refund_requests (id, purchase_id, user_id, project_id, owner_id, price_cents, status, played_seconds, bought_at, refund_ref, refund_claimed_at, created_at) VALUES ('rr_stuck', ?, 'u_buyer', 'g2', 'u_maker', 2000, 'refunding', 0, ?, 're_stuck', ?, ?)")
      .run(pLive.id, oldTs, oldTs, oldTs);
    env.DB.sql.prepare("INSERT INTO stripe_refunds (id, payment_intent, purchase_id, amount, currency, status, created_at, updated_at, stripe_account) VALUES ('re_stuck', 'pi_live', ?, 2000, 'usd', 'pending', ?, ?, 'acct_maker')")
      .run(pLive.id, oldTs, oldTs);

    // Takedown g1 and test stripe_unknown does NOT increment refund_job_attempts
    await takedownGame(env, env.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get(), 'fraud', 'broken', 'u_admin');
    const p1 = env.DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_m1'").get();
    const p2 = env.DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_m2'").get();

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('/v1/refunds?payment_intent=pi_live')) {
        assert.equal(init.headers['stripe-account'], ACCT, 'the refunds of a sale are read on the account it was paid to');
        return Response.json({ data: [{ id: 're_stuck', status: 'succeeded', amount: 2000, currency: 'usd', payment_intent: 'pi_live' }] });
      }
      return Response.json({});
    };
    try {
      // First run: pay.refund throws stripe_unknown -> attempts remain 0!
      await R.removalRefunds(env, {
        async refund() { throw new AppError(502, 'The payment service could not complete this request. Try again.', 'stripe_unknown'); },
      }, 40, SITES.play);
      assert.equal(env.DB.sql.prepare('SELECT refund_job_attempts FROM purchases WHERE id = ?').get(p1.id).refund_job_attempts, 0);
      assert.equal(env.DB.sql.prepare("SELECT status FROM purchases WHERE id = ?").get(pLive.id).status, 'refunded', 'non-takedown stuck refunding swept');
      assert.equal(env.DB.sql.prepare("SELECT status FROM refund_requests WHERE id = 'rr_stuck'").get().status, 'refunded');

      // Reset retry_at and let both g1 sales refund -> coalesced into ONE creator email
      env.DB.sql.prepare('UPDATE purchases SET refund_job_retry_at = NULL WHERE id IN (?, ?)').run(p1.id, p2.id);
      devOutbox.length = 0;
      const count = await R.removalRefunds(env, {
        async refund(_pi, id) { return { id: 're_' + id, status: 'succeeded' }; },
      }, 40, SITES.play);
      assert.equal(count, 2);
      const creatorMails = devOutbox.filter((m) => m.to === 'm@studio.test');
      assert.equal(creatorMails.length, 1, 'multiple refunds for same creator coalesce into 1 email');
      assert.match(creatorMails[0].subject, /2 sales of Game One were refunded/);
    } finally { globalThis.fetch = origFetch; }
  }
});

test('earnings and api: a gift or game that cannot be delivered, open and expired checkouts, /billing/confirm, disputes in the orders list, partial refunds in another currency', async () => {
  // 1) giftDeliveryIneligible & recordPurchase
  {
    const env = world();
    env.DB.sql.prepare("INSERT INTO blocks (user_id, blocked_id, created_at) VALUES ('u_friend', 'u_buyer', 0)").run();
    await assert.rejects(
      recordPurchase(env, S, { userId: 'u_friend', projectId: 'g1', ownerId: 'u_maker', title: 'Game One', priceCents: 1000, provider: 'stripe', providerRef: 'cs_blk', paymentIntent: 'pi_blk', stripeAccount: ACCT, giftedBy: 'u_buyer' }),
      (e) => e.code === 'gift_delivery_ineligible',
    );
    env.DB.sql.exec("DELETE FROM blocks; UPDATE projects SET status = 'draft' WHERE id = 'g1'");
    await assert.rejects(
      recordPurchase(env, S, { userId: 'u_friend', projectId: 'g1', ownerId: 'u_maker', title: 'Game One', priceCents: 1000, provider: 'stripe', providerRef: 'cs_off', paymentIntent: 'pi_off', stripeAccount: ACCT, giftedBy: 'u_buyer' }),
      (e) => e.code === 'gift_delivery_ineligible',
    );
  }

  // 2) blockedRefund (offline/DMCA/gift invariant) + webhook expired/async_payment_failed + coupon cleanup
  {
    const env = world();
    const g1Row = env.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get();
    const d = await createDiscount(env.DB, g1Row, { percent_off: 50 });
    const t0 = Date.now();
    order(env, 'ord_dmca', { game: 'g1', list: 1000, amount: 500, session: 'cs_dmca', at: t0 });
    await checkDiscount(env.DB, d.code, g1Row, 'u_buyer', t0, true, { secret: env.SESSION_SECRET });
    await holdFor(env.DB, d.id, 'u_buyer', 'cs_dmca', t0).run();
    // Game goes under DMCA copyright_hold while checkout is open
    env.DB.sql.exec("UPDATE projects SET copyright_hold = 'cn_1' WHERE id = 'g1'");

    const refundsCalled = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('/v1/refunds')) {
        refundsCalled.push([init?.headers?.['stripe-account'], String(init?.body || '')]);
        return Response.json({ id: 're_dmca', status: 'succeeded', amount: 500, currency: 'usd' });
      }
      return Response.json({});
    };
    try {
      await processStripeEvent(env, {
        id: 'evt_dmca',
        type: 'checkout.session.completed',
        account: ACCT,
        data: { object: paidSession('cs_dmca', 'ord_dmca', 'pi_dmca', 500, 'u_buyer', 'g1', { coupon_id: d.id }) },
      });
    } finally { globalThis.fetch = origFetch; }
    assert.equal(refundsCalled.length, 1, 'a copyright hold gives the payment back');
    assert.equal(refundsCalled[0][0], ACCT, 'on the account it was paid to');
    assert.match(refundsCalled[0][1], /refund_application_fee=true/, 'with the commission');
    assert.equal(env.DB.sql.prepare("SELECT status FROM orders WHERE id = 'ord_dmca'").get().status, 'blocked_seller');
    assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM coupon_holds WHERE coupon_id = ?').get(d.id).n, 0, 'coupon hold released on blockedRefund');

    // checkout.session.expired & async_payment_failed update orders & release coupon holds
    order(env, 'ord_exp', { session: 'cs_exp', at: t0 });
    order(env, 'ord_fail', { session: 'cs_fail', at: t0 });
    await processStripeEvent(env, { id: 'evt_exp', type: 'checkout.session.expired', account: ACCT, data: { object: { id: 'cs_exp', metadata: { order_id: 'ord_exp' } } } });
    await processStripeEvent(env, { id: 'evt_fail', type: 'checkout.session.async_payment_failed', account: ACCT, data: { object: { id: 'cs_fail', metadata: { order_id: 'ord_fail' } } } });
    assert.equal(env.DB.sql.prepare("SELECT status FROM orders WHERE id = 'ord_exp'").get().status, 'expired');
    assert.equal(env.DB.sql.prepare("SELECT status FROM orders WHERE id = 'ord_fail'").get().status, 'failed');
  }

  // 3) openCheckout 'complete'+'unpaid' & 'expired', /billing/confirm ownership & rate limit, ORDERS_SQL dispute columns
  {
    const env = world();
    await putSettings(env, { usd_prices_confirmed: true });
    const callBuyer = mountApi(env, { id: 'u_buyer', name: 'Buyer', role: 'user', status: 'active', email: 'b@buyer.test' });
    const callMaker = mountApi(env, { id: 'u_maker', name: 'Maker', role: 'user', status: 'active' });

    // Seed open order for g2 with complete+unpaid session at Stripe -> openCheckout rejects 409 checkout_unpaid
    const t0 = Date.now();
    order(env, 'ord_u', { session: 'cs_unpaid', at: t0 });
    env.DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_b2', 'b2@buyer.test', 'B2', '', 'user', 'active', 0)").run();
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('/checkout/sessions/cs_unpaid')) {
        assert.equal(init.headers['stripe-account'], ACCT, 'an open checkout is read on the creator\'s account');
        return Response.json({ id: 'cs_unpaid', status: 'complete', payment_status: 'unpaid', url: null });
      }
      return Response.json({ id: 'cs_new', url: 'https://checkout.stripe.test/c/pay/cs_new' });
    };
    try {
      const buyRes = await callBuyer('POST', '/games/g2/buy', { consent: true });
      assert.equal(buyRes.status, 409);
      assert.equal(buyRes.body.code, 'checkout_unpaid');
    } finally { globalThis.fetch = origFetch; }

    // Expired open order is marked 'expired', coupon hold released, and a fresh checkout session is opened
    env.DB.sql.prepare("UPDATE orders SET status = 'expired' WHERE id = 'ord_u'").run();
    const g2Row = env.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g2'").get();
    const cpOld = await createDiscount(env.DB, g2Row, { percent_off: 20 });
    await checkDiscount(env.DB, cpOld.code, g2Row, 'u_buyer', t0, true, { secret: env.SESSION_SECRET });
    await holdFor(env.DB, cpOld.id, 'u_buyer', 'cs_exp_old', t0).run();
    order(env, 'ord_exp_buy', { amount: 1600, discount: JSON.stringify({ coupon: cpOld.id, funded_by: 'creator' }), session: 'cs_exp_old', at: t0 });
    globalThis.fetch = async (url) => {
      if (String(url).includes('/checkout/sessions/cs_exp_old')) {
        return Response.json({ id: 'cs_exp_old', status: 'expired', url: null });
      }
      return Response.json({ id: 'cs_fresh_1', url: 'https://checkout.stripe.test/c/pay/cs_fresh_1' });
    };
    try {
      const freshBuy = await callBuyer('POST', '/games/g2/buy', { consent: true });
      assert.equal(freshBuy.status, 200);
      assert.equal(freshBuy.body.url, 'https://checkout.stripe.test/c/pay/cs_fresh_1');
      assert.equal(env.DB.sql.prepare("SELECT status FROM orders WHERE id = 'ord_exp_buy'").get().status, 'expired');
      assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM coupon_holds WHERE coupon_id = ?').get(cpOld.id).n, 0);
    } finally { globalThis.fetch = origFetch; }

    // /billing/confirm: missing or other user's checkout_sessions row -> 403 even if client_reference_id matches
    env.DB.sql.prepare("INSERT INTO checkout_sessions (id, user_id, kind, created_at, currency, stripe_account) VALUES ('cs_other_1', 'u_friend', 'game', ?, 'usd', 'acct_maker')").run(t0);
    assert.equal((await callBuyer('POST', '/billing/confirm', { session_id: 'cs_missing_1' })).status, 403);
    assert.equal((await callBuyer('POST', '/billing/confirm', { session_id: 'cs_other_1' })).status, 403);
    // Rate limit enforcement (>60/hr -> 429)
    env.DB.sql.prepare('INSERT OR REPLACE INTO rate_limits (k, n, reset_at) VALUES (?, 60, ?)').run('billingconfirm:u_buyer', t0 + 3600_000);
    assert.equal((await callBuyer('POST', '/billing/confirm', { session_id: 'cs_other_1' })).status, 429);

    // ORDERS_SQL via /console/earnings includes dispute_open_at & dispute_ref on games & skills
    await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'Game One', priceCents: 1000, provider: 'stripe', providerRef: 'cs_ord1', paymentIntent: 'pi_ord1', stripeAccount: ACCT });
    env.DB.sql.prepare("UPDATE purchases SET dispute_open_at = ?, dispute_ref = 'dp_ord1' WHERE payment_intent = 'pi_ord1'").run(t0);
    const earnRes = await callMaker('GET', '/console/earnings');
    assert.equal(earnRes.status, 200);
    assert.equal(earnRes.body.orders[0].dispute_ref, 'dp_ord1');
    assert.ok(earnRes.body.orders[0].dispute_open_at);
  }

  // 4) a partial refund and a dispute in the currency the buyer paid in (Adaptive Pricing)
  {
    const env = world();
    await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'Game One', priceCents: 1000, currency: 'usd', presentment: { currency: 'eur', amount: 920 }, provider: 'stripe', providerRef: 'cs_ap', paymentIntent: 'pi_ap', stripeAccount: ACCT });
    // a refund of 1 euro cent of EUR 9.20 is 1.09 cents of the $10 sale: at least one cent, never none
    assert.equal(await partialRefund(env, 'pi_ap', 1, 920), true);
    const afterPartial = env.DB.sql.prepare("SELECT id, refunded_cents FROM purchases WHERE payment_intent = 'pi_ap'").get();
    assert.equal(afterPartial.refunded_cents, 1);
    env.DB.sql.prepare("INSERT INTO stripe_refunds (id, payment_intent, purchase_id, amount, currency, status, created_at, updated_at) VALUES ('re_ap_1', 'pi_ap', ?, 220, 'eur', 'succeeded', 1, 1)").run(afterPartial.id);
    // a dispute over the EUR 7.00 that is left (9.20 - 2.20) takes the whole rest of the sale
    await applyDispute(env, { id: 'dp_ap', status: 'needs_response', amount: 700, currency: 'eur', payment_intent: 'pi_ap', balance_transactions: [] });
    const lost = [];
    await applyDispute(env, { id: 'dp_ap', status: 'lost', amount: 700, currency: 'eur', payment_intent: 'pi_ap', balance_transactions: [{ amount: -761 }] }, async (l) => { lost.push(l.share); });
    assert.deepEqual(lost, [1]);
    assert.equal(env.DB.sql.prepare("SELECT status FROM purchases WHERE payment_intent = 'pi_ap'").get().status, 'dispute_lost');
    assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM purchases WHERE provider = 'chargeback_kept'").get().n, 0);
  }
});

test('stripe.ts: Retry-After as a date, a retry after a 429, and error texts that never name a vendor or repeat Stripe\'s own words', async () => {
  const t0 = Date.UTC(2026, 11, 14, 12, 0, 0);
  assert.equal(StripeMod.retryAfterMs(new Date(t0 + 4000).toUTCString(), t0), 4000);
  assert.equal(StripeMod.retryAfterMs('3', t0), 3000);
  assert.equal(StripeMod.retryAfterMs('', t0), 0);

  const env = world();
  const plain = (e) => `${e.message} ${e.hint || ''}`;
  const origFetch = globalThis.fetch;
  let calls = 0;
  try {
    globalThis.fetch = async (url) => {
      calls++;
      if (calls === 1) return new Response(JSON.stringify({ error: { message: 'rate limited' } }), { status: 429, headers: { 'retry-after': '0' } });
      if (String(url).includes('/bad')) return new Response(JSON.stringify({ error: { code: 'invalid_request', message: 'Stripe secret card token xyz invalid' } }), { status: 400 });
      return Response.json({ id: 'cs_ok' });
    };
    assert.equal((await StripeMod.stripe(env, 'GET', '/ok')).id, 'cs_ok');
    assert.equal(calls, 2);
    await assert.rejects(StripeMod.stripe(env, 'GET', '/bad'), (e) => e instanceof AppError && e.code === 'stripe_error' && !/Stripe|token xyz/i.test(plain(e)));

    globalThis.fetch = async () => { throw new Error('connect ETIMEDOUT api.stripe.com:443'); };
    await assert.rejects(StripeMod.stripe(env, 'GET', '/checkout/sessions/cs_1', {}, { account: ACCT }),
      (e) => e instanceof AppError && e.code === 'stripe_unknown' && !/stripe|ETIMEDOUT|acct_/i.test(plain(e)));
  } finally { globalThis.fetch = origFetch; }
});

test('stripe.ts: a creator\'s account the key cannot reach is told apart from any other refusal', async () => {
  const env = world(), origFetch = globalThis.fetch;
  const refuse = (message, status = 403) => { globalThis.fetch = async () => new Response(JSON.stringify({ error: { message } }), { status }); };
  try {
    refuse("The provided key 'sk_test_x' does not have access to account 'acct_maker' (or that account does not exist).");
    await assert.rejects(StripeMod.stripe(env, 'POST', '/checkout/sessions', {}, { account: ACCT }), (e) => e.code === 'seller_unavailable' && e.status === 409 && !/stripe|acct_/i.test(e.message));
    refuse('Permission denied. The key provided does not have the required permission to access account.');
    await assert.rejects(StripeMod.stripeV2(env, 'GET', '/core/accounts/acct_maker'), (e) => e.code === 'seller_other_mode' && !/stripe|acct_/i.test(e.message));
    refuse('Invalid integer: abc', 400);
    await assert.rejects(StripeMod.stripe(env, 'POST', '/checkout/sessions', {}, { account: ACCT }), (e) => e.code === 'stripe_error');
  } finally { globalThis.fetch = origFetch; }
});

/** Posts an event the way Stripe does: signed by the connected-accounts endpoint, naming the creator's account. */
const SECRET = 'whsec_connect_test_123';
async function postEvent(call, event) {
  const payload = JSON.stringify({ account: ACCT, ...event });
  const t = Math.floor(Date.now() / 1000);
  const sig = createHmac('sha256', SECRET).update(`${t}.${payload}`).digest('hex');
  return call('POST', '/stripe/webhook', payload, { 'stripe-signature': `t=${t},v1=${sig}` });
}
const eventRow = (env, id) => env.DB.sql.prepare('SELECT processed_at, attempts, error FROM stripe_events WHERE id = ?').get(id);
const recentSec = () => Math.floor(Date.now() / 1000) - 10;

test('a fraud warning or a dispute that arrives before its sale waits, and is applied when the sale is recorded', async () => {
  const env = world({ STRIPE_CONNECT_WEBHOOK_SECRET: SECRET });
  const call = mountApi(env, null);

  // 1) an early fraud warning: recorded on the sale, and the creator is told; nobody's money is moved for them
  {
    order(env, 'ord_efw', { user: 'u_friend', session: 'cs_efw' });
    const warning = { id: 'evt_efw', type: 'radar.early_fraud_warning.created', created: recentSec(), data: { object: { id: 'issfr_1', object: 'radar.early_fraud_warning', payment_intent: 'pi_efw' } } };
    const seen = [], origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      seen.push([init?.method || 'GET', u.replace(/^https:\/\/stripe\.test\/v1/, '').replace(/\?.*/, ''), init?.headers?.['stripe-account']]);
      if (u.includes('/v1/checkout/sessions')) return Response.json({ data: [] });
      if (u.includes('/v1/events/evt_efw')) return Response.json(warning);
      return Response.json({ data: [] });
    };
    try {
      assert.equal((await postEvent(call, warning)).status, 200);
      const waiting = eventRow(env, 'evt_efw');
      assert.equal(waiting.processed_at, null);
      assert.equal(waiting.attempts, 0, 'waiting is not a failure');
      assert.ok(waiting.error);

      devOutbox.length = 0;
      assert.equal((await postEvent(call, { id: 'evt_cs_efw', type: 'checkout.session.completed', created: recentSec(), data: { object: paidSession('cs_efw', 'ord_efw', 'pi_efw', 2000, 'u_friend', 'g2') } })).status, 200);
      const sale = env.DB.sql.prepare("SELECT status, efw_ref, refunded_cents, stripe_account FROM purchases WHERE payment_intent = 'pi_efw'").get();
      assert.deepEqual({ ...sale }, { status: 'paid', efw_ref: 'issfr_1', refunded_cents: 0, stripe_account: ACCT });
      const done = eventRow(env, 'evt_efw');
      assert.ok(done.processed_at != null);
      assert.deepEqual([done.attempts, done.error], [1, null]);
      assert.ok(seen.every(([, , account]) => account === ACCT), 'every read is on the account the sale was paid to');
      assert.deepEqual(seen.filter(([m]) => m === 'POST'), [], 'the creator decides whether to refund');
      const mail = devOutbox.filter((m) => m.to === 'm@studio.test' && /reported as fraud/.test(m.subject));
      assert.equal(mail.length, 1);
      // the same warning delivered again tells the creator nothing new
      await postEvent(call, { ...warning, id: 'evt_efw_again' });
      assert.equal(devOutbox.filter((m) => /reported as fraud/.test(m.subject)).length, 1);
    } finally { globalThis.fetch = origFetch; }
  }

  // 2) an inquiry: the sale is marked and the creator asked to answer it; the buyer keeps the game
  {
    order(env, 'ord_dp', { user: 'u_friend', game: 'g1', list: 1000, session: 'cs_dp' });
    const inquiry = { id: 'evt_dp', type: 'charge.dispute.created', created: recentSec(), data: { object: { id: 'dp_1', object: 'dispute', status: 'warning_needs_response', payment_intent: 'pi_dp' } } };
    let posts = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (init?.method === 'POST') posts++;
      if (u.includes('/v1/events/evt_dp')) return Response.json(inquiry);
      if (u.includes('/v1/disputes/dp_1')) return Response.json({ id: 'dp_1', status: 'warning_needs_response', amount: 1000, currency: 'usd', payment_intent: 'pi_dp', balance_transactions: [] });
      return Response.json({ data: [] });
    };
    try {
      assert.equal((await postEvent(call, inquiry)).status, 200);
      assert.deepEqual([eventRow(env, 'evt_dp').processed_at, eventRow(env, 'evt_dp').attempts], [null, 0]);
      devOutbox.length = 0;
      assert.equal((await postEvent(call, { id: 'evt_cs_dp', type: 'checkout.session.completed', created: recentSec(), data: { object: paidSession('cs_dp', 'ord_dp', 'pi_dp', 1000, 'u_friend', 'g1') } })).status, 200);
      const sale = env.DB.sql.prepare("SELECT status, dispute_ref, dispute_open_at FROM purchases WHERE payment_intent = 'pi_dp'").get();
      assert.deepEqual([sale.status, sale.dispute_ref, sale.dispute_open_at != null], ['paid', 'dp_1', true]);
      assert.equal(posts, 0, 'an inquiry is the creator\'s to answer or refund');
      assert.ok(eventRow(env, 'evt_dp').processed_at != null);
      assert.equal(devOutbox.filter((m) => m.to === 'm@studio.test' && /bank asked about/.test(m.subject)).length, 1);
    } finally { globalThis.fetch = origFetch; }
  }
});

test('events out of order: finding the sale never replays the waiting events; an old event nothing matches is settled', async () => {
  const env = world({ STRIPE_CONNECT_WEBHOOK_SECRET: SECRET });
  const call = mountApi(env, null);

  // 1) a dispute whose sale Stripe already has: the sale is recorded first, without reading the event back
  {
    order(env, 'ord_norec', { game: 'g1', list: 1000, session: 'cs_norec' });
    const paid = paidSession('cs_norec', 'ord_norec', 'pi_norec', 1000, 'u_buyer', 'g1');
    let eventReads = 0, disputeReads = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/v1/events/')) { eventReads++; return Response.json({}); }
      if (u.includes('/v1/checkout/sessions')) return Response.json({ data: [paid] });
      if (u.includes('/v1/disputes/dp_norec')) {
        disputeReads++;
        return Response.json({ id: 'dp_norec', status: 'warning_needs_response', amount: 1000, currency: 'usd', payment_intent: 'pi_norec', balance_transactions: [] });
      }
      return Response.json({ data: [] });
    };
    try {
      assert.equal((await postEvent(call, { id: 'evt_norec', type: 'charge.dispute.created', created: recentSec(), data: { object: { id: 'dp_norec', object: 'dispute', status: 'warning_needs_response', payment_intent: 'pi_norec' } } })).status, 200);
      assert.deepEqual([eventReads, disputeReads], [0, 1]);
      const sale = env.DB.sql.prepare("SELECT status, dispute_ref FROM purchases WHERE payment_intent = 'pi_norec'").get();
      assert.deepEqual({ ...sale }, { status: 'paid', dispute_ref: 'dp_norec' });
      const row = eventRow(env, 'evt_norec');
      assert.ok(row.processed_at != null);
      assert.deepEqual([row.attempts, row.error], [1, null]);
    } finally { globalThis.fetch = origFetch; }
  }

  // 2) a dispute or a warning no sale matches, with no creation time or one over ten minutes old, is settled at once
  {
    const staleSec = Math.floor((Date.now() - 601_000) / 1000);
    const dispute = (id, pi) => ({ object: { id, object: 'dispute', status: 'needs_response', payment_intent: pi } });
    const warning = (id, pi) => ({ object: { id, object: 'radar.early_fraud_warning', payment_intent: pi } });
    const cases = [
      { id: 'evt_um_1', type: 'charge.dispute.created', data: dispute('dp_um_1', 'pi_um_1') },
      { id: 'evt_um_2', type: 'charge.dispute.created', created: staleSec, data: dispute('dp_um_2', 'pi_um_2') },
      { id: 'evt_um_3', type: 'radar.early_fraud_warning.created', data: warning('issfr_um_1', 'pi_um_3') },
      { id: 'evt_um_4', type: 'radar.early_fraud_warning.created', created: staleSec, data: warning('issfr_um_2', 'pi_um_4') },
    ];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const d = /\/v1\/disputes\/(dp_um_\d)/.exec(String(url));
      return Response.json(d ? { id: d[1], status: 'needs_response', amount: 1000, currency: 'usd', payment_intent: 'pi_um', balance_transactions: [] } : { data: [] });
    };
    try {
      for (const ev of cases) {
        env.DB.sql.prepare('INSERT INTO stripe_events (id, type, received_at, stripe_account) VALUES (?, ?, ?, ?)').run(ev.id, ev.type, Date.now(), ACCT);
        await processStripeEvent(env, { ...ev, account: ACCT });
        const row = eventRow(env, ev.id);
        assert.ok(row.processed_at != null, `${ev.id} settled`);
        assert.deepEqual([row.attempts, row.error], [1, null], ev.id);
      }
    } finally { globalThis.fetch = origFetch; }
  }
});

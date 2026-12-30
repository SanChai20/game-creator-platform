// Regression tests for Stripe Connect + Sandbox P1/P2 backend fixes:
//   [P1-5] Atomic dispute/EFW/license mail claim (claimMark / releaseMark)
//   [P1-4] Out-of-order external refund platform fee return in applySession
//   [P1-2] openSeller same-day idempotency key progression after resetSeller
//   [P1-3] resetSeller + sellerView.can_reset in-flight checkout guard
//   [P2-1] Sandbox entry gate allows POST /api/v1/stripe/webhook
//   [P2-2] Partial-refund rounding & proration across admin, earnings, sellers, skills, contracts
//   [P2-3] Sandbox CF Access SSO handoff peek/redeem + earnings mfa_ready
//   [P2-5/P2-8] orderStatusKey for normal pending/failed refunds and open disputes
//   [P2-7] Paid creator license transitions orders.status = 'paid' and paid_at
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { ACCT, SITES, mountApi, postEvent, userRow, withStripe, world } from './helpers/connect.mjs';

const { claimMark, releaseMark } = await import('../src/auth.ts');
const { stripeDashboardConnectUrl } = await import('../src/routes/admin.ts');
const { formatSaleBreakdown, orderStatusKey } = await import('../src/contracts/commerce.ts');
const { recordPurchase } = await import('../src/earnings.ts');
const { issueHandoff } = await import('../src/handoff.ts');
const { default: worker } = await import('../src/index.ts');
const { devOutbox } = await import('../src/mail.ts');
const { requestRefund, syncRefund } = await import('../src/refunds.ts');
const { resetCfAccessJwksCache } = await import('../src/sandbox/access.ts');
const Sl = await import('../src/sellers.ts');
const { getEarningsSummary, getOrdersPage, getProjectRevenue, streamOrdersCsv } = await import('../src/services/earnings.ts');
const { applySession, processStripeEvent } = await import('../src/services/orders.ts');
const { SETTING_DEFS, getSettings, putSettings } = await import('../src/settings.ts');
const { sha256 } = await import('../src/util.ts');

const S = Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v]));
const SECRETS = {
  STRIPE_WEBHOOK_SECRET: 'whsec_platform',
  STRIPE_CONNECT_WEBHOOK_SECRET: 'whsec_connect',
  STRIPE_ACCOUNTS_WEBHOOK_SECRET: 'whsec_accounts',
};
const CTX = { waitUntil() {}, passThroughOnException() {} };

afterEach(() => {
  delete globalThis.__HC_STAGE__;
  resetCfAccessJwksCache();
});

async function shop(o = {}) {
  const env = await world(o);
  await putSettings(env, { usd_prices_confirmed: true });
  return env;
}

// ---- [P1-5] Atomic claimMark / releaseMark & concurrent dispute/EFW webhooks -------------------------------------------

test('[P1-5] claimMark is atomic across concurrent callers, supports expiry reclaim and releaseMark', async () => {
  const env = await shop();
  const wins = await Promise.all(Array.from({ length: 8 }, () => claimMark(env, 'mail:test:1', 3600)));
  assert.equal(wins.filter(Boolean).length, 1, 'exactly one concurrent caller wins the claim');
  assert.equal(await claimMark(env, 'mail:test:1', 3600), false, 'second call while unexpired loses');

  // Releasing lets a retry claim again
  await releaseMark(env, 'mail:test:1');
  assert.equal(await claimMark(env, 'mail:test:1', 3600), true, 're-claimable after releaseMark');

  // Expired mark can be reclaimed atomically
  env.DB.sql.prepare("UPDATE rate_limits SET reset_at = ? WHERE k = 'mail:test:1'").run(Date.now() - 10);
  const expiredWins = await Promise.all([claimMark(env, 'mail:test:1', 3600), claimMark(env, 'mail:test:1', 3600)]);
  assert.equal(expiredWins.filter(Boolean).length, 1, 'exactly one caller reclaims an expired mark');
});

test('[P1-5] concurrent charge.dispute.* webhooks send exactly one creator email, and release mark on send failure', async () => {
  const env = await shop();
  await recordPurchase(env, S, {
    userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'Game One',
    priceCents: 499, currency: 'usd', provider: 'stripe', providerRef: 'cs_disp_1', paymentIntent: 'pi_disp_1', stripeAccount: ACCT,
  });

  const sent = [];
  let failSend = false;
  env.DEV_MAIL = undefined;
  env.EMAIL = {
    send: async (m) => {
      // Simulate realistic network latency during email send so concurrent webhooks overlap
      await new Promise((r) => setTimeout(r, 25));
      if (failSend) throw new Error('smtp temporary failure');
      sent.push(m);
      return { messageId: 'm_' + sent.length };
    },
  };

  const disputeObj = {
    id: 'dp_race_1', status: 'needs_response', amount: 499, currency: 'usd',
    reason: 'fraudulent', payment_intent: 'pi_disp_1', evidence_details: { due_by: 1800000000 }, balance_transactions: [],
  };
  const stripeMock = (c) => {
    if (c.path === '/v1/checkout/sessions' || c.path === '/v1/refunds') return { data: [] };
    if (c.path === '/v1/disputes/dp_race_1') return disputeObj;
    return undefined;
  };

  await withStripe(stripeMock, async () => {
    // 3 concurrent distinct Stripe webhook events for the same dispute
    await Promise.all([
      processStripeEvent(env, { id: 'evt_d1', account: ACCT, type: 'charge.dispute.created', data: { object: { id: 'dp_race_1', payment_intent: 'pi_disp_1' } } }),
      processStripeEvent(env, { id: 'evt_d2', account: ACCT, type: 'charge.dispute.funds_withdrawn', data: { object: { id: 'dp_race_1', payment_intent: 'pi_disp_1' } } }),
      processStripeEvent(env, { id: 'evt_d3', account: ACCT, type: 'charge.dispute.updated', data: { object: { id: 'dp_race_1', payment_intent: 'pi_disp_1' } } }),
    ]);
  });

  const creatorMails = sent.filter((m) => m.to === 'm@studio.test');
  assert.equal(creatorMails.length, 1, 'creator gets exactly 1 dispute email across 3 concurrent webhooks');

  // EFW: transient send failure releases mark so retry succeeds once
  const sentEfw = [];
  failSend = true;
  env.EMAIL = {
    send: async (m) => {
      await new Promise((r) => setTimeout(r, 15));
      if (failSend) throw new Error('smtp temporary failure');
      sentEfw.push(m);
      return { messageId: 'e_' + sentEfw.length };
    },
  };
  await withStripe(stripeMock, async () => {
    await processStripeEvent(env, { id: 'evt_efw1', account: ACCT, type: 'radar.early_fraud_warning.created', data: { object: { id: 'issfr_1', payment_intent: 'pi_disp_1' } } });
    assert.equal(sentEfw.length, 0);
    failSend = false;
    await Promise.all([
      processStripeEvent(env, { id: 'evt_efw2', account: ACCT, type: 'radar.early_fraud_warning.created', data: { object: { id: 'issfr_1', payment_intent: 'pi_disp_1' } } }),
      processStripeEvent(env, { id: 'evt_efw3', account: ACCT, type: 'radar.early_fraud_warning.created', data: { object: { id: 'issfr_1', payment_intent: 'pi_disp_1' } } }),
    ]);
  });
  assert.equal(sentEfw.filter((m) => m.to === 'm@studio.test').length, 1, 'EFW retry sends exactly once after mark release');
});

test('[P1-5] concurrent creator license dispute webhooks send exactly one admin alert', async () => {
  const env = await shop();
  env.DB.sql.prepare(
    "INSERT INTO payments (id, user_id, kind, plan, amount_cents, currency, provider, provider_ref, payment_intent, status, created_at) VALUES ('pay_lic_race', 'u_maker', 'creator_fee', 'term', 1000, 'usd', 'stripe', 'cs_lic_race', 'pi_lic_race', 'paid', 1000)",
  ).run();
  const sent = [];
  env.DEV_MAIL = undefined;
  env.EMAIL = {
    send: async (m) => {
      await new Promise((r) => setTimeout(r, 20));
      sent.push(m);
      return { messageId: 'a_' + sent.length };
    },
  };
  const disputeObj = {
    id: 'dp_lic_race', status: 'needs_response', amount: 1000, currency: 'usd',
    reason: 'fraudulent', payment_intent: 'pi_lic_race', evidence_details: { due_by: 1800000000 }, balance_transactions: [],
  };
  await withStripe((c) => (c.path === '/v1/disputes/dp_lic_race' ? disputeObj : { data: [] }), async () => {
    await Promise.all([
      processStripeEvent(env, { id: 'evt_lr1', type: 'charge.dispute.created', data: { object: { id: 'dp_lic_race', payment_intent: 'pi_lic_race' } } }),
      processStripeEvent(env, { id: 'evt_lr2', type: 'charge.dispute.funds_withdrawn', data: { object: { id: 'dp_lic_race', payment_intent: 'pi_lic_race' } } }),
    ]);
  });
  assert.equal(sent.filter((m) => m.to === 'a@hc.test').length, 1, 'admin gets exactly 1 license dispute alert');
});

// ---- [P1-4] Out-of-order external refund platform fee return -----------------------------------------------------------

test('[P1-4] external dashboard refund arriving before checkout.session.completed returns platform fee in applySession', async () => {
  const env = await shop(SECRETS);
  const call = await mountApi(env, 'u_buyer', { site: 'play' });
  let ordId;
  await withStripe(
    (c) => (c.path === '/v1/checkout/sessions' && c.method === 'POST'
      ? { id: `cs_${c.params['metadata[order_id]']}`, url: 'https://checkout.stripe.test/x' }
      : undefined),
    async (calls) => {
      const r = await call('POST', '/games/g1/buy', { consent: true });
      assert.equal(r.status, 200);
      ordId = calls[0].params['metadata[order_id]'];
    },
  );
  const o = env.DB.sql.prepare('SELECT * FROM orders WHERE id = ?').get(ordId);
  const pi = `pi_${o.id}`;

  const feeRefunds = [];
  const stripeMock = (c) => {
    if (c.method === 'GET' && c.path === `/v1/payment_intents/${pi}`) {
      return { id: pi, latest_charge: { application_fee: 'fee_ooo_1', application_fee_amount: 100 } };
    }
    if (c.method === 'GET' && c.path === '/v1/application_fees/fee_ooo_1') {
      return { id: 'fee_ooo_1', amount: 100, amount_refunded: feeRefunds.reduce((a, b) => a + b, 0) };
    }
    if (c.method === 'POST' && c.path === '/v1/application_fees/fee_ooo_1/refunds') {
      feeRefunds.push(Number(c.params.amount));
      return { id: 'fr_1', amount: Number(c.params.amount) };
    }
    return undefined;
  };

  await withStripe(stripeMock, async () => {
    // 1) Out-of-order external refund.updated arrives BEFORE checkout.session.completed
    await processStripeEvent(env, {
      id: 'evt_ref_ooo',
      account: ACCT,
      type: 'refund.updated',
      data: { object: { id: 're_ext_ooo', object: 'refund', status: 'succeeded', amount: 1000, currency: 'usd', payment_intent: pi, metadata: {} } },
    });
    assert.deepEqual(feeRefunds, [], 'no fee refund yet before the sale is recorded');

    // 2) checkout.session.completed arrives -> applySession records sale, settles refund, AND returns application fee
    const paidSess = {
      id: o.session_id, object: 'checkout.session', status: 'complete', payment_status: 'paid',
      payment_intent: pi, amount_total: 1000, currency: 'usd', client_reference_id: 'u_buyer',
      customer_details: { address: { country: 'US' } },
      metadata: { kind: 'game', user_id: 'u_buyer', project_id: 'g1', order_id: o.id },
    };
    const out = await applySession(env, paidSess, ACCT);
    assert.equal(out, 'game');
  });

  assert.deepEqual(feeRefunds, [100], 'full application fee returned once sale settles against waiting external refund');
  const pur = env.DB.sql.prepare('SELECT status, refunded_cents FROM purchases WHERE payment_intent = ?').get(pi);
  assert.deepEqual({ ...pur }, { status: 'refunded', refunded_cents: 1000 });
});

// ---- [P1-2] openSeller same-day idempotency key after resetSeller ------------------------------------------------------

test('[P1-2] resetSeller increments durable _seller_reset_seq so re-opening same country same UTC day uses a fresh idempotency key', async () => {
  const env = await shop({ seller: false });
  let n = 0;
  const opens = (c) => {
    if (c.path === '/v2/core/accounts') return { id: `acct_seq${++n}` };
    if (c.path === '/v2/core/account_links') return { url: `https://connect.stripe.test/${c.params.account}` };
    if (c.method === 'GET' && c.path.startsWith('/v2/core/accounts/')) return { id: c.path.split('/').pop(), closed: true, configuration: { merchant: { capabilities: { card_payments: { status: 'inactive' } } } }, requirements: { entries: [] } };
    return undefined;
  };

  const keys = [];
  await withStripe(opens, async (calls) => {
    await Sl.openSeller(env, userRow(env), { country: 'US', agree: true }, SITES);
    keys.push(calls.filter((c) => c.path === '/v2/core/accounts').at(-1).key);
    assert.equal(userRow(env).stripe_account, 'acct_seq1');

    // Reset (0 sales) -> sequence becomes 1 -> re-open US same day -> fresh key
    await Sl.resetSeller(env, userRow(env));
    assert.equal(userRow(env).stripe_account, null);
    assert.equal(env.DB.sql.prepare("SELECT value FROM settings WHERE key = '_seller_reset_seq:u_maker'").get()?.value, '1');

    await Sl.openSeller(env, userRow(env), { country: 'US', agree: true }, SITES);
    keys.push(calls.filter((c) => c.path === '/v2/core/accounts').at(-1).key);
    assert.equal(userRow(env).stripe_account, 'acct_seq2');

    // Even after a sale on a closed account, reset increments sequence to 2 -> fresh key
    await recordPurchase(env, S, {
      userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'Game One',
      priceCents: 500, currency: 'usd', provider: 'stripe', providerRef: 'cs_closed', paymentIntent: 'pi_closed', stripeAccount: 'acct_seq2',
    });
    await Sl.resetSeller(env, userRow(env));
    assert.equal(env.DB.sql.prepare("SELECT value FROM settings WHERE key = '_seller_reset_seq:u_maker'").get()?.value, '2');

    await Sl.openSeller(env, userRow(env), { country: 'US', agree: true }, SITES);
    keys.push(calls.filter((c) => c.path === '/v2/core/accounts').at(-1).key);
    assert.equal(userRow(env).stripe_account, 'acct_seq3');
  });

  assert.equal(new Set(keys).size, 3, `expected 3 distinct keys, got ${JSON.stringify(keys)}`);
  assert.match(keys[0], /^seller:u_maker:[0-9a-f]{24}:\d+$/);
  assert.match(keys[1], /^seller:u_maker:[0-9a-f]{24}:\d+:r1$/);
  assert.match(keys[2], /^seller:u_maker:[0-9a-f]{24}:\d+:r2$/);
  // getSettings still skips internal '_' keys
  const settings = await getSettings(env, true);
  assert.equal(settings.usd_prices_confirmed, true);
});

// ---- [P1-3] resetSeller & sellerView.can_reset in-flight checkout guard ------------------------------------------------

test('[P1-3] can_reset and resetSeller block while an open order or unexpired checkout_session exists, then allow once expired', async () => {
  const env = await shop();
  const activeAccount = () => ({ id: ACCT, closed: false, configuration: { merchant: { capabilities: { card_payments: { status: 'active' } } } }, requirements: { entries: [] } });

  // Initially 0 sales and 0 open checkouts -> can_reset is true
  assert.equal((await Sl.sellerView(env, S, 'u_maker')).can_reset, true);

  // Open a checkout on ACCT (creates open order + checkout_sessions row)
  const buyerCall = await mountApi(env, 'u_buyer', { site: 'play' });
  let ordId;
  await withStripe(
    (c) => (c.path === '/v1/checkout/sessions' && c.method === 'POST'
      ? { id: `cs_${c.params['metadata[order_id]']}`, url: 'https://checkout.stripe.test/open' }
      : activeAccount()),
    async (calls) => {
      const r = await buyerCall('POST', '/games/g1/buy', { consent: true });
      assert.equal(r.status, 200);
      ordId = calls[0].params['metadata[order_id]'];

      // While open: can_reset is false and resetSeller fails with 409 seller_checkout_open (no vendor name)
      assert.equal((await Sl.sellerView(env, S, 'u_maker')).can_reset, false);
      await assert.rejects(
        Sl.resetSeller(env, userRow(env)),
        (e) => e.status === 409 && e.code === 'seller_checkout_open' && !/stripe/i.test(e.message),
      );
      assert.equal(userRow(env).stripe_account, ACCT, 'selling account stays linked while checkout is in flight');

      // Once order expires, can_reset flips back to true and reset succeeds
      env.DB.sql.prepare("UPDATE orders SET status = 'expired' WHERE id = ?").run(ordId);
      assert.equal((await Sl.sellerView(env, S, 'u_maker')).can_reset, true);
    },
  );

  // Also test standalone unexpired checkout_sessions row (no matching order row)
  env.DB.sql.prepare(
    "INSERT INTO checkout_sessions (id, stripe_account, user_id, kind, created_at, order_id, currency) VALUES ('cs_orphan', ?, 'u_buyer', 'game', ?, 'ord_missing', 'usd')",
  ).run(ACCT, Date.now());
  assert.equal((await Sl.sellerView(env, S, 'u_maker')).can_reset, false);
  await withStripe(activeAccount, async () => {
    await assert.rejects(Sl.resetSeller(env, userRow(env)), (e) => e.status === 409 && e.code === 'seller_checkout_open');
  });

  // Once the standalone checkout_sessions row is >24h old (expired), reset succeeds cleanly
  env.DB.sql.prepare("UPDATE checkout_sessions SET created_at = ? WHERE id = 'cs_orphan'").run(Date.now() - 25 * 3600_000);
  assert.equal((await Sl.sellerView(env, S, 'u_maker')).can_reset, true);
  await Sl.resetSeller(env, userRow(env));
  assert.equal(userRow(env).stripe_account, null);
});

// ---- [P2-1] Sandbox entry gate allows POST /api/v1/stripe/webhook ------------------------------------------------------

test('[P2-1] Sandbox entry gate allows POST /api/v1/stripe/webhook through to Stripe HMAC verification', async () => {
  globalThis.__HC_STAGE__ = 'sandbox';
  const env = await shop({
    ...SECRETS,
    PUBLIC_ORIGIN: 'https://sandbox.hearthcade.com',
    CREATOR_ORIGIN: 'https://creator-sandbox.hearthcade.com',
    ADMIN_ORIGIN: 'https://admin-sandbox.hearthcade.com',
    SANDBOX_CONTROL_TOKEN: 'ctrl-token-1234567890',
    PAYTEST_KEY: 'paytest-key-1234567890',
  });

  const postRes = await worker.fetch(
    new Request('https://sandbox.hearthcade.com/api/v1/stripe/webhook', { method: 'POST', body: '{}' }),
    env,
    CTX,
  );
  assert.equal(postRes.status, 400, 'POST /api/v1/stripe/webhook reaches HMAC verification (400, not 403)');

  const getRes = await worker.fetch(
    new Request('https://sandbox.hearthcade.com/api/v1/stripe/webhook', { method: 'GET' }),
    env,
    CTX,
  );
  assert.equal(getRes.status, 403, 'GET /api/v1/stripe/webhook remains blocked by entry gate');
});

// ---- [P2-2] Partial-refund rounding & proration across admin, earnings, sellers, skills --------------------------------

test('[P2-2] $4.99 sale with $2.49 partial refund reconciles cleanly (gross=250, fees=25, net=225) across every endpoint', async () => {
  const env = await shop();
  env.DB.sql.prepare("UPDATE users SET creator = 1, creator_plan = 'lifetime' WHERE id = 'u_maker'").run();
  // $4.99 game sale (fee=50, net=449) with $2.49 partial refund -> kept=250, rounded fee=25, net=225
  await recordPurchase(env, S, {
    userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'Game One',
    priceCents: 499, feeCents: 50, currency: 'usd', provider: 'stripe', providerRef: 'cs_p1', paymentIntent: 'pi_p1', stripeAccount: ACCT,
  });
  env.DB.sql.prepare("UPDATE purchases SET refunded_cents = 249 WHERE payment_intent = 'pi_p1'").run();

  // $4.99 skill sale (fee=50, net=449) with $2.49 partial refund -> kept=250, rounded fee=25, net=225
  await recordPurchase(env, S, {
    userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'Game One', item: 'skill',
    priceCents: 499, feeCents: 50, currency: 'usd', provider: 'stripe', providerRef: 'cs_sk1', paymentIntent: 'pi_sk1', stripeAccount: ACCT,
  });
  env.DB.sql.prepare("UPDATE skill_purchases SET refunded_cents = 249 WHERE payment_intent = 'pi_sk1'").run();

  // 1) Contract formatSaleBreakdown (including exact .5/.5 tie)
  const bd = formatSaleBreakdown({ price_cents: 499, refunded_cents: 249, fee_cents: 50, net_cents: 449, status: 'paid' });
  assert.deepEqual([bd.feeCents, bd.netCents, bd.feeCents + bd.netCents], [25, 225, 250]);
  const tie = formatSaleBreakdown({ price_cents: 2, refunded_cents: 1, fee_cents: 1, net_cents: 1, status: 'paid' });
  assert.deepEqual([tie.feeCents, tie.netCents, tie.feeCents + tie.netCents], [1, 0, 1]);

  // 2) Creator earnings summary (both full & summaryOnly)
  const full = await getEarningsSummary(env, userRow(env), false);
  assert.deepEqual([full.game_sales.gross, full.game_sales.fees, full.game_sales.net], [250, 25, 225]);
  assert.deepEqual([full.skill_sales.gross, full.skill_sales.fees, full.skill_sales.net], [250, 25, 225]);
  assert.deepEqual([full.by_game[0].gross, full.by_game[0].fees, full.by_game[0].net], [250, 25, 225]);
  assert.deepEqual([full.by_skill[0].gross, full.by_skill[0].fees, full.by_skill[0].net], [250, 25, 225]);
  assert.deepEqual([full.summary.total_gross_cents, full.summary.total_fees_cents, full.summary.total_net_cents], [500, 50, 450]);

  const sumOnly = await getEarningsSummary(env, userRow(env), true);
  assert.deepEqual([sumOnly.summary.total_gross_cents, sumOnly.summary.total_fees_cents, sumOnly.summary.total_net_cents], [500, 50, 450]);

  // 3) Creator paginated by-game, by-skill, and project revenue routes
  const creatorCall = await mountApi(env, 'u_maker', { site: 'creator' });
  const bg = await creatorCall('GET', '/console/earnings/by-game');
  assert.equal(bg.status, 200);
  assert.deepEqual([bg.body.by_game[0].gross, bg.body.by_game[0].fees, bg.body.by_game[0].net], [250, 25, 225]);
  const bs = await creatorCall('GET', '/console/earnings/by-skill');
  assert.equal(bs.status, 200);
  assert.deepEqual([bs.body.by_skill[0].gross, bs.body.by_skill[0].fees, bs.body.by_skill[0].net], [250, 25, 225]);

  const g1 = env.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get();
  const rev = await getProjectRevenue(env, userRow(env), g1, SITES.creator, { by: 'day', days: 7 });
  assert.deepEqual([rev.game.gross, rev.game.fees, rev.game.net], [250, 25, 225]);
  assert.deepEqual([rev.skill.gross, rev.skill.fees, rev.skill.net], [250, 25, 225]);
  assert.deepEqual([rev.summary.all_time.gross, rev.summary.all_time.fees, rev.summary.all_time.net], [500, 50, 450]);

  // 4) Admin games, admin overview, and admin sellers list
  const adminCall = await mountApi(env, 'u_admin', { site: 'admin' });
  const admGames = await adminCall('GET', '/admin/games');
  assert.equal(admGames.status, 200);
  const admG1 = admGames.body.games.find((x) => x.id === 'g1');
  assert.deepEqual([admG1.fees, admG1.net], [25, 225], 'GET /api/admin/games prorates partially refunded sales');

  const admOv = await adminCall('GET', '/admin/overview');
  assert.equal(admOv.status, 200);
  assert.deepEqual([admOv.body.sales.gross, admOv.body.sales.fees, admOv.body.sales.net], [250, 25, 225]);
  assert.deepEqual([admOv.body.skill_sales.gross, admOv.body.skill_sales.fees, admOv.body.skill_sales.net], [250, 25, 225]);

  const sellers = await Sl.sellerList(env, { limit: 20, offset: 0 });
  const maker = sellers.sellers.find((x) => x.user_id === 'u_maker');
  assert.deepEqual([maker.gross_cents, maker.fee_cents], [500, 50], 'sellerList sums rounded game + skill gross & fees');

  // 5) LEFT JOIN with 0 skill purchases produces clean 0s (not NULL)
  env.DB.sql.prepare("UPDATE projects SET open_implementation = 1 WHERE id = 'g2'").run();
  const bs2 = await creatorCall('GET', '/console/earnings/by-skill');
  const g2Row = bs2.body.by_skill.find((x) => x.id === 'g2');
  assert.deepEqual([g2Row.n, g2Row.gross, g2Row.fees, g2Row.net], [0, 0, 0, 0]);
});

// ---- [P2-3] Sandbox CF Access SSO handoff peek/redeem + earnings mfa_ready ---------------------------------------------

test('[P2-3] Sandbox CF Access SSO fallback does not block handoff peek/redeem and satisfies earnings mfa_ready', async () => {
  globalThis.__HC_STAGE__ = 'sandbox';
  resetCfAccessJwksCache();
  const env = await shop({
    PUBLIC_ORIGIN: 'https://sandbox.hearthcade.com',
    CREATOR_ORIGIN: 'https://creator-sandbox.hearthcade.com',
    ADMIN_ORIGIN: 'https://admin-sandbox.hearthcade.com',
    SANDBOX_CONTROL_TOKEN: 'ctrl-token-1234567890',
    CF_ACCESS_TEAM_DOMAIN: 'proud-meadow-e01c.cloudflareaccess.com',
    CF_ACCESS_AUD: 'aud-test-1234',
    SANDBOX_ADMIN_EMAILS: 'sso-admin@example.com',
  });

  // Pre-existing allowlisted admin WITHOUT totp_enabled_at or passkeys, with creator license
  const t = Date.now();
  env.DB.sql.prepare(
    "INSERT INTO users (id, email, name, pw_hash, role, status, creator, creator_plan, created_at) VALUES ('u_sso_adm', 'sso-admin@example.com', 'SSO Admin', '', 'admin', 'active', 1, 'lifetime', ?)",
  ).run(t);
  // Explicit test user signed in on sandbox.hearthcade.com carrying a handoff to creator-sandbox
  const testTok = 'sbx_test_user_tok_0123456789abcdef';
  const testLoginId = await sha256(testTok);
  env.DB.sql.prepare("UPDATE users SET creator = 1, creator_plan = 'lifetime' WHERE id = 'u_buyer'").run();
  env.DB.sql.prepare(
    "INSERT INTO sessions (id, user_id, created_at, expires_at, confirmed_at, method, site) VALUES (?, 'u_buyer', ?, ?, ?, 'email', 'app')",
  ).run(testLoginId, t, t + 3600_000, t);

  // Build real RS256 Access JWT and stub JWKS fetch
  const kp = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const pubJwk = { ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid: 'k-sbx', use: 'sig', alg: 'RS256' };
  const b64u = (buf) => Buffer.from(buf).toString('base64url');
  const h = b64u(JSON.stringify({ alg: 'RS256', kid: 'k-sbx', typ: 'JWT' }));
  const nowSec = Math.floor(Date.now() / 1000);
  const p = b64u(JSON.stringify({ iss: 'https://proud-meadow-e01c.cloudflareaccess.com', aud: ['aud-test-1234'], exp: nowSec + 300, iat: nowSec, email: 'sso-admin@example.com' }));
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', kp.privateKey, new TextEncoder().encode(`${h}.${p}`)));
  const accessJwt = `${h}.${p}.${b64u(sig)}`;

  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/cdn-cgi/access/certs')) {
      return new Response(JSON.stringify({ keys: [pubJwk] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return realFetch(url, init);
  };

  try {
    const code = await issueHandoff(env, 'u_buyer', testLoginId, 'creator');

    // 1) SSO fallback only (no __Host-gcp_session on creator-sandbox): peek returns carried account & does NOT burn code
    const peekRes = await worker.fetch(
      new Request('https://creator-sandbox.hearthcade.com/api/auth/handoff/peek', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': accessJwt, origin: 'https://creator-sandbox.hearthcade.com' },
        body: JSON.stringify({ code }),
      }),
      env,
      CTX,
    );
    assert.equal(peekRes.status, 200);
    const peekBody = await peekRes.json();
    assert.equal(peekBody.signed_in, false);
    assert.equal(peekBody.account?.name, 'Buyer');

    // 2) SSO fallback only: redeem carries the explicit test user and emits __Host-gcp_session
    const redeemRes = await worker.fetch(
      new Request('https://creator-sandbox.hearthcade.com/api/auth/handoff/redeem', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': accessJwt, origin: 'https://creator-sandbox.hearthcade.com' },
        body: JSON.stringify({ code }),
      }),
      env,
      CTX,
    );
    assert.equal(redeemRes.status, 200);
    const redeemBody = await redeemRes.json();
    assert.deepEqual(redeemBody, { ok: true, signed_in: true, carried: true });
    const setCookie = redeemRes.headers.get('set-cookie') || '';
    assert.match(setCookie, /^__Host-gcp_session=/);
    const carriedCookie = setCookie.split(';')[0];

    // 3) Explicit __Host-gcp_session cookie on creator-sandbox STILL blocks & burns a new handoff code
    const code2 = await issueHandoff(env, 'u_buyer', testLoginId, 'creator');
    const blockedPeek = await worker.fetch(
      new Request('https://creator-sandbox.hearthcade.com/api/auth/handoff/peek', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': accessJwt, cookie: carriedCookie, origin: 'https://creator-sandbox.hearthcade.com' },
        body: JSON.stringify({ code: code2 }),
      }),
      env,
      CTX,
    );
    assert.deepEqual(await blockedPeek.json(), { ok: true, signed_in: true, account: null });
    assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM sign_in_handoffs').get().n, 0, 'explicit session burned the handoff code');

    // 4) GET /api/console/earnings: SSO admin without TOTP/passkeys gets mfa_ready: true
    const ssoEarn = await worker.fetch(
      new Request('https://creator-sandbox.hearthcade.com/api/console/earnings?summary=1', {
        headers: { 'cf-access-jwt-assertion': accessJwt },
      }),
      env,
      CTX,
    );
    assert.equal(ssoEarn.status, 200);
    assert.equal((await ssoEarn.json()).mfa_ready, true, 'Sandbox CF Access SSO admin gets mfa_ready: true without TOTP');

    // 5) Explicit cookie user without TOTP/passkeys still gets mfa_ready: false even when CF Access JWT is present
    const cookieEarn = await worker.fetch(
      new Request('https://creator-sandbox.hearthcade.com/api/console/earnings?summary=1', {
        headers: { 'cf-access-jwt-assertion': accessJwt, cookie: carriedCookie },
      }),
      env,
      CTX,
    );
    assert.equal(cookieEarn.status, 200);
    assert.equal((await cookieEarn.json()).mfa_ready, false, 'non-SSO cookie user without TOTP still sees mfa_ready: false');
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ---- [P2-5] & [P2-8] orderStatusKey & Creator Orders -------------------------------------------------------------------

test('[P2-5/P2-8] orderStatusKey handles normal pending/failed refunds and open disputes in orders API and CSV', async () => {
  // Pure contract matrix
  assert.equal(orderStatusKey({ status: 'paid', refund_status: 'pending' }), 'refund_pending');
  assert.equal(orderStatusKey({ status: 'paid', refund_status: 'failed' }), 'refund_failed');
  assert.equal(orderStatusKey({ status: 'refunded', refund_status: 'pending' }), 'refund_pending');
  assert.equal(orderStatusKey({ status: 'refunded', refund_status: 'failed' }), 'refund_failed');
  assert.equal(orderStatusKey({ status: 'paid', dispute_open_at: 1700000000000 }), 'disputed');
  assert.equal(orderStatusKey({ status: 'paid', dispute_open_at: 1700000000000, refund_status: 'failed' }), 'disputed');
  assert.equal(orderStatusKey({ status: 'paid', dispute_open_at: 1700000000000, refunded_cents: 100 }), 'disputed');
  assert.equal(orderStatusKey({ status: 'paid', refunded_cents: 100 }), 'partly_refunded');
  assert.equal(orderStatusKey({ status: 'refunded', duplicate: 1 }), 'duplicate_refunded');
  assert.equal(orderStatusKey({ status: 'paid' }), 'paid');

  // End-to-end through getOrdersPage & streamOrdersCsv
  const env = await shop();
  await recordPurchase(env, S, {
    userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'Game One',
    priceCents: 499, currency: 'usd', provider: 'stripe', providerRef: 'cs_disp', paymentIntent: 'pi_disp', stripeAccount: ACCT,
  });
  await recordPurchase(env, S, {
    userId: 'u_friend', projectId: 'g2', ownerId: 'u_maker', title: 'Game Two',
    priceCents: 999, currency: 'usd', provider: 'stripe', providerRef: 'cs_pend', paymentIntent: 'pi_pend', stripeAccount: ACCT,
  });
  const pDisp = env.DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_disp'").get();
  const pPend = env.DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_pend'").get();
  env.DB.sql.prepare("UPDATE purchases SET dispute_open_at = 1798444631733, dispute_ref = 'dp_1' WHERE id = ?").run(pDisp.id);
  // Real pending refund path via requestRefund -> purchases.status stays 'paid', refund_requests.stripe_refund_status = 'pending'
  await requestRefund(env, S, 'u_friend', pPend.id, '', {
    async refund() { return { id: 're_pend_1', status: 'pending', amount: 999, currency: 'usd' }; },
  });

  const page = await getOrdersPage(env, 'u_maker', null, 10, 0);
  const byId = new Map(page.orders.map((o) => [o.id, o]));
  assert.equal(byId.get(pDisp.id).status_key, 'disputed');
  assert.equal(byId.get(pPend.id).status_key, 'refund_pending');

  const csv = await new Response(streamOrdersCsv(env, 'u_maker', null)).text();
  assert.match(csv, new RegExp(`${pDisp.id},.*,disputed,`));
  assert.match(csv, new RegExp(`${pPend.id},.*,refund_pending,`));

  // When the pending refund fails on Stripe, normal purchase stays 'paid' and surfaces 'refund_failed'
  await syncRefund(env, { id: 're_pend_1', status: 'failed', failure_reason: 'insufficient_funds', payment_intent: 'pi_pend', amount: 999 });
  const pageAfterFail = await getOrdersPage(env, 'u_maker', null, 10, 0);
  const byIdAfterFail = new Map(pageAfterFail.orders.map((o) => [o.id, o]));
  assert.equal(byIdAfterFail.get(pPend.id).status_key, 'refund_failed');
});

// ---- [P2-7] Paid creator license updates orders.status = 'paid' & paid_at ----------------------------------------------

test('[P2-7] paid creator license marks orders.status = paid with paid_at and buyer_country; duplicate does not mark order paid', async () => {
  const env = await shop({ seller: false, ...SECRETS });
  const call = await mountApi(env, 'u_maker');
  const session = (c) => (c.path === '/v1/checkout/sessions' && c.method === 'POST'
    ? { id: `cs_${c.params['metadata[order_id]']}`, url: 'https://checkout.stripe.test/lic' }
    : undefined);

  let o1;
  await withStripe(session, async (calls) => {
    const r = await call('POST', '/billing/license', { plan: 'term', declaration: { individual: true, country: 'US', truthful: true } });
    assert.equal(r.status, 200);
    o1 = env.DB.sql.prepare('SELECT * FROM orders WHERE id = ?').get(calls[0].params['metadata[order_id]']);
  });
  assert.equal(o1.status, 'open');
  assert.equal(o1.paid_at, null);

  // Fulfil license with NO buyer_country -> still transitions orders.status to 'paid' with paid_at set
  const paidLic = {
    id: o1.session_id, object: 'checkout.session', status: 'complete', payment_status: 'paid',
    payment_intent: 'pi_lic_1', amount_total: o1.amount_cents, currency: 'usd', client_reference_id: 'u_maker',
    customer_details: { address: { country: null } },
    metadata: { kind: 'creator_fee', user_id: 'u_maker', plan: 'term', order_id: o1.id },
  };
  await withStripe(() => undefined, async () => {
    const res = await postEvent(call, SECRETS.STRIPE_WEBHOOK_SECRET, { id: 'evt_lic_ok', type: 'checkout.session.completed', data: { object: paidLic } });
    assert.equal(res.status, 200);
  });

  const o1After = env.DB.sql.prepare('SELECT status, paid_at FROM orders WHERE id = ?').get(o1.id);
  assert.equal(o1After.status, 'paid');
  assert.ok(o1After.paid_at > 0, 'paid_at is recorded on the license order');

  // A duplicate term checkout while already licensed must NOT mark the duplicate order paid
  env.DB.sql.prepare(
    "INSERT INTO orders (id, user_id, kind, currency, list_cents, amount_cents, tax_cents, commission_bps, fee_policy, platform_cents, creator_cents, status, session_id, created_at) VALUES ('ord_dup_lic', 'u_maker', 'license', 'usd', 1000, 1000, 0, 10000, 'connect-1', 1000, 0, 'open', 'cs_dup_lic', ?)",
  ).run(Date.now());
  const dupLic = {
    id: 'cs_dup_lic', object: 'checkout.session', status: 'complete', payment_status: 'paid',
    payment_intent: 'pi_lic_dup', amount_total: 1000, currency: 'usd', client_reference_id: 'u_maker',
    customer_details: { address: { country: 'US' } },
    metadata: { kind: 'creator_fee', user_id: 'u_maker', plan: 'term', order_id: 'ord_dup_lic' },
  };
  await withStripe(
    (c) => (c.path === '/v1/refunds' && c.method === 'POST' ? { id: 're_dup_lic', object: 'refund', status: 'succeeded', amount: 1000, currency: 'usd', payment_intent: 'pi_lic_dup' } : undefined),
    async () => {
      const out = await applySession(env, dupLic, null);
      assert.equal(out, 'duplicate_refunded');
    },
  );
  assert.notEqual(env.DB.sql.prepare("SELECT status FROM orders WHERE id = 'ord_dup_lic'").get().status, 'paid');
});

// ---- [P2-6] Admin Stripe Dashboard deep-link (Stripe Sandbox account support) ------------------------------------------

test('[P2-6] stripeDashboardConnectUrl scopes to Stripe Sandbox account in test mode and never leaks to live mode', () => {
  assert.equal(
    stripeDashboardConnectUrl({ STRIPE_SECRET_KEY: 'sk_test_123', STRIPE_DASHBOARD_ACCOUNT_ID: 'acct_1UljjyFQN3vs6qOu' }),
    'https://dashboard.stripe.com/acct_1UljjyFQN3vs6qOu/test/connect/accounts',
  );
  assert.equal(
    stripeDashboardConnectUrl({ STRIPE_SECRET_KEY: 'sk_test_123' }),
    'https://dashboard.stripe.com/test/connect/accounts',
  );
  assert.equal(
    stripeDashboardConnectUrl({ STRIPE_SECRET_KEY: 'sk_test_123', STRIPE_DASHBOARD_ACCOUNT_ID: 'acct_bad/../../evil' }),
    'https://dashboard.stripe.com/test/connect/accounts',
  );
  assert.equal(
    stripeDashboardConnectUrl({ STRIPE_SECRET_KEY: 'sk_live_123', STRIPE_DASHBOARD_ACCOUNT_ID: 'acct_1UljjyFQN3vs6qOu' }),
    'https://dashboard.stripe.com/connect/accounts',
  );
});

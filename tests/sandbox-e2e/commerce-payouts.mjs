// Chain 5: Tier-1 Official Sandbox Commerce & Stripe Connect + USD Direct Charges E2E
// Covers: `/__sandbox/health` Stripe Connect + USD invariants (zero legacy provider keys),
// legacy webhook & payout routes returning 404, USD & individuals-only creator policy checks
// (`GET /api/license`, `POST /api/billing/license` individual_required, seller-account auth/license/MFA gates),
// Stripe Connect 3-endpoint webhook negative & signed matrix (`platform`, `connect`, `accounts`:
// `livemode:true` ignored, positive + duplicate idempotency, cross-endpoint mixups, unknown account),
// Stripe Test USD license checkout (`cs_test_*`), migrated `/t/env` auth-first `401` + USD report,
// and Cron money lane trigger via `POST /__sandbox/cron`.
import assert from 'node:assert/strict';
import {
  CRON_LANES,
  createHttpClient,
  createSuiteContext,
  signStripeWebhook,
  signUpSandboxUser,
} from './lib.mjs';

export const SUITE_NAME = 'commerce-payouts';

const ONE_MB_PLUS = 1024 * 1024 + 2048;

export const REMOVED_LEGACY_TIER_KEYS = Object.freeze(['wise', 'didit', 'taxbandits']);

export const REMOVED_LEGACY_ROUTES = Object.freeze([
  { method: 'POST', path: '/webhooks/wise', body: '{"event_type":"transfers#state-change"}' },
  { method: 'POST', path: '/webhooks/didit', body: '{"status":"Approved"}' },
  { method: 'POST', path: '/webhooks/taxbandits', body: '{"EventType":"W9_STATUS_CHANGE"}' },
  { method: 'GET', path: '/api/console/payout-requirements' },
  { method: 'POST', path: '/api/console/payouts', body: '{}' },
]);

/**
 * Validates the frozen Connect + USD `/__sandbox/health` payload contract.
 * Exported so unit tests can exercise both valid and invalid payloads directly.
 */
export function assertConnectSandboxHealth(body) {
  assert.ok(body && typeof body === 'object', 'health payload must be an object');
  assert.equal(body.stage, 'sandbox', `expected stage="sandbox", got ${JSON.stringify(body.stage)}`);
  assert.equal(body.currency, 'usd', `expected currency="usd", got ${JSON.stringify(body.currency)}`);
  assert.equal(
    body.payment_model,
    'stripe_connect_direct',
    `expected payment_model="stripe_connect_direct", got ${JSON.stringify(body.payment_model)}`,
  );
  assert.equal(body.send_email_bound, false, 'send_email must NOT be bound in sandbox');
  if ('ai_bound' in body) {
    assert.equal(body.ai_bound, true, 'AI must be bound behind hearthcade-sandbox AI Gateway');
    assert.equal(body.ai_gateway_id, 'hearthcade-sandbox', `expected ai_gateway_id="hearthcade-sandbox", got ${JSON.stringify(body.ai_gateway_id)}`);
    assert.equal(body.sandbox_real_ai_enabled, false, 'sandbox_real_ai_enabled must be false ($0.00 mock) during default E2E');
  }
  if ('browser_bound' in body) assert.equal(body.browser_bound, false, 'BROWSER must NOT be bound in sandbox');
  assert.equal(body.cf_api_token_set, false, 'CF_API_TOKEN must NOT be set in sandbox');
  assert.notEqual(body.tiers?.stripe, 'live', 'Stripe tier must never be live in sandbox');
  for (const forbidden of REMOVED_LEGACY_TIER_KEYS) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(body.tiers || {}, forbidden),
      false,
      `/__sandbox/health tiers must NOT contain legacy "${forbidden}" key`,
    );
    assert.equal(
      Object.prototype.hasOwnProperty.call(body, forbidden),
      false,
      `/__sandbox/health must NOT contain legacy "${forbidden}" key`,
    );
  }
  if (body.tiers?.stripe_webhooks !== undefined) {
    assert.equal(typeof body.tiers.stripe_webhooks, 'object', 'tiers.stripe_webhooks must be an object');
    for (const ep of ['platform', 'connect', 'accounts']) {
      assert.equal(
        typeof body.tiers.stripe_webhooks[ep],
        'boolean',
        `tiers.stripe_webhooks.${ep} must be boolean`,
      );
    }
  }
}

/**
 * Validates `GET /api/license` (and optional `GET /api/config` settings) for USD-only currency (never GBP).
 */
export function assertUsdLicenseResponse(licJson, rawText = '', configSettings = null) {
  assert.ok(licJson && typeof licJson === 'object', 'license response must be an object');
  if (licJson.currency !== undefined) {
    assert.equal(
      String(licJson.currency).toLowerCase(),
      'usd',
      `GET /api/license currency must be "usd", got ${JSON.stringify(licJson.currency)}`,
    );
  }
  assert.ok(!/\bgbp\b/i.test(rawText), `GET /api/license must never reference GBP: ${rawText.slice(0, 300)}`);
  assert.ok(Array.isArray(licJson.offers), `GET /api/license missing offers array: ${rawText.slice(0, 300)}`);
  for (const offer of licJson.offers) {
    assert.equal(typeof offer.cents, 'number', `license offer must price in USD cents: ${JSON.stringify(offer)}`);
    assert.equal(offer.pence, undefined, `license offer must never use pence: ${JSON.stringify(offer)}`);
    if (offer.currency !== undefined) {
      assert.equal(String(offer.currency).toLowerCase(), 'usd', `license offer currency must be usd: ${JSON.stringify(offer)}`);
    }
  }
  if (configSettings && typeof configSettings === 'object') {
    assert.equal(typeof configSettings.usd_prices_confirmed, 'boolean', 'config.settings.usd_prices_confirmed must be boolean');
    assert.equal(configSettings.gbp_prices_confirmed, undefined, 'config.settings must NOT expose gbp_prices_confirmed');
    for (const k of Object.keys(configSettings)) {
      assert.ok(!/_pence$/i.test(k) && !/^gbp_/i.test(k) && !/^payout_/i.test(k), `forbidden legacy GBP/payout setting key "${k}" in /api/config`);
    }
  }
}

export async function runCommercePayoutsSuite(shared) {
  const ctx = createSuiteContext({ ...shared, suiteName: SUITE_NAME });
  const { config, run, control, check } = ctx;
  const playClient = createHttpClient(config.play, {
    allowLocalhost: config.allowLocalhost,
    controlToken: config.controlToken,
  });

  let healthWebhooks = null;
  let buyer = null;

  // 1. Control health check & Stripe Connect + USD sandbox precondition assertions
  await check('Sandbox /__sandbox/health verifies sandbox stage, USD currency, stripe_connect_direct, and zero legacy keys', async () => {
    const unauth = await createHttpClient(config.play, {
      allowLocalhost: config.allowLocalhost,
      cfAccessClientId: config.cfAccessClientId,
      cfAccessClientSecret: config.cfAccessClientSecret,
    }).get('/__sandbox/health', { unauthenticated: true });
    assert.ok([401, 403].includes(unauth.status), `unauthenticated /__sandbox/health must be 401/403, got ${unauth.status}`);

    if (!control.hasToken()) {
      return { skip: true, reason: 'SANDBOX_CONTROL_TOKEN not set' };
    }
    const h = await control.health();
    assert.equal(h.status, 200, `/__sandbox/health failed (${h.status}): ${h.text.slice(0, 300)}`);
    assertConnectSandboxHealth(h.json);
    healthWebhooks = h.json?.tiers?.stripe_webhooks || null;
    return undefined;
  });

  // 2. Legacy removed webhook & payout routes MUST return 404
  await check('Legacy removed webhook and payout routes return 404', async () => {
    for (const route of REMOVED_LEGACY_ROUTES) {
      const r =
        route.method === 'GET'
          ? await playClient.get(route.path)
          : await playClient.post(route.path, route.body, {
              raw: true,
              headers: { 'content-type': 'application/json' },
            });
      assert.equal(
        r.status,
        404,
        `Removed legacy route ${route.method} ${route.path} MUST return 404, got ${r.status}: ${r.text.slice(0, 200)}`,
      );
    }
  });

  // 3. USD & Individuals-Only Creator Policy checks (license currency, individual_required, seller-account gates)
  await check('USD-only license & individuals-only creator policy (individual_required + seller-account gates)', async () => {
    // Unauthenticated gates on billing & seller-account endpoints
    const unauthLic = await playClient.get('/api/license');
    assert.equal(unauthLic.status, 401, `unauthenticated GET /api/license must return 401, got ${unauthLic.status}`);

    const unauthBuyLic = await playClient.post('/api/billing/license', { plan: 'term' });
    assert.equal(unauthBuyLic.status, 401, `unauthenticated POST /api/billing/license must return 401, got ${unauthBuyLic.status}`);

    const unauthPostSeller = await playClient.post('/api/billing/seller-account', { country: 'US', agree: true });
    assert.equal(
      unauthPostSeller.status,
      401,
      `unauthenticated POST /api/billing/seller-account must return 401, got ${unauthPostSeller.status}`,
    );

    // Connect serves seller status through GET /api/console/earnings and POST /api/billing/seller-account/refresh;
    // GET /api/billing/seller-account must NEVER succeed unauthenticated (401 if defined, 404/405 when absent).
    const unauthGetSeller = await playClient.get('/api/billing/seller-account');
    assert.ok(
      [401, 404, 405].includes(unauthGetSeller.status),
      `unauthenticated GET /api/billing/seller-account must return 401 (or 404/405 if unmapped), got ${unauthGetSeller.status}`,
    );

    const unauthRefresh = await playClient.post('/api/billing/seller-account/refresh', {});
    assert.equal(
      unauthRefresh.status,
      401,
      `unauthenticated POST /api/billing/seller-account/refresh must return 401, got ${unauthRefresh.status}`,
    );

    const unauthEarnings = await playClient.get('/api/console/earnings');
    assert.equal(
      unauthEarnings.status,
      401,
      `unauthenticated GET /api/console/earnings must return 401, got ${unauthEarnings.status}`,
    );

    // Public /api/config USD settings verification
    const cfg = await playClient.get('/api/config');
    assert.equal(cfg.status, 200, `GET /api/config failed (${cfg.status})`);

    // Sign up a run-scoped user (no license, no MFA) for policy & gate checks
    buyer = await signUpSandboxUser(ctx, 'buyer');

    // GET /api/license: verify USD currency & cents pricing (never GBP / pence)
    const lic = await buyer.client.get('/api/license', { withSandboxToken: true });
    assert.equal(lic.status, 200, `GET /api/license failed (${lic.status}): ${lic.text.slice(0, 300)}`);
    assertUsdLicenseResponse(lic.json, lic.text, cfg.json?.settings);

    // POST /api/billing/license with declaration.individual: false MUST be rejected (400 individual_required)
    const nonIndividual = await buyer.client.post(
      '/api/billing/license',
      {
        plan: 'term',
        declaration: { individual: false, country: 'US', truthful: true, unsupported_ack: true },
      },
      { withSandboxToken: true },
    );
    assert.equal(
      nonIndividual.status,
      400,
      `POST /api/billing/license with individual:false must return 400, got ${nonIndividual.status}: ${nonIndividual.text.slice(0, 300)}`,
    );
    assert.equal(
      nonIndividual.json?.code,
      'individual_required',
      `expected code="individual_required", got ${JSON.stringify(nonIndividual.json)}`,
    );

    // Signed-in non-licensed / non-MFA user MUST be gated before creating any Stripe Connect account
    const gatedSeller = await buyer.client.post(
      '/api/billing/seller-account',
      { country: 'US', agree: true },
      { withSandboxToken: true },
    );
    assert.equal(
      gatedSeller.status,
      403,
      `signed-in unconfirmed/non-licensed POST /api/billing/seller-account must return 403, got ${gatedSeller.status}: ${gatedSeller.text.slice(0, 300)}`,
    );
    assert.ok(
      ['mfa_setup_required', 'mfa_required', 'confirm_required', 'license_required'].includes(gatedSeller.json?.code),
      `unexpected seller-account gate code: ${JSON.stringify(gatedSeller.json)}`,
    );
    assert.equal(gatedSeller.json?.url, undefined, 'gated seller-account call must never return an onboarding URL');

    // Confirm zero stray Stripe account was created on this user (refresh short-circuits cleanly when stripe_account is null)
    const refreshAfterGate = await buyer.client.post('/api/billing/seller-account/refresh', {}, { withSandboxToken: true });
    assert.equal(refreshAfterGate.status, 200, `POST /api/billing/seller-account/refresh failed (${refreshAfterGate.status})`);
    assert.equal(refreshAfterGate.json?.ready, false);
    assert.equal(refreshAfterGate.json?.requirements_due, false);

    // Non-licensed user cannot access earnings when creator_fee_required is active
    const earningsRes = await buyer.client.get('/api/console/earnings', { withSandboxToken: true });
    if (cfg.json?.settings?.creator_fee_required !== false) {
      assert.equal(earningsRes.status, 403, `non-licensed GET /api/console/earnings expected 403, got ${earningsRes.status}`);
      assert.equal(earningsRes.json?.code, 'license_required');
    } else {
      assert.equal(earningsRes.status, 200);
      assert.equal(earningsRes.json?.currency, 'usd');
      assert.equal(earningsRes.json?.seller?.has_account, false);
    }
  });

  // 4. Stripe Connect webhook negative matrix (always runs: missing sig 400, bad sig 400, expired ts 400, >1MB 413)
  await check('Stripe webhook negative matrix: missing sig 400, bad sig 400, expired ts 400, >1MB 413', async () => {
    const samplePayload = JSON.stringify({
      id: `evt_sbx_neg_${run.id}`,
      object: 'event',
      type: 'payment_intent.created',
      livemode: false,
      created: Math.floor(Date.now() / 1000),
      data: { object: { id: `pi_neg_${run.id}` } },
    });

    const missing = await playClient.post('/webhooks/stripe', samplePayload, {
      raw: true,
      headers: { 'content-type': 'application/json' },
    });
    assert.equal(missing.status, 400, `Stripe missing sig should return 400, got ${missing.status}`);

    const badSig = await playClient.post('/webhooks/stripe', samplePayload, {
      raw: true,
      headers: {
        'content-type': 'application/json',
        'stripe-signature': `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}`,
      },
    });
    assert.equal(badSig.status, 400, `Stripe bad sig should return 400, got ${badSig.status}`);

    const expired = await playClient.post('/webhooks/stripe', samplePayload, {
      raw: true,
      headers: {
        'content-type': 'application/json',
        'stripe-signature': signStripeWebhook(samplePayload, 'whsec_wrong_or_expired', 1_000_000_000),
      },
    });
    assert.equal(expired.status, 400, `Stripe expired ts should return 400, got ${expired.status}`);

    const oversized = await playClient.post('/webhooks/stripe', 'x'.repeat(ONE_MB_PLUS), {
      raw: true,
      headers: { 'content-type': 'application/json', 'stripe-signature': 't=1,v1=0' },
    });
    assert.equal(oversized.status, 413, `Stripe >1MB webhook must return 413, got ${oversized.status}`);
    assert.equal(oversized.json?.code, 'too_large');
  });

  // 5. Stripe Connect 3-endpoint signed webhook matrix (`platform`, `connect`, `accounts`)
  await check('Stripe Connect 3-endpoint signed webhook matrix: livemode, duplicate, and cross-endpoint isolation', async () => {
    const localSecrets = {
      platform: config.stripeWebhookSecret,
      connect: config.stripeConnectWebhookSecret,
      accounts: config.stripeAccountsWebhookSecret,
    };
    const canSign = (endpoint) =>
      Boolean(localSecrets[endpoint]) ||
      (Boolean(config.paytestKey) && healthWebhooks?.[endpoint] !== false);

    if (!canSign('platform') && !canSign('connect') && !canSign('accounts')) {
      return {
        skip: true,
        reason: 'Set STRIPE_WEBHOOK_SECRET / STRIPE_CONNECT_WEBHOOK_SECRET / STRIPE_ACCOUNTS_WEBHOOK_SECRET or PAYTEST_KEY for signed Stripe webhook verification',
      };
    }

    const sendSigned = async (eventObj, endpoint) => {
      const localSecret = localSecrets[endpoint];
      if (localSecret) {
        const raw = JSON.stringify(eventObj);
        const res = await playClient.post('/webhooks/stripe', raw, {
          raw: true,
          headers: {
            'content-type': 'application/json',
            'stripe-signature': signStripeWebhook(raw, localSecret),
          },
        });
        return { status: res.status, json: res.json, text: res.text };
      }
      const res = await playClient.post(
        '/t/event',
        { event: eventObj, endpoint },
        { headers: { 'x-paytest-key': config.paytestKey } },
      );
      return {
        status: res.json?.status ?? res.status,
        json: res.json?.json ?? res.json,
        text: res.text,
      };
    };

    const nowSec = Math.floor(Date.now() / 1000);

    // (a) Platform endpoint (`STRIPE_WEBHOOK_SECRET`)
    if (canSign('platform')) {
      // livemode: true MUST be ignored on sandbox
      const liveRes = await sendSigned(
        {
          id: `evt_sbx_livemode_${run.id}`,
          object: 'event',
          type: 'checkout.session.completed',
          livemode: true,
          created: nowSec,
          data: { object: { id: `cs_live_${run.id}` } },
        },
        'platform',
      );
      assert.equal(liveRes.status, 200, `platform livemode:true expected 200 ignored, got ${liveRes.status}`);
      assert.equal(liveRes.json?.ignored, 'mode', `livemode:true must return ignored:'mode', got ${JSON.stringify(liveRes.json)}`);

      // Positive platform test event (livemode: false)
      const okEvent = {
        id: `evt_sbx_e2e_${run.id}`,
        object: 'event',
        type: 'payment_intent.created',
        livemode: false,
        created: nowSec,
        data: { object: { id: `pi_sbx_${run.id}`, currency: 'usd', metadata: { run: run.id } } },
      };
      const first = await sendSigned(okEvent, 'platform');
      assert.equal(first.status, 200, `positive platform webhook failed (${first.status}): ${JSON.stringify(first.json)}`);
      assert.equal(first.json?.received, true);
      assert.notEqual(first.json?.duplicate, true, 'first delivery must not be duplicate');
      assert.equal(first.json?.ignored, undefined, `positive platform event unexpectedly ignored: ${JSON.stringify(first.json)}`);

      // Duplicate replay of exact same event.id is idempotent
      const second = await sendSigned(okEvent, 'platform');
      assert.equal(second.status, 200, `duplicate platform webhook failed (${second.status})`);
      assert.equal(second.json?.received, true);
      assert.equal(second.json?.duplicate, true, `second delivery must return duplicate:true, got ${JSON.stringify(second.json)}`);

      // Cross-endpoint mixup: platform secret on a connected-account event -> ignored: 'endpoint'
      const mixPlatOnConn = await sendSigned(
        {
          id: `evt_sbx_mix_plat_conn_${run.id}`,
          object: 'event',
          account: 'acct_1SbxTestConnect01',
          type: 'payment_intent.created',
          livemode: false,
          created: nowSec,
          data: { object: { id: `pi_mix1_${run.id}` } },
        },
        'platform',
      );
      assert.equal(mixPlatOnConn.status, 200, `platform-on-connect mixup expected 200, got ${mixPlatOnConn.status}`);
      assert.equal(mixPlatOnConn.json?.received, true);
      assert.equal(
        mixPlatOnConn.json?.ignored,
        'endpoint',
        `platform secret on event.account must return ignored:'endpoint', got ${JSON.stringify(mixPlatOnConn.json)}`,
      );

      // Cross-endpoint mixup: platform secret on an Accounts v2 thin event -> ignored: 'endpoint'
      const mixPlatOnV2 = await sendSigned(
        {
          id: `evt_sbx_mix_plat_v2_${run.id}`,
          object: 'v2.core.event',
          type: 'v2.core.account.updated',
          livemode: false,
          created: new Date().toISOString(),
          related_object: { id: 'acct_1SbxTestAcct001', type: 'v2.core.account' },
        },
        'platform',
      );
      assert.equal(mixPlatOnV2.status, 200);
      assert.equal(
        mixPlatOnV2.json?.ignored,
        'endpoint',
        `platform secret on v2.core.account event must return ignored:'endpoint', got ${JSON.stringify(mixPlatOnV2.json)}`,
      );
    }

    // (b) Connected-accounts endpoint (`STRIPE_CONNECT_WEBHOOK_SECRET`)
    if (canSign('connect')) {
      // Cross-endpoint mixup: connect secret on platform event (no event.account) -> ignored: 'endpoint'
      const mixConnOnPlat = await sendSigned(
        {
          id: `evt_sbx_mix_conn_plat_${run.id}`,
          object: 'event',
          type: 'payment_intent.created',
          livemode: false,
          created: nowSec,
          data: { object: { id: `pi_mix2_${run.id}` } },
        },
        'connect',
      );
      assert.equal(mixConnOnPlat.status, 200, `connect-on-platform mixup expected 200, got ${mixConnOnPlat.status}`);
      assert.equal(mixConnOnPlat.json?.received, true);
      assert.equal(
        mixConnOnPlat.json?.ignored,
        'endpoint',
        `connect secret on platform event must return ignored:'endpoint', got ${JSON.stringify(mixConnOnPlat.json)}`,
      );

      // Unknown connected account must be safely ignored ('account')
      const unknownConn = await sendSigned(
        {
          id: `evt_sbx_conn_unknown_${run.id}`,
          object: 'event',
          account: 'acct_1SbxUnknown00001',
          type: 'payment_intent.created',
          livemode: false,
          created: nowSec,
          data: { object: { id: `pi_conn_unk_${run.id}` } },
        },
        'connect',
      );
      assert.equal(unknownConn.status, 200);
      assert.equal(unknownConn.json?.received, true);
      assert.equal(
        unknownConn.json?.ignored,
        'account',
        `unknown connected account must return ignored:'account', got ${JSON.stringify(unknownConn.json)}`,
      );
    }

    // (c) Accounts v2 thin-events endpoint (`STRIPE_ACCOUNTS_WEBHOOK_SECRET`)
    if (canSign('accounts')) {
      // Cross-endpoint mixup: accounts secret on snapshot event -> ignored: 'endpoint'
      const mixAcctOnSnap = await sendSigned(
        {
          id: `evt_sbx_mix_acct_snap_${run.id}`,
          object: 'event',
          type: 'payment_intent.created',
          livemode: false,
          created: nowSec,
          data: { object: { id: `pi_mix3_${run.id}` } },
        },
        'accounts',
      );
      assert.equal(mixAcctOnSnap.status, 200, `accounts-on-snapshot mixup expected 200, got ${mixAcctOnSnap.status}`);
      assert.equal(mixAcctOnSnap.json?.received, true);
      assert.equal(
        mixAcctOnSnap.json?.ignored,
        'endpoint',
        `accounts secret on snapshot event must return ignored:'endpoint', got ${JSON.stringify(mixAcctOnSnap.json)}`,
      );

      // Unknown Accounts v2 account -> ignored: 'account' without failing
      const unknownV2 = await sendSigned(
        {
          id: `evt_sbx_acct_unknown_${run.id}`,
          object: 'v2.core.event',
          type: 'v2.core.account.updated',
          livemode: false,
          created: new Date().toISOString(),
          related_object: { id: 'acct_1SbxUnknown00002', type: 'v2.core.account' },
        },
        'accounts',
      );
      assert.equal(unknownV2.status, 200);
      assert.equal(unknownV2.json?.received, true);
      assert.equal(
        unknownV2.json?.ignored,
        'account',
        `unknown v2.core.account must return ignored:'account', got ${JSON.stringify(unknownV2.json)}`,
      );
    }

    return undefined;
  });

  // 6. Stripe Test USD License Checkout session creation check
  await check('Stripe Test USD License Checkout session creation (cs_test_* in USD)', async () => {
    if (!buyer) buyer = await signUpSandboxUser(ctx, 'buyer');
    const lic = await buyer.client.get('/api/license', { withSandboxToken: true });
    assert.equal(lic.status, 200, `GET /api/license failed (${lic.status})`);
    if (!lic.json?.payments) {
      return { skip: true, reason: 'Stripe payments not enabled on this sandbox' };
    }
    const checkoutRes = await buyer.client.post(
      '/api/billing/license',
      {
        plan: 'term',
        declaration: { individual: true, country: 'US', truthful: true, unsupported_ack: true },
      },
      { withSandboxToken: true },
    );
    assert.equal(
      checkoutRes.status,
      200,
      `Stripe Test USD license checkout failed (${checkoutRes.status}): ${checkoutRes.text.slice(0, 300)}`,
    );
    if (checkoutRes.json?.url) {
      assert.match(checkoutRes.json.url, /^https:\/\/checkout\.stripe\.com\//, `unexpected Checkout URL: ${checkoutRes.json.url}`);
      const sidSource = String(checkoutRes.json.session_id || checkoutRes.json.url);
      assert.ok(sidSource.includes('cs_test_'), 'Stripe Checkout session must be test mode (cs_test_*)');
      if (checkoutRes.json?.currency !== undefined) {
        assert.equal(String(checkoutRes.json.currency).toLowerCase(), 'usd', `checkout currency must be usd, got ${checkoutRes.json.currency}`);
      }
      // When PAYTEST_KEY is available, also read back the real Checkout Session from Stripe Test API to confirm currency === 'usd'
      const sidMatch = sidSource.match(/\b(cs_test_[A-Za-z0-9_]+)/);
      if (config.paytestKey && sidMatch) {
        const cs = await playClient.get(`/t/stripe/checkout/sessions/${encodeURIComponent(sidMatch[1])}`, {
          headers: { 'x-paytest-key': config.paytestKey },
        });
        if (cs.status === 200 && cs.json?.id) {
          assert.equal(String(cs.json.currency || '').toLowerCase(), 'usd', `Stripe Checkout Session must be USD, got ${cs.json.currency}`);
          assert.equal(cs.json.livemode, false, 'Stripe Checkout Session must be livemode=false');
        }
      }
    } else {
      assert.equal(checkoutRes.json?.ok, true, `unexpected zero-price license response: ${checkoutRes.text}`);
    }
    return undefined;
  });

  // 7. Migrated /t/env auth-first 401 & live Stripe Connect + USD report
  await check('Migrated /t/env auth-first 401 gate & live Stripe Connect USD report (when PAYTEST_KEY provided)', async () => {
    const unauth = await playClient.get('/t/env');
    assert.equal(unauth.status, 401, `unauthenticated /t/env MUST return 401 (auth-first), got ${unauth.status}`);

    if (!config.paytestKey) {
      return { skip: true, reason: 'PAYTEST_KEY not provided' };
    }
    const envRes = await playClient.get('/t/env', {
      headers: { 'x-paytest-key': config.paytestKey },
    });
    assert.equal(envRes.status, 200, `GET /t/env failed (${envRes.status}): ${envRes.text.slice(0, 400)}`);
    assert.equal(envRes.json?.sandbox_only, true, `expected sandbox_only=true: ${JSON.stringify(envRes.json)}`);
    assert.equal(envRes.json?.problem, null, `sandboxProblem reported: ${envRes.json?.problem}`);
    assert.equal(envRes.json?.currency, 'usd', `expected /t/env currency="usd", got ${JSON.stringify(envRes.json?.currency)}`);
    assert.equal(
      envRes.json?.payment_model,
      'stripe_connect_direct',
      `expected /t/env payment_model="stripe_connect_direct", got ${JSON.stringify(envRes.json?.payment_model)}`,
    );
    assert.equal(envRes.json?.stripe?.key_mode, 'test');
    assert.equal(envRes.json?.stripe?.livemode, false);
    if (envRes.json?.webhooks !== undefined) {
      assert.equal(typeof envRes.json.webhooks, 'object', '/t/env webhooks must be an object');
      for (const ep of ['platform', 'connect', 'accounts']) {
        assert.equal(typeof envRes.json.webhooks[ep], 'boolean', `/t/env webhooks.${ep} must be boolean`);
      }
    }
    assert.equal(envRes.json?.settings?.gbp_prices_confirmed, undefined, '/t/env settings must NOT contain gbp_prices_confirmed');
    for (const forbidden of REMOVED_LEGACY_TIER_KEYS) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(envRes.json || {}, forbidden),
        false,
        `/t/env must NOT contain legacy "${forbidden}" key`,
      );
    }
    return undefined;
  });

  // 8. Cron money lane trigger via POST /__sandbox/cron
  await check('Cron money lane trigger via POST /__sandbox/cron (auth gate + execution)', async () => {
    const unauth = await createHttpClient(config.play, {
      allowLocalhost: config.allowLocalhost,
      cfAccessClientId: config.cfAccessClientId,
      cfAccessClientSecret: config.cfAccessClientSecret,
    }).post(
      '/__sandbox/cron',
      { cron: CRON_LANES.money },
      { unauthenticated: true },
    );
    assert.ok([401, 403].includes(unauth.status), `unauthenticated /__sandbox/cron must return 401/403, got ${unauth.status}`);

    if (!control.hasToken()) {
      return { skip: true, reason: 'SANDBOX_CONTROL_TOKEN not set' };
    }
    const r = await control.runCron(CRON_LANES.money);
    assert.equal(r.status, 200, `POST /__sandbox/cron money lane failed (${r.status}): ${r.text.slice(0, 300)}`);
    assert.equal(r.json?.ok, true);
    assert.equal(r.json?.cron, CRON_LANES.money);
    assert.equal(typeof r.json?.duration_ms, 'number');
    return undefined;
  });

  return ctx.results;
}

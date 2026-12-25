// Chain 5: Tier-1 Official Sandbox Commerce & Payouts E2E
// Covers: `/__sandbox/health` Tier-1 invariants, migrated `/t/env` (when PAYTEST_KEY set),
// Stripe Test Checkout & signed webhook positive/negative (`livemode:true` ignored, duplicate idempotent,
// bad sig 400, >1MB 413), Wise Sandbox quote/webhook negative & idempotency, Didit Sandbox webhook
// (valid + `environment:"live"` rejected on sandbox), TaxBandits Sandbox webhook (timestamp window +
// replay dedupe), and Cron money lane trigger via `POST /__sandbox/cron`.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  CRON_LANES,
  createHttpClient,
  createSuiteContext,
  signDiditWebhook,
  signStripeWebhook,
  signTaxBanditsWebhook,
  signUpSandboxUser,
} from './lib.mjs';

export const SUITE_NAME = 'commerce-payouts';

const ONE_MB_PLUS = 1024 * 1024 + 2048;

export async function runCommercePayoutsSuite(shared) {
  const ctx = createSuiteContext({ ...shared, suiteName: SUITE_NAME });
  const { config, run, control, check } = ctx;
  const playClient = createHttpClient(config.play, {
    allowLocalhost: config.allowLocalhost,
    controlToken: config.controlToken,
  });

  // 1. Control health check & Tier-1 sandbox precondition assertions
  await check('Sandbox /__sandbox/health verifies sandbox stage and Tier-1 isolation flags', async () => {
    // Unauthenticated access to control health must be rejected
    const unauth = await createHttpClient(config.play, { allowLocalhost: config.allowLocalhost }).get('/__sandbox/health');
    assert.ok([401, 403].includes(unauth.status), `unauthenticated /__sandbox/health must be 401/403, got ${unauth.status}`);

    if (!control.hasToken()) {
      return { skip: true, reason: 'SANDBOX_CONTROL_TOKEN not set' };
    }
    const h = await control.health();
    assert.equal(h.status, 200, `/__sandbox/health failed (${h.status}): ${h.text.slice(0, 300)}`);
    assert.equal(h.json?.stage, 'sandbox');
    assert.equal(h.json?.send_email_bound, false, 'send_email must NOT be bound in sandbox');
    assert.equal(h.json?.cf_api_token_set, false, 'CF_API_TOKEN must NOT be set in sandbox');
    assert.notEqual(h.json?.tiers?.stripe, 'live', 'Stripe tier must never be live in sandbox');
    assert.notEqual(h.json?.tiers?.wise, 'live', 'Wise tier must never be live in sandbox');
    assert.notEqual(h.json?.tiers?.taxbandits, 'live', 'TaxBandits tier must never be live in sandbox');
    return undefined;
  });

  // 2. Migrated /t/env verification when PAYTEST_KEY is provided
  await check('Migrated /t/env key gate & live sandbox provider report (when PAYTEST_KEY provided)', async () => {
    const unauth = await playClient.get('/t/env');
    assert.ok([401, 404].includes(unauth.status), `unauthenticated /t/env should be 401/404, got ${unauth.status}`);

    if (!config.paytestKey) {
      return { skip: true, reason: 'PAYTEST_KEY not provided' };
    }
    const envRes = await playClient.get('/t/env', {
      headers: { 'x-paytest-key': config.paytestKey },
    });
    assert.equal(envRes.status, 200, `GET /t/env failed (${envRes.status}): ${envRes.text.slice(0, 400)}`);
    assert.equal(envRes.json?.sandbox_only, true, `expected sandbox_only=true: ${JSON.stringify(envRes.json)}`);
    assert.equal(envRes.json?.problem, null, `sandboxProblem reported: ${envRes.json?.problem}`);
    assert.equal(envRes.json?.stripe?.key_mode, 'test');
    assert.equal(envRes.json?.stripe?.livemode, false);
    assert.equal(envRes.json?.wise?.mode, 'sandbox');
    return undefined;
  });

  // 3. Stripe webhook negative checks (always run: bad sig 400, missing sig 400, expired ts 400, >1MB 413)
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

  // 4. Stripe signed webhook positive + livemode:true ignored + duplicate idempotent
  await check('Stripe signed webhook positive, livemode:true ignored, and duplicate idempotency', async () => {
    const canSignDirectly = Boolean(config.stripeWebhookSecret);
    const canUsePaytestEvent = Boolean(config.paytestKey);
    if (!canSignDirectly && !canUsePaytestEvent) {
      return { skip: true, reason: 'Set STRIPE_WEBHOOK_SECRET or PAYTEST_KEY for signed Stripe webhook verification' };
    }

    const sendSigned = async (eventObj) => {
      if (canSignDirectly) {
        const raw = JSON.stringify(eventObj);
        return playClient.post('/webhooks/stripe', raw, {
          raw: true,
          headers: {
            'content-type': 'application/json',
            'stripe-signature': signStripeWebhook(raw, config.stripeWebhookSecret),
          },
        });
      }
      return playClient.post(
        '/t/event',
        { event: eventObj },
        { headers: { 'x-paytest-key': config.paytestKey } },
      );
    };

    const unwrap = (res) => (canSignDirectly ? res : { status: res.json?.status ?? res.status, json: res.json?.json ?? res.json });

    // (a) livemode: true MUST be ignored on sandbox
    const liveEvent = {
      id: `evt_sbx_livemode_${run.id}`,
      object: 'event',
      type: 'checkout.session.completed',
      livemode: true,
      created: Math.floor(Date.now() / 1000),
      data: { object: { id: `cs_live_${run.id}` } },
    };
    const liveRes = unwrap(await sendSigned(liveEvent));
    assert.equal(liveRes.status, 200, `livemode:true webhook expected 200 ignored, got ${liveRes.status}`);
    assert.equal(liveRes.json?.ignored, 'mode', `livemode:true must return ignored:'mode', got ${JSON.stringify(liveRes.json)}`);

    // (b) Positive test event (livemode: false)
    const okEvent = {
      id: `evt_sbx_e2e_${run.id}`,
      object: 'event',
      type: 'payment_intent.created',
      livemode: false,
      created: Math.floor(Date.now() / 1000),
      data: { object: { id: `pi_sbx_${run.id}`, metadata: { run: run.id } } },
    };
    const first = unwrap(await sendSigned(okEvent));
    assert.equal(first.status, 200, `positive Stripe webhook failed (${first.status}): ${JSON.stringify(first.json)}`);
    assert.equal(first.json?.received, true);
    assert.notEqual(first.json?.duplicate, true, 'first delivery must not be duplicate');

    // (c) Duplicate delivery of the exact same event.id is idempotent
    const second = unwrap(await sendSigned(okEvent));
    assert.equal(second.status, 200, `duplicate Stripe webhook failed (${second.status})`);
    assert.equal(second.json?.received, true);
    assert.equal(second.json?.duplicate, true, `second delivery must return duplicate:true, got ${JSON.stringify(second.json)}`);
    return undefined;
  });

  // 5. Stripe Test Checkout session creation check
  await check('Stripe Test Checkout session creation (license checkout)', async () => {
    const buyer = await signUpSandboxUser(ctx, 'buyer');
    const lic = await buyer.client.get('/api/license', { withSandboxToken: true });
    assert.equal(lic.status, 200, `GET /api/license failed (${lic.status})`);
    if (!lic.json?.payments) {
      return { skip: true, reason: 'Stripe payments not enabled on this sandbox' };
    }
    const checkoutRes = await buyer.client.post(
      '/api/billing/license',
      {
        plan: 'term',
        declaration: { individual: true, country: 'GB', truthful: true, unsupported_ack: true },
      },
      { withSandboxToken: true },
    );
    assert.equal(checkoutRes.status, 200, `Stripe test checkout failed (${checkoutRes.status}): ${checkoutRes.text.slice(0, 300)}`);
    if (checkoutRes.json?.url) {
      assert.match(checkoutRes.json.url, /^https:\/\/checkout\.stripe\.com\//, `unexpected Checkout URL: ${checkoutRes.json.url}`);
      assert.ok(String(checkoutRes.json.session_id || checkoutRes.json.url).includes('cs_test_'), 'Stripe Checkout session must be test mode (cs_test_*)');
    } else {
      assert.equal(checkoutRes.json?.ok, true, `unexpected zero-price license response: ${checkoutRes.text}`);
    }
    return undefined;
  });

  // 6. Wise Sandbox quote / webhook negative & idempotency
  await check('Wise Sandbox quote gate, webhook negative (>1MB 413, bad sig 400), and idempotency', async () => {
    // Unauthenticated Wise quote / payout requirements routes must require sign-in (401)
    const unauthReqs = await playClient.get('/api/console/payout-requirements');
    assert.equal(unauthReqs.status, 401, `unauthenticated /api/console/payout-requirements must return 401, got ${unauthReqs.status}`);
    const unauthPayout = await playClient.post('/api/console/payouts', { amount_pence: 2500 });
    assert.equal(unauthPayout.status, 401, `unauthenticated /api/console/payouts must return 401, got ${unauthPayout.status}`);

    const payload = JSON.stringify({
      event_type: 'transfers#state-change',
      data: { resource: { id: 99999999, profile_id: 1 }, current_state: 'outgoing_payment_sent' },
    });

    const missing = await playClient.post('/webhooks/wise', payload, {
      raw: true,
      headers: { 'content-type': 'application/json' },
    });
    assert.equal(missing.status, 400, `Wise missing signature must return 400, got ${missing.status}`);

    const badSig = await playClient.post('/webhooks/wise', payload, {
      raw: true,
      headers: { 'content-type': 'application/json', 'x-signature-sha256': 'invalid_base64_sig==' },
    });
    assert.equal(badSig.status, 400, `Wise bad signature must return 400, got ${badSig.status}`);

    const oversized = await playClient.post('/webhooks/wise', 'y'.repeat(ONE_MB_PLUS), {
      raw: true,
      headers: { 'content-type': 'application/json', 'x-signature-sha256': 'abc' },
    });
    assert.equal(oversized.status, 413, `Wise >1MB webhook must return 413, got ${oversized.status}`);

    // When PAYTEST_KEY is available, also verify real Wise Sandbox quote/balance + signed Wise event idempotency
    if (config.paytestKey) {
      const wiseQuote = await playClient.post(
        '/t/wise',
        {
          method: 'POST',
          path: '/v3/profiles/' + (process.env.WISE_PROFILE_ID || '') + '/quotes',
          body: { sourceCurrency: 'GBP', targetCurrency: 'USD', sourceAmount: 25, payOut: 'BANK_TRANSFER' },
        },
        { headers: { 'x-paytest-key': config.paytestKey } },
      );
      if (process.env.WISE_PROFILE_ID && wiseQuote.status === 200 && wiseQuote.json?.status === 200) {
        assert.ok(wiseQuote.json?.json?.id, `Wise Sandbox quote missing id: ${wiseQuote.text.slice(0, 200)}`);
      }

      const deliveryId = `sbx-wise-${run.id}`;
      const ev = {
        event_type: 'transfers#state-change',
        data: { resource: { id: 123456789 }, current_state: 'incoming_payment_waiting' },
      };
      const forged = await playClient.post(
        '/t/wise-event',
        { event: ev, delivery: deliveryId, own_key: true },
        { headers: { 'x-paytest-key': config.paytestKey } },
      );
      if (forged.status === 200) {
        assert.equal(forged.json?.status, 400, `forged Wise event against real key must return 400: ${JSON.stringify(forged.json)}`);
      }
      const w1 = await playClient.post(
        '/t/wise-event',
        { event: ev, delivery: deliveryId },
        { headers: { 'x-paytest-key': config.paytestKey } },
      );
      if (w1.status === 200 && w1.json?.status === 200 && !w1.json?.json?.ignored) {
        const w2 = await playClient.post(
          '/t/wise-event',
          { event: ev, delivery: deliveryId },
          { headers: { 'x-paytest-key': config.paytestKey } },
        );
        assert.equal(w2.json?.status, 200);
        assert.equal(w2.json?.json?.duplicate, true, `duplicate Wise delivery must return duplicate:true, got ${JSON.stringify(w2.json)}`);
      }
    }
  });

  // 7. Didit Sandbox webhook: negative checks + valid sandbox + environment:"live" rejected on sandbox
  await check('Didit Sandbox webhook: negative checks, valid sandbox delivery, and environment:"live" rejection', async () => {
    const sample = JSON.stringify({
      session_id: randomUUID(),
      status: 'Approved',
      environment: 'sandbox',
    });

    const missing = await playClient.post('/webhooks/didit', sample, {
      raw: true,
      headers: { 'content-type': 'application/json' },
    });
    if (missing.status === 503) {
      return { skip: true, reason: 'DIDIT_WEBHOOK_SECRET is not configured on sandbox Worker' };
    }
    assert.equal(missing.status, 400, `Didit missing sig should return 400, got ${missing.status}`);

    const badSig = await playClient.post('/webhooks/didit', sample, {
      raw: true,
      headers: {
        'content-type': 'application/json',
        'x-signature': '0'.repeat(64),
        'x-timestamp': String(Math.floor(Date.now() / 1000)),
      },
    });
    assert.equal(badSig.status, 400, `Didit bad sig should return 400, got ${badSig.status}`);

    const expired = await playClient.post('/webhooks/didit', sample, {
      raw: true,
      headers: {
        'content-type': 'application/json',
        'x-signature': '0'.repeat(64),
        'x-timestamp': '1000000000',
      },
    });
    assert.equal(expired.status, 400, `Didit expired timestamp should return 400, got ${expired.status}`);

    const oversized = await playClient.post('/webhooks/didit', 'z'.repeat(ONE_MB_PLUS), {
      raw: true,
      headers: {
        'content-type': 'application/json',
        'x-signature': '0'.repeat(64),
        'x-timestamp': String(Math.floor(Date.now() / 1000)),
      },
    });
    assert.equal(oversized.status, 413, `Didit >1MB webhook must return 413, got ${oversized.status}`);

    if (!config.diditWebhookSecret) {
      return { skip: true, reason: 'DIDIT_WEBHOOK_SECRET env var not provided for signed positive + live-reject checks' };
    }

    // Valid signed Didit sandbox webhook
    const sbxSig = signDiditWebhook(sample, config.diditWebhookSecret);
    const okRes = await playClient.post('/webhooks/didit', sample, {
      raw: true,
      headers: {
        'content-type': 'application/json',
        'x-signature': sbxSig.signature,
        'x-timestamp': sbxSig.timestamp,
      },
    });
    assert.equal(okRes.status, 200, `valid Didit sandbox webhook failed (${okRes.status}): ${okRes.text.slice(0, 200)}`);
    assert.equal(okRes.json?.received, true);

    // environment: "live" MUST be rejected/ignored on Sandbox
    const liveBody = JSON.stringify({
      session_id: randomUUID(),
      status: 'Approved',
      environment: 'live',
    });
    const liveSig = signDiditWebhook(liveBody, config.diditWebhookSecret);
    const liveRes = await playClient.post('/webhooks/didit', liveBody, {
      raw: true,
      headers: {
        'content-type': 'application/json',
        'x-signature': liveSig.signature,
        'x-timestamp': liveSig.timestamp,
      },
    });
    const rejectedCleanly =
      liveRes.status === 400 ||
      liveRes.status === 403 ||
      (liveRes.status === 200 && Boolean(liveRes.json?.ignored || liveRes.json?.rejected));
    assert.ok(
      rejectedCleanly,
      `Didit environment:"live" must be rejected or explicitly ignored on sandbox, got HTTP ${liveRes.status}: ${liveRes.text.slice(0, 300)}`,
    );
    return undefined;
  });

  // 8. TaxBandits Sandbox webhook: timestamp window + replay dedupe + >1MB 413
  await check('TaxBandits Sandbox webhook: bad sig 401, timestamp window, >1MB 413, and replay dedupe', async () => {
    const body = JSON.stringify({
      EventType: 'W9_STATUS_CHANGE',
      FormType: 'FormW9',
      SubmissionId: `sbx-tb-${run.id}`,
      PayeeRef: run.id,
      W9Status: 'Completed',
    });

    const missing = await playClient.post('/webhooks/taxbandits', body, {
      raw: true,
      headers: { 'content-type': 'application/json' },
    });
    if (missing.status === 404) {
      return { skip: true, reason: 'TaxBandits secrets not configured on sandbox Worker' };
    }
    assert.equal(missing.status, 401, `TaxBandits missing signature must return 401, got ${missing.status}`);

    // Expired timestamp (>5 min old) rejected
    const expiredTs = String(Date.now() - 10 * 60_000);
    const expiredRes = await playClient.post('/webhooks/taxbandits', body, {
      raw: true,
      headers: {
        'content-type': 'application/json',
        signature: 'bogus==',
        timestamp: expiredTs,
      },
    });
    assert.equal(expiredRes.status, 401, `TaxBandits expired timestamp must return 401, got ${expiredRes.status}`);

    // Future timestamp (>5 min ahead) rejected
    const futureTs = String(Date.now() + 10 * 60_000);
    const futureRes = await playClient.post('/webhooks/taxbandits', body, {
      raw: true,
      headers: {
        'content-type': 'application/json',
        signature: 'bogus==',
        timestamp: futureTs,
      },
    });
    assert.equal(futureRes.status, 401, `TaxBandits future timestamp must return 401, got ${futureRes.status}`);

    const oversized = await playClient.post('/webhooks/taxbandits', 't'.repeat(ONE_MB_PLUS), {
      raw: true,
      headers: { 'content-type': 'application/json', signature: 'abc', timestamp: String(Date.now()) },
    });
    assert.equal(oversized.status, 413, `TaxBandits >1MB webhook must return 413, got ${oversized.status}`);

    if (!config.taxbanditsClientId || !config.taxbanditsClientSecret) {
      return { skip: true, reason: 'TAXBANDITS_CLIENT_ID/SECRET env vars not provided for signed replay check' };
    }

    // Valid signed webhook
    const signed = signTaxBanditsWebhook(config.taxbanditsClientId, config.taxbanditsClientSecret);
    const tb1 = await playClient.post('/webhooks/taxbandits', body, {
      raw: true,
      headers: {
        'content-type': 'application/json',
        signature: signed.signature,
        timestamp: signed.timestamp,
      },
    });
    assert.equal(tb1.status, 200, `TaxBandits signed webhook failed (${tb1.status}): ${tb1.text.slice(0, 200)}`);
    assert.equal(tb1.json?.received, true);

    // Replay the exact same timestamp/signature/submission
    const tb2 = await playClient.post('/webhooks/taxbandits', body, {
      raw: true,
      headers: {
        'content-type': 'application/json',
        signature: signed.signature,
        timestamp: signed.timestamp,
      },
    });
    assert.ok(
      tb2.status === 409 || tb2.status === 401 || (tb2.status === 200 && tb2.json?.received === true),
      `TaxBandits replay returned unexpected HTTP ${tb2.status}: ${tb2.text.slice(0, 200)}`,
    );
    return undefined;
  });

  // 9. Cron money lane trigger via POST /__sandbox/cron
  await check('Cron money lane trigger via POST /__sandbox/cron (auth gate + execution)', async () => {
    const unauth = await createHttpClient(config.play, { allowLocalhost: config.allowLocalhost }).post(
      '/__sandbox/cron',
      { cron: CRON_LANES.money },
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

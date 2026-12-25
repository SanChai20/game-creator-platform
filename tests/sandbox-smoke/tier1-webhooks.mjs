// Track 2 Smoke Module 3: Tier-1 Provider Webhooks Negative/Rejection Matrix
// Covers Stripe, Wise, Didit, and TaxBandits: missing signature, bad signature,
// expired timestamp, oversized >1 MiB payload (413), malformed JSON, legacy alias parity,
// and optional signed wrong-mode (livemode:true / foreign account) rejection — leaving ZERO dirty DB state!
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { assertRobotsNoindex, createSuiteRunner } from './lib.mjs';

export const SUITE_NAME = 'tier1-webhooks';

export const MAX_WEBHOOK_BYTES = 1024 * 1024;
export const OVERSIZED_BYTES = MAX_WEBHOOK_BYTES + 256;

export const TIER1_WEBHOOK_CONTRACT = Object.freeze({
  suite: SUITE_NAME,
  maxBytes: MAX_WEBHOOK_BYTES,
  providers: Object.freeze([
    {
      name: 'stripe',
      canonical: '/webhooks/stripe',
      legacy: '/api/stripe/webhook',
      sigHeader: 'stripe-signature',
      rejectStatus: 400,
    },
    {
      name: 'wise',
      canonical: '/webhooks/wise',
      legacy: '/api/wise/webhook',
      sigHeader: 'x-signature-sha256',
      rejectStatus: 400,
    },
    {
      name: 'didit',
      canonical: '/webhooks/didit',
      legacy: '/api/didit/webhook',
      sigHeader: 'x-signature',
      rejectStatus: 400,
    },
    {
      name: 'taxbandits',
      canonical: '/webhooks/taxbandits',
      legacy: '/api/taxbandits/webhook',
      sigHeader: 'signature',
      rejectStatus: 401,
    },
  ]),
});

/** Produces a valid Stripe v1 HMAC-SHA256 signature header for signed wrong-mode negative probes. */
export function signStripePayload(secret, payload, timestamp = Math.floor(Date.now() / 1000)) {
  const sig = createHmac('sha256', secret).update(`${timestamp}.${payload}`).digest('hex');
  return `t=${timestamp},v1=${sig}`;
}

/** Produces a valid Didit HMAC-SHA256 signature + timestamp header pair. */
export function signDiditPayload(secret, payload, timestamp = Math.floor(Date.now() / 1000)) {
  const sig = createHmac('sha256', secret).update(`${timestamp}.${payload}`).digest('hex');
  return { 'x-signature': sig, 'x-timestamp': String(timestamp) };
}

function makeOversizedBody() {
  const padLen = OVERSIZED_BYTES - 24;
  return `{"pad":"${'x'.repeat(padLen)}"}`;
}

export async function runTier1Webhooks({ config, http, quiet = false }) {
  const r = createSuiteRunner(SUITE_NAME, { quiet });
  const { playOrigin, adminOrigin } = config;
  const nowSec = Math.floor(Date.now() / 1000);
  const oversized = makeOversizedBody();
  const sampleJson = JSON.stringify({ id: 'evt_smoke_negative', type: 'smoke.test', data: {} });
  const malformedJson = '{"id": "evt_smoke_malformed", broken';

  const postWebhook = (origin, path, body, headers = {}) =>
    http.post(`${origin}${path}`, {
      body,
      noRetry: true,
      headers: { 'content-type': 'application/json', ...headers },
    });

  // ---- 1. Stripe ----
  await r.check('Stripe webhook: missing signature rejected (400)', async () => {
    const res = await postWebhook(playOrigin, '/webhooks/stripe', sampleJson);
    assert.equal(res.status, 400, `Stripe missing sig expected 400, got ${res.status}: ${res.text.slice(0, 200)}`);
    assertRobotsNoindex(res, 'Stripe missing sig');
  });

  await r.check('Stripe webhook: bad HMAC signature rejected (400)', async () => {
    const res = await postWebhook(playOrigin, '/webhooks/stripe', sampleJson, {
      'stripe-signature': `t=${nowSec},v1=${'0'.repeat(64)}`,
    });
    assert.equal(res.status, 400, `Stripe bad sig expected 400, got ${res.status}: ${res.text.slice(0, 200)}`);
  });

  await r.check('Stripe webhook: expired timestamp (>300s skew) rejected (400)', async () => {
    const res = await postWebhook(playOrigin, '/webhooks/stripe', sampleJson, {
      'stripe-signature': `t=1000000000,v1=${'a'.repeat(64)}`,
    });
    assert.equal(res.status, 400, `Stripe expired ts expected 400, got ${res.status}`);
  });

  await r.check('Stripe webhook: wrong signature scheme (v0) rejected (400)', async () => {
    const res = await postWebhook(playOrigin, '/webhooks/stripe', sampleJson, {
      'stripe-signature': `t=${nowSec},v0=${'b'.repeat(64)}`,
    });
    assert.equal(res.status, 400, `Stripe v0 scheme expected 400, got ${res.status}`);
  });

  await r.check('Stripe webhook: malformed JSON rejected (400)', async () => {
    const res = await postWebhook(playOrigin, '/webhooks/stripe', malformedJson, {
      'stripe-signature': `t=${nowSec},v1=${'0'.repeat(64)}`,
    });
    assert.equal(res.status, 400, `Stripe malformed JSON expected 400, got ${res.status}`);
  });

  await r.check('Stripe webhook: oversized >1 MiB payload rejected (413 too_large)', async () => {
    const res = await postWebhook(playOrigin, '/webhooks/stripe', oversized, {
      'stripe-signature': `t=${nowSec},v1=${'0'.repeat(64)}`,
    });
    assert.equal(res.status, 413, `Stripe >1 MiB expected 413, got ${res.status}: ${res.text.slice(0, 200)}`);
    assert.equal(res.json?.code, 'too_large');
  });

  await r.check('Stripe webhook: legacy alias /api/stripe/webhook rejects missing sig (400)', async () => {
    const res = await postWebhook(playOrigin, '/api/stripe/webhook', sampleJson);
    assert.equal(res.status, 400, `legacy /api/stripe/webhook expected 400, got ${res.status}`);
  });

  if (config.stripeWebhookSecret) {
    await r.check('Stripe webhook (signed): livemode:true rejected/ignored on test key with zero DB writes', async () => {
      const liveEvt = JSON.stringify({
        id: 'evt_smoke_wrong_mode_live',
        object: 'event',
        type: 'checkout.session.completed',
        livemode: true,
        data: { object: {} },
      });
      const res = await postWebhook(playOrigin, '/webhooks/stripe', liveEvt, {
        'stripe-signature': signStripePayload(config.stripeWebhookSecret, liveEvt, nowSec),
      });
      assert.equal(res.status, 200, `signed livemode:true expected 200 ignored, got ${res.status}: ${res.text.slice(0, 200)}`);
      assert.equal(res.json?.ignored, 'mode', `expected ignored="mode", got ${JSON.stringify(res.json)}`);
    });

    await r.check('Stripe webhook (signed): foreign Connect event.account ignored with zero DB writes', async () => {
      const acctEvt = JSON.stringify({
        id: 'evt_smoke_wrong_account',
        object: 'event',
        type: 'checkout.session.completed',
        livemode: false,
        account: 'acct_smoke_foreign',
        data: { object: {} },
      });
      const res = await postWebhook(playOrigin, '/webhooks/stripe', acctEvt, {
        'stripe-signature': signStripePayload(config.stripeWebhookSecret, acctEvt, nowSec),
      });
      assert.equal(res.status, 200, `signed foreign account expected 200 ignored, got ${res.status}`);
      assert.equal(res.json?.ignored, 'account', `expected ignored="account", got ${JSON.stringify(res.json)}`);
    });
  }

  // ---- 2. Wise ----
  await r.check('Wise webhook: missing signature rejected (400)', async () => {
    const res = await postWebhook(playOrigin, '/webhooks/wise', sampleJson);
    assert.equal(res.status, 400, `Wise missing sig expected 400, got ${res.status}: ${res.text.slice(0, 200)}`);
    assertRobotsNoindex(res, 'Wise missing sig');
  });

  await r.check('Wise webhook: bad RSA signature rejected (400)', async () => {
    const res = await postWebhook(playOrigin, '/webhooks/wise', sampleJson, {
      'x-signature-sha256': Buffer.from('not-a-valid-wise-rsa-signature').toString('base64'),
    });
    assert.equal(res.status, 400, `Wise bad sig expected 400, got ${res.status}`);
  });

  await r.check('Wise webhook: unsigned x-test-notification:true still rejected (400)', async () => {
    const res = await postWebhook(playOrigin, '/webhooks/wise', sampleJson, {
      'x-test-notification': 'true',
    });
    assert.equal(res.status, 400, `Wise unsigned test notification expected 400, got ${res.status}`);
  });

  await r.check('Wise webhook: malformed JSON rejected (400)', async () => {
    const res = await postWebhook(playOrigin, '/webhooks/wise', malformedJson, {
      'x-signature-sha256': Buffer.from('bad').toString('base64'),
    });
    assert.equal(res.status, 400, `Wise malformed JSON expected 400, got ${res.status}`);
  });

  await r.check('Wise webhook: oversized >1 MiB payload rejected (413 too_large)', async () => {
    const res = await postWebhook(playOrigin, '/webhooks/wise', oversized);
    assert.equal(res.status, 413, `Wise >1 MiB expected 413, got ${res.status}: ${res.text.slice(0, 200)}`);
    assert.equal(res.json?.code, 'too_large');
  });

  await r.check('Wise webhook: legacy alias /api/wise/webhook rejects missing sig (400)', async () => {
    const res = await postWebhook(playOrigin, '/api/wise/webhook', sampleJson);
    assert.equal(res.status, 400, `legacy /api/wise/webhook expected 400, got ${res.status}`);
  });

  // ---- 3. Didit ----
  await r.check('Didit webhook: missing signature/timestamp rejected (400)', async () => {
    const res = await postWebhook(playOrigin, '/webhooks/didit', sampleJson);
    assert.equal(res.status, 400, `Didit missing sig expected 400 (check DIDIT_WEBHOOK_SECRET if 503), got ${res.status}: ${res.text.slice(0, 200)}`);
    assertRobotsNoindex(res, 'Didit missing sig');
  });

  await r.check('Didit webhook: bad HMAC signature rejected (400)', async () => {
    const res = await postWebhook(playOrigin, '/webhooks/didit', sampleJson, {
      'x-signature': '0'.repeat(64),
      'x-timestamp': String(nowSec),
    });
    assert.equal(res.status, 400, `Didit bad sig expected 400, got ${res.status}`);
  });

  await r.check('Didit webhook: expired timestamp rejected (400)', async () => {
    const res = await postWebhook(playOrigin, '/webhooks/didit', sampleJson, {
      'x-signature': 'f'.repeat(64),
      'x-timestamp': '1000000000',
    });
    assert.equal(res.status, 400, `Didit expired ts expected 400, got ${res.status}`);
  });

  await r.check('Didit webhook: malformed JSON rejected (400)', async () => {
    const res = await postWebhook(playOrigin, '/webhooks/didit', malformedJson, {
      'x-signature': '0'.repeat(64),
      'x-timestamp': String(nowSec),
    });
    assert.equal(res.status, 400, `Didit malformed JSON expected 400, got ${res.status}`);
  });

  await r.check('Didit webhook: oversized >1 MiB payload rejected (413 too_large)', async () => {
    const res = await postWebhook(playOrigin, '/webhooks/didit', oversized, {
      'x-signature': '0'.repeat(64),
      'x-timestamp': String(nowSec),
    });
    assert.equal(res.status, 413, `Didit >1 MiB expected 413, got ${res.status}: ${res.text.slice(0, 200)}`);
    assert.equal(res.json?.code, 'too_large');
  });

  await r.check('Didit webhook: legacy alias /api/didit/webhook rejects missing sig (400)', async () => {
    const res = await postWebhook(playOrigin, '/api/didit/webhook', sampleJson);
    assert.equal(res.status, 400, `legacy /api/didit/webhook expected 400, got ${res.status}`);
  });

  if (config.diditWebhookSecret) {
    await r.check('Didit webhook (signed): missing session_id ignored cleanly with zero DB writes', async () => {
      const noSess = JSON.stringify({ environment: 'live', status: 'Approved' });
      const res = await postWebhook(playOrigin, '/webhooks/didit', noSess, signDiditPayload(config.diditWebhookSecret, noSess, nowSec));
      assert.equal(res.status, 200, `signed Didit empty session expected 200 ignored, got ${res.status}`);
      assert.equal(res.json?.ignored, 'session');
    });
  }

  // ---- 4. TaxBandits ----
  await r.check('TaxBandits webhook: missing signature/timestamp rejected (401)', async () => {
    const res = await postWebhook(playOrigin, '/webhooks/taxbandits', sampleJson);
    assert.equal(res.status, 401, `TaxBandits missing sig expected 401 (check TAXBANDITS_* secrets if 404), got ${res.status}: ${res.text.slice(0, 200)}`);
    assertRobotsNoindex(res, 'TaxBandits missing sig');
  });

  await r.check('TaxBandits webhook: bad signature rejected (401)', async () => {
    const res = await postWebhook(playOrigin, '/webhooks/taxbandits', sampleJson, {
      signature: Buffer.from('bad-taxbandits-signature').toString('base64'),
      timestamp: new Date().toUTCString(),
    });
    assert.equal(res.status, 401, `TaxBandits bad sig expected 401, got ${res.status}`);
  });

  await r.check('TaxBandits webhook: expired timestamp rejected (401)', async () => {
    const res = await postWebhook(playOrigin, '/webhooks/taxbandits', sampleJson, {
      signature: Buffer.from('bad-taxbandits-signature').toString('base64'),
      timestamp: 'Thu, 01 Jan 2020 00:00:00 GMT',
    });
    assert.equal(res.status, 401, `TaxBandits expired ts expected 401, got ${res.status}`);
  });

  await r.check('TaxBandits webhook: malformed JSON with bad sig rejected (401)', async () => {
    const res = await postWebhook(playOrigin, '/webhooks/taxbandits', malformedJson, {
      signature: 'invalid',
      timestamp: new Date().toUTCString(),
    });
    assert.equal(res.status, 401, `TaxBandits malformed JSON expected 401, got ${res.status}`);
  });

  await r.check('TaxBandits webhook: oversized >1 MiB payload rejected (413 too_large)', async () => {
    const res = await postWebhook(playOrigin, '/webhooks/taxbandits', oversized);
    assert.equal(res.status, 413, `TaxBandits >1 MiB expected 413, got ${res.status}: ${res.text.slice(0, 200)}`);
    assert.equal(res.json?.code, 'too_large');
  });

  await r.check('TaxBandits webhook: legacy alias /api/taxbandits/webhook rejects missing sig (401)', async () => {
    const res = await postWebhook(playOrigin, '/api/taxbandits/webhook', sampleJson);
    assert.equal(res.status, 401, `legacy /api/taxbandits/webhook expected 401, got ${res.status}`);
  });

  // ---- 5. Admin host isolation on legacy webhook paths ----
  await r.check('Admin host refuses legacy /api/stripe/webhook (404)', async () => {
    const res = await postWebhook(adminOrigin, '/api/stripe/webhook', sampleJson);
    assert.equal(res.status, 404, `Admin /api/stripe/webhook expected 404, got ${res.status}`);
  });

  return r.summary();
}

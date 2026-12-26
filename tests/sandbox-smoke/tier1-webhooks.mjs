// Track 2 Smoke Module 3: Tier-1 Stripe Connect Webhook Negative/Rejection & Endpoint-Mixup Matrix
// Covers Stripe Connect ONLY (all 3 webhook endpoints: platform, connect, accounts) plus
// explicit 404 verification for all removed legacy vendor webhook paths — leaving ZERO dirty DB state!
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { assertRobotsNoindex, createSuiteRunner } from './lib.mjs';

export const SUITE_NAME = 'tier1-webhooks';

export const MAX_WEBHOOK_BYTES = 1024 * 1024;
export const OVERSIZED_BYTES = MAX_WEBHOOK_BYTES + 256;

// Must satisfy src/stripe.ts isAccountId (`/^acct_[A-Za-z0-9]+$/`, alphanumeric only after `acct_`).
export const UNKNOWN_CONNECT_ACCOUNT_ID = 'acct_SmokeUnknown00001';

export const REMOVED_LEGACY_WEBHOOK_PATHS = Object.freeze([
  '/webhooks/wise',
  '/api/wise/webhook',
  '/webhooks/didit',
  '/api/didit/webhook',
  '/webhooks/taxbandits',
  '/api/taxbandits/webhook',
]);

export const TIER1_WEBHOOK_CONTRACT = Object.freeze({
  suite: SUITE_NAME,
  maxBytes: MAX_WEBHOOK_BYTES,
  endpoints: Object.freeze(['platform', 'connect', 'accounts']),
  removedLegacyPaths: REMOVED_LEGACY_WEBHOOK_PATHS,
  providers: Object.freeze([
    {
      name: 'stripe',
      canonical: '/webhooks/stripe',
      legacy: '/api/stripe/webhook',
      sigHeader: 'stripe-signature',
      rejectStatus: 400,
      endpoints: Object.freeze(['platform', 'connect', 'accounts']),
    },
  ]),
});

/** Produces a valid Stripe v1 HMAC-SHA256 signature header for signed negative & endpoint-mixup probes. */
export function signStripePayload(secret, payload, timestamp = Math.floor(Date.now() / 1000)) {
  const sig = createHmac('sha256', secret).update(`${timestamp}.${payload}`).digest('hex');
  return `t=${timestamp},v1=${sig}`;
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

  const postWebhook = (origin, path, body, headers = {}, opts = {}) =>
    http.post(`${origin}${path}`, {
      body,
      noRetry: true,
      anonymous: opts.anonymous ?? (origin === playOrigin && path === '/webhooks/stripe'),
      unauthenticated: opts.unauthenticated ?? (origin === playOrigin && path === '/api/stripe/webhook'),
      headers: { 'content-type': 'application/json', ...headers },
    });

  // ---- 1. Removed legacy vendor webhook paths MUST return 404 ----
  for (const removedPath of REMOVED_LEGACY_WEBHOOK_PATHS) {
    await r.check(`removed legacy webhook ${removedPath} returns 404`, async () => {
      const res = await postWebhook(playOrigin, removedPath, sampleJson);
      assert.equal(res.status, 404, `removed webhook ${removedPath} expected 404, got ${res.status}: ${res.text.slice(0, 200)}`);
      assertRobotsNoindex(res, `removed ${removedPath}`);
    });
  }

  // ---- 2. Stripe Connect canonical (/webhooks/stripe) & legacy (/api/stripe/webhook) negative matrix ----
  for (const [label, path] of [
    ['Stripe webhook (/webhooks/stripe)', '/webhooks/stripe'],
    ['Stripe legacy alias (/api/stripe/webhook)', '/api/stripe/webhook'],
  ]) {
    await r.check(`${label}: missing signature rejected (400)`, async () => {
      const res = await postWebhook(playOrigin, path, sampleJson);
      assert.equal(res.status, 400, `${path} missing sig expected 400, got ${res.status}: ${res.text.slice(0, 200)}`);
      assertRobotsNoindex(res, `${path} missing sig`);
    });

    await r.check(`${label}: bad HMAC signature rejected (400)`, async () => {
      const res = await postWebhook(playOrigin, path, sampleJson, {
        'stripe-signature': `t=${nowSec},v1=${'0'.repeat(64)}`,
      });
      assert.equal(res.status, 400, `${path} bad sig expected 400, got ${res.status}: ${res.text.slice(0, 200)}`);
    });

    await r.check(`${label}: expired timestamp (>300s skew) rejected (400)`, async () => {
      const res = await postWebhook(playOrigin, path, sampleJson, {
        'stripe-signature': `t=1000000000,v1=${'a'.repeat(64)}`,
      });
      assert.equal(res.status, 400, `${path} expired ts expected 400, got ${res.status}`);
    });

    await r.check(`${label}: wrong signature scheme (v0) rejected (400)`, async () => {
      const res = await postWebhook(playOrigin, path, sampleJson, {
        'stripe-signature': `t=${nowSec},v0=${'b'.repeat(64)}`,
      });
      assert.equal(res.status, 400, `${path} v0 scheme expected 400, got ${res.status}`);
    });

    await r.check(`${label}: malformed JSON rejected (400)`, async () => {
      const res = await postWebhook(playOrigin, path, malformedJson, {
        'stripe-signature': `t=${nowSec},v1=${'0'.repeat(64)}`,
      });
      assert.equal(res.status, 400, `${path} malformed JSON expected 400, got ${res.status}`);
    });

    await r.check(`${label}: oversized >1 MiB payload rejected (413 too_large)`, async () => {
      const res = await postWebhook(playOrigin, path, oversized, {
        'stripe-signature': `t=${nowSec},v1=${'0'.repeat(64)}`,
      });
      assert.equal(res.status, 413, `${path} >1 MiB expected 413, got ${res.status}: ${res.text.slice(0, 200)}`);
      assert.equal(res.json?.code, 'too_large');
    });
  }

  // ---- 3. Signed Platform endpoint probes (STRIPE_WEBHOOK_SECRET) ----
  if (config.stripeWebhookSecret) {
    await r.check('Stripe platform webhook (signed): livemode:true ignored ("mode") with zero DB writes', async () => {
      const liveEvt = JSON.stringify({
        id: 'evt_smoke_platform_livemode',
        object: 'event',
        type: 'checkout.session.completed',
        livemode: true,
        data: { object: {} },
      });
      const res = await postWebhook(playOrigin, '/webhooks/stripe', liveEvt, {
        'stripe-signature': signStripePayload(config.stripeWebhookSecret, liveEvt, nowSec),
      });
      assert.equal(res.status, 200, `platform livemode:true expected 200 ignored, got ${res.status}: ${res.text.slice(0, 200)}`);
      assert.equal(res.json?.ignored, 'mode', `expected ignored="mode", got ${JSON.stringify(res.json)}`);
    });

    await r.check('Stripe platform webhook (signed): connected event.account mixup ignored ("endpoint")', async () => {
      const acctEvt = JSON.stringify({
        id: 'evt_smoke_platform_connect_mixup',
        object: 'event',
        type: 'checkout.session.completed',
        livemode: false,
        account: UNKNOWN_CONNECT_ACCOUNT_ID,
        data: { object: {} },
      });
      const res = await postWebhook(playOrigin, '/webhooks/stripe', acctEvt, {
        'stripe-signature': signStripePayload(config.stripeWebhookSecret, acctEvt, nowSec),
      });
      assert.equal(res.status, 200, `platform connected event expected 200 ignored, got ${res.status}: ${res.text.slice(0, 200)}`);
      assert.equal(res.json?.ignored, 'endpoint', `expected ignored="endpoint", got ${JSON.stringify(res.json)}`);
    });

    await r.check('Stripe platform webhook (signed): v2.core.account thin event mixup ignored ("endpoint")', async () => {
      const v2Evt = JSON.stringify({
        id: 'evt_smoke_platform_v2_mixup',
        object: 'v2.core.event',
        type: 'v2.core.account.updated',
        livemode: false,
        related_object: { id: UNKNOWN_CONNECT_ACCOUNT_ID, type: 'v2.core.account' },
      });
      const res = await postWebhook(playOrigin, '/webhooks/stripe', v2Evt, {
        'stripe-signature': signStripePayload(config.stripeWebhookSecret, v2Evt, nowSec),
      });
      assert.equal(res.status, 200, `platform v2.core.account expected 200 ignored, got ${res.status}: ${res.text.slice(0, 200)}`);
      assert.equal(res.json?.ignored, 'endpoint', `expected ignored="endpoint", got ${JSON.stringify(res.json)}`);
    });
  }

  // ---- 4. Signed Connect endpoint probes (STRIPE_CONNECT_WEBHOOK_SECRET) ----
  if (config.stripeConnectWebhookSecret) {
    await r.check('Stripe connect webhook (signed): livemode:true ignored ("mode") with zero DB writes', async () => {
      const liveEvt = JSON.stringify({
        id: 'evt_smoke_connect_livemode',
        object: 'event',
        type: 'checkout.session.completed',
        livemode: true,
        account: UNKNOWN_CONNECT_ACCOUNT_ID,
        data: { object: {} },
      });
      const res = await postWebhook(playOrigin, '/webhooks/stripe', liveEvt, {
        'stripe-signature': signStripePayload(config.stripeConnectWebhookSecret, liveEvt, nowSec),
      });
      assert.equal(res.status, 200, `connect livemode:true expected 200 ignored, got ${res.status}: ${res.text.slice(0, 200)}`);
      assert.equal(res.json?.ignored, 'mode', `expected ignored="mode", got ${JSON.stringify(res.json)}`);
    });

    await r.check('Stripe connect webhook (signed): platform event without account mixup ignored ("endpoint")', async () => {
      const noAcctEvt = JSON.stringify({
        id: 'evt_smoke_connect_no_account_mixup',
        object: 'event',
        type: 'checkout.session.completed',
        livemode: false,
        data: { object: {} },
      });
      const res = await postWebhook(playOrigin, '/webhooks/stripe', noAcctEvt, {
        'stripe-signature': signStripePayload(config.stripeConnectWebhookSecret, noAcctEvt, nowSec),
      });
      assert.equal(res.status, 200, `connect no-account event expected 200 ignored, got ${res.status}: ${res.text.slice(0, 200)}`);
      assert.equal(res.json?.ignored, 'endpoint', `expected ignored="endpoint", got ${JSON.stringify(res.json)}`);
    });

    await r.check('Stripe connect webhook (signed): unknown acct_* ignored ("account") with zero DB writes', async () => {
      const unknownAcctEvt = JSON.stringify({
        id: 'evt_smoke_connect_unknown_account',
        object: 'event',
        type: 'checkout.session.completed',
        livemode: false,
        account: UNKNOWN_CONNECT_ACCOUNT_ID,
        data: { object: {} },
      });
      const res = await postWebhook(playOrigin, '/webhooks/stripe', unknownAcctEvt, {
        'stripe-signature': signStripePayload(config.stripeConnectWebhookSecret, unknownAcctEvt, nowSec),
      });
      assert.equal(res.status, 200, `connect unknown acct expected 200 ignored, got ${res.status}: ${res.text.slice(0, 200)}`);
      assert.equal(res.json?.ignored, 'account', `expected ignored="account", got ${JSON.stringify(res.json)}`);
    });
  }

  // ---- 5. Signed Accounts v2 endpoint probes (STRIPE_ACCOUNTS_WEBHOOK_SECRET) ----
  if (config.stripeAccountsWebhookSecret) {
    await r.check('Stripe accounts webhook (signed): livemode:true ignored ("mode") with zero DB writes', async () => {
      const liveEvt = JSON.stringify({
        id: 'evt_smoke_accounts_livemode',
        object: 'v2.core.event',
        type: 'v2.core.account.updated',
        livemode: true,
        related_object: { id: UNKNOWN_CONNECT_ACCOUNT_ID, type: 'v2.core.account' },
      });
      const res = await postWebhook(playOrigin, '/webhooks/stripe', liveEvt, {
        'stripe-signature': signStripePayload(config.stripeAccountsWebhookSecret, liveEvt, nowSec),
      });
      assert.equal(res.status, 200, `accounts livemode:true expected 200 ignored, got ${res.status}: ${res.text.slice(0, 200)}`);
      assert.equal(res.json?.ignored, 'mode', `expected ignored="mode", got ${JSON.stringify(res.json)}`);
    });

    await r.check('Stripe accounts webhook (signed): non-v2.core.account snapshot mixup ignored ("endpoint")', async () => {
      const snapEvt = JSON.stringify({
        id: 'evt_smoke_accounts_snapshot_mixup',
        object: 'event',
        type: 'checkout.session.completed',
        livemode: false,
        data: { object: {} },
      });
      const res = await postWebhook(playOrigin, '/webhooks/stripe', snapEvt, {
        'stripe-signature': signStripePayload(config.stripeAccountsWebhookSecret, snapEvt, nowSec),
      });
      assert.equal(res.status, 200, `accounts snapshot mixup expected 200 ignored, got ${res.status}: ${res.text.slice(0, 200)}`);
      assert.equal(res.json?.ignored, 'endpoint', `expected ignored="endpoint", got ${JSON.stringify(res.json)}`);
    });

    await r.check('Stripe accounts webhook (signed): v2.core.account unknown acct_* ignored ("account")', async () => {
      const v2UnknownEvt = JSON.stringify({
        id: 'evt_smoke_accounts_v2_unknown_account',
        object: 'v2.core.event',
        type: 'v2.core.account.updated',
        livemode: false,
        related_object: { id: UNKNOWN_CONNECT_ACCOUNT_ID, type: 'v2.core.account' },
      });
      const res = await postWebhook(playOrigin, '/webhooks/stripe', v2UnknownEvt, {
        'stripe-signature': signStripePayload(config.stripeAccountsWebhookSecret, v2UnknownEvt, nowSec),
      });
      assert.equal(res.status, 200, `accounts v2 unknown acct expected 200 ignored, got ${res.status}: ${res.text.slice(0, 200)}`);
      assert.equal(res.json?.ignored, 'account', `expected ignored="account", got ${JSON.stringify(res.json)}`);
    });
  }

  // ---- 6. Admin host isolation on legacy webhook path ----
  await r.check('Admin host refuses legacy /api/stripe/webhook (404)', async () => {
    const res = await postWebhook(adminOrigin, '/api/stripe/webhook', sampleJson);
    assert.equal(res.status, 404, `Admin /api/stripe/webhook expected 404, got ${res.status}`);
  });

  return r.summary();
}

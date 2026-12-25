// Layer 3 HTTP Adapter: Cryptographically Verified Provider Webhooks (/webhooks/* & /api/*/webhook).
import type { Ctx } from '../../auth';
import { getSettings } from '../../settings';
import { verifyWebhook } from '../../stripe';
import { eventMatchesKey } from '../../stripe-sandbox';
import { verifyWiseSignature } from '../../wise';
import { wiseBalanceUpdate } from '../../cash';
import { processWiseEvent, storeWiseEvent } from '../../payouts';
import { refreshCheck, webhookSession } from '../../identity';
import { recordEvent, taxbanditsMode, webhookValid } from '../../taxbandits';
import { readCapped, sha256 } from '../../util';
import { inboxStripeEvent, processStripeEvent, retryStripeEvents } from '../../services/orders';
import { createRouter } from './shared';
import type {} from '../../sandbox/stage';

export { processStripeEvent, retryStripeEvents };

export const MAX_WEBHOOK_BYTES = 1024 * 1024;
const dec = new TextDecoder();

async function readWebhookText(c: Ctx): Promise<string | null> {
  const raw = await readCapped(c.req.raw, MAX_WEBHOOK_BYTES);
  return raw ? dec.decode(raw) : null;
}

async function handleStripeWebhook(c: Ctx) {
  const body = await readWebhookText(c);
  if (body === null) return c.json({ error: 'Webhook payload too large.', code: 'too_large' }, 413);
  const { event } = await verifyWebhook(c.env, body, c.req.header('stripe-signature') || null);
  if ((typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox' && event.livemode === true) || !eventMatchesKey(c.env, event)) {
    return c.json({ received: true, ignored: 'mode' });
  }
  if (event.account) return c.json({ received: true, ignored: 'account' });
  if (!(await inboxStripeEvent(c.env, event))) return c.json({ received: true, duplicate: true });
  const work = processStripeEvent(c.env, event).catch((e) =>
    console.error('stripe event failed, retried by the job', event.id, (e as Error).message),
  );
  try {
    c.executionCtx.waitUntil(work);
  } catch {
    await work;
  }
  return c.json({ received: true });
}

async function handleWiseWebhook(c: Ctx) {
  const body = await readWebhookText(c);
  if (body === null) return c.json({ error: 'Webhook payload too large.', code: 'too_large' }, 413);
  if (!(await verifyWiseSignature(c.env.WISE_WEBHOOK_PUBLIC_KEY || '', body, c.req.header('x-signature-sha256') || null))) {
    return c.json({ error: 'bad signature' }, 400);
  }
  let e: any;
  try {
    e = JSON.parse(body || '{}');
  } catch {
    return c.json({ error: 'bad body' }, 400);
  }
  const transfer = String(e?.data?.resource?.id ?? e?.data?.transfer_id ?? '');
  const state = String(e?.data?.current_state || '');
  if (c.req.header('x-test-notification') === 'true') return c.json({ received: true, ignored: 'test' });
  const profile = e?.data?.resource?.profile_id ?? e?.data?.profile_id;
  if (c.env.WISE_PROFILE_ID && (profile == null || String(profile) !== String(c.env.WISE_PROFILE_ID))) {
    return c.json({ received: true, ignored: 'profile' });
  }
  if (e?.event_type === 'balances#update') {
    const out = await wiseBalanceUpdate(c.env, c.req.header('x-delivery-id') || (await sha256(body)), e.data || {});
    return c.json({ received: true, balance: out });
  }
  if (!/^\d+$/.test(transfer)) return c.json({ received: true, ignored: 'resource' });
  const delivery = c.req.header('x-delivery-id') || (await sha256(body));
  const r = e?.data?.resource || {};
  const failure =
    e?.event_type === 'transfers#payout-failure'
      ? {
          code: e.data?.failure_reason_code ? String(e.data.failure_reason_code).slice(0, 80) : null,
          description: e.data?.failure_description ? String(e.data.failure_description).slice(0, 300) : null,
        }
      : null;
  const stored = await storeWiseEvent(c.env, delivery, transfer, state, {
    type: e?.event_type,
    refundAmount: r.refund_amount ?? null,
    refundCurrency: r.refund_currency ?? null,
    failureCode: failure?.code,
    failureDescription: failure?.description,
  });
  if (!stored) return c.json({ received: true, duplicate: true });
  const work = getSettings(c.env)
    .then((s) => processWiseEvent(c.env, s, delivery, transfer))
    .catch((err) => console.error('wise event failed, left for the run', delivery, (err as Error).message));
  try {
    c.executionCtx.waitUntil(work);
  } catch {
    await work;
  }
  return c.json({ received: true });
}

async function handleDiditWebhook(c: Ctx) {
  if (!c.env.DIDIT_WEBHOOK_SECRET) return c.json({ error: 'webhook not configured' }, 503);
  const raw = await readWebhookText(c);
  if (raw === null) return c.json({ error: 'Webhook payload too large.', code: 'too_large' }, 413);
  const r = await webhookSession(c.env, raw, {
    signature: c.req.header('x-signature') || null,
    timestamp: c.req.header('x-timestamp') || null,
  });
  if (!r.ok) return c.json({ error: 'bad signature' }, 400);
  if (!r.session) return c.json({ received: true, ignored: r.ignored || 'session' });
  const work = refreshCheck(c.env, r.session).catch((err) =>
    console.error('identity webhook failed, left for the scheduled job', r.session, (err as Error).message),
  );
  try {
    c.executionCtx.waitUntil(work);
  } catch {
    await work;
  }
  return c.json({ received: true });
}

async function handleTaxBanditsWebhook(c: Ctx) {
  if (!taxbanditsMode(c.env)) return c.json({ error: 'not configured' }, 404);
  const body = await readWebhookText(c);
  if (body === null) return c.json({ error: 'Webhook payload too large.', code: 'too_large' }, 413);
  if (!(await webhookValid(c.env, c.req.header('signature') || null, c.req.header('timestamp') || null))) {
    return c.json({ error: 'bad signature' }, 401);
  }
  const r = await recordEvent(c.env, body, fetch, (p) => {
    try {
      c.executionCtx.waitUntil(p);
    } catch {
      /* no context in tests */
    }
  });
  return c.json({ received: true, id: r.id });
}

// Canonical mounted router at /webhooks
export const webhooks = createRouter();
webhooks.post('/stripe', handleStripeWebhook);
webhooks.post('/wise', handleWiseWebhook);
webhooks.post('/didit', handleDiditWebhook);
webhooks.post('/taxbandits', handleTaxBanditsWebhook);

// Legacy compatibility paths mounted inside /api (and /api/v1)
export const legacyWebhookRoutes = createRouter();
legacyWebhookRoutes.post('/stripe/webhook', handleStripeWebhook);
legacyWebhookRoutes.post('/wise/webhook', handleWiseWebhook);
legacyWebhookRoutes.post('/didit/webhook', handleDiditWebhook);
legacyWebhookRoutes.post('/taxbandits/webhook', handleTaxBanditsWebhook);

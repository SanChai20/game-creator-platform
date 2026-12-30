// Layer 3 HTTP Adapter: Cryptographically Verified Provider Webhooks (/webhooks/* & /api/*/webhook).
import type { Ctx } from '../../auth';
import { sellerStoppedMail } from '../../mail';
import { knownSellerAccount, syncSeller } from '../../sellers';
import { isAccountId, verifyWebhook } from '../../stripe';
import { eventMatchesKey } from '../../stripe-sandbox';
import { inboxStripeEvent, processStripeEvent, retryStripeEvents } from '../../services/orders';
import { verifyGameJuryWebhookSignature } from '../../gamejury';
import { readCapped } from '../../util';
import { createRouter } from './shared';
import type {} from '../../sandbox/stage';

export { processStripeEvent, retryStripeEvents };

export const MAX_WEBHOOK_BYTES = 1024 * 1024;
const dec = new TextDecoder();

async function readWebhookText(c: Ctx): Promise<string | null> {
  const raw = await readCapped(c.req.raw, MAX_WEBHOOK_BYTES);
  return raw ? dec.decode(raw) : null;
}

/** Goes on after the answer, so a slow step never makes the sender time out; waits for it where there is no context. */
async function after(c: Ctx, work: Promise<unknown>): Promise<void> {
  try {
    c.executionCtx.waitUntil(work);
  } catch {
    await work;
  }
}

/**
 * Stripe's three endpoints (docs/stripe.md): the platform's own payments (creator licenses), creators' connected accounts
 * (their sales) and creators' Accounts v2 changes. An event is acted on only when the endpoint it belongs to signed it.
 */
async function handleStripeWebhook(c: Ctx) {
  const body = await readWebhookText(c);
  if (body === null) return c.json({ error: 'Webhook payload too large.', code: 'too_large' }, 413);
  const { event, source } = await verifyWebhook(c.env, body, c.req.header('stripe-signature') || null);
  // an event from the other mode than the key (or a live-mode event reaching Sandbox) changes nothing
  if ((typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox' && event?.livemode === true) || !eventMatchesKey(c.env, event)) {
    return c.json({ received: true, ignored: 'mode' });
  }
  // A creator's selling account changed: a thin event that carries only the account's id. The account is read back from
  // Stripe, so nothing in the event is trusted beyond which account to look at. A failed read answers an error, and Stripe
  // sends the event again.
  if (String(event.type || '').startsWith('v2.core.account')) {
    if (source !== 'accounts') return c.json({ received: true, ignored: 'endpoint' });
    const id = event.related_object?.type === 'v2.core.account' ? event.related_object.id : null;
    const change = isAccountId(id) ? await syncSeller(c.env, id, event.type === 'v2.core.account.closed') : null;
    if (!change) return c.json({ received: true, ignored: 'account' });
    // their games just went off sale: the creator is told once, when it happens
    if (change.was && !change.ready) {
      await after(c, sellerStoppedMail(c.env, change.userId, change.status).catch((e) => console.error('selling account mail not sent', change.userId, String(e))));
    }
    return c.json({ received: true });
  }
  // A creator's sale comes from the connected-accounts endpoint and names the account it happened on; the platform's own
  // payments come from the platform's endpoint and name none. Anything else is not ours to act on.
  const account = event.account ? String(event.account) : null;
  if (account ? source !== 'connect' || !isAccountId(account) : source !== 'platform') return c.json({ received: true, ignored: 'endpoint' });
  if (account && !(await knownSellerAccount(c.env, account))) return c.json({ received: true, ignored: 'account' });
  if (!(await inboxStripeEvent(c.env, event))) return c.json({ received: true, duplicate: true });
  await after(c, processStripeEvent(c.env, event).catch((e) =>
    console.error('stripe event failed, retried by the job', event.id, (e as Error).message),
  ));
  return c.json({ received: true });
}

/**
 * GameJury zero-asset webhook receiver (`/webhooks/gamejury` & `/api/webhooks/gamejury`).
 * Enforces capped body reading, constant-time HMAC-SHA256 `X-Funnel-Signature: v1=<hex>` verification,
 * and `<= 300s` replay-window protection (`X-Funnel-Timestamp`). Callers fetch full reports back from
 * `GET /v1/reviews/{review_id}` rather than trusting inline assets.
 */
async function handleGameJuryWebhook(c: Ctx) {
  const secret = String(c.env.GAMEJURY_WEBHOOK_SECRET || '').trim();
  if (!secret) {
    return c.json({ error: 'GameJury webhook signing secret is not configured.', code: 'webhook_unconfigured' }, 503);
  }
  const body = await readWebhookText(c);
  if (body === null) return c.json({ error: 'Webhook payload too large.', code: 'too_large' }, 413);
  const verified = await verifyGameJuryWebhookSignature({
    rawBody: body,
    headers: c.req.raw.headers,
    webhookSecret: secret,
  });
  if (!verified.ok || !verified.envelope) {
    return c.json({ error: 'Invalid GameJury webhook signature.', code: verified.reason || 'invalid_signature' }, 401);
  }
  const reviewId = typeof verified.envelope.data?.review_id === 'string' ? verified.envelope.data.review_id : null;
  const sanitizeId = typeof verified.envelope.data?.sanitize_id === 'string' ? verified.envelope.data.sanitize_id : null;
  return c.json({
    received: true,
    event_id: verified.eventId,
    delivery_id: verified.deliveryId,
    event_type: verified.envelope.event_type,
    review_id: reviewId,
    ...(sanitizeId ? { sanitize_id: sanitizeId } : {}),
  });
}

// Canonical mounted router at /webhooks
export const webhooks = createRouter();
webhooks.post('/stripe', handleStripeWebhook);
webhooks.post('/gamejury', handleGameJuryWebhook);
webhooks.all('*', (c) => c.json({ error: 'Not found', code: 'not_found' }, 404));

// Legacy compatibility paths mounted inside /api (and /api/v1)
export const legacyWebhookRoutes = createRouter();
legacyWebhookRoutes.post('/stripe/webhook', handleStripeWebhook);
legacyWebhookRoutes.post('/webhooks/gamejury', handleGameJuryWebhook);

// Minimal Stripe client for the platform's own Stripe account (Horylo LLC sells every game, gift, build skill and creator
// license; creators are paid through Wise, src/payouts.ts): Checkout, refunds, and webhook signatures. No Connect.
import { AppError, type Env } from './env';
import { hmacHex, safeEqual } from './util';
import type {} from './sandbox/stage';

export const stripeReady = (env: Env) => !!env.STRIPE_SECRET_KEY;

// Every request names the API version it was written against, so a change to the account's default version in the
// Dashboard cannot change response shapes under this code. The webhook endpoint is created with the same version
// (docs/stripe.md), so event payloads match too. Upgrade both together.
export const STRIPE_API_VERSION = '2026-11-18.endive';

function encode(obj: Record<string, unknown>, prefix = '', out: string[] = []): string[] {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object') encode(v as Record<string, unknown>, key, out);
    else out.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
  }
  return out;
}

/** Options of a request: its idempotency key. */
export interface StripeOpts { idempotencyKey?: string }

/** The longest a request waits on a 429 before sending it again itself; longer waits go back to the caller. */
const MAX_INLINE_WAIT_MS = 5000;

/** Parses Stripe's Retry-After header (numeric seconds or HTTP-Date) into milliseconds, or 0 if absent/invalid. */
export function retryAfterMs(h: string | null, at = Date.now()): number {
  if (!h || !h.trim()) return 0;
  const n = Number(h);
  if (Number.isFinite(n)) return Math.max(0, n * 1000);
  const d = Date.parse(h);
  return Number.isFinite(d) ? Math.max(0, d - at) : 0;
}

export async function stripe<T = any>(env: Env, method: 'GET' | 'POST', path: string, params?: Record<string, unknown>, opts: StripeOpts | string = {}): Promise<T> {
  if (!env.STRIPE_SECRET_KEY) throw new AppError(503, 'Payments are not configured yet.', 'payments_unavailable');
  if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') {
    (await import('./sandbox/guards')).assertSandboxStripe(env);
  }
  const o: StripeOpts = typeof opts === 'string' ? { idempotencyKey: opts } : opts;
  const idempotencyKey = o.idempotencyKey;
  const qs = params ? encode(params).join('&') : '';
  // 'stripe_error': Stripe answered and refused, so nothing happened. 'stripe_unknown': no answer, a server error or a
  // request still in flight, so it may have gone through; retry with the same idempotency key to learn which.
  let r!: Response;
  // A 429 (rate limit, or a lock_timeout on an object another request holds) means Stripe did not run the request and
  // cached nothing under the idempotency key, so it is sent again, with the same key, after an exponential backoff with
  // jitter: twice at most, then the caller's own retry takes over (docs.stripe.com/rate-limits, error-low-level).
  for (let attempt = 0; ; attempt++) {
    try {
      const sbxFault = (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox')
        ? await (await import('./sandbox/mocks')).maybeSandboxTier1Fault(env, 'stripe')
        : null;
      r = sbxFault ?? await fetch(`${env.STRIPE_API_BASE}/v1${path}${method === 'GET' && qs ? '?' + qs : ''}`, {
        method,
        headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, 'stripe-version': STRIPE_API_VERSION, 'content-type': 'application/x-www-form-urlencoded', ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}) },
        body: method === 'POST' ? qs : undefined,
        // no answer within 30 s is treated as unknown: the caller retries with the same idempotency key (S5)
        signal: AbortSignal.timeout(30000),
      });
    } catch (e) {
      console.error(JSON.stringify({ event: 'stripe_unreachable', method, path, detail: String((e as Error)?.message || e).slice(0, 200) }));
      throw new AppError(502, 'The payment service could not be reached. Try again.', 'stripe_unknown');
    }
    // Stripe-Should-Retry (docs.stripe.com/error-low-level): false means do not send it again, whatever the status
    const shouldRetry = r.headers.get('stripe-should-retry');
    const retryable = r.status === 429 || r.status === 409 || (r.status >= 500 && (method === 'GET' || !!idempotencyKey || shouldRetry === 'true'));
    if (!retryable || attempt >= 2 || shouldRetry === 'false') break;
    // Retry-After is honoured (both numeric seconds and HTTP-Date): a wait longer than a request can hold is left to
    // the caller's own retry, which sees stripe_unknown
    const afterMs = retryAfterMs(r.headers.get('retry-after'));
    const wait = Math.max(500 * 2 ** attempt + Math.random() * 250, afterMs);
    if (wait > MAX_INLINE_WAIT_MS) break;
    await new Promise((ok) => setTimeout(ok, wait));
  }
  const j = await r.json<any>().catch(() => ({}));
  // Stripe-Should-Retry: false on a 409 or 429 is a final refusal (sending it again changes nothing); a 5xx stays unknown,
  // because the request may have run
  const final = r.headers.get('stripe-should-retry') === 'false' && r.status < 500;
  if (!r.ok) {
    console.error(JSON.stringify({ event: 'stripe_error', method, path, status: r.status, code: j?.error?.code ?? null, detail: String(j?.error?.message || `HTTP ${r.status}`).slice(0, 300) }));
    throw Object.assign(
      new AppError(502, 'The payment service could not complete this request. Try again.', r.status >= 500 || (!final && (r.status === 409 || r.status === 429)) ? 'stripe_unknown' : 'stripe_error'),
      { stripeCode: j?.error?.code as string | undefined },
    );
  }
  return j as T;
}

/** Stripe's own error code (balance_insufficient, …) on an error from stripe(), when it gave one. */
export const stripeCode = (e: unknown): string | undefined => (e as { stripeCode?: string } | null)?.stripeCode;

/** Verifies a Stripe webhook signature (t=…,v1=…) from the platform's one endpoint and returns the parsed event. */
export async function verifyWebhook(env: Env, payload: string, header: string | null): Promise<{ event: any }> {
  const secret = env.STRIPE_WEBHOOK_SECRET;
  if (!secret) throw new AppError(503, 'Webhook secret is not configured.');
  const parts = Object.fromEntries((header || '').split(',').map((p) => p.split('=') as [string, string]).filter((p) => p.length === 2).map(([k, v]) => [k.trim(), v.trim()]));
  const t = Number(parts.t);
  const sigs = (header || '').split(',').filter((p) => p.trim().startsWith('v1=')).map((p) => p.trim().slice(3));
  if (!t || !sigs.length || Math.abs(Date.now() / 1000 - t) > 300) throw new AppError(400, 'Bad signature timestamp.');
  const expect = await hmacHex(secret, `${t}.${payload}`);
  if (sigs.some((s) => safeEqual(s, expect))) {
    const event = JSON.parse(payload);
    if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') {
      (await import('./sandbox/guards')).assertSandboxStripeEvent(event);
    }
    return { event };
  }
  throw new AppError(400, 'Bad signature.');
}

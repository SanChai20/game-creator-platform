// Minimal Stripe client for the Connect + USD plan (docs/connect-usd.md): Checkout, refunds and webhook signatures, on the
// platform's own account (creator licences) and on creators' connected accounts (their direct sales of games and build
// skills: Connect, Accounts v2 with the Express Dashboard).
import { AppError, type Env } from './env';
import { hmacHex, safeEqual } from './util';
import type {} from './sandbox/stage';

export const stripeReady = (env: Env) => !!env.STRIPE_SECRET_KEY;

// Every request names the API version it was written against, so a change to the account's default version in the
// Dashboard cannot change response shapes under this code. The webhook endpoints are created with the same version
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

/** Options of a v1 request: its idempotency key, and the connected account it acts on (a creator's direct sale). */
export interface StripeOpts { idempotencyKey?: string; account?: string | null }
const ACCT = /^acct_[A-Za-z0-9]+$/;
export const isAccountId = (v: unknown): v is string => typeof v === 'string' && ACCT.test(v);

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

/**
 * Sends one request, v1 or v2. A failure throws an AppError whose code says what is known:
 * 'stripe_error': Stripe answered and refused, so nothing happened. 'stripe_unknown': no answer, a server error or a
 * request still in flight, so it may have gone through; retry with the same idempotency key to learn which.
 */
async function send<T>(env: Env, method: 'GET' | 'POST', path: string, url: string, body: string | undefined, headers: Record<string, string>, o: StripeOpts): Promise<T> {
  if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') {
    (await import('./sandbox/guards')).assertSandboxStripe(env);
  }
  let r!: Response;
  // A 429 (rate limit, or a lock_timeout on an object another request holds) means Stripe did not run the request and
  // cached nothing under the idempotency key, so it is sent again, with the same key, after an exponential backoff with
  // jitter: twice at most, then the caller's own retry takes over (docs.stripe.com/rate-limits, error-low-level).
  for (let attempt = 0; ; attempt++) {
    try {
      const sbxFault = (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox')
        ? await (await import('./sandbox/mocks')).maybeSandboxTier1Fault(env, 'stripe')
        : null;
      r = sbxFault ?? await fetch(url, {
        method,
        headers: {
          authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, 'stripe-version': STRIPE_API_VERSION, ...headers,
          ...(o.idempotencyKey ? { 'idempotency-key': o.idempotencyKey } : {}), ...(o.account ? { 'stripe-account': o.account } : {}),
        },
        body,
        // no answer within 30 s is treated as unknown: the caller retries with the same idempotency key (S5)
        signal: AbortSignal.timeout(30000),
      });
    } catch (e) {
      console.error(JSON.stringify({ event: 'stripe_unreachable', method, path, detail: String((e as Error)?.message || e).slice(0, 200) }));
      throw new AppError(502, 'The payment service could not be reached. Try again.', 'stripe_unknown');
    }
    // Stripe-Should-Retry (docs.stripe.com/error-low-level): false means do not send it again, whatever the status
    const shouldRetry = r.headers.get('stripe-should-retry');
    const retryable = r.status === 429 || r.status === 409 || (r.status >= 500 && (method === 'GET' || !!o.idempotencyKey || shouldRetry === 'true'));
    if (!retryable || attempt >= 2 || shouldRetry === 'false') break;
    // Retry-After is honoured (both numeric seconds and HTTP-Date): a wait longer than a request can hold is left to
    // the caller's own retry, which sees stripe_unknown
    const afterMs = retryAfterMs(r.headers.get('retry-after'));
    const wait = Math.max(500 * 2 ** attempt + Math.random() * 250, afterMs);
    if (wait > MAX_INLINE_WAIT_MS) break;
    await new Promise((ok) => setTimeout(ok, wait));
  }
  const j = await r.json<any>().catch(() => ({}));
  if (r.ok) return j as T;
  const message = String(j?.error?.message || `HTTP ${r.status}`);
  console.error(JSON.stringify({ event: 'stripe_error', method, path, status: r.status, code: j?.error?.code ?? null, detail: message.slice(0, 300) }));
  if (r.status === 400 || r.status === 403) {
    // A creator's account the key cannot reach (one from the other mode, such as a sandbox account under the live key, or
    // a closed one): the buyer is told plainly that this creator cannot sell now
    if (o.account && /(does not have access to account|permission to access account)/i.test(message))
      throw new AppError(409, 'This creator cannot take payments right now. Please try again later.', 'seller_unavailable');
    if (/\/core\/account/.test(path) && /permission to access account/i.test(message))
      throw new AppError(409, 'Your selling account was set up in the other payment mode (test or live), so it cannot be used now. Choose Change country to set up a new one.', 'seller_other_mode');
  }
  // Stripe-Should-Retry: false on a 409 or 429 is a final refusal (sending it again changes nothing); a 5xx stays unknown,
  // because the request may have run
  const final = r.headers.get('stripe-should-retry') === 'false' && r.status < 500;
  throw Object.assign(
    new AppError(502, 'The payment service could not complete this request. Try again.', r.status >= 500 || (!final && (r.status === 409 || r.status === 429)) ? 'stripe_unknown' : 'stripe_error'),
    { stripeCode: j?.error?.code as string | undefined },
  );
}

const configured = (env: Env) => { if (!env.STRIPE_SECRET_KEY) throw new AppError(503, 'Payments are not configured yet.', 'payments_unavailable'); };

/** Stripe's v1 API. With `account`, the request acts on that connected account (a creator's own sale). */
export async function stripe<T = any>(env: Env, method: 'GET' | 'POST', path: string, params?: Record<string, unknown>, opts: StripeOpts | string = {}): Promise<T> {
  configured(env);
  const o: StripeOpts = typeof opts === 'string' ? { idempotencyKey: opts } : opts;
  if (o.account != null && !isAccountId(o.account)) throw new Error('Bad connected account id.');
  const qs = params ? encode(params).join('&') : '';
  return send<T>(env, method, path, `${env.STRIPE_API_BASE}/v1${path}${method === 'GET' && qs ? '?' + qs : ''}`, method === 'POST' ? qs : undefined, { 'content-type': 'application/x-www-form-urlencoded' }, o);
}

/**
 * Stripe's v2 API (Accounts v2, creators' selling accounts): JSON bodies, the same key, version and error handling.
 * GET parameters go in the query string, with an array's values repeated (`include`).
 */
export async function stripeV2<T = any>(env: Env, method: 'GET' | 'POST', path: string, body?: Record<string, unknown>, idempotencyKey?: string): Promise<T> {
  configured(env);
  let url = `${env.STRIPE_API_BASE}/v2${path}`;
  if (method === 'GET' && body) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(body)) for (const x of Array.isArray(v) ? v : [v]) q.append(k, String(x));
    url += '?' + q.toString();
  }
  return send<T>(env, method, path, url, method === 'POST' ? JSON.stringify(body || {}) : undefined, method === 'POST' ? { 'content-type': 'application/json' } : {}, { idempotencyKey });
}

/** Stripe's own error code (insufficient_funds, charge_already_refunded, …) on an error from stripe(), when it gave one. */
export const stripeCode = (e: unknown): string | undefined => (e as { stripeCode?: string } | null)?.stripeCode;

/** Which endpoint signed a webhook: the platform's own payments, creators' connected accounts, or Accounts v2 changes. */
export type WebhookSource = 'platform' | 'connect' | 'accounts';

/** The signing secrets of the three endpoints; each is optional until its endpoint exists. */
export const webhookSecrets = (env: Env): [string, WebhookSource][] =>
  ([[env.STRIPE_WEBHOOK_SECRET, 'platform'], [env.STRIPE_CONNECT_WEBHOOK_SECRET, 'connect'], [env.STRIPE_ACCOUNTS_WEBHOOK_SECRET, 'accounts']] as [string | undefined, WebhookSource][])
    .filter((x): x is [string, WebhookSource] => !!x[0]);

/**
 * Verifies a Stripe webhook signature (t=…,v1=…) and returns the parsed event with the endpoint that signed it. Three
 * Stripe endpoints point at /api/stripe/webhook, each with its own signing secret (docs/stripe.md): the platform's
 * payments (creator licences), creators' connected accounts (their direct sales) and creators' Accounts v2 changes (thin
 * events). The caller only acts on an event the right endpoint signed.
 */
export async function verifyWebhook(env: Env, payload: string, header: string | null): Promise<{ event: any; source: WebhookSource }> {
  const secrets = webhookSecrets(env);
  if (!secrets.length) throw new AppError(503, 'Webhook secret is not configured.');
  const parts = Object.fromEntries((header || '').split(',').map((p) => p.split('=') as [string, string]).filter((p) => p.length === 2).map(([k, v]) => [k.trim(), v.trim()]));
  const t = Number(parts.t);
  const sigs = (header || '').split(',').filter((p) => p.trim().startsWith('v1=')).map((p) => p.trim().slice(3));
  if (!t || !sigs.length || Math.abs(Date.now() / 1000 - t) > 300) throw new AppError(400, 'Bad signature timestamp.');
  for (const [secret, source] of secrets) {
    const expect = await hmacHex(secret, `${t}.${payload}`);
    if (sigs.some((s) => safeEqual(s, expect))) return { event: JSON.parse(payload), source };
  }
  throw new AppError(400, 'Bad signature.');
}

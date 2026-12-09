// Minimal Stripe client: Checkout for creator licenses (the platform's own sales) and for creators' direct sales on their
// connected accounts (Connect, Accounts v2 with the Express Dashboard), plus webhook signatures.
import { AppError, type Env } from './env';
import { hmacHex, safeEqual } from './util';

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

/** Options of a v1 request: its idempotency key, and the connected account it acts on (a creator's direct sale). */
export interface StripeOpts { idempotencyKey?: string; account?: string | null }
const ACCT = /^acct_[A-Za-z0-9]+$/;
export const isAccountId = (v: unknown): v is string => typeof v === 'string' && ACCT.test(v);

export async function stripe<T = any>(env: Env, method: 'GET' | 'POST', path: string, params?: Record<string, unknown>, opts: StripeOpts | string = {}): Promise<T> {
  if (!env.STRIPE_SECRET_KEY) throw new AppError(503, 'Payments are not configured yet.', 'payments_unavailable');
  const o: StripeOpts = typeof opts === 'string' ? { idempotencyKey: opts } : opts;
  if (o.account != null && !isAccountId(o.account)) throw new Error('Bad connected account id.');
  const idempotencyKey = o.idempotencyKey;
  const qs = params ? encode(params).join('&') : '';
  // 'stripe_error': Stripe answered and refused, so nothing happened. 'stripe_unknown': no answer, a server error or a
  // request still in flight, so it may have gone through; retry with the same idempotency key to learn which.
  let r: Response;
  try {
    r = await fetch(`${env.STRIPE_API_BASE}/v1${path}${method === 'GET' && qs ? '?' + qs : ''}`, {
      method,
      headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, 'stripe-version': STRIPE_API_VERSION, 'content-type': 'application/x-www-form-urlencoded', ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}), ...(o.account ? { 'stripe-account': o.account } : {}) },
      body: method === 'POST' ? qs : undefined,
    });
  } catch (e) { throw new AppError(502, `Stripe could not be reached: ${(e as Error).message}`, 'stripe_unknown'); }
  const j = await r.json<any>().catch(() => ({}));
  // A creator's account the key cannot reach (one from the other mode, such as a sandbox account under the live key, or a
  // closed one): tell the buyer plainly instead of Stripe's text, which names the key
  if (o.account && (r.status === 400 || r.status === 403) && /(does not have access to account|permission to access account)/i.test(String(j?.error?.message || '')))
    throw new AppError(409, 'This creator cannot take payments right now. Please try again later.', 'seller_unavailable');
  if (!r.ok) throw Object.assign(new AppError(502, `Stripe: ${j?.error?.message || `HTTP ${r.status}`}`, r.status >= 500 || r.status === 409 || r.status === 429 ? 'stripe_unknown' : 'stripe_error'), { stripeCode: j?.error?.code as string | undefined });
  return j as T;
}

/** Stripe's own error code (balance_insufficient, …) on an error from stripe(), when it gave one. */
export const stripeCode = (e: unknown): string | undefined => (e as { stripeCode?: string } | null)?.stripeCode;

/**
 * Stripe's v2 API (Accounts v2 for creators' payout accounts): JSON bodies, the same key, version and error handling.
 * GET parameters go in the query string, with `include` repeated once per value.
 */
export async function stripeV2<T = any>(env: Env, method: 'GET' | 'POST', path: string, body?: Record<string, unknown>, idempotencyKey?: string): Promise<T> {
  if (!env.STRIPE_SECRET_KEY) throw new AppError(503, 'Payments are not configured yet.', 'payments_unavailable');
  let url = `${env.STRIPE_API_BASE}/v2${path}`;
  if (method === 'GET' && body) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(body)) for (const x of Array.isArray(v) ? v : [v]) q.append(k, String(x));
    url += '?' + q.toString();
  }
  let r: Response;
  try {
    r = await fetch(url, {
      method,
      headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, 'stripe-version': STRIPE_API_VERSION, ...(method === 'POST' ? { 'content-type': 'application/json' } : {}), ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}) },
      body: method === 'POST' ? JSON.stringify(body || {}) : undefined,
    });
  } catch (e) { throw new AppError(502, `Stripe could not be reached: ${(e as Error).message}`, 'stripe_unknown'); }
  const j = await r.json<any>().catch(() => ({}));
  // A creator's account from the other mode (a test account under the live key, or the reverse) answers "Permission
  // denied": say what it means instead of Stripe's text
  if (r.status === 403 && /\/core\/account/.test(path) && /permission to access account/i.test(String(j?.error?.message || '')))
    throw new AppError(409, 'Your selling account was set up in the other Stripe mode (test or live), so it cannot be used now. Choose Change country to set up a new one.', 'seller_other_mode');
  if (!r.ok) throw new AppError(502, `Stripe: ${j?.error?.message || `HTTP ${r.status}`}`, r.status >= 500 || r.status === 409 || r.status === 429 ? 'stripe_unknown' : 'stripe_error');
  return j as T;
}

/** What the platform needs to know about a creator's selling account (Accounts v2, merchant configuration). */
export interface SellerStatus { ready: boolean; requirements_due: boolean; closed: boolean }

/** Reads a creator's selling account back from Stripe: it can sell once card_payments is active. */
export async function sellerStatus(env: Env, account: string): Promise<SellerStatus> {
  const a = await stripeV2<any>(env, 'GET', `/core/accounts/${encodeURIComponent(account)}`, { include: ['configuration.merchant', 'requirements'] });
  // something the creator must provide now (Stripe's own reviews are not theirs to act on)
  const due = (a?.requirements?.entries || []).some((e: any) => e?.awaiting_action_from === 'user' && ['currently_due', 'past_due'].includes(String(e?.minimum_deadline?.status || '')));
  return { ready: a?.configuration?.merchant?.capabilities?.card_payments?.status === 'active' && !a?.closed, requirements_due: due, closed: !!a?.closed };
}

/** Which endpoint signed a webhook: the platform's own payments, creators' connected accounts, or Accounts v2 changes. */
export type WebhookSource = 'platform' | 'connect' | 'accounts';

/**
 * Verifies a Stripe webhook signature (t=…,v1=…) and returns the parsed event with the endpoint that signed it. Three
 * Stripe endpoints point at /api/stripe/webhook, each with its own signing secret (docs/stripe.md): the platform's
 * payments (creator licenses), creators' connected accounts (their direct sales) and creators' Accounts v2 changes (thin
 * events). The caller only acts on an event the right endpoint signed.
 */
export async function verifyWebhook(env: Env, payload: string, header: string | null): Promise<{ event: any; source: WebhookSource }> {
  const secrets = ([[env.STRIPE_WEBHOOK_SECRET, 'platform'], [env.STRIPE_CONNECT_WEBHOOK_SECRET, 'connect'], [env.STRIPE_ACCOUNTS_WEBHOOK_SECRET, 'accounts']] as [string | undefined, WebhookSource][])
    .filter((x): x is [string, WebhookSource] => !!x[0]);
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

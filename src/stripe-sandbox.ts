// Going live with Stripe: telling sandbox from live, and clearing what a sandbox left behind.
//
// A Stripe key says its mode in its prefix (sk_live_/rk_live_, sk_test_/rk_test_). Every webhook event says it too
// (`livemode`), so an event from the other mode (a sandbox endpoint still pointing at the site, or a key swapped without
// the webhook secrets) is ignored instead of granting games or licenses for test-card payments.
//
// Once the Worker runs on a live key, what the sandbox wrote is worthless and partly dangerous:
// - orders paid with test cards (Checkout Session ids start with cs_test_): the buyer got a game, build skill or license
//   for nothing, and the sale counts in the creator's figures;
// - creators' selling accounts opened in the sandbox (acct_… ids do not say their mode, so each one is looked up with the
//   live key: Stripe does not know a sandbox account there).
// An admin previews and clears these once (Admin, Overview). Each row is copied to stripe_sandbox_archive before it goes,
// nothing is deleted at Stripe, and a creator whose selling account was a sandbox one opens a live one from Earnings.
// Rows written in live mode are never touched: live Checkout Sessions are cs_live_.
import { AppError, type Env } from './env';
import { syncLicense } from './license';
import { STRIPE_API_VERSION } from './stripe';
import { now } from './util';

export type StripeMode = 'live' | 'test' | null;

/** The mode of the Worker's Stripe key, from its prefix; null when there is no key or it is not a Stripe one (local mocks). */
export function keyMode(env: Pick<Env, 'STRIPE_SECRET_KEY'>): StripeMode {
  const k = env.STRIPE_SECRET_KEY || '';
  return /^(sk|rk)_live_/.test(k) ? 'live' : /^(sk|rk)_test_/.test(k) ? 'test' : null;
}

/** Whether a webhook event is from the same mode as the key. An event or key whose mode is unknown passes. */
export function eventMatchesKey(env: Pick<Env, 'STRIPE_SECRET_KEY'>, event: { livemode?: unknown } | null | undefined): boolean {
  const m = keyMode(env);
  if (!m || typeof event?.livemode !== 'boolean') return true;
  return event.livemode === (m === 'live');
}

/**
 * True when the account is not one of this key's (a sandbox account looked up with the live key), false when it is;
 * anything else throws. Stripe answers an account from the other mode (or none at all) with "Permission denied" (403), the same answer a
 * key without Connect access would get, so that answer counts as "not this mode's" only after the key has read its own
 * connected accounts (once per lookup function): a broken key throws instead of making every account look missing.
 */
export type AccountLookup = (id: string) => Promise<boolean>;
export const stripeAccountMissing = (env: Env): AccountLookup => {
  const get = async (path: string) => {
    try {
      return await fetch(`${env.STRIPE_API_BASE}${path}`, { headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, 'stripe-version': STRIPE_API_VERSION } });
    } catch (e) { throw new AppError(502, `The payment service could not be reached: ${(e as Error).message}`, 'stripe_unknown'); }
  };
  let keyWorks: Promise<boolean> | null = null;
  return async (id) => {
    const r = await get(`/v2/core/accounts/${encodeURIComponent(id)}`);
    if (r.status === 404) return true;
    if (r.ok) return false;
    const j = await r.json<any>().catch(() => ({}));
    if (r.status === 401 || r.status === 403) {
      keyWorks ||= get('/v2/core/accounts?limit=1').then((x) => x.ok);
      if (await keyWorks) return true;
    }
    throw new AppError(502, `Stripe: ${j?.error?.message || `HTTP ${r.status}`} (looking up selling account ${id})`, 'stripe_unknown');
  };
};

const TEST_REF = "provider = 'stripe' AND provider_ref LIKE 'cs\\_test\\_%' ESCAPE '\\'";
const ORDERS = [
  { table: 'purchases', counter: 'sales', item: 'game' },
  { table: 'skill_purchases', counter: 'skill_sales', item: 'skill' },
] as const;

interface Order {
  id: string; user_id: string; owner_id: string; project_id: string; price_cents: number; net_cents: number; status: string;
  duplicate?: number; order_id?: string | null; payment_intent?: string | null; provider_ref?: string | null;
}
interface Found {
  orders: (Order & { table: 'purchases' | 'skill_purchases'; counter: string })[];
  licenses: { id: string; user_id: string; amount_cents: number; order_id: string | null; payment_intent: string | null; provider_ref: string | null }[];
  accounts: { id: string; stripe_account: string }[];
}

async function find(env: Env, lookup: AccountLookup): Promise<Found> {
  const orders: Found['orders'] = [];
  for (const o of ORDERS) {
    const rows = await env.DB.prepare(`SELECT * FROM ${o.table} WHERE ${TEST_REF}`).all<Order>();
    for (const r of rows.results) orders.push({ ...r, table: o.table, counter: o.counter });
  }
  const licenses = (await env.DB.prepare(`SELECT id, user_id, amount_cents, order_id, payment_intent, provider_ref FROM payments WHERE kind = 'creator_fee' AND ${TEST_REF}`).all<Found['licenses'][number]>()).results;
  const linked = (await env.DB.prepare('SELECT id, stripe_account FROM users WHERE stripe_account IS NOT NULL ORDER BY id').all<{ id: string; stripe_account: string }>()).results;
  const accounts: Found['accounts'] = [];
  for (const u of linked) if (await lookup(u.stripe_account)) accounts.push(u);
  return { orders, licenses, accounts };
}

export interface SandboxSummary {
  mode: StripeMode;
  /** false while the key is not a live one: nothing can be told apart or cleared yet */
  ready: boolean;
  games: number; skills: number; licenses: number; license_users: number; accounts: number;
}

function guard(env: Env) {
  const mode = keyMode(env);
  if (mode !== 'live') throw new AppError(409, 'Stripe is not running on a live key yet. Put the live restricted key (rk_live_…) in STRIPE_SECRET_KEY first, so sandbox data can be told apart from live data.', 'stripe_not_live');
}

/** What clearing would take out. Read-only. */
export async function sandboxSummary(env: Env, lookup: AccountLookup = stripeAccountMissing(env)): Promise<SandboxSummary> {
  const mode = keyMode(env);
  const empty = { games: 0, skills: 0, licenses: 0, license_users: 0, accounts: 0 };
  if (mode !== 'live') return { mode, ready: false, ...empty };
  const f = await find(env, lookup);
  return {
    mode, ready: true,
    games: f.orders.filter((o) => o.table === 'purchases').length, skills: f.orders.filter((o) => o.table === 'skill_purchases').length,
    licenses: f.licenses.length, license_users: new Set(f.licenses.map((x) => x.user_id)).size,
    accounts: f.accounts.length,
  };
}

/**
 * Clears the sandbox's rows (see the top of this file). Idempotent: a second run finds nothing. `licenses: false` keeps
 * licenses bought with test cards (the creators keep their console).
 */
export async function clearSandbox(env: Env, opts: { licenses: boolean }, lookup: AccountLookup = stripeAccountMissing(env)): Promise<SandboxSummary> {
  guard(env);
  const before = await sandboxSummary(env, lookup);
  const f = await find(env, lookup), t = now(), db = env.DB;

  const keep = (source: string, rows: Record<string, unknown>[]) => rows.map((r) =>
    db.prepare('INSERT INTO stripe_sandbox_archive (source, row_id, row, cleared_at) VALUES (?, ?, ?, ?)').bind(source, String(r.id ?? ''), JSON.stringify(r), t));

  // Orders paid with test cards: the order, any refund request, refund/order/session rows, and the game's sales counter it added to.
  for (const o of f.orders) {
    const row = await db.prepare(`SELECT * FROM ${o.table} WHERE id = ?`).bind(o.id).first<Record<string, unknown>>();
    if (!row) continue;
    const orderId = o.order_id ?? null;
    const paymentIntent = o.payment_intent ?? null;
    const providerRef = o.provider_ref ?? null;
    const requests = o.table === 'purchases' ? (await db.prepare('SELECT * FROM refund_requests WHERE purchase_id = ?').bind(o.id).all<Record<string, unknown>>()).results : [];
    const stripeRefundRows = (await db.prepare('SELECT * FROM stripe_refunds WHERE purchase_id = ?1 OR (?2 IS NOT NULL AND payment_intent = ?2)').bind(o.id, paymentIntent).all<Record<string, unknown>>()).results;
    const orderRows = (await db.prepare('SELECT * FROM orders WHERE (?1 IS NOT NULL AND id = ?1) OR (?2 IS NOT NULL AND session_id = ?2)').bind(orderId, providerRef).all<Record<string, unknown>>()).results;
    const checkoutRows = providerRef ? (await db.prepare('SELECT * FROM checkout_sessions WHERE id = ?1').bind(providerRef).all<Record<string, unknown>>()).results : [];
    await db.batch([
      ...keep(o.table, [row]), ...keep('refund_requests', requests),
      ...keep('stripe_refunds', stripeRefundRows), ...keep('orders', orderRows),
      ...keep('checkout_sessions', checkoutRows),
      ...(o.table === 'purchases' ? [db.prepare('DELETE FROM refund_requests WHERE purchase_id = ?').bind(o.id)] : []),
      db.prepare('DELETE FROM stripe_refunds WHERE purchase_id = ?1 OR (?2 IS NOT NULL AND payment_intent = ?2)').bind(o.id, paymentIntent),
      db.prepare('DELETE FROM orders WHERE (?1 IS NOT NULL AND id = ?1) OR (?2 IS NOT NULL AND session_id = ?2)').bind(orderId, providerRef),
      ...(providerRef ? [db.prepare('DELETE FROM checkout_sessions WHERE id = ?1').bind(providerRef)] : []),
      db.prepare(`DELETE FROM ${o.table} WHERE id = ?`).bind(o.id),
      ...(o.duplicate ? [] : [db.prepare(`UPDATE projects SET ${o.counter} = MAX(0, ${o.counter} - 1) WHERE id = ?`).bind(o.project_id)]),
    ]);
  }

  // Licenses bought with test cards; each account's license is then worked out again from the grants it has left.
  if (opts.licenses && f.licenses.length) {
    for (const lic of f.licenses) {
      const row = await db.prepare('SELECT * FROM payments WHERE id = ?').bind(lic.id).first<Record<string, unknown>>();
      if (!row) continue;
      const orderId = lic.order_id ?? null;
      const paymentIntent = lic.payment_intent ?? null;
      const providerRef = lic.provider_ref ?? null;
      const stripeRefundRows = paymentIntent ? (await db.prepare('SELECT * FROM stripe_refunds WHERE payment_intent = ?').bind(paymentIntent).all<Record<string, unknown>>()).results : [];
      const orderRows = (await db.prepare('SELECT * FROM orders WHERE (?1 IS NOT NULL AND id = ?1) OR (?2 IS NOT NULL AND session_id = ?2)').bind(orderId, providerRef).all<Record<string, unknown>>()).results;
      const checkoutRows = providerRef ? (await db.prepare('SELECT * FROM checkout_sessions WHERE id = ?1').bind(providerRef).all<Record<string, unknown>>()).results : [];
      await db.batch([
        ...keep('payments', [row]),
        ...keep('stripe_refunds', stripeRefundRows), ...keep('orders', orderRows),
        ...keep('checkout_sessions', checkoutRows),
        ...(paymentIntent ? [db.prepare('DELETE FROM stripe_refunds WHERE payment_intent = ?').bind(paymentIntent)] : []),
        db.prepare('DELETE FROM orders WHERE (?1 IS NOT NULL AND id = ?1) OR (?2 IS NOT NULL AND session_id = ?2)').bind(orderId, providerRef),
        ...(providerRef ? [db.prepare('DELETE FROM checkout_sessions WHERE id = ?1').bind(providerRef)] : []),
        db.prepare('DELETE FROM payments WHERE id = ?').bind(lic.id),
      ]);
    }
    for (const u of new Set(f.licenses.map((x) => x.user_id))) await syncLicense(env, u);
  }

  // Sandbox selling accounts are unlinked, and the creator opens a live one.
  for (const u of f.accounts) {
    const acct = await db.prepare('SELECT id, stripe_account, stripe_country, stripe_charges_enabled, stripe_requirements_due FROM users WHERE id = ?').bind(u.id).first<Record<string, unknown>>();
    await db.batch([
      ...keep('users.stripe_account', acct ? [acct] : []),
      db.prepare('UPDATE users SET stripe_account = NULL, stripe_country = NULL, stripe_charges_enabled = 0, stripe_requirements_due = 0 WHERE id = ? AND stripe_account = ?').bind(u.id, u.stripe_account),
    ]);
  }

  return before;
}

// Going live with Stripe: telling sandbox from live, and clearing what a sandbox left behind.
//
// A Stripe key says its mode in its prefix (sk_live_/rk_live_, sk_test_/rk_test_). Every webhook event says it too
// (`livemode`), so an event from the other mode (a sandbox endpoint still pointing at the site, or a key swapped without
// the webhook secrets) is ignored instead of granting games or licenses for test-card payments.
//
// Once the Worker runs on a live key, orders paid with test cards (Checkout Session ids start with cs_test_) are worthless
// and partly dangerous: the buyer got a game, build skill or license for nothing, and the sale counts in the creator's
// figures. An admin previews and clears these once (Admin, Overview). Each row is copied to stripe_sandbox_archive before
// it goes; nothing is deleted at Stripe. Rows written in live mode are never touched: live Checkout Sessions are cs_live_.
import { AppError, type Env } from './env';
import { syncLicense } from './license';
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
}

async function find(env: Env): Promise<Found> {
  const orders: Found['orders'] = [];
  for (const o of ORDERS) {
    const rows = await env.DB.prepare(`SELECT * FROM ${o.table} WHERE ${TEST_REF}`).all<Order>();
    for (const r of rows.results) orders.push({ ...r, table: o.table, counter: o.counter });
  }
  const licenses = (await env.DB.prepare(`SELECT id, user_id, amount_cents, order_id, payment_intent, provider_ref FROM payments WHERE kind = 'creator_fee' AND ${TEST_REF}`).all<Found['licenses'][number]>()).results;
  return { orders, licenses };
}

export interface SandboxSummary {
  mode: StripeMode;
  /** false while the key is not a live one: nothing can be told apart or cleared yet */
  ready: boolean;
  games: number; skills: number; licenses: number; license_users: number;
}

function guard(env: Env) {
  const mode = keyMode(env);
  if (mode !== 'live') throw new AppError(409, 'Stripe is not running on a live key yet. Put the live restricted key (rk_live_…) in STRIPE_SECRET_KEY first, so sandbox data can be told apart from live data.', 'stripe_not_live');
}

/** What clearing would take out. Read-only. */
export async function sandboxSummary(env: Env): Promise<SandboxSummary> {
  const mode = keyMode(env);
  const empty = { games: 0, skills: 0, licenses: 0, license_users: 0 };
  if (mode !== 'live') return { mode, ready: false, ...empty };
  const f = await find(env);
  return {
    mode, ready: true,
    games: f.orders.filter((o) => o.table === 'purchases').length, skills: f.orders.filter((o) => o.table === 'skill_purchases').length,
    licenses: f.licenses.length, license_users: new Set(f.licenses.map((x) => x.user_id)).size,
  };
}

/**
 * Clears the sandbox's rows (see the top of this file). Idempotent: a second run finds nothing. `licenses: false` keeps
 * licenses bought with test cards (the creators keep their console).
 */
export async function clearSandbox(env: Env, opts: { licenses: boolean }): Promise<SandboxSummary> {
  guard(env);
  const before = await sandboxSummary(env);
  const f = await find(env), t = now(), db = env.DB;

  const owners = [...new Set(f.orders.map((o) => o.owner_id).filter(Boolean))];
  if (owners.length) {
    const ownersJson = JSON.stringify(owners);
    const hasOpenOrPaidPayout = await db.prepare(
      "SELECT 1 FROM payouts WHERE user_id IN (SELECT value FROM json_each(?)) AND status NOT IN ('canceled', 'failed', 'returned') LIMIT 1"
    ).bind(ownersJson).first();
    const hasLedgerPayout = hasOpenOrPaidPayout || await db.prepare(
      "SELECT 1 FROM creator_ledger WHERE user_id IN (SELECT value FROM json_each(?)) AND kind = 'payout' LIMIT 1"
    ).bind(ownersJson).first();
    if (hasLedgerPayout) {
      throw new AppError(409, 'Cannot clear sandbox ledger rows because an affected creator has an open or paid withdrawal.', 'sandbox_payout_conflict');
    }
  }

  const keep = (source: string, rows: Record<string, unknown>[]) => rows.map((r) =>
    db.prepare('INSERT INTO stripe_sandbox_archive (source, row_id, row, cleared_at) VALUES (?, ?, ?, ?)').bind(source, String(r.id ?? ''), JSON.stringify(r), t));

  // Orders paid with test cards: the order, any refund request, ledger/journal/refund/order/session rows, and the game's sales counter it added to.
  for (const o of f.orders) {
    const row = await db.prepare(`SELECT * FROM ${o.table} WHERE id = ?`).bind(o.id).first<Record<string, unknown>>();
    if (!row) continue;
    const orderId = o.order_id ?? null;
    const paymentIntent = o.payment_intent ?? null;
    const providerRef = o.provider_ref ?? null;
    const requests = o.table === 'purchases' ? (await db.prepare('SELECT * FROM refund_requests WHERE purchase_id = ?').bind(o.id).all<Record<string, unknown>>()).results : [];
    const ledgerWhere = "ref = ?1 OR ref = 'takedown_fee:' || ?1 OR substr(ref, 1, length(?1) + 14) = 'takedown_fee:' || ?1 || ':'";
    const journalWhere = "ref = ?1 OR ref = 'back:' || ?1 OR ref = 'takedown_fee:' || ?1 OR substr(ref, 1, length(?1) + 14) = 'takedown_fee:' || ?1 || ':' OR ref = 'back:takedown_fee:' || ?1 OR substr(ref, 1, length(?1) + 19) = 'back:takedown_fee:' || ?1 || ':'";
    const ledgerRows = (await db.prepare(`SELECT * FROM creator_ledger WHERE ${ledgerWhere}`).bind(o.id).all<Record<string, unknown>>()).results;
    const journalRows = (await db.prepare(`SELECT * FROM finance_journal WHERE ${journalWhere}`).bind(o.id).all<Record<string, unknown>>()).results;
    const stripeRefundRows = (await db.prepare('SELECT * FROM stripe_refunds WHERE purchase_id = ?1 OR (?2 IS NOT NULL AND payment_intent = ?2)').bind(o.id, paymentIntent).all<Record<string, unknown>>()).results;
    const orderRows = (await db.prepare('SELECT * FROM orders WHERE (?1 IS NOT NULL AND id = ?1) OR (?2 IS NOT NULL AND session_id = ?2)').bind(orderId, providerRef).all<Record<string, unknown>>()).results;
    const checkoutRows = providerRef ? (await db.prepare('SELECT * FROM checkout_sessions WHERE id = ?1').bind(providerRef).all<Record<string, unknown>>()).results : [];
    await db.batch([
      ...keep(o.table, [row]), ...keep('refund_requests', requests),
      ...keep('creator_ledger', ledgerRows), ...keep('finance_journal', journalRows),
      ...keep('stripe_refunds', stripeRefundRows), ...keep('orders', orderRows),
      ...keep('checkout_sessions', checkoutRows),
      ...(o.table === 'purchases' ? [db.prepare('DELETE FROM refund_requests WHERE purchase_id = ?').bind(o.id)] : []),
      db.prepare(`DELETE FROM creator_ledger WHERE ${ledgerWhere}`).bind(o.id),
      db.prepare(`DELETE FROM finance_journal WHERE ${journalWhere}`).bind(o.id),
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
      const journalRows = (await db.prepare('SELECT * FROM finance_journal WHERE ref = ?').bind(lic.id).all<Record<string, unknown>>()).results;
      const stripeRefundRows = paymentIntent ? (await db.prepare('SELECT * FROM stripe_refunds WHERE payment_intent = ?').bind(paymentIntent).all<Record<string, unknown>>()).results : [];
      const orderRows = (await db.prepare('SELECT * FROM orders WHERE (?1 IS NOT NULL AND id = ?1) OR (?2 IS NOT NULL AND session_id = ?2)').bind(orderId, providerRef).all<Record<string, unknown>>()).results;
      const checkoutRows = providerRef ? (await db.prepare('SELECT * FROM checkout_sessions WHERE id = ?1').bind(providerRef).all<Record<string, unknown>>()).results : [];
      await db.batch([
        ...keep('payments', [row]), ...keep('finance_journal', journalRows),
        ...keep('stripe_refunds', stripeRefundRows), ...keep('orders', orderRows),
        ...keep('checkout_sessions', checkoutRows),
        db.prepare('DELETE FROM finance_journal WHERE ref = ?').bind(lic.id),
        ...(paymentIntent ? [db.prepare('DELETE FROM stripe_refunds WHERE payment_intent = ?').bind(paymentIntent)] : []),
        db.prepare('DELETE FROM orders WHERE (?1 IS NOT NULL AND id = ?1) OR (?2 IS NOT NULL AND session_id = ?2)').bind(orderId, providerRef),
        ...(providerRef ? [db.prepare('DELETE FROM checkout_sessions WHERE id = ?1').bind(providerRef)] : []),
        db.prepare('DELETE FROM payments WHERE id = ?').bind(lic.id),
      ]);
    }
    for (const u of new Set(f.licenses.map((x) => x.user_id))) await syncLicense(env, u);
  }

  return before;
}

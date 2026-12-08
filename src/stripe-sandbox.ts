// Going live with Stripe: telling sandbox from live, and clearing what a sandbox left behind.
//
// A Stripe key says its mode in its prefix (sk_live_/rk_live_, sk_test_/rk_test_). Every webhook event says it too
// (`livemode`), so an event from the other mode (a sandbox endpoint still pointing at the site, or a key swapped without
// the webhook secrets) is ignored instead of granting games or licenses for test-card payments.
//
// Once the Worker runs on a live key, what the sandbox wrote is worthless and partly dangerous:
// - orders paid with test cards (Checkout Session ids start with cs_test_): the buyer got a game, build skill or license
//   for nothing, and the creator a credit that automatic payouts would pay out in real money;
// - creator payout accounts created in the sandbox (acct_… ids do not say their mode, so each one is looked up with the
//   live key: Stripe answers 404 for a sandbox account), and the sandbox withdrawals made to them.
// An admin previews and clears these once (Admin, Overview). Each row is copied to stripe_sandbox_archive before it goes,
// the ledger rows that belong to it go with it (so balances come out as if the sandbox never happened), and a creator whose
// payout account was a sandbox one sets up a live one from Earnings. Rows written in live mode are never touched: live
// Checkout Sessions are cs_live_, and live accounts are found by the lookup.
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

/** True when Stripe does not know the account under the current key (404), false when it does; anything else throws. */
export type AccountLookup = (id: string) => Promise<boolean>;
export const stripeAccountMissing = (env: Env): AccountLookup => async (id) => {
  let r: Response;
  try {
    r = await fetch(`${env.STRIPE_API_BASE}/v2/core/accounts/${encodeURIComponent(id)}`, { headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, 'stripe-version': STRIPE_API_VERSION } });
  } catch (e) { throw new AppError(502, `Stripe could not be reached: ${(e as Error).message}`, 'stripe_unknown'); }
  if (r.status === 404) return true;
  if (r.ok) return false;
  const j = await r.json<any>().catch(() => ({}));
  throw new AppError(502, `Stripe: ${j?.error?.message || `HTTP ${r.status}`} (looking up payout account ${id})`, 'stripe_unknown');
};

const TEST_REF = "provider = 'stripe' AND provider_ref LIKE 'cs\\_test\\_%' ESCAPE '\\'";
const ORDERS = [
  { table: 'purchases', counter: 'sales', item: 'game' },
  { table: 'skill_purchases', counter: 'skill_sales', item: 'skill' },
] as const;

interface Order { id: string; user_id: string; owner_id: string; project_id: string; price_cents: number; net_cents: number; status: string; duplicate?: number }
interface Found {
  orders: (Order & { table: 'purchases' | 'skill_purchases'; counter: string })[];
  licenses: { id: string; user_id: string; amount_cents: number }[];
  accounts: { id: string; stripe_account: string }[];
  withdrawals: { id: string; user_id: string; amount_cents: number; status: string }[];
}

async function find(env: Env, lookup: AccountLookup): Promise<Found> {
  const orders: Found['orders'] = [];
  for (const o of ORDERS) {
    const rows = await env.DB.prepare(`SELECT * FROM ${o.table} WHERE ${TEST_REF}`).all<Order>();
    for (const r of rows.results) orders.push({ ...r, table: o.table, counter: o.counter });
  }
  const licenses = (await env.DB.prepare(`SELECT id, user_id, amount_cents FROM payments WHERE kind = 'creator_fee' AND ${TEST_REF}`).all<Found['licenses'][number]>()).results;
  const linked = (await env.DB.prepare('SELECT id, stripe_account FROM users WHERE stripe_account IS NOT NULL ORDER BY id').all<{ id: string; stripe_account: string }>()).results;
  const accounts: Found['accounts'] = [];
  for (const u of linked) if (await lookup(u.stripe_account)) accounts.push(u);
  const withdrawals: Found['withdrawals'] = [];
  for (const u of accounts) {
    const rows = await env.DB.prepare("SELECT id, user_id, amount_cents, status FROM withdrawals WHERE user_id = ? AND method = 'stripe'").bind(u.id).all<Found['withdrawals'][number]>();
    withdrawals.push(...rows.results);
  }
  return { orders, licenses, accounts, withdrawals };
}

async function ledgerFor(env: Env, refs: string[]): Promise<{ n: number; cents: number }> {
  if (!refs.length) return { n: 0, cents: 0 };
  const r = await env.DB.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS cents FROM ledger WHERE ref IN (SELECT value FROM json_each(?))').bind(JSON.stringify(refs)).first<{ n: number; cents: number }>();
  return { n: r?.n || 0, cents: r?.cents || 0 };
}

export interface SandboxSummary {
  mode: StripeMode;
  /** false while the key is not a live one: nothing can be told apart or cleared yet */
  ready: boolean;
  games: number; skills: number; licenses: number; license_users: number;
  accounts: number; withdrawals: number;
  /** ledger rows that go with them, and their sum: what creators' balances change by (negative: balances go down) */
  ledger_rows: number; balance_change_cents: number;
}

function guard(env: Env) {
  const mode = keyMode(env);
  if (mode !== 'live') throw new AppError(409, 'Stripe is not running on a live key yet. Put the live restricted key (rk_live_…) in STRIPE_SECRET_KEY first, so sandbox data can be told apart from live data.', 'stripe_not_live');
}

/** What clearing would take out. Read-only. */
export async function sandboxSummary(env: Env, lookup: AccountLookup = stripeAccountMissing(env)): Promise<SandboxSummary> {
  const mode = keyMode(env);
  const empty = { games: 0, skills: 0, licenses: 0, license_users: 0, accounts: 0, withdrawals: 0, ledger_rows: 0, balance_change_cents: 0 };
  if (mode !== 'live') return { mode, ready: false, ...empty };
  const f = await find(env, lookup);
  const l = await ledgerFor(env, [...f.orders.map((o) => o.id), ...f.withdrawals.map((w) => w.id)]);
  return {
    mode, ready: true,
    games: f.orders.filter((o) => o.table === 'purchases').length, skills: f.orders.filter((o) => o.table === 'skill_purchases').length,
    licenses: f.licenses.length, license_users: new Set(f.licenses.map((x) => x.user_id)).size,
    accounts: f.accounts.length, withdrawals: f.withdrawals.length,
    ledger_rows: l.n, balance_change_cents: -l.cents,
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

  // Orders paid with test cards: the order, the ledger rows it made (sale, refund, dispute, fees, reversals), any refund
  // request, and the game's sales counter it added to.
  for (const o of f.orders) {
    const row = await db.prepare(`SELECT * FROM ${o.table} WHERE id = ?`).bind(o.id).first<Record<string, unknown>>();
    if (!row) continue;
    const ledger = (await db.prepare('SELECT * FROM ledger WHERE ref = ?').bind(o.id).all<Record<string, unknown>>()).results;
    const requests = o.table === 'purchases' ? (await db.prepare('SELECT * FROM refund_requests WHERE purchase_id = ?').bind(o.id).all<Record<string, unknown>>()).results : [];
    await db.batch([
      ...keep(o.table, [row]), ...keep('ledger', ledger), ...keep('refund_requests', requests),
      db.prepare('DELETE FROM ledger WHERE ref = ?').bind(o.id),
      ...(o.table === 'purchases' ? [db.prepare('DELETE FROM refund_requests WHERE purchase_id = ?').bind(o.id)] : []),
      db.prepare(`DELETE FROM ${o.table} WHERE id = ?`).bind(o.id),
      ...(o.duplicate ? [] : [db.prepare(`UPDATE projects SET ${o.counter} = MAX(0, ${o.counter} - 1) WHERE id = ?`).bind(o.project_id)]),
    ]);
  }

  // Licenses bought with test cards; each account's license is then worked out again from the grants it has left.
  if (opts.licenses && f.licenses.length) {
    const rows = (await db.prepare('SELECT * FROM payments WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(f.licenses.map((x) => x.id))).all<Record<string, unknown>>()).results;
    await db.batch([...keep('payments', rows), db.prepare('DELETE FROM payments WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(f.licenses.map((x) => x.id)))]);
    for (const u of new Set(f.licenses.map((x) => x.user_id))) await syncLicense(env, u);
  }

  // Sandbox payout accounts: their withdrawals (Transfers that moved only test money) and the ledger rows those made go,
  // so the money they took off a balance comes back; then the account is unlinked and the creator sets up a live one.
  for (const u of f.accounts) {
    const ws = f.withdrawals.filter((w) => w.user_id === u.id).map((w) => w.id);
    const wrows = ws.length ? (await db.prepare('SELECT * FROM withdrawals WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(ws)).all<Record<string, unknown>>()).results : [];
    const ledger = ws.length ? (await db.prepare('SELECT * FROM ledger WHERE ref IN (SELECT value FROM json_each(?))').bind(JSON.stringify(ws)).all<Record<string, unknown>>()).results : [];
    const acct = await db.prepare('SELECT id, stripe_account, payout_country, stripe_payouts_enabled FROM users WHERE id = ?').bind(u.id).first<Record<string, unknown>>();
    await db.batch([
      ...keep('withdrawals', wrows), ...keep('ledger', ledger), ...keep('users.stripe_account', acct ? [acct] : []),
      ...(ws.length ? [
        db.prepare('DELETE FROM ledger WHERE ref IN (SELECT value FROM json_each(?))').bind(JSON.stringify(ws)),
        db.prepare('DELETE FROM withdrawals WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(ws)),
      ] : []),
      db.prepare('UPDATE users SET stripe_account = NULL, payout_country = NULL, stripe_payouts_enabled = 0 WHERE id = ? AND stripe_account = ?').bind(u.id, u.stripe_account),
    ]);
  }
  return before;
}

// Creator licenses. The console, publishing and (when the admin asks for it) creating projects need one.
//
// Two kinds, both one-time payments (never a subscription):
//   term      valid for `license_term_days` days from the moment it is granted (365 by default), `license_term_cents`
//   lifetime  never expires, `license_lifetime_cents`
// They cannot be turned into each other, and while one is still valid the account cannot buy either kind. A term license
// that ran out is no license: the account buys again, either kind. A price of 0 makes that kind free: asking for it
// grants it at once, with no checkout.
//
// Each grant is a `payments` row (kind creator_fee) with its plan and end. The account's license (users.creator_plan,
// users.creator_until) is recomputed from the rows still paid, so a refund or dispute of one grant leaves any other.
import type { Env, User } from './env';
import type { Settings } from './settings';
import { now, rid } from './util';
import { journal } from './earnings';
import { CURRENCY } from './money';

export const PLANS = ['term', 'lifetime'] as const;
export type Plan = (typeof PLANS)[number];
export const isPlan = (p: unknown): p is Plan => p === 'term' || p === 'lifetime';

export interface License { active: boolean; plan: Plan | null; until: number | null; since: number | null; expired: boolean }

const DAY = 86400000;

/** What an account's stored columns mean at time `at`. */
export function licenseOf(u: { creator?: number | boolean | null; creator_plan?: string | null; creator_until?: number | null; creator_since?: number | null }, at = now()): License {
  const plan = u.creator ? (isPlan(u.creator_plan) ? u.creator_plan : 'lifetime') : null;
  const until = plan === 'term' ? Number(u.creator_until) || 0 : null;
  const active = plan === 'lifetime' || (plan === 'term' && (until as number) > at);
  return { active, plan, until, since: u.creator_since ?? null, expired: plan === 'term' && !active };
}

/** The account as the rest of the platform sees it: `creator` is 1 only while the license is valid. */
export function withLicense<T extends User | null>(u: T, at = now()): T {
  if (!u) return u;
  return { ...u, creator: licenseOf(u, at).active ? 1 : 0, creator_licensed: u.creator };
}

export interface Offer { plan: Plan; cents: number; days: number | null }
export function offers(s: Settings): Offer[] {
  return [
    { plan: 'term', cents: s.license_term_cents, days: Math.max(1, s.license_term_days) },
    { plan: 'lifetime', cents: s.license_lifetime_cents, days: null },
  ];
}
export const offerOf = (s: Settings, plan: Plan) => offers(s).find((o) => o.plan === plan)!;
export const planName = (plan: Plan, days: number | null) => plan === 'lifetime' ? 'lifetime creator license' : `${days === 365 ? '1-year' : `${days}-day`} creator license`;

/** The license that a set of paid grants adds up to: lifetime wins; otherwise the term grant that ends last. */
export function licenseFromGrants(rows: { plan: string | null; expires_at: number | null }[]): { creator: 0 | 1; plan: Plan | null; until: number | null } {
  if (!rows.length) return { creator: 0, plan: null, until: null };
  if (rows.some((r) => r.plan !== 'term')) return { creator: 1, plan: 'lifetime', until: null };
  return { creator: 1, plan: 'term', until: Math.max(...rows.map((r) => Number(r.expires_at) || 0)) };
}

/** Recomputes an account's license from its paid grants. */
export async function syncLicense(env: Env, userId: string): Promise<void> {
  const rows = await env.DB.prepare("SELECT plan, expires_at FROM payments WHERE user_id = ? AND kind = 'creator_fee' AND status = 'paid'").bind(userId).all<{ plan: string | null; expires_at: number | null }>();
  const l = licenseFromGrants(rows.results);
  await env.DB.prepare('UPDATE users SET creator = ?, creator_plan = ?, creator_until = ?, creator_since = CASE WHEN ? = 1 THEN COALESCE(creator_since, ?) ELSE creator_since END WHERE id = ?')
    .bind(l.creator, l.plan, l.until, l.creator, now(), userId).run();
}

/** The license an account holds right now, read from the database. */
export async function currentLicense(env: Env, userId: string): Promise<License> {
  const u = await env.DB.prepare('SELECT creator, creator_plan, creator_until, creator_since FROM users WHERE id = ?').bind(userId).first<any>();
  return licenseOf(u || {});
}

export type GrantResult = 'granted' | 'exists' | 'already_licensed';

/**
 * Grants a license for a payment (or a free or admin grant). Idempotent on `ref`. A paid grant for an account that already
 * holds a valid license (two checkouts open at once) is not applied: the caller refunds it. Admin grants always apply.
 */
export async function grantLicense(env: Env, s: Settings, userId: string, plan: Plan, provider: string, ref: string, amount: number, force = false, money: { currency?: string; taxCents?: number; orderId?: string | null; presentment?: { currency: string; amount: number } | null } = {}): Promise<GrantResult> {
  const recorded = async () => !!(await env.DB.prepare('SELECT 1 FROM payments WHERE provider_ref = ?').bind(ref).first());
  // 'already_licensed' makes the caller refund this payment, so it is only ever answered after reading the payment's own
  // ref again: the license that is already valid may be this very payment, recorded a moment ago by the webhook or the
  // return page (audit R03/E01). Only a different paid payment makes this one a duplicate.
  const duplicate = async (): Promise<GrantResult> => (await recorded()) ? 'exists' : 'already_licensed';
  if (await recorded()) return 'exists';
  if (!force && (await currentLicense(env, userId)).active) return duplicate();
  const at = now(), expires = plan === 'term' ? at + offerOf(s, 'term').days! * DAY : null;
  // The check above and this insert are one decision: two checkouts completing at the same moment (or the webhook and
  // the return page for two tabs) both pass the read, so the insert itself also refuses when a valid grant is already on
  // record. The loser is reported as already licensed, and its payment is given back by the caller.
  let r: { meta: { changes?: number } };
  const id = 'pay_' + rid(16), currency = (money.currency || 'gbp').toLowerCase();
  try {
    // a license is Horylo's own sale, in GBP (payments v7.3): no creator share. A paid GBP license is booked in the same
    // batch: the money in Stripe's balance against licence revenue and any tax in it (re-verification F16).
    const ins = env.DB.prepare(`INSERT INTO payments (id, user_id, kind, amount_cents, provider, provider_ref, status, plan, expires_at, created_at, currency, order_id, presentment_currency, presentment_amount)
        SELECT ?1, ?2, 'creator_fee', ?3, ?4, ?5, 'paid', ?6, ?7, ?8, ?10, ?11, ?12, ?13
        WHERE ?9 = 1 OR NOT EXISTS (SELECT 1 FROM payments WHERE user_id = ?2 AND kind = 'creator_fee' AND status = 'paid' AND (plan IS NOT 'term' OR expires_at > ?8))`)
      .bind(id, userId, amount, provider, ref, plan, expires, at, force ? 1 : 0, currency, money.orderId || null, money.presentment?.currency?.toLowerCase() || null, money.presentment?.amount ?? null);
    const book = provider === 'stripe' && amount > 0 && currency === CURRENCY ? licenseSaleLines(amount, money.taxCents || 0) : null;
    [r] = await env.DB.batch([ins, ...(book ? journal(env, id, 'license_sale', book, { evidence: `stripe checkout ${ref}`, at, guard: { sql: 'EXISTS (SELECT 1 FROM payments WHERE id = ?)', args: [id] } }) : [])]);
  } catch (e) {
    // the same payment applied twice at once (webhook and return page): the other call recorded it
    if (/UNIQUE/i.test(String((e as Error).message))) return 'exists';
    throw e;
  }
  if (!r.meta.changes) return duplicate();
  await syncLicense(env, userId);
  return 'granted';
}

/** The journal lines of a paid GBP license: Stripe's balance against licence revenue, tax apart. */
export function licenseSaleLines(amount: number, tax: number): [string, number][] {
  const t = Math.max(0, Math.min(amount, tax));
  return [['stripe_clearing', amount], ['tax_payable', -t], ['platform_license', -(amount - t)]];
}

/** Books a lost or won dispute of a paid license sale once: a lost one takes out what is still booked for the sale
 *  (the sale less any refunds booked), a won one puts that back. Nothing for a grant that was never booked (admin, free,
 *  other currencies). */
export async function bookLicenseChange(env: Env, paymentId: string, kind: 'license_dispute' | 'license_dispute_won'): Promise<void> {
  if (!(await env.DB.prepare('SELECT 1 FROM finance_journal WHERE entry = ?').bind(`${paymentId}:license_sale`).first())) return;
  const q = kind === 'license_dispute'
    ? 'SELECT account, -SUM(amount) AS amount FROM finance_journal WHERE ref = ? GROUP BY account'
    : "SELECT account, -amount AS amount FROM finance_journal WHERE entry = ? || ':license_dispute'";
  const rows = (await env.DB.prepare(q).bind(paymentId).all<{ account: string; amount: number }>()).results;
  // nothing left to book (a dispute on a sale already refunded in full, a won dispute never lost) is no statement at all:
  // D1 refuses an empty batch (re-verification F18)
  const stmts = journal(env, paymentId, kind, rows.map((x) => [x.account, x.amount] as [string, number]));
  if (stmts.length) await env.DB.batch(stmts);
}

/**
 * Books each refund of a paid license sale once, from Stripe's own refunds (stripe_refunds): the refunded part out of
 * Stripe's balance against licence revenue, tax in proportion (re-verification F16, 10 LC5q). A partial refund keeps the
 * license; a refund that later fails is put back. A duplicate payment booked with its refund already adds nothing.
 */
export async function bookLicenseRefunds(env: Env, paymentId: string, pi: string): Promise<number> {
  const sale = (await env.DB.prepare('SELECT account, amount FROM finance_journal WHERE entry = ?').bind(`${paymentId}:license_sale`).all<{ account: string; amount: number }>()).results;
  if (!sale.length || await env.DB.prepare('SELECT 1 FROM finance_journal WHERE entry = ?').bind(`${paymentId}:license_refund`).first()) return 0;
  const amount = sale.find((x) => x.account === 'stripe_clearing')?.amount || 0, tax = -(sale.find((x) => x.account === 'tax_payable')?.amount || 0);
  if (amount <= 0) return 0;
  const refunds = (await env.DB.prepare("SELECT id, amount, status FROM stripe_refunds WHERE payment_intent = ? AND COALESCE(lower(currency), ?2) = ?2 ORDER BY created_at, id").bind(pi, CURRENCY).all<{ id: string; amount: number; status: string }>()).results;
  const booked = new Set((await env.DB.prepare("SELECT DISTINCT kind FROM finance_journal WHERE ref = ? AND kind LIKE 'license_refund%'").bind(paymentId).all<{ kind: string }>()).results.map((x) => x.kind));
  const stmts = [];
  for (const r of refunds) {
    const part = Math.max(0, Math.min(amount, r.amount)), t = Math.round(tax * part / amount);
    const lines: [string, number][] = [['stripe_clearing', -part], ['tax_payable', t], ['platform_license', part - t]];
    if (r.status === 'succeeded' && !booked.has(`license_refund:${r.id}`)) stmts.push(...journal(env, paymentId, `license_refund:${r.id}`, lines, { evidence: `stripe refund ${r.id}` }));
    else if ((r.status === 'failed' || r.status === 'canceled') && booked.has(`license_refund:${r.id}`) && !booked.has(`license_refund_failed:${r.id}`))
      stmts.push(...journal(env, paymentId, `license_refund_failed:${r.id}`, lines.map(([a, v]) => [a, -v] as [string, number]), { evidence: `stripe refund ${r.id} ${r.status}` }));
  }
  if (stmts.length) await env.DB.batch(stmts);
  return stmts.length;
}

/** Takes an account's license away (admin): every grant is marked revoked, the payments stay on record. */
export async function revokeLicense(env: Env, userId: string): Promise<void> {
  await env.DB.prepare("UPDATE payments SET status = 'revoked' WHERE user_id = ? AND kind = 'creator_fee' AND status = 'paid'").bind(userId).run();
  await syncLicense(env, userId);
}

/** What the web app gets: the license and, while there is none, what can be bought. */
export function licenseView(u: User, s: Settings, payments: boolean) {
  const l = licenseOf({ ...u, creator: u.creator_licensed ?? u.creator });
  return { license: l, offers: l.active ? [] : offers(s), payments };
}

export { offersText } from './mcp/services';

/** An account's license as agents read it. */
export function licenseText(u: User): string {
  const l = licenseOf({ ...u, creator: u.creator_licensed ?? u.creator });
  if (l.active) return l.plan === 'lifetime' ? 'active: lifetime, never expires' : `active: time-limited, valid until ${new Date(l.until!).toISOString().slice(0, 10)}`;
  return l.expired ? `expired on ${new Date(l.until!).toISOString().slice(0, 10)}` : 'none';
}

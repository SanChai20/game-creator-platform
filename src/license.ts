// Creator licenses. Creating and publishing free games, using the Console, and using the Workbench need no creator
// license. A creator license covers paid games (price_cents > 0), paid build skills (skill_price_cents > 0), paid
// promotions (sales, free trials, discount codes/keys, bundles), earnings & payouts, the Creator AI Assistant, inviting
// team members, and hosting Game Jams/festivals.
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
import { AppError, type Env, type User } from './env';
import { getSettings, type Settings } from './settings';
import { now, rid } from './util';
import { journal, normalizeCountry } from './earnings';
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
  await syncLicenseStmt(env, userId).run();
}

/**
 * The same recomputation as one statement (licenseFromGrants in SQL), so it can go in the batch that changes a grant
 * (review v1 P1-06: a Worker stopped between recording a paid grant and updating the account left a paid license that
 * was never granted, or a charged-back one still granted).
 */
export function syncLicenseStmt(env: Env, userId: string) {
  const paid = "FROM payments WHERE user_id = ?1 AND kind = 'creator_fee' AND status = 'paid'";
  return env.DB.prepare(`UPDATE users SET
      creator = EXISTS (SELECT 1 ${paid}),
      creator_plan = CASE WHEN EXISTS (SELECT 1 ${paid} AND plan IS NOT 'term') THEN 'lifetime' WHEN EXISTS (SELECT 1 ${paid}) THEN 'term' ELSE NULL END,
      creator_until = CASE WHEN EXISTS (SELECT 1 ${paid} AND plan IS NOT 'term') THEN NULL ELSE (SELECT MAX(COALESCE(expires_at, 0)) ${paid}) END,
      creator_since = CASE WHEN EXISTS (SELECT 1 ${paid}) THEN COALESCE(creator_since, ?2) ELSE creator_since END
    WHERE id = ?1`).bind(userId, now());
}

/** The license an account holds right now, read from the database. */
export async function currentLicense(env: Env, userId: string): Promise<License> {
  const u = await env.DB.prepare('SELECT creator, creator_plan, creator_until, creator_since FROM users WHERE id = ?').bind(userId).first<any>();
  return licenseOf(u || {});
}

/** Refuses paid monetization actions when the platform requires a creator license and the owner has no active one. */
export async function requireMonetizationLicense(
  env: Env,
  ownerId: string,
  message = 'A valid creator license is required to sell paid games.',
): Promise<void> {
  const s = await getSettings(env);
  if (!s.creator_fee_required) return;
  if (!(await currentLicense(env, ownerId)).active) {
    throw new AppError(403, message, 'license_required');
  }
}

/** Whether an account can access earnings and payout controls: active license, license not required, or prior earnings/payout history. */
export async function hasEarningsAccess(
  env: Env,
  user: Pick<User, 'id' | 'creator' | 'creator_plan' | 'creator_until' | 'creator_since'> & { creator_licensed?: number | boolean | null },
  at = now(),
): Promise<boolean> {
  if (licenseOf({ ...user, creator: user.creator_licensed ?? user.creator }, at).active) return true;
  if (!(await getSettings(env)).creator_fee_required) return true;
  // Lapsed term-license holders with previously earned balance/history keep earnings and withdrawal access (owner decision 2026-12-17).
  const row = await env.DB.prepare(
    'SELECT 1 FROM creator_ledger WHERE user_id = ?1 UNION ALL SELECT 1 FROM payouts WHERE user_id = ?1 LIMIT 1',
  ).bind(user.id).first();
  return !!row;
}

/** Same as hasEarningsAccess, loading the account's license columns from D1 by user id. */
export async function hasEarningsAccessById(env: Env, userId: string, at = now()): Promise<boolean> {
  const u = await env.DB.prepare('SELECT id, creator, creator_plan, creator_until, creator_since FROM users WHERE id = ?')
    .bind(userId)
    .first<Pick<User, 'id' | 'creator' | 'creator_plan' | 'creator_until' | 'creator_since'>>();
  if (!u) return false;
  return hasEarningsAccess(env, u, at);
}

/** Enforces earnings and payouts access for the signed-in user. */
export async function requireEarningsAccess(env: Env, user: User): Promise<void> {
  if (!(await hasEarningsAccess(env, user))) {
    throw new AppError(403, 'Earnings and payouts come with a creator license.', 'license_required');
  }
}

/** Enforces earnings and payouts access for an owner id (e.g. delegated project finance actions). */
export async function requireEarningsAccessById(env: Env, userId: string): Promise<void> {
  if (!(await hasEarningsAccessById(env, userId))) {
    throw new AppError(403, 'Earnings and payouts come with a creator license.', 'license_required');
  }
}

export type GrantResult = 'granted' | 'exists' | 'already_licensed';

/**
 * Grants a license for a payment (or a free or admin grant). Idempotent on `ref`. A paid grant for an account that already
 * holds a valid license (two checkouts open at once) is not applied: the caller refunds it. Admin grants always apply.
 */
export async function grantLicense(env: Env, s: Settings, userId: string, plan: Plan, provider: string, ref: string, amount: number, force = false, money: { currency?: string; taxCents?: number; orderId?: string | null; presentment?: { currency: string; amount: number } | null; paymentIntent?: string | null; buyerCountry?: string | null } = {}): Promise<GrantResult> {
  const recorded = async () => !!(await env.DB.prepare('SELECT 1 FROM payments WHERE provider_ref = ?').bind(ref).first());
  // 'already_licensed' makes the caller refund this payment, so it is only ever answered after reading the payment's own
  // ref again: the license that is already valid may be this very payment, recorded a moment ago by the webhook or the
  // return page (audit R03/E01). Only a different paid payment makes this one a duplicate.
  const duplicate = async (): Promise<GrantResult> => (await recorded()) ? 'exists' : 'already_licensed';
  // a payment already recorded is brought in line again: a grant recorded by a call that stopped before the account was
  // updated is applied by the next delivery
  if (await recorded()) { await syncLicense(env, userId); return 'exists'; }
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
    const ins = env.DB.prepare(`INSERT INTO payments (id, user_id, kind, amount_cents, provider, provider_ref, status, plan, expires_at, created_at, currency, order_id, presentment_currency, presentment_amount, payment_intent)
        SELECT ?1, ?2, 'creator_fee', ?3, ?4, ?5, 'paid', ?6, ?7, ?8, ?10, ?11, ?12, ?13, ?14
        WHERE ?9 = 1 OR NOT EXISTS (SELECT 1 FROM payments WHERE user_id = ?2 AND kind = 'creator_fee' AND status = 'paid' AND (plan IS NOT 'term' OR expires_at > ?8))`)
      .bind(id, userId, amount, provider, ref, plan, expires, at, force ? 1 : 0, currency, money.orderId || null, money.presentment?.currency?.toLowerCase() || null, money.presentment?.amount ?? null, money.paymentIntent || null);
    const book = provider === 'stripe' && amount > 0 && currency === CURRENCY ? licenseSaleLines(amount, money.taxCents || 0) : null;
    const buyerCountry = normalizeCountry(money.buyerCountry);
    [r] = await env.DB.batch([ins, ...(book ? journal(env, id, 'license_sale', book, { evidence: `stripe checkout ${ref}`, at, guard: { sql: 'EXISTS (SELECT 1 FROM payments WHERE id = ?)', args: [id] } }) : []), ...(money.orderId && buyerCountry ? [env.DB.prepare('UPDATE orders SET buyer_country = COALESCE(?, buyer_country) WHERE id = ?').bind(buyerCountry, money.orderId)] : []), syncLicenseStmt(env, userId)]);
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
export async function bookLicenseChange(env: Env, paymentId: string, kind: 'license_dispute' | 'license_dispute_won', disputeId?: string | null): Promise<void> {
  if (!(await env.DB.prepare('SELECT 1 FROM finance_journal WHERE entry = ?').bind(`${paymentId}:license_sale`).first())) return;
  // Each dispute is its own entry (review v1 P1-06: a second chargeback after a won first one found the first one's entry
  // and booked nothing). An entry booked before disputes were told apart is still the one a win reverses.
  const lost = disputeId ? `license_dispute:${disputeId}` : 'license_dispute';
  let won = disputeId ? `license_dispute_won:${disputeId}` : 'license_dispute_won', from = lost;
  if (kind === 'license_dispute_won' && disputeId && !(await env.DB.prepare('SELECT 1 FROM finance_journal WHERE entry = ?').bind(`${paymentId}:${lost}`).first())) { from = 'license_dispute'; won = 'license_dispute_won'; }
  const rows = kind === 'license_dispute'
    ? (await env.DB.prepare("SELECT account, -SUM(amount) AS amount FROM finance_journal WHERE ref = ? AND kind != 'stripe_fee' GROUP BY account").bind(paymentId).all<{ account: string; amount: number }>()).results
    : (await env.DB.prepare('SELECT account, -amount AS amount FROM finance_journal WHERE entry = ?').bind(`${paymentId}:${from}`).all<{ account: string; amount: number }>()).results;
  // nothing left to book (a dispute on a sale already refunded in full, a won dispute never lost) is no statement at all:
  // D1 refuses an empty batch (re-verification F18)
  const stmts = journal(env, paymentId, kind === 'license_dispute' ? lost : won, rows.map((x) => [x.account, x.amount] as [string, number]));
  if (stmts.length) await env.DB.batch(stmts);
}

/**
 * Books each refund of a paid license sale once, from Stripe's own refunds (stripe_refunds): the refunded part out of
 * Stripe's balance against licence revenue, tax in proportion (re-verification F16, 10 LC5q). A partial refund keeps the
 * license; a refund that later fails is put back, line for line as it was booked. A duplicate payment booked with its
 * refund already adds nothing. Tax follows the running total (audit R03 re-review): each refund books the tax due on
 * everything refunded so far less what is already booked, so the last refund leaves no penny on the tax or licence
 * accounts, however the refunds were split.
 */
export async function bookLicenseRefunds(env: Env, paymentId: string, pi: string): Promise<number> {
  const sale = (await env.DB.prepare('SELECT account, amount FROM finance_journal WHERE entry = ?').bind(`${paymentId}:license_sale`).all<{ account: string; amount: number }>()).results;
  if (!sale.length || await env.DB.prepare('SELECT 1 FROM finance_journal WHERE entry = ?').bind(`${paymentId}:license_refund`).first()) return 0;
  const amount = sale.find((x) => x.account === 'stripe_clearing')?.amount || 0, tax = -(sale.find((x) => x.account === 'tax_payable')?.amount || 0);
  if (amount <= 0) return 0;
  // Stripe's refund amounts are in the charge's own currency: the buyer's when Adaptive Pricing showed them one, else GBP
  // (audit A-03: only GBP refunds were read, so a license paid in USD was never booked back nor ended). Each refund counts
  // as its share of the charge in its own currency, and the GBP booked follows the running share.
  const totals = await licenseTotals(env, paymentId);
  const refunds = (await env.DB.prepare("SELECT id, amount, status, lower(COALESCE(currency, ?2)) AS cur FROM stripe_refunds WHERE payment_intent = ?1 ORDER BY created_at, id").bind(pi, CURRENCY).all<{ id: string; amount: number; status: string; cur: string }>()).results;
  const shareOf = (r: { amount: number; cur: string }) => { const t = totals.get(r.cur); if (t && t > 0) return r.amount / t; if (r.amount > 0) console.error('license refund in a currency its charge does not have, not counted', pi, r.cur); return 0; };
  const rows = (await env.DB.prepare("SELECT kind, account, amount FROM finance_journal WHERE ref = ? AND kind LIKE 'license_refund%'").bind(paymentId).all<{ kind: string; account: string; amount: number }>()).results;
  const booked = new Map<string, [string, number][]>();
  for (const x of rows) booked.set(x.kind, [...(booked.get(x.kind) || []), [x.account, x.amount]]);
  // what the refunds booked so far add up to: money out of Stripe's balance, and the tax taken back with it
  let out = -rows.filter((x) => x.account === 'stripe_clearing').reduce((n, x) => n + x.amount, 0);
  let taxOut = rows.filter((x) => x.account === 'tax_payable').reduce((n, x) => n + x.amount, 0);
  // the share of the charge refunded by the refunds booked and not put back
  let frac = 0;
  for (const r of refunds) if (booked.has(`license_refund:${r.id}`) && !booked.has(`license_refund_failed:${r.id}`)) frac += shareOf(r);
  const stmts = [];
  for (const r of refunds) {
    const kind = `license_refund:${r.id}`, back = `license_refund_failed:${r.id}`;
    if (r.status === 'succeeded' && !booked.has(kind)) {
      const f = shareOf(r);
      if (!f) continue;
      frac += f;
      const target = frac >= 1 - 1e-9 ? amount : Math.min(amount, Math.round(frac * amount));
      const part = Math.max(0, Math.min(amount - out, target - out));
      if (!part) continue;
      const t = out + part >= amount ? tax - taxOut : Math.round(tax * (out + part) / amount) - taxOut;
      const lines: [string, number][] = [['stripe_clearing', -part], ['tax_payable', t], ['platform_license', part - t]];
      stmts.push(...journal(env, paymentId, kind, lines, { evidence: `stripe refund ${r.id} ${r.amount} ${r.cur}` }));
      booked.set(kind, lines); out += part; taxOut += t;
    } else if ((r.status === 'failed' || r.status === 'canceled') && booked.has(kind) && !booked.has(back)) {
      const lines = booked.get(kind)!;
      stmts.push(...journal(env, paymentId, back, lines.map(([a, v]) => [a, -v] as [string, number]), { evidence: `stripe refund ${r.id} ${r.status}` }));
      booked.set(back, lines);
      frac -= shareOf(r);
      out += lines.find(([a]) => a === 'stripe_clearing')?.[1] || 0;
      taxOut -= lines.find(([a]) => a === 'tax_payable')?.[1] || 0;
    }
  }
  if (stmts.length) await env.DB.batch(stmts);
  return stmts.length;
}

/** A license charge's total in each currency it is known in: the payment's own (GBP) and, under Adaptive Pricing, what
 *  the buyer paid in theirs. `total` (from a charge event) is the charge's amount in `currency`. */
async function licenseTotals(env: Env, paymentId: string, total?: number, currency?: string | null): Promise<Map<string, number>> {
  const p = await env.DB.prepare('SELECT amount_cents, currency, presentment_currency, presentment_amount FROM payments WHERE id = ?').bind(paymentId).first<{ amount_cents: number; currency: string | null; presentment_currency: string | null; presentment_amount: number | null }>();
  const own = String(p?.currency || CURRENCY).toLowerCase(), m = new Map<string, number>([[own, p?.amount_cents || 0]]);
  if (p?.presentment_currency && p.presentment_amount && p.presentment_amount > 0) m.set(p.presentment_currency.toLowerCase(), p.presentment_amount);
  if (total && total > 0) m.set(String(currency || own).toLowerCase(), total);
  return m;
}

/**
 * A creator license payment follows Stripe's refunds on it, from any refund event (audit R03 re-review): each refund is
 * booked as it succeeds or fails; the grant ends once the whole payment has been refunded; a payment given back as a
 * duplicate ('refunding') is closed as refunded only then; and a grant ended by a refund that later failed comes back,
 * unless the account meanwhile holds another valid license, in which case an admin is told (both payments stay with the
 * platform). Returns the account whose license may have changed. `total` is the charge's own amount when known.
 */
export async function followLicenseRefunds(env: Env, pay: { id: string; user_id: string; status: string; amount_cents: number; currency: string | null }, pi: string, total?: number, alert?: (lines: string[]) => Promise<unknown>, totalCurrency?: string | null): Promise<'revoked' | 'refunded' | 'restored' | 'none'> {
  await bookLicenseRefunds(env, pay.id, pi);
  // what has succeeded, as a share of the charge in each refund's own currency (audit A-03: a USD refund under Adaptive
  // Pricing was compared with GBP and never ended the license)
  const totals = await licenseTotals(env, pay.id, total, totalCurrency);
  const sums = (await env.DB.prepare("SELECT lower(COALESCE(currency, ?2)) AS cur, COALESCE(SUM(amount), 0) AS n FROM stripe_refunds WHERE payment_intent = ?1 AND status = 'succeeded' GROUP BY 1").bind(pi, String(pay.currency || CURRENCY).toLowerCase()).all<{ cur: string; n: number }>()).results;
  let share = 0;
  for (const x of sums) { const t = totals.get(x.cur); if (t && t > 0) share += x.n / t; }
  if (share >= 1 - 1e-9) {
    if (pay.status === 'refunding') {
      const r = await env.DB.prepare("UPDATE payments SET status = 'refunded' WHERE id = ? AND status = 'refunding'").bind(pay.id).run();
      return r.meta.changes ? 'refunded' : 'none';
    }
    if (pay.status !== 'paid') return 'none';
    const r = await env.DB.prepare("UPDATE payments SET status = 'refunded' WHERE id = ? AND status = 'paid'").bind(pay.id).run();
    if (!r.meta.changes) return 'none';
    await syncLicense(env, pay.user_id);
    return 'revoked';
  }
  // Not refunded in full. A grant this module ended (a refund that has since failed is on record, and the refund was not
  // booked the old all-at-once way) is given back, if that leaves the account with one valid license.
  if (pay.status !== 'refunded') return 'none';
  const failed = await env.DB.prepare("SELECT 1 FROM stripe_refunds WHERE payment_intent = ? AND status IN ('failed', 'canceled')").bind(pi).first();
  if (!failed || await env.DB.prepare('SELECT 1 FROM finance_journal WHERE entry = ?').bind(`${pay.id}:license_refund`).first()) return 'none';
  const other = await env.DB.prepare("SELECT 1 FROM payments WHERE user_id = ? AND kind = 'creator_fee' AND status = 'paid' AND id != ? AND (plan IS NOT 'term' OR expires_at > ?)").bind(pay.user_id, pay.id, now()).first();
  if (other) {
    const r = await env.DB.prepare("UPDATE payments SET status = 'refund_failed' WHERE id = ? AND status = 'refunded'").bind(pay.id).run();
    if (r.meta.changes && alert) await alert([`The refund of creator license payment ${pay.id} (${pi}) failed after the license had ended.`, 'The account holds another valid license, so this grant was not given back. Both payments stay with the platform: refund one of them.']).catch(() => 0);
    return 'none';
  }
  const r = await env.DB.prepare("UPDATE payments SET status = 'paid' WHERE id = ? AND status = 'refunded'").bind(pay.id).run();
  if (!r.meta.changes) return 'none';
  await syncLicense(env, pay.user_id);
  return 'restored';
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

// Creator licenses. Creating and publishing free games, using the Console, and using the Workbench need no creator
// license. A creator license covers paid games (price_cents > 0), paid build skills (skill_price_cents > 0), paid
// promotions (sales, free trials, discount codes/keys, bundles), earnings & payouts, the Creator AI Assistant, inviting
// team members, and hosting Game Jams/festivals.
//
// Two kinds, both one-time payments (never a subscription):
//   term      valid for `license_term_days` days from the moment it is granted (365 by default), `license_term_cents`
//   lifetime  never expires, `license_lifetime_cents`
// An active term license may be upgraded to lifetime, and prize term licenses stack chronologically by interval folding
// over `payments.duration_days` so revoking or refunding any single grant cleanly recomputes `users.creator_until`
// without harming other grants. A term license that ran out is no license: the account buys again, either kind. A price
// of 0 makes that kind free: asking for it grants it at once, with no checkout.
//
// Each grant is a `payments` row (kind creator_fee) with its plan, end and duration_days. The account's license
// (users.creator_plan, users.creator_until) is recomputed from the rows still paid under a per-user lease, so a refund,
// dispute or prize revocation of one grant leaves any other intact.
import { AppError, type Env, type User } from './env';
import { getSettings, type Settings } from './settings';
import { now, rid } from './util';
import { journal, normalizeCountry } from './earnings';
import { CURRENCY } from './money';
import { withLease } from './locks';
import { revokeLicensedAccess } from './acp-control';

export const PLANS = ['term', 'lifetime'] as const;
export type Plan = (typeof PLANS)[number];
export const isPlan = (p: unknown): p is Plan => p === 'term' || p === 'lifetime';

export interface License { active: boolean; plan: Plan | null; until: number | null; since: number | null; expired: boolean }
export interface GrantRow { id?: string; plan: string | null; expires_at?: number | null; created_at?: number | null; duration_days?: number | null }
export interface PrizeLicenseInput { userId: string; plan: Plan; durationDays?: number; awardId: string; now?: number }
export interface PrizeLicenseResult { status: 'granted' | 'already_lifetime' | 'duplicate'; creatorUntil: number | null; plan: Plan | null }
export interface RevokePrizeLicenseInput { userId: string; awardId: string; now?: number }
export interface RevokePrizeLicenseResult { revoked: boolean; lostLicense: boolean; license: License; accessRevoked: boolean }

const DAY = 86400000;
const LICENSE_LEASE_TTL_MS = 30_000;
const DEFAULT_TERM_DAYS = 365;

/** Serializes license mutations and recomputations for a single account under job_locks('license:' + userId). */
async function withLicenseLease<T>(env: Env, userId: string, fn: () => Promise<T>): Promise<T> {
  const name = 'license:' + userId;
  for (let attempt = 0; attempt < 400; attempt++) {
    const res = await withLease(env, name, LICENSE_LEASE_TTL_MS, async () => ({ value: await fn() }));
    if (res !== null) return res.value;
    await new Promise((r) => setTimeout(r, 4 + Math.random() * 10));
  }
  throw new Error(`Could not acquire license lease for ${userId}`);
}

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

/**
 * Chronological interval folding over paid creator_fee grants:
 *   - Any lifetime grant wins (`until: null`).
 *   - Otherwise term grants are folded in (created_at ASC, id ASC) order:
 *     `cursor = Math.max(cursor, row.created_at) + durationMs`,
 *     where `durationMs` comes from `row.duration_days * DAY` (or for legacy rows where `duration_days IS NULL`,
 *     their recorded `expires_at - created_at` span when present and positive, or default 365 days when `expires_at`
 *     is null). Removing or revoking any single grant cleanly recalculates the remaining timeline.
 */
function foldGrants(rows: GrantRow[]): { creator: 0 | 1; plan: Plan | null; until: number | null; ends: Map<string, number> } {
  const ends = new Map<string, number>();
  if (!rows.length) return { creator: 0, plan: null, until: null, ends };
  if (rows.some((r) => r.plan !== 'term')) return { creator: 1, plan: 'lifetime', until: null, ends };
  const ordered = [...rows].sort((a, b) => (Number(a.created_at) || 0) - (Number(b.created_at) || 0) || String(a.id || '').localeCompare(String(b.id || '')));
  let cursor = 0;
  for (const r of ordered) {
    const durDays = r.duration_days != null && Number(r.duration_days) > 0 ? Number(r.duration_days) : null;
    if (durDays !== null) {
      cursor = Math.max(cursor, Number(r.created_at) || 0) + durDays * DAY;
    } else if (r.created_at != null) {
      const created = Number(r.created_at);
      if (r.expires_at != null) {
        const exp = Number(r.expires_at);
        cursor = exp > created ? Math.max(cursor, created) + (exp - created) : Math.max(cursor, exp);
      } else {
        cursor = Math.max(cursor, created) + DEFAULT_TERM_DAYS * DAY;
      }
    } else {
      cursor = Math.max(cursor, Number(r.expires_at) || 0);
    }
    if (r.id) ends.set(r.id, cursor);
  }
  return { creator: 1, plan: 'term', until: cursor, ends };
}

/** The license that a set of paid grants adds up to: lifetime wins; otherwise chronologically folded term grants. */
export function licenseFromGrants(rows: GrantRow[]): { creator: 0 | 1; plan: Plan | null; until: number | null } {
  const { creator, plan, until } = foldGrants(rows);
  return { creator, plan, until };
}

/** Recomputes an account's license from its paid grants (caller must hold the per-user license lease). */
async function syncLicenseUnlocked(env: Env, userId: string, at = now()): Promise<License> {
  const rows = (await env.DB.prepare(
    "SELECT id, plan, created_at, expires_at, duration_days FROM payments WHERE user_id = ? AND kind = 'creator_fee' AND status = 'paid' ORDER BY created_at ASC, id ASC"
  ).bind(userId).all<GrantRow>()).results;
  const folded = foldGrants(rows);
  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(`UPDATE users SET
        creator = ?2,
        creator_plan = ?3,
        creator_until = ?4,
        creator_since = CASE WHEN ?2 = 1 THEN COALESCE(creator_since, ?5) ELSE creator_since END
      WHERE id = ?1`).bind(userId, folded.creator, folded.plan, folded.until, at),
  ];
  if (folded.plan === 'term') {
    for (const r of rows) {
      if (r.id && r.duration_days != null) {
        const end = folded.ends.get(r.id);
        if (end !== undefined && r.expires_at !== end) {
          stmts.push(env.DB.prepare('UPDATE payments SET expires_at = ?1 WHERE id = ?2').bind(end, r.id));
        }
      }
    }
  }
  await env.DB.batch(stmts);
  const u = await env.DB.prepare('SELECT creator, creator_plan, creator_until, creator_since FROM users WHERE id = ?').bind(userId).first<any>();
  return licenseOf(u || {}, at);
}

/** Recomputes an account's license from its paid grants via chronological interval folding under a per-user lease. */
export async function syncLicense(env: Env, userId: string, at = now()): Promise<License> {
  return withLicenseLease(env, userId, () => syncLicenseUnlocked(env, userId, at));
}

/**
 * Single-statement sync used inside an atomic payment batch (review v1 P1-06: a Worker stopped between recording a paid
 * grant and updating the account must still apply it). Callers follow up with `syncLicense` for full chronological
 * interval folding across stacked term grants.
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
export async function currentLicense(env: Env, userId: string, at = now()): Promise<License> {
  const u = await env.DB.prepare('SELECT creator, creator_plan, creator_until, creator_since FROM users WHERE id = ?').bind(userId).first<any>();
  return licenseOf(u || {}, at);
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

/** Whether an account can access earnings and payout controls: active license, license not required, prior earnings/payout history, or any cash jam award. */
export async function hasEarningsAccess(
  env: Env,
  user: Pick<User, 'id' | 'creator' | 'creator_plan' | 'creator_until' | 'creator_since'> & { creator_licensed?: number | boolean | null },
  at = now(),
): Promise<boolean> {
  if (licenseOf({ ...user, creator: user.creator_licensed ?? user.creator }, at).active) return true;
  if (!(await getSettings(env)).creator_fee_required) return true;
  // Lapsed term-license holders with previously earned balance/history, and any official jam cash prize winner,
  // keep/get earnings and withdrawal access without needing a creator license (owner decision 2026-12-17).
  // A cash award counts only while it can still be (or has been) paid in cash: one revoked, expired, held or taken as
  // the non-cash package gives no earnings access of its own (a credited one is in creator_ledger anyway).
  const row = await env.DB.prepare(
    "SELECT 1 FROM creator_ledger WHERE user_id = ?1 UNION ALL SELECT 1 FROM payouts WHERE user_id = ?1 UNION ALL SELECT 1 FROM jam_awards WHERE user_id = ?1 AND kind = 'cash_gbp' AND status IN ('awaiting_claim', 'checking', 'fulfilled') LIMIT 1",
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
 * holds a valid license (two checkouts open at once) is not applied: the caller refunds it, EXCEPT an active `term` holder
 * may upgrade to `lifetime`. Evaluates active status from chronologically folded `users.creator_until > now` so stale
 * `payments.expires_at` never blocks a post-expiry renewal. Admin grants (`force = true`) always apply.
 */
export async function grantLicense(env: Env, s: Settings, userId: string, plan: Plan, provider: string, ref: string, amount: number, force = false, money: { currency?: string; taxCents?: number; orderId?: string | null; presentment?: { currency: string; amount: number } | null; paymentIntent?: string | null; buyerCountry?: string | null } = {}): Promise<GrantResult> {
  return withLicenseLease(env, userId, async () => {
    const at = now();
    const recorded = async () => !!(await env.DB.prepare('SELECT 1 FROM payments WHERE provider_ref = ?').bind(ref).first());
    // 'already_licensed' makes the caller refund this payment, so it is only ever answered after reading the payment's own
    // ref again: the license that is already valid may be this very payment, recorded a moment ago by the webhook or the
    // return page (audit R03/E01). Only a different paid payment makes this one a duplicate.
    const duplicate = async (): Promise<GrantResult> => (await recorded()) ? 'exists' : 'already_licensed';
    // a payment already recorded is brought in line again: a grant recorded by a call that stopped before the account was
    // updated is applied by the next delivery
    if (await recorded()) { await syncLicenseUnlocked(env, userId, at); return 'exists'; }
    // Ensure folded users.creator_plan / users.creator_until (and paid term expires_at) are up to date before deciding
    const cur = await syncLicenseUnlocked(env, userId, at);
    if (!force && (plan === 'lifetime' ? cur.plan === 'lifetime' : cur.active)) return duplicate();
    const days = plan === 'term' ? offerOf(s, 'term').days! : null;
    const baseStart = plan === 'term' ? Math.max(at, cur.plan === 'term' && cur.until ? cur.until : 0) : 0;
    const expires = plan === 'term' ? baseStart + days! * DAY : null;
    // The check above and this insert are one decision: guarded against folded users state so an expired-then-renewed
    // account is never falsely rejected by stale payments.expires_at, and a lifetime purchase may upgrade an active term.
    let r: { meta: { changes?: number } };
    const id = 'pay_' + rid(16), currency = (money.currency || 'gbp').toLowerCase();
    try {
      // a license is Horylo's own sale, in GBP (payments v7.3): no creator share. A paid GBP license is booked in the same
      // batch: the money in Stripe's balance against licence revenue and any tax in it (re-verification F16).
      const ins = env.DB.prepare(`INSERT INTO payments (id, user_id, kind, amount_cents, provider, provider_ref, status, plan, expires_at, duration_days, created_at, currency, order_id, presentment_currency, presentment_amount, payment_intent)
          SELECT ?1, ?2, 'creator_fee', ?3, ?4, ?5, 'paid', ?6, ?7, ?15, ?8, ?10, ?11, ?12, ?13, ?14
          WHERE ?9 = 1 OR (
            CASE
              WHEN ?6 = 'lifetime' THEN NOT EXISTS (SELECT 1 FROM payments WHERE user_id = ?2 AND kind = 'creator_fee' AND status = 'paid' AND plan IS NOT 'term')
              ELSE NOT EXISTS (SELECT 1 FROM users WHERE id = ?2 AND creator = 1 AND (creator_plan IS NOT 'term' OR COALESCE(creator_until, 0) > ?8))
            END
          )`)
        .bind(id, userId, amount, provider, ref, plan, expires, at, force ? 1 : 0, currency, money.orderId || null, money.presentment?.currency?.toLowerCase() || null, money.presentment?.amount ?? null, money.paymentIntent || null, days);
      const book = provider === 'stripe' && amount > 0 && currency === CURRENCY ? licenseSaleLines(amount, money.taxCents || 0) : null;
      const buyerCountry = normalizeCountry(money.buyerCountry);
      [r] = await env.DB.batch([ins, ...(book ? journal(env, id, 'license_sale', book, { evidence: `stripe checkout ${ref}`, at, guard: { sql: 'EXISTS (SELECT 1 FROM payments WHERE id = ?)', args: [id] } }) : []), ...(money.orderId && buyerCountry ? [env.DB.prepare('UPDATE orders SET buyer_country = COALESCE(?, buyer_country) WHERE id = ?').bind(buyerCountry, money.orderId)] : []), syncLicenseStmt(env, userId)]);
    } catch (e) {
      // the same payment applied twice at once (webhook and return page): the other call recorded it
      if (/UNIQUE/i.test(String((e as Error).message))) { await syncLicenseUnlocked(env, userId, at); return 'exists'; }
      throw e;
    }
    if (!r.meta.changes) return duplicate();
    await syncLicenseUnlocked(env, userId, at);
    return 'granted';
  });
}

/**
 * Grants an official jam prize creator license (`provider = 'jam_prize'`, `provider_ref = 'jam_award:' + awardId`).
 * Idempotent on `provider_ref`. If the user already holds a `lifetime` license, returns `'already_lifetime'` for BOTH
 * `plan = 'term'` and `plan = 'lifetime'` without inserting a payment row so the caller can trigger a fallback perk.
 * Stacks cleanly onto any active term license via chronological interval folding.
 */
export async function grantPrizeLicense(env: Env, input: PrizeLicenseInput): Promise<PrizeLicenseResult> {
  const { userId, plan, awardId } = input;
  if (!isPlan(plan)) throw new Error(`Invalid license plan: ${String(plan)}`);
  const at = input.now ?? now();
  const ref = 'jam_award:' + awardId;
  return withLicenseLease(env, userId, async () => {
    const existing = await env.DB.prepare("SELECT id, status FROM payments WHERE provider_ref = ? AND kind = 'creator_fee'").bind(ref).first<{ id: string; status: string }>();
    if (existing && existing.status !== 'revoked') {
      const cur = await syncLicenseUnlocked(env, userId, at);
      return { status: 'duplicate', creatorUntil: cur.until, plan: cur.plan };
    }
    const cur = await syncLicenseUnlocked(env, userId, at);
    if (cur.plan === 'lifetime') {
      return { status: 'already_lifetime', creatorUntil: null, plan: 'lifetime' };
    }
    const days = plan === 'term' ? Math.max(1, Math.round(Number(input.durationDays ?? DEFAULT_TERM_DAYS))) : null;
    const baseStart = plan === 'term' ? Math.max(at, cur.plan === 'term' && cur.until ? cur.until : 0) : 0;
    const expires = plan === 'term' ? baseStart + days! * DAY : null;
    if (existing) {
      // The award was revoked and is now reinstated (review 2026-12-19 C4): the revoked grant becomes paid again and
      // its term runs in full from the reinstatement, so the account really holds the license the award shows.
      const r = await env.DB.prepare(
        "UPDATE payments SET status = 'paid', plan = ?2, expires_at = ?3, duration_days = ?4, created_at = ?5 WHERE id = ?1 AND status = 'revoked'"
      ).bind(existing.id, plan, expires, days, at).run();
      const next = await syncLicenseUnlocked(env, userId, at);
      return { status: r.meta?.changes ? 'granted' : 'duplicate', creatorUntil: next.until, plan: next.plan };
    }
    const id = 'pay_' + rid(16);
    try {
      await env.DB.prepare(
        "INSERT INTO payments (id, user_id, kind, amount_cents, provider, provider_ref, status, plan, expires_at, duration_days, created_at, currency) VALUES (?1, ?2, 'creator_fee', 0, 'jam_prize', ?3, 'paid', ?4, ?5, ?6, ?7, ?8)"
      ).bind(id, userId, ref, plan, expires, days, at, CURRENCY).run();
    } catch (e) {
      if (/UNIQUE/i.test(String((e as Error).message))) {
        const after = await syncLicenseUnlocked(env, userId, at);
        return { status: 'duplicate', creatorUntil: after.until, plan: after.plan };
      }
      throw e;
    }
    const next = await syncLicenseUnlocked(env, userId, at);
    return { status: 'granted', creatorUntil: next.until, plan: next.plan };
  });
}

/**
 * Revokes a single jam prize license (`provider = 'jam_prize' AND provider_ref = 'jam_award:' + awardId`), re-runs
 * chronological interval-folding `syncLicense` so any paid or other valid grants remain intact, and calls
 * `revokeLicensedAccess` if the account no longer holds an active license.
 */
export async function revokePrizeLicense(env: Env, input: RevokePrizeLicenseInput): Promise<RevokePrizeLicenseResult> {
  const { userId, awardId } = input;
  const at = input.now ?? now();
  const ref = 'jam_award:' + awardId;
  const { revoked, license } = await withLicenseLease(env, userId, async () => {
    const r = await env.DB.prepare(
      "UPDATE payments SET status = 'revoked' WHERE user_id = ?1 AND kind = 'creator_fee' AND provider = 'jam_prize' AND provider_ref = ?2 AND status = 'paid'"
    ).bind(userId, ref).run();
    const lic = await syncLicenseUnlocked(env, userId, at);
    return { revoked: !!(r.meta?.changes), license: lic };
  });
  const lostLicense = revoked && !license.active;
  let accessRevoked = false;
  if (!license.active) {
    await revokeLicensedAccess(env, userId).catch(() => false);
    accessRevoked = true;
  }
  return { revoked, lostLicense, license, accessRevoked };
}

/**
 * Puts back a jam prize license that revokePrizeLicense took away while its award was held (the award reinstated):
 * the grant's own payment row is marked paid again and the account's license is folded again.
 */
export async function restorePrizeLicense(env: Env, input: RevokePrizeLicenseInput): Promise<{ restored: boolean; license: License }> {
  const { userId, awardId } = input;
  const at = input.now ?? now();
  const ref = 'jam_award:' + awardId;
  return withLicenseLease(env, userId, async () => {
    const r = await env.DB.prepare(
      "UPDATE payments SET status = 'paid' WHERE user_id = ?1 AND kind = 'creator_fee' AND provider = 'jam_prize' AND provider_ref = ?2 AND status = 'revoked'"
    ).bind(userId, ref).run();
    const lic = await syncLicenseUnlocked(env, userId, at);
    return { restored: !!(r.meta?.changes), license: lic };
  });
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
 * unless the account meanwhile holds another valid paid license, in which case an admin is told (both payments stay with
 * the platform). Ignores `provider = 'jam_prize'` rows completely. Returns the account whose license may have changed.
 */
export async function followLicenseRefunds(env: Env, pay: { id: string; user_id: string; status: string; amount_cents: number; currency: string | null; provider?: string | null }, pi: string, total?: number, alert?: (lines: string[]) => Promise<unknown>, totalCurrency?: string | null): Promise<'revoked' | 'refunded' | 'restored' | 'none'> {
  if (pay.provider === 'jam_prize') return 'none';
  if (pay.provider === undefined) {
    const prov = await env.DB.prepare('SELECT provider FROM payments WHERE id = ?').bind(pay.id).first<{ provider: string | null }>();
    if (prov?.provider === 'jam_prize') return 'none';
  }
  await bookLicenseRefunds(env, pay.id, pi);
  // what has succeeded, as a share of the charge in each refund's own currency (audit A-03: a USD refund under Adaptive
  // Pricing was compared with GBP and never ended the license)
  const totals = await licenseTotals(env, pay.id, total, totalCurrency);
  const sums = (await env.DB.prepare("SELECT lower(COALESCE(currency, ?2)) AS cur, COALESCE(SUM(amount), 0) AS n FROM stripe_refunds WHERE payment_intent = ?1 AND status = 'succeeded' GROUP BY 1").bind(pi, String(pay.currency || CURRENCY).toLowerCase()).all<{ cur: string; n: number }>()).results;
  let share = 0;
  for (const x of sums) { const t = totals.get(x.cur); if (t && t > 0) share += x.n / t; }
  if (share >= 1 - 1e-9) {
    if (pay.status === 'refunding') {
      const r = await env.DB.prepare("UPDATE payments SET status = 'refunded' WHERE id = ? AND status = 'refunding' AND COALESCE(provider, '') != 'jam_prize'").bind(pay.id).run();
      return r.meta.changes ? 'refunded' : 'none';
    }
    if (pay.status !== 'paid') return 'none';
    const r = await env.DB.prepare("UPDATE payments SET status = 'refunded' WHERE id = ? AND status = 'paid' AND COALESCE(provider, '') != 'jam_prize'").bind(pay.id).run();
    if (!r.meta.changes) return 'none';
    await syncLicense(env, pay.user_id);
    return 'revoked';
  }
  // Not refunded in full. A grant this module ended (a refund that has since failed is on record, and the refund was not
  // booked the old all-at-once way) is given back, if that leaves the account with one valid paid license.
  if (pay.status !== 'refunded') return 'none';
  const failed = await env.DB.prepare("SELECT 1 FROM stripe_refunds WHERE payment_intent = ? AND status IN ('failed', 'canceled')").bind(pi).first();
  if (!failed || await env.DB.prepare('SELECT 1 FROM finance_journal WHERE entry = ?').bind(`${pay.id}:license_refund`).first()) return 'none';
  const other = await env.DB.prepare("SELECT 1 FROM payments WHERE user_id = ? AND kind = 'creator_fee' AND status = 'paid' AND COALESCE(provider, '') != 'jam_prize' AND amount_cents > 0 AND id != ? AND (plan IS NOT 'term' OR expires_at > ?)").bind(pay.user_id, pay.id, now()).first();
  if (other) {
    const r = await env.DB.prepare("UPDATE payments SET status = 'refund_failed' WHERE id = ? AND status = 'refunded' AND COALESCE(provider, '') != 'jam_prize'").bind(pay.id).run();
    if (r.meta.changes && alert) await alert([`The refund of creator license payment ${pay.id} (${pi}) failed after the license had ended.`, 'The account holds another valid license, so this grant was not given back. Both payments stay with the platform: refund one of them.']).catch(() => 0);
    return 'none';
  }
  const r = await env.DB.prepare("UPDATE payments SET status = 'paid' WHERE id = ? AND status = 'refunded' AND COALESCE(provider, '') != 'jam_prize'").bind(pay.id).run();
  if (!r.meta.changes) return 'none';
  await syncLicense(env, pay.user_id);
  return 'restored';
}

/** Takes an account's license away (admin): every grant is marked revoked, the payments stay on record. */
export async function revokeLicense(env: Env, userId: string): Promise<void> {
  await withLicenseLease(env, userId, async () => {
    await env.DB.prepare("UPDATE payments SET status = 'revoked' WHERE user_id = ? AND kind = 'creator_fee' AND status = 'paid'").bind(userId).run();
    await syncLicenseUnlocked(env, userId);
  });
}

/** What the web app gets: the license and what can be bought (an active term holder may upgrade to lifetime). */
export function licenseView(u: User, s: Settings, payments: boolean) {
  const l = licenseOf({ ...u, creator: u.creator_licensed ?? u.creator });
  const available = l.active ? (l.plan === 'term' ? offers(s).filter((o) => o.plan === 'lifetime') : []) : offers(s);
  return { license: l, offers: available, payments };
}

export { offersText } from './mcp/services';

/** An account's license as agents read it. */
export function licenseText(u: User): string {
  const l = licenseOf({ ...u, creator: u.creator_licensed ?? u.creator });
  if (l.active) return l.plan === 'lifetime' ? 'active: lifetime, never expires' : `active: time-limited, valid until ${new Date(l.until!).toISOString().slice(0, 10)}`;
  return l.expired ? `expired on ${new Date(l.until!).toISOString().slice(0, 10)}` : 'none';
}

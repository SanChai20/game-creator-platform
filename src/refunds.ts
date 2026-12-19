// Game refunds. A buyer refunds a game themselves, from its page or from their purchase history, and the platform checks
// the policy on the server before any money moves:
//   - a game can be refunded within refund_window_hours (24, one day) of buying it,
//   - and only while it has been played for less than refund_max_play_minutes (10, free trial included),
//   - once per game per buyer: a game refunded and bought again is final, and only a purchase that was paid for.
// An eligible refund goes through at once (refund_auto). The platform sends it to the platform as a request instead,
// for an admin to decide under Admin, Money, Refunds, when it cannot settle it by itself: the play time could not be
// confirmed, the account refunded too often lately (refund_limit_count within refund_limit_days, after which it loses
// self-service until an admin gives it back), automatic refunds are off, or Stripe did not answer. While a request
// A request is judged by the moment it was made. Build skills are non-refundable and never get one.
//
// The money of every refund (settleRefund): since payments v5 every sale is charged on the platform's own Stripe account,
// so the refund is made there, the buyer gets the full price back, and the creator's share of the sale is taken back from
// their earnings ledger (src/earnings.ts); the processing fee Stripe keeps is the platform's. Stripe can leave a refund
// pending, and rarely fail it: every refund's state is kept in stripe_refunds and only what has succeeded reverses a sale
// (see "the refund lifecycle" below).
import { AppError, notFound, type Env } from './env';
import { chargeTotals, gbp } from './money';
export { chargeTotals } from './money';
import { getSettings, type Settings } from './settings';
import { applyDispute, journal, partialRefund, refundPurchase, releaseTakedownHold, restoreRefund, TAKEDOWN_NEVER_REFUNDED, UNCONFIRMED_PLAY_S, type StripeDispute } from './earnings';
import { withLease } from './locks';
import { returnTakedownFees } from './takedown';
import { moneyAlertMail, refundDecidedMail, refundFailedMail, refundReceivedMail, saleRefundedMail, sendMail } from './mail';
import { stripe, stripeReady } from './stripe';
import { now, rid } from './util';
import { playSpan } from './play-clock';
import { deletedAbuseMatch } from './account';
import { followGiveBack } from './give-back';
import { followLicenseRefunds } from './license';
import { triageManualRefundById } from './ai-triage';

export function briefManualRefund(env: Env, requestId: string) {
  return triageManualRefundById(env, requestId);
}

type RS = Pick<Settings, 'refund_window_hours' | 'refund_max_play_minutes'>;
type Limits = Partial<Pick<Settings, 'refund_limit_count' | 'refund_limit_days'>>;
export type RefundSettings = RS & Limits & Partial<Pick<Settings, 'refund_auto'>>;

/** Why a purchase cannot be refunded. The page lists every one that applies next to the greyed-out button. */
export type RefundReason =
  | 'window'           // bought more than refund_window_hours ago
  | 'played'           // played for refund_max_play_minutes or more
  | 'refunded_before'  // this buyer already had this game refunded once (bought again: final)
  | 'not_charged'      // given by an admin, nothing was paid
  | 'gift'             // a friend bought it as a gift: gifts are non-refundable (src/gifts.ts)
  | 'off'              // refunds are switched off (refund_window_hours 0)
  | 'denied'           // a request for this purchase was declined
  | 'disputed'         // a formal payment dispute is open
  | 'not_paid';        // refunded or disputed already

export interface RefundRequestInfo { id: string; status: 'pending' | 'refunding' | 'refunded' | 'denied' | 'closed'; created_at: number; decided_at: number | null; decision_note: string | null }

export interface RefundState {
  purchase_id: string;
  /** whether the Refund button is enabled */
  refundable: boolean;
  /** every reason it is not (empty when it is, or while a request is open) */
  reasons: RefundReason[];
  /** a refund now would be a request the platform decides, not instant (an account that lost self-service) */
  review: boolean;
  /** the end of the refund window for this purchase */
  until: number;
  played_seconds: number;
  max_play_seconds: number;
  window_hours: number;
  /** the refund or request already made for this purchase, if any */
  request: RefundRequestInfo | null;
}

export interface PurchaseRow { id: string; user_id: string; project_id: string; owner_id: string; price_cents: number; fee_cents: number; net_cents: number; provider: string; payment_intent: string | null; status: string; created_at: number; title?: string; gifted_by?: string | null; dispute_open_at?: number | null; currency?: string | null; presentment_currency?: string | null; presentment_amount?: number | null }

/** The policy itself, without the database: every reason that applies, most important first. */
export function refundReasons(s: RS, p: Pick<PurchaseRow, 'status' | 'provider' | 'payment_intent' | 'price_cents' | 'created_at'> & { gifted_by?: string | null; dispute_open_at?: number | null }, playedS: number, at: number, o: { refundedBefore?: boolean; request?: Pick<RefundRequestInfo, 'status'> | null } = {}): RefundReason[] {
  if (p.status !== 'paid') return ['not_paid'];
  if (p.dispute_open_at != null) return ['disputed'];
  if (o.request?.status === 'denied') return ['denied'];
  if (p.gifted_by) return ['gift'];
  if (p.provider !== 'stripe' || !p.payment_intent || !(p.price_cents > 0)) return ['not_charged'];
  if (!(s.refund_window_hours > 0)) return ['off'];
  const out: RefundReason[] = [];
  if (at - p.created_at >= s.refund_window_hours * 3600000) out.push('window');
  if (playedS >= s.refund_max_play_minutes * 60) out.push('played');
  if (o.refundedBefore) out.push('refunded_before');
  return out;
}

/** Whether a buyer's refunds have reached the limit: `count` refunds within the period. 0 turns the limit off. */
export const overRefundLimit = (s: Limits, recentRefunds: number) => (s.refund_limit_count || 0) > 0 && recentRefunds >= (s.refund_limit_count || 0);

/** Sessions with no check-in and no heartbeat at all that make a refund's play time unconfirmed (audit D5). One is enough
 *  (2026-12-09 review): the page checks in on its own every 30 seconds and once more when it closes, so a session that
 *  never reported in had its check-ins blocked, and while it ran for hours it measured as zero. A session younger than
 *  SILENT_GRACE_MS is still waiting for its first check-in and does not count. */
export const SILENT_SESSIONS = 1;
export const SILENT_GRACE_MS = 2 * 60_000;
export const TAIL_GRACE_MS = 90_000;

/** Sessions started from this moment send a last check-in (final: true) when the page leaves the game (migration
 *  0114). Older sessions never could, so their end is not questioned. */
export const CLOSED_SINCE = Date.parse('2026-12-13T04:30:00Z');

/** Play time per game for one player, measured by the platform alone (src/play-clock.ts playSpan): what it can vouch for
 *  (`played`, whole seconds, rounded down), and how much it could not confirm (`unconfirmed`). The play time is
 *  unconfirmed, and a refund goes to a person instead of being automatic (audit D5, R17; daily payment check
 *  2026-12-13), when:
 *   - a session never reported in at all (the page and the game both blocked);
 *   - stretches with no check-in could carry the time over the limit (check-ins held back while the game ran: 60
 *     minutes with a check-in every 10 measure 6, but might have been 60);
 *   - a session just stopped reporting, without the page's last check-in, so its tail is unknown;
 *   - the game's own heartbeats ran on past the page's last check-in.
 *  Players whose page checked in normally are not affected. */
async function playTimes(env: Env, userId: string, projectIds: string[], limitS: number, at = now()): Promise<Map<string, { played: number; unconfirmed: number }>> {
  const out = new Map<string, { played: number; unconfirmed: number }>();
  if (!projectIds.length) return out;
  type Row = { project_id: string; started_at: number; seen_at: number | null; gap_ms: number; last_beat_at: number; closed: number; renewed_at: number | null };
  const rows = (await inParts(projectIds, (part) => env.DB.prepare(`SELECT project_id, started_at, seen_at, gap_ms, last_beat_at, closed, renewed_at FROM plays WHERE user_id = ? AND env = 'live' AND project_id IN (${part.map(() => '?').join(',')})`)
    .bind(userId, ...part).all<Row>())).flat();
  const by = new Map<string, Row[]>();
  for (const x of rows) { const l = by.get(x.project_id); if (l) l.push(x); else by.set(x.project_id, [x]); }
  const limitMs = limitS * 1000;
  for (const [pid, rows] of by) {
    const unconfirmed = rows.reduce((n, x) => n + Math.max(0, x.last_beat_at - (x.seen_at ?? x.started_at)) / 1000, 0);
    const silent = rows.filter((x) => x.seen_at === null && x.last_beat_at <= x.started_at && x.started_at < at - SILENT_GRACE_MS).length;
    const { low, high } = playSpan(rows);
    const gapsMatter = low < limitMs && high >= limitMs;
    // a page's last check-in (closed) is the end only if nothing shows the session went on after it: a token renewed
    // later means it did (list 3: a first check-in sent as the last one, then an hour of play). A last check-in that was
    // also the session's first (closed = 2) proves nothing either: a page can send it and then go silent while the game
    // plays on with no request at all (review 2026-12-15 Z5), so such a refund goes to a person.
    const ended = (x: Row) => x.closed === 1 && !(x.renewed_at && x.renewed_at > (x.seen_at ?? x.started_at));
    const lostTail = low < limitMs && rows.some((x) => (x.closed && !ended(x)) || (!x.closed && x.started_at >= CLOSED_SINCE && Math.max(x.seen_at ?? x.started_at, x.last_beat_at) < at - TAIL_GRACE_MS));
    out.set(pid, { played: Math.floor(low / 1000), unconfirmed: silent >= SILENT_SESSIONS || gapsMatter || lostTail ? Number.MAX_SAFE_INTEGER : Math.round(unconfirmed) });
  }
  return out;
}

/** D1 binds at most 100 parameters to a statement (external review 2026-12-13: a buyer with 100 games made the play-time
 *  query bind 101 and fail). A list of ids is queried PART_IDS at a time, leaving room for the other parameters. */
const PART_IDS = 90;
async function inParts<T>(ids: string[], q: (part: string[]) => Promise<{ results: T[] }>): Promise<T[][]> {
  const out: T[][] = [];
  for (let i = 0; i < ids.length; i += PART_IDS) out.push((await q(ids.slice(i, i + PART_IDS))).results);
  return out;
}

/** Whether this account's refunds go to the platform: it lost self-service before, or has just reached the limit. */
async function accountReview(env: Env, s: Limits, userId: string, at: number): Promise<'account' | 'frequent' | null> {
  const u = await env.DB.prepare('SELECT refund_review_at FROM users WHERE id = ?').bind(userId).first<{ refund_review_at: number | null }>();
  if (u?.refund_review_at) return 'account';
  const abuse = await deletedAbuseMatch(env, { userId });
  if (abuse?.ban_flag) return 'account';
  if (!((s.refund_limit_count || 0) > 0)) return null;
  const since = at - Math.max(1, s.refund_limit_days || 30) * 86400000;
  const r = await env.DB.prepare(`SELECT COUNT(*) AS n FROM purchases p WHERE p.user_id = ? AND p.status = 'refunded' AND p.gifted_by IS NULL AND p.duplicate = 0 AND p.refunded_at > ? AND NOT ${PLATFORM_REFUND}`).bind(userId, since).first<{ n: number }>();
  const carried = abuse && abuse.deleted_at != null && abuse.deleted_at > Math.max(since, at - 30 * 86400000) ? abuse.refunds_30d : 0;
  return overRefundLimit(s, (r?.n || 0) + carried) ? 'frequent' : null;
}

const REQ_COLS = 'id, purchase_id, status, created_at, decided_at, decision_note';

/** The refund state of each of these game purchases, all of one buyer. */
export async function refundStates(env: Env, s: RS & Limits, userId: string, purchases: PurchaseRow[], at = now()): Promise<Map<string, RefundState & { unconfirmed: boolean; review_reason: string | null }>> {
  const out = new Map<string, RefundState & { unconfirmed: boolean; review_reason: string | null }>();
  if (!purchases.length) return out;
  const pids = [...new Set(purchases.map((p) => p.project_id))];
  const [times, reqs, refunded, acct] = await Promise.all([
    playTimes(env, userId, pids, s.refund_max_play_minutes * 60, at),
    inParts(purchases.map((p) => p.id), (part) => env.DB.prepare(`SELECT ${REQ_COLS} FROM refund_requests WHERE purchase_id IN (${part.map(() => '?').join(',')})`).bind(...part).all<RefundRequestInfo & { purchase_id: string }>()).then((x) => ({ results: x.flat() })),
    // a gift that was given back (a friend's duplicate payment, a Stripe-side refund) is not this player's own refund, and
    // neither is a second payment given back at once (duplicate = 1, audit H3)
    // and neither is a refund the platform made on its own (an admin's correction, a game taken down: audit E05)
    inParts(pids, (part) => env.DB.prepare(`SELECT p.id, p.project_id FROM purchases p WHERE p.user_id = ? AND p.status = 'refunded' AND p.gifted_by IS NULL AND p.duplicate = 0 AND NOT ${STAFF_REFUND} AND p.project_id IN (${part.map(() => '?').join(',')})`).bind(userId, ...part).all<{ id: string; project_id: string }>()).then((x) => ({ results: x.flat() })),
    accountReview(env, s, userId, at),
  ]);
  const reqOf = new Map(reqs.results.map(({ purchase_id, ...r }) => [purchase_id, r]));
  for (const p of purchases) {
    const tm = times.get(p.project_id) || { played: 0, unconfirmed: 0 }, request = reqOf.get(p.id) || null;
    const refundedBefore = refunded.results.some((x) => x.project_id === p.project_id && x.id !== p.id);
    const reasons = request?.status === 'pending' ? [] : refundReasons(s, p, tm.played, at, { refundedBefore, request });
    out.set(p.id, {
      purchase_id: p.id, refundable: !request && reasons.length === 0, reasons, review: !!acct,
      until: p.created_at + Math.max(0, s.refund_window_hours) * 3600000,
      played_seconds: tm.played, max_play_seconds: s.refund_max_play_minutes * 60, window_hours: s.refund_window_hours,
      request, unconfirmed: tm.unconfirmed > UNCONFIRMED_PLAY_S, review_reason: acct,
    });
  }
  return out;
}

const pub = <T extends { unconfirmed: boolean; review_reason: string | null }>({ unconfirmed: _u, review_reason: _r, ...rest }: T) => rest;

/** The refund state of a buyer's current purchase of one game (null when they have no paid purchase of it). */
export async function gameRefundState(env: Env, s: RS & Limits, userId: string, projectId: string): Promise<RefundState | null> {
  const p = await env.DB.prepare("SELECT * FROM purchases WHERE user_id = ? AND project_id = ? AND status = 'paid' ORDER BY created_at DESC LIMIT 1").bind(userId, projectId).first<PurchaseRow>();
  if (!p) return null;
  return pub((await refundStates(env, s, userId, [p])).get(p.id)!);
}

/** The money side of a refund: Stripe in production, a stub in tests. */
export interface RefundPay {
  /** refunds what is left of the charge on the platform's Stripe account. Each attempt has its own idempotency key
   *  (refund:<purchase>:<attempt>): a network retry of one attempt refunds once, and a new attempt after a failure makes a
   *  new refund instead of replaying the first answer. Returns the refund's id, Stripe's status for it (succeeded,
   *  pending, …) and its amount and currency (the charge's own currency). */
  refund(paymentIntent: string, purchaseId: string, by: 'buyer' | 'admin', attempt: number): Promise<{ id: string | null; status: string | null; amount?: number; currency?: string }>;
  /** every refund already on the payment, from Stripe; read before a new attempt so one whose answer was lost is used */
  list?(paymentIntent: string): Promise<StripeRefund[]>;
  /** refunds `amount` (the charge's own currency) of the charge: the undisputed rest of a sale whose partial chargeback
   *  was lost, on a violation takedown (review 2026-12-19 B8). Keyed refund-rest:<purchase>:<attempt> like refund(). */
  refundPart?(paymentIntent: string, purchaseId: string, amount: number, attempt: number): Promise<StripeRefund>;
}

export const refundKey = (purchaseId: string, attempt: number) => `refund:${purchaseId}:${attempt}`;

/** A claimed attempt that never got Stripe's answer (the Worker stopped) can be claimed again after this long. */
export const STALE_CLAIM_MS = 10 * 60000;
/** SQL: a request that can be settled now: waiting, or a claim that stopped before Stripe answered (?S: now - stale). */
const CLAIMABLE = "(status = 'pending' OR (status = 'refunding' AND refund_ref IS NULL AND COALESCE(refund_claimed_at, 0) < ?S))";
const claimable = (t = now()) => CLAIMABLE.replace('?S', String(t - STALE_CLAIM_MS));

export function stripePay(env: Env): RefundPay {
  return {
    async refund(pi, purchaseId, _by, attempt) {   // the same parameters whoever asks, so a retry under the same key is accepted
      const r = await stripe<{ id: string; status?: string; amount?: number; currency?: string }>(env, 'POST', '/refunds', { payment_intent: pi, reason: 'requested_by_customer', metadata: { purchase: purchaseId } }, { idempotencyKey: refundKey(purchaseId, attempt) });
      return { id: r?.id || null, status: r?.status || null, ...(r?.amount != null ? { amount: r.amount } : {}), ...(r?.currency ? { currency: r.currency } : {}) };
    },
    async list(pi) {
      return (await stripe<{ data?: StripeRefund[] }>(env, 'GET', '/refunds', { payment_intent: pi, limit: '100' }))?.data || [];
    },
    async refundPart(pi, purchaseId, amount, attempt) {
      return stripe<StripeRefund>(env, 'POST', '/refunds', { payment_intent: pi, amount, reason: 'requested_by_customer', metadata: { purchase: purchaseId, takedown: 'undisputed rest' } }, { idempotencyKey: `refund-rest:${purchaseId}:${attempt}` });
    },
  };
}

// ---- the refund lifecycle (payments v7.3 §6) -------------------------------------------------------------------------
// Each Stripe refund is kept in stripe_refunds with its state: requested (pending, requires_action), then succeeded, or
// failed / canceled. Only the amount that has succeeded reverses a sale: a partial amount takes back its share and the
// buyer keeps the game; the whole amount ends access and reverses both shares. A refund that fails (even after it had
// succeeded) gives the sale back and is listed for an admin, who is emailed.

/** How far along a state is: a refund only moves forward (an older event arriving late never moves it back). */
const RANK: Record<string, number> = { pending: 0, requires_action: 0, succeeded: 1, failed: 2, canceled: 2 };
const FAILED = new Set(['failed', 'canceled']);
export interface StripeRefund { id?: string; status?: string | null; amount?: number; currency?: string | null; failure_reason?: string | null; payment_intent?: string | { id: string } | null; metadata?: Record<string, string> | null }

/**
 * Records a refund's state (from our own call, a webhook, or Stripe's list). Returns true when it newly failed. The state
 * only moves forward, but the amount and currency are Stripe's own and are corrected from any event that carries them,
 * even one whose state is not new. `estimate` marks an amount we worked out ourselves (Stripe's answer had none): it is
 * kept only until Stripe reports the real one.
 */
export async function recordStripeRefund(env: Env, r: StripeRefund, by?: 'buyer' | 'admin' | 'stripe', o: { estimate?: boolean; tries?: number } = {}): Promise<{ pi: string | null; newlyFailed: boolean }> {
  const pi = typeof r.payment_intent === 'string' ? r.payment_intent : r.payment_intent?.id || null;
  const status = String(r.status || 'pending').slice(0, 20);
  if (!r.id || !pi || !(status in RANK)) return { pi, newlyFailed: false };
  const amount = Math.max(0, Math.round(r.amount || 0)), currency = r.currency ? String(r.currency).toLowerCase().slice(0, 8) : null;
  const t = now(), cur = await env.DB.prepare('SELECT status, amount, currency FROM stripe_refunds WHERE id = ?').bind(r.id).first<{ status: string; amount: number; currency: string | null }>();
  if (!cur) {
    const purchase = r.metadata?.purchase || (await env.DB.prepare('SELECT id FROM purchases WHERE payment_intent = ?1 UNION ALL SELECT id FROM skill_purchases WHERE payment_intent = ?1 LIMIT 1').bind(pi).first<{ id: string }>())?.id || null;
    const ins = await env.DB.prepare('INSERT OR IGNORE INTO stripe_refunds (id, payment_intent, purchase_id, amount, currency, status, failure_reason, requested_by, created_at, updated_at, failed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(r.id, pi, purchase, amount, currency, status, FAILED.has(status) ? String(r.failure_reason || status).slice(0, 80) : null, by || 'stripe', t, t, FAILED.has(status) ? t : null).run();
    if (ins.meta.changes) return { pi, newlyFailed: FAILED.has(status) };
    return recordStripeRefund(env, r, by, o);   // written meanwhile by another event: treated as an update
  }
  // Stripe's amount and currency win over an estimate, whatever the state says
  if (!o.estimate && amount > 0 && (amount !== cur.amount || (currency && currency !== cur.currency)))
    await env.DB.prepare('UPDATE stripe_refunds SET amount = ?, currency = COALESCE(?, currency), updated_at = ? WHERE id = ?').bind(amount, currency, t, r.id).run();
  if (status === cur.status || RANK[status] <= (RANK[cur.status] ?? 0)) return { pi, newlyFailed: false };
  // forward only, guarded on the state read: two events at once move it once. A guard that missed means another event
  // moved it meanwhile: the state is read again and this one applies if it is still further along (audit R14 re-review:
  // succeeded and failed arriving together left it succeeded, although failed ranks after it)
  const u = await env.DB.prepare('UPDATE stripe_refunds SET status = ?, failure_reason = ?, updated_at = ?, failed_at = ? WHERE id = ? AND status = ?')
    .bind(status, FAILED.has(status) ? String(r.failure_reason || status).slice(0, 80) : null, t, FAILED.has(status) ? t : null, r.id, cur.status).run();
  if (!u.meta.changes && (o.tries ?? 0) < 5) return recordStripeRefund(env, r, by, { ...o, tries: (o.tries ?? 0) + 1 });
  return { pi, newlyFailed: !!u.meta.changes && FAILED.has(status) };
}

/**
 * Brings a sale in line with what Stripe has actually refunded on its payment: the succeeded total reverses the sale (in
 * part or in full); if a refund counted before has since failed, a fully refunded sale is restored and the failure is
 * left for an admin. Idempotent. `chargeAmount` is the charge's own total when it differs from the order's.
 */
export async function settleStripeRefunds(env: Env, pi: string, chargeAmount?: number, chargeCurrency?: string | null): Promise<'refunded' | 'partial' | 'restored' | 'none'> {
  // Settled until nothing is left to change (external review 2026-12-13): two refund events settled at once each read
  // the succeeded total before acting, so the one that read it first could write back an older total after the other
  // (200p and 300p refunded, the sale left at 200p and the creator charged for 200p). Every pass reads the total again
  // after its own change, so whichever settles last ends the sale at what has actually succeeded.
  let out: 'refunded' | 'partial' | 'restored' | 'none' = 'none';
  for (let n = 0; n < 4; n++) {
    const r = await settleOnce(env, pi, chargeAmount, chargeCurrency);
    if (r === 'none') break;
    out = out === 'none' || r === 'refunded' ? r : out;
  }
  return out;
}

async function settleOnce(env: Env, pi: string, chargeAmount?: number, chargeCurrency?: string | null): Promise<'refunded' | 'partial' | 'restored' | 'none'> {
  const p = await env.DB.prepare("SELECT id, status, price_cents, refunded_cents, currency, presentment_currency, presentment_amount, status = 'paid' AS live, status = 'won_duplicate' AS dup FROM purchases WHERE payment_intent = ?1 AND status IN ('paid', 'refunded', 'dispute_lost', 'won_duplicate') UNION ALL SELECT id, status, price_cents, refunded_cents, currency, presentment_currency, presentment_amount, status = 'paid' AS live, status = 'won_duplicate' AS dup FROM skill_purchases WHERE payment_intent = ?1 AND status IN ('paid', 'refunded', 'dispute_lost', 'won_duplicate') ORDER BY live DESC, dup DESC LIMIT 1")
    .bind(pi).first<{ id: string; status: string; price_cents: number; refunded_cents: number; currency: string | null; presentment_currency: string | null; presentment_amount: number | null }>();
  if (!p) return 'none';
  // Each succeeded refund is compared with the charge in its own currency (Stripe's refund amounts are in the charge's
  // currency: the order's GBP, or what the buyer paid under Adaptive Pricing), never GBP pence against cents of
  // another currency. What has been refunded is then the same share of the order's GBP price (v7.5 §6).
  const totals = chargeTotals(p, chargeAmount, chargeCurrency), own = String(p.currency || 'gbp').toLowerCase();
  const sums = (await env.DB.prepare("SELECT COALESCE(lower(currency), ?2) AS cur, COALESCE(SUM(amount), 0) AS n FROM stripe_refunds WHERE payment_intent = ?1 AND status = 'succeeded' GROUP BY 1").bind(pi, own).all<{ cur: string; n: number }>()).results;
  let share = 0;
  for (const x of sums) {
    const t = totals.get(x.cur);
    if (t && t > 0) share += x.n / t;
    else if (x.n > 0) console.error('refund in a currency its charge does not have, not counted', pi, x.cur, x.n);
  }
  // full only when the charge's own currency says so (review v1 P2-06): ¥1,999 of ¥2,000 is a partial refund, though its
  // share of £10.00 rounds to the whole price, so a partial share stops a penny short of it
  const total = p.price_cents, done = share >= 1 - 1e-9 ? total : Math.min(total - 1, Math.max(0, Math.round(share * total)));
  if (p.status === 'refunded') {
    // a duplicate payment given back at once is marked refunded only when its refund has succeeded
    if (done >= total) {
      await env.DB.batch([
        env.DB.prepare('UPDATE purchases SET refunded_at = ?2 WHERE payment_intent = ?1 AND duplicate = 1 AND refunded_at IS NULL').bind(pi, now()),
        env.DB.prepare('UPDATE skill_purchases SET refunded_at = ?2 WHERE payment_intent = ?1 AND fee_cents + net_cents = 0 AND refunded_at IS NULL').bind(pi, now()),
      ]);
      return 'none';
    }
    // the full refund did not stay successful: the money is still with the platform, so the sale counts again
    if (!(await restoreRefund(env, p.id))) return 'none';
    await env.DB.prepare("UPDATE refund_requests SET status = 'pending', review_reason = 'refund_failed', decided_by = NULL, notified_at = NULL, notice_sent = 0, notice_attempts = 0 WHERE purchase_id = ? AND status IN ('refunded', 'refunding')").bind(p.id).run();
    // the sale is paid again at the partial total it had before the full refund; what has succeeded now may be less (a
    // partial refund that failed too), even nothing, so the total is set to it either way (audit R14 re-review)
    await partialRefund(env, pi, done);
    // a dispute hold reopened by the restore is brought in line with the dispute as Stripe has it now: if the inquiry
    // closed meanwhile, no further event would ever release it (2026-12-12 re-verification, N8)
    const back = await env.DB.prepare('SELECT dispute_ref FROM purchases WHERE id = ?1 AND dispute_open_at IS NOT NULL UNION ALL SELECT dispute_ref FROM skill_purchases WHERE id = ?1 AND dispute_open_at IS NOT NULL').bind(p.id).first<{ dispute_ref: string | null }>();
    if (back?.dispute_ref) {
      try { await applyDispute(env, { ...(await stripe<StripeDispute>(env, 'GET', `/disputes/${encodeURIComponent(back.dispute_ref)}`)), payment_intent: pi }); }
      catch (e) { console.warn('dispute re-read after a failed refund did not work; the next dispute event decides', p.id, (e as Error).message); }
    }
    return 'restored';
  }
  if (done >= total && p.status !== 'dispute_lost') return (await refundPurchase(env, { id: p.id })) ? 'refunded' : 'none';
  // a partial refund that failed after it had succeeded lowers the total again (audit R14/E04): the share comes back.
  // The change is guarded on the total read; when another event changed it meanwhile, the total is read again, so the
  // sale ends at what has succeeded whichever event commits last.
  for (let n = 0, cur = p.refunded_cents || 0; n < 3 && done !== cur; n++) {
    if (await partialRefund(env, pi, done)) return 'partial';
    const now_ = await env.DB.prepare("SELECT refunded_cents, status FROM purchases WHERE id = ?1 UNION ALL SELECT refunded_cents, status FROM skill_purchases WHERE id = ?1").bind(p.id).first<{ refunded_cents: number; status: string }>();
    if (!now_ || !['paid', 'dispute_lost', 'won_duplicate'].includes(now_.status)) break;
    cur = now_.refunded_cents || 0;
  }
  return 'none';
}

/** Every refund on a payment, read from Stripe (the trusted record behind charge.refunded, whose total can include
 *  refunds that have not succeeded yet). */
export async function syncStripeRefunds(env: Env, pi: string, chargeAmount?: number, chargeCurrency?: string | null): Promise<string> {
  const list = await stripe<{ data?: StripeRefund[] }>(env, 'GET', '/refunds', { payment_intent: pi, limit: '100' });
  let failed = 0;
  for (const r of list?.data || []) {
    const rec = await recordStripeRefund(env, { ...r, payment_intent: pi });
    if (rec.newlyFailed) failed++;
    if (r.id && FAILED.has(String(r.status))) {
      await env.DB.prepare("UPDATE refund_requests SET status = 'pending', review_reason = 'refund_failed', decided_by = NULL WHERE refund_ref = ? AND status = 'refunding'").bind(r.id).run();
    }
  }
  if (failed) await refundFailedAlert(env);
  return settleStripeRefunds(env, pi, chargeAmount, chargeCurrency);
}

/**
 * A check on refunds paid in another currency than the order's (v7.5 §6). Under Adaptive Pricing Stripe refunds the
 * buyer in the currency they used at the same exchange rate as the original payment, "so there are no extra costs"
 * (docs.stripe.com/payments/currencies/localize-prices/adaptive-pricing). The sale's own split is reversed in proportion
 * (settleStripeRefunds); the GBP the refund's balance transaction actually took is compared with that share, and any
 * difference (none is expected) is booked as the platform's expense (or gain) so the books match Stripe. A few each run.
 */
export async function fillRefundFx(env: Env, max = 10): Promise<number> {
  const rows = (await env.DB.prepare(`SELECT r.id, r.amount, lower(r.currency) AS currency, r.purchase_id, COALESCE(x.price_cents, y.price_cents) AS price_cents, lower(COALESCE(x.currency, y.currency)) AS own,
      lower(COALESCE(x.presentment_currency, y.presentment_currency)) AS pcur, COALESCE(x.presentment_amount, y.presentment_amount) AS pamount
    FROM stripe_refunds r LEFT JOIN purchases x ON x.id = r.purchase_id LEFT JOIN skill_purchases y ON y.id = r.purchase_id
    WHERE r.status = 'succeeded' AND r.fx_cents IS NULL AND r.currency IS NOT NULL AND r.purchase_id IS NOT NULL AND (r.fx_retry_at IS NULL OR r.fx_retry_at <= ?2)
    ORDER BY r.fx_retry_at IS NOT NULL, r.fx_retry_at LIMIT ?1`).bind(max, now())
    .all<{ id: string; amount: number; currency: string; purchase_id: string; price_cents: number | null; own: string | null; pcur: string | null; pamount: number | null }>()).results;
  let n = 0;
  for (const r of rows) {
    const own = r.own || 'gbp';
    // a refund in the order's own currency has no exchange difference
    if (r.currency === own || !r.price_cents) { await env.DB.prepare('UPDATE stripe_refunds SET fx_cents = 0 WHERE id = ? AND fx_cents IS NULL').bind(r.id).run(); continue; }
    // a row that cannot be checked now waits, longer each time (audit R15), so it never keeps the others out of the run;
    // one that can never be checked is set aside for an admin at once
    if (r.currency !== r.pcur || !(r.pamount! > 0)) {
      console.error('refund currency matches neither the order nor what the buyer paid', r.id, r.currency);
      await fxLater(env, r.id, true, `refund ${r.id} is in ${r.currency}, which is neither the order's currency nor what the buyer paid`);
      continue;
    }
    const rf = await stripe<any>(env, 'GET', `/refunds/${encodeURIComponent(r.id)}`, { 'expand[]': 'balance_transaction' }).catch((e) => { console.warn('refund lookup failed', r.id, (e as Error).message); return null; });
    const bt = rf?.balance_transaction;
    if (!bt || typeof bt !== 'object' || String(bt.currency).toLowerCase() !== own) { await fxLater(env, r.id, false, `refund ${r.id} has no settled ${own.toUpperCase()} balance transaction`); continue; }   // not settled yet, or not in GBP: tried again later
    const gbp = Math.abs(Math.round(bt.amount || 0)), share = Math.round(r.amount * r.price_cents / r.pamount!), fx = gbp - share;
    const guard = { sql: 'EXISTS (SELECT 1 FROM stripe_refunds WHERE id = ? AND fx_cents = ?)', args: [r.id, fx] };
    const [u] = await env.DB.batch([
      env.DB.prepare('UPDATE stripe_refunds SET gbp_debit = ?, fx_cents = ? WHERE id = ? AND fx_cents IS NULL').bind(gbp, fx, r.id),
      ...journal(env, r.purchase_id, `refund_fx:${r.id}`, [['provider_expense', fx], ['stripe_clearing', -fx]], { evidence: `${bt.id} ${bt.currency} ${bt.amount} for refund ${r.id} ${r.amount} ${r.currency}`, guard }),
    ]);
    if (u.meta.changes) n++;
  }
  return n;
}

/** Puts off an exchange check that could not be done: a growing wait, and after REFUND_JOB_TRIES (or at once when it can
 *  never be done) it is set aside and an admin is told once. */
async function fxLater(env: Env, id: string, never: boolean, why: string): Promise<void> {
  const r = await env.DB.prepare('UPDATE stripe_refunds SET fx_attempts = fx_attempts + 1 WHERE id = ? AND fx_cents IS NULL RETURNING fx_attempts').bind(id).first<{ fx_attempts: number }>();
  const tries = r?.fx_attempts ?? 0, dead = never || tries >= REFUND_JOB_TRIES;
  await env.DB.prepare('UPDATE stripe_refunds SET fx_retry_at = ? WHERE id = ?').bind(dead ? 8.64e15 : now() + refundJobWait(tries), id).run();
  if (dead && (never ? tries === 1 : tries === REFUND_JOB_TRIES)) await moneyAlertMail(env, 'a refund\'s exchange check was set aside', [`${why}.`, 'Compare the refund with its balance transaction in Stripe and book any difference by hand.']).catch(() => 0);
}

/** Emails the admins when a refund failed; the Admin Money page lists failures until one is resolved. */
export async function refundFailedAlert(env: Env): Promise<void> {
  await refundFailedMail(env).catch((e) => console.error('refund failure alert not sent', (e as Error).message));
}

/** Failed refunds not yet resolved, for Admin, Money. */
export async function failedRefunds(env: Env) {
  return (await env.DB.prepare('SELECT r.*, COALESCE(p.title, s.title) AS title FROM stripe_refunds r LEFT JOIN purchases x ON x.id = r.purchase_id LEFT JOIN projects p ON p.id = x.project_id LEFT JOIN skill_purchases y ON y.id = r.purchase_id LEFT JOIN projects s ON s.id = y.project_id WHERE r.failed_at IS NOT NULL AND r.resolved_at IS NULL ORDER BY r.failed_at LIMIT 200').all()).results;
}
export async function resolveFailedRefund(env: Env, id: string, note: string): Promise<boolean> {
  if (!String(note || '').trim()) throw new AppError(400, 'Say how the failed refund was resolved.', 'note_required');
  const r = await env.DB.prepare('UPDATE stripe_refunds SET resolved_at = ?, resolved_note = ? WHERE id = ? AND failed_at IS NOT NULL AND resolved_at IS NULL').bind(now(), String(note).trim().slice(0, 300), id).run();
  return !!r.meta.changes;
}

/**
 * Sends the money back through the original payment. The purchase must still be paid. Safe to run twice: the Stripe call
 * is keyed on the purchase.
 *
 * A Stripe refund can stay pending. Until it succeeds the buyer keeps access, the request shows 'refunding', and the
 * creator's earnings from that sale stay on hold (src/payouts.ts CLEARED). When Stripe reports success (the refund here,
 * or refund.updated / charge.refunded later) access ends and both shares of the original split are reversed once.
 */
export async function settleRefund(env: Env, _s: RefundSettings, p: PurchaseRow, requestId: string, by: 'buyer' | 'admin', pay: RefundPay): Promise<'refunded' | 'refunding'> {
  const stripePaid = p.provider === 'stripe' && !!p.payment_intent;
  // Claim this attempt with a guarded change (pending → refunding, attempt n): two approvals of one request at once,
  // or an admin refund racing the removal job, send one refund, and the other is told it is already under way.
  // A claim left by a Worker that stopped before Stripe answered is taken again after STALE_CLAIM_MS; the new attempt
  // first adopts any refund the earlier one made (refundAttempt), so it never refunds twice.
  const t0 = now();
  const cur = await env.DB.prepare(`SELECT status, refund_attempts FROM refund_requests WHERE id = ? AND ${claimable(t0)}`).bind(requestId).first<{ status: string; refund_attempts: number }>();
  if (!cur) throw new AppError(409, 'This refund is already being processed.', 'refund_in_progress');
  const n = (cur.refund_attempts || 0) + 1;
  const claim = await env.DB.prepare(`UPDATE refund_requests SET status = 'refunding', refund_attempts = ?1, refund_claimed_at = ?2, decided_at = COALESCE(decided_at, ?2) WHERE id = ?3 AND refund_attempts = ?4 AND ${claimable(t0)}`)
    .bind(n, t0, requestId, n - 1).run();
  if (!claim.meta.changes) throw new AppError(409, 'This refund is already being processed.', 'refund_in_progress');
  const giveBack = async (why: string) => {
    await env.DB.prepare("UPDATE refund_requests SET status = 'pending', review_reason = 'refund_failed', failure_reason = COALESCE(?1, failure_reason) WHERE id = ?2 AND status = 'refunding' AND refund_attempts = ?3").bind(why.slice(0, 80), requestId, n).run();
  };
  let r: { id: string | null; status: string | null; amount?: number; currency?: string };
  try {
    r = stripePaid ? await refundAttempt(env, p, by, pay, n) : { id: null, status: 'succeeded' };
  } catch (e) { await giveBack((e as AppError).code || 'stripe_error'); throw e; }
  // The refund's state as recorded, which only moves forward, wins over Stripe's first answer (external review
  // 2026-12-13): a refund.failed event handled before this write found no request with this refund yet, so the request
  // stayed 'refunding' for good. It is read again after the write and a failure gives the request back here.
  const known = r.id ? await env.DB.prepare('SELECT status, failure_reason FROM stripe_refunds WHERE id = ?').bind(r.id).first<{ status: string; failure_reason: string | null }>() : null;
  const state = known && (RANK[known.status] ?? 0) > (RANK[String(r.status)] ?? 0) ? known.status : r.status;
  await env.DB.prepare(`UPDATE refund_requests SET refund_ref = ?1, platform_fee_cents = ?2, creator_net_cents = ?3, stripe_refund_status = COALESCE(?4, stripe_refund_status), currency = ?6 WHERE id = ?5`)
    .bind(r.id, p.fee_cents, p.net_cents, state, requestId, p.currency || 'gbp').run();
  if (stripePaid) {
    const after = r.id ? (await env.DB.prepare('SELECT status, failure_reason FROM stripe_refunds WHERE id = ?').bind(r.id).first<{ status: string; failure_reason: string | null }>()) : null;
    if (after && FAILED.has(after.status)) {
      await env.DB.prepare('UPDATE refund_requests SET failure_reason = ?1, stripe_refund_status = ?2, decided_by = NULL WHERE id = ?3').bind(String(after.failure_reason || after.status).slice(0, 80), after.status, requestId).run();
      await giveBack(String(after.failure_reason || after.status));
      throw new AppError(502, 'The refund failed and no money moved. Try again.', 'refund_failed');
    }
    if (state !== 'succeeded' && after?.status !== 'succeeded') return 'refunding';
    await settleStripeRefunds(env, p.payment_intent!);
    // Only a sale Stripe has refunded in full counts as refunded: anything less goes back to an admin, with no email
    const still = await env.DB.prepare("SELECT 1 FROM purchases WHERE id = ?1 AND status IN ('paid', 'won_duplicate') UNION ALL SELECT 1 FROM skill_purchases WHERE id = ?1 AND status IN ('paid', 'won_duplicate')").bind(p.id).first();
    if (still) { await giveBack('refund_incomplete'); throw new AppError(409, 'The refund was not made. Try again.', 'refund_missing'); }
  } else {
    await refundPurchase(env, { id: p.id });   // access goes, the sale no longer counts, the request is marked refunded
  }
  await env.DB.prepare("UPDATE refund_requests SET status = 'refunded' WHERE id = ? AND status = 'refunding'").bind(requestId).run();
  return 'refunded';
}

/**
 * One Stripe attempt for a refund (attempt n of the request). Before a new attempt, a refund already on the payment that
 * has not failed (an earlier attempt whose answer was lost) is used instead of making another. Only a refund Stripe made
 * now, or one that has not failed, counts: an earlier failed refund handed back again (a replay) is a failure here, so
 * nothing is marked refunded and no email goes out.
 */
async function refundAttempt(env: Env, p: PurchaseRow, by: 'buyer' | 'admin', pay: RefundPay, n: number): Promise<{ id: string | null; status: string | null; amount?: number; currency?: string }> {
  const pi = p.payment_intent!, own = String(p.currency || 'gbp').toLowerCase();
  const known = async (id: string) => (await env.DB.prepare('SELECT status FROM stripe_refunds WHERE id = ?').bind(id).first<{ status: string }>())?.status || null;
  if (n > 1 && pay.list) {
    for (const x of await pay.list(pi)) {
      const st = String(x.status || '');
      // only a refund one of this request's own attempts made (our metadata names the purchase), never another refund on
      // the payment such as an earlier partial one from the Dashboard
      if (!x.id || x.metadata?.purchase !== p.id || FAILED.has(st) || FAILED.has(String(await known(x.id)))) continue;
      await recordStripeRefund(env, { ...x, payment_intent: pi, metadata: { purchase: p.id } }, by);
      return { id: x.id, status: st || null, amount: x.amount, currency: x.currency || undefined };
    }
  }
  const r = await pay.refund(pi, p.id, by, n);
  if (!r.id) throw new AppError(502, 'The refund was not made. Try again.', 'refund_missing');
  const before = await known(r.id);
  if ((before && FAILED.has(before)) || FAILED.has(String(r.status))) {
    if (!before) await recordStripeRefund(env, { id: r.id, status: r.status, amount: r.amount, currency: r.currency, payment_intent: pi, metadata: { purchase: p.id } }, by);
    throw new AppError(502, 'The refund failed and no money moved. Try again.', 'refund_replayed');
  }
  // Stripe always reports the refund's amount and currency; without them (a test double) the estimate is what is left of
  // the order, in its own currency, until Stripe's own figures arrive
  const estimate = r.amount == null;
  await recordStripeRefund(env, { id: r.id, status: r.status, amount: estimate ? Math.max(0, p.price_cents - ((p as { refunded_cents?: number }).refunded_cents || 0)) : r.amount, currency: estimate ? own : r.currency || own, payment_intent: pi, metadata: { purchase: p.id } }, by, { estimate });
  return r;
}

/**
 * Stripe reported a refund's new state (refund.created, refund.updated, refund.failed): it is recorded, the sale is
 * brought in line with what has succeeded, and the request it belongs to follows. A failure sends the request back to an
 * admin with the reason and emails the admins. Returns whether a request was found.
 */
export async function syncRefund(env: Env, refund: StripeRefund): Promise<boolean> {
  if (!refund?.id) return false;
  const { pi, newlyFailed } = await recordStripeRefund(env, refund);
  const r = await env.DB.prepare(`UPDATE refund_requests SET stripe_refund_status = ?1, failure_reason = ?2
      WHERE refund_ref = ?3 OR (refund_ref IS NULL AND ?4 IS NOT NULL AND purchase_id IN (SELECT id FROM purchases WHERE payment_intent = ?4))`)
    .bind(String(refund.status || '').slice(0, 40) || null, FAILED.has(String(refund.status)) ? String(refund.failure_reason || 'unknown').slice(0, 80) : null, refund.id, pi).run();
  if (FAILED.has(String(refund.status))) {
    // the money did not go back: the buyer keeps the game and the request goes back to an admin
    await env.DB.prepare("UPDATE refund_requests SET status = 'pending', review_reason = 'refund_failed', decided_by = NULL WHERE refund_ref = ? AND status = 'refunding'").bind(refund.id).run();
    if (newlyFailed) await refundFailedAlert(env);
  }
  if (pi) {
    const out = await settleStripeRefunds(env, pi);
    // a purchase-help case about this sale follows the refund's outcome (audit R16 re-review)
    if (out === 'refunded' || refund.status === 'succeeded' || FAILED.has(String(refund.status))) {
      const sale = await env.DB.prepare('SELECT id, status FROM purchases WHERE payment_intent = ?').bind(pi).first<{ id: string; status: string }>();
      if (sale && (out === 'refunded' || (refund.status === 'succeeded' && sale.status === 'refunded') || FAILED.has(String(refund.status)))) {
        const outcome = out === 'refunded' || (refund.status === 'succeeded' && sale.status === 'refunded') ? 'refunded' : 'failed';
        await (await import('./purchase-help')).caseRefundOutcome(env, sale.id, outcome).catch((e) => console.error('case update after a refund failed', sale.id, String(e)));
      }
    }
    // every delivery of a succeeded refund looks for its untold request, not only the one that settled it: a replay after
    // a stop between the settlement and the mails still tells both people, once (re-review 54b6312 §8)
    if (refund.status === 'succeeded') {
      const q = await env.DB.prepare("SELECT id FROM refund_requests WHERE refund_ref = ? AND status = 'refunded' AND notified_at IS NULL").bind(refund.id).first<{ id: string }>();
      if (q) await notifyRefundDecision(env, q.id);
    }
  }
  return !!r.meta.changes;
}

/** The plain-English sentence for each reason, for API errors (the web app has its own, translated). */
export function reasonText(s: RS, r: RefundReason): string {
  return {
    window: `More than ${s.refund_window_hours} hours have passed since you bought it.`,
    played: `You have played it for ${s.refund_max_play_minutes} minutes or more.`,
    refunded_before: 'You already had this game refunded once, so buying it again is final.',
    not_charged: 'This game was given to you, so nothing was paid.',
    gift: 'Gifted games are non-refundable.',
    off: 'Refunds are not available.',
    denied: 'A refund request for this purchase was declined.',
    disputed: 'This payment is being disputed with your card issuer, so the dispute decides whether you get your money back.',
    not_paid: 'This purchase was already refunded.',
  }[r];
}

/** Who started a refund (audit E05): the buyer (or the creator agreeing to the buyer's request), or the platform itself
 *  correcting something (an admin) or taking a game down (removal). Only the buyer's own count towards their limits. */
export type RefundOrigin = 'buyer' | 'creator' | 'admin' | 'removal';
/** SQL: the purchase (alias `p`) was refunded on the platform's own initiative, so it is not the buyer's own refund. */
/** SQL (alias p): the refund was not the buyer's own request. Only a buyer's own refunds count towards "refunds often"
 *  (review 2026-12-15 Z8): one the creator gave, one the platform made (an admin, a takedown, an automatic refund of a
 *  small sale on a fraud warning or inquiry) and one made in the Stripe Dashboard (no request here) do not. */
export const PLATFORM_REFUND = "NOT EXISTS (SELECT 1 FROM refund_requests q WHERE q.purchase_id = p.id AND COALESCE(q.origin, 'buyer') = 'buyer')";
/** SQL (alias p): an admin or a takedown refunded it. Such a refund does not make buying the game again final; any other
 *  refund (the buyer's, the creator's, one made in the Dashboard) does. */
const STAFF_REFUND = "EXISTS (SELECT 1 FROM refund_requests q WHERE q.purchase_id = p.id AND q.origin IN ('admin', 'removal'))";

const insertRequest = (env: Env, a: { id: string; p: PurchaseRow; status: 'pending'; note: string | null; played: number; review: string | null; by: string | null; t: number; origin: RefundOrigin }) =>
  env.DB.prepare("INSERT INTO refund_requests (id, purchase_id, user_id, project_id, owner_id, price_cents, status, note, played_seconds, bought_at, review_reason, decided_by, created_at, origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (purchase_id) DO NOTHING")
    .bind(a.id, a.p.id, a.p.user_id, a.p.project_id, a.p.owner_id, a.p.price_cents, a.status, a.note, a.played, a.p.created_at, a.review, a.by, a.t, a.origin).run();

/**
 * A chargeback in progress decides the money, and Stripe refuses a refund on it (charge_disputed); an inquiry (warning_*)
 * can still be refunded, which closes it. Read from Stripe; if it cannot be read, the refund is tried (F4), and Stripe
 * refuses it if the dispute is formal. Every refund entry point asks this same question (audit R14 re-review): the buyer,
 * an admin approving a request or refunding directly, a creator from a purchase-help case, and a takedown.
 */
async function refusedWhileDisputed(env: Env, p: PurchaseRow): Promise<void> {
  const pd = p as PurchaseRow & { dispute_open_at?: number | null; dispute_ref?: string | null };
  if (!(pd.dispute_open_at && pd.dispute_ref && p.payment_intent)) return;
  const d = await stripe<{ status?: string }>(env, 'GET', `/disputes/${encodeURIComponent(pd.dispute_ref)}`).catch(() => null);
  if (d?.status && !String(d.status).startsWith('warning_') && !['won', 'lost', 'prevented'].includes(d.status))
    throw new AppError(409, 'This payment is being disputed with your card issuer, so the dispute decides whether you get your money back.', 'refund_disputed');
}

/**
 * A buyer refunds one of their game purchases. Checks the policy on the server and refunds at once when the platform can
 * settle it by itself; otherwise records a request for an admin. Returns what happened.
 */
export async function requestRefund(env: Env, s: RefundSettings, userId: string, purchaseId: string, note: string, pay: RefundPay, origin?: string): Promise<{ id: string; status: 'refunded' | 'pending'; review_reason: string | null }> {
  const p = await env.DB.prepare('SELECT x.*, g.title FROM purchases x JOIN projects g ON g.id = x.project_id WHERE x.id = ? AND x.user_id = ?').bind(purchaseId, userId).first<PurchaseRow>();
  if (!p) {
    if (await env.DB.prepare('SELECT 1 FROM skill_purchases WHERE id = ? AND user_id = ?').bind(purchaseId, userId).first()) throw new AppError(409, 'Build skills are non-refundable.', 'skill_non_refundable');
    throw notFound('No such purchase.');
  }
  if (p.gifted_by) throw new AppError(409, 'Gifted games are non-refundable.', 'gift_non_refundable');
  await refusedWhileDisputed(env, p);
  const t = now(), st = (await refundStates(env, s, userId, [p], t)).get(p.id)!;
  if (st.request) throw new AppError(409, st.request.status === 'pending' ? 'You already asked for a refund of this game. We will email you when it is decided.' : 'A refund was already made or requested for this purchase.', 'refund_requested');
  if (!st.refundable) throw new AppError(409, `This game cannot be refunded: ${st.reasons.map((r) => reasonText(s, r)).join(' ')}`, 'not_refundable', st.reasons.join(','));
  // Goes to the platform instead of through at once: the account refunds too often (and loses self-service from now
  // on), the play time could not be confirmed (the page's check-ins were blocked while the game kept running), or
  // automatic refunds are off.
  const review = st.review_reason || (st.unconfirmed ? 'play_unconfirmed' : s.refund_auto === false ? 'manual' : null);
  if (review === 'frequent') await env.DB.prepare('UPDATE users SET refund_review_at = ? WHERE id = ? AND refund_review_at IS NULL').bind(t, userId).run();
  const id = 'rfr_' + rid(16);
  const ins = await insertRequest(env, { id, p, status: 'pending', note: note.trim().slice(0, 1000) || null, played: st.played_seconds, review, by: review ? null : 'auto', t, origin: 'buyer' });
  if (!ins.meta.changes) throw new AppError(409, 'A refund was already made or requested for this purchase.', 'refund_requested');
  if (!review) {
    let done: 'refunded' | 'refunding';
    try {
      done = await settleRefund(env, s, p, id, 'buyer', pay);
    } catch (e) {
      // Stripe did not refund: nothing changed hands, so it waits for an admin, who can try again.
      console.error('refund: Stripe refund failed', p.id, (e as Error).message);
      await env.DB.prepare("UPDATE refund_requests SET review_reason = 'refund_failed', decided_by = NULL WHERE id = ? AND status = 'pending'").bind(id).run();
      await refundReceivedMail(env, id, origin).catch(() => false);
      await moneyAlertMail(env, `Refund failed & waiting for review: ${p.title || p.project_id}`, [
        `Refund request ${id} for purchase ${p.id} (${p.title || p.project_id}, ${gbp(p.price_cents)}) could not be settled automatically and needs admin review.`,
        `Reason: refund_failed (${(e as Error).message.slice(0, 200)})`,
      ]).catch(() => 0);
      return { id, status: 'pending', review_reason: 'refund_failed' };
    }
    if (done === 'refunding') return { id, status: 'pending', review_reason: 'processing' };
    await notifyRefundDecision(env, id, origin);
    return { id, status: 'refunded', review_reason: null };
  }
  await refundReceivedMail(env, id, origin).catch(() => false);
  await moneyAlertMail(env, `Refund waiting for review: ${p.title || p.project_id}`, [
    `Refund request ${id} for purchase ${p.id} (${p.title || p.project_id}, ${gbp(p.price_cents)}) requires manual review.`,
    `Reason: ${review}`,
  ]).catch(() => 0);
  return { id, status: 'pending', review_reason: review };
}

/**
 * Tells the buyer the outcome of their refund request and, for a refund, the creator (re-review 54b6312 §8). The request
 * is claimed first (notified_at), so the same outcome is mailed once however many paths reach it. Each mail is marked
 * sent only once it went out (review v1 P1-10: the claim alone counted as told, so a mail that failed was never sent);
 * a claim whose mails did not all go out (a send failed, or the Worker stopped) is taken again after NOTICE_RETRY_MS by
 * refundNoticesDue, and only the missing mail is sent, up to NOTICE_TRIES times. A request whose refund failed and
 * succeeded again is told again. Returns whether this call sent anything.
 */
export async function notifyRefundDecision(env: Env, id: string, origin?: string, opts: { skipCreator?: boolean } = {}): Promise<boolean> {
  const t = now();
  const c = await env.DB.prepare(`UPDATE refund_requests SET notice_sent = CASE WHEN notified_at IS NULL THEN 0 ELSE notice_sent END, notified_at = ?1
      WHERE id = ?2 AND status IN ('refunded', 'denied') AND (notified_at IS NULL OR (notified_at < ?3 AND notice_sent < (CASE WHEN status = 'refunded' AND origin = 'removal' AND EXISTS (SELECT 1 FROM purchases p WHERE p.id = purchase_id AND p.gifted_by IS NOT NULL) THEN 7 ELSE 3 END) AND notice_attempts < ?4))`).bind(t, id, t - NOTICE_RETRY_MS, NOTICE_TRIES).run();
  if (!c.meta.changes) return false;
  const q = await env.DB.prepare(`SELECT q.status, q.origin, q.notice_sent, p.gifted_by, b.email AS buyer, o.email AS creator, payer.email AS payer
      FROM refund_requests q LEFT JOIN purchases p ON p.id = q.purchase_id LEFT JOIN users b ON b.id = q.user_id LEFT JOIN users o ON o.id = q.owner_id LEFT JOIN users payer ON payer.id = p.gifted_by WHERE q.id = ?`).bind(id)
    .first<{ status: string; origin: string | null; notice_sent: number; gifted_by: string | null; buyer: string | null; creator: string | null; payer: string | null }>();
  if (!q) return false;
  const hasPayer = !!(q.gifted_by && q.origin === 'removal' && q.status === 'refunded');
  const mailable = (e: string | null) => !!e && !e.endsWith('.invalid');
  // a mail with no one to send it to counts as sent (1 = buyer/recipient, 2 = creator, 4 = gift payer)
  let sent = (q.notice_sent || 0) | (mailable(q.buyer) ? 0 : 1) | (q.status === 'refunded' && mailable(q.creator) ? 0 : 2) | (hasPayer ? (mailable(q.payer) ? 0 : 4) : 0);
  const was = sent;
  const [b, o, p] = await Promise.all([
    !(sent & 1) ? refundDecidedMail(env, id, origin, 'buyer').catch(() => false) : false,
    !(sent & 2) && !opts.skipCreator ? saleRefundedMail(env, id, origin).catch(() => false) : false,
    hasPayer && !(sent & 4) ? refundDecidedMail(env, id, origin, 'payer').catch(() => false) : false,
  ]);
  if (b) sent |= 1;
  if (o) sent |= 2;
  if (p) sent |= 4;
  const allSent = hasPayer ? 7 : 3;
  const complete = sent === allSent || (!!opts.skipCreator && (sent | 2) === allSent);
  await env.DB.prepare('UPDATE refund_requests SET notice_sent = ?, notice_attempts = notice_attempts + ? WHERE id = ? AND notified_at = ?').bind(sent, complete ? 0 : 1, id, t).run();
  return sent !== was;
}
const NOTICE_RETRY_MS = 10 * 60_000, NOTICE_TRIES = 8;

/** Scheduled: refund outcomes committed more than 10 minutes ago whose mails were never sent (the Worker stopped between
 *  the settlement and the mails, or a send failed). A refund of a sale not paid through Stripe is not mailed, as before. */
export async function refundNoticesDue(env: Env, max = 20): Promise<number> {
  const old = now() - NOTICE_RETRY_MS;
  const rows = (await env.DB.prepare(`SELECT q.id FROM refund_requests q JOIN purchases p ON p.id = q.purchase_id
      WHERE (q.status = 'denied' OR (q.status = 'refunded' AND p.provider = 'stripe'))
        AND ((q.notified_at IS NULL AND COALESCE(q.decided_at, q.created_at) < ?1) OR (q.notified_at < ?1 AND q.notice_sent < (CASE WHEN q.status = 'refunded' AND q.origin = 'removal' AND p.gifted_by IS NOT NULL THEN 7 ELSE 3 END) AND q.notice_attempts < ?3))
      ORDER BY q.decided_at LIMIT ?2`).bind(old, max, NOTICE_TRIES).all<{ id: string }>()).results;
  let n = 0;
  for (const r of rows) if (await notifyRefundDecision(env, r.id)) n++;
  return n;
}

/** An admin settles a waiting request: approve refunds it (it was eligible when it was made, whatever the time now),
 *  deny keeps the sale and tells the buyer why. */
export async function decideRefund(env: Env, s: RefundSettings, adminId: string, requestId: string, action: 'approve' | 'deny', note: string, pay: RefundPay, origin?: string): Promise<'refunded' | 'denied'> {
  const r = await env.DB.prepare(`SELECT * FROM refund_requests WHERE id = ? AND ${claimable()}`).bind(requestId).first<{ id: string; purchase_id: string }>();
  if (!r) throw notFound('No open refund request with that id. It may have been decided meanwhile.');
  const msg = note.trim().slice(0, 500) || null;
  if (action === 'deny') {
    // a stale claim may have moved money before its Worker stopped, so it can only be approved (which finds that refund)
    if ((r as { status?: string }).status === 'refunding') throw new AppError(409, 'This refund is already being processed.', 'refund_in_progress');
    const d = await env.DB.prepare("UPDATE refund_requests SET status = 'denied', decided_by = ?, decision_note = ?, decided_at = ? WHERE id = ? AND status = 'pending'").bind('admin:' + adminId, msg, now(), r.id).run();
    if (!d.meta.changes) throw notFound('That request was decided meanwhile.');
    await notifyRefundDecision(env, r.id, origin);
    return 'denied';
  }
  const p = await env.DB.prepare('SELECT x.*, g.title FROM purchases x JOIN projects g ON g.id = x.project_id WHERE x.id = ?').bind(r.purchase_id).first<PurchaseRow>();
  if (!p || p.status !== 'paid') {
    await env.DB.prepare(`UPDATE refund_requests SET status = 'closed', decided_by = ?, decided_at = ? WHERE id = ? AND ${claimable()}`).bind('admin:' + adminId, now(), r.id).run();
    throw new AppError(409, 'That purchase was already refunded or disputed, so the request was closed.', 'not_paid');
  }
  await refusedWhileDisputed(env, p);
  await env.DB.prepare(`UPDATE refund_requests SET decided_by = ?, decision_note = ? WHERE id = ? AND ${claimable()}`).bind('admin:' + adminId, msg, r.id).run();
  if (await settleRefund(env, s, p, r.id, 'admin', pay) === 'refunded') await notifyRefundDecision(env, r.id, origin);
  return 'refunded';
}

/** An admin refunds a game purchase directly (support cases, or where the law requires it), with the same books. The
 *  creator who sold it can do the same for their own sale from a purchase-help case (`as: 'creator'`, src/purchase-help.ts). */
export async function adminRefund(env: Env, s: RefundSettings, adminId: string, purchaseId: string, pay: RefundPay, origin?: string, opts: { as?: 'admin' | 'creator'; origin?: RefundOrigin; hold?: string; deferCreatorNotice?: boolean } = {}): Promise<'held' | void> {
  const as = opts.as || 'admin', source: RefundOrigin = opts.origin || (as === 'creator' ? 'creator' : adminId === 'removal' ? 'removal' : 'admin');
  const p = await env.DB.prepare('SELECT x.*, g.title FROM purchases x JOIN projects g ON g.id = x.project_id WHERE x.id = ?').bind(purchaseId).first<PurchaseRow>();
  if (!p) {
    if (await env.DB.prepare('SELECT 1 FROM skill_purchases WHERE id = ?').bind(purchaseId).first()) throw new AppError(409, 'Build skills are non-refundable.', 'skill_non_refundable');
    throw notFound();
  }
  if (p.status !== 'paid' && p.status !== 'won_duplicate') throw new AppError(400, 'Already refunded.', 'bad_request');
  // gifts are final except on a violation takedown (source === 'removal', owner decision D4); a voluntary refund that
  // the law requires is made in the Stripe Dashboard, whose webhook takes the game back and the creator's credit like any refund
  if (p.gifted_by && as === 'creator') throw new AppError(409, 'Gifted games are non-refundable.', 'gift_non_refundable');
  if (p.gifted_by && source !== 'removal') throw new AppError(409, 'Gifted games are non-refundable. If a refund is required by law, refund the payment in the Stripe Dashboard: access and the creator\'s credit follow it.', 'gift_non_refundable');
  await refusedWhileDisputed(env, p);
  const open = await env.DB.prepare(`SELECT id FROM refund_requests WHERE purchase_id = ? AND ${claimable()}`).bind(p.id).first<{ id: string }>();
  let id = open?.id;
  if (!id) {
    id = 'rfr_' + rid(16);
    // a purchase whose earlier request was denied gets its row reused: one row per purchase
    const prev = await env.DB.prepare('SELECT id FROM refund_requests WHERE purchase_id = ?').bind(p.id).first<{ id: string }>();
    // (the denial's time and note are cleared, so the record shows when and why it was refunded, not the old denial)
    // (only a closed request is reopened: one already refunding is left to finish, so two refunds are never sent)
    if (prev) {
      id = prev.id;
      const re = await env.DB.prepare("UPDATE refund_requests SET status = 'pending', decided_at = NULL, decision_note = NULL, review_reason = ?, origin = ?, notified_at = NULL, notice_sent = 0, notice_attempts = 0 WHERE id = ? AND status IN ('denied', 'closed')").bind(as, source, id).run();
      if (!re.meta.changes) throw new AppError(409, 'A refund of this purchase is already being processed.', 'refund_in_progress');
    }
    else await insertRequest(env, { id, p, status: 'pending', note: null, played: 0, review: as, by: null, t: now(), origin: source });
  }
  // `hold`: the request waits for an admin instead of being sent (a creator agreed to a refund their earnings cannot
  // cover, audit R16). While it is open the sale's credit is held, and decideRefund sends it.
  if (opts.hold) {
    await env.DB.prepare("UPDATE refund_requests SET review_reason = ?, decided_by = NULL WHERE id = ? AND status = 'pending'").bind(opts.hold, id).run();
    return 'held';
  }
  await env.DB.prepare('UPDATE refund_requests SET decided_by = ? WHERE id = ?').bind(as + ':' + adminId, id).run();
  if (await settleRefund(env, s, p, id, 'admin', pay) === 'refunded' && p.provider === 'stripe') await notifyRefundDecision(env, id, origin, { skipCreator: !!opts.deferCreatorNotice });
}

/** A buyer's purchase history: every game and build skill they bought, newest first, each game with its refund state. */
export async function purchaseHistory(env: Env, s: RS & Limits, userId: string, origin: string, opts?: { limit?: number; offset?: number }) {
  const limit = Math.max(1, Math.min(200, Math.floor(opts?.limit ?? 200)));
  const offset = Math.max(0, Math.min(200_000, Math.floor(opts?.offset ?? 0)));
  const page = Math.floor(offset / limit) + 1;
  const gameWhere = "(x.user_id = ?1 AND NOT (x.gifted_by IS NOT NULL AND x.status = 'refunded')) OR (x.gifted_by = ?1 AND x.duplicate = 0 AND x.status = 'refunded' AND EXISTS (SELECT 1 FROM refund_requests qr WHERE qr.purchase_id = x.id AND qr.origin = 'removal'))";
  const skillWhere = 'x.user_id = ?1';
  const [slice, tot] = await Promise.all([
    env.DB.prepare(`SELECT id, item, created_at FROM (
        SELECT x.id, 'game' AS item, x.created_at FROM purchases x JOIN projects p ON p.id = x.project_id WHERE ${gameWhere}
        UNION ALL
        SELECT x.id, 'skill' AS item, x.created_at FROM skill_purchases x JOIN projects p ON p.id = x.project_id WHERE ${skillWhere}
      ) ORDER BY created_at DESC, id DESC LIMIT ?2 OFFSET ?3`).bind(userId, limit, offset).all<{ id: string; item: 'game' | 'skill'; created_at: number }>(),
    env.DB.prepare(`SELECT
        (SELECT COUNT(*) FROM purchases x JOIN projects p ON p.id = x.project_id WHERE ${gameWhere}) +
        (SELECT COUNT(*) FROM skill_purchases x JOIN projects p ON p.id = x.project_id WHERE ${skillWhere}) AS n`).bind(userId).first<{ n: number }>(),
  ]);
  const gameIds = slice.results.filter((r) => r.item === 'game').map((r) => r.id);
  const skillIds = slice.results.filter((r) => r.item === 'skill').map((r) => r.id);
  const [games, skills] = await Promise.all([
    gameIds.length
      ? env.DB.prepare('SELECT x.*, p.title, p.slug, p.cover_key FROM purchases x JOIN projects p ON p.id = x.project_id WHERE x.id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(gameIds)).all<PurchaseRow & { title: string; slug: string; cover_key: string | null; refunded_at: number | null }>()
      : Promise.resolve({ results: [] as (PurchaseRow & { title: string; slug: string; cover_key: string | null; refunded_at: number | null })[] }),
    skillIds.length
      ? env.DB.prepare('SELECT x.id, x.price_cents, x.status, x.provider, x.created_at, p.title, p.slug, p.cover_key FROM skill_purchases x JOIN projects p ON p.id = x.project_id WHERE x.id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(skillIds)).all<{ id: string; price_cents: number; status: string; provider: string; created_at: number; title: string; slug: string; cover_key: string | null }>()
      : Promise.resolve({ results: [] as { id: string; price_cents: number; status: string; provider: string; created_at: number; title: string; slug: string; cover_key: string | null }[] }),
  ]);
  const states = await refundStates(env, s, userId, games.results);
  const cover = (key: string | null) => (key ? `${origin}/api/media/${key}` : null);   // the game's cover, for the list's thumbnails
  // gifts: who gave each one (for recipients) or who received each refunded takedown gift (for payers)
  const peerIds = [...new Set(games.results.flatMap((g) => g.gifted_by === userId ? [g.user_id] : g.gifted_by ? [g.gifted_by] : []))];
  const names = new Map<string, { id: string; name: string }>();
  if (peerIds.length) for (const u of (await env.DB.prepare('SELECT id, name, status FROM users WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(peerIds)).all<{ id: string; name: string; status: string }>()).results) names.set(u.id, { id: u.id, name: u.status === 'active' ? u.name : 'Deleted account' });
  const removalReqs = gameIds.length
    ? new Set((await env.DB.prepare("SELECT purchase_id FROM refund_requests WHERE origin = 'removal' AND status = 'refunded' AND purchase_id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(gameIds)).all<{ purchase_id: string }>()).results.map((r) => r.purchase_id))
    : new Set<string>();
  const byGame = new Map(games.results.map((g) => [g.id, { id: g.id, item: 'game' as const, title: g.title, slug: g.slug, cover: cover(g.cover_key), price_cents: g.price_cents, status: g.status, gift: g.provider !== 'stripe' || !!g.gifted_by, gifted_by: g.user_id === userId && g.gifted_by ? names.get(g.gifted_by) ?? null : null, gifted_to: g.gifted_by === userId ? names.get(g.user_id) ?? null : null, takedown_refund: g.gifted_by === userId && removalReqs.has(g.id), created_at: g.created_at, refunded_at: g.refunded_at ?? null, refund: pub(states.get(g.id)!) }]));
  const bySkill = new Map(skills.results.map((k) => [k.id, { id: k.id, item: 'skill' as const, title: k.title, slug: k.slug, cover: cover(k.cover_key), price_cents: k.price_cents, status: k.status, gift: k.provider !== 'stripe', created_at: k.created_at, refunded_at: null, refund: null }]));
  const list = slice.results.map((r) => (r.item === 'game' ? byGame.get(r.id) : bySkill.get(r.id))).filter((x): x is NonNullable<typeof x> => !!x);
  const total = tot?.n || 0;
  return { purchases: list, total, page, per_page: limit, pages: Math.max(1, Math.ceil(total / limit)), policy: { window_hours: s.refund_window_hours, max_play_minutes: s.refund_max_play_minutes } };
}

/** Paginated refunds and requests for the admin console: open ones first, with totals. */
export async function adminRefundRequestsPage(env: Env, opts?: { limit?: number; offset?: number }) {
  const limit = Math.max(1, Math.min(200, Math.floor(opts?.limit ?? 20)));
  const offset = Math.max(0, Math.min(200_000, Math.floor(opts?.offset ?? 0)));
  const [rows, tot] = await Promise.all([
    env.DB.prepare(`SELECT q.*, p.title, p.slug, b.email AS buyer, b.refund_review_at AS buyer_review_at, o.email AS creator, x.status AS purchase_status
      FROM refund_requests q JOIN projects p ON p.id = q.project_id LEFT JOIN users b ON b.id = q.user_id LEFT JOIN users o ON o.id = q.owner_id LEFT JOIN purchases x ON x.id = q.purchase_id
      ORDER BY (q.status = 'pending') DESC, q.created_at DESC LIMIT ?1 OFFSET ?2`).bind(limit, offset).all<Record<string, unknown>>(),
    env.DB.prepare("SELECT COUNT(*) AS n, SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS waiting FROM refund_requests").first<{ n: number; waiting: number | null }>(),
  ]);
  const refunds = rows.results.map((r) => {
    let ai_brief_parsed: unknown = null;
    if (typeof r.ai_brief === 'string' && r.ai_brief) { try { ai_brief_parsed = JSON.parse(r.ai_brief); } catch { /* ignore */ } }
    return ai_brief_parsed ? { ...r, ai_brief_data: ai_brief_parsed } : r;
  });
  return { refunds, total: tot?.n || 0, waiting: tot?.waiting || 0 };
}

/** Every refund and request for the admin console: open ones first, with what the admin needs to decide. */
export async function adminRefundRequests(env: Env) {
  return (await adminRefundRequestsPage(env, { limit: 200, offset: 0 })).refunds;
}

/** An admin gives an account its self-service refunds back (or takes them away). */
export async function setRefundReview(env: Env, userId: string, on: boolean): Promise<void> {
  await env.DB.prepare('UPDATE users SET refund_review_at = ? WHERE id = ?').bind(on ? now() : null, userId).run();
}

/**
 * Refunds the buyers of games the platform removed (audit H6), up to `max` purchases a run: every paid purchase (including
 * gifts, refunding the gift payer on violation takedowns per owner decision D4), as a removal refund (the buyer/payer
 * and the creator are emailed). A game is done once none is left.
 */
export async function removalRefunds(env: Env, pay: RefundPay = stripePay(env), max = 40, origin?: string): Promise<number> {
  // one run at a time (an overlapping cron run does nothing); each refund is also claimed on its own (settleRefund)
  return (await withLease(env, 'removal_refunds', 10 * 60000, () => removalRefundsRun(env, pay, max, origin))) ?? 0;
}

/** Attempts before a refund job is set aside for an admin (a dead letter): about a day and a half of growing waits. */
export const REFUND_JOB_TRIES = 8;
/** Wait before the next attempt of a refund job that failed `attempts` times: 2, 4, 8 … minutes, at most 6 hours. */
export const refundJobWait = (attempts: number) => Math.min(6 * 3600000, 60000 * 2 ** Math.min(attempts, 12));

async function removalRefundsRun(env: Env, pay: RefundPay, max: number, origin?: string): Promise<number> {
  const s = await getSettings(env), t = now();
  // Each purchase is its own job (audit R15): one that keeps failing waits longer each time and, after REFUND_JOB_TRIES,
  // is set aside for an admin, so it never holds back the other purchases or games. Only games with a purchase due now
  // are read; a game is done once nothing but set-aside purchases is left.
  // A purchase whose refund was sent and is still on its way at Stripe (its request 'refunding') is not due: waiting for
  // Stripe's answer is not a failure (audit R15 re-review), and the refund events finish it or send it back to 'pending'.
  // The game stays on the list until those finish too (`open`), so a refund that fails later is sent again from here.
  // a removal for infringing, illegal or fraudulent content refunds the purchases of its last 60 days only (owner
  // decision 2026-12-13, projects.removal_refund_since); other removals every purchase
  const open = "p.status = 'paid' AND p.provider = 'stripe' AND p.price_cents > 0 AND p.refund_job_attempts < ?2 AND p.created_at >= COALESCE((SELECT g2.removal_refund_since FROM projects g2 WHERE g2.id = p.project_id), 0)"
    // and made before the takedown (risk review v1, P0-03): a buyer of a fixed version that came back is never refunded
    // by the old takedown's job
    + " AND p.created_at <= COALESCE((SELECT g2.takedown_at FROM projects g2 WHERE g2.id = p.project_id), p.created_at)"
    // a takedown does not refund a buyer who broke the rules themselves (for a gift, the payer; a suspended account; src/takedown.ts)
    + " AND NOT (EXISTS (SELECT 1 FROM projects g3 WHERE g3.id = p.project_id AND g3.takedown_category IS NOT NULL) AND EXISTS (SELECT 1 FROM users bu WHERE bu.id = COALESCE(p.gifted_by, p.user_id) AND bu.status = 'suspended'))";
  // A sale in a violation takedown's window whose partial chargeback was lost: the buyer took back only part of the price
  // and kept the game as a no-charge copy. The takedown refunds them the undisputed rest and takes the copy back (owner
  // decision 3, sanchai 2026-12-19; review B8). A GBP charge only (the refund amount is in the charge's currency).
  const rest = "p.status = 'dispute_lost' AND p.provider = 'stripe' AND p.payment_intent IS NOT NULL AND lower(COALESCE(p.currency, 'gbp')) = 'gbp' AND (p.presentment_currency IS NULL OR lower(p.presentment_currency) = 'gbp')"
    + " AND p.dispute_amount > 0 AND p.price_cents - COALESCE(p.refunded_cents, 0) - p.dispute_amount > 0 AND p.refund_job_attempts < ?2"
    + " AND EXISTS (SELECT 1 FROM projects g4 WHERE g4.id = p.project_id AND g4.takedown_category IS NOT NULL AND g4.takedown_category != 'minor' AND p.created_at >= COALESCE(g4.removal_refund_since, 0) AND p.created_at <= COALESCE(g4.takedown_at, p.created_at))"
    + " AND EXISTS (SELECT 1 FROM purchases k WHERE k.provider = 'chargeback_kept' AND k.provider_ref = 'kept:' || p.id AND k.status = 'paid')"
    + " AND NOT EXISTS (SELECT 1 FROM users bu WHERE bu.id = COALESCE(p.gifted_by, p.user_id) AND bu.status = 'suspended')"
    + " AND NOT EXISTS (SELECT 1 FROM stripe_refunds sr WHERE sr.payment_intent = p.payment_intent AND sr.status IN ('pending', 'requires_action'))";
  const due = `${open} AND p.dispute_open_at IS NULL AND NOT EXISTS (SELECT 1 FROM refund_requests q WHERE q.purchase_id = p.id AND q.status = 'refunding' AND q.refund_ref IS NOT NULL)`;
  // the payment fees of takedown refunds are the platform's: any charged before that rule are given back (src/takedown.ts)
  await returnTakedownFees(env).catch((e) => console.error('takedown fee give-back failed; tried again next run', String(e)));
  // a removed game, or one taken down for harming its buyers (src/takedown.ts), also once a fixed version is back
  const games = (await env.DB.prepare(`SELECT g.id FROM projects g WHERE (g.status = 'removed' OR g.takedown_category IS NOT NULL) AND g.removal_refunds = 1 AND (
      EXISTS (SELECT 1 FROM purchases p WHERE p.project_id = g.id AND (${due} OR ${rest}) AND (p.refund_job_retry_at IS NULL OR p.refund_job_retry_at <= ?1))
      OR NOT EXISTS (SELECT 1 FROM purchases p WHERE p.project_id = g.id AND (${open} OR ${rest}))) LIMIT 5`).bind(t, REFUND_JOB_TRIES).all<{ id: string }>()).results;
  // Refunds still pending/refunding after a day are swept across all purchase types (live & removed games, skills,
  // creator licenses, and give-backs), in case an event was missed: Stripe's own list settles or reverts them.
  const syncedPis = new Set<string>();
  const late = (await env.DB.prepare(`SELECT p.id, p.payment_intent FROM purchases p JOIN refund_requests q ON q.purchase_id = p.id
      WHERE p.status = 'paid' AND p.payment_intent IS NOT NULL AND q.status = 'refunding' AND q.refund_ref IS NOT NULL AND COALESCE(q.refund_claimed_at, 0) < ?1
        AND COALESCE(p.refund_job_retry_at, 0) <= ?2 LIMIT 10`).bind(t - 86400000, t).all<{ id: string; payment_intent: string }>()).results;
  for (const x of late) {
    await env.DB.prepare('UPDATE purchases SET refund_job_retry_at = ? WHERE id = ?').bind(t + 86400000, x.id).run();
    syncedPis.add(x.payment_intent);
    await syncStripeRefunds(env, x.payment_intent).catch((e) => console.warn('refund check failed; tried again tomorrow', x.id, String(e)));
  }
  if (stripeReady(env)) {
    const staleRefs = (await env.DB.prepare("SELECT id, payment_intent FROM stripe_refunds WHERE status IN ('pending', 'requires_action') AND updated_at < ?1 LIMIT 10").bind(t - 86400000).all<{ id: string; payment_intent: string }>()).results;
    for (const r of staleRefs) {
      await env.DB.prepare('UPDATE stripe_refunds SET updated_at = ? WHERE id = ?').bind(t, r.id).run();
      if (syncedPis.has(r.payment_intent)) continue;
      syncedPis.add(r.payment_intent);
      await syncStripeRefunds(env, r.payment_intent).catch((e) => console.warn('pending refund sync failed', r.id, String(e)));
    }
    const stalePays = (await env.DB.prepare("SELECT id, user_id, kind, status, amount_cents, currency, payment_intent FROM payments WHERE kind IN ('creator_fee', 'give_back') AND status = 'refunding' AND payment_intent IS NOT NULL AND COALESCE((SELECT MAX(sr.updated_at) FROM stripe_refunds sr WHERE sr.payment_intent = payments.payment_intent), created_at) < ?1 LIMIT 10")
      .bind(t - 86400000).all<{ id: string; user_id: string; kind: string; status: string; amount_cents: number; currency: string | null; payment_intent: string }>()).results;
    for (const payRow of stalePays) {
      try {
        if (!syncedPis.has(payRow.payment_intent)) {
          syncedPis.add(payRow.payment_intent);
          await syncStripeRefunds(env, payRow.payment_intent);
        }
        if (payRow.kind === 'give_back') await followGiveBack(env, payRow.payment_intent);
        else await followLicenseRefunds(env, payRow, payRow.payment_intent);
      } catch (e) { console.warn('payment refunding sweep failed', payRow.id, String(e)); }
    }
  }
  // a release that did not run when a game's refunds finished (the Worker stopped) is made now (review 2026-12-15 Z7)
  const unreleased = (await env.DB.prepare(`SELECT g.id FROM projects g WHERE g.takedown_category IS NOT NULL AND g.takedown_category != 'minor' AND g.removal_refunds = 0 AND g.takedown_held_at IS NOT NULL
      AND EXISTS (SELECT 1 FROM purchases x WHERE x.project_id = g.id AND ((x.risk_hold LIKE 'takedown:%' AND (x.created_at < COALESCE(g.removal_refund_since, 0) OR x.created_at > COALESCE(g.takedown_at, 9e15)))
        OR (x.created_at >= COALESCE(g.removal_refund_since, 0) AND x.created_at <= COALESCE(g.takedown_at, 9e15) AND ${TAKEDOWN_NEVER_REFUNDED} AND (x.risk_hold IS NULL OR x.risk_hold LIKE 'takedown:%')))) LIMIT 5`).all<{ id: string }>()).results;
  for (const g of unreleased) await releaseTakedownHold(env, g.id).catch((e) => console.error('takedown hold release failed', g.id, String(e)));
  let n = 0;
  const settledForCreator: { reqId: string; ownerId: string; title: string; priceCents: number }[] = [];
  for (const g of games) {
    const rows = (await env.DB.prepare(`SELECT p.id, p.refund_job_attempts AS attempts FROM purchases p WHERE p.project_id = ?3 AND ${due} AND (p.refund_job_retry_at IS NULL OR p.refund_job_retry_at <= ?1) ORDER BY p.refund_job_retry_at IS NOT NULL, p.refund_job_retry_at LIMIT ?4`)
      .bind(t, REFUND_JOB_TRIES, g.id, max - n).all<{ id: string; attempts: number }>()).results;
    for (const r of rows) {
      try {
        await adminRefund(env, s, 'removal', r.id, pay, origin, { deferCreatorNotice: true });
        n++;
        const q = await env.DB.prepare("SELECT q.id AS req_id, q.owner_id, pr.title, p.price_cents FROM refund_requests q JOIN purchases p ON p.id = q.purchase_id JOIN projects pr ON pr.id = p.project_id WHERE q.purchase_id = ? AND q.status = 'refunded' AND (q.notice_sent & 2) = 0").bind(r.id).first<{ req_id: string; owner_id: string; title: string; price_cents: number }>();
        if (q) settledForCreator.push({ reqId: q.req_id, ownerId: q.owner_id, title: q.title, priceCents: q.price_cents });
      }
      catch (e) {
        // a formal dispute decides this payment: it waits a day and is asked again, without counting as a failure, so a
        // dispute that runs for weeks never sets it aside as broken (a lost dispute ends the sale; a won one is refunded)
        const code = (e as AppError)?.code;
        if (code === 'refund_disputed' || code === 'refund_in_progress') {
          await env.DB.prepare('UPDATE purchases SET refund_job_retry_at = ? WHERE id = ?').bind(now() + 86400000, r.id).run();
          continue;
        }
        if (code === 'stripe_unknown') {
          await env.DB.prepare('UPDATE purchases SET refund_job_retry_at = ? WHERE id = ?').bind(now() + refundJobWait(Math.max(1, r.attempts)), r.id).run();
          continue;
        }
        const tries = r.attempts + 1;
        console.error('removal refund failed', r.id, tries, String(e));
        await env.DB.prepare('UPDATE purchases SET refund_job_attempts = ?, refund_job_retry_at = ? WHERE id = ?').bind(tries, now() + refundJobWait(tries), r.id).run();
        if (tries >= REFUND_JOB_TRIES) await moneyAlertMail(env, 'a removal refund was set aside', [`Purchase ${r.id} of removed game ${g.id} could not be refunded after ${tries} attempts (${String(e).slice(0, 200)}).`, 'Refund it by hand in Stripe or Admin, then mark the case done. The other buyers are refunded as usual.']).catch(() => 0);
      }
    }
    const rests = (await env.DB.prepare(`SELECT p.id, p.payment_intent, p.price_cents - COALESCE(p.refunded_cents, 0) - p.dispute_amount AS amount, p.refund_job_attempts AS attempts FROM purchases p
        WHERE p.project_id = ?3 AND ${rest} AND (p.refund_job_retry_at IS NULL OR p.refund_job_retry_at <= ?1) LIMIT 10`).bind(t, REFUND_JOB_TRIES, g.id).all<{ id: string; payment_intent: string; amount: number; attempts: number }>()).results;
    for (const r of rests) await refundUndisputedRest(env, pay, g.id, r);
    const left = await env.DB.prepare(`SELECT 1 FROM purchases p WHERE p.project_id = ?3 AND (${open} OR ${rest}) LIMIT 1`).bind(t, REFUND_JOB_TRIES, g.id).first();
    if (!left) {
      await env.DB.prepare('UPDATE projects SET removal_refunds = 0 WHERE id = ?').bind(g.id).run();
      // its refunds are done: the frozen earnings outside the refund window go back to the creator (review 2026-12-15 Z7)
      await releaseTakedownHold(env, g.id).catch((e) => console.error('takedown hold release failed; tried again next run', g.id, String(e)));
    }
    if (n >= max) break;
  }
  await sendCoalescedCreatorRefundMails(env, settledForCreator, origin);
  return n;
}

/** Refunds the undisputed rest of a sale whose partial chargeback was lost, on a violation takedown (review 2026-12-19
 *  B8). The refund's events book it like any refund of such a sale (src/earnings.ts partialRefund): the creator's share
 *  of the rest is taken back and, the buyer now having the whole price back, their no-charge copy is taken back. A
 *  refund Stripe refuses is set aside for an admin at once; one that could not be sent is tried again later. */
async function refundUndisputedRest(env: Env, pay: RefundPay, gameId: string, r: { id: string; payment_intent: string; amount: number; attempts: number }): Promise<void> {
  const part = pay.refundPart ? pay.refundPart.bind(pay) : stripePay(env).refundPart!;
  try {
    const refund = await part(r.payment_intent, r.id, r.amount, r.attempts + 1);
    await recordStripeRefund(env, { ...refund, payment_intent: r.payment_intent, metadata: { ...(refund.metadata || {}), purchase: r.id } }, 'admin');
    await settleStripeRefunds(env, r.payment_intent);
  } catch (e) {
    const code = (e as AppError)?.code;
    if (code === 'stripe_unknown') {
      // it may have gone through: asked again under the same key
      await env.DB.prepare('UPDATE purchases SET refund_job_retry_at = ? WHERE id = ?').bind(now() + refundJobWait(Math.max(1, r.attempts)), r.id).run();
      return;
    }
    const tries = code === 'stripe_error' ? REFUND_JOB_TRIES : r.attempts + 1;
    console.error('takedown refund of an undisputed rest failed', r.id, tries, String(e));
    await env.DB.prepare('UPDATE purchases SET refund_job_attempts = ?, refund_job_retry_at = ? WHERE id = ?').bind(tries, now() + refundJobWait(tries), r.id).run();
    if (tries >= REFUND_JOB_TRIES) await moneyAlertMail(env, 'a takedown refund of an undisputed rest was set aside', [`Sale ${r.id} of game ${gameId} lost a partial chargeback; the takedown should refund the buyer the other ${r.amount} pence and take back their no-charge copy, but the refund could not be made (${String(e).slice(0, 200)}).`, 'Refund the rest by hand in Stripe (its events book it and take the copy back), or decide in Admin > purchases whether the buyer keeps the copy.']).catch(() => 0);
  }
}

const escHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

async function sendCoalescedCreatorRefundMails(
  env: Env,
  items: { reqId: string; ownerId: string; title: string; priceCents: number }[],
  origin?: string,
): Promise<void> {
  if (!items.length) return;
  const byOwner = new Map<string, { reqId: string; ownerId: string; title: string; priceCents: number }[]>();
  for (const item of items) {
    const list = byOwner.get(item.ownerId);
    if (list) list.push(item);
    else byOwner.set(item.ownerId, [item]);
  }
  const creatorBase = (origin || env.CREATOR_ORIGIN || env.PUBLIC_ORIGIN || '').replace(/\/+$/, '');
  const href = creatorBase ? `${creatorBase}/console/earnings` : '';
  for (const [ownerId, group] of byOwner) {
    if (group.length === 1) {
      const ok = await saleRefundedMail(env, group[0].reqId, origin).catch(() => false);
      if (ok) await env.DB.prepare('UPDATE refund_requests SET notice_sent = notice_sent | 2 WHERE id = ?').bind(group[0].reqId).run();
      continue;
    }
    const owner = await env.DB.prepare('SELECT email FROM users WHERE id = ?').bind(ownerId).first<{ email: string | null }>();
    if (!owner?.email || owner.email.endsWith('.invalid')) {
      for (const it of group) await env.DB.prepare('UPDATE refund_requests SET notice_sent = notice_sent | 2 WHERE id = ?').bind(it.reqId).run();
      continue;
    }
    const totalPence = group.reduce((s, it) => s + it.priceCents, 0);
    const titles = [...new Set(group.map((it) => it.title))];
    const titleLabel = titles.length === 1 ? titles[0] : `${titles.length} games`;
    const subject = `${group.length} sales of ${titleLabel} were refunded`;
    const lines = [
      `${group.length} sales of ${titleLabel} (${gbp(totalPence)} total) were refunded to their buyers through the original payments. Your share of those sales is taken back from your earnings; no payment fee is charged to you for the refunds.`,
      ...(href ? [`See your Sales page: ${href}`] : ['The console\'s Sales page shows the details.']),
    ];
    const html = `<p style="margin:0 0 12px">${escHtml(lines[0])}</p>` + (href ? `<p style="margin:0"><a href="${escHtml(href)}">See your Sales page</a></p>` : `<p style="margin:0">${escHtml(lines[1])}</p>`);
    const ok = await sendMail(env, { to: owner.email, subject, text: lines.join('\n\n'), html }).catch(() => false);
    if (ok) {
      await env.DB.prepare('UPDATE refund_requests SET notice_sent = notice_sent | 2 WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(group.map((it) => it.reqId))).run();
    }
  }
}

/**
 * An early fraud warning or a new inquiry on a sale (the owner's decision, 2026-12-12, following Stripe's guidance in
 * docs.stripe.com/disputes/how-disputes-work: refunding is most worthwhile on charges at or below the dispute fee, and a
 * full refund can resolve an inquiry). What is left of the sale, when it is no more than the dispute fee, is refunded in
 * full at once (the refund then ends the sale through the usual refund records); a larger sale stays held and an admin
 * is told. Once per warning or dispute (the Stripe call is keyed on it).
 */
export async function autoRefundSmall(env: Env, pi: string, why: 'early_fraud_warning' | 'inquiry', ref: string, maxPence: number, alert = true): Promise<'refunded' | 'alerted' | 'none'> {
  const p = await env.DB.prepare("SELECT id, price_cents, COALESCE(refunded_cents, 0) AS refunded, currency FROM purchases WHERE payment_intent = ?1 AND status = 'paid' UNION ALL SELECT id, price_cents, COALESCE(refunded_cents, 0), currency FROM skill_purchases WHERE payment_intent = ?1 AND status = 'paid' LIMIT 1")
    .bind(pi).first<{ id: string; price_cents: number; refunded: number; currency: string }>();
  if (!p) return 'none';
  const left = p.price_cents - p.refunded;
  if (left <= 0) return 'none';
  if (p.currency !== 'gbp' || left > Math.max(0, maxPence)) {
    if (!alert) return 'none';
    await moneyAlertMail(env, why === 'inquiry' ? 'a dispute inquiry needs a response' : 'an early fraud warning on a sale', [
      `Sale ${p.id} (${pi}, ${left} pence left) has ${why === 'inquiry' ? `inquiry ${ref}` : `early fraud warning ${ref}`}. Its earnings are held.`,
      why === 'inquiry' ? 'Respond to the inquiry in Stripe with evidence, or refund it in full to resolve it.' : 'Decide in Stripe whether to refund it: Stripe says a significant number of Visa and Mastercard early fraud warnings become fraud disputes if the payment is not refunded.']).catch(() => 0);
    return 'alerted';
  }
  let r: StripeRefund;
  try { r = await stripe<StripeRefund>(env, 'POST', '/refunds', { payment_intent: pi, reason: why === 'early_fraud_warning' ? 'fraudulent' : 'requested_by_customer', metadata: { purchase: p.id, auto: why, ref } }, { idempotencyKey: `auto:${why}:${ref}` }); }
  catch (e) {
    // Stripe's final refusal (the charge cannot be refunded, or already is): told once, not retried; anything else retries
    if ((e as AppError).code !== 'stripe_error') throw e;
    await moneyAlertMail(env, 'an automatic refund was refused', [`Sale ${p.id} (${pi}) has ${why === 'inquiry' ? `inquiry ${ref}` : `early fraud warning ${ref}`}, and Stripe refused its automatic refund: ${(e as Error).message}. Its earnings are held.`]).catch(() => 0);
    return 'alerted';
  }
  await recordStripeRefund(env, { ...r, payment_intent: pi }, 'admin');
  await settleStripeRefunds(env, pi);
  return 'refunded';
}

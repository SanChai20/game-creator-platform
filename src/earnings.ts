// Creator sales (Connect + USD plan, docs/connect-usd.md). A game, gift or build skill is sold by its creator, in USD, as
// a direct charge on the creator's own connected Stripe account: the buyer pays the creator there, Stripe takes its
// processing fee from that account, and the platform takes one commission as the payment's application fee (src/money.ts).
// Stripe pays the creator out, so HearthCade holds no creator money and keeps no creator balance: a purchase row is the
// record of what was sold, to whom, on which account it was paid (stripe_account, where its refunds are made), the
// platform's fee (fee_cents), the creator's part before Stripe's own fee (net_cents), the locked rate (commission_bps,
// fee_policy) and what the buyer was charged in their own currency (presentment_*). Amounts are US cents.
import { AppError, type Env } from './env';
import { getSettings, type Settings } from './settings';
import { CURRENCY, FEE_POLICY, chargeTotals, commissionBps, refundShare, split, type CommissionSettings } from './money';
import { now } from './util';
import { moneyAlertMail } from './mail';
import { effectiveLevel, enqueueRisk, flagSale, recordAccountCard } from './risk';
import { verifiedSeconds } from './play-clock';
import { stripe } from './stripe';

type FeeSettings = Pick<Settings, 'platform_fee_percent' | 'platform_fee_open_percent'>;

/** The platform's commission on a game or gift sale, in percent: the lower Open Implementation rate when the game shares
 *  its build skill for free. The order locks the rate in force when it is placed. */
export function cutPercent(s: FeeSettings, open: boolean): number {
  return open ? s.platform_fee_open_percent : s.platform_fee_percent;
}

/** SQL expressions for what remains of a paid USD sale after any partial refund, rounded to whole cents to match
 *  `formatSaleBreakdown` (keeping `fees + net === gross` whenever `fee_cents + net_cents === price_cents`). */
export const keptGrossSql = (p = '') => `MAX(0, ${p}price_cents - COALESCE(${p}refunded_cents, 0))`;
export const keptFeeSql = (p = '') =>
  `CAST(ROUND(${p}fee_cents * ${keptGrossSql(p)} * 1.0 / MAX(${p}price_cents, 1)) AS INTEGER)`;
export const keptNetSql = (p = '') =>
  `CASE WHEN ${p}fee_cents + ${p}net_cents = ${p}price_cents THEN ${keptGrossSql(p)} - ${keptFeeSql(p)} ELSE CAST(ROUND(${p}net_cents * ${keptGrossSql(p)} * 1.0 / MAX(${p}price_cents, 1)) AS INTEGER) END`;

/** A game (or gift) sale's split of a price in cents: the platform's commission and what is left for the creator. */
export function splitSale(baseCents: number, s: FeeSettings, open = false): { fee: number; net: number; cut: number; cut_percent: number; bps: number } {
  const bps = commissionBps({ ...s, skill_fee_percent: 0 }, 'game', open), { platform, creator } = split(baseCents, bps);
  return { fee: platform, net: creator, cut: platform, cut_percent: bps / 100, bps };
}

/** Whether a game's sales get the lower commission: its build skill is shared, and shared for free. */
export const freeSkillShared = (p: { open_implementation?: number | boolean | null; skill_price_cents?: number | null }) => !!p.open_implementation && !(Number(p.skill_price_cents) > 0);

/** A paid build skill sale: its own commission (admin setting skill_fee_percent). */
export function splitSkillSale(baseCents: number, s: Pick<Settings, 'skill_fee_percent'>): { fee: number; net: number; cut: number; cut_percent: number; bps: number } {
  const bps = commissionBps({ platform_fee_percent: 0, platform_fee_open_percent: 0, ...s }, 'skill'), { platform, creator } = split(baseCents, bps);
  return { fee: platform, net: creator, cut: platform, cut_percent: bps / 100, bps };
}

export type Item = 'game' | 'skill';

/** Two-letter uppercase ISO 3166-1 alpha-2 country code (e.g. 'US', 'GB'), or null when absent or invalid. */
export function normalizeCountry(v: unknown): string | null {
  const c = String(v ?? '').trim().toUpperCase();
  return /^[A-Z]{2}$/.test(c) ? c : null;
}

const ITEM = {
  game: { table: 'purchases', counter: 'sales' },
  skill: { table: 'skill_purchases', counter: 'skill_sales' },
} as const;

/** Seconds this player has spent in a game's live sessions, free trial included, measured by the platform alone: each
 *  session counts from the moment the platform started it (server clock) to the last check-in of the page that showed
 *  the game (src/play-clock.ts), on the platform's own origin. Nothing the game sends (its heartbeats, its own service
 *  calls, what it says about its play time) is used, and stretches with no check-in and overlapping sessions are left
 *  out (verifiedSeconds, audit R17), so a game can neither make itself refundable by under-reporting nor
 *  block a refund by keeping a session alive after the player left. */
export async function playedSeconds(env: Env, userId: string, projectId: string): Promise<number> {
  const r = await env.DB.prepare("SELECT started_at, seen_at, gap_ms FROM plays WHERE user_id = ? AND project_id = ? AND env = 'live'")
    .bind(userId, projectId).all<{ started_at: number; seen_at: number | null; gap_ms: number }>();
  return verifiedSeconds(r.results);
}

/** Seconds the game's heartbeats say its sessions ran past the page's last check-in. More than UNCONFIRMED_PLAY_S means
 *  the platform could not confirm the play time, so a refund waits for an admin (src/refunds.ts). */
export const UNCONFIRMED_PLAY_S = 120;
export async function unconfirmedSeconds(env: Env, userId: string, projectId: string): Promise<number> {
  const r = await env.DB.prepare("SELECT COALESCE(SUM(MAX(0, last_beat_at - COALESCE(seen_at, started_at)) / 1000), 0) AS s FROM plays WHERE user_id = ? AND project_id = ? AND env = 'live'")
    .bind(userId, projectId).first<{ s: number }>();
  return Math.round(r?.s || 0);
}

export interface Sale {
  userId: string; projectId: string; ownerId: string; title: string;
  /** what the buyer paid, in the order's currency (Stripe's amount_total) */
  priceCents: number;
  /** the application fee fixed on the payment when its Checkout opened; worked out from the commission when absent */
  feeCents?: number;
  /** a discount HearthCade funds: the buyer pays less, and the platform's fee is that much lower (src/services/orders.ts) */
  subsidyCents?: number;
  /** the order's currency; USD for every sale */
  currency?: string;
  /** the commission locked on the order, in basis points; when absent it is worked out now from the settings */
  commissionBps?: number;
  feePolicy?: string;
  orderId?: string | null;
  openImplementation?: boolean;
  provider: 'stripe' | 'admin';
  providerRef: string;
  paymentIntent?: string | null;
  /** the creator's connected account the sale was paid to (its refunds are made there) */
  stripeAccount?: string | null;
  item?: Item;
  giftedBy?: string | null;
  /** what the buyer was charged in their own currency (Adaptive Pricing): evidence only */
  presentment?: { currency: string; amount: number } | null;
  /** buyer billing country (ISO 3166-1 alpha-2, from Stripe customer_details.address.country) */
  buyerCountry?: string | null;
  /** the paid amount differs from the stored order: the sale is recorded and an admin is told */
  amountMismatch?: string | null;
}

/** Why a paid gift can no longer be delivered to its recipient, or null when it can. */
export async function giftDeliveryIneligible(env: Env, giverId: string, recipientId: string, projectId: string): Promise<string | null> {
  if (!giverId || !recipientId || giverId === recipientId) return 'invalid_recipient';
  const r = await env.DB.prepare(`SELECT
      (SELECT status FROM users WHERE id = ?1) AS recipient_status,
      EXISTS(SELECT 1 FROM blocks WHERE (user_id = ?2 AND blocked_id = ?1) OR (user_id = ?1 AND blocked_id = ?2)) AS blocked,
      (SELECT status FROM projects WHERE id = ?3) AS project_status,
      (SELECT price_cents FROM projects WHERE id = ?3) AS price_cents`)
    .bind(recipientId, giverId, projectId)
    .first<{ recipient_status: string | null; blocked: number; project_status: string | null; price_cents: number | null }>();
  if (!r || r.recipient_status !== 'active') return 'recipient_inactive';
  if (r.blocked) return 'blocked';
  if (r.project_status !== 'live' || !((r.price_cents || 0) > 0)) return 'project_unavailable';
  return null;
}

/** Records a paid purchase. Idempotent on providerRef: returns false if it already existed. */
export async function recordPurchase(env: Env, s: Settings, a: Sale): Promise<boolean> {
  const item = a.item || 'game', it = ITEM[item];
  const known = await env.DB.prepare(`SELECT id, risk_checked_at FROM ${it.table} WHERE provider_ref = ?`).bind(a.providerRef).first<{ id: string; risk_checked_at: number | null }>();
  if (known) {
    // recorded before, but its risk check never finished (audit R14/E06): a retry of the payment finishes it
    if (known.risk_checked_at == null && a.provider === 'stripe') await saleRisk(env, s, item, known.id);
    return false;
  }
  if (a.giftedBy && item !== 'skill') {
    const reason = await giftDeliveryIneligible(env, a.giftedBy, a.userId, a.projectId);
    if (reason) throw new AppError(409, 'This gift could not be delivered.', 'gift_delivery_ineligible');
  }
  const ordPromo = a.orderId
    ? await env.DB.prepare(
        `SELECT o.promo_id, pr.kind AS promo_kind, o.discount, o.open_implementation, o.kind AS order_kind, o.created_at, o.platform_subsidy_cents
         FROM orders o LEFT JOIN project_promos pr ON pr.id = o.promo_id WHERE o.id = ?`,
      ).bind(a.orderId).first<{ promo_id: string | null; promo_kind: string | null; discount: string | null; open_implementation: number | null; order_kind: string | null; created_at: number | null; platform_subsidy_cents: number | null }>()
    : null;
  const currency = String(a.currency || CURRENCY).toLowerCase(), price = Math.max(0, Math.round(a.priceCents));
  const subsidy = Math.max(0, Math.round(a.subsidyCents ?? ordPromo?.platform_subsidy_cents ?? 0));
  const bps = a.commissionBps ?? commissionBps(s as CommissionSettings, item === 'skill' ? 'skill' : a.giftedBy ? 'gift' : 'game', !!a.openImplementation);
  // The fee was fixed on the payment when its Checkout opened, so it is recorded as it was taken, whatever the settings
  // say now. A discount HearthCade funds comes out of the fee: the creator gets what the full price would have given.
  const fee = Math.min(price, Math.max(0, Math.round(a.feeCents ?? split(price + subsidy, bps).platform - subsidy))), creator = price - fee;
  const t = now(), id = (item === 'skill' ? 'spur_' : 'pur_') + crypto.randomUUID().replace(/-/g, '').slice(0, 20);
  let promoSpend = 0, nextDiscount: string | null = ordPromo?.discount ?? null;
  if (a.orderId && ordPromo?.promo_id) {
    const disc = parseDiscount(ordPromo.discount);
    if (ordPromo.promo_kind === 'subsidy_pool') {
      promoSpend = subsidy;
      nextDiscount = JSON.stringify({ ...disc, promo_spend_cents: promoSpend });
    } else if (ordPromo.promo_kind === 'commission_bps') {
      const saleKind = (ordPromo.order_kind === 'skill' ? 'skill' : ordPromo.order_kind === 'gift' ? 'gift' : item === 'skill' ? 'skill' : a.giftedBy ? 'gift' : 'game') as 'game' | 'gift' | 'skill';
      const openImpl = ordPromo.open_implementation != null ? !!ordPromo.open_implementation : !!a.openImplementation;
      const baseBps = typeof disc.base_bps === 'number' && Number.isFinite(disc.base_bps)
        ? Math.round(disc.base_bps)
        : commissionBps(s as CommissionSettings, saleKind, openImpl, ordPromo.created_at ?? t);
      promoSpend = Math.max(0, split(price, baseBps).platform - fee);
      nextDiscount = JSON.stringify({ ...disc, base_bps: baseBps, promo_spend_cents: promoSpend });
    }
  }
  const buyerCountry = normalizeCountry(a.buyerCountry);
  const cols = 'id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, payment_intent, stripe_account, status, created_at, currency, order_id, commission_bps, fee_policy, presentment_currency, presentment_amount, buyer_country, risk_checked_at';
  const vals = [id, a.userId, a.projectId, a.ownerId, price, fee, creator, a.provider, a.providerRef, a.paymentIntent || null, a.stripeAccount || null, 'paid', t, currency, a.orderId || null, bps, a.feePolicy || FEE_POLICY, a.presentment?.currency?.toLowerCase() || null, a.presentment?.amount ?? null, buyerCountry, a.provider === 'stripe' && price > 0 ? null : t];
  try { await env.DB.batch([
    // a gift (a game only) is the recipient's purchase, with the friend who paid in gifted_by
    a.giftedBy && item !== 'skill'
      ? env.DB.prepare(`INSERT INTO purchases (${cols}, gifted_by) VALUES (${vals.map(() => '?').join(', ')}, ?)`).bind(...vals, a.giftedBy)
      : env.DB.prepare(`INSERT INTO ${it.table} (${cols}) VALUES (${vals.map(() => '?').join(', ')})`).bind(...vals),
    env.DB.prepare(`UPDATE projects SET ${it.counter} = ${it.counter} + 1 WHERE id = ?`).bind(a.projectId),
    // the order keeps what the sale actually was (review v1 P2-02)
    ...(a.orderId ? [env.DB.prepare("UPDATE orders SET status = 'paid', paid_at = ?, platform_cents = ?, creator_cents = ?, discount = ?, buyer_country = COALESCE(?, buyer_country) WHERE id = ? AND status = 'open'").bind(t, fee, creator, nextDiscount, buyerCountry, a.orderId)] : []),
    // commit the actual promo spend and release the checkout hold in the same atomic transaction (no spent<=cap CHECK)
    ...(a.orderId && ordPromo?.promo_id ? [
      ...(promoSpend > 0 ? [env.DB.prepare('UPDATE project_promos SET spent_cents = spent_cents + ? WHERE id = ?').bind(promoSpend, ordPromo.promo_id)] : []),
      env.DB.prepare('DELETE FROM promo_holds WHERE order_id = ?').bind(a.orderId),
    ] : []),
  ]); } catch (e) {
    // The same payment recorded at the same moment by the webhook and the return page (audit R03/E02): the batch is one
    // transaction, so the loser wrote nothing. It is the same sale, not an error.
    if (/UNIQUE/i.test(String((e as Error).message)) && await env.DB.prepare(`SELECT 1 FROM ${it.table} WHERE provider_ref = ?`).bind(a.providerRef).first()) return false;
    throw e;
  }
  if (a.amountMismatch) {
    console.warn('sale paid at another amount than its order', item, id, a.amountMismatch);
    await moneyAlertMail(env, 'a checkout was paid at another amount than its order', [`Sale ${id} (${a.paymentIntent || a.providerRef}): ${a.amountMismatch}.`, 'The buyer has the item and the creator the payment. Compare the order with the payment in Stripe.']).catch(() => 0);
  }
  if (currency !== CURRENCY && a.provider === 'stripe' && price > 0)
    await moneyAlertMail(env, 'a sale in another currency than USD was paid', [`Sale ${id} (${a.paymentIntent || a.providerRef}): ${price} ${currency.toUpperCase()} minor units for ${a.title}, owner ${a.ownerId}.`, 'Every Checkout is made in USD, so this payment came from somewhere else. Check it in Stripe.']).catch(() => 0);
  if (a.provider === 'stripe' && price > 0) await saleRisk(env, s, item, id);
  return true;
}

const parseDiscount = (raw: string | null | undefined): Record<string, unknown> => {
  try { const v = JSON.parse(raw || '{}'); return v && typeof v === 'object' ? v : {}; } catch { return {}; }
};

/**
 * Every scheduled run: sales whose risk check failed (an outage) are checked again, a few at a time (daily payment check,
 * low item). A payment already recorded is not delivered again, so without this its link facts would never reach the
 * risk model. Returns how many were checked.
 */
export async function retrySaleRisk(env: Env, max = 10): Promise<number> {
  const s = await getSettings(env), before = now() - 10 * 60_000;
  let n = 0;
  for (const item of ['game', 'skill'] as Item[]) {
    const rows = (await env.DB.prepare(`SELECT id FROM ${ITEM[item].table} WHERE risk_checked_at IS NULL AND provider = 'stripe' AND price_cents > 0 AND created_at < ? ORDER BY created_at LIMIT ?`).bind(before, max - n).all<{ id: string }>()).results;
    for (const r of rows) { await saleRisk(env, s, item, r.id); n++; }
    if (n >= max) break;
  }
  return n;
}

/** Runs a new sale's risk check and marks it done. A check that fails leaves the sale unmarked: retrySaleRisk runs it
 *  again on schedule. */
async function saleRisk(env: Env, s: Settings, item: Item, id: string): Promise<void> {
  try { await riskCheck(env, s, item, id); }
  catch (e) { console.error('sale risk check failed, it runs again on schedule', id, (e as Error).message); return; }
  await env.DB.prepare(`UPDATE ${ITEM[item].table} SET risk_checked_at = ? WHERE id = ? AND risk_checked_at IS NULL`).bind(now(), id).run();
}

type SaleRow = {
  id: string; user_id: string; owner_id: string; project_id: string; price_cents: number; fee_cents: number; net_cents: number; refunded_cents: number; currency: string; status: string;
  order_id?: string | null; payment_intent?: string | null; presentment_currency?: string | null; presentment_amount?: number | null; provider?: string | null; buyer_country?: string | null; stripe_account?: string | null;
  refund_token?: string | null; dispute_open_at?: number | null; dispute_ref?: string | null; dispute_outcome?: string | null; dispute_amount?: number | null;
};

/** What a cumulative refund of `refunded` cents takes back from each side: Stripe takes it from the creator's account and
 *  returns the platform's fee in proportion (refund_application_fee), so the creator's part is rounded down and the
 *  platform's commission takes the rounding; a complete refund reverses exactly the original split. */
export function refundParts(p: Pick<SaleRow, 'price_cents' | 'net_cents'>, refunded: number): { refunded: number; creator: number; platform: number } {
  const r = Math.min(p.price_cents, Math.max(0, refunded)), creator = refundShare(p.net_cents, p.price_cents, r, 0);
  return { refunded: r, creator, platform: r - creator };
}

// ----- jam prize promos: what a sale spent of its promo comes back in proportion when it is refunded ----------------------
type SalePromo = { promoId: string; spent: number };

async function loadSalePromo(env: Env, p: SaleRow): Promise<SalePromo | null> {
  if (!p.order_id) return null;
  const row = await env.DB.prepare(
    `SELECT o.promo_id, pr.kind, o.discount, o.open_implementation, o.kind AS order_kind, o.created_at, o.platform_subsidy_cents
     FROM orders o JOIN project_promos pr ON pr.id = o.promo_id WHERE o.id = ? AND o.promo_id IS NOT NULL`,
  ).bind(p.order_id).first<{ promo_id: string; kind: string; discount: string | null; open_implementation: number | null; order_kind: string | null; created_at: number | null; platform_subsidy_cents: number | null }>();
  if (!row || (row.kind !== 'subsidy_pool' && row.kind !== 'commission_bps')) return null;
  const disc = parseDiscount(row.discount);
  if (typeof disc.promo_spend_cents === 'number' && Number.isFinite(disc.promo_spend_cents) && disc.promo_spend_cents >= 0) return { promoId: row.promo_id, spent: Math.round(disc.promo_spend_cents) };
  if (row.kind === 'subsidy_pool') return { promoId: row.promo_id, spent: Math.max(0, row.platform_subsidy_cents || 0) };
  let baseBps: number;
  if (typeof disc.base_bps === 'number' && Number.isFinite(disc.base_bps)) {
    baseBps = Math.round(disc.base_bps);
  } else {
    const saleKind = (row.order_kind === 'skill' ? 'skill' : row.order_kind === 'gift' ? 'gift' : 'game') as 'game' | 'gift' | 'skill';
    baseBps = commissionBps((await getSettings(env)) as CommissionSettings, saleKind, !!row.open_implementation, row.created_at ?? now());
  }
  return { promoId: row.promo_id, spent: Math.max(0, split(p.price_cents, baseBps).platform - p.fee_cents) };
}

/** Gives a promo back what a refund going from `from` to `to` cents returns of it (a refund that failed takes it again:
 *  the change is negative). Guarded on the sale's change (`guard`), clamped at 0. */
function promoRollback(env: Env, promo: SalePromo | null, p: SaleRow, from: number, to: number, guard: { sql: string; args: unknown[] }) {
  if (!promo) return [];
  const delta = refundShare(promo.spent, p.price_cents, to, 0) - refundShare(promo.spent, p.price_cents, from, 0);
  return delta ? [env.DB.prepare(`UPDATE project_promos SET spent_cents = MAX(0, spent_cents - ?) WHERE id = ? AND ${guard.sql}`).bind(delta, promo.promoId, ...guard.args)] : [];
}

// ----- refunds and disputes ----------------------------------------------------------------------------------------------
// The money itself moves at Stripe, on the creator's account: a refund comes out of it and brings back the platform's fee
// in proportion, a chargeback is taken from it with Stripe's dispute fee. These functions keep the sale, the buyer's access
// and the sales figures in line with what Stripe reports; each is idempotent and guarded on the state it read.

/** Ends a purchase (a game or a build skill) after its refund succeeded in full: access goes and the sale stops counting. */
export async function refundPurchase(env: Env, where: { paymentIntent?: string; id?: string }): Promise<boolean> {
  const done = await reversePurchase(env, 'game', where, 'refunded') || await reversePurchase(env, 'skill', where, 'refunded');
  if (done) await enqueueRisk(env, await ownerOfSale(env, where), 'refund');
  return done;
}

async function ownerOfSale(env: Env, where: { paymentIntent?: string; id?: string }): Promise<string | null> {
  const col = where.id ? 'id' : 'payment_intent';
  return (await env.DB.prepare(`SELECT owner_id FROM purchases WHERE ${col} = ?1 UNION ALL SELECT owner_id FROM skill_purchases WHERE ${col} = ?1 LIMIT 1`).bind(where.id || where.paymentIntent).first<{ owner_id: string }>())?.owner_id || null;
}

/** A buyer disputed the charge: the sale is marked and the buyer keeps access until the dispute is decided. */
export async function disputePurchase(env: Env, paymentIntent: string, disputeId?: string): Promise<boolean> {
  return await reversePurchase(env, 'game', { paymentIntent }, 'disputed', disputeId) || reversePurchase(env, 'skill', { paymentIntent }, 'disputed', disputeId);
}

async function reversePurchase(env: Env, item: Item, where: { paymentIntent?: string; id?: string }, status: 'refunded' | 'disputed', disputeId?: string): Promise<boolean> {
  // The change is guarded on the state it was worked out from (external review 2026-12-13): a partial refund or a dispute
  // committed between the read and the write misses the guard, and the sale is read again.
  for (let n = 0; n < 4; n++) {
    const r = await reverseOnce(env, item, where, status, disputeId);
    if (r !== 'retry') return r;
  }
  return false;
}

async function reverseOnce(env: Env, item: Item, where: { paymentIntent?: string; id?: string }, status: 'refunded' | 'disputed', disputeId?: string): Promise<boolean | 'retry'> {
  const it = ITEM[item], disputed = status === 'disputed';
  // A sale with a dispute open is not disputed again until that dispute is decided (a second dispute is reported to an
  // admin by applyDispute). A full refund can still succeed while an inquiry is open (Stripe: an inquiry stays refundable
  // and a full refund can resolve it): it ends the sale, and a later close of the dispute in the seller's favour finds no
  // paid sale to give back.
  const p = await env.DB.prepare(`SELECT * FROM ${it.table} WHERE ${where.id ? 'id = ?' : 'payment_intent = ?'} AND ${disputed ? "status = 'paid' AND dispute_open_at IS NULL" : "status IN ('paid', 'won_duplicate')"}`).bind(where.id || where.paymentIntent).first<SaleRow>();
  if (!p) return false;
  const t = now(), tok = crypto.randomUUID(), was = p.refunded_cents || 0;
  const guard = { sql: `EXISTS (SELECT 1 FROM ${it.table} WHERE id = ? AND refund_token = ?)`, args: [p.id, tok] };
  const promo = disputed ? null : await loadSalePromo(env, p);
  const [upd] = await env.DB.batch([
    disputed
      ? env.DB.prepare(`UPDATE ${it.table} SET dispute_open_at = ?, refund_token = ?, dispute_ref = ?, dispute_outcome = NULL WHERE id = ? AND status = 'paid' AND dispute_open_at IS NULL`).bind(t, tok, String(disputeId || `${p.id}.${tok}`).slice(0, 80), p.id)
      : env.DB.prepare(`UPDATE ${it.table} SET status = 'refunded', refunded_at = ?, refund_token = ?, refunded_cents = price_cents, dispute_open_at = NULL WHERE id = ? AND status IN ('paid', 'won_duplicate') AND COALESCE(refunded_cents, 0) = ?`).bind(t, tok, p.id, was),
    ...promoRollback(env, promo, p, was, p.price_cents, guard),
    // a chargeback's free copy never counted as a sale (the lost dispute already took the sale off): taking it back
    // leaves the count alone (review 2026-12-15)
    ...(disputed || p.status === 'won_duplicate' || p.provider === 'chargeback_kept' ? [] : [env.DB.prepare(`UPDATE projects SET ${it.counter} = MAX(0, ${it.counter} - 1) WHERE id = ? AND ${guard.sql}`).bind(p.project_id, ...guard.args)]),
    ...(disputed || item !== 'game' ? [] : [endAccessStmt(env, p, t, tok)]),
    // an open refund request for this sale is settled by it: refunded (by the request, an admin or the Stripe Dashboard),
    // or closed when the buyer disputed the charge instead
    env.DB.prepare("UPDATE refund_requests SET status = ?, decided_at = COALESCE(decided_at, ?), decided_by = COALESCE(decided_by, 'payment') WHERE purchase_id = ? AND status IN ('pending', 'refunding') AND EXISTS (SELECT 1 FROM purchases WHERE id = ? AND refund_token = ?)")
      .bind(disputed ? 'closed' : 'refunded', t, p.id, p.id, tok),
    env.DB.prepare(`UPDATE orders SET status = ? WHERE id = (SELECT order_id FROM ${it.table} WHERE id = ? AND refund_token = ?)`).bind(status, p.id, tok),
  ]);
  if (upd.meta.changes) {
    if (!disputed && item === 'game') await endAccess(env, p, t);
    return true;
  }
  // another change got there first: read again while the sale can still take this one
  const cur = await env.DB.prepare(`SELECT refunded_cents, status FROM ${it.table} WHERE id = ?`).bind(p.id).first<{ refunded_cents: number; status: string }>();
  return !disputed && (cur?.status === 'paid' || cur?.status === 'won_duplicate') && (cur.refunded_cents || 0) !== was ? 'retry' : false;
}

/** The buyer's open sessions of a game end in the same write that ends the sale (external review 2026-12-13): a Worker
 *  stopped between the refund and endAccess left them playing, and nothing came back to end them. Guarded on the sale's
 *  change (`tok`) and on the buyer owning no other paid copy, as endAccess checks. */
function endAccessStmt(env: Env, p: { id: string; user_id: string; project_id: string }, t: number, tok: string) {
  return env.DB.prepare(`UPDATE plays SET login_id = 'revoked' WHERE user_id = ?1 AND project_id = ?2 AND env = 'live' AND kind = 'player' AND last_beat_at > ?3
      AND EXISTS (SELECT 1 FROM purchases WHERE id = ?4 AND refund_token = ?5) AND NOT EXISTS (SELECT 1 FROM purchases WHERE user_id = ?1 AND project_id = ?2 AND status = 'paid')`)
    .bind(p.user_id, p.project_id, t - 7 * 3600_000, p.id, tok);
}

/** A refunded or lost-dispute game ends the buyer's open play sessions at once (audit L7), unless they own it another way
 *  (a second purchase, a bundle or a kept free copy): the session binding refuses a play marked 'revoked'. */
async function endAccess(env: Env, p: { user_id: string; project_id: string }, t: number): Promise<void> {
  if (!p.user_id || await owns(env, p.user_id, p.project_id)) return;
  await env.DB.prepare("UPDATE plays SET login_id = 'revoked' WHERE user_id = ? AND project_id = ? AND env = 'live' AND kind = 'player' AND last_beat_at > ?").bind(p.user_id, p.project_id, t - 7 * 3600_000).run().catch(() => {});
  // At scale the player's clock confirms a session's binding once a minute: make it look again on the very next
  // heartbeat or check-in, so a game left open is stopped within seconds, not a minute later.
  if (env.PLAY_CLOCK) await import('./clock-do').then(({ playClock }) => playClock(env, p.user_id).recheck(p.project_id)).catch(() => {});
}

/** What is still refunded of a payment in the sale's own currency: the refunds Stripe has not failed or cancelled. */
async function standingRefunds(env: Env, p: SaleRow): Promise<number> {
  if (!p.payment_intent) return 0;
  const r = await env.DB.prepare("SELECT COALESCE(SUM(amount), 0) AS n FROM stripe_refunds WHERE payment_intent = ? AND status = 'succeeded' AND LOWER(COALESCE(currency, ?2)) = ?2").bind(p.payment_intent, String(p.currency).toLowerCase()).first<{ n: number }>();
  return Math.max(0, r?.n || 0);
}

/**
 * A full refund that had succeeded failed afterwards (Stripe's refund moved to failed or canceled): the money stayed with
 * the creator, so the sale counts again. It goes back to paid (with any earlier partial refund still in force, and with
 * its dispute open again when the refund had ended a disputed sale) and the buyer has the game again. Returns whether it
 * was restored.
 */
export async function restoreRefund(env: Env, purchaseId: string): Promise<boolean> {
  for (const item of ['game', 'skill'] as Item[]) {
    const it = ITEM[item];
    const p = await env.DB.prepare(`SELECT * FROM ${it.table} WHERE id = ? AND status = 'refunded'`).bind(purchaseId).first<SaleRow>();
    if (!p) continue;
    if (!p.refund_token) return false;
    // The buyer bought the item again after this refund (audit R03/E03): putting this sale back to paid would give them
    // two copies and break the one-paid-copy rule. The buyer has now paid twice, so the second is a case for an admin to
    // settle (refund one, keep one copy), not something to decide here.
    const again = await env.DB.prepare(`SELECT id FROM ${it.table} WHERE user_id = ? AND project_id = ? AND status = 'paid' AND id != ?`).bind(p.user_id, p.project_id, p.id).first<{ id: string }>();
    if (again) {
      await moneyAlertMail(env, 'a failed refund met a later purchase of the same item', [`Sale ${p.id} was refunded, the buyer bought the item again (sale ${again.id}), and then the refund failed.`, 'Both payments stay with the creator and the buyer has one copy. Refund one of them and keep the other sale.']).catch(() => 0);
      return false;
    }
    const old = p.refund_token, tok = crypto.randomUUID(), t = now();
    const prior = Math.min(await standingRefunds(env, p), Math.max(0, p.price_cents - 1));
    const disputeOpen = !!p.dispute_ref && !p.dispute_outcome;
    const guard = { sql: `EXISTS (SELECT 1 FROM ${it.table} WHERE id = ? AND refund_token = ?)`, args: [p.id, tok] };
    const promo = await loadSalePromo(env, p);
    const [upd] = await env.DB.batch([
      env.DB.prepare(`UPDATE ${it.table} SET status = 'paid', refunded_at = NULL, refunded_cents = ?, refund_token = ?, dispute_open_at = ? WHERE id = ? AND status = 'refunded' AND refund_token = ?`).bind(prior, tok, disputeOpen ? t : null, p.id, old),
      ...promoRollback(env, promo, p, p.price_cents, prior, guard),
      env.DB.prepare(`UPDATE projects SET ${it.counter} = ${it.counter} + 1 WHERE id = ? AND ${guard.sql}`).bind(p.project_id, ...guard.args),
      env.DB.prepare(`UPDATE orders SET status = ? WHERE id = (SELECT order_id FROM ${it.table} WHERE id = ? AND refund_token = ?)`).bind(disputeOpen ? 'disputed' : prior > 0 ? 'partially_refunded' : 'paid', p.id, tok),
    ]);
    return !!upd.meta.changes;
  }
  return false;
}

/**
 * Part of a charge was refunded: the sale keeps the refunded total and the buyer keeps the game. `refundedCents` is
 * everything refunded on the payment so far, in the order's own USD amount (Stripe's amount_refunded on the charge; a
 * buyer who paid in their own currency is refunded by Stripe at the original rate). Works both ways: a partial refund
 * that succeeded and then failed lowers the total again (audit R14/E04).
 */
export async function partialRefund(env: Env, paymentIntent: string, refundedCents: number, chargeAmount?: number): Promise<boolean> {
  for (let n = 0; n < 4; n++) {
    const r = await partialOnce(env, paymentIntent, refundedCents, chargeAmount);
    if (r !== 'retry') return r;
  }
  return false;
}

async function partialOnce(env: Env, paymentIntent: string, refundedCents: number, chargeAmount?: number): Promise<boolean | 'retry'> {
  for (const item of ['game', 'skill'] as Item[]) {
    const it = ITEM[item];
    // a sale whose partial chargeback was lost can still be refunded in part: a refund made before the dispute whose
    // event comes after the loss (retest 2026-12-14)
    const p = await env.DB.prepare(`SELECT * FROM ${it.table} WHERE payment_intent = ? AND status IN ('paid', 'dispute_lost') ORDER BY status = 'paid' DESC LIMIT 1`).bind(paymentIntent).first<SaleRow>();
    if (!p) continue;
    const lost = p.status === 'dispute_lost', was = p.refunded_cents || 0;
    // Stripe's charge is in the order's own USD amount; if a charge ever reports another total, its refunded part is
    // applied in proportion without rounding a partial refund up to full or down to zero.
    const scaled = chargeAmount && chargeAmount > 0 && chargeAmount !== p.price_cents ? refundedCents * p.price_cents / chargeAmount : refundedCents;
    let want = Math.min(p.price_cents, Math.max(0, Math.round(scaled)));
    if (chargeAmount && chargeAmount > 0 && refundedCents > 0 && refundedCents < chargeAmount && p.price_cents > 1) want = Math.min(p.price_cents - 1, Math.max(1, want));
    if (!(p.price_cents > 0) || want === was) {
      // a replay of a refund already recorded after a loss: the Worker may have stopped after the write and before the
      // follow-up (review 2026-12-19), so the follow-up recorded with it is finished now (once)
      if (lost) await lateRefundFollowUp(env, item, p);
      return false;
    }
    if (want > was) await enqueueRisk(env, p.owner_id, 'partial refund');
    if (want >= p.price_cents && !lost) return refundPurchase(env, { id: p.id });
    const t = now(), tok = crypto.randomUUID(), guard = { sql: `EXISTS (SELECT 1 FROM ${it.table} WHERE id = ? AND refund_token = ?)`, args: [p.id, tok] };
    const promo = await loadSalePromo(env, p);
    const [upd] = await env.DB.batch([
      env.DB.prepare(`UPDATE ${it.table} SET refunded_cents = ?, refund_token = ? WHERE id = ? AND COALESCE(refunded_cents, 0) = ? AND status = ?`).bind(want, tok, p.id, was, p.status),
      ...promoRollback(env, promo, p, was, want, guard),
      // a disputed sale's order says so until the dispute is decided
      ...(lost ? [] : [env.DB.prepare(`UPDATE orders SET status = CASE WHEN ?1 > 0 THEN 'partially_refunded' ELSE 'paid' END WHERE id = (SELECT order_id FROM ${it.table} WHERE id = ?2 AND refund_token = ?3 AND dispute_open_at IS NULL)`).bind(want, p.id, tok)]),
      ...(lost && want > was ? lateRefundStmts(env, item, p, want, tok, t) : []),
    ]);
    if (!upd.meta.changes) return 'retry';   // another change or a dispute came in between: read again
    if (lost) await lateRefundFollowUp(env, item, p);
    if (lost && want < was) await refundBackAfterLoss(env, item, p, want);
    return true;
  }
  return false;
}

/**
 * A dispute was decided for the seller (won, an inquiry closed, a dispute prevented with no money taken, or a late win
 * after a loss): the sale counts as paid again, less whatever was refunded meanwhile (2026-12-12 review, S1, S2). Only the
 * outcome of the dispute the sale holds acts. A sale that ended as refunded while the dispute was open stays refunded.
 */
export async function disputeWon(env: Env, paymentIntent: string, disputeId?: string): Promise<boolean> {
  return await disputeWonOf(env, 'game', paymentIntent, disputeId) || disputeWonOf(env, 'skill', paymentIntent, disputeId);
}
async function disputeWonOf(env: Env, item: Item, paymentIntent: string, disputeId?: string): Promise<boolean> {
  const it = ITEM[item];
  const p = await env.DB.prepare(`SELECT * FROM ${it.table} WHERE payment_intent = ? AND ((status = 'paid' AND dispute_open_at IS NOT NULL) OR status = 'dispute_lost') ORDER BY status = 'paid' DESC LIMIT 1`).bind(paymentIntent).first<SaleRow>();
  if (!p || !p.dispute_ref || (disputeId && disputeId !== p.dispute_ref)) return false;
  const late = p.status === 'dispute_lost', t = now(), tok = crypto.randomUUID(), dref = p.dispute_ref;
  // A late win after the buyer bought the item again (review v1 P1-08, audit A-12): putting this sale back to paid breaks
  // the one-paid-copy rule, so the sale stays apart as 'won_duplicate' (the buyer keeps the newer copy) and an admin is
  // told to refund one of the two payments.
  // (a no-charge copy kept after a partial chargeback is not a repurchase: it is retired when the sale comes back)
  const again = late ? await env.DB.prepare(`SELECT id FROM ${it.table} WHERE user_id = ? AND project_id = ? AND status = 'paid' AND id != ?${item === 'game' ? " AND NOT (provider = 'chargeback_kept' AND provider_ref = 'kept:' || ?4)" : ''}`).bind(p.user_id, p.project_id, p.id, ...(item === 'game' ? [p.id] : [])).first<{ id: string }>() : null;
  const [, restored] = await env.DB.batch([
    // the kept copy goes first (one paid copy per buyer), only when the sale is about to come back as below
    late && item === 'game' && !again
      ? env.DB.prepare(`UPDATE purchases SET status = 'refunded', refunded_at = ? WHERE provider = 'chargeback_kept' AND provider_ref = ? AND status = 'paid'
          AND EXISTS (SELECT 1 FROM purchases WHERE id = ? AND status = 'dispute_lost' AND dispute_ref = ?)`).bind(t, `kept:${p.id}`, p.id, dref)
      : env.DB.prepare('SELECT 1'),
    late
      ? env.DB.prepare(`UPDATE ${it.table} SET status = ?, refunded_at = NULL, dispute_open_at = NULL, dispute_outcome = 'won', refund_token = ? WHERE id = ? AND status = 'dispute_lost' AND dispute_ref = ?`).bind(again ? 'won_duplicate' : 'paid', tok, p.id, dref)
      : env.DB.prepare(`UPDATE ${it.table} SET dispute_open_at = NULL, dispute_outcome = 'won', refund_token = ? WHERE id = ? AND status = 'paid' AND dispute_open_at IS NOT NULL AND dispute_ref = ?`).bind(tok, p.id, dref),
    ...(late && !again ? [env.DB.prepare(`UPDATE projects SET ${it.counter} = ${it.counter} + 1 WHERE id = ? AND EXISTS (SELECT 1 FROM ${it.table} WHERE id = ? AND refund_token = ?)`).bind(p.project_id, p.id, tok)] : []),
    env.DB.prepare(`UPDATE orders SET status = (SELECT CASE WHEN COALESCE(x.refunded_cents, 0) > 0 THEN 'partially_refunded' ELSE 'paid' END FROM ${it.table} x WHERE x.id = ?1) WHERE id = (SELECT order_id FROM ${it.table} WHERE id = ?1 AND refund_token = ?2)`).bind(p.id, tok),
  ]);
  if (restored.meta.changes && again) await moneyAlertMail(env, 'a chargeback won late met a later purchase of the same item', [`Sale ${p.id} (${paymentIntent}) was charged back, the buyer bought the item again (sale ${again.id}), and then the dispute was won.`, 'The buyer keeps one copy and has now paid twice: refund one of the two payments.']).catch(() => 0);
  return !!restored.meta.changes;
}

/** What a dispute decided for the buyer took: the sale it belongs to and the part of the charge still standing that was
 *  lost (1: all of it). null when no sale of ours changed. */
export interface LostDispute { item: Item; id: string; stripe_account: string | null; share: number }

/**
 * A dispute was decided for the buyer (lost or accepted): the sale ends as 'dispute_lost', it stops counting as a sale and
 * access from this purchase ends now (v7.5 §6). A partial loss (the buyer took back only part of the price) keeps access
 * (sanchai, 2026-12-14): the game stays with the buyer as a no-charge copy (provider 'chargeback_kept', like a key) until
 * an admin decides; taking that copy back in Admin ends access. Idempotent.
 */
export async function disputeLost(env: Env, paymentIntent: string, disputeId?: string, disputeCurrency?: string, disputeAmount?: number): Promise<LostDispute | null> {
  // A refund recorded between the read and the write misses the guard on refunded_cents below; the sale is read again
  for (let n = 0; n < 4; n++) {
    const r = await disputeLostOnce(env, paymentIntent, disputeId, disputeCurrency, disputeAmount);
    if (r !== 'retry') return r;
  }
  return null;
}
async function disputeLostOnce(env: Env, paymentIntent: string, disputeId?: string, disputeCurrency?: string, disputeAmount?: number): Promise<LostDispute | null | 'retry'> {
  for (const item of ['game', 'skill'] as Item[]) {
    const it = ITEM[item];
    const p = await env.DB.prepare(`SELECT * FROM ${it.table} WHERE payment_intent = ? AND status = 'paid' AND dispute_open_at IS NOT NULL`).bind(paymentIntent).first<SaleRow>();
    if (!p || (disputeId && p.dispute_ref && disputeId !== p.dispute_ref)) continue;
    const t = now(), tok = crypto.randomUUID(), dref = p.dispute_ref || '', is = p.refunded_cents || 0, left = Math.max(0, p.price_cents - is);
    const guard = { sql: `EXISTS (SELECT 1 FROM ${it.table} WHERE id = ? AND refund_token = ?)`, args: [p.id, tok] };
    // how much of what was left on the charge the dispute took, in the dispute's own currency
    const dCur = String(disputeCurrency || CURRENCY).toLowerCase(), dAmt = disputeAmount != null && Number.isFinite(disputeAmount) ? Math.round(disputeAmount) : null;
    const remaining = await remainingDisputeCurrency(env, p, dCur, left);
    const share = dAmt != null && dAmt > 0 && remaining != null && remaining > 0 ? Math.min(1, dAmt / remaining) : 1;
    const full = share >= 1 - 1e-9, keepAccess = item === 'game' && !full, keptId = keepAccess ? 'pur_' + crypto.randomUUID().replace(/-/g, '').slice(0, 16) : '';
    const [r] = await env.DB.batch([
      env.DB.prepare(`UPDATE ${it.table} SET status = 'dispute_lost', refunded_at = ?, refund_token = ?, dispute_outcome = 'lost' WHERE id = ? AND status = 'paid' AND dispute_open_at IS NOT NULL AND COALESCE(refunded_cents, 0) = ?`).bind(t, tok, p.id, is),
      ...(keepAccess ? [env.DB.prepare(`INSERT OR IGNORE INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, status, created_at, currency, buyer_country)
          SELECT ?, ?, ?, ?, 0, 0, 0, 'chargeback_kept', ?, 'paid', ?, ?, ? WHERE ${guard.sql}`).bind(keptId, p.user_id, p.project_id, p.owner_id, `kept:${p.id}`, t, CURRENCY, normalizeCountry(p.buyer_country), ...guard.args)]
        : item === 'game' ? [endAccessStmt(env, p, t, tok)] : []),
      env.DB.prepare(`UPDATE projects SET ${it.counter} = MAX(0, ${it.counter} - 1) WHERE id = ? AND ${guard.sql}`).bind(p.project_id, ...guard.args),
      env.DB.prepare(`UPDATE orders SET status = 'dispute_lost' WHERE id = (SELECT order_id FROM ${it.table} WHERE id = ? AND refund_token = ?)`).bind(p.id, tok),
    ]);
    if (r.meta.changes) {
      if (item === 'game' && !keepAccess) await endAccess(env, p, t);
      if (!full) await moneyAlertMail(env, 'a partial chargeback was lost', [`Dispute ${dref} on sale ${p.id} (${paymentIntent}) took ${disputeAmount} ${dCur.toUpperCase()} of the ${remaining} ${dCur.toUpperCase()} left on the charge.`,
        keepAccess ? `The buyer keeps the game until you decide: a no-charge copy (purchase ${keptId}). To take it back, use Take back on that purchase in Admin > purchases.` : 'Decide by hand whether the buyer keeps the item.']).catch(() => 0);
      return { item, id: p.id, stripe_account: p.stripe_account || null, share: full ? 1 : share };
    }
    // the refunded total changed meanwhile: read the sale again
    if (await env.DB.prepare(`SELECT 1 FROM ${it.table} WHERE id = ? AND status = 'paid' AND dispute_open_at IS NOT NULL`).bind(p.id).first()) return 'retry';
  }
  return null;
}

/** What is left on the sale's charge in the dispute's currency (`left` cents of the price), or null when unknown. */
async function remainingDisputeCurrency(env: Env, sale: SaleRow, dCur: string, left: number): Promise<number | null> {
  if (dCur === String(sale.currency || CURRENCY).toLowerCase()) return left;
  const total = chargeTotals(sale).get(dCur);
  if (total == null) return null;
  if ((sale.refunded_cents || 0) > 0) {
    const r = await env.DB.prepare(
      "SELECT COALESCE(SUM(CASE WHEN LOWER(currency) = ?3 THEN amount ELSE 0 END), 0) AS match_sum, COALESCE(SUM(CASE WHEN LOWER(currency) != ?3 THEN 1 ELSE 0 END), 0) AS other_count FROM stripe_refunds WHERE (purchase_id = ?1 OR (?2 IS NOT NULL AND payment_intent = ?2)) AND status = 'succeeded'",
    ).bind(sale.id, sale.payment_intent || null, dCur).first<{ match_sum: number; other_count: number }>();
    if ((r?.match_sum || 0) > 0 && (r?.other_count || 0) === 0) return Math.max(1, total - r!.match_sum);
  }
  return Math.max(1, Math.floor(total * left / Math.max(1, sale.price_cents)));
}

/** A Stripe Dispute as applyDispute needs it (docs.stripe.com/api/disputes/object). */
export interface StripeDispute {
  id: string; status: string; amount?: number; currency?: string; reason?: string | null;
  charge?: string | { id: string } | null;
  payment_intent?: string | { id: string } | null;
  /** funds withdrawn from and reinstated to the seller's balance because of this dispute (negative: withdrawn) */
  balance_transactions?: { id?: string; amount?: number; fee?: number; currency?: string }[];
  /** a prevented dispute's outcome: block (the seller keeps the payment) or resolution (the cardholder was refunded) */
  payment_method_details?: { card?: { case_type?: string | null } | null } | null;
  evidence_details?: { due_by?: number | null };
}
/** Dispute statuses while it is undecided (inquiries are the warning_ ones; appeals follow a loss). */
const DISPUTE_OPEN = new Set(['warning_needs_response', 'warning_under_review', 'needs_response', 'under_review', 'appeal_needs_response', 'appeal_under_review']);

/**
 * Brings a sale in line with a dispute as Stripe reports it now (2026-12-12 review, S2). The caller reads the dispute back
 * from Stripe (events can arrive late or out of order) and syncs the payment's refunds first. The creator answers the
 * dispute in their own Stripe dashboard; Stripe takes the money and its dispute fee from their account. Every status is
 * handled:
 *   open (inquiry, chargeback, appeal)  the sale is marked, the buyer keeps access (v7.5 §6)
 *   won, warning_closed                 the mark comes off; a late win after a loss makes the sale count again
 *   lost                                the sale ends, access ends (a partial loss keeps a no-charge copy)
 *   prevented                           decided by the money: funds still withdrawn for it end the sale like a loss,
 *                                       otherwise it is released like a win; an admin is told either way
 * A second dispute while one is open is sent to an admin. `onLost` is called once with the part that was lost, so the
 * caller gives the platform's fee on it back to the creator (src/services/orders.ts).
 */
export async function applyDispute(env: Env, d: StripeDispute, onLost?: (l: LostDispute) => Promise<unknown>): Promise<string> {
  const pi = (typeof d.payment_intent === 'string' ? d.payment_intent : d.payment_intent?.id) || null;
  if (!pi || !d.id) return 'none';
  const status = String(d.status || '');
  const sale = await env.DB.prepare("SELECT 'game' AS item, id, owner_id, status, dispute_ref, dispute_open_at, status = 'paid' AS live FROM purchases WHERE payment_intent = ?1 UNION ALL SELECT 'skill', id, owner_id, status, dispute_ref, dispute_open_at, status = 'paid' FROM skill_purchases WHERE payment_intent = ?1 ORDER BY live DESC LIMIT 1")
    .bind(pi).first<{ item: Item; id: string; owner_id: string; status: string; dispute_ref: string | null; dispute_open_at: number | null }>();
  if (!sale) return 'none';
  const table = ITEM[sale.item].table, ours = sale.dispute_ref === d.id;
  if (sale.dispute_open_at && !ours) {
    await moneyAlertMail(env, 'a second dispute on a disputed sale', [`Sale ${sale.id} (${pi}) already holds dispute ${sale.dispute_ref}; Stripe now reports dispute ${d.id} (${status}, ${d.amount} ${d.currency}).`, 'Nothing was changed automatically. Check both disputes in Stripe.']).catch(() => 0);
    return 'second_dispute';
  }
  if (Number.isFinite(d.amount)) await env.DB.prepare(`UPDATE ${table} SET dispute_amount = ? WHERE id = ?`).bind(Math.round(d.amount!), sale.id).run();
  // the dispute's reason, for the risk model: only `fraudulent` disputes count as fraud (src/risk.ts)
  if (d.reason) await env.DB.prepare(`UPDATE ${table} SET dispute_reason = ? WHERE id = ?`).bind(String(d.reason).slice(0, 40), sale.id).run();
  const rawDue = d.evidence_details?.due_by;
  if (typeof rawDue === 'number' && Number.isFinite(rawDue) && rawDue > 0) {
    const dueMs = rawDue > 1e12 ? Math.round(rawDue) : Math.round(rawDue * 1000);
    await env.DB.prepare(`UPDATE ${table} SET dispute_due_by = ? WHERE id = ?`).bind(dueMs, sale.id).run().catch(() => {});
  }
  await enqueueRisk(env, sale.owner_id, 'dispute');
  if (DISPUTE_OPEN.has(status)) {
    if (sale.status !== 'paid') return sale.status;   // an appeal on a lost dispute: nothing changes until it is decided
    return (await disputePurchase(env, pi, d.id)) ? 'opened' : 'open';
  }
  // A prevented dispute says how it ended (docs.stripe.com/disputes/prevention, payment_method_details.card.case_type):
  // block keeps the payment (released like a win), resolution refunded the cardholder (ended like a loss). Without a
  // case type the money decides: funds still withdrawn end the sale, none released it; an admin is told either way.
  const withdrawn = -(d.balance_transactions || []).reduce((a, b) => a + (Number(b?.amount) || 0), 0);
  const caseType = String(d.payment_method_details?.card?.case_type || '');
  const preventedLost = status === 'prevented' && (caseType === 'resolution' || (caseType !== 'block' && withdrawn > 0));
  if (status === 'prevented')
    await moneyAlertMail(env, 'a dispute was prevented', [`Dispute ${d.id} on sale ${sale.id} (${pi}) was prevented (${caseType ? `case type ${caseType}` : 'no case type'}; ${withdrawn} withdrawn): ${preventedLost ? 'counted as lost' : 'released'}.`, 'Check the payment in Stripe if this does not match what happened.']).catch(() => 0);
  if (status === 'won' || status === 'warning_closed' || (status === 'prevented' && !preventedLost)) {
    const won = await disputeWon(env, pi, d.id);
    // decided after the sale had already ended as refunded: the outcome is only noted
    if (!won && ours) await env.DB.prepare(`UPDATE ${table} SET dispute_outcome = 'won' WHERE id = ? AND dispute_ref = ? AND dispute_outcome IS NULL`).bind(sale.id, d.id).run();
    return won ? 'won' : 'none';
  }
  if (status === 'lost' || status === 'prevented') {
    // the dispute was never seen open (a missed event): it is marked first
    if (!ours && sale.status === 'paid') await disputePurchase(env, pi, d.id);
    const lost = await disputeLost(env, pi, d.id, String(d.currency || CURRENCY).toLowerCase(), Number.isFinite(d.amount) ? Number(d.amount) : undefined);
    if (lost) { if (onLost) await onLost(lost); return 'lost'; }
    if (ours) await env.DB.prepare(`UPDATE ${table} SET dispute_outcome = 'lost' WHERE id = ? AND dispute_ref = ? AND dispute_outcome IS NULL`).bind(sale.id, d.id).run();
    const was = await env.DB.prepare(`SELECT status, price_cents, refunded_cents, stripe_account FROM ${table} WHERE id = ?`).bind(sale.id).first<{ status: string; stripe_account: string | null }>();
    // recorded as lost by an earlier delivery that may have stopped before the fee went back: the caller's refund of it is
    // idempotent on the dispute, so it is asked for again
    if (was?.status === 'dispute_lost' && ours && onLost) await onLost({ item: sale.item, id: sale.id, stripe_account: was.stripe_account, share: await lostShare(env, sale.item, sale.id, d) });
    return was?.status === 'dispute_lost' ? 'lost' : 'none';
  }
  return 'ignored';
}

/** The part of the charge a recorded loss took, worked out again from the dispute (a replay of its event). */
async function lostShare(env: Env, item: Item, id: string, d: StripeDispute): Promise<number> {
  const p = await env.DB.prepare(`SELECT * FROM ${ITEM[item].table} WHERE id = ?`).bind(id).first<SaleRow>();
  if (!p || !(Number(d.amount) > 0)) return 1;
  const remaining = await remainingDisputeCurrency(env, p, String(d.currency || CURRENCY).toLowerCase(), Math.max(0, p.price_cents - (p.refunded_cents || 0)));
  return remaining ? Math.min(1, Number(d.amount) / remaining) : 1;
}

/** Stripe Radar raised an early fraud warning on a payment: it is kept on the sale and counted as fraud by the risk model
 *  (src/risk.ts). */
export async function earlyFraudWarning(env: Env, paymentIntent: string, warningId: string): Promise<boolean> {
  for (const item of ['game', 'skill'] as Item[]) {
    const it = ITEM[item];
    const p = await env.DB.prepare(`SELECT id, owner_id FROM ${it.table} WHERE payment_intent = ? AND status = 'paid'`).bind(paymentIntent).first<{ id: string; owner_id: string }>();
    if (!p) continue;
    await env.DB.prepare(`UPDATE ${it.table} SET efw_ref = ? WHERE id = ? AND efw_ref IS NULL`).bind(warningId.slice(0, 80), p.id).run();
    await enqueueRisk(env, p.owner_id, 'early fraud warning');
    return true;
  }
  return false;
}

/** SQL (purchase x): a paid sale a takedown does not refund because its buyer, or for a gift its payer, broke the rules
 *  themselves (a suspended account; AGENTS.md "Violation categories", src/refunds.ts removalRefunds). */
export const TAKEDOWN_NEVER_REFUNDED = "x.status = 'paid' AND EXISTS (SELECT 1 FROM users bu WHERE bu.id = COALESCE(x.gifted_by, x.user_id) AND bu.status = 'suspended')";

/** An admin restored a game removed for a violation (review 2026-12-19 B1): the takedown is withdrawn, so it no longer
 *  bounds a refund window. Sales already refunded stay refunded. */
export async function liftTakedown(env: Env, gameId: string): Promise<void> {
  await env.DB.prepare('UPDATE projects SET takedown_category = NULL, takedown_at = NULL, takedown_finding = NULL, takedown_finding_ref = NULL, removal_refund_since = NULL, removal_refunds = 0 WHERE id = ?').bind(gameId).run();
}

/** Free email providers: sharing one of these is not a link between a buyer and a creator. */
const PUBLIC_MAIL = new Set(['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'yahoo.com', 'yahoo.co.uk', 'icloud.com', 'me.com', 'mac.com', 'aol.com', 'proton.me', 'protonmail.com', 'gmx.com', 'gmx.de', 'mail.com', 'yandex.com', 'qq.com', '163.com', '126.com', 'foxmail.com', 'naver.com', 'hanmail.net', 'daum.net', 'yahoo.co.jp', 'hotmail.co.uk', 'btinternet.com', 'zoho.com', 'fastmail.com', 'tutanota.com', 'hey.com']);

// ----- sale risk checks ------------------------------------------------------------------------------------------------
// The money is on the creator's own Stripe account, where Stripe's own risk controls (payout pauses, reserves) apply, so
// the platform holds nothing. Each check records a fact on the sale (risk_flags, card_fp, radar_level, three_ds) for the
// creator risk model (src/risk.ts), which weighs them together and, at its highest level, stops new sales until a person
// has looked. The checks:
//   at the sale       the buyer is linked to the creator (own account, private email domain, a recent creator sign-in
//                     network)
//   at the charge     Stripe Radar's rating; the buyer paid with a card the creator has paid with; card testing
//   at a failure      card testing (many cards or failed payments from one buyer)

type RiskSettings = Pick<Settings, 'risk_buyer_cards_per_day' | 'risk_buyer_failed_payments_per_day'>;
const DAY_MS = 86400000;
/** How far back a creator's sign-in network still links them to a buyer on the same network. */
const LINK_NETWORK_DAYS = 90;

/** The checks run when a sale is recorded. Returns the facts found. */
export async function riskCheck(env: Env, s: RiskSettings, item: Item, purchaseId: string): Promise<string[]> {
  const it = ITEM[item];
  const p = await env.DB.prepare(`SELECT x.id, x.user_id, x.owner_id, x.created_at, ${item === 'game' ? 'x.gifted_by' : 'NULL AS gifted_by'}, o.buyer_ip_hash, o.user_id AS payer FROM ${it.table} x LEFT JOIN orders o ON o.id = x.order_id WHERE x.id = ?`).bind(purchaseId)
    .first<{ id: string; user_id: string; owner_id: string; created_at: number; gifted_by?: string | null; buyer_ip_hash: string | null; payer: string | null }>();
  if (!p) return [];
  const buyer = p.payer || p.gifted_by || p.user_id, t = p.created_at;
  const [b, c] = await Promise.all([buyer, p.owner_id].map((id) => env.DB.prepare('SELECT email, created_at FROM users WHERE id = ?').bind(id).first<{ email: string | null; created_at: number }>()));
  if (b?.created_at != null) await env.DB.prepare(`UPDATE ${it.table} SET buyer_account_age_h = ? WHERE id = ?`).bind(Math.max(0, Math.floor((t - b.created_at) / 3600000)), p.id).run();
  const dom = (e?: string | null) => String(e || '').toLowerCase().split('@')[1] || '';
  const flags: string[] = [];
  if (buyer === p.owner_id || p.user_id === p.owner_id) flags.push('buyer_is_creator');
  if (dom(b?.email) && dom(b?.email) === dom(c?.email) && !PUBLIC_MAIL.has(dom(b?.email))) flags.push('same_domain');
  // a network the creator signed in from recently (an old one may since be someone else's address)
  if (p.buyer_ip_hash && await env.DB.prepare('SELECT 1 FROM sessions WHERE user_id = ? AND ip_hash = ? AND created_at > ? UNION ALL SELECT 1 FROM account_signins WHERE user_id = ? AND ip_hash = ? AND at > ? LIMIT 1').bind(p.owner_id, p.buyer_ip_hash, t - LINK_NETWORK_DAYS * DAY_MS, p.owner_id, p.buyer_ip_hash, t - LINK_NETWORK_DAYS * DAY_MS).first()) flags.push('same_network');
  for (const flag of flags) await flagSale(env, item, p.id, flag);
  if (await buyerCardCheck(env, s, buyer, t, p.id)) flags.push('card_testing');
  await enqueueRisk(env, p.owner_id, 'sale');
  return flags;
}

/** SQL: a buyer's sales between ?2 and ?3, their own copies, gifts they paid for and orders they made. */
const PAYER_SALES = `SELECT 'game' AS item, x.id, x.owner_id, x.card_fp, x.created_at, x.risk_flags FROM purchases x LEFT JOIN orders o ON o.id = x.order_id
    WHERE x.status = 'paid' AND (x.user_id = ?1 OR x.gifted_by = ?1 OR x.order_id IN (SELECT id FROM orders WHERE user_id = ?1 AND created_at > ?2 - ${DAY_MS})) AND COALESCE(o.user_id, x.gifted_by, x.user_id) = ?1 AND x.created_at > ?2 AND x.created_at < ?3
  UNION ALL SELECT 'skill', x.id, x.owner_id, x.card_fp, x.created_at, x.risk_flags FROM skill_purchases x LEFT JOIN orders o ON o.id = x.order_id
    WHERE x.status = 'paid' AND (x.user_id = ?1 OR x.order_id IN (SELECT id FROM orders WHERE user_id = ?1 AND created_at > ?2 - ${DAY_MS})) AND COALESCE(o.user_id, x.user_id) = ?1 AND x.created_at > ?2 AND x.created_at < ?3`;

/**
 * Card testing: one buyer paid or tried to pay with many different cards, or had many card payments fail, within 24
 * hours. Their sales in those 24 hours (with any creator) are flagged `card_testing`, nobody else's, and an admin is told
 * so they can refund them as fraud (Admin, Risk). Run at each sale, once a sale's card is known, and at each failed
 * payment. Returns whether `id` is among the flagged sales.
 */
export async function buyerCardCheck(env: Env, s: RiskSettings, buyer: string, t: number, id?: string): Promise<boolean> {
  if (!buyer || !(s.risk_buyer_cards_per_day > 0 || s.risk_buyer_failed_payments_per_day > 0)) return false;
  const since = t - DAY_MS, until = t + DAY_MS;
  const [sales, fails] = await Promise.all([
    env.DB.prepare(PAYER_SALES).bind(buyer, since, until).all<{ item: Item; id: string; owner_id: string; card_fp: string | null; created_at: number; risk_flags: string | null }>(),
    env.DB.prepare('SELECT card_fp, created_at FROM payment_failures WHERE buyer_id = ? AND created_at > ? AND created_at < ?').bind(buyer, since, until).all<{ card_fp: string | null; created_at: number }>(),
  ]);
  // a true rolling 24 hours: each window ends at one event and marks the sales inside it when it reaches a threshold
  type Ev = { at: number; card: string | null; sale?: { item: Item; id: string; owner_id: string; risk_flags: string | null } };
  const evs: Ev[] = [...sales.results.map((r) => ({ at: r.created_at, card: r.card_fp, sale: r })), ...fails.results.map((r) => ({ at: r.created_at, card: r.card_fp }))].sort((x, y) => x.at - y.at);
  const found = new Map<string, { sale: NonNullable<Ev['sale']>; reason: string }>();
  for (const e of evs) {
    const win = evs.filter((x) => x.at > e.at - DAY_MS && x.at <= e.at);
    const cards = new Set(win.map((x) => x.card).filter(Boolean)).size, failed = win.filter((x) => !x.sale).length;
    const reason = s.risk_buyer_cards_per_day > 0 && cards >= s.risk_buyer_cards_per_day ? `${cards} different cards in 24 hours`
      : s.risk_buyer_failed_payments_per_day > 0 && failed >= s.risk_buyer_failed_payments_per_day ? `${failed} failed card payments in 24 hours` : null;
    if (reason) for (const x of win) if (x.sale && !found.has(x.sale.id)) found.set(x.sale.id, { sale: x.sale, reason });
  }
  const fresh = [...found.values()].filter((x) => !String(x.sale.risk_flags || '').includes('card_testing'));
  for (const { sale } of fresh) { await flagSale(env, sale.item, sale.id, 'card_testing'); await enqueueRisk(env, sale.owner_id, 'card testing'); }
  if (fresh.length) await moneyAlertMail(env, 'a buyer looks like they are testing cards', [`Buyer ${buyer} used ${fresh[0].reason}.`, `Their sales in that time: ${fresh.map((x) => x.sale.id).join(', ')}.`, 'If these are stolen cards, refund them as fraud from the creator\'s risk case (Admin, Risk): the money goes back to the cards and Stripe blocks them.']).catch(() => 0);
  return !!id && found.has(id);
}

/** What Stripe's charge says about a sale, once it is read: the card (compared with the cards the creator has paid with,
 *  and counted for card testing), Stripe Radar's rating (`review` when Radar queued the payment for a person) and the 3D
 *  Secure result. https://docs.stripe.com/radar/risk-evaluation */
export async function chargeRiskCheck(env: Env, s: RiskSettings, item: Item, purchaseId: string, c: { card?: string | null; riskLevel?: string | null; outcome?: string | null; threeDs?: string | null }): Promise<void> {
  const it = ITEM[item];
  const p = await env.DB.prepare(`SELECT x.id, x.owner_id, x.created_at, COALESCE(o.user_id, ${item === 'game' ? 'x.gifted_by, ' : ''}x.user_id) AS payer FROM ${it.table} x LEFT JOIN orders o ON o.id = x.order_id WHERE x.id = ?`).bind(purchaseId)
    .first<{ id: string; owner_id: string; created_at: number; payer: string }>();
  if (!p) return;
  await env.DB.prepare(`UPDATE ${it.table} SET radar_level = ?, three_ds = ? WHERE id = ?`).bind(c.outcome === 'manual_review' ? 'review' : (c.riskLevel || null), c.threeDs || null, purchaseId).run();
  await recordAccountCard(env, p.payer, c.card, 'purchase');
  if (c.card) {
    await cardLinkCheck(env, item, purchaseId, c.card);
    await buyerCardCheck(env, s, p.payer, p.created_at, p.id);
  }
  await enqueueRisk(env, p.owner_id, 'charge');
}

/** The card a sale was paid with, once known: kept on the sale, and the sale flagged when the creator has paid with the
 *  same card. Returns whether they share it. */
export async function cardLinkCheck(env: Env, item: Item, purchaseId: string, fingerprint: string): Promise<boolean> {
  const it = ITEM[item];
  const p = await env.DB.prepare(`SELECT owner_id FROM ${it.table} WHERE id = ?`).bind(purchaseId).first<{ owner_id: string }>();
  if (!p || !fingerprint) return false;
  await env.DB.prepare(`UPDATE ${it.table} SET card_fp = ? WHERE id = ?`).bind(fingerprint.slice(0, 64), purchaseId).run();
  const shared = await env.DB.prepare(`SELECT 1 FROM purchases WHERE user_id = ?1 AND card_fp = ?2 UNION ALL SELECT 1 FROM skill_purchases WHERE user_id = ?1 AND card_fp = ?2 UNION ALL SELECT 1 FROM account_cards WHERE user_id = ?1 AND card_fp = ?2 LIMIT 1`).bind(p.owner_id, fingerprint).first();
  if (!shared) return false;
  await flagSale(env, item, purchaseId, 'same_card');
  return true;
}

/** Tries before a sale's charge is no longer read back. */
const CHARGE_TRIES = 20;
/**
 * Every scheduled run: reads the charge of each new sale back from the creator's account (its card, Radar's rating, 3D
 * Secure) for the risk model, a few at a time, oldest first. The payment service not answering (an outage, a rate limit)
 * is not the sale's fault: it never counts as a try, and the run stops until the next one. Returns how many were read.
 */
export async function readSaleCharges(env: Env, max = 50): Promise<number> {
  const rows = (await env.DB.prepare(`SELECT * FROM (SELECT 'game' AS item, id, payment_intent, stripe_account, created_at FROM purchases WHERE charge_read_at IS NULL AND provider = 'stripe' AND payment_intent IS NOT NULL AND charge_tries < ?1
      UNION ALL SELECT 'skill', id, payment_intent, stripe_account, created_at FROM skill_purchases WHERE charge_read_at IS NULL AND provider = 'stripe' AND payment_intent IS NOT NULL AND charge_tries < ?1) ORDER BY created_at LIMIT ?2`)
    .bind(CHARGE_TRIES, max).all<{ item: Item; id: string; payment_intent: string; stripe_account: string | null }>()).results;
  if (!rows.length) return 0;
  const s = await getSettings(env);
  let n = 0;
  for (const r of rows) {
    const table = ITEM[r.item].table;
    try {
      const pi = await stripe<any>(env, 'GET', `/payment_intents/${encodeURIComponent(r.payment_intent)}`, { 'expand[]': 'latest_charge' }, { account: r.stripe_account });
      const ch = pi?.latest_charge;
      if (!ch || typeof ch !== 'object') throw new Error('the payment has no charge yet');
      await chargeRiskCheck(env, s, r.item, r.id, { card: ch.payment_method_details?.card?.fingerprint || null, riskLevel: ch.outcome?.risk_level || null, outcome: ch.outcome?.type || null, threeDs: ch.payment_method_details?.card?.three_d_secure?.result || null });
      await env.DB.prepare(`UPDATE ${table} SET charge_read_at = ? WHERE id = ?`).bind(now(), r.id).run();
      n++;
    } catch (e) {
      if ((e as AppError)?.code === 'stripe_unknown') break;
      console.warn('reading a sale\'s charge failed', r.id, (e as Error).message);
      await env.DB.prepare(`UPDATE ${table} SET charge_tries = charge_tries + 1 WHERE id = ?`).bind(r.id).run();
    }
  }
  return n;
}

/**
 * A card payment failed (Stripe's payment_intent.payment_failed): recorded once per attempt against the buyer of the
 * order, then the buyer is checked for card testing. Failures of a payment not made through an order here are ignored.
 */
export async function recordPaymentFailure(env: Env, s: RiskSettings, a: { eventId: string; paymentIntent: string; orderId?: string | null; card?: string | null; code?: string | null; at?: number }): Promise<boolean> {
  if (!a.orderId) return false;
  const o = await env.DB.prepare('SELECT user_id, owner_id FROM orders WHERE id = ?').bind(a.orderId).first<{ user_id: string; owner_id: string | null }>();
  if (!o) return false;
  const t = a.at ?? now();
  const r = await env.DB.prepare('INSERT OR IGNORE INTO payment_failures (id, buyer_id, order_id, payment_intent, card_fp, code, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(a.eventId.slice(0, 80), o.user_id, a.orderId, a.paymentIntent.slice(0, 80), a.card ? a.card.slice(0, 64) : null, a.code ? a.code.slice(0, 60) : null, t).run();
  if (!r.meta.changes) return false;
  await buyerCardCheck(env, s, o.user_id, t);
  await enqueueRisk(env, o.owner_id, 'payment failed');
  return true;
}

// ----- a refund after a partial chargeback was lost ------------------------------------------------------------------------
const lateKey = (saleId: string) => `late_refund:${saleId}:`;
/** What a lost partial chargeback took of a USD sale, in cents, or null when it is not known. */
const disputedCents = (p: SaleRow) => (p.currency === CURRENCY && p.dispute_amount != null && p.dispute_amount > 0 ? p.dispute_amount : null);

/**
 * A refund that lands after a partial chargeback was lost (review 2026-12-15 Z6): the buyer kept the game as a
 * no-charge copy because they had taken back only part of the price. With this refund they may have everything back:
 * then the copy is taken back (access ends) and the admins are told; otherwise the copy stays and the admins are told to
 * decide again, since the part the buyer paid for is now smaller.
 *
 * Written in the same batch as the refund's record (review 2026-12-19: a Worker that stopped between the two left the
 * copy with the buyer for good, as every replay saw the refund already recorded): the take-back itself, guarded on the
 * record's token, and a pending follow-up (ending access, telling the admins) that lateRefundFollowUp claims once, after
 * the batch or on a replay.
 */
function lateRefundStmts(env: Env, item: Item, p: SaleRow, refunded: number, tok: string, t: number): D1PreparedStatement[] {
  if (item !== 'game') return [];
  return [
    ...(refunded + (disputedCents(p) ?? 0) >= p.price_cents ? [env.DB.prepare(`UPDATE purchases SET status = 'refunded', refunded_at = ?1, refund_token = ?2
        WHERE provider = 'chargeback_kept' AND provider_ref = ?3 AND status = 'paid' AND EXISTS (SELECT 1 FROM purchases WHERE id = ?4 AND refund_token = ?2)`).bind(t, tok, `kept:${p.id}`, p.id)] : []),
    // n = 1: the follow-up is still to be done (a remembered fact in rate_limits, kept a year)
    env.DB.prepare(`INSERT OR IGNORE INTO rate_limits (k, n, reset_at) SELECT ?1, 1, ?3 WHERE EXISTS (SELECT 1 FROM purchases WHERE id = ?4 AND refund_token = ?2)`)
      .bind(lateKey(p.id) + tok, tok, t + 365 * 86400_000, p.id),
  ];
}

/** Finishes each pending follow-up of a late refund once: ends access when the copy was taken back, and tells the admins. */
async function lateRefundFollowUp(env: Env, item: Item, p: SaleRow): Promise<void> {
  if (item !== 'game') return;
  const pending = (await env.DB.prepare("SELECT k FROM rate_limits WHERE k > ?1 AND k < ?1 || '~' AND n = 1").bind(lateKey(p.id)).all<{ k: string }>()).results;
  for (const { k } of pending) {
    const claimed = await env.DB.prepare('UPDATE rate_limits SET n = 0 WHERE k = ? AND n = 1').bind(k).run();
    if (!claimed.meta.changes) continue;
    const tok = k.slice(lateKey(p.id).length);
    const sale = await env.DB.prepare('SELECT * FROM purchases WHERE id = ?').bind(p.id).first<SaleRow>();
    if (!sale) continue;
    const disputed = disputedCents(sale);
    const copy = await env.DB.prepare("SELECT id, status, refund_token FROM purchases WHERE provider = 'chargeback_kept' AND provider_ref = ?").bind(`kept:${p.id}`)
      .first<{ id: string; status: string; refund_token: string | null }>();
    const taken = !!copy && copy.status === 'refunded' && copy.refund_token === tok;
    if (taken) await endAccess(env, sale, now());
    if (!taken && copy?.status !== 'paid') continue;
    await moneyAlertMail(env, 'a refund landed after a partial chargeback was lost', [
      `Sale ${sale.id} (${sale.payment_intent}): a refund recorded after dispute ${sale.dispute_ref || ''} was lost brings the refunded total to ${sale.refunded_cents || 0} of ${sale.price_cents} cents${disputed != null ? `, with ${disputed} taken back by the chargeback` : ''}.`,
      taken ? 'The buyer now has the whole price back, so their no-charge copy was taken back and access ended.'
        : `The buyer still keeps the game as a no-charge copy (purchase ${copy!.id}). Decide again whether they keep it: Take back on that purchase in Admin > purchases.`,
    ]).catch(() => 0);
  }
}

/**
 * A refund of a sale whose partial chargeback was lost failed after it had succeeded (review 2026-12-19 B7): the buyer
 * again has back only part of the price. If that refund had taken their no-charge copy back (lateRefundStmts), the copy is
 * given back, as the partial loss decided; the admins are told.
 */
async function refundBackAfterLoss(env: Env, item: Item, p: SaleRow, refunded: number): Promise<void> {
  if (item !== 'game') return;
  const disputed = disputedCents(p);
  if (disputed == null || refunded + disputed >= p.price_cents) return;
  const back = await env.DB.prepare(`UPDATE purchases SET status = 'paid', refunded_at = NULL WHERE provider = 'chargeback_kept' AND provider_ref = ? AND status = 'refunded'
      AND NOT EXISTS (SELECT 1 FROM purchases o WHERE o.user_id = purchases.user_id AND o.project_id = purchases.project_id AND o.status = 'paid')`).bind(`kept:${p.id}`).run();
  if (!back.meta.changes) return;
  await moneyAlertMail(env, 'a refund failed after a partial chargeback was lost', [
    `Sale ${p.id} (${p.payment_intent}): a refund made after dispute ${p.dispute_ref || ''} was lost failed, so the refunded total is back to ${refunded} of ${p.price_cents} cents, with ${disputed} taken back by the chargeback.`,
    'The buyer\'s no-charge copy, taken back when the refund succeeded, was given back. Check the sale against Stripe and decide again whether they keep it: Take back on that purchase in Admin > purchases.',
  ]).catch(() => 0);
}

// ----- who owns what, who may sell -----------------------------------------------------------------------------------------
/**
 * Closes a play session that was started on a purchase refunded or disputed while it was starting (2026-12-09 review):
 * POST /play checks ownership, a refund then ends the open sessions, and only then is the new session written, so the
 * refund missed it. Called after the session is written: when the game is no longer owned, the session is marked
 * revoked like the refund's own sessions and true comes back (the start is then refused).
 */
export async function revokeIfUnowned(env: Env, userId: string, projectId: string, sessionId: string): Promise<boolean> {
  if (await owns(env, userId, projectId)) return false;
  await env.DB.prepare("UPDATE plays SET login_id = 'revoked' WHERE id = ? AND user_id = ?").bind(sessionId, userId).run();
  if (env.PLAY_CLOCK) await import('./clock-do').then(({ playClock }) => playClock(env, userId).recheck(projectId)).catch(() => {});
  return true;
}

export async function owns(env: Env, userId: string, projectId: string): Promise<boolean> {
  return !!(await env.DB.prepare("SELECT 1 FROM purchases WHERE user_id = ? AND project_id = ? AND status = 'paid'").bind(userId, projectId).first());
}

/** Whether this player bought this game's build skill (and still has it: not refunded or disputed). */
export async function ownsSkill(env: Env, userId: string, projectId: string): Promise<boolean> {
  return !!(await env.DB.prepare("SELECT 1 FROM skill_purchases WHERE user_id = ? AND project_id = ? AND status = 'paid'").bind(userId, projectId).first());
}

/**
 * What stops a creator selling (a priced game or build skill), or null when nothing does:
 * - a suspended or inactive account (users.status != 'active');
 * - an L4 risk finding (risk_cases.finding_level >= 4: sanctions, minors);
 * - a restricted risk case (level 3, or a reviewer's pause): new sales wait until a person has looked;
 * - no selling account that can take payments: buyers pay the creator there, so there is nowhere to pay without one.
 */
export async function sellerBlock(env: Env, ownerId: string): Promise<AppError | null> {
  const r = await env.DB.prepare(`SELECT u.status, u.stripe_account, u.stripe_charges_enabled, rc.finding_level, rc.manual_level, rc.level
    FROM users u LEFT JOIN risk_cases rc ON rc.creator_id = u.id WHERE u.id = ?`).bind(ownerId)
    .first<{ status: string | null; stripe_account: string | null; stripe_charges_enabled: number; finding_level: number | null; manual_level: number | null; level: number | null }>();
  if (!r || r.status !== 'active') return new AppError(403, 'This account is suspended, so its games and build skills cannot be sold.', 'account_suspended');
  if ((r.finding_level ?? 0) >= 4) return new AppError(409, 'Your games and build skills cannot be sold on this platform. Contact the platform if you think this is wrong.', 'seller_barred');
  if (effectiveLevel(await getSettings(env), r) >= 3) return new AppError(409, 'New sales are paused on this account while we review it. Your Sales page says what to do.', 'selling_paused');
  if (!r.stripe_account || !r.stripe_charges_enabled) return new AppError(409, 'Set up your selling account first: buyers pay you there.', 'seller_setup_required');
  return null;
}

/** Whether a creator can set a price on a game or a build skill: see sellerBlock. Free games and free build skills need none. */
export async function requireSeller(env: Env, ownerId: string): Promise<void> {
  const e = await sellerBlock(env, ownerId);
  if (e) throw e;
}

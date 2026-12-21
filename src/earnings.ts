// Creator sales (payments v7.3, docs/payments-gbp.md). Horylo LLC sells every game, gift and build skill on its own Stripe
// account, in GBP, and owes the creator their share of each sale: the discounted, pre-tax GBP price less one platform
// commission locked on the order (15% standard, 8% for an Open Implementation game; src/money.ts). The commission covers
// the Stripe and Wise fees Horylo pays, so no fee is ever taken from the creator's share, now or later. A purchase row
// records what was sold, to whom, the platform's part (fee_cents), the creator's part (net_cents), the tax (tax_cents),
// the locked rate (commission_bps, fee_policy) and what Stripe actually charged the buyer (presentment_*). Amounts are
// minor units of the row's currency: GBP pence for every sale since v7.3.
import { AppError, type Env } from './env';
import { getSettings, type Settings } from './settings';
import { CURRENCY, FEE_POLICY, chargeTotals, commissionBps, refundShare, split, type CommissionSettings } from './money';
import { now } from './util';
import { moneyAlertMail } from './mail';
import { enqueueRisk, flagSale, recordAccountCard } from './risk';
import { verifiedSeconds } from './play-clock';
import { buildDisputeEvidencePack } from './ai-triage';

type FeeSettings = Pick<Settings, 'platform_fee_percent' | 'platform_fee_open_percent'>;

/** The platform's commission on a game or gift sale, in percent: the lower Open Implementation rate when the game shares
 *  its build skill for free. The order locks the rate in force when it is placed. */
export function cutPercent(s: FeeSettings, open: boolean): number {
  return open ? s.platform_fee_open_percent : s.platform_fee_percent;
}

/** A game (or gift) sale's split of a GBP split base: the platform's commission and the creator's earnings. */
export function splitSale(basePence: number, s: FeeSettings, open = false): { fee: number; net: number; cut: number; cut_percent: number; bps: number } {
  const bps = commissionBps({ ...s, skill_fee_percent: 0 }, 'game', open), { platform, creator } = split(basePence, bps);
  return { fee: platform, net: creator, cut: platform, cut_percent: bps / 100, bps };
}

/** Whether a game's sales get the lower commission: its build skill is shared, and shared for free. */
export const freeSkillShared = (p: { open_implementation?: number | boolean | null; skill_price_cents?: number | null }) => !!p.open_implementation && !(Number(p.skill_price_cents) > 0);

/** A paid build skill sale: the standard commission (admin setting skill_fee_percent, 15% by default). */
export function splitSkillSale(basePence: number, s: Pick<Settings, 'skill_fee_percent'>): { fee: number; net: number; cut: number; cut_percent: number; bps: number } {
  const bps = commissionBps({ platform_fee_percent: 0, platform_fee_open_percent: 0, ...s }, 'skill'), { platform, creator } = split(basePence, bps);
  return { fee: platform, net: creator, cut: platform, cut_percent: bps / 100, bps };
}

export type Item = 'game' | 'skill';

/** Two-letter uppercase ISO 3166-1 alpha-2 country code (e.g. 'US', 'GB'), or null when absent or invalid. */
export function normalizeCountry(v: unknown): string | null {
  const c = String(v ?? '').trim().toUpperCase();
  return /^[A-Z]{2}$/.test(c) ? c : null;
}

/** Admin helper (Queue #6): assembles a fact-grounded dispute evidence draft from verified D1 records. */
export function disputeEvidencePack(env: Env, item: Item, purchaseId: string) {
  return buildDisputeEvidencePack(env, item, purchaseId);
}
const ITEM = {
  game: { table: 'purchases', counter: 'sales', kind: 'sale', note: 'Sale of' },
  skill: { table: 'skill_purchases', counter: 'skill_sales', kind: 'skill_sale', note: 'Skill sale of' },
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

/** SQL: the ledger rows that make up the creator's remaining share of one sale. */
const SHARE_KINDS = "'sale', 'skill_sale', 'partial_refund'";

/** How long a sale's earnings wait before the creator can ask for them: the review period from confirmed payment (admin
 *  setting earnings_hold_days, 14 by default), and never less than the window in which the buyer can still refund it. */
export function holdMs(s: Pick<Settings, 'earnings_hold_days' | 'refund_window_hours'>): number {
  return Math.max(Math.max(0, s.earnings_hold_days || 0) * 86400000, Math.max(0, s.refund_window_hours || 0) * 3600000);
}

// ----- the platform's books ---------------------------------------------------------------------------------------------
export type JournalLine = [account: string, amount: number];
/** Statements for one balanced journal entry. Lines on the same account are merged; empty lines dropped. Posted once:
 *  the entry key (ref:kind) is unique per account, so a replay inserts nothing. `guard` is SQL that must hold for the
 *  lines to be written (the change they belong to happened in this batch). */
export function journal(env: Env, ref: string, kind: string, lines: JournalLine[], o: { evidence?: string | null; currency?: string; guard?: { sql: string; args: unknown[] }; at?: number } = {}) {
  const merged = new Map<string, number>();
  for (const [a, v] of lines) merged.set(a, (merged.get(a) || 0) + Math.round(v));
  const rows = [...merged].filter(([, v]) => v !== 0);
  const sum = rows.reduce((a, [, v]) => a + v, 0);
  if (sum !== 0) throw new Error(`unbalanced journal entry ${ref}:${kind} (${sum})`);
  const t = o.at ?? now(), g = o.guard;
  return rows.map(([account, amount]) => env.DB.prepare(`INSERT OR IGNORE INTO finance_journal (entry, ref, kind, account, amount, currency, evidence, created_at) SELECT ?, ?, ?, ?, ?, ?, ?, ?${g ? ` WHERE ${g.sql}` : ''}`)
    .bind(`${ref}:${kind}`, ref, kind, account, amount, o.currency || CURRENCY, o.evidence ?? null, t, ...(g ? g.args : [])));
}

export interface Sale {
  userId: string; projectId: string; ownerId: string; title: string;
  /** what the buyer was charged in the order's currency, tax included (Stripe's amount_total) */
  priceCents: number;
  /** transaction tax in that amount, outside the split base */
  taxCents?: number;
  /** a discount HearthCade funds (v7.3 §5): the buyer pays less, the split base keeps it, the platform records the subsidy */
  subsidyPence?: number;
  /** the order's currency; anything but GBP is kept as a record only (no creator share is posted for it) */
  currency?: string;
  /** the commission locked on the order, in basis points; when absent it is worked out now from the settings */
  commissionBps?: number;
  feePolicy?: string;
  orderId?: string | null;
  openImplementation?: boolean;
  provider: 'stripe' | 'admin';
  providerRef: string;
  paymentIntent?: string | null;
  item?: Item;
  giftedBy?: string | null;
  /** what Stripe actually charged the buyer (Adaptive Pricing): evidence only */
  presentment?: { currency: string; amount: number } | null;
  /** buyer billing country (ISO 3166-1 alpha-2, from Stripe customer_details.address.country) for tax sourcing */
  buyerCountry?: string | null;
  /** the paid amount differs from the stored order (v7.5 §4): the sale is recorded and its earnings held for an admin */
  amountMismatch?: string | null;
}

/** Records a paid purchase and credits the creator's GBP share to their ledger, held for the review period (src/payouts.ts
 *  pays it out). Idempotent on providerRef: returns false if it already existed. */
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

export async function recordPurchase(env: Env, s: Settings, a: Sale): Promise<boolean> {
  const it = ITEM[a.item || 'game'];
  const known = await env.DB.prepare(`SELECT id, risk_hold FROM ${it.table} WHERE provider_ref = ?`).bind(a.providerRef).first<{ id: string; risk_hold: string | null }>();
  if (known) {
    // recorded before, but its risk check never finished (audit R14/E06): a retry of the payment finishes it
    if (known.risk_hold === RISK_PENDING) await saleRisk(env, s, a.item || 'game', known.id);
    return false;
  }
  if (a.giftedBy && a.item !== 'skill') {
    const reason = await giftDeliveryIneligible(env, a.giftedBy, a.userId, a.projectId);
    if (reason) throw new AppError(409, 'This gift could not be delivered.', 'gift_delivery_ineligible');
  }
  const ordPromo = a.orderId
    ? await env.DB.prepare(
        `SELECT o.promo_id, pr.kind AS promo_kind, o.discount, o.open_implementation, o.kind AS order_kind, o.created_at, o.platform_subsidy_pence
         FROM orders o LEFT JOIN project_promos pr ON pr.id = o.promo_id WHERE o.id = ?`,
      ).bind(a.orderId).first<{ promo_id: string | null; promo_kind: string | null; discount: string | null; open_implementation: number | null; order_kind: string | null; created_at: number | null; platform_subsidy_pence: number | null }>()
    : null;
  const currency = String(a.currency || CURRENCY).toLowerCase(), gbp = currency === CURRENCY;
  const price = Math.max(0, Math.round(a.priceCents)), tax = Math.max(0, Math.min(price, Math.round(a.taxCents || 0)));
  const subsidy = gbp ? Math.max(0, Math.round(a.subsidyPence ?? ordPromo?.platform_subsidy_pence ?? 0)) : 0, base = price - tax + subsidy;
  const bps = a.commissionBps ?? commissionBps(s as CommissionSettings, a.item === 'skill' ? 'skill' : a.giftedBy ? 'gift' : 'game', !!a.openImplementation);
  // a record in another currency (a Checkout opened before the switch to GBP) keeps its money as evidence; its creator
  // share is settled by hand under the cutover plan, never relabelled as pence
  const { platform, creator } = gbp ? split(base, bps) : { platform: base, creator: 0 };
  const t = now(), id = (a.item === 'skill' ? 'spur_' : 'pur_') + crypto.randomUUID().replace(/-/g, '').slice(0, 20), until = t + holdMs(s);
  let promoSpend = 0, nextDiscount: string | null = ordPromo?.discount ?? null;
  if (gbp && a.orderId && ordPromo?.promo_id) {
    let disc: Record<string, unknown> = {};
    try { const parsed = JSON.parse(ordPromo.discount || '{}'); if (parsed && typeof parsed === 'object') disc = parsed; } catch { /* ignore */ }
    if (ordPromo.promo_kind === 'subsidy_pool') {
      promoSpend = subsidy;
      nextDiscount = JSON.stringify({ ...disc, promo_spend_pence: promoSpend });
    } else if (ordPromo.promo_kind === 'commission_bps') {
      const saleKind = (ordPromo.order_kind === 'skill' ? 'skill' : ordPromo.order_kind === 'gift' ? 'gift' : a.item === 'skill' ? 'skill' : a.giftedBy ? 'gift' : 'game') as 'game' | 'gift' | 'skill';
      const openImpl = ordPromo.open_implementation != null ? !!ordPromo.open_implementation : !!a.openImplementation;
      const baseBps = typeof disc.base_bps === 'number' && Number.isFinite(disc.base_bps)
        ? Math.round(disc.base_bps)
        : commissionBps(s as CommissionSettings, saleKind, openImpl, ordPromo.created_at ?? t);
      promoSpend = Math.max(0, split(base, baseBps).platform - platform);
      nextDiscount = JSON.stringify({ ...disc, base_bps: baseBps, promo_spend_pence: promoSpend });
    }
  }
  const buyerCountry = normalizeCountry(a.buyerCountry);
  const note = `${a.giftedBy && a.item !== 'skill' ? 'Gift sale of' : it.note} ${a.title}`.slice(0, 200);
  const cols = 'id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, processing_cents, provider, provider_ref, payment_intent, status, created_at, currency, order_id, commission_bps, fee_policy, tax_cents, presentment_currency, presentment_amount, buyer_country';
  const vals = [id, a.userId, a.projectId, a.ownerId, price, platform, creator, null, a.provider, a.providerRef, a.paymentIntent || null, 'paid', t, currency, a.orderId || null, bps, gbp ? (a.feePolicy || FEE_POLICY) : 'legacy', tax, a.presentment?.currency?.toLowerCase() || null, a.presentment?.amount ?? null, buyerCountry];
  const ev = [a.paymentIntent, a.presentment ? `presentment ${a.presentment.amount} ${a.presentment.currency}` : null].filter(Boolean).join(' ') || null;
  const hold = a.amountMismatch || (gbp && creator > 0 ? RISK_PENDING : null);
  try { await env.DB.batch([
    // a gift (a game only) is the recipient's purchase, with the friend who paid in gifted_by
    a.giftedBy && a.item !== 'skill'
      ? env.DB.prepare(`INSERT INTO purchases (${cols}, gifted_by) VALUES (${vals.map(() => '?').join(', ')}, ?)`).bind(...vals, a.giftedBy)
      : env.DB.prepare(`INSERT INTO ${it.table} (${cols}) VALUES (${vals.map(() => '?').join(', ')})`).bind(...vals),
    ...(gbp && creator > 0 ? [env.DB.prepare('INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key, buyer_country) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(a.ownerId, it.kind, creator, id, note, until, t, CURRENCY, `${it.kind}:${id}`, buyerCountry)] : []),
    ...(gbp && price > 0 ? journal(env, id, 'sale', [['stripe_clearing', price], ['platform_subsidy', subsidy], ['creator_payable', -creator], ['platform_commission', -platform], ['tax_payable', -tax]], { evidence: ev, at: t }) : []),
    env.DB.prepare(`UPDATE projects SET ${it.counter} = ${it.counter} + 1 WHERE id = ?`).bind(a.projectId),
    // the order keeps what the sale actually was (review v1 P2-02): the tax Stripe charged moves the split, so the
    // commission and creator share quoted when it opened are replaced by the ones booked
    ...(a.orderId ? [gbp
      ? (ordPromo?.promo_id
        ? env.DB.prepare("UPDATE orders SET status = 'paid', paid_at = ?, tax_pence = ?, platform_pence = ?, creator_pence = ?, discount = ?, buyer_country = COALESCE(?, buyer_country) WHERE id = ? AND status = 'open'").bind(t, tax, platform, creator, nextDiscount, buyerCountry, a.orderId)
        : env.DB.prepare("UPDATE orders SET status = 'paid', paid_at = ?, tax_pence = ?, platform_pence = ?, creator_pence = ?, buyer_country = COALESCE(?, buyer_country) WHERE id = ? AND status = 'open'").bind(t, tax, platform, creator, buyerCountry, a.orderId))
      : env.DB.prepare("UPDATE orders SET status = 'paid', paid_at = ?, buyer_country = COALESCE(?, buyer_country) WHERE id = ? AND status = 'open'").bind(t, buyerCountry, a.orderId)] : []),
    // commit actual post-tax promo spend and release the checkout hold in the same atomic transaction (no spent<=cap CHECK)
    ...(gbp && a.orderId && ordPromo?.promo_id ? [
      ...(promoSpend > 0 ? [env.DB.prepare('UPDATE project_promos SET spent_pence = spent_pence + ? WHERE id = ?').bind(promoSpend, ordPromo.promo_id)] : []),
      env.DB.prepare('DELETE FROM promo_holds WHERE order_id = ?').bind(a.orderId),
    ] : []),
    // Held in the same transaction as the sale (audit R14/E06): an amount that differs from the order is held for an
    // admin, and every other sale with a creator share waits until its risk check has run, so a check that fails half
    // way never leaves the earnings payable unchecked.
    ...(hold ? [env.DB.prepare(`UPDATE ${it.table} SET risk_hold = ? WHERE id = ?`).bind(hold.slice(0, 300), id),
      env.DB.prepare('UPDATE creator_ledger SET evidence_hold = 1 WHERE ref = ? AND kind = ? AND amount_cents > 0').bind(id, it.kind)] : []),
  ]); } catch (e) {
    // The same payment recorded at the same moment by the webhook and the return page (audit R03/E02): the batch is one
    // transaction, so the loser wrote nothing. It is the same sale, not an error.
    if (/UNIQUE/i.test(String((e as Error).message)) && await env.DB.prepare(`SELECT 1 FROM ${it.table} WHERE provider_ref = ?`).bind(a.providerRef).first()) return false;
    throw e;
  }
  if (a.amountMismatch) {
    console.warn('sale earnings held', a.item || 'game', id, a.amountMismatch);
    await moneyAlertMail(env, 'a checkout was paid at another amount than its order', [`Sale ${id} (${a.paymentIntent || a.providerRef}): ${a.amountMismatch}.`, 'The buyer has the item; the sale\'s earnings are held until an admin releases them.']).catch(() => 0);
  }
  // a Checkout opened before the switch to GBP and paid after it (daily payment check): the creator is owed a share that
  // is settled by hand under the cutover plan, so the admins are told at once rather than the sale passing unnoticed
  if (!gbp && a.provider === 'stripe' && price > 0)
    await moneyAlertMail(env, 'a sale in another currency than GBP was paid', [`Sale ${id} (${a.paymentIntent || a.providerRef}): ${price} ${currency.toUpperCase()} minor units for ${a.title}, owner ${a.ownerId}.`, 'No creator share was credited: settle it by hand under the GBP cutover plan.']).catch(() => 0);
  if (gbp && creator > 0) await saleRisk(env, s, a.item || 'game', id);
  return true;
}

/**
 * Every scheduled run: sales whose risk check failed (an outage) are checked again, a few at a time (daily payment check,
 * low item). Before, only a new delivery of the payment ran it again, and a payment already recorded is not delivered
 * again, so such a sale could stay held for good. Returns how many were checked.
 */
export async function retrySaleRisk(env: Env, max = 10): Promise<number> {
  const s = await getSettings(env), before = now() - 10 * 60_000;
  let n = 0;
  for (const item of ['game', 'skill'] as Item[]) {
    const rows = (await env.DB.prepare(`SELECT id FROM ${ITEM[item].table} WHERE risk_hold = ? AND created_at < ? ORDER BY created_at LIMIT ?`).bind(RISK_PENDING, before, max - n).all<{ id: string }>()).results;
    for (const r of rows) { await saleRisk(env, s, item, r.id); n++; }
    if (n >= max) break;
  }
  return n;
}

/** What a sale's risk_hold says while its risk check has not finished. */
export const RISK_PENDING = 'risk check pending';

/** Runs a new sale's risk check, then lets the sale's earnings count unless the check held it. A check that fails leaves
 *  the sale held as pending (shown to admins with the other held sales); retrySaleRisk runs it again on schedule. */
async function saleRisk(env: Env, s: Settings, item: Item, id: string): Promise<void> {
  const it = ITEM[item];
  try { await riskCheck(env, s, item, id); }
  catch (e) { console.error('sale risk check failed, the sale stays held', id, (e as Error).message); return; }
  await env.DB.batch([
    env.DB.prepare(`UPDATE ${it.table} SET risk_hold = NULL WHERE id = ? AND risk_hold = ?`).bind(id, RISK_PENDING),
    env.DB.prepare(`UPDATE creator_ledger SET evidence_hold = 0 WHERE ref = ? AND kind = ? AND evidence_hold = 1 AND NOT EXISTS (SELECT 1 FROM ${it.table} WHERE id = ? AND ((risk_hold IS NOT NULL AND risk_hold NOT LIKE 'resolved:%') OR (settlement_issue IS NOT NULL AND settlement_issue NOT LIKE 'resolved:%')))`).bind(id, it.kind, id),
  ]);
}

/**
 * Stripe's processing fee on a sale became known: it is the platform's expense, covered by the commission, and is kept on
 * the sale (processing_cents) and in the books. It never changes the creator's share. Idempotent.
 */
export async function setProcessingFee(env: Env, item: Item, purchaseId: string, processingCents: number, evidence?: string | null): Promise<boolean> {
  const it = ITEM[item], fee = Math.max(0, Math.round(processingCents)), t = now();
  const [upd] = await env.DB.batch([
    env.DB.prepare(`UPDATE ${it.table} SET processing_cents = ? WHERE id = ? AND processing_cents IS NULL AND currency = ?`).bind(fee, purchaseId, CURRENCY),
    ...journal(env, purchaseId, 'stripe_fee', [['provider_expense', fee], ['stripe_clearing', -fee]], { evidence, at: t }),
  ]);
  return !!upd.meta.changes;
}

type SaleRow = { id: string; user_id: string; owner_id: string; project_id: string; price_cents: number; fee_cents: number; net_cents: number; tax_cents: number; refunded_cents: number; currency: string; status: string; order_id?: string | null; commission_bps?: number | null; presentment_currency?: string | null; presentment_amount?: number | null; provider?: string | null; buyer_country?: string | null };

/** What a cumulative refund of `refunded` (of the order's own amount) takes back from each side of the original split. */
function refundParts(p: SaleRow, refunded: number, promoSaved = 0) {
  const charged = p.price_cents, r = Math.min(charged, Math.max(0, refunded));
  // Cumulative and deterministic (v7.3 §5): the creator's part and the tax are rounded down in proportion, a
  // HearthCade-funded discount (the shares add up to more than the buyer paid) is given back in proportion too, and the
  // platform's commission takes the rounding, so a complete refund reverses exactly the original entries.
  const creator = refundShare(p.net_cents, charged, r, 0), tax = refundShare(p.tax_cents || 0, charged, r, 0);
  const subsidy = refundShare(Math.max(0, p.net_cents + p.fee_cents + (p.tax_cents || 0) - p.price_cents), charged, r, 0);
  const saved = refundShare(Math.max(0, promoSaved), charged, r, 0);
  return { refunded: r, creator, tax, subsidy, saved, platform: r - creator - tax + subsidy };
}

type SalePromo = { promoId: string; kind: 'subsidy_pool' | 'commission_bps'; savedTotal: number };

async function loadSalePromo(env: Env, p: SaleRow): Promise<SalePromo | null> {
  if (!p.order_id || p.currency !== CURRENCY) return null;
  const row = await env.DB.prepare(
    `SELECT o.promo_id, pr.kind, o.discount, o.open_implementation, o.kind AS order_kind, o.created_at
     FROM orders o JOIN project_promos pr ON pr.id = o.promo_id WHERE o.id = ? AND o.promo_id IS NOT NULL`,
  ).bind(p.order_id).first<{ promo_id: string; kind: string; discount: string | null; open_implementation: number | null; order_kind: string | null; created_at: number | null }>();
  if (!row || (row.kind !== 'subsidy_pool' && row.kind !== 'commission_bps')) return null;
  if (row.kind === 'subsidy_pool') return { promoId: row.promo_id, kind: 'subsidy_pool', savedTotal: 0 };
  let disc: Record<string, unknown> = {};
  try { const parsed = JSON.parse(row.discount || '{}'); if (parsed && typeof parsed === 'object') disc = parsed; } catch { /* ignore */ }
  if (typeof disc.promo_spend_pence === 'number' && Number.isFinite(disc.promo_spend_pence) && disc.promo_spend_pence >= 0) {
    return { promoId: row.promo_id, kind: 'commission_bps', savedTotal: Math.round(disc.promo_spend_pence) };
  }
  const base = Math.max(0, p.net_cents + p.fee_cents);
  let baseBps: number;
  if (typeof disc.base_bps === 'number' && Number.isFinite(disc.base_bps)) {
    baseBps = Math.round(disc.base_bps);
  } else {
    const st = await getSettings(env);
    const saleKind = (row.order_kind === 'skill' ? 'skill' : row.order_kind === 'gift' ? 'gift' : 'game') as 'game' | 'gift' | 'skill';
    baseBps = commissionBps(st as CommissionSettings, saleKind, !!row.open_implementation, row.created_at ?? now());
  }
  return { promoId: row.promo_id, kind: 'commission_bps', savedTotal: Math.max(0, split(base, baseBps).platform - p.fee_cents) };
}

function promoDelta(promo: SalePromo | null, from: { subsidy: number; saved: number }, to: { subsidy: number; saved: number }): number {
  if (!promo) return 0;
  return promo.kind === 'subsidy_pool' ? to.subsidy - from.subsidy : to.saved - from.saved;
}

/** Guarded update to project_promos.spent_pence: positive delta rolls back spend on refund (clamped >= 0), negative
 *  delta restores spend on failed-refund restoration cleanly (no spent_pence <= cap_pence CHECK constraint). */
function promoRollbackStmt(env: Env, promo: SalePromo | null, delta: number, guard: { sql: string; args: unknown[] }) {
  if (!promo || delta === 0) return [];
  return [env.DB.prepare(`UPDATE project_promos SET spent_pence = MAX(0, spent_pence - ?) WHERE id = ? AND ${guard.sql}`).bind(delta, promo.promoId, ...guard.args)];
}

/** Reverses a purchase (a game or a build skill) after a refund succeeded in full: access goes and what remains of both
 *  shares of the original split is taken back. */
export async function refundPurchase(env: Env, where: { paymentIntent?: string; id?: string }): Promise<boolean> {
  const done = await reversePurchase(env, 'game', where, 'refunded') || await reversePurchase(env, 'skill', where, 'refunded');
  if (done) await enqueueRisk(env, await ownerOfSale(env, where), 'refund');
  return done;
}

async function ownerOfSale(env: Env, where: { paymentIntent?: string; id?: string }): Promise<string | null> {
  const col = where.id ? 'id' : 'payment_intent';
  return (await env.DB.prepare(`SELECT owner_id FROM purchases WHERE ${col} = ?1 UNION ALL SELECT owner_id FROM skill_purchases WHERE ${col} = ?1 LIMIT 1`).bind(where.id || where.paymentIntent).first<{ owner_id: string }>())?.owner_id || null;
}

/** A buyer disputed the charge: access goes and the sale's shares are taken back until the dispute is decided. The
 *  dispute fee is the platform's expense (/legal/creators §7). */
export async function disputePurchase(env: Env, paymentIntent: string, disputeId?: string): Promise<boolean> {
  return await reversePurchase(env, 'game', { paymentIntent }, 'disputed', disputeId) || reversePurchase(env, 'skill', { paymentIntent }, 'disputed', disputeId);
}

async function reversePurchase(env: Env, item: Item, where: { paymentIntent?: string; id?: string }, status: 'refunded' | 'disputed', disputeId?: string): Promise<boolean> {
  // The change is guarded on the refunded total it was worked out from (external review 2026-12-13): a partial refund
  // committed between the read and the write would otherwise be reversed a second time in the books (a full refund
  // racing a 400p partial left stripe_clearing at -400). A guard that missed reads the sale again.
  for (let n = 0; n < 4; n++) {
    const r = await reverseOnce(env, item, where, status, disputeId);
    if (r !== 'retry') return r;
  }
  return false;
}

async function reverseOnce(env: Env, item: Item, where: { paymentIntent?: string; id?: string }, status: 'refunded' | 'disputed', disputeId?: string): Promise<boolean | 'retry'> {
  const it = ITEM[item], kind = status === 'refunded' ? 'refund' : 'dispute';
  // A sale with a dispute open is not disputed again until that dispute is decided (a second dispute is reported to an
  // admin by applyDispute). A full refund can still succeed while an inquiry is open (Stripe: an inquiry stays refundable
  // and a full refund can resolve it), and that refund ends the sale: see refundDisputed.
  const p = await env.DB.prepare(`SELECT * FROM ${it.table} WHERE ${where.id ? 'id = ?' : 'payment_intent = ?'} AND ${status === 'refunded' ? "status IN ('paid', 'won_duplicate')" : "status = 'paid' AND dispute_open_at IS NULL"}`).bind(where.id || where.paymentIntent).first<SaleRow & { dispute_open_at: number | null }>();
  if (!p) return false;
  if (status === 'refunded' && p.dispute_open_at) return refundDisputed(env, item, p);
  const disputed = status === 'disputed', wonDup = p.status === 'won_duplicate';
  const t = now(), tok = crypto.randomUUID(), guard = { sql: `EXISTS (SELECT 1 FROM ${it.table} WHERE id = ? AND refund_token = ?)`, args: [p.id, tok] };
  const gbp = p.currency === CURRENCY;
  const promo = !disputed ? await loadSalePromo(env, p) : null;
  // each event keys its own entries: a full refund happens once per sale, each Stripe dispute once (a sale can be
  // disputed again after a won dispute, and that second dispute takes the shares back again)
  const dref = status === 'disputed' ? String(disputeId || `${p.id}.${tok}`).slice(0, 80) : null;
  const ev = dref ? `dispute:${dref}` : `refund:${tok}`;
  // what is left of each share after earlier partial refunds; a dispute does not change refunded_cents
  const before = refundParts(p, p.refunded_cents || 0, promo?.savedTotal || 0);
  const full = refundParts(p, p.price_cents, promo?.savedTotal || 0);
  const rest = { creator: full.creator - before.creator, platform: full.platform - before.platform, tax: full.tax - before.tax, subsidy: full.subsidy - before.subsidy, gross: p.price_cents - before.refunded };
  const dPromo = promoDelta(promo, before, full);
  // One transaction, guarded on the purchase still being paid: a webhook and an admin refunding at once count it once.
  // A dispute (v7.5 §6) keeps the sale 'paid' and the buyer's access while it is open; its earnings are taken back (held)
  // until it is decided: lost ends access (disputeLost), won gives the earnings back once (disputeWon).
  const [upd] = await env.DB.batch([
    disputed
      ? env.DB.prepare(`UPDATE ${it.table} SET dispute_open_at = ?, refund_token = ?, dispute_ref = ?, dispute_refunded_cents = refunded_cents WHERE id = ? AND status = 'paid' AND dispute_open_at IS NULL AND refunded_cents = ?`).bind(t, tok, dref, p.id, p.refunded_cents || 0)
      : env.DB.prepare(`UPDATE ${it.table} SET status = ?, refunded_at = ?, refund_token = ?, refunded_cents = price_cents WHERE id = ? AND status IN ('paid', 'won_duplicate') AND dispute_open_at IS NULL AND COALESCE(refunded_cents, 0) = ?`).bind(status, t, tok, p.id, p.refunded_cents || 0),
    // what is still credited for the sale is taken back, on the sale's own review period (or now, once it has passed);
    // once paid out, it is carried as an offset against future earnings (the balance goes below zero)
    // in the currency the share was credited in (daily payment check: a sale from before the GBP switch is never taken
    // back as pence); a share credited in more than one currency is left for an admin rather than summed across them
    env.DB.prepare(`INSERT OR IGNORE INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key, buyer_country)
        SELECT ?1, ?2, -SUM(amount_cents), ?3, ?4, MAX(MAX(available_at), ?5), ?5, COALESCE(MIN(currency), ?6), ?8, COALESCE(MIN(buyer_country), ?9) FROM creator_ledger WHERE ref = ?3
        HAVING SUM(amount_cents) > 0 AND COUNT(DISTINCT COALESCE(currency, ?6)) = 1 AND EXISTS (SELECT 1 FROM ${it.table} WHERE id = ?3 AND refund_token = ?7)`)
      .bind(p.owner_id, kind, p.id, status === 'refunded' ? 'Refunded sale' : 'Disputed sale (chargeback)', t, CURRENCY, tok, `${ev}:${p.id}`, normalizeCountry(p.buyer_country)),
    // a dispute only holds: the money it takes from Stripe's balance moves stripe_clearing when Stripe withdraws it
    // (disputeFunds), so the hold is booked against dispute_suspense (risk review v1, P0-02: an inquiry, which never
    // withdraws anything, and a £2 chargeback on a £10 sale took the whole £10 out of clearing)
    ...(gbp && rest.gross > 0 ? journal(env, p.id, ev, [['creator_payable', rest.creator], ['platform_commission', rest.platform], ['tax_payable', rest.tax], ['platform_subsidy', -rest.subsidy], [disputed ? 'dispute_suspense' : 'stripe_clearing', -(rest.creator + rest.platform + rest.tax - rest.subsidy)]], { guard, at: t }) : []),
    ...promoRollbackStmt(env, promo, dPromo, guard),
    // a chargeback's free copy never counted as a sale (the lost dispute already took the sale off): taking it back
    // leaves the count alone (review 2026-12-15)
    ...(disputed || wonDup || p.provider === 'chargeback_kept' ? [] : [env.DB.prepare(`UPDATE projects SET ${it.counter} = MAX(0, ${it.counter} - 1) WHERE id = ? AND EXISTS (SELECT 1 FROM ${it.table} WHERE id = ? AND refund_token = ?)`).bind(p.project_id, p.id, tok)]),
    ...(disputed || item !== 'game' ? [] : [endAccessStmt(env, p, t, tok)]),
    // an open refund request for this sale is settled by it: refunded (by the request, an admin or the Stripe Dashboard),
    // or closed when the buyer disputed the charge instead
    env.DB.prepare("UPDATE refund_requests SET status = ?, decided_at = COALESCE(decided_at, ?), decided_by = COALESCE(decided_by, 'payment') WHERE purchase_id = ? AND status IN ('pending', 'refunding') AND EXISTS (SELECT 1 FROM purchases WHERE id = ? AND refund_token = ?)")
      .bind(status === 'refunded' ? 'refunded' : 'closed', t, p.id, p.id, tok),
    env.DB.prepare(`UPDATE orders SET status = ? WHERE id = (SELECT order_id FROM ${it.table} WHERE id = ? AND refund_token = ?)`).bind(status, p.id, tok),
  ]);
  if (upd.meta.changes && !disputed && item === 'game') await endAccess(env, p, t);
  if (!upd.meta.changes) {
    // another change got there first: read again while the sale can still take this one
    const cur = await env.DB.prepare(`SELECT refunded_cents, status, dispute_open_at FROM ${it.table} WHERE id = ?`).bind(p.id).first<{ refunded_cents: number; status: string; dispute_open_at: number | null }>();
    if ((cur?.status === 'paid' || (status === 'refunded' && cur?.status === 'won_duplicate')) && ((cur.refunded_cents || 0) !== (p.refunded_cents || 0) || (status === 'refunded' && cur.dispute_open_at))) return 'retry';
  }
  return !!upd.meta.changes;
}

/**
 * A full refund succeeded while a dispute or inquiry was open on the sale (2026-12-12 review, S1). The dispute already
 * took back what was left of both shares, so nothing is taken back a second time: the sale ends as refunded, the dispute
 * hold becomes the refund's reversal, access ends, and a later close of the dispute in the seller's favour finds no paid
 * sale to give back (disputeWon acts only on a paid or dispute-lost sale).
 */
async function refundDisputed(env: Env, item: Item, p: SaleRow & { dispute_ref?: string | null; dispute_refunded_cents?: number | null }): Promise<boolean> {
  const it = ITEM[item], t = now(), tok = crypto.randomUUID();
  const guard = { sql: `EXISTS (SELECT 1 FROM ${it.table} WHERE id = ? AND refund_token = ?)`, args: [p.id, tok] };
  const promo = await loadSalePromo(env, p);
  const was = p.dispute_refunded_cents ?? (p.refunded_cents || 0);
  const dPromo = promoDelta(promo, refundParts(p, was, promo?.savedTotal || 0), refundParts(p, p.price_cents, promo?.savedTotal || 0));
  // what the dispute held in suspense (booked as dispute_suspense since P0-02) is what the refunds took from Stripe
  const susp = p.currency === CURRENCY && p.dispute_ref ? -((await env.DB.prepare("SELECT COALESCE(SUM(amount), 0) AS n FROM finance_journal WHERE entry = ? AND account = 'dispute_suspense'").bind(`${p.id}:dispute:${p.dispute_ref}`).first<{ n: number }>())?.n || 0) : 0;
  const [upd] = await env.DB.batch([
    env.DB.prepare(`UPDATE ${it.table} SET status = 'refunded', refunded_at = ?, refund_token = ?, refunded_cents = price_cents, dispute_open_at = NULL WHERE id = ? AND status = 'paid' AND dispute_open_at IS NOT NULL`).bind(t, tok, p.id),
    ...(susp > 0 ? journal(env, p.id, `dispute_refunded:${p.dispute_ref}:${tok}`, [['dispute_suspense', susp], ['stripe_clearing', -susp]], { guard, at: t }) : []),
    ...promoRollbackStmt(env, promo, dPromo, guard),
    ...(item === 'game' ? [endAccessStmt(env, p, t, tok)] : []),
    // anything still credited for the sale (there should be nothing) is taken back as for any full refund
    env.DB.prepare(`INSERT OR IGNORE INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key, buyer_country)
        SELECT ?1, 'refund', -SUM(amount_cents), ?2, 'Refunded sale', MAX(MAX(available_at), ?3), ?3, COALESCE(MIN(currency), ?4), ?6, COALESCE(MIN(buyer_country), ?7) FROM creator_ledger WHERE ref = ?2
        HAVING SUM(amount_cents) > 0 AND COUNT(DISTINCT COALESCE(currency, ?4)) = 1 AND EXISTS (SELECT 1 FROM ${it.table} WHERE id = ?2 AND refund_token = ?5)`)
      .bind(p.owner_id, p.id, t, CURRENCY, tok, `refund:${tok}:${p.id}`, normalizeCountry(p.buyer_country)),
    env.DB.prepare(`UPDATE projects SET ${it.counter} = MAX(0, ${it.counter} - 1) WHERE id = ? AND EXISTS (SELECT 1 FROM ${it.table} WHERE id = ? AND refund_token = ?)`).bind(p.project_id, p.id, tok),
    env.DB.prepare("UPDATE refund_requests SET status = 'refunded', decided_at = COALESCE(decided_at, ?), decided_by = COALESCE(decided_by, 'payment') WHERE purchase_id = ? AND status IN ('pending', 'refunding') AND EXISTS (SELECT 1 FROM purchases WHERE id = ? AND refund_token = ?)").bind(t, p.id, p.id, tok),
    env.DB.prepare(`UPDATE orders SET status = 'refunded' WHERE id = (SELECT order_id FROM ${it.table} WHERE id = ? AND refund_token = ?)`).bind(p.id, tok),
  ]);
  if (upd.meta.changes && item === 'game') await endAccess(env, p, t);
  return !!upd.meta.changes;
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

/**
 * A full refund that had succeeded failed afterwards (Stripe's refund moved to failed or canceled): the money stayed with
 * the platform, so the sale counts again. The refund's own entries are reversed once, the sale goes back to paid (with
 * any earlier partial refund still in force) and the buyer has the game again. Returns whether it was restored.
 */
export async function restoreRefund(env: Env, purchaseId: string): Promise<boolean> {
  for (const item of ['game', 'skill'] as Item[]) {
    const it = ITEM[item];
    const p = await env.DB.prepare(`SELECT * FROM ${it.table} WHERE id = ? AND status = 'refunded'`).bind(purchaseId).first<SaleRow & { refund_token: string | null; dispute_ref: string | null; dispute_refunded_cents: number | null }>();
    if (!p) continue;
    if (!p.refund_token) return false;
    // The buyer bought the item again after this refund (audit R03/E03): putting this sale back to paid would give them
    // two copies and break the one-paid-copy rule. Both payments now stay with the platform, so the second is a case
    // for an admin to settle (refund one, keep one copy), not something to decide here.
    const again = await env.DB.prepare(`SELECT id FROM ${it.table} WHERE user_id = ? AND project_id = ? AND status = 'paid' AND id != ?`).bind(p.user_id, p.project_id, p.id).first<{ id: string }>();
    if (again) {
      await moneyAlertMail(env, 'a failed refund met a later purchase of the same item', [`Sale ${p.id} was refunded, the buyer bought the item again (sale ${again.id}), and then the refund failed.`, 'Both payments stay with the platform and the buyer has one copy. Refund one of them and keep the other sale.']).catch(() => 0);
      return false;
    }
    const old = p.refund_token, tok = crypto.randomUUID(), t = now();
    const lines = (await env.DB.prepare('SELECT account, amount FROM finance_journal WHERE entry = ?').bind(`${p.id}:refund:${old}`).all<{ account: string; amount: number }>()).results;
    // the refunded total before the full refund: the latest partial change (a total can go down again, audit R14)
    let prior = (await env.DB.prepare("SELECT CAST(substr(kind, 16) AS INTEGER) AS n FROM finance_journal WHERE ref = ? AND kind LIKE 'partial_refund:%' ORDER BY created_at DESC, rowid DESC LIMIT 1").bind(p.id).first<{ n: number | null }>())?.n || 0;
    // A refund that had ended a disputed sale (refundDisputed) booked nothing of its own: the dispute's hold stood for it.
    // When it fails, the sale is paid again with that dispute open again, so the dispute's outcome decides it.
    const disputeHeld = !lines.length && !!p.dispute_ref && !!(await env.DB.prepare('SELECT 1 FROM finance_journal WHERE entry = ?').bind(`${p.id}:dispute:${p.dispute_ref}`).first())
      && !(await env.DB.prepare('SELECT 1 FROM finance_journal WHERE entry = ?').bind(`${p.id}:dispute_won:${p.dispute_ref}`).first());
    if (disputeHeld) prior = p.dispute_refunded_cents || 0;
    // that refund moved what the dispute held from suspense out of Stripe clearing: it failed, so the money is back in
    // Stripe (retest 2026-12-14: £25 was left in dispute_suspense with clearing at 0). Keyed on the refund's token;
    // entries from before the key are found by the dispute alone.
    const moved = disputeHeld ? (await env.DB.prepare('SELECT account, amount FROM finance_journal WHERE entry IN (?, ?)').bind(`${p.id}:dispute_refunded:${p.dispute_ref}:${old}`, `${p.id}:dispute_refunded:${p.dispute_ref}`).all<{ account: string; amount: number }>()).results : [];
    const promo = await loadSalePromo(env, p);
    const dPromo = promoDelta(promo, refundParts(p, p.price_cents, promo?.savedTotal || 0), refundParts(p, prior, promo?.savedTotal || 0));
    const guard = { sql: `EXISTS (SELECT 1 FROM ${it.table} WHERE id = ? AND refund_token = ?)`, args: [p.id, tok] };
    const [upd] = await env.DB.batch([
      env.DB.prepare(`UPDATE ${it.table} SET status = 'paid', refunded_at = NULL, refunded_cents = ?, refund_token = ?, dispute_open_at = ? WHERE id = ? AND status = 'refunded' AND refund_token = ?`).bind(prior, tok, disputeHeld ? t : null, p.id, old),
      env.DB.prepare(`INSERT OR IGNORE INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key, buyer_country)
          SELECT user_id, 'refund_failed', -amount_cents, ref, 'Refund failed, sale restored', MAX(available_at, ?1), ?1, currency, ?2, COALESCE(buyer_country, ?6) FROM creator_ledger WHERE event_key = ?3 AND EXISTS (SELECT 1 FROM ${it.table} WHERE id = ?4 AND refund_token = ?5)`)
        .bind(t, `refund_failed:${old}:${p.id}`, `refund:${old}:${p.id}`, p.id, tok, normalizeCountry(p.buyer_country)),
      ...journal(env, p.id, `refund_failed:${old}`, lines.map((l) => [l.account, -l.amount] as JournalLine), { guard, at: t }),
      ...(moved.length ? journal(env, p.id, `dispute_refund_failed:${old}`, moved.map((l) => [l.account, -l.amount] as JournalLine), { guard, at: t }) : []),
      ...promoRollbackStmt(env, promo, dPromo, guard),
      env.DB.prepare(`UPDATE projects SET ${it.counter} = ${it.counter} + 1 WHERE id = ? AND EXISTS (SELECT 1 FROM ${it.table} WHERE id = ? AND refund_token = ?)`).bind(p.project_id, p.id, tok),
      env.DB.prepare(`UPDATE orders SET status = ? WHERE id = (SELECT order_id FROM ${it.table} WHERE id = ? AND refund_token = ?)`).bind(disputeHeld ? 'disputed' : prior > 0 ? 'partially_refunded' : 'paid', p.id, tok),
    ]);
    return !!upd.meta.changes;
  }
  return false;
}

/**
 * A dispute was decided for the seller (won, an inquiry closed, a dispute prevented with no money taken, or a late win
 * after a loss): the sale counts again and the earnings the dispute took back come back once, less whatever was refunded
 * to the buyer while it was open (2026-12-12 review, S1, S2). Only the outcome of the dispute the sale holds acts. A sale
 * that ended as refunded while the dispute was open stays refunded.
 */
export async function disputeWon(env: Env, paymentIntent: string, disputeId?: string): Promise<boolean> {
  return await disputeWonOf(env, 'game', paymentIntent, disputeId) || disputeWonOf(env, 'skill', paymentIntent, disputeId);
}
/** The restore is guarded on the refunded total it was worked out from (risk review v1, P0-01): a partial refund that
 *  committed between the read and the write made the win give back the whole share (£21.25 of a £25 sale refunded £10).
 *  A guard that missed reads the sale again. */
async function disputeWonOf(env: Env, item: Item, paymentIntent: string, disputeId?: string): Promise<boolean> {
  for (let n = 0; n < 5; n++) {
    const r = await disputeWonOnce(env, item, paymentIntent, disputeId);
    if (r !== 'retry') return r;
  }
  return false;
}
async function disputeWonOnce(env: Env, item: Item, paymentIntent: string, disputeId?: string): Promise<boolean | 'retry'> {
  const it = ITEM[item];
  const p = await env.DB.prepare(`SELECT * FROM ${it.table} WHERE payment_intent = ? AND ((status = 'paid' AND dispute_open_at IS NOT NULL) OR status = 'dispute_lost') ORDER BY status = 'paid' DESC LIMIT 1`).bind(paymentIntent)
    .first<SaleRow & { dispute_ref: string | null; refund_token: string | null; dispute_refunded_cents: number | null }>();
  if (!p || !p.dispute_ref || (disputeId && disputeId !== p.dispute_ref)) return false;
  const late = p.status === 'dispute_lost';
  // A late win after the buyer bought the item again (review v1 P1-08, audit A-12): putting this sale back to paid broke
  // the one-paid-copy rule (a UNIQUE error, so the event failed for good and the creator never got the win back). The
  // money is restored as for any win; the sale stays apart as 'won_duplicate' (the buyer keeps the newer copy) and an
  // admin is told to refund one of the two payments.
  // (a no-charge copy kept after a partial chargeback is not a repurchase: it is retired when the sale comes back)
  const again = late ? await env.DB.prepare(`SELECT id FROM ${it.table} WHERE user_id = ? AND project_id = ? AND status = 'paid' AND id != ?${item === 'game' ? " AND NOT (provider = 'chargeback_kept' AND provider_ref = 'kept:' || ?4)" : ''}`).bind(p.user_id, p.project_id, p.id, ...(item === 'game' ? [p.id] : [])).first<{ id: string }>() : null;
  const t = now(), tok = crypto.randomUUID(), dref = p.dispute_ref;
  // a late win also undoes what the loss booked (the part of a partial chargeback that was restored, refunds made while
  // it was open; those refunds are booked again below), and reverses :final when no positive reinstatement BT exists
  const hasPositiveBt = !!(await env.DB.prepare("SELECT 1 FROM finance_journal WHERE ref = ? AND instr(entry, ?) = 1 AND entry != ? AND account = 'stripe_clearing' AND amount > 0 LIMIT 1")
    .bind(p.id, `${p.id}:dispute_funds:${dref}:`, `${p.id}:dispute_funds:${dref}:final`).first());
  const lines = (await env.DB.prepare(`SELECT account, amount FROM finance_journal WHERE entry IN (${!hasPositiveBt ? '?, ?, ?' : '?, ?'})`)
    .bind(`${p.id}:dispute:${dref}`, `${p.id}:dispute_lost:${dref}`, ...(!hasPositiveBt ? [`${p.id}:dispute_funds:${dref}:final`] : [])).all<{ account: string; amount: number }>()).results;
  const guard = { sql: `EXISTS (SELECT 1 FROM ${it.table} WHERE id = ? AND refund_token = ?)`, args: [p.id, tok] };
  // refunds that succeeded while the dispute was open were only recorded (partialRefund): their share is taken now
  const was = p.dispute_refunded_cents ?? (p.refunded_cents || 0), is = p.refunded_cents || 0;
  const promo = is !== was ? await loadSalePromo(env, p) : null;
  const a = refundParts(p, was, promo?.savedTotal || 0), b = refundParts(p, is, promo?.savedTotal || 0);
  const dc = b.creator - a.creator, dp = b.platform - a.platform, dt = b.tax - a.tax, ds = b.subsidy - a.subsidy;
  const dPromo = promoDelta(promo, a, b);
  const gbpSale = p.currency === CURRENCY, cur = String(p.currency || CURRENCY).toLowerCase();
  const wonLines: JournalLine[] = lines.map((l) => [l.account, -l.amount]);
  if (hasPositiveBt && gbpSale) {
    const suspSum = (await env.DB.prepare("SELECT COALESCE(SUM(amount), 0) AS n FROM finance_journal WHERE ref = ? AND account = 'dispute_suspense' AND (entry IN (?, ?, ?) OR instr(entry, ?) = 1)")
      .bind(p.id, `${p.id}:dispute:${dref}`, `${p.id}:dispute_lost:${dref}`, `${p.id}:dispute_fx:${dref}`, `${p.id}:dispute_funds:${dref}:`).first<{ n: number }>())?.n || 0;
    const wonSusp = wonLines.filter(([acct]) => acct === 'dispute_suspense').reduce((s, [, amt]) => s + amt, 0);
    const residual = suspSum + wonSusp;
    if (residual !== 0) wonLines.push(['dispute_suspense', -residual], ['provider_expense', residual]);
  }
  const [, restored] = await env.DB.batch([
    // the kept copy goes first (one paid copy per buyer), only when the sale is about to come back as below
    late && item === 'game' && !again
      ? env.DB.prepare(`UPDATE purchases SET status = 'refunded', refunded_at = ? WHERE provider = 'chargeback_kept' AND provider_ref = ? AND status = 'paid'
          AND EXISTS (SELECT 1 FROM purchases WHERE id = ? AND status = 'dispute_lost' AND dispute_ref = ? AND COALESCE(refunded_cents, 0) = ?)`).bind(t, `kept:${p.id}`, p.id, dref, is)
      : env.DB.prepare('SELECT 1'),
    late
      ? env.DB.prepare(`UPDATE ${it.table} SET status = ?, refunded_at = NULL, dispute_open_at = NULL, refund_token = ? WHERE id = ? AND status = 'dispute_lost' AND dispute_ref = ? AND COALESCE(refunded_cents, 0) = ?`).bind(again ? 'won_duplicate' : 'paid', tok, p.id, dref, is)
      : env.DB.prepare(`UPDATE ${it.table} SET dispute_open_at = NULL, refund_token = ? WHERE id = ? AND status = 'paid' AND dispute_open_at IS NOT NULL AND dispute_ref = ? AND COALESCE(refunded_cents, 0) = ?`).bind(tok, p.id, dref, is),
    env.DB.prepare("INSERT OR IGNORE INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key, buyer_country) SELECT ?1, 'dispute_won', -SUM(amount_cents), ?2, 'Dispute won, sale restored', MAX(MAX(available_at), ?3), ?3, MIN(currency), ?5, COALESCE(MIN(buyer_country), ?8) FROM creator_ledger WHERE event_key IN (?4, ?7) AND EXISTS (SELECT 1 FROM " + it.table + " WHERE id = ?2 AND refund_token = ?6) HAVING COUNT(*) > 0 AND SUM(amount_cents) != 0").bind(p.owner_id, p.id, t, `dispute:${dref}:${p.id}`, `dispute_won:${dref}:${p.id}`, tok, `dispute_lost:${dref}:${p.id}`, normalizeCountry(p.buyer_country)),
    ...journal(env, p.id, `dispute_won:${dref}`, wonLines, { guard, at: t }),
    // both ways (daily payment check, low item): a partial refund made before the dispute that failed while it was open
    // lowers the total again, and its share comes back with the win
    // in the sale's own currency (risk review v1, P1-09): a legacy USD sale refunded in part while disputed keeps only
    // the unrefunded part of its share, as partialRefund does outside a dispute
    ...(dc !== 0 ? [env.DB.prepare(`INSERT OR IGNORE INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key, buyer_country)
        SELECT ?, ?, ?, ?, ?, MAX(COALESCE((SELECT MAX(available_at) FROM creator_ledger WHERE ref = ? AND kind IN (${SHARE_KINDS})), 0), ?), ?, ?, ?, COALESCE(?, (SELECT MIN(buyer_country) FROM creator_ledger WHERE ref = ? AND kind IN (${SHARE_KINDS}))) WHERE ${guard.sql}`)
      .bind(p.owner_id, dc > 0 ? 'partial_refund' : 'refund_failed', -dc, p.id, dc > 0 ? 'Partly refunded sale' : 'Refund failed, share restored', p.id, t, t, cur, `partial_refund:${is}:${dref}:${p.id}`, normalizeCountry(p.buyer_country), p.id, ...guard.args)] : []),
    ...(gbpSale && is !== was ? journal(env, p.id, `partial_refund:${is}:${dref}`, [['creator_payable', dc], ['platform_commission', dp], ['tax_payable', dt], ['platform_subsidy', -ds], ['stripe_clearing', -(dc + dp + dt - ds)]], { guard, at: t }) : []),
    ...promoRollbackStmt(env, promo, dPromo, guard),
    ...(late && !again ? [env.DB.prepare(`UPDATE projects SET ${it.counter} = ${it.counter} + 1 WHERE id = ? AND EXISTS (SELECT 1 FROM ${it.table} WHERE id = ? AND refund_token = ?)`).bind(p.project_id, p.id, tok)] : []),
    env.DB.prepare(`UPDATE orders SET status = CASE WHEN ? > 0 THEN 'partially_refunded' ELSE 'paid' END WHERE id = (SELECT order_id FROM ${it.table} WHERE id = ? AND refund_token = ?)`).bind(is, p.id, tok),
  ]);
  // a loss reversed after refunds moved on the sale (review 2026-12-19 B7): the restored share is the one the loss took,
  // which may not match the refunds that still stand at Stripe; an admin checks it
  if (restored.meta.changes && late && is > 0) await moneyAlertMail(env, 'a lost chargeback was reversed on a sale with refunds', [`Sale ${p.id} (${paymentIntent}): dispute ${dref} was lost and then decided for the platform (funds reinstated), with ${is} of ${p.price_cents} pence refunded.`, 'Compare the creator\'s share of this sale (Admin > ledger) with the refunds that succeeded in Stripe, and adjust it by hand if they differ.']).catch(() => 0);
  if (restored.meta.changes && again) await moneyAlertMail(env, 'a chargeback won late met a later purchase of the same item', [`Sale ${p.id} (${paymentIntent}) was charged back, the buyer bought the item again (sale ${again.id}), and then the dispute was won.`, 'The creator\'s share of the first sale is restored and the buyer keeps one copy. The buyer has now paid twice: refund one of the two payments.']).catch(() => 0);
  if (!restored.meta.changes) {
    const now2 = await env.DB.prepare(`SELECT refunded_cents, status, dispute_ref FROM ${it.table} WHERE id = ?`).bind(p.id).first<{ refunded_cents: number | null; status: string; dispute_ref: string | null }>();
    if (now2 && now2.dispute_ref === dref && now2.status === p.status && (now2.refunded_cents || 0) !== is) return 'retry';
  }
  return !!restored.meta.changes;
}

/**
 * A dispute was decided for the buyer (lost or accepted): the sale ends as 'dispute_lost', its earnings stay taken back,
 * it stops counting as a sale, and access from this purchase ends now (v7.5 §6). Idempotent.
 */
export async function disputeLost(env: Env, paymentIntent: string, disputeId?: string, loss?: number, disputeCurrency?: string, disputeAmount?: number): Promise<boolean> {
  // A refund recorded between the read and the write (retest 2026-12-14: £6.80 instead of £2.55 depending on order)
  // misses the guard on refunded_cents below; the sale is then read again.
  for (let n = 0; n < 4; n++) {
    const r = await disputeLostOnce(env, paymentIntent, disputeId, loss, disputeCurrency, disputeAmount);
    if (r !== 'retry') return r;
  }
  return false;
}
async function disputeLostOnce(env: Env, paymentIntent: string, disputeId?: string, loss?: number, disputeCurrency?: string, disputeAmount?: number): Promise<boolean | 'retry'> {
  for (const item of ['game', 'skill'] as Item[]) {
    const it = ITEM[item];
    const p = await env.DB.prepare(`SELECT * FROM ${it.table} WHERE payment_intent = ? AND status = 'paid' AND dispute_open_at IS NOT NULL`).bind(paymentIntent).first<SaleRow & { dispute_ref: string | null; dispute_refunded_cents: number | null }>();
    if (!p || (disputeId && p.dispute_ref && disputeId !== p.dispute_ref)) continue;
    const t = now(), tok = crypto.randomUUID(), dref = p.dispute_ref || '';
    const guard = { sql: `EXISTS (SELECT 1 FROM ${it.table} WHERE id = ? AND refund_token = ?)`, args: [p.id, tok] };
    // Booked by what was actually lost (risk review v1, P0-02): the hold took back what was left of the sale; the share
    // of the part the buyer did not take back is restored, refunds made while it was open leave Stripe as refunds, and
    // the lost amount leaves Stripe as the chargeback (disputeFunds books it from Stripe's balance transactions, or here
    // when Stripe reported none). A full loss ends the buyer's access. A partial one (the buyer took back only part of
    // the price) keeps it (sanchai, 2026-12-14): the game stays with the buyer as a no-charge copy (provider
    // 'chargeback_kept', like a key) until an admin decides; taking that copy back in Admin ends access.
    const was = p.dispute_refunded_cents ?? (p.refunded_cents || 0), is = p.refunded_cents || 0, left = Math.max(0, p.price_cents - is);
    const dCur = String(disputeCurrency || CURRENCY).toLowerCase();
    const dAmt = disputeAmount != null && Number.isFinite(disputeAmount) ? Math.round(disputeAmount) : null;
    const remainingInDCur = await remainingDisputeCurrency(env, { id: p.id, payment_intent: paymentIntent, price_cents: p.price_cents, refunded_cents: is, currency: p.currency, presentment_currency: p.presentment_currency, presentment_amount: p.presentment_amount }, dCur, left);
    const share = dAmt != null && dAmt > 0 && remainingInDCur != null && remainingInDCur > 0
      ? Math.min(1, dAmt / remainingInDCur)
      : p.currency === CURRENCY && loss != null
        ? Math.min(1, Math.max(0, loss) / Math.max(1, left))
        : 1;
    const fullDispute = share >= 1 - 1e-9;
    const lost = fullDispute ? left : Math.min(Math.max(0, left - 1), Math.max(0, Math.round(share * left)));
    const end = refundParts(p, Math.min(p.price_cents, is + lost)), full = refundParts(p, p.price_cents);
    const booked = !!(await env.DB.prepare('SELECT 1 FROM finance_journal WHERE ref = ? AND instr(kind, ?) = 1').bind(p.id, `dispute_funds:${dref}:`).first());
    const keep = fullDispute
      ? { creator: 0, platform: 0, tax: 0, subsidy: 0, gross: 0 }
      : { creator: full.creator - end.creator, platform: full.platform - end.platform, tax: full.tax - end.tax, subsidy: full.subsidy - end.subsidy, gross: full.refunded - end.refunded };
    const keepAccess = item === 'game' && keep.gross > 0, keptId = keepAccess ? 'pur_' + crypto.randomUUID().replace(/-/g, '').slice(0, 16) : '';
    const lines: JournalLine[] = p.currency === CURRENCY && dref ? [
      ['creator_payable', -keep.creator], ['platform_commission', -keep.platform], ['tax_payable', -keep.tax], ['platform_subsidy', keep.subsidy], ['dispute_suspense', keep.gross],
      ['dispute_suspense', is - was], ['stripe_clearing', -(is - was)],
    ] : [];
    const suspenseSum = p.currency === CURRENCY && dref
      ? ((await env.DB.prepare("SELECT COALESCE(SUM(amount), 0) AS n FROM finance_journal WHERE ref = ? AND account = 'dispute_suspense' AND (entry = ? OR instr(entry, ?) = 1)")
        .bind(p.id, `${p.id}:dispute:${dref}`, `${p.id}:dispute_funds:${dref}:`).first<{ n: number }>())?.n || 0)
      : 0;
    const fx = p.currency === CURRENCY && dref ? -(suspenseSum + keep.gross + (is - was) + (!booked && lost > 0 ? lost : 0)) : 0;
    const [r] = await env.DB.batch([
      env.DB.prepare(`UPDATE ${it.table} SET status = 'dispute_lost', refunded_at = ?, refund_token = ? WHERE id = ? AND status = 'paid' AND dispute_open_at IS NOT NULL AND COALESCE(refunded_cents, 0) = ?`).bind(t, tok, p.id, is),
      ...(lines.length ? journal(env, p.id, `dispute_lost:${dref}`, lines, { guard, at: t }) : []),
      ...(lines.length && !booked && lost > 0 ? journal(env, p.id, `dispute_funds:${dref}:final`, [['dispute_suspense', lost], ['stripe_clearing', -lost]], { guard, at: t, evidence: `no balance transaction reported for dispute ${dref}` }) : []),
      ...(fx !== 0 ? journal(env, p.id, `dispute_fx:${dref}`, [['dispute_suspense', fx], ['provider_expense', -fx]], { guard, at: t }) : []),
      ...(keep.creator > 0 && p.currency === CURRENCY && dref ? [env.DB.prepare(`INSERT OR IGNORE INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key, buyer_country) SELECT ?, 'dispute_lost', ?, ?, ?, MAX(COALESCE((SELECT MAX(available_at) FROM creator_ledger WHERE ref = ? AND kind IN (${SHARE_KINDS})), 0), ?), ?, ?, ?, COALESCE(?, (SELECT MIN(buyer_country) FROM creator_ledger WHERE ref = ? AND kind IN (${SHARE_KINDS}))) WHERE ${guard.sql}`)
        .bind(p.owner_id, keep.creator, p.id, 'Partial chargeback: the undisputed part of the sale', p.id, t, t, CURRENCY, `dispute_lost:${dref}:${p.id}`, normalizeCountry(p.buyer_country), p.id, ...guard.args)] : []),
      ...(keepAccess ? [env.DB.prepare(`INSERT OR IGNORE INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, status, created_at, currency, buyer_country)
          SELECT ?, ?, ?, ?, 0, 0, 0, 'chargeback_kept', ?, 'paid', ?, ?, ? WHERE ${guard.sql}`).bind(keptId, p.user_id, p.project_id, p.owner_id, `kept:${p.id}`, t, CURRENCY, normalizeCountry(p.buyer_country), ...guard.args)]
        : item === 'game' ? [endAccessStmt(env, p, t, tok)] : []),
      env.DB.prepare(`UPDATE projects SET ${it.counter} = MAX(0, ${it.counter} - 1) WHERE id = ? AND EXISTS (SELECT 1 FROM ${it.table} WHERE id = ? AND refund_token = ?)`).bind(p.project_id, p.id, tok),
      env.DB.prepare(`UPDATE orders SET status = 'dispute_lost' WHERE id = (SELECT order_id FROM ${it.table} WHERE id = ? AND refund_token = ?)`).bind(p.id, tok),
    ]);
    if (r.meta.changes && item === 'game' && !keepAccess) await endAccess(env, p, t);
    if (r.meta.changes && keep.gross > 0)
      await moneyAlertMail(env, 'a partial chargeback was lost', [`Dispute ${dref} on sale ${p.id} (${paymentIntent}) took ${lost} of the ${left} pence left on the charge.`, `The creator keeps the share of the other ${keep.gross} pence.`,
        keepAccess ? `The buyer keeps the game until you decide: a no-charge copy (purchase ${keptId}). To take it back, use Take back on that purchase in Admin > purchases.` : 'Decide by hand whether the buyer keeps the item.']).catch(() => 0);
    if (r.meta.changes) return true;
    // the refunded total changed meanwhile: read the sale again
    if (await env.DB.prepare(`SELECT 1 FROM ${it.table} WHERE id = ? AND status = 'paid' AND dispute_open_at IS NOT NULL`).bind(p.id).first()) return 'retry';
  }
  return false;
}

async function remainingDisputeCurrency(
  env: Env,
  sale: { id: string; payment_intent?: string | null; price_cents: number; refunded_cents: number | null; currency: string; presentment_currency?: string | null; presentment_amount?: number | null },
  dCur: string,
  left: number,
): Promise<number | null> {
  if (dCur === CURRENCY) return left;
  const totals = chargeTotals(sale);
  const totalInDCur = totals.get(dCur);
  if (totalInDCur == null) return null;
  if ((sale.refunded_cents || 0) > 0) {
    const r = await env.DB.prepare(
      "SELECT COALESCE(SUM(CASE WHEN LOWER(currency) = ?3 THEN amount ELSE 0 END), 0) AS match_sum, COALESCE(SUM(CASE WHEN LOWER(currency) != ?3 THEN 1 ELSE 0 END), 0) AS other_count FROM stripe_refunds WHERE (purchase_id = ?1 OR (?2 IS NOT NULL AND payment_intent = ?2)) AND status = 'succeeded'",
    ).bind(sale.id, sale.payment_intent || null, dCur).first<{ match_sum: number; other_count: number }>();
    if ((r?.match_sum || 0) > 0 && (r?.other_count || 0) === 0) {
      return Math.max(1, totalInDCur - r!.match_sum);
    }
  }
  return Math.max(1, Math.floor(totalInDCur * left / Math.max(1, sale.price_cents)));
}

/**
 * The money a dispute moved in Stripe's balance (its balance transactions: funds withdrawn, negative, and reinstated,
 * positive), booked between stripe_clearing and dispute_suspense once each (risk review v1, P0-02). Fees are booked by
 * src/cash.ts disputeFees. Returns whether any GBP balance transaction was reported.
 */
export async function disputeFunds(env: Env, d: StripeDispute): Promise<boolean> {
  const pi = (typeof d.payment_intent === 'string' ? d.payment_intent : d.payment_intent?.id) || null;
  if (!pi || !d.id) return false;
  const sale = await env.DB.prepare("SELECT id, currency FROM purchases WHERE payment_intent = ?1 AND dispute_ref = ?2 UNION ALL SELECT id, currency FROM skill_purchases WHERE payment_intent = ?1 AND dispute_ref = ?2 LIMIT 1").bind(pi, d.id).first<{ id: string; currency: string }>();
  const bts = (d.balance_transactions || []).filter((b) => b?.id && String(b.currency || '').toLowerCase() === CURRENCY && Number(b.amount));
  if (!sale || sale.currency !== CURRENCY || !bts.length) return !!bts.length;
  // a loss booked without balance transactions (disputeLost, when Stripe reported none) skips only negative BTs so
  // positive reinstatement BTs (e.g. an appeal win after :final) still book
  const hasFinal = !!(await env.DB.prepare('SELECT 1 FROM finance_journal WHERE entry = ?').bind(`${sale.id}:dispute_funds:${d.id}:final`).first());
  const useBts = hasFinal ? bts.filter((b) => Number(b.amount) > 0) : bts;
  const stmts = useBts.flatMap((b) => journal(env, sale.id, `dispute_funds:${d.id}:${b.id}`, [['stripe_clearing', Math.round(Number(b.amount))], ['dispute_suspense', -Math.round(Number(b.amount))]], { evidence: `${b.id} ${b.amount} ${b.currency} on dispute ${d.id}` }));
  if (stmts.length) await env.DB.batch(stmts);
  return true;
}

/** A Stripe Dispute as applyDispute needs it (docs.stripe.com/api/disputes/object). */
export interface StripeDispute {
  id: string; status: string; amount?: number; currency?: string; reason?: string | null;
  payment_intent?: string | { id: string } | null;
  /** funds withdrawn from and reinstated to the balance because of this dispute (negative: withdrawn) */
  balance_transactions?: { id?: string; amount?: number; fee?: number; currency?: string }[];
  /** a prevented dispute's outcome: block (the seller keeps the payment) or resolution (the cardholder was refunded) */
  payment_method_details?: { card?: { case_type?: string | null } | null } | null;
  evidence_details?: { due_by?: number | null };
}
/** Dispute statuses while it is undecided (inquiries are the warning_ ones; appeals follow a loss). */
const DISPUTE_OPEN = new Set(['warning_needs_response', 'warning_under_review', 'needs_response', 'under_review', 'appeal_needs_response', 'appeal_under_review']);

/**
 * Brings a sale in line with a dispute as Stripe reports it now (2026-12-12 review, S2). The caller reads the dispute back
 * from Stripe (events can arrive late or out of order) and syncs the payment's refunds first. Every status is handled:
 *   open (inquiry, chargeback, appeal)  the sale's earnings are held while the buyer keeps access (v7.5 §6)
 *   won, warning_closed                 the earnings come back, less refunds made meanwhile; a late win after a loss
 *                                       makes the sale count again
 *   lost                                the sale ends, access ends
 *   prevented                           decided by the money: funds still withdrawn for it end the sale like a loss,
 *                                       otherwise it is released like a win; an admin is told either way
 * A second dispute while one is open, and a dispute for less than what is left of the charge, are sent to an admin.
 */
export async function applyDispute(env: Env, d: StripeDispute): Promise<string> {
  const pi = (typeof d.payment_intent === 'string' ? d.payment_intent : d.payment_intent?.id) || null;
  if (!pi || !d.id) return 'none';
  const status = String(d.status || '');
  const sale = await env.DB.prepare("SELECT 'game' AS item, id, payment_intent, status, dispute_ref, dispute_open_at, price_cents, refunded_cents, currency, presentment_currency, presentment_amount, status = 'paid' AS live FROM purchases WHERE payment_intent = ?1 UNION ALL SELECT 'skill', id, payment_intent, status, dispute_ref, dispute_open_at, price_cents, refunded_cents, currency, presentment_currency, presentment_amount, status = 'paid' FROM skill_purchases WHERE payment_intent = ?1 ORDER BY live DESC LIMIT 1")
    .bind(pi).first<{ item: Item; id: string; payment_intent: string | null; status: string; dispute_ref: string | null; dispute_open_at: number | null; price_cents: number; refunded_cents: number; currency: string; presentment_currency: string | null; presentment_amount: number | null }>();
  if (!sale) return 'none';
  const ours = sale.dispute_ref === d.id;
  if (sale.dispute_open_at && !ours) {
    await moneyAlertMail(env, 'a second dispute on a disputed sale', [`Sale ${sale.id} (${pi}) already holds dispute ${sale.dispute_ref}; Stripe now reports dispute ${d.id} (${status}, ${d.amount} ${d.currency}).`, 'Nothing was changed automatically. Check both disputes in Stripe and adjust the creator\'s earnings by hand if needed.']).catch(() => 0);
    return 'second_dispute';
  }
  if (Number.isFinite(d.amount)) await env.DB.prepare(`UPDATE ${ITEM[sale.item].table} SET dispute_amount = ? WHERE id = ?`).bind(Math.round(d.amount!), sale.id).run();
  // the dispute's reason, for the risk model: only `fraudulent` disputes count as fraud (src/risk.ts)
  if (d.reason) await env.DB.prepare(`UPDATE ${ITEM[sale.item].table} SET dispute_reason = ? WHERE id = ?`).bind(String(d.reason).slice(0, 40), sale.id).run();
  const rawDue = d.evidence_details?.due_by;
  if (typeof rawDue === 'number' && Number.isFinite(rawDue) && rawDue > 0) {
    const dueMs = rawDue > 1e12 ? Math.round(rawDue) : Math.round(rawDue * 1000);
    await env.DB.prepare(`UPDATE ${ITEM[sale.item].table} SET dispute_due_by = ? WHERE id = ?`).bind(dueMs, sale.id).run().catch(() => {});
  }
  await enqueueRisk(env, (await env.DB.prepare(`SELECT owner_id FROM ${ITEM[sale.item].table} WHERE id = ?`).bind(sale.id).first<{ owner_id: string }>())?.owner_id, 'dispute');
  // what the dispute has taken from the balance and not given back (in the balance currency)
  const withdrawn = -(d.balance_transactions || []).reduce((a, b) => a + (Number(b?.amount) || 0), 0);
  if (DISPUTE_OPEN.has(status)) {
    if (sale.status !== 'paid') { await disputeFunds(env, d); return sale.status; }   // an appeal on a lost dispute: nothing changes until it is decided
    const held = await disputePurchase(env, pi, d.id);
    await disputeFunds(env, d);
    const left = Math.max(0, sale.price_cents - (sale.refunded_cents || 0));
    const dCur = String(d.currency || CURRENCY).toLowerCase();
    const remainingInDCur = await remainingDisputeCurrency(env, sale, dCur, left);
    if (held && sale.currency === CURRENCY && remainingInDCur != null && Number(d.amount) > 0 && Number(d.amount) < remainingInDCur)
      await moneyAlertMail(env, 'a partial dispute', [`Dispute ${d.id} on sale ${sale.id} (${pi}) is for ${d.amount} ${dCur.toUpperCase()} of the ${remainingInDCur} ${dCur.toUpperCase()} left on the charge.`, 'The whole of the creator\'s remaining share is held until it is decided. Adjust by hand if the outcome calls for it.']).catch(() => 0);
    return held ? 'held' : 'open';
  }
  // A prevented dispute says how it ended (docs.stripe.com/disputes/prevention, payment_method_details.card.case_type):
  // block keeps the payment (released like a win), resolution refunded the cardholder (ended like a loss). Without a
  // case type the money decides: funds still withdrawn end the sale, none released it; an admin is told either way.
  const caseType = String(d.payment_method_details?.card?.case_type || '');
  const preventedLost = status === 'prevented' && (caseType === 'resolution' || (caseType !== 'block' && withdrawn > 0));
  if (status === 'prevented')
    await moneyAlertMail(env, 'a dispute was prevented', [`Dispute ${d.id} on sale ${sale.id} (${pi}) was prevented (${caseType ? `case type ${caseType}` : 'no case type'}; ${withdrawn} withdrawn): ${preventedLost ? 'booked as lost' : 'released'}.`, 'Check the payment in Stripe if this does not match what happened.']).catch(() => 0);
  if (status === 'won' || status === 'warning_closed' || (status === 'prevented' && !preventedLost)) { await disputeFunds(env, d); return (await disputeWon(env, pi, d.id)) ? 'won' : 'none'; }
  if (status === 'lost' || status === 'prevented') {
    // the dispute was never seen open (a missed event): it is held first, so its earnings are taken back once
    if (!ours && sale.status === 'paid') await disputePurchase(env, pi, d.id);
    const bt = await disputeFunds(env, d);
    // what the buyer took back: the funds Stripe withdrew and did not reinstate, else the disputed amount in GBP; a
    // partial loss is told to an admin (disputeLost)
    const loss = bt ? Math.max(0, withdrawn) : String(d.currency || '').toLowerCase() === CURRENCY && Number(d.amount) > 0 ? Number(d.amount) : undefined;
    const r = await disputeLost(env, pi, d.id, loss, String(d.currency || CURRENCY).toLowerCase(), Number.isFinite(d.amount) ? Number(d.amount) : undefined);
    if (!r) { const was = await env.DB.prepare(`SELECT status FROM ${ITEM[sale.item].table} WHERE id = ?`).bind(sale.id).first<{ status: string }>(); return was?.status === 'dispute_lost' ? 'lost' : 'none'; }
    return 'lost';
  }
  return 'ignored';
}

/**
 * Stripe Radar raised an early fraud warning on a payment (v7.5 §3.1): it is treated as an open dispute for holds. The
 * sale's earnings are held until an admin releases them, and the warning counts in the reserve floor.
 */
export async function earlyFraudWarning(env: Env, paymentIntent: string, warningId: string): Promise<boolean> {
  for (const item of ['game', 'skill'] as Item[]) {
    const it = ITEM[item];
    const p = await env.DB.prepare(`SELECT id FROM ${it.table} WHERE payment_intent = ? AND status = 'paid'`).bind(paymentIntent).first<{ id: string }>();
    if (!p) continue;
    await env.DB.prepare(`UPDATE ${it.table} SET efw_ref = ? WHERE id = ? AND efw_ref IS NULL`).bind(warningId.slice(0, 80), p.id).run();
    await holdSale(env, item, p.id, `early fraud warning ${warningId}`);
    await enqueueRisk(env, (await env.DB.prepare(`SELECT owner_id FROM ${it.table} WHERE id = ?`).bind(p.id).first<{ owner_id: string }>())?.owner_id, 'early fraud warning');
    return true;
  }
  return false;
}

/** Holds a sale's earnings for a risk reason until an admin releases it (the first reason is kept). `free` is the part of
 *  its share already withdrawn (src/risk-admin.ts holdGameEarnings): it stays counted as paid from this sale, so only
 *  the rest is held (src/payouts.ts HOLD_FREE). */
export async function holdSale(env: Env, item: Item, id: string, reason: string, free = 0, force = false): Promise<void> {
  const it = ITEM[item];
  console.warn('sale earnings held', item, id, reason, free ? `(${free}p already withdrawn stays paid)` : '');
  const where = force
    ? `(risk_hold IS NULL OR risk_hold NOT LIKE 'takedown:%')`
    : `(risk_hold IS NULL OR risk_hold LIKE 'resolved:%' OR risk_hold = '${RISK_PENDING}' OR risk_hold = 'charge risk check pending')`;
  // A takedown over an earlier unresolved hold keeps that reason after its own (review 2026-12-15): when the takedown's
  // hold is released (releaseTakedownHold), the earlier reason comes back instead of being lost.
  const keepEarlier = force ? `CASE WHEN risk_hold IS NOT NULL AND risk_hold NOT LIKE 'resolved:%' AND risk_hold NOT LIKE '${RISK_PENDING}' AND risk_hold != 'charge risk check pending' THEN ' ${TAKEDOWN_WAS}' || risk_hold ELSE '' END` : `''`;
  await env.DB.batch([
    env.DB.prepare(`UPDATE ${it.table} SET risk_hold = substr(?, 1, 300) || ${keepEarlier}, hold_free_pence = ? WHERE id = ? AND ${where}`).bind(reason.slice(0, 300), Math.max(0, Math.floor(free)), id),
    env.DB.prepare('UPDATE creator_ledger SET evidence_hold = 1 WHERE ref = ? AND kind = ? AND amount_cents > 0').bind(id, it.kind),
  ]);
}

/** Marks, inside a takedown's risk_hold, the hold it was placed over. */
export const TAKEDOWN_WAS = '|| was: ';

/**
 * A violation takedown's refunds are done (review 2026-12-15 Z7; sanchai, 2026-12-15): the game's frozen earnings paid
 * for its refunds first, as the balance nets them while they are held; now the sales outside the refund window (bought
 * before it, or after the takedown) are released to the creator. A sale held for another reason before the takedown
 * goes back to that reason. Once the refunds are done (removal_refunds = 0), a sale inside the window that a takedown
 * never refunds, because its buyer (for a gift, the payer) is a suspended account, is released too (owner decision 2,
 * sanchai 2026-12-19; review B5), and so is one whose chargeback was lost: the dispute settled it, the creator keeps the
 * share of any undisputed part (Refund Policy §6, sanchai 2026-12-20; src/refunds.ts) and a full loss left nothing to
 * hold. Other sales inside the window stay held (refunded, disputed, or set aside for an admin). A sale an earlier
 * takedown held inside its own window (hold_in_window) counts as inside: a later takedown's window does not release it
 * (GitHub #678a). Sales held by a takedown after a confirmed risk finding are released less the risk penalty
 * (releaseTakedownRows). Returns how many sales were released.
 */
export async function releaseTakedownHold(env: Env, gameId: string): Promise<number> {
  const g = await env.DB.prepare("SELECT removal_refund_since, takedown_at, removal_refunds FROM projects WHERE id = ? AND takedown_category IS NOT NULL AND takedown_category != 'minor' AND takedown_held_at IS NOT NULL").bind(gameId).first<{ removal_refund_since: number | null; takedown_at: number | null; removal_refunds: number }>();
  if (!g) return 0;
  const since = g.removal_refund_since ?? 0, until = g.takedown_at ?? 9e15;
  const rows = (await env.DB.prepare(`SELECT id, risk_hold FROM purchases x WHERE project_id = ?1 AND ${TAKEDOWN_RELEASABLE('?2', '?3', '?4')}`)
    .bind(gameId, since, until, g.removal_refunds).all<{ id: string; risk_hold: string | null }>()).results;
  return releaseTakedownRows(env, rows, 'resolved: takedown refunds done');
}

/** SQL (purchase x; `since`/`until` its game's refund window, `refunds` its removal_refunds): a sale releaseTakedownHold
 *  gives back. Shared with the scheduled sweep (src/refunds.ts), so both pick the same sales. */
export const TAKEDOWN_RELEASABLE = (since: string, until: string, refunds: string) => `(
    (x.risk_hold LIKE 'takedown:%' AND (x.created_at < ${since} OR x.created_at > ${until}) AND COALESCE(x.hold_in_window, 0) = 0)
    OR (${refunds} = 0 AND ((x.created_at >= ${since} AND x.created_at <= ${until}) OR (x.risk_hold LIKE 'takedown:%' AND x.hold_in_window = 1))
      AND ((${TAKEDOWN_NEVER_REFUNDED} AND (x.risk_hold IS NULL OR x.risk_hold LIKE 'takedown:%')) OR (x.status = 'dispute_lost' AND x.risk_hold LIKE 'takedown:%'))))`;

/** SQL (purchase x): a paid sale a takedown does not refund because its buyer, or for a gift its payer, broke the rules
 *  themselves (a suspended account; AGENTS.md "Violation categories", src/refunds.ts removalRefunds). */
export const TAKEDOWN_NEVER_REFUNDED = "x.status = 'paid' AND EXISTS (SELECT 1 FROM users bu WHERE bu.id = COALESCE(x.gifted_by, x.user_id) AND bu.status = 'suspended')";

/** The share of released earnings HearthCade keeps when a takedown after a confirmed risk finding ends (owner decision,
 *  sanchai 2026-12-21; Creator Distribution Agreement §7): 20%, rounded down in the creator's favour. */
export const RISK_PENALTY_PCT = 20;
export const riskPenalty = (released: number) => Math.floor(Math.max(0, Math.round(released)) * RISK_PENALTY_PCT / 100);

/** Gives back held sales of a takedown: each to the hold it was placed over, or else resolved with `done`. A sale held by
 *  a takedown that followed a confirmed risk finding (hold_penalty) and released to the creator keeps RISK_PENALTY_PCT of
 *  its released share for the platform: a 'risk_penalty' ledger line and a balanced journal entry, once per sale. Only
 *  the share still credited and not already withdrawn when the hold began is released, so refunded and charged-back
 *  amounts carry no penalty. */
async function releaseTakedownRows(env: Env, rows: { id: string; risk_hold: string | null }[], done: string): Promise<number> {
  let n = 0;
  for (const r of rows) {
    const i = r.risk_hold ? r.risk_hold.indexOf(TAKEDOWN_WAS) : -1, earlier = i >= 0 ? r.risk_hold!.slice(i + TAKEDOWN_WAS.length) : null;
    // the penalty is taken when the earnings reach the creator: a sale going back to an earlier hold is not released yet
    const s = earlier == null && r.risk_hold?.startsWith('takedown:') ? await env.DB.prepare(`SELECT x.owner_id, x.hold_penalty, COALESCE(x.hold_free_pence, 0) AS free, x.buyer_country,
        (SELECT COALESCE(SUM(l.amount_cents), 0) FROM creator_ledger l WHERE l.ref = x.id AND l.user_id = x.owner_id AND l.currency = '${CURRENCY}') AS share
        FROM purchases x WHERE x.id = ?`).bind(r.id).first<{ owner_id: string; hold_penalty: number; free: number; buyer_country: string | null; share: number }>() : null;
    const penalty = s?.hold_penalty ? riskPenalty(s.share - s.free) : 0, t = now();
    // written only while the sale is still in the state this release read (the same batch releases it)
    const guard = { sql: 'EXISTS (SELECT 1 FROM purchases WHERE id = ? AND risk_hold IS ? AND hold_penalty = 1)', args: [r.id, r.risk_hold] };
    const res = await env.DB.batch([
      ...(penalty > 0 && s ? [
        env.DB.prepare(`INSERT OR IGNORE INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key, buyer_country) SELECT ?, 'risk_penalty', ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard.sql}`)
          .bind(s.owner_id, -penalty, r.id, `Risk penalty: ${RISK_PENALTY_PCT}% of held earnings released after a confirmed risk finding`, t, t, CURRENCY, `risk_penalty:${r.id}`, normalizeCountry(s.buyer_country), ...guard.args),
        ...journal(env, r.id, 'risk_penalty', [['creator_payable', penalty], ['platform_penalty', -penalty]], { guard, at: t, evidence: `${RISK_PENALTY_PCT}% of ${s.share - s.free} pence released after ${r.risk_hold}`.slice(0, 400) }),
      ] : []),
      env.DB.prepare(`UPDATE purchases SET risk_hold = ?, hold_free_pence = CASE WHEN ? IS NULL THEN 0 ELSE hold_free_pence END, hold_in_window = NULL, hold_penalty = 0 WHERE id = ? AND risk_hold IS ?`).bind(earlier ?? done, earlier, r.id, r.risk_hold),
      env.DB.prepare(`UPDATE creator_ledger SET evidence_hold = 0 WHERE ref = ? AND evidence_hold = 1 AND NOT EXISTS (SELECT 1 FROM purchases WHERE id = ? AND ((risk_hold IS NOT NULL AND risk_hold NOT LIKE 'resolved:%') OR (settlement_issue IS NOT NULL AND settlement_issue NOT LIKE 'resolved:%')))`).bind(r.id, r.id),
    ]);
    if (res[res.length - 2].meta.changes) n++;
  }
  return n;
}

/**
 * An admin restored a game removed for a violation (review 2026-12-19 B1): the takedown is withdrawn, so it no longer
 * bounds a refund window or holds the game's earnings. Its record (category, time) is cleared and every sale it held goes
 * back to the hold it was placed over, or is released (less the risk penalty when the takedown followed a confirmed risk
 * finding, releaseTakedownRows). Sales already refunded stay refunded. Returns how many were released.
 */
export async function liftTakedown(env: Env, gameId: string): Promise<number> {
  await env.DB.prepare('UPDATE projects SET takedown_category = NULL, takedown_at = NULL, takedown_held_at = NULL, removal_refund_since = NULL, removal_refunds = 0, takedown_finding = NULL WHERE id = ?').bind(gameId).run();
  const rows = (await env.DB.prepare("SELECT id, risk_hold FROM purchases WHERE project_id = ? AND risk_hold LIKE 'takedown:%'").bind(gameId).all<{ id: string; risk_hold: string }>()).results;
  return releaseTakedownRows(env, rows, 'resolved: takedown withdrawn, game restored');
}

export type WithdrawnItem = Item | 'prize';

/** What the creator's withdrawals cover of each GBP sale's or prize's share, oldest first and strictly partitioned by
 *  payout_kind ('royalty' vs 'prize'): 'prize' withdrawals only consume 'prize' entries (prioritizing exact award_id
 *  match, then FIFO across cleared prizes), and 'royalty' withdrawals only consume game/skill/adjustment entries. */
export async function withdrawnBySale(env: Env, creatorId: string): Promise<{ ref: string; item: WithdrawnItem; left: number; covered: number; offset: number; project_id: string; status: string; risk_hold: string | null; hold_free_pence: number }[]> {
  const payouts = (await env.DB.prepare("SELECT id, amount_pence, status, returned_pence, net_pence, withholding_pence, funded_at, COALESCE(payout_kind, 'royalty') AS payout_kind, award_id FROM payouts WHERE user_id = ? AND funded_at IS NOT NULL AND status NOT IN ('failed', 'canceled') ORDER BY funded_at, id")
    .bind(creatorId).all<{ id: string; amount_pence: number; status: string; returned_pence: number | null; net_pence: number; withholding_pence: number; funded_at: number; payout_kind: string; award_id: string | null }>()).results;
  const rows = (await env.DB.prepare(`SELECT l.ref, 'game' AS item, SUM(l.amount_cents) AS left_, MIN(l.available_at) AS avail, MIN(l.created_at) AS at, x.project_id, x.status, x.risk_hold, x.settlement_issue, COALESCE(x.hold_free_pence, 0) AS hold_free_pence
      FROM creator_ledger l JOIN purchases x ON x.id = l.ref
      WHERE l.user_id = ?1 AND l.currency = 'gbp' GROUP BY l.ref
    UNION ALL SELECT l.ref, 'skill', SUM(l.amount_cents), MIN(l.available_at), MIN(l.created_at), x.project_id, x.status, x.risk_hold, x.settlement_issue, COALESCE(x.hold_free_pence, 0)
      FROM creator_ledger l JOIN skill_purchases x ON x.id = l.ref
      WHERE l.user_id = ?1 AND l.currency = 'gbp' GROUP BY l.ref
    UNION ALL SELECT COALESCE(l.ref, 'adj_' || l.id), 'adjustment', SUM(l.amount_cents), MIN(l.available_at), MIN(l.created_at), '', 'paid', NULL, NULL, 0
      FROM creator_ledger l
      WHERE l.user_id = ?1 AND l.currency = 'gbp' AND l.kind = 'adjustment' AND l.amount_cents > 0
        AND NOT EXISTS (SELECT 1 FROM purchases x WHERE x.id = l.ref)
        AND NOT EXISTS (SELECT 1 FROM skill_purchases x WHERE x.id = l.ref)
      GROUP BY COALESCE(l.ref, 'adj_' || l.id)
    UNION ALL SELECT l.ref, 'prize', SUM(l.amount_cents), MIN(l.available_at), MIN(l.created_at), COALESCE(a.project_id, ''), a.status, CASE WHEN a.status = 'held' THEN 'held' ELSE NULL END, NULL, COALESCE(a.hold_free_pence, 0)
      FROM creator_ledger l JOIN jam_awards a ON a.id = l.ref
      WHERE l.user_id = ?1 AND l.currency = 'gbp' AND l.kind IN ('jam_prize', 'jam_prize_clawback')
      GROUP BY l.ref`)
    .bind(creatorId).all<{ ref: string; item: WithdrawnItem | 'adjustment'; left_: number; avail: number; at: number; project_id: string; status: string; risk_hold: string | null; settlement_issue: string | null; hold_free_pence: number }>()).results;
  const negRows = (await env.DB.prepare(`SELECT l.id, -l.amount_cents AS amt, l.created_at AS at
      FROM creator_ledger l
      WHERE l.user_id = ?1 AND l.currency = 'gbp' AND l.kind = 'adjustment' AND l.amount_cents < 0
        AND NOT EXISTS (SELECT 1 FROM purchases x WHERE x.id = l.ref)
        AND NOT EXISTS (SELECT 1 FROM skill_purchases x WHERE x.id = l.ref)
      ORDER BY l.created_at, l.id`).bind(creatorId).all<{ id: number; amt: number; at: number }>()).results;

  const items = rows
    .sort((a, b) => a.avail - b.avail || a.at - b.at || (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0))
    .map((r) => ({ ...r, negConsumed: 0, covered: 0 }));
  const royaltyItems = items.filter((it) => it.item !== 'prize');
  const prizeItems = items.filter((it) => it.item === 'prize');

  const itemCap = (it: typeof items[number]) => {
    if (it.settlement_issue && !it.settlement_issue.startsWith('resolved:')) return 0;
    const pos = Math.max(0, it.left_);
    if (it.risk_hold && !it.risk_hold.startsWith('resolved:')) return Math.min(pos, it.hold_free_pence);
    return pos;
  };

  type Ev = { at: number; kind: 'neg' | 'payout'; kindOrder: number; id: string; amount: number; payoutKind?: 'royalty' | 'prize'; awardId?: string | null };
  const events: Ev[] = [
    ...negRows.filter((r) => r.amt > 0).map((r) => ({ at: r.at, kind: 'neg' as const, kindOrder: 0, id: String(r.id).padStart(12, '0'), amount: r.amt })),
    ...payouts.map((w) => ({
      at: w.funded_at,
      kind: 'payout' as const,
      kindOrder: 1,
      id: w.id,
      payoutKind: (w.payout_kind === 'prize' ? 'prize' : 'royalty') as 'royalty' | 'prize',
      awardId: w.award_id ?? null,
      amount: Math.max(0, w.amount_pence - (w.status === 'returned' ? (w.returned_pence ?? w.net_pence) + w.withholding_pence : 0)),
    })).filter((e) => e.amount > 0),
  ].sort((a, b) => a.at - b.at || a.kindOrder - b.kindOrder || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const consumeNeg = (at: number, amt: number) => {
    let rem = amt;
    for (const it of royaltyItems) {
      if (rem <= 0) break;
      if (it.avail > at) continue;
      const room = Math.max(0, itemCap(it) - it.covered - it.negConsumed);
      const take = Math.min(rem, room);
      it.negConsumed += take;
      rem -= take;
    }
    return rem;
  };

  let unabsorbedNeg = 0;
  for (const ev of events) {
    if (ev.kind === 'neg') {
      unabsorbedNeg = consumeNeg(ev.at, unabsorbedNeg + ev.amount);
    } else if (ev.payoutKind === 'prize') {
      // Strictly partitioned: prize withdrawals ONLY consume cleared 'prize' entries (prioritizing exact award_id).
      let rem = ev.amount;
      if (ev.awardId) {
        const target = prizeItems.find((it) => it.ref === ev.awardId && it.avail <= ev.at);
        if (target) {
          const room = Math.max(0, itemCap(target) - target.covered - target.negConsumed);
          const take = Math.min(rem, room);
          target.covered += take;
          rem -= take;
        }
      }
      for (const it of prizeItems) {
        if (rem <= 0) break;
        if (it.avail > ev.at) continue;
        const room = Math.max(0, itemCap(it) - it.covered - it.negConsumed);
        const take = Math.min(rem, room);
        it.covered += take;
        rem -= take;
      }
    } else {
      // Strictly partitioned: royalty withdrawals ONLY consume game/skill/adjustment entries.
      if (unabsorbedNeg > 0) unabsorbedNeg = consumeNeg(ev.at, unabsorbedNeg);
      let rem = ev.amount;
      for (const it of royaltyItems) {
        if (rem <= 0) break;
        if (it.avail > ev.at) continue;
        const room = Math.max(0, itemCap(it) - it.covered - it.negConsumed);
        const take = Math.min(rem, room);
        it.covered += take;
        rem -= take;
      }
    }
  }

  return items
    .filter((it): it is typeof it & { item: WithdrawnItem } => it.item === 'game' || it.item === 'skill' || it.item === 'prize')
    .map((it) => ({ ref: it.ref, item: it.item, left: it.left_, covered: it.covered, offset: it.negConsumed, project_id: it.project_id, status: it.status, risk_hold: it.risk_hold, hold_free_pence: it.hold_free_pence }));
}

/** After a withdrawal came back (risk review v1, P0-04): a held sale or held prize counts as paid only for what is still
 *  withdrawn from it, so the money a bank returned stays held instead of becoming available again. Never raises a sale's
 *  or prize's paid part. Returns how many items changed. */
export async function refreshHoldFree(env: Env, creatorId: string): Promise<number> {
  let n = 0;
  for (const r of await withdrawnBySale(env, creatorId)) {
    if (!(r.hold_free_pence > 0) || r.covered >= r.hold_free_pence) continue;
    const table = r.item === 'prize' ? 'jam_awards' : r.item === 'skill' ? 'skill_purchases' : 'purchases';
    const u = await env.DB.prepare(`UPDATE ${table} SET hold_free_pence = ? WHERE id = ? AND hold_free_pence = ?`).bind(r.covered, r.ref, r.hold_free_pence).run();
    if (u.meta.changes) n++;
  }
  return n;
}

/** Free email providers: sharing one of these is not a link between a buyer and a creator. */
const PUBLIC_MAIL = new Set(['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'yahoo.com', 'yahoo.co.uk', 'icloud.com', 'me.com', 'mac.com', 'aol.com', 'proton.me', 'protonmail.com', 'gmx.com', 'gmx.de', 'mail.com', 'yandex.com', 'qq.com', '163.com', '126.com', 'foxmail.com', 'naver.com', 'hanmail.net', 'daum.net', 'yahoo.co.jp', 'hotmail.co.uk', 'btinternet.com', 'zoho.com', 'fastmail.com', 'tutanota.com', 'hey.com']);

// ----- sale risk checks (v7.5 §3.1) ------------------------------------------------------------------------------------
// Every check below looks for a pattern that healthy sales do not show, and holds only the sales that show it: a game
// that sells a lot, or suddenly, is never held for its volume. A held sale's earnings wait for an admin (releaseRiskHold);
// the creator's other earnings are untouched. The checks:
//   at the sale       the buyer is linked to the creator (own account, private email domain, a recent creator sign-in
//                     network); one buyer paid for most of the creator's recent sales; the creator's dispute rate is high
//   at the charge     Stripe Radar rated the payment risky; the buyer paid with the creator's card; card testing
//   at a failure      card testing (many cards or failed payments from one buyer)

type RiskSettings = Pick<Settings, 'risk_mode_sale_same_network' | 'risk_mode_sale_same_domain' | 'risk_mode_sale_one_buyer' | 'risk_mode_sale_same_card' | 'risk_buyer_cards_per_day' | 'risk_buyer_failed_payments_per_day' | 'risk_one_buyer_percent' | 'risk_one_buyer_min_sales'>;
const DAY_MS = 86400000;
/** How far back a creator's sign-in network still links them to a buyer on the same network. */
const LINK_NETWORK_DAYS = 90;

/** SQL: sales matching `where` (on x, the sale, and o, its order) with who paid for each (a gift's payer, else the buyer),
 *  as (item, id, owner_id, payer, card_fp, created_at, risk_hold). Only paid sales. */
const salesByPayer = (where: string) => `SELECT 'game' AS item, x.id, x.owner_id, COALESCE(o.user_id, x.gifted_by, x.user_id) AS payer, x.card_fp, x.created_at, x.risk_hold FROM purchases x LEFT JOIN orders o ON o.id = x.order_id WHERE x.status = 'paid' AND ${where.replace(/\bGIFT\b/g, 'x.gifted_by')}
  UNION ALL SELECT 'skill', x.id, x.owner_id, COALESCE(o.user_id, x.user_id), x.card_fp, x.created_at, x.risk_hold FROM skill_purchases x LEFT JOIN orders o ON o.id = x.order_id WHERE x.status = 'paid' AND ${where.replace(/\bGIFT\b/g, 'NULL')}`;

/** Holds each of these sales that is not held already (one reason per sale; the first one is kept). */
async function holdAll(env: Env, rows: { item: Item; id: string; risk_hold?: string | null }[], reason: string): Promise<void> {
  for (const r of rows) if (!r.risk_hold || r.risk_hold.startsWith('resolved:') || r.risk_hold === RISK_PENDING) await holdSale(env, r.item, r.id, reason);
}

/**
 * The checks run when a sale is recorded. The buyer–creator link holds this sale; one buyer paying for most of a creator's
 * week holds that buyer's sales of the week; a high dispute rate holds the creator's new sale. Card testing is looked at
 * too, from the failed payments already known. Returns the reason this sale was held, or null.
 */
export async function riskCheck(env: Env, s: RiskSettings, item: Item, purchaseId: string): Promise<string | null> {
  const it = ITEM[item];
  const p = await env.DB.prepare(`SELECT x.id, x.user_id, x.owner_id, x.created_at, ${item === 'game' ? 'x.gifted_by' : 'NULL AS gifted_by'}, o.buyer_ip_hash, o.user_id AS payer FROM ${it.table} x LEFT JOIN orders o ON o.id = x.order_id WHERE x.id = ?`).bind(purchaseId)
    .first<{ id: string; user_id: string; owner_id: string; created_at: number; gifted_by?: string | null; buyer_ip_hash: string | null; payer: string | null }>();
  if (!p) return null;
  const buyer = p.payer || p.gifted_by || p.user_id, t = p.created_at;
  // every link fact is recorded on the sale for the risk model (src/risk.ts); its mode decides whether it also holds
  const [b, c] = await Promise.all([buyer, p.owner_id].map((id) => env.DB.prepare('SELECT email, created_at FROM users WHERE id = ?').bind(id).first<{ email: string | null; created_at: number }>()));
  if (b?.created_at != null) await env.DB.prepare(`UPDATE ${it.table} SET buyer_account_age_h = ? WHERE id = ?`).bind(Math.max(0, Math.floor((t - b.created_at) / 3600000)), p.id).run();
  const dom = (e?: string | null) => String(e || '').toLowerCase().split('@')[1] || '';
  const facts: [string, string, string][] = [];
  if (buyer === p.owner_id || p.user_id === p.owner_id) facts.push(['buyer_is_creator', 'buyer is the creator', 'hold']);
  if (dom(b?.email) && dom(b?.email) === dom(c?.email) && !PUBLIC_MAIL.has(dom(b?.email))) facts.push(['same_domain', 'buyer and creator share an email domain', s.risk_mode_sale_same_domain]);
  // a network the creator signed in from recently (an old one may since be someone else's address)
  if (p.buyer_ip_hash && await env.DB.prepare('SELECT 1 FROM sessions WHERE user_id = ? AND ip_hash = ? AND created_at > ? UNION ALL SELECT 1 FROM account_signins WHERE user_id = ? AND ip_hash = ? AND at > ? LIMIT 1').bind(p.owner_id, p.buyer_ip_hash, t - LINK_NETWORK_DAYS * DAY_MS, p.owner_id, p.buyer_ip_hash, t - LINK_NETWORK_DAYS * DAY_MS).first()) facts.push(['same_network', 'buyer and creator share a network or device', s.risk_mode_sale_same_network]);
  for (const [flag] of facts) await flagSale(env, item, p.id, flag);
  await enqueueRisk(env, p.owner_id, 'sale');
  const reason: string | null = facts.find(([, , mode]) => mode === 'hold')?.[1] || null;
  if (reason) { await holdSale(env, item, p.id, reason); return reason; }
  // A creator's fraud reports and disputes are the risk model's (fraud_watch, fraud_cluster in src/risk.ts): counted by
  // different cards and payers, holding only the sales they name, never every new sale.
  return (await oneBuyerCheck(env, s, p.owner_id, buyer, t, p.id)) || (await buyerCardCheck(env, s, buyer, t, p.id));
}

/**
 * One buyer paid for most of a creator's sales in the last 7 days (their own copies and gifts): a few buyers cashing out
 * stolen cards, or a creator buying their own game through friends. Many different buyers, however many sales, never
 * match. The buyer's sales of the week are held. Returns the reason when `id` is among them.
 */
async function oneBuyerCheck(env: Env, s: RiskSettings, ownerId: string, _buyer: string, t: number, id: string): Promise<string | null> {
  if (!(s.risk_one_buyer_percent > 0) || s.risk_mode_sale_one_buyer !== 'hold') return null;
  const rows = (await env.DB.prepare(salesByPayer('x.owner_id = ?1 AND x.created_at > ?2 AND x.created_at <= ?3'))
    .bind(ownerId, t - 7 * DAY_MS, t).all<{ item: Item; id: string; payer: string; risk_hold: string | null }>()).results;
  if (rows.length < Math.max(2, s.risk_one_buyer_min_sales)) return null;
  // every payer is looked at, not only this sale's: a majority built up before the minimum was reached is still found
  const byPayer = new Map<string, typeof rows>();
  for (const r of rows) byPayer.set(r.payer, [...(byPayer.get(r.payer) || []), r]);
  let mineReason: string | null = null;
  for (const list of byPayer.values()) {
    if (list.length * 100 < s.risk_one_buyer_percent * rows.length) continue;
    const reason = `one buyer paid for ${list.length} of the creator's ${rows.length} sales in 7 days`;
    await holdAll(env, list, reason);
    if (list.some((r) => r.id === id)) mineReason = reason;
  }
  return mineReason;
}

/**
 * Card testing: one buyer paid or tried to pay with many different cards, or had many card payments fail, within 24
 * hours. Their sales in those 24 hours (with any creator) are held; nobody else's. Run at each sale, once a sale's card is
 * known, and at each failed payment. Returns the reason when `id` is among the held sales.
 */
export async function buyerCardCheck(env: Env, s: RiskSettings, buyer: string, t: number, id?: string): Promise<string | null> {
  if (!buyer || !(s.risk_buyer_cards_per_day > 0 || s.risk_buyer_failed_payments_per_day > 0)) return null;
  const since = t - DAY_MS, until = t + DAY_MS;
  const [sales, fails] = await Promise.all([
    env.DB.prepare(salesByPayer(`(x.user_id = ?1 OR GIFT = ?1 OR x.order_id IN (SELECT id FROM orders WHERE user_id = ?1 AND created_at > ?2 - ${DAY_MS})) AND COALESCE(o.user_id, GIFT, x.user_id) = ?1 AND x.created_at > ?2 AND x.created_at < ?3`)).bind(buyer, since, until).all<{ item: Item; id: string; card_fp: string | null; risk_hold: string | null; created_at: number }>(),
    env.DB.prepare('SELECT card_fp, created_at FROM payment_failures WHERE buyer_id = ? AND created_at > ? AND created_at < ?').bind(buyer, since, until).all<{ card_fp: string | null; created_at: number }>(),
  ]);
  // a true rolling 24 hours: each window ends at one event and holds the sales inside it when it reaches a threshold
  type Ev = { at: number; card: string | null; sale?: { item: Item; id: string; risk_hold: string | null } };
  const evs: Ev[] = [...sales.results.map((r) => ({ at: r.created_at, card: r.card_fp, sale: r })), ...fails.results.map((r) => ({ at: r.created_at, card: r.card_fp }))].sort((x, y) => x.at - y.at);
  const held = new Map<string, string>();
  for (let i = 0; i < evs.length; i++) {
    const win = evs.filter((e) => e.at > evs[i].at - DAY_MS && e.at <= evs[i].at);
    const cards = new Set(win.map((e) => e.card).filter(Boolean)).size, failed = win.filter((e) => !e.sale).length;
    let reason: string | null = null;
    if (s.risk_buyer_cards_per_day > 0 && cards >= s.risk_buyer_cards_per_day) reason = `card testing: the buyer used ${cards} different cards in 24 hours`;
    else if (s.risk_buyer_failed_payments_per_day > 0 && failed >= s.risk_buyer_failed_payments_per_day) reason = `card testing: ${failed} failed card payments by the buyer in 24 hours`;
    if (reason) for (const e of win) if (e.sale && !held.has(e.sale.id)) held.set(e.sale.id, reason);
  }
  for (const r of sales.results) { const reason = held.get(r.id); if (reason) await holdAll(env, [r], reason); }
  return id ? held.get(id) || null : null;
}

// Stripe Radar sets charge.outcome.risk_level on every assessed card payment: normal, elevated (allowed by default),
// highest (blocked by default unless a rule allows it), not_assessed or unknown. outcome.type is manual_review when a
// review rule or elevated risk sent it to the review queue (Radar for Fraud Teams only). risk_score is not used: it is
// only returned on some Radar plans. https://docs.stripe.com/radar/risk-evaluation
const RADAR_RANK: Record<string, number> = { normal: 0, elevated: 1, highest: 2 };

/**
 * What Stripe's charge says about a sale, once it is read: the card (held when the creator has paid with the same card,
 * and counted for card testing) and Radar's rating (held at or above the level set in risk_radar_hold, or when Radar put
 * the payment in manual review). Returns the reason this sale was held, or null.
 */
export async function chargeRiskCheck(env: Env, s: RiskSettings & Pick<Settings, 'risk_radar_hold'>, item: Item, purchaseId: string, c: { card?: string | null; riskLevel?: string | null; outcome?: string | null; threeDs?: string | null }): Promise<string | null> {
  const it = ITEM[item];
  const p = await env.DB.prepare(`SELECT x.id, x.owner_id, x.created_at, COALESCE(o.user_id, ${item === 'game' ? 'x.gifted_by, ' : ''}x.user_id) AS payer FROM ${it.table} x LEFT JOIN orders o ON o.id = x.order_id WHERE x.id = ?`).bind(purchaseId)
    .first<{ id: string; owner_id: string; created_at: number; payer: string }>();
  if (!p) return null;
  // the charge's facts for the risk model: Radar's rating (review when it queued the payment) and the 3D Secure result
  await env.DB.prepare(`UPDATE ${it.table} SET radar_level = ?, three_ds = ? WHERE id = ?`).bind(c.outcome === 'manual_review' ? 'review' : (c.riskLevel || null), c.threeDs || null, purchaseId).run();
  await recordAccountCard(env, p.payer, c.card, 'purchase');
  await enqueueRisk(env, p.owner_id, 'charge');
  if (c.card && await cardLinkCheck(env, item, purchaseId, c.card, s.risk_mode_sale_same_card)) return 'buyer and creator paid with the same card';
  const level = String(c.riskLevel || ''), want = RADAR_RANK[s.risk_radar_hold];
  if (s.risk_radar_hold !== 'off' && (c.outcome === 'manual_review' || (want !== undefined && (RADAR_RANK[level] ?? -1) >= want))) {
    const reason = c.outcome === 'manual_review' ? 'Stripe Radar put the payment in manual review' : `Stripe Radar rated the payment ${level} risk`;
    await holdSale(env, item, purchaseId, reason);
    return reason;
  }
  return c.card ? buyerCardCheck(env, s, p.payer, p.created_at, p.id) : null;
}

/** The card a sale was paid with, once known: kept on the sale, and the sale held when the creator has paid with the same
 *  card (v7.5 §3.1). */
export async function cardLinkCheck(env: Env, item: Item, purchaseId: string, fingerprint: string, mode: string = 'hold'): Promise<boolean> {
  const it = ITEM[item];
  const p = await env.DB.prepare(`SELECT owner_id FROM ${it.table} WHERE id = ?`).bind(purchaseId).first<{ owner_id: string }>();
  if (!p || !fingerprint) return false;
  await env.DB.prepare(`UPDATE ${it.table} SET card_fp = ? WHERE id = ?`).bind(fingerprint.slice(0, 64), purchaseId).run();
  const shared = await env.DB.prepare(`SELECT 1 FROM purchases WHERE user_id = ?1 AND card_fp = ?2 UNION ALL SELECT 1 FROM skill_purchases WHERE user_id = ?1 AND card_fp = ?2 UNION ALL SELECT 1 FROM account_cards WHERE user_id = ?1 AND card_fp = ?2 LIMIT 1`).bind(p.owner_id, fingerprint).first();
  if (!shared) return false;
  await flagSale(env, item, purchaseId, 'same_card');
  if (mode !== 'hold') return false;
  await holdSale(env, item, purchaseId, 'buyer and creator paid with the same card');
  return true;
}

/**
 * A card payment failed (Stripe's payment_intent.payment_failed): recorded once per attempt against the buyer of the
 * order, then the buyer is checked for card testing. Failures of a payment not made through an order here are ignored.
 */
export async function recordPaymentFailure(env: Env, s: RiskSettings, a: { eventId: string; paymentIntent: string; orderId?: string | null; card?: string | null; code?: string | null; at?: number }): Promise<boolean> {
  if (!a.orderId) return false;
  const o = await env.DB.prepare('SELECT user_id FROM orders WHERE id = ?').bind(a.orderId).first<{ user_id: string }>();
  if (!o) return false;
  const t = a.at ?? now();
  const r = await env.DB.prepare('INSERT OR IGNORE INTO payment_failures (id, buyer_id, order_id, payment_intent, card_fp, code, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(a.eventId.slice(0, 80), o.user_id, a.orderId, a.paymentIntent.slice(0, 80), a.card ? a.card.slice(0, 64) : null, a.code ? a.code.slice(0, 60) : null, t).run();
  if (r.meta.changes) await buyerCardCheck(env, s, o.user_id, t);
  if (r.meta.changes) await enqueueRisk(env, (await env.DB.prepare('SELECT owner_id FROM orders WHERE id = ?').bind(a.orderId).first<{ owner_id: string | null }>())?.owner_id, 'payment failed');
  return !!r.meta.changes;
}

/**
 * Part of a charge was refunded: each side gives back its part of the original split, in proportion to the amount refunded
 * (cumulative, so a replay or a later partial refund only moves the difference), and the buyer keeps the game.
 * `refundedCents` is everything refunded on the payment so far, in the order's own GBP amount (Stripe's amount_refunded on
 * the charge; a buyer who paid in their own currency is refunded by Stripe at the original rate).
 */
export async function partialRefund(env: Env, paymentIntent: string, refundedCents: number, chargeAmount?: number): Promise<boolean> {
  // A dispute opened between the read and the write (external review 2026-12-13: an inquiry and a £10 refund at once
  // took the refunded share twice, leaving £4.25 of £12.75) misses the guard below; the sale is then read again and the
  // refund takes the branch for a disputed sale.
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
    // event comes after the loss (retest 2026-12-14: it was dropped, leaving the creator the share of the refunded part)
    const p = await env.DB.prepare(`SELECT * FROM ${it.table} WHERE payment_intent = ? AND status IN ('paid', 'dispute_lost') ORDER BY status = 'paid' DESC LIMIT 1`).bind(paymentIntent).first<SaleRow & { dispute_open_at: number | null }>();
    if (!p) continue;
    const lost = p.status === 'dispute_lost';
    // Stripe's charge is in the order's own GBP integration amount; if a charge ever reports another total, its refunded
    // part is applied in proportion without rounding a partial foreign refund up to full or down to zero.
    const scaled = chargeAmount && chargeAmount > 0 && chargeAmount !== p.price_cents ? refundedCents * p.price_cents / chargeAmount : refundedCents;
    let want = Math.min(p.price_cents, Math.max(0, Math.round(scaled)));
    if (chargeAmount && chargeAmount > 0 && refundedCents > 0 && refundedCents < chargeAmount && p.price_cents > 1) {
      want = Math.min(p.price_cents - 1, Math.max(1, want));
    }
    // Both ways (audit R14/E04): a partial refund that succeeded and then failed or was cancelled lowers the refunded
    // total again, and the creator's share comes back by the same proportional rule that took it.
    if (!(p.price_cents > 0) || want === (p.refunded_cents || 0)) {
      // a replay of a refund already booked after a loss: the Worker may have stopped after the booking and before the
      // follow-up (review 2026-12-19), so the follow-up recorded with the booking is finished now (once)
      if (lost) await lateRefundFollowUp(env, item, p);
      return false;
    }
    if (want > (p.refunded_cents || 0)) await enqueueRisk(env, p.owner_id, 'partial refund');
    if (want >= p.price_cents && !lost) return refundPurchase(env, { id: p.id });
    // While a dispute or inquiry is open its hold already took back all of the creator's remaining share (2026-12-12
    // review, S1): the refund is only recorded on the sale. When the dispute closes in the seller's favour, disputeWon
    // gives back the share less what was refunded meanwhile; when it is lost, the share was taken back once, not twice.
    if (p.dispute_open_at && !lost) {
      const tok = crypto.randomUUID();
      const [upd] = await env.DB.batch([
        env.DB.prepare(`UPDATE ${it.table} SET refunded_cents = ?, refund_token = ? WHERE id = ? AND refunded_cents = ? AND status = 'paid' AND dispute_open_at IS NOT NULL`).bind(want, tok, p.id, p.refunded_cents || 0),
      ]);
      if (!upd.meta.changes) return 'retry';   // another change or a dispute came in between: read again
      return !!upd.meta.changes;
    }
    const promo = await loadSalePromo(env, p);
    const a = refundParts(p, p.refunded_cents || 0, promo?.savedTotal || 0), b = refundParts(p, want, promo?.savedTotal || 0), t = now(), tok = crypto.randomUUID();
    const dc = b.creator - a.creator, dp = b.platform - a.platform, dt = b.tax - a.tax, ds = b.subsidy - a.subsidy;
    const dPromo = promoDelta(promo, a, b);
    const guard = { sql: `EXISTS (SELECT 1 FROM ${it.table} WHERE id = ? AND refund_token = ?)`, args: [p.id, tok] };
    // Each change of the refunded total is its own event (keyed on the change's token), so a total that goes 0 → 400 → 0
    // → 400 books three changes; the guarded update on the total read lets only one caller make each change.
    const key = `${want}:${tok.slice(0, 8)}`, back = dc < 0;
    const [upd] = await env.DB.batch([
      lost
        // (booked here, so a late win does not book it again: dispute_refunded_cents moves with it)
        ? env.DB.prepare(`UPDATE ${it.table} SET refunded_cents = ?1, dispute_refunded_cents = ?1, refund_token = ?2 WHERE id = ?3 AND COALESCE(refunded_cents, 0) = ?4 AND status = 'dispute_lost'`).bind(want, tok, p.id, p.refunded_cents || 0)
        : env.DB.prepare(`UPDATE ${it.table} SET refunded_cents = ?, refund_token = ? WHERE id = ? AND refunded_cents = ? AND status = 'paid' AND dispute_open_at IS NULL`).bind(want, tok, p.id, p.refunded_cents || 0),
      // in the currency the share was credited in (external review 2026-12-13): a sale from before the GBP switch is
      // reduced in its own currency, as its full refund already was, never left at its whole share
      ...(dc !== 0 ? [env.DB.prepare(`INSERT OR IGNORE INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key, buyer_country)
          SELECT ?, ?, ?, ?, ?, MAX(COALESCE((SELECT MAX(available_at) FROM creator_ledger WHERE ref = ? AND kind IN (${SHARE_KINDS})), 0), ?), ?, COALESCE((SELECT MIN(currency) FROM creator_ledger WHERE ref = ? AND kind IN (${SHARE_KINDS})), ?), ?, COALESCE(?, (SELECT MIN(buyer_country) FROM creator_ledger WHERE ref = ? AND kind IN (${SHARE_KINDS}))) WHERE ${guard.sql}
          AND (SELECT COUNT(DISTINCT currency) FROM creator_ledger WHERE ref = ? AND kind IN (${SHARE_KINDS})) = 1`)
        .bind(p.owner_id, back ? 'refund_failed' : 'partial_refund', -dc, p.id, back ? 'Refund failed, share restored' : 'Partly refunded sale', p.id, t, t, p.id, String(p.currency || CURRENCY).toLowerCase(), `partial_refund:${key}:${p.id}`, normalizeCountry(p.buyer_country), p.id, ...guard.args, p.id)] : []),
      ...(p.currency === CURRENCY ? journal(env, p.id, `partial_refund:${key}`, [['creator_payable', dc], ['platform_commission', dp], ['tax_payable', dt], ['platform_subsidy', -ds], ['stripe_clearing', -(dc + dp + dt - ds)]], { guard, at: t }) : []),
      ...promoRollbackStmt(env, promo, dPromo, guard),
      ...(lost ? [] : [env.DB.prepare(`UPDATE orders SET status = 'partially_refunded' WHERE id = (SELECT order_id FROM ${it.table} WHERE id = ? AND refund_token = ?)`).bind(p.id, tok)]),
      ...(lost && want > (p.refunded_cents || 0) ? lateRefundStmts(env, item, p, want, tok, t) : []),
    ]);
    if (!upd.meta.changes) return 'retry';   // another change or a dispute came in between: read again
    if (lost) await lateRefundFollowUp(env, item, p);
    if (lost && want < (p.refunded_cents || 0)) await refundBackAfterLoss(env, item, p as SaleRow & { dispute_amount?: number | null; dispute_ref?: string | null }, want, t);
    return !!upd.meta.changes;
  }
  return false;
}

type LostSale = SaleRow & { dispute_amount?: number | null; dispute_ref?: string | null; payment_intent?: string | null };
const lateKey = (saleId: string) => `late_refund:${saleId}:`;

/**
 * A refund that lands after a partial chargeback was lost (review 2026-12-15 Z6): the buyer kept the game as a
 * no-charge copy because they had taken back only part of the price. With this refund they may have everything back:
 * then the copy is taken back (access ends) and the admins are told; otherwise the copy stays and the admins are told to
 * decide again, since the part the buyer paid for is now smaller.
 *
 * Written in the same batch as the refund's booking (review 2026-12-19: a Worker that stopped between the booking and
 * the take-back left the copy with the buyer for good, as every replay saw the refund already booked): the take-back
 * itself, guarded on the booking's token, and a pending follow-up (ending access, telling the admins) that
 * lateRefundFollowUp claims once, after the batch or on a replay.
 */
function lateRefundStmts(env: Env, item: Item, p: LostSale, refunded: number, tok: string, t: number): D1PreparedStatement[] {
  if (item !== 'game') return [];
  const disputed = p.currency === CURRENCY && p.dispute_amount != null && p.dispute_amount > 0 ? p.dispute_amount : null;
  const guard = 'EXISTS (SELECT 1 FROM purchases WHERE id = ?4 AND refund_token = ?2)';
  return [
    ...(disputed == null || refunded + disputed >= p.price_cents ? [env.DB.prepare(`UPDATE purchases SET status = 'refunded', refunded_at = ?1, refund_token = ?2
        WHERE provider = 'chargeback_kept' AND provider_ref = ?3 AND status = 'paid' AND ${guard}
        ${disputed == null ? 'AND (SELECT COALESCE(SUM(amount_cents), 0) FROM creator_ledger WHERE ref = ?4) <= 0' : ''}`).bind(t, tok, `kept:${p.id}`, p.id)] : []),
    // n = 1: the follow-up is still to be done (a remembered fact in rate_limits, kept a year)
    env.DB.prepare(`INSERT OR IGNORE INTO rate_limits (k, n, reset_at) SELECT ?1, 1, ?3 WHERE EXISTS (SELECT 1 FROM purchases WHERE id = ?4 AND refund_token = ?2)`)
      .bind(lateKey(p.id) + tok, tok, t + 365 * 86400_000, p.id),
  ];
}

/** Finishes each pending follow-up of a late refund once: ends access when the copy was taken back, and tells the admins. */
async function lateRefundFollowUp(env: Env, item: Item, p: LostSale): Promise<void> {
  if (item !== 'game') return;
  const pending = (await env.DB.prepare("SELECT k FROM rate_limits WHERE k > ?1 AND k < ?1 || '~' AND n = 1").bind(lateKey(p.id)).all<{ k: string }>()).results;
  for (const { k } of pending) {
    const claimed = await env.DB.prepare('UPDATE rate_limits SET n = 0 WHERE k = ? AND n = 1').bind(k).run();
    if (!claimed.meta.changes) continue;
    const tok = k.slice(lateKey(p.id).length);
    const sale = await env.DB.prepare('SELECT * FROM purchases WHERE id = ?').bind(p.id).first<LostSale>();
    if (!sale) continue;
    const refunded = sale.refunded_cents || 0;
    const disputed = sale.currency === CURRENCY && sale.dispute_amount != null && sale.dispute_amount > 0 ? sale.dispute_amount : null;
    const copy = await env.DB.prepare("SELECT id, status, refund_token FROM purchases WHERE provider = 'chargeback_kept' AND provider_ref = ?").bind(`kept:${p.id}`)
      .first<{ id: string; status: string; refund_token: string | null }>();
    const taken = !!copy && copy.status === 'refunded' && copy.refund_token === tok;
    if (taken) await endAccess(env, sale, now());
    if (!taken && copy?.status !== 'paid') continue;
    await moneyAlertMail(env, 'a refund landed after a partial chargeback was lost', [
      `Sale ${sale.id} (${sale.payment_intent}): a refund recorded after dispute ${sale.dispute_ref || ''} was lost brings the refunded total to ${refunded} of ${sale.price_cents} pence${disputed != null ? `, with ${disputed} taken back by the chargeback` : ''}.`,
      taken ? 'The buyer now has the whole price back, so their no-charge copy was taken back and access ended.'
        : `The buyer still keeps the game as a no-charge copy (purchase ${copy!.id}). Decide again whether they keep it: Take back on that purchase in Admin > purchases.`,
    ]).catch(() => 0);
  }
}

/**
 * A refund of a sale whose partial chargeback was lost failed after it had succeeded (review 2026-12-19 B7): the money
 * came back to the platform, so the buyer again has back only part of the price. If that refund had taken their
 * no-charge copy back (lateRefundStmts), the copy is given back, as the partial loss decided; the admins are told.
 */
async function refundBackAfterLoss(env: Env, item: Item, p: SaleRow & { dispute_amount?: number | null; dispute_ref?: string | null; payment_intent?: string | null }, refunded: number, t: number): Promise<void> {
  if (item !== 'game') return;
  const disputed = p.currency === CURRENCY && p.dispute_amount != null && p.dispute_amount > 0 ? p.dispute_amount : null;
  if (disputed == null || refunded + disputed >= p.price_cents) return;
  const back = await env.DB.prepare(`UPDATE purchases SET status = 'paid', refunded_at = NULL WHERE provider = 'chargeback_kept' AND provider_ref = ? AND status = 'refunded'
      AND NOT EXISTS (SELECT 1 FROM purchases o WHERE o.user_id = purchases.user_id AND o.project_id = purchases.project_id AND o.status = 'paid')`).bind(`kept:${p.id}`).run();
  if (!back.meta.changes) return;
  await moneyAlertMail(env, 'a refund failed after a partial chargeback was lost', [
    `Sale ${p.id} (${p.payment_intent}): a refund made after dispute ${p.dispute_ref || ''} was lost failed, so the refunded total is back to ${refunded} of ${p.price_cents} pence, with ${disputed} taken back by the chargeback.`,
    'The buyer\'s no-charge copy, taken back when the refund succeeded, was given back. Check the sale against Stripe and decide again whether they keep it: Take back on that purchase in Admin > purchases.',
  ]).catch(() => 0);
}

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
 * selling needs no payout profile, tax form or identity check (those are required before linking a payout account or
 * withdrawing). Only hard account, legal and safety stops prevent selling:
 * - a suspended or inactive account (users.status != 'active');
 * - a confirmed sanctions match (payout_profiles.sanctions_status = 'blocked', external review 2026-12-13);
 * - an L4 risk finding (risk_cases.finding_level >= 4: sanctions, minors).
 */
export async function sellerBlock(env: Env, ownerId: string): Promise<AppError | null> {
  const r = await env.DB.prepare(`SELECT u.status,
      (SELECT sanctions_status FROM payout_profiles pp WHERE pp.user_id = u.id) AS sanctions_status,
      (SELECT finding_level FROM risk_cases rc WHERE rc.creator_id = u.id) AS finding_level
    FROM users u WHERE u.id = ?`).bind(ownerId)
    .first<{ status: string | null; sanctions_status: string | null; finding_level: number | null }>();
  if (!r || r.status !== 'active') return new AppError(403, 'This account is suspended, so its games and build skills cannot be sold.', 'account_suspended');
  if (r.sanctions_status === 'blocked' || (r.finding_level != null && r.finding_level >= 4)) {
    return new AppError(409, 'Your games and build skills cannot be sold on this platform. Contact the platform if you think this is wrong.', 'seller_barred');
  }
  return null;
}

/** Whether a creator can set a price on a game or a build skill: see sellerBlock. Free games and free build skills need none. */
export async function requireSeller(env: Env, ownerId: string): Promise<void> {
  const e = await sellerBlock(env, ownerId);
  if (e) throw e;
}

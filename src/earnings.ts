// Creator sales (payments v7.3, docs/payments-gbp.md). Horylo LLC sells every game, gift and build skill on its own Stripe
// account, in GBP, and owes the creator their share of each sale: the discounted, pre-tax GBP price less one platform
// commission locked on the order (15% standard, 8% for an Open Implementation game; src/money.ts). The commission covers
// the Stripe and Wise fees Horylo pays, so no fee is ever taken from the creator's share, now or later. A purchase row
// records what was sold, to whom, the platform's part (fee_cents), the creator's part (net_cents), the tax (tax_cents),
// the locked rate (commission_bps, fee_policy) and what Stripe actually charged the buyer (presentment_*). Amounts are
// minor units of the row's currency: GBP pence for every sale since v7.3.
import { AppError, type Env } from './env';
import type { Settings } from './settings';
import { CURRENCY, FEE_POLICY, commissionBps, refundShare, split, type CommissionSettings } from './money';
import { now } from './util';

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
const ITEM = {
  game: { table: 'purchases', counter: 'sales', kind: 'sale', note: 'Sale of' },
  skill: { table: 'skill_purchases', counter: 'skill_sales', kind: 'skill_sale', note: 'Skill sale of' },
} as const;

/** Seconds this player has spent in a game's live sessions, free trial included, measured by the platform alone: each
 *  session counts from the moment the platform started it (server clock) to the last check-in of the page that showed
 *  the game (src/play-clock.ts), on the platform's own origin. Nothing the game sends (its heartbeats, its own service
 *  calls, what it says about its play time) is used, so a game can neither make itself refundable by under-reporting nor
 *  block a refund by keeping a session alive after the player left. */
export async function playedSeconds(env: Env, userId: string, projectId: string): Promise<number> {
  const r = await env.DB.prepare("SELECT COALESCE(SUM((COALESCE(seen_at, started_at) - started_at) / 1000), 0) AS s FROM plays WHERE user_id = ? AND project_id = ? AND env = 'live'")
    .bind(userId, projectId).first<{ s: number }>();
  return Math.round(r?.s || 0);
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
  stripeAccount?: string | null;
  item?: Item;
  giftedBy?: string | null;
  /** what Stripe actually charged the buyer (Adaptive Pricing): evidence only */
  presentment?: { currency: string; amount: number } | null;
}

/** Records a paid purchase and credits the creator's GBP share to their ledger, held for the review period (src/payouts.ts
 *  pays it out). Idempotent on providerRef: returns false if it already existed. */
export async function recordPurchase(env: Env, s: Settings, a: Sale): Promise<boolean> {
  const it = ITEM[a.item || 'game'];
  if (await env.DB.prepare(`SELECT 1 FROM ${it.table} WHERE provider_ref = ?`).bind(a.providerRef).first()) return false;
  const currency = String(a.currency || CURRENCY).toLowerCase(), gbp = currency === CURRENCY;
  const price = Math.max(0, Math.round(a.priceCents)), tax = Math.max(0, Math.min(price, Math.round(a.taxCents || 0)));
  const subsidy = gbp ? Math.max(0, Math.round(a.subsidyPence || 0)) : 0, base = price - tax + subsidy;
  const bps = a.commissionBps ?? commissionBps(s as CommissionSettings, a.item === 'skill' ? 'skill' : a.giftedBy ? 'gift' : 'game', !!a.openImplementation);
  // a record in another currency (a Checkout opened before the switch to GBP) keeps its money as evidence; its creator
  // share is settled by hand under the cutover plan, never relabelled as pence
  const { platform, creator } = gbp ? split(base, bps) : { platform: base, creator: 0 };
  const t = now(), id = (a.item === 'skill' ? 'spur_' : 'pur_') + crypto.randomUUID().replace(/-/g, '').slice(0, 20), until = t + holdMs(s);
  const note = `${a.giftedBy && a.item !== 'skill' ? 'Gift sale of' : it.note} ${a.title}`.slice(0, 200);
  const cols = 'id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, processing_cents, provider, provider_ref, payment_intent, stripe_account, status, created_at, currency, order_id, commission_bps, fee_policy, tax_cents, presentment_currency, presentment_amount';
  const vals = [id, a.userId, a.projectId, a.ownerId, price, platform, creator, null, a.provider, a.providerRef, a.paymentIntent || null, null, 'paid', t, currency, a.orderId || null, bps, gbp ? (a.feePolicy || FEE_POLICY) : 'legacy', tax, a.presentment?.currency?.toLowerCase() || null, a.presentment?.amount ?? null];
  const ev = [a.paymentIntent, a.presentment ? `presentment ${a.presentment.amount} ${a.presentment.currency}` : null].filter(Boolean).join(' ') || null;
  await env.DB.batch([
    // a gift (a game only) is the recipient's purchase, with the friend who paid in gifted_by
    a.giftedBy && a.item !== 'skill'
      ? env.DB.prepare(`INSERT INTO purchases (${cols}, gifted_by) VALUES (${vals.map(() => '?').join(', ')}, ?)`).bind(...vals, a.giftedBy)
      : env.DB.prepare(`INSERT INTO ${it.table} (${cols}) VALUES (${vals.map(() => '?').join(', ')})`).bind(...vals),
    ...(gbp && creator > 0 ? [env.DB.prepare('INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(a.ownerId, it.kind, creator, id, note, until, t, CURRENCY, `${it.kind}:${id}`)] : []),
    ...(gbp && price > 0 ? journal(env, id, 'sale', [['stripe_clearing', price], ['platform_subsidy', subsidy], ['creator_payable', -creator], ['platform_commission', -platform], ['tax_payable', -tax]], { evidence: ev, at: t }) : []),
    env.DB.prepare(`UPDATE projects SET ${it.counter} = ${it.counter} + 1 WHERE id = ?`).bind(a.projectId),
    ...(a.orderId ? [env.DB.prepare("UPDATE orders SET status = 'paid', paid_at = ? WHERE id = ? AND status = 'open'").bind(t, a.orderId)] : []),
  ]);
  return true;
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

type SaleRow = { id: string; user_id: string; owner_id: string; project_id: string; price_cents: number; fee_cents: number; net_cents: number; tax_cents: number; refunded_cents: number; currency: string; status: string };

/** What a cumulative refund of `refunded` (of the order's own amount) takes back from each side of the original split. */
function refundParts(p: SaleRow, refunded: number) {
  const charged = p.price_cents, r = Math.min(charged, Math.max(0, refunded));
  // Cumulative and deterministic (v7.3 §5): the creator's part and the tax are rounded down in proportion, a
  // HearthCade-funded discount (the shares add up to more than the buyer paid) is given back in proportion too, and the
  // platform's commission takes the rounding, so a complete refund reverses exactly the original entries.
  const creator = refundShare(p.net_cents, charged, r, 0), tax = refundShare(p.tax_cents || 0, charged, r, 0);
  const subsidy = refundShare(Math.max(0, p.net_cents + p.fee_cents + (p.tax_cents || 0) - p.price_cents), charged, r, 0);
  return { refunded: r, creator, tax, subsidy, platform: r - creator - tax + subsidy };
}

/** Reverses a purchase (a game or a build skill) after a refund succeeded in full: access goes and what remains of both
 *  shares of the original split is taken back. */
export async function refundPurchase(env: Env, where: { paymentIntent?: string; id?: string }): Promise<boolean> {
  return await reversePurchase(env, 'game', where, 'refunded') || reversePurchase(env, 'skill', where, 'refunded');
}

/** A buyer disputed the charge: access goes and the sale's shares are taken back until the dispute is decided. The
 *  dispute fee is the platform's expense (/legal/creators §7). */
export async function disputePurchase(env: Env, paymentIntent: string, disputeId?: string): Promise<boolean> {
  return await reversePurchase(env, 'game', { paymentIntent }, 'disputed', disputeId) || reversePurchase(env, 'skill', { paymentIntent }, 'disputed', disputeId);
}

async function reversePurchase(env: Env, item: Item, where: { paymentIntent?: string; id?: string }, status: 'refunded' | 'disputed', disputeId?: string): Promise<boolean> {
  const it = ITEM[item], kind = status === 'refunded' ? 'refund' : 'dispute';
  const p = await env.DB.prepare(`SELECT * FROM ${it.table} WHERE ${where.id ? 'id = ?' : 'payment_intent = ?'} AND status = 'paid'`).bind(where.id || where.paymentIntent).first<SaleRow>();
  if (!p) return false;
  const t = now(), tok = crypto.randomUUID(), guard = { sql: `EXISTS (SELECT 1 FROM ${it.table} WHERE id = ? AND refund_token = ?)`, args: [p.id, tok] };
  const gbp = p.currency === CURRENCY;
  // each event keys its own entries: a full refund happens once per sale, each Stripe dispute once (a sale can be
  // disputed again after a won dispute, and that second dispute takes the shares back again)
  const dref = status === 'disputed' ? String(disputeId || `${p.id}.${tok}`).slice(0, 80) : null;
  const ev = dref ? `dispute:${dref}` : `refund:${tok}`;
  // what is left of each share after earlier partial refunds; a dispute does not change refunded_cents
  const before = refundParts(p, p.refunded_cents || 0);
  const full = refundParts(p, p.price_cents);
  const rest = { creator: full.creator - before.creator, platform: full.platform - before.platform, tax: full.tax - before.tax, subsidy: full.subsidy - before.subsidy, gross: p.price_cents - before.refunded };
  // One transaction, guarded on the purchase still being paid: a webhook and an admin refunding at once count it once.
  const [upd] = await env.DB.batch([
    env.DB.prepare(`UPDATE ${it.table} SET status = ?, refunded_at = ?, refund_token = ?, dispute_ref = COALESCE(?, dispute_ref)${status === 'refunded' ? ', refunded_cents = price_cents' : ''} WHERE id = ? AND status = 'paid'`).bind(status, t, tok, dref, p.id),
    // what is still credited for the sale is taken back, on the sale's own review period (or now, once it has passed);
    // once paid out, it is carried as an offset against future earnings (the balance goes below zero)
    env.DB.prepare(`INSERT OR IGNORE INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key)
        SELECT ?1, ?2, -SUM(amount_cents), ?3, ?4, MAX(MAX(available_at), ?5), ?5, ?6, ?8 FROM creator_ledger WHERE ref = ?3
        HAVING SUM(amount_cents) > 0 AND EXISTS (SELECT 1 FROM ${it.table} WHERE id = ?3 AND refund_token = ?7)`)
      .bind(p.owner_id, kind, p.id, status === 'refunded' ? 'Refunded sale' : 'Disputed sale (chargeback)', t, CURRENCY, tok, `${ev}:${p.id}`),
    ...(gbp && rest.gross > 0 ? journal(env, p.id, ev, [['creator_payable', rest.creator], ['platform_commission', rest.platform], ['tax_payable', rest.tax], ['platform_subsidy', -rest.subsidy], ['stripe_clearing', -(rest.creator + rest.platform + rest.tax - rest.subsidy)]], { guard, at: t }) : []),
    env.DB.prepare(`UPDATE projects SET ${it.counter} = MAX(0, ${it.counter} - 1) WHERE id = ? AND EXISTS (SELECT 1 FROM ${it.table} WHERE id = ? AND refund_token = ?)`).bind(p.project_id, p.id, tok),
    // an open refund request for this sale is settled by it: refunded (by the request, an admin or the Stripe Dashboard),
    // or closed when the buyer disputed the charge instead
    env.DB.prepare("UPDATE refund_requests SET status = ?, decided_at = COALESCE(decided_at, ?), decided_by = COALESCE(decided_by, 'payment') WHERE purchase_id = ? AND status IN ('pending', 'refunding') AND EXISTS (SELECT 1 FROM purchases WHERE id = ? AND refund_token = ?)")
      .bind(status === 'refunded' ? 'refunded' : 'closed', t, p.id, p.id, tok),
    env.DB.prepare(`UPDATE orders SET status = ? WHERE id = (SELECT order_id FROM ${it.table} WHERE id = ? AND refund_token = ?)`).bind(status, p.id, tok),
  ]);
  // A refunded or disputed game ends the buyer's open play sessions at once (audit L7), unless they own it another way
  // (a second purchase, a bundle or a kept free copy): the session binding refuses a play marked 'revoked'.
  if (upd.meta.changes && item === 'game' && p.user_id && !(await owns(env, p.user_id, p.project_id))) {
    await env.DB.prepare("UPDATE plays SET login_id = 'revoked' WHERE user_id = ? AND project_id = ? AND env = 'live' AND kind = 'player' AND last_beat_at > ?").bind(p.user_id, p.project_id, t - 7 * 3600_000).run().catch(() => {});
    // At scale the player's clock confirms a session's binding once a minute: make it look again on the very next
    // heartbeat or check-in, so a game left open is stopped within seconds, not a minute later.
    if (env.PLAY_CLOCK) await import('./clock-do').then(({ playClock }) => playClock(env, p.user_id).recheck(p.project_id)).catch(() => {});
  }
  return !!upd.meta.changes;
}

/**
 * A full refund that had succeeded failed afterwards (Stripe's refund moved to failed or canceled): the money stayed with
 * the platform, so the sale counts again. The refund's own entries are reversed once, the sale goes back to paid (with
 * any earlier partial refund still in force) and the buyer has the game again. Returns whether it was restored.
 */
export async function restoreRefund(env: Env, purchaseId: string): Promise<boolean> {
  for (const item of ['game', 'skill'] as Item[]) {
    const it = ITEM[item];
    const p = await env.DB.prepare(`SELECT * FROM ${it.table} WHERE id = ? AND status = 'refunded'`).bind(purchaseId).first<SaleRow & { refund_token: string | null }>();
    if (!p) continue;
    if (!p.refund_token) return false;
    const old = p.refund_token, tok = crypto.randomUUID(), t = now();
    const lines = (await env.DB.prepare('SELECT account, amount FROM finance_journal WHERE entry = ?').bind(`${p.id}:refund:${old}`).all<{ account: string; amount: number }>()).results;
    const prior = (await env.DB.prepare("SELECT MAX(CAST(substr(kind, 16) AS INTEGER)) AS n FROM finance_journal WHERE ref = ? AND kind LIKE 'partial_refund:%'").bind(p.id).first<{ n: number | null }>())?.n || 0;
    const guard = { sql: `EXISTS (SELECT 1 FROM ${it.table} WHERE id = ? AND refund_token = ?)`, args: [p.id, tok] };
    const [upd] = await env.DB.batch([
      env.DB.prepare(`UPDATE ${it.table} SET status = 'paid', refunded_at = NULL, refunded_cents = ?, refund_token = ? WHERE id = ? AND status = 'refunded' AND refund_token = ?`).bind(prior, tok, p.id, old),
      env.DB.prepare(`INSERT OR IGNORE INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key)
          SELECT user_id, 'refund_failed', -amount_cents, ref, 'Refund failed, sale restored', MAX(available_at, ?1), ?1, currency, ?2 FROM creator_ledger WHERE event_key = ?3 AND EXISTS (SELECT 1 FROM ${it.table} WHERE id = ?4 AND refund_token = ?5)`)
        .bind(t, `refund_failed:${old}:${p.id}`, `refund:${old}:${p.id}`, p.id, tok),
      ...journal(env, p.id, `refund_failed:${old}`, lines.map((l) => [l.account, -l.amount] as JournalLine), { guard, at: t }),
      env.DB.prepare(`UPDATE projects SET ${it.counter} = ${it.counter} + 1 WHERE id = ? AND EXISTS (SELECT 1 FROM ${it.table} WHERE id = ? AND refund_token = ?)`).bind(p.project_id, p.id, tok),
      env.DB.prepare(`UPDATE orders SET status = ? WHERE id = (SELECT order_id FROM ${it.table} WHERE id = ? AND refund_token = ?)`).bind(prior > 0 ? 'partially_refunded' : 'paid', p.id, tok),
    ]);
    return !!upd.meta.changes;
  }
  return false;
}

/**
 * A dispute was decided for the seller (or an inquiry closed): the sale counts again, both shares come back once, and the
 * buyer's access comes back unless they bought the game again meanwhile.
 */
export async function disputeWon(env: Env, paymentIntent: string, disputeId?: string): Promise<boolean> {
  return await disputeWonOf(env, 'game', paymentIntent, disputeId) || disputeWonOf(env, 'skill', paymentIntent, disputeId);
}
async function disputeWonOf(env: Env, item: Item, paymentIntent: string, disputeId?: string): Promise<boolean> {
  const it = ITEM[item];
  const p = await env.DB.prepare(`SELECT * FROM ${it.table} WHERE payment_intent = ? AND status = 'disputed'`).bind(paymentIntent).first<SaleRow & { dispute_ref: string | null }>();
  // only the outcome of the dispute that is open reverses it (a late event for an earlier dispute changes nothing)
  if (!p || !p.dispute_ref || (disputeId && disputeId !== p.dispute_ref)) return false;
  const t = now(), tok = crypto.randomUUID(), dref = p.dispute_ref;
  const lines = (await env.DB.prepare("SELECT account, amount FROM finance_journal WHERE entry = ?").bind(`${p.id}:dispute:${dref}`).all<{ account: string; amount: number }>()).results;
  const [restored] = await env.DB.batch([
    env.DB.prepare(`UPDATE ${it.table} SET status = CASE WHEN EXISTS (SELECT 1 FROM ${it.table} o WHERE o.user_id = ?1 AND o.project_id = ?2 AND o.status = 'paid') THEN 'dispute_won' ELSE 'paid' END, refunded_at = NULL, refund_token = ?4 WHERE id = ?3 AND status = 'disputed'`).bind(p.user_id, p.project_id, p.id, tok),
    env.DB.prepare("INSERT OR IGNORE INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) SELECT ?1, 'dispute_won', -amount_cents, ?2, 'Dispute won, sale restored', MAX(available_at, ?3), ?3, currency, ?5 FROM creator_ledger WHERE event_key = ?4 AND EXISTS (SELECT 1 FROM " + it.table + " WHERE id = ?2 AND refund_token = ?6)").bind(p.owner_id, p.id, t, `dispute:${dref}:${p.id}`, `dispute_won:${dref}:${p.id}`, tok),
    ...journal(env, p.id, `dispute_won:${dref}`, lines.map((l) => [l.account, -l.amount] as JournalLine), { guard: { sql: `EXISTS (SELECT 1 FROM ${it.table} WHERE id = ? AND refund_token = ?)`, args: [p.id, tok] }, at: t }),
    env.DB.prepare(`UPDATE projects SET ${it.counter} = ${it.counter} + 1 WHERE id = ? AND EXISTS (SELECT 1 FROM ${it.table} WHERE id = ? AND status = 'paid')`).bind(p.project_id, p.id),
  ]);
  return !!restored.meta.changes;
}

/**
 * A dispute was decided for the buyer: the sale stays reversed for good, and the order shows it as lost instead of
 * disputed. Access, sales counts and totals were already taken back when the dispute opened (reversePurchase), and every
 * check that grants access reads status 'paid', so only the label changes. Idempotent.
 */
export async function disputeLost(env: Env, paymentIntent: string): Promise<boolean> {
  for (const item of ['game', 'skill'] as Item[]) {
    const r = await env.DB.prepare(`UPDATE ${ITEM[item].table} SET status = 'dispute_lost' WHERE payment_intent = ? AND status = 'disputed'`).bind(paymentIntent).run();
    if (r.meta.changes) return true;
  }
  return false;
}

/**
 * Part of a charge was refunded: each side gives back its part of the original split, in proportion to the amount refunded
 * (cumulative, so a replay or a later partial refund only moves the difference), and the buyer keeps the game.
 * `refundedCents` is everything refunded on the payment so far, in the order's own GBP amount (Stripe's amount_refunded on
 * the charge; a buyer who paid in their own currency is refunded by Stripe at the original rate).
 */
export async function partialRefund(env: Env, paymentIntent: string, refundedCents: number, chargeAmount?: number): Promise<boolean> {
  for (const item of ['game', 'skill'] as Item[]) {
    const it = ITEM[item];
    const p = await env.DB.prepare(`SELECT * FROM ${it.table} WHERE payment_intent = ? AND status = 'paid' AND stripe_account IS NULL`).bind(paymentIntent).first<SaleRow>();
    if (!p) continue;
    // Stripe's charge is in the order's own GBP integration amount; if a charge ever reports another total, its refunded
    // part is applied in proportion
    const scaled = chargeAmount && chargeAmount > 0 && chargeAmount !== p.price_cents ? refundedCents * p.price_cents / chargeAmount : refundedCents;
    const want = Math.min(p.price_cents, Math.max(0, Math.round(scaled)));
    if (!(p.price_cents > 0) || want <= (p.refunded_cents || 0)) return false;
    if (want >= p.price_cents) return refundPurchase(env, { id: p.id });
    const a = refundParts(p, p.refunded_cents || 0), b = refundParts(p, want), t = now(), tok = crypto.randomUUID();
    const dc = b.creator - a.creator, dp = b.platform - a.platform, dt = b.tax - a.tax, ds = b.subsidy - a.subsidy;
    const guard = { sql: `EXISTS (SELECT 1 FROM ${it.table} WHERE id = ? AND refund_token = ?)`, args: [p.id, tok] };
    const [upd] = await env.DB.batch([
      env.DB.prepare(`UPDATE ${it.table} SET refunded_cents = ?, refund_token = ? WHERE id = ? AND refunded_cents = ? AND status = 'paid'`).bind(want, tok, p.id, p.refunded_cents || 0),
      ...(p.currency === CURRENCY && dc > 0 ? [env.DB.prepare(`INSERT OR IGNORE INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key)
          SELECT ?, 'partial_refund', ?, ?, 'Partly refunded sale', MAX(COALESCE((SELECT MAX(available_at) FROM creator_ledger WHERE ref = ? AND kind IN (${SHARE_KINDS})), 0), ?), ?, ?, ? WHERE ${guard.sql}`)
        .bind(p.owner_id, -dc, p.id, p.id, t, t, CURRENCY, `partial_refund:${want}:${p.id}`, ...guard.args)] : []),
      ...(p.currency === CURRENCY ? journal(env, p.id, `partial_refund:${want}`, [['creator_payable', dc], ['platform_commission', dp], ['tax_payable', dt], ['platform_subsidy', -ds], ['stripe_clearing', -(dc + dp + dt - ds)]], { guard, at: t }) : []),
      env.DB.prepare(`UPDATE orders SET status = 'partially_refunded' WHERE id = (SELECT order_id FROM ${it.table} WHERE id = ? AND refund_token = ?)`).bind(p.id, tok),
    ]);
    return !!upd.meta.changes;
  }
  return false;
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

/** Whether a creator can set a price on a game or a build skill: they have given the details the platform needs to pay
 *  them (a payout profile, /legal/creators §1). Free games and free build skills need none. */
export async function requireSeller(env: Env, ownerId: string): Promise<void> {
  if (!(await env.DB.prepare('SELECT 1 FROM payout_profiles WHERE user_id = ?').bind(ownerId).first()))
    throw new AppError(409, 'Add your payout details under Sales before you set a price. Free games and free build skills need none.', 'seller_setup_required');
}

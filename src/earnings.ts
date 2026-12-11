// Creator sales (payments v5, docs/stripe.md). Horylo LLC sells every game, gift and build skill on its own Stripe account
// and owes the creator their revenue share as a royalty: the share of the sale after Stripe's processing fee, in US
// dollars, credited to creator_ledger and paid out through Wise Business (src/payouts.ts). A purchase row records what was
// sold, to whom, the platform's part (fee_cents), the creator's part (net_cents) and Stripe's fee (processing_cents).
import { AppError, type Env } from './env';
import type { Settings } from './settings';
import { now } from './util';

type FeeSettings = Pick<Settings, 'platform_fee_percent' | 'platform_fee_open_percent'>;

/** The platform's cut of a game sale, in percent. A paid game that shares its build skill for free (Open Implementation
 *  with no skill price) pays the lower rate; a game whose skill is sold pays the standard rate, and the platform takes its
 *  skill commission on the skill's own sales instead (splitSkillSale). The rate is the one in force when the sale is
 *  recorded, and the purchase keeps the fee it was charged, so changing sharing later never changes past sales, their
 *  refunds or the creator's figures. */
export function cutPercent(s: FeeSettings, open: boolean): number {
  return open ? s.platform_fee_open_percent : s.platform_fee_percent;
}

/** A game sale: the platform's cut (the application fee on the charge) and what remains with the creator before Stripe's
 *  own processing fee, which Stripe takes from the creator's account at the rate of their country. */
export function splitSale(priceCents: number, s: FeeSettings, open = false): { fee: number; net: number; cut: number; cut_percent: number } {
  const pct = cutPercent(s, open), cut = Math.min(priceCents, Math.max(0, Math.round(priceCents * pct / 100)));
  return { fee: cut, net: priceCents - cut, cut, cut_percent: pct };
}

/** Whether a game's sales get the lower cut: its build skill is shared, and shared for free. */
export const freeSkillShared = (p: { open_implementation?: number | boolean | null; skill_price_cents?: number | null }) => !!p.open_implementation && !(Number(p.skill_price_cents) > 0);

/** A build skill sale: the platform keeps its skill commission (admin setting skill_fee_percent, 5% by default), apart
 *  from the game's own cut. */
export function splitSkillSale(priceCents: number, s: Pick<Settings, 'skill_fee_percent'>): { fee: number; net: number; cut: number; cut_percent: number } {
  const pct = s.skill_fee_percent, cut = Math.min(priceCents, Math.max(0, Math.round(priceCents * pct / 100)));
  return { fee: cut, net: priceCents - cut, cut, cut_percent: pct };
}

/** What was sold: a game, or a game's build skill. Each has its own table and sales counter, so the two are counted apart. */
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

/** SQL: the creator's share of a sale, kept on the sale's ledger rows. */
const SHARE_KINDS = "'sale', 'skill_sale', 'processing_fee', 'partial_refund'";

/** How long a sale's earnings wait before the creator can ask for them: the review period (admin setting
 *  earnings_hold_days), and never less than the window in which the buyer can still refund it themselves. */
export function holdMs(s: Pick<Settings, 'earnings_hold_days' | 'refund_window_hours'>): number {
  return Math.max(Math.max(0, s.earnings_hold_days || 0) * 86400000, Math.max(0, s.refund_window_hours || 0) * 3600000);
}

/** The creator's share of Stripe's processing fee on a sale: the fee comes off the sale before the share is worked out
 *  (/legal/creators §5), so the creator bears their share of it and the platform the rest. */
export const processingShare = (priceCents: number, netCents: number, processingCents: number) =>
  priceCents > 0 ? Math.min(netCents, Math.round(Math.max(0, processingCents) * netCents / priceCents)) : 0;

/** Records a paid purchase and credits the creator's share to their ledger (src/payouts.ts pays it out). Idempotent on
 *  providerRef. Returns false if it already existed. `processingCents` is Stripe's fee on the sale in USD cents when it is
 *  already known; otherwise it is filled in later (fillProcessingFees). A sale with a `stripeAccount` was paid straight
 *  to the creator's own Stripe account (before payments v5): the platform owes nothing on it, so nothing is credited. */
export async function recordPurchase(env: Env, s: Settings, a: { userId: string; projectId: string; ownerId: string; title: string; priceCents: number; provider: 'stripe' | 'admin'; providerRef: string; paymentIntent?: string | null; stripeAccount?: string | null; openImplementation?: boolean; item?: Item; giftedBy?: string | null; processingCents?: number | null }): Promise<boolean> {
  const it = ITEM[a.item || 'game'];
  if (await env.DB.prepare(`SELECT 1 FROM ${it.table} WHERE provider_ref = ?`).bind(a.providerRef).first()) return false;
  const { net } = a.item === 'skill' ? splitSkillSale(a.priceCents, s) : splitSale(a.priceCents, s, !!a.openImplementation);
  const proc = a.processingCents == null ? null : Math.max(0, Math.round(a.processingCents)), share = proc == null ? 0 : processingShare(a.priceCents, net, proc);
  const t = now(), id = (a.item === 'skill' ? 'spur_' : 'pur_') + crypto.randomUUID().replace(/-/g, '').slice(0, 20), until = t + holdMs(s);
  const owed = !a.stripeAccount, note = `${a.giftedBy && a.item !== 'skill' ? 'Gift sale of' : it.note} ${a.title}`.slice(0, 200);
  await env.DB.batch([
    // a gift (a game only) is the recipient's purchase, with the friend who paid in gifted_by
    a.giftedBy && a.item !== 'skill'
      ? env.DB.prepare("INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, processing_cents, provider, provider_ref, payment_intent, stripe_account, status, created_at, gifted_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'paid', ?, ?)")
        .bind(id, a.userId, a.projectId, a.ownerId, a.priceCents, a.priceCents - (proc || 0) - (net - share), net - share, proc, a.provider, a.providerRef, a.paymentIntent || null, a.stripeAccount || null, t, a.giftedBy)
      : env.DB.prepare(`INSERT INTO ${it.table} (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, processing_cents, provider, provider_ref, payment_intent, stripe_account, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'paid', ?)`)
        .bind(id, a.userId, a.projectId, a.ownerId, a.priceCents, a.priceCents - (proc || 0) - (net - share), net - share, proc, a.provider, a.providerRef, a.paymentIntent || null, a.stripeAccount || null, t),
    ...(owed && net > 0 ? [env.DB.prepare('INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(a.ownerId, it.kind, net, id, note, until, t)] : []),
    ...(owed && share > 0 ? [env.DB.prepare("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at) VALUES (?, 'processing_fee', ?, ?, 'Stripe processing fee', ?, ?)").bind(a.ownerId, -share, id, until, t)] : []),
    env.DB.prepare(`UPDATE projects SET ${it.counter} = ${it.counter} + 1 WHERE id = ?`).bind(a.projectId),
  ]);
  return true;
}

/**
 * Stripe's processing fee became known for a sale recorded without it: the sale keeps it, and the creator's share of it
 * comes off their credit (on the same review period). A sale already refunded or disputed is left alone: the fee Stripe
 * keeps on a refunded sale is the platform's (/legal/creators §7). Idempotent.
 */
export async function setProcessingFee(env: Env, item: Item, purchaseId: string, processingCents: number): Promise<boolean> {
  const it = ITEM[item];
  const p = await env.DB.prepare(`SELECT id, owner_id, price_cents, net_cents, status, stripe_account FROM ${it.table} WHERE id = ? AND processing_cents IS NULL`).bind(purchaseId).first<{ id: string; owner_id: string; price_cents: number; net_cents: number; status: string; stripe_account: string | null }>();
  if (!p) return false;
  const proc = Math.max(0, Math.round(processingCents)), share = p.status === 'paid' && !p.stripe_account ? processingShare(p.price_cents, p.net_cents, proc) : 0;
  const t = now();
  const [upd] = await env.DB.batch([
    env.DB.prepare(`UPDATE ${it.table} SET processing_cents = ?1, net_cents = net_cents - ?2, fee_cents = price_cents - ?1 - (net_cents - ?2) WHERE id = ?3 AND processing_cents IS NULL`).bind(proc, share, p.id),
    ...(share > 0 ? [env.DB.prepare("INSERT OR IGNORE INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at) SELECT ?1, 'processing_fee', ?2, ?3, 'Stripe processing fee', MAX(available_at, ?4), ?4 FROM creator_ledger WHERE ref = ?3 AND kind IN ('sale', 'skill_sale') LIMIT 1")
      .bind(p.owner_id, -share, p.id, t)] : []),
  ]);
  return !!upd.meta.changes;
}

/** Reverses a purchase (a game or a build skill) after a full refund: access is revoked and what is left of the creator's
 *  credit for it is taken back. */
export async function refundPurchase(env: Env, where: { paymentIntent?: string; id?: string }): Promise<boolean> {
  return await reversePurchase(env, 'game', where, 'refunded') || reversePurchase(env, 'skill', where, 'refunded');
}

/** A buyer disputed the charge: access is revoked and the creator's credit for the sale is taken back until the dispute is
 *  decided. The dispute's amount and fee are the platform's to bear (/legal/creators §7). */
export async function disputePurchase(env: Env, paymentIntent: string): Promise<boolean> {
  return await reversePurchase(env, 'game', { paymentIntent }, 'disputed') || reversePurchase(env, 'skill', { paymentIntent }, 'disputed');
}

async function reversePurchase(env: Env, item: Item, where: { paymentIntent?: string; id?: string }, status: 'refunded' | 'disputed'): Promise<boolean> {
  const it = ITEM[item], kind = status === 'refunded' ? 'refund' : 'dispute';
  const p = await env.DB.prepare(`SELECT * FROM ${it.table} WHERE ${where.id ? 'id = ?' : 'payment_intent = ?'} AND status = 'paid'`).bind(where.id || where.paymentIntent).first<{ id: string; owner_id: string; project_id: string; net_cents: number }>();
  if (!p) return false;
  const t = now();
  // One transaction, guarded on the purchase still being paid: a webhook and an admin refunding at once count it once.
  const [upd] = await env.DB.batch([
    env.DB.prepare(`UPDATE ${it.table} SET status = ?, refunded_at = ? WHERE id = ? AND status = 'paid'`).bind(status, t, p.id),
    // what is still credited for the sale is taken back, on the sale's own review period (or now, once it has passed)
    env.DB.prepare(`INSERT OR IGNORE INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at)
        SELECT ?1, ?2, -SUM(amount_cents), ?3, ?4, MAX(MAX(available_at), ?5), ?5 FROM creator_ledger WHERE ref = ?3 AND kind IN (${SHARE_KINDS})
        HAVING SUM(amount_cents) > 0 AND EXISTS (SELECT 1 FROM ${it.table} WHERE id = ?3 AND refunded_at = ?5)`)
      .bind(p.owner_id, kind, p.id, status === 'refunded' ? 'Refunded sale' : 'Disputed sale (chargeback)', t),
    env.DB.prepare(`UPDATE projects SET ${it.counter} = MAX(0, ${it.counter} - 1) WHERE id = ? AND EXISTS (SELECT 1 FROM ${it.table} WHERE id = ? AND refunded_at = ?)`).bind(p.project_id, p.id, t),
    // an open refund request for this sale is settled by it: refunded (by the request, an admin or the Stripe Dashboard),
    // or closed when the buyer disputed the charge instead
    env.DB.prepare("UPDATE refund_requests SET status = ?, decided_at = ?, decided_by = COALESCE(decided_by, 'payment') WHERE purchase_id = ? AND status = 'pending' AND EXISTS (SELECT 1 FROM purchases WHERE id = ? AND refunded_at = ?)")
      .bind(status === 'refunded' ? 'refunded' : 'closed', t, p.id, p.id, t),
  ]);
  // A refunded or disputed game ends the buyer's open play sessions at once (audit L7), unless they own it another way
  // (a second purchase, a bundle or a kept free copy): the session binding refuses a play marked 'revoked'.
  if (upd.meta.changes && item === 'game' && (p as any).user_id && !(await owns(env, (p as any).user_id, p.project_id))) {
    await env.DB.prepare("UPDATE plays SET login_id = 'revoked' WHERE user_id = ? AND project_id = ? AND env = 'live' AND kind = 'player' AND last_beat_at > ?").bind((p as any).user_id, p.project_id, t - 7 * 3600_000).run().catch(() => {});
    // At scale the player's clock confirms a session's binding once a minute: make it look again on the very next
    // heartbeat or check-in, so a game left open is stopped within seconds, not a minute later.
    if (env.PLAY_CLOCK) await import('./clock-do').then(({ playClock }) => playClock(env, (p as any).user_id).recheck(p.project_id)).catch(() => {});
  }
  return !!upd.meta.changes;
}

/**
 * A dispute was decided for the seller (or an inquiry closed): the sale counts again, the creator's credit comes back, and
 * the buyer's access comes back unless they bought the game again meanwhile. Idempotent: it is restored once.
 */
export async function disputeWon(env: Env, paymentIntent: string): Promise<boolean> {
  return await disputeWonOf(env, 'game', paymentIntent) || disputeWonOf(env, 'skill', paymentIntent);
}
async function disputeWonOf(env: Env, item: Item, paymentIntent: string): Promise<boolean> {
  const it = ITEM[item];
  const p = await env.DB.prepare(`SELECT * FROM ${it.table} WHERE payment_intent = ? AND status = 'disputed'`).bind(paymentIntent).first<{ id: string; user_id: string; owner_id: string; project_id: string }>();
  if (!p) return false;
  const t = now();
  const [restored] = await env.DB.batch([
    env.DB.prepare(`UPDATE ${it.table} SET status = CASE WHEN EXISTS (SELECT 1 FROM ${it.table} o WHERE o.user_id = ?1 AND o.project_id = ?2 AND o.status = 'paid') THEN 'dispute_won' ELSE 'paid' END, refunded_at = NULL WHERE id = ?3 AND status = 'disputed'`).bind(p.user_id, p.project_id, p.id),
    env.DB.prepare("INSERT OR IGNORE INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at) SELECT ?1, 'dispute_won', -amount_cents, ?2, 'Dispute won, sale restored', MAX(available_at, ?3), ?3 FROM creator_ledger WHERE ref = ?2 AND kind = 'dispute' LIMIT 1").bind(p.owner_id, p.id, t),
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
 * A charge was partly refunded (from the Stripe Dashboard): the creator gives back the same share of their credit and the
 * buyer keeps the game. `refunded` is the share of the charge refunded so far (amount_refunded / amount, in the charge's own
 * currency, so it holds whatever currency the buyer paid in), so replays and later partial refunds add only the difference.
 */
export async function partialRefund(env: Env, paymentIntent: string, refunded: number): Promise<boolean> {
  const p = await env.DB.prepare("SELECT id, owner_id, price_cents FROM purchases WHERE payment_intent = ?1 AND status = 'paid' AND stripe_account IS NULL UNION ALL SELECT id, owner_id, price_cents FROM skill_purchases WHERE payment_intent = ?1 AND status = 'paid' AND stripe_account IS NULL LIMIT 1")
    .bind(paymentIntent).first<{ id: string; owner_id: string; price_cents: number }>();
  if (!p || p.price_cents <= 0) return false;
  const t = now();
  const r = await env.DB.prepare(`INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at)
      SELECT ?1, 'partial_refund', d, ?3, 'Partly refunded sale', MAX(a, ?4), ?4 FROM (
        SELECT -ROUND(SUM(CASE WHEN kind IN ('sale', 'skill_sale', 'processing_fee') THEN amount_cents ELSE 0 END) * MIN(MAX(?2, 0), 1)) - SUM(CASE WHEN kind = 'partial_refund' THEN amount_cents ELSE 0 END) AS d,
          MAX(available_at) AS a FROM creator_ledger WHERE ref = ?3 AND kind IN (${SHARE_KINDS})) WHERE d < 0`)
    .bind(p.owner_id, refunded, p.id, t).run();
  return !!r.meta.changes;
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

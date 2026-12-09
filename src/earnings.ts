// Creator sales. A paid game, gift or build skill is a Stripe direct charge on the creator's own selling account
// (docs/stripe.md): the buyer pays the creator, Stripe takes its processing fee from the creator's account, and the
// platform's cut arrives in the platform's balance as an application fee. The platform holds no creator money, so there is
// no ledger here: a purchase row records what was sold, to whom, through which account, and the cut the platform took.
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
  game: { table: 'purchases', counter: 'sales' },
  skill: { table: 'skill_purchases', counter: 'skill_sales' },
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

/** Records a paid purchase. Idempotent on providerRef. Returns false if it already existed. `stripeAccount` is the
 *  creator's account the buyer paid (null for a sale an admin recorded). */
export async function recordPurchase(env: Env, s: Settings, a: { userId: string; projectId: string; ownerId: string; title: string; priceCents: number; provider: 'stripe' | 'admin'; providerRef: string; paymentIntent?: string | null; stripeAccount?: string | null; openImplementation?: boolean; item?: Item; giftedBy?: string | null }): Promise<boolean> {
  const it = ITEM[a.item || 'game'];
  if (await env.DB.prepare(`SELECT 1 FROM ${it.table} WHERE provider_ref = ?`).bind(a.providerRef).first()) return false;
  const { fee, net } = a.item === 'skill' ? splitSkillSale(a.priceCents, s) : splitSale(a.priceCents, s, !!a.openImplementation);
  const t = now(), id = (a.item === 'skill' ? 'spur_' : 'pur_') + crypto.randomUUID().replace(/-/g, '').slice(0, 20);
  await env.DB.batch([
    // a gift (a game only) is the recipient's purchase, with the friend who paid in gifted_by
    a.giftedBy && a.item !== 'skill'
      ? env.DB.prepare("INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, payment_intent, stripe_account, status, created_at, gifted_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'paid', ?, ?)")
        .bind(id, a.userId, a.projectId, a.ownerId, a.priceCents, fee, net, a.provider, a.providerRef, a.paymentIntent || null, a.stripeAccount || null, t, a.giftedBy)
      : env.DB.prepare(`INSERT INTO ${it.table} (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, payment_intent, stripe_account, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'paid', ?)`)
        .bind(id, a.userId, a.projectId, a.ownerId, a.priceCents, fee, net, a.provider, a.providerRef, a.paymentIntent || null, a.stripeAccount || null, t),
    env.DB.prepare(`UPDATE projects SET ${it.counter} = ${it.counter} + 1 WHERE id = ?`).bind(a.projectId),
  ]);
  return true;
}

/** Reverses a purchase (a game or a build skill) after a full refund: access is revoked and the sale no longer counts.
 *  The money itself went back from the creator's Stripe account (with the platform's application fee refunded). */
export async function refundPurchase(env: Env, where: { paymentIntent?: string; id?: string }): Promise<boolean> {
  return await reversePurchase(env, 'game', where, 'refunded') || reversePurchase(env, 'skill', where, 'refunded');
}

/** A buyer disputed the charge: access is revoked until the dispute is decided. The creator answers the dispute from
 *  their Express Dashboard; its amount and fee come out of their Stripe account, not the platform's. */
export async function disputePurchase(env: Env, paymentIntent: string): Promise<boolean> {
  return await reversePurchase(env, 'game', { paymentIntent }, 'disputed') || reversePurchase(env, 'skill', { paymentIntent }, 'disputed');
}

async function reversePurchase(env: Env, item: Item, where: { paymentIntent?: string; id?: string }, status: 'refunded' | 'disputed'): Promise<boolean> {
  const it = ITEM[item];
  const p = await env.DB.prepare(`SELECT * FROM ${it.table} WHERE ${where.id ? 'id = ?' : 'payment_intent = ?'} AND status = 'paid'`).bind(where.id || where.paymentIntent).first<{ id: string; owner_id: string; project_id: string; net_cents: number }>();
  if (!p) return false;
  const t = now();
  // One transaction, guarded on the purchase still being paid: a webhook and an admin refunding at once count it once.
  const [upd] = await env.DB.batch([
    env.DB.prepare(`UPDATE ${it.table} SET status = ?, refunded_at = ? WHERE id = ? AND status = 'paid'`).bind(status, t, p.id),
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
 * A dispute was decided for the seller (or an inquiry closed): the sale counts again, and the buyer's access comes back
 * unless they bought the game again meanwhile. Idempotent: it is restored once.
 */
export async function disputeWon(env: Env, paymentIntent: string): Promise<boolean> {
  return await disputeWonOf(env, 'game', paymentIntent) || disputeWonOf(env, 'skill', paymentIntent);
}
async function disputeWonOf(env: Env, item: Item, paymentIntent: string): Promise<boolean> {
  const it = ITEM[item];
  const p = await env.DB.prepare(`SELECT * FROM ${it.table} WHERE payment_intent = ? AND status = 'disputed'`).bind(paymentIntent).first<{ id: string; user_id: string; owner_id: string; project_id: string }>();
  if (!p) return false;
  const [restored] = await env.DB.batch([
    env.DB.prepare(`UPDATE ${it.table} SET status = CASE WHEN EXISTS (SELECT 1 FROM ${it.table} o WHERE o.user_id = ?1 AND o.project_id = ?2 AND o.status = 'paid') THEN 'dispute_won' ELSE 'paid' END, refunded_at = NULL WHERE id = ?3 AND status = 'disputed'`).bind(p.user_id, p.project_id, p.id),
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

/** Whether a creator can set a price on a game or a build skill: their selling account takes payments (docs/stripe.md). */
export async function requireSeller(env: Env, ownerId: string): Promise<void> {
  const o = await env.DB.prepare('SELECT stripe_account, stripe_charges_enabled FROM users WHERE id = ?').bind(ownerId).first<{ stripe_account: string | null; stripe_charges_enabled: number }>();
  if (!o?.stripe_account || !o.stripe_charges_enabled) throw new AppError(409, 'Set up your selling account under Sales before you set a price. Free games and free build skills need none.', 'seller_setup_required');
}

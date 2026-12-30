// Payments given back in full that never became a sale (risk review v1 P1-03, audit A-13): a second payment for a game,
// gift or skill the buyer already has, and a payment refunded because of where it was billed or because the seller may
// no longer sell. Each is a payments row (kind give_back) that names the Stripe account the payment was made on, and is
// 'refunding' until Stripe reports that everything came back.
import type { Env } from './env';
import { now, rid } from './util';
import { CURRENCY } from './money';

export interface GiveBack { userId: string; sessionId: string; paymentIntent: string | null; account?: string | null; amount: number; currency: string; presentment?: { currency: string; amount: number } | null; orderId?: string | null }

/** Records a payment being given back in full, once per Checkout Session; returns its id. */
export async function recordGiveBack(env: Env, g: GiveBack): Promise<string> {
  const id = 'pay_' + rid(16);
  await env.DB.prepare("INSERT OR IGNORE INTO payments (id, user_id, kind, amount_cents, provider, provider_ref, status, created_at, currency, order_id, presentment_currency, presentment_amount, payment_intent, stripe_account) VALUES (?, ?, 'give_back', ?, 'stripe', ?, 'refunding', ?, ?, ?, ?, ?, ?, ?)")
    .bind(id, g.userId, Math.max(0, Math.round(g.amount || 0)), g.sessionId, now(), (g.currency || CURRENCY).toLowerCase(), g.orderId || null, g.presentment?.currency?.toLowerCase() || null, g.presentment?.amount ?? null, g.paymentIntent, g.account || null).run();
  return (await env.DB.prepare("SELECT id FROM payments WHERE provider_ref = ? AND kind = 'give_back'").bind(g.sessionId).first<{ id: string }>())?.id || id;
}

/**
 * Follows the refunds of a given-back payment (stripe_refunds), in the charge's currency: USD, or what the buyer paid under
 * Adaptive Pricing. The payment is 'refunded' once everything came back, and 'refunding' again if a refund later fails.
 * Returns the payment's state.
 */
export async function followGiveBack(env: Env, pi: string): Promise<'refunded' | 'refunding' | 'none'> {
  const p = await env.DB.prepare("SELECT id, status, amount_cents, currency, presentment_currency, presentment_amount FROM payments WHERE payment_intent = ? AND kind = 'give_back'").bind(pi)
    .first<{ id: string; status: string; amount_cents: number; currency: string | null; presentment_currency: string | null; presentment_amount: number | null }>();
  if (!p) return 'none';
  const own = String(p.currency || CURRENCY).toLowerCase(), totals = new Map<string, number>([[own, p.amount_cents]]);
  if (p.presentment_currency && p.presentment_amount && p.presentment_amount > 0) totals.set(p.presentment_currency.toLowerCase(), p.presentment_amount);
  const refunds = (await env.DB.prepare("SELECT amount, lower(COALESCE(currency, ?2)) AS cur FROM stripe_refunds WHERE payment_intent = ?1 AND status = 'succeeded'").bind(pi, own).all<{ amount: number; cur: string }>()).results;
  // what has succeeded, as a share of the charge in each refund's own currency
  let share = 0;
  for (const r of refunds) { const t = totals.get(r.cur); if (t && t > 0) share += r.amount / t; }
  const want = share >= 1 - 1e-9 ? 'refunded' : 'refunding';
  if (want !== p.status) await env.DB.prepare('UPDATE payments SET status = ? WHERE id = ? AND status = ?').bind(want, p.id, p.status).run();
  return want;
}

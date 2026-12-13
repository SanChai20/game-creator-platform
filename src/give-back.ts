// Payments given back in full that never became a sale (risk review v1 P1-03, audit A-13): a second payment for a game,
// gift or skill the buyer already has, and a payment refunded because of where it was billed or because the seller may
// no longer sell. Before, these left no trace in the books: the money came into Stripe's balance and went out again (or
// stayed, when the refund failed) without a line, and Stripe's processing fee, which a refund does not return, was never
// booked. Each is now a payments row (kind give_back): the money in is owed back to the buyer (refund_payable) until
// Stripe reports each refund as succeeded, and the fee is booked by the scheduled job (src/payouts.ts fillPaymentFees).
import type { Env } from './env';
import { now, rid } from './util';
import { journal } from './earnings';
import { CURRENCY } from './money';

export interface GiveBack { userId: string; sessionId: string; paymentIntent: string | null; amount: number; currency: string; presentment?: { currency: string; amount: number } | null; orderId?: string | null }

/** Records a payment being given back in full, once per Checkout Session; returns its id. */
export async function recordGiveBack(env: Env, g: GiveBack): Promise<string> {
  const had = await env.DB.prepare("SELECT id FROM payments WHERE provider_ref = ? AND kind = 'give_back'").bind(g.sessionId).first<{ id: string }>();
  if (had) return had.id;
  const id = 'pay_' + rid(16), cur = (g.currency || CURRENCY).toLowerCase(), amount = Math.max(0, Math.round(g.amount || 0));
  const guard = { sql: 'EXISTS (SELECT 1 FROM payments WHERE id = ?)', args: [id] };
  await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO payments (id, user_id, kind, amount_cents, provider, provider_ref, status, created_at, currency, order_id, presentment_currency, presentment_amount, payment_intent) VALUES (?, ?, 'give_back', ?, 'stripe', ?, 'refunding', ?, ?, ?, ?, ?, ?)")
      .bind(id, g.userId, amount, g.sessionId, now(), cur, g.orderId || null, g.presentment?.currency?.toLowerCase() || null, g.presentment?.amount ?? null, g.paymentIntent),
    ...(amount > 0 && cur === CURRENCY ? journal(env, id, 'give_back_in', [['stripe_clearing', amount], ['refund_payable', -amount]], { evidence: `stripe checkout ${g.sessionId} given back`, guard }) : []),
  ]);
  return (await env.DB.prepare("SELECT id FROM payments WHERE provider_ref = ? AND kind = 'give_back'").bind(g.sessionId).first<{ id: string }>())?.id || id;
}

/**
 * Books each refund of a given-back payment once, from Stripe's own refunds (stripe_refunds), in the charge's currency:
 * GBP, or what the buyer paid under Adaptive Pricing. A refund that fails after it succeeded is put back. The payment is
 * 'refunded' once everything came back, and 'refunding' again if a refund later fails. Returns the payment's state.
 */
export async function followGiveBack(env: Env, pi: string): Promise<'refunded' | 'refunding' | 'none'> {
  const p = await env.DB.prepare("SELECT id, status, amount_cents, currency, presentment_currency, presentment_amount FROM payments WHERE payment_intent = ? AND kind = 'give_back'").bind(pi)
    .first<{ id: string; status: string; amount_cents: number; currency: string | null; presentment_currency: string | null; presentment_amount: number | null }>();
  if (!p) return 'none';
  const own = String(p.currency || CURRENCY).toLowerCase(), totals = new Map<string, number>([[own, p.amount_cents]]);
  if (p.presentment_currency && p.presentment_amount && p.presentment_amount > 0) totals.set(p.presentment_currency.toLowerCase(), p.presentment_amount);
  const shareOf = (r: { amount: number; cur: string }) => { const t = totals.get(r.cur); return t && t > 0 ? r.amount / t : 0; };
  const refunds = (await env.DB.prepare("SELECT id, amount, status, lower(COALESCE(currency, ?2)) AS cur FROM stripe_refunds WHERE payment_intent = ?1 ORDER BY created_at, id").bind(pi, own).all<{ id: string; amount: number; status: string; cur: string }>()).results;
  const booked = (await env.DB.prepare("SELECT kind, amount FROM finance_journal WHERE ref = ? AND account = 'refund_payable' AND kind LIKE 'give_back_%'").bind(p.id).all<{ kind: string; amount: number }>()).results;
  const has = new Map(booked.map((x) => [x.kind, x.amount]));
  const amount = -(has.get('give_back_in') || 0);
  let out = booked.filter((x) => x.kind !== 'give_back_in').reduce((n, x) => n + x.amount, 0), frac = 0;
  for (const r of refunds) if (has.has(`give_back_refund:${r.id}`) && !has.has(`give_back_failed:${r.id}`)) frac += shareOf(r);
  const stmts = [];
  if (amount > 0) for (const r of refunds) {
    const kind = `give_back_refund:${r.id}`, back = `give_back_failed:${r.id}`;
    if (r.status === 'succeeded' && !has.has(kind)) {
      const f = shareOf(r);
      if (!f) continue;
      frac += f;
      const target = frac >= 1 - 1e-9 ? amount : Math.min(amount, Math.round(frac * amount)), part = Math.max(0, Math.min(amount - out, target - out));
      if (!part) continue;
      stmts.push(...journal(env, p.id, kind, [['refund_payable', part], ['stripe_clearing', -part]], { evidence: `stripe refund ${r.id} ${r.amount} ${r.cur}` }));
      has.set(kind, part); out += part;
    } else if ((r.status === 'failed' || r.status === 'canceled') && has.has(kind) && !has.has(back)) {
      const part = has.get(kind)!;
      stmts.push(...journal(env, p.id, back, [['refund_payable', -part], ['stripe_clearing', part]], { evidence: `stripe refund ${r.id} ${r.status}` }));
      has.set(back, -part); out -= part; frac -= shareOf(r);
    }
  }
  if (stmts.length) await env.DB.batch(stmts);
  // what has succeeded, as a share of the charge in each refund's own currency
  let share = 0;
  for (const r of refunds) if (r.status === 'succeeded') share += shareOf(r);
  const want = share >= 1 - 1e-9 ? 'refunded' : 'refunding';
  if (want !== p.status) await env.DB.prepare('UPDATE payments SET status = ? WHERE id = ? AND status = ?').bind(want, p.id, p.status).run();
  return want;
}

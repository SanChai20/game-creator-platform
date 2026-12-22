// Giving the platform's commission back (docs/connect-usd.md). The commission on a sale is the payment's application fee.
// Stripe returns it, in proportion, with a refund that asks for it (refund_application_fee), and every refund the platform
// makes does (src/refunds.ts). Two cases Stripe leaves to the platform:
//   - a refund the creator makes in their own Stripe dashboard: the fee stays with the platform until it is returned here
//     (docs.stripe.com/connect/direct-charges, "Issue refunds");
//   - a lost dispute: Stripe takes the money from the creator's account and leaves the fee where it is
//     (docs.stripe.com/connect/direct-charges, "Disputes").
// Both read the fee as Stripe has it now and return only what is still missing, so an event delivered twice, late or out
// of order never returns more than the refund or the dispute is worth.
import { AppError, type Env } from './env';
import type { LostDispute, StripeDispute } from './earnings';
import { stripe } from './stripe';

interface ApplicationFee { id: string; amount: number; amount_refunded: number; refunds?: { data?: { metadata?: Record<string, string> | null }[] } }

/** The application fee taken on a payment of a creator's account, or null when there was none. */
async function applicationFee(env: Env, pi: string, account: string): Promise<ApplicationFee | null> {
  const p = await stripe<{ latest_charge?: { application_fee?: string | { id: string } | null; application_fee_amount?: number | null } | null }>(
    env, 'GET', `/payment_intents/${encodeURIComponent(pi)}`, { 'expand[]': 'latest_charge' }, { account });
  const charge = p?.latest_charge, fee = charge?.application_fee, id = typeof fee === 'string' ? fee : fee?.id;
  // Stripe creates the fee a moment after the charge: until it is there, the event is tried again later
  if (!id && Number(charge?.application_fee_amount) > 0) throw new AppError(502, 'The payment service could not complete this request. Try again.', 'stripe_unknown');
  return id ? await stripe<ApplicationFee>(env, 'GET', `/application_fees/${encodeURIComponent(id)}`) : null;
}

async function giveBack(env: Env, fee: ApplicationFee, amount: number, key: string, metadata: Record<string, string>): Promise<number> {
  const left = fee.amount - (fee.amount_refunded || 0), part = Math.min(left, Math.round(amount));
  if (!(part > 0)) return 0;
  await stripe(env, 'POST', `/application_fees/${encodeURIComponent(fee.id)}/refunds`, { amount: part, metadata }, { idempotencyKey: key });
  return part;
}

/**
 * Returns the commission on what has been refunded outside the platform (in the creator's Stripe dashboard): the part of the
 * fee the succeeded refunds amount to, less what is back already. A payment with only the platform's own refunds is left
 * alone without asking Stripe: those refunds brought the fee back themselves. Returns the cents returned now.
 */
export async function returnRefundFees(env: Env, pi: string, account: string): Promise<number> {
  const outside = await env.DB.prepare("SELECT 1 FROM stripe_refunds WHERE payment_intent = ? AND status = 'succeeded' AND requested_by = 'stripe' LIMIT 1").bind(pi).first();
  if (!outside) return 0;
  // the share of the payment that has been refunded, as the sale (or the payment given back) has it
  const r = await env.DB.prepare(`SELECT CASE WHEN status = 'refunded' THEN 1.0 ELSE 1.0 * COALESCE(refunded_cents, 0) / MAX(price_cents, 1) END AS share FROM purchases WHERE payment_intent = ?1 AND duplicate = 0
      UNION ALL SELECT CASE WHEN status = 'refunded' THEN 1.0 ELSE 1.0 * COALESCE(refunded_cents, 0) / MAX(price_cents, 1) END FROM skill_purchases WHERE payment_intent = ?1
      UNION ALL SELECT CASE WHEN status = 'refunded' THEN 1.0 ELSE 0 END FROM payments WHERE payment_intent = ?1 AND kind = 'give_back' ORDER BY share DESC LIMIT 1`).bind(pi).first<{ share: number }>();
  const share = Math.min(1, r?.share || 0);
  if (!(share > 0)) return 0;
  const fee = await applicationFee(env, pi, account);
  if (!fee) return 0;
  const back = fee.amount_refunded || 0, want = share >= 1 ? fee.amount : Math.floor(fee.amount * share);
  return giveBack(env, fee, want - back, `fee-back:${fee.id}:${back}:${want}`, { payment: pi });
}

/**
 * Returns the commission on the part of a sale a lost dispute took. Once per dispute: the fee refund names the dispute, so
 * a loss reported again finds it. Returns the cents returned now.
 */
export async function returnDisputeFee(env: Env, d: Pick<StripeDispute, 'id' | 'payment_intent'>, lost: LostDispute, account: string): Promise<number> {
  const pi = (typeof d.payment_intent === 'string' ? d.payment_intent : d.payment_intent?.id) || null;
  const fee = pi ? await applicationFee(env, pi, account) : null;
  if (!fee || (fee.refunds?.data || []).some((x) => x.metadata?.dispute === d.id)) return 0;
  const left = fee.amount - (fee.amount_refunded || 0);
  return giveBack(env, fee, lost.share >= 1 ? left : left * lost.share, `dispute-fee:${d.id}`, { dispute: d.id });
}

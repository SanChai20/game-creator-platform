// The platform's own payout. HearthCade uses separate charges and transfers: buyers pay the platform, and creators'
// shares stay in the platform's Stripe balance until their hold ends and a Transfer sends them on (src/payouts.ts). A
// Transfer without a source_transaction is paid from the available balance, so if Stripe swept the whole balance to the
// bank on an automatic schedule, creator transfers would fail with balance_insufficient
// (docs.stripe.com/connect/separate-charges-and-transfers#transfer-availability). So the Stripe payout schedule is
// Manual, and once a day, after creators are paid, this sends only what is left beyond what creators are owed and a
// reserve for refunds and disputes.
import { getSettings } from './settings';
import { stripe, stripeReady } from './stripe';
import type { Env } from './env';

/** What the platform still owes creators, in cents: each creator's ledger balance (never below 0, since a creator who
 *  owes money does not make the platform's balance any larger) plus Stripe withdrawals whose transfer has not gone out. */
export async function owedToCreators(env: Env): Promise<number> {
  const r = await env.DB.prepare(
    `SELECT COALESCE((SELECT SUM(CASE WHEN b > 0 THEN b ELSE 0 END) FROM (SELECT SUM(amount_cents) AS b FROM ledger GROUP BY user_id)), 0)
          + COALESCE((SELECT SUM(amount_cents) FROM withdrawals WHERE status = 'pending' AND method = 'stripe'), 0) AS owed`).first<{ owed: number }>();
  return r?.owed ?? 0;
}

export interface PlatformPayoutPlan { available: number; owed: number; reserve: number; amount: number }

/** How much of the available USD balance is the platform's own to pay out now. */
export function planPayout(available: number, owed: number, reserve: number): PlatformPayoutPlan {
  return { available, owed, reserve, amount: Math.max(0, available - owed - reserve) };
}

/** Pays out the platform's share, once a day at most (the key is the day). Under $1 waits for the next day. */
export async function platformPayout(env: Env, day = new Date().toISOString().slice(0, 10)): Promise<PlatformPayoutPlan & { payout?: string }> {
  const s = await getSettings(env);
  if (!s.platform_payouts || !stripeReady(env)) return planPayout(0, 0, 0);
  const bal = await stripe<{ available: { amount: number; currency: string }[] }>(env, 'GET', '/balance');
  const available = bal.available.find((b) => b.currency === 'usd')?.amount ?? 0;
  const plan = planPayout(available, await owedToCreators(env), Math.max(0, s.platform_payout_reserve_cents));
  if (plan.amount < 100) return plan;
  // Stripe refuses this while the account's payout schedule is automatic: the job then shows as failed on the admin
  // overview until the schedule is set to Manual (docs/stripe.md).
  const p = await stripe<{ id: string }>(env, 'POST', '/payouts', { amount: plan.amount, currency: 'usd', description: 'HearthCade platform share', metadata: { owed_to_creators: plan.owed, reserve: plan.reserve } }, 'platform-payout:' + day);
  return { ...plan, payout: p.id };
}

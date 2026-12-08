// The platform's own payout. HearthCade uses separate charges and transfers: buyers pay the platform, and creators'
// shares stay in the platform's Stripe balance until their hold ends and a Transfer sends them on (src/payouts.ts). A
// Transfer without a source_transaction is paid from the available balance, so if Stripe swept the whole balance to the
// bank on an automatic schedule, creator transfers would fail with balance_insufficient
// (docs.stripe.com/connect/separate-charges-and-transfers#transfer-availability). So the Stripe payout schedule is
// Manual, and once a day, after creators are paid, this sends only what is left beyond what creators are owed and a
// reserve for refunds and disputes.
import type { Env } from './env';
import { getSettings } from './settings';
import { stripe, stripeReady } from './stripe';

/** What the platform still owes creators, in cents: each creator's ledger balance (never below 0, since a creator who
 *  owes money does not make the platform's balance any larger) plus every withdrawal not yet settled. A Stripe one's
 *  transfer has not gone out; a manual one is paid by an admin outside Stripe, and its money stays in Stripe until the
 *  admin marks it paid (or goes back to the creator if they reject it). */
export async function owedToCreators(env: Env): Promise<number> {
  const r = await env.DB.prepare(
    `SELECT COALESCE((SELECT SUM(CASE WHEN b > 0 THEN b ELSE 0 END) FROM (SELECT SUM(amount_cents) AS b FROM ledger GROUP BY user_id)), 0)
          + COALESCE((SELECT SUM(amount_cents) FROM withdrawals WHERE status = 'pending'), 0) AS owed`).first<{ owed: number }>();
  return r?.owed ?? 0;
}

export interface PlatformPayoutPlan { available: number; owed: number; reserve: number; amount: number }

/** How much of the available USD balance is the platform's own to pay out now. */
export function planPayout(available: number, owed: number, reserve: number): PlatformPayoutPlan {
  return { available, owed, reserve, amount: Math.max(0, available - owed - reserve) };
}

/** Payouts Stripe made on its own schedule lately: any means the account's payout schedule is not Manual. Stripe accepts
 *  a manual payout on an automatic schedule too (checked in a sandbox), so this is the only sign of it. */
async function automaticPayoutsSince(env: Env, since: number): Promise<number> {
  const list = await stripe<{ data: { automatic?: boolean }[] }>(env, 'GET', '/payouts', { 'created[gte]': Math.floor(since / 1000), limit: 100 });
  return list.data.filter((p) => p.automatic).length;
}

type Bal = { available: { amount: number; currency: string }[]; pending?: { amount: number; currency: string }[] };
const usd = (l: { amount: number; currency: string }[] | undefined) => l?.find((b) => b.currency === 'usd')?.amount ?? 0;

/** Pays out the platform's share, once a day at most (the key is the day). Under $1 waits for the next day. */
export async function platformPayout(env: Env, day = new Date().toISOString().slice(0, 10)): Promise<PlatformPayoutPlan & { payout?: string }> {
  const s = await getSettings(env);
  if (!s.platform_payouts || !stripeReady(env)) return planPayout(0, 0, 0);
  // An automatic schedule sweeps creators' money to the bank whatever this job does: say so on the admin overview.
  if (await automaticPayoutsSince(env, Date.now() - 7 * 86400000))
    throw new Error('Stripe made automatic payouts this week: set the payout schedule to Manual (docs/stripe.md). Nothing was paid out.');
  // What creators are owed is read before and after the balance, and the larger counts. A creator transfer (the
  // 10-minute retry, or a Withdraw button) or a returned dispute that lands between the two reads would otherwise leave
  // the money counted in the balance but not in what is owed, and the platform would pay it to itself.
  const before = await owedToCreators(env);
  const bal = await stripe<Bal>(env, 'GET', '/balance');
  const owed = Math.max(before, await owedToCreators(env));
  const available = usd(bal.available);
  const plan = planPayout(available, owed, Math.max(0, s.platform_payout_reserve_cents));
  // Not even the whole balance (pending sales included) covers what creators are owed: refunds, disputes or Stripe fees
  // the platform absorbed went beyond its reserve. Nothing is paid out, and the admin overview shows it.
  if (available + usd(bal.pending) < owed)
    throw new Error(`The Stripe balance is $${((owed - available - usd(bal.pending)) / 100).toFixed(2)} short of what creators are owed. Nothing was paid out; add funds in Stripe or wait for sales to cover it.`);
  if (plan.amount < 100) return plan;
  const p = await stripe<{ id: string }>(env, 'POST', '/payouts', { amount: plan.amount, currency: 'usd', description: 'HearthCade platform share', metadata: { owed_to_creators: plan.owed, reserve: plan.reserve } }, 'platform-payout:' + day);
  return { ...plan, payout: p.id };
}

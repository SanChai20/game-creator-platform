// Cash moving between Stripe and Wise, and dispute fees, in the platform's books (2026-12-12 payments review, W10).
//
// A Stripe payout leaves stripe_clearing when Stripe reports it paid (payout.paid) and is cash_in_transit until the
// matching credit lands on the Wise GBP balance (Wise balances#update, transaction_type credit), when it becomes wise_cash.
// A payout can still fail after it was paid (payout.failed): the money goes back to the Stripe balance, so the transit
// entry is reversed. A credit is matched to the one open payout of exactly the same amount near its arrival; one that has not arrived
// a few days after its arrival date is sent to an admin to reconcile by hand (v7.5 §7). Dispute fees are read from the
// dispute's balance transactions (their fee) and booked as a provider expense, a reinstated fee as its reversal.
import type { Env } from './env';
import { journal, type StripeDispute } from './earnings';
import { moneyAlertMail } from './mail';
import { now } from './util';

const DAY = 86400000;
/** days after Stripe's expected arrival before a payout that has not reached Wise is sent to an admin */
const ARRIVAL_GRACE_DAYS = 3;

export interface StripePayout { id: string; amount: number; currency: string; status?: string; arrival_date?: number | null }

/** payout.paid: the money left the Stripe balance for the platform's bank account (the Wise GBP account details). */
export async function stripePayoutPaid(env: Env, po: StripePayout): Promise<boolean> {
  if (String(po.currency).toLowerCase() !== 'gbp' || !(po.amount > 0)) return false;
  const t = now();
  // the payout row and its journal lines commit together; a replay re-runs both and adds nothing (entry keys are unique)
  const [ins] = await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO stripe_payouts (id, amount, currency, status, paid_at, arrival_date) VALUES (?, ?, 'gbp', 'paid', ?, ?)")
      .bind(po.id, po.amount, t, po.arrival_date ? po.arrival_date * 1000 : null),
    // guarded: a payout whose failure was handled first (events are not ordered) is never booked as paid
    ...journal(env, po.id, 'stripe_payout', [['cash_in_transit', po.amount], ['stripe_clearing', -po.amount]],
      { evidence: `stripe payout ${po.id}`, at: t, guard: { sql: "EXISTS (SELECT 1 FROM stripe_payouts WHERE id = ? AND status = 'paid')", args: [po.id] } }),
  ]);
  // a credit that arrived before Stripe's event (webhooks are not ordered) is matched now; a replay tries again
  await matchPayout(env, po.id);
  return !!(ins as any)?.meta?.changes;
}

/** payout.failed: a payout that was paid and then failed is back on the Stripe balance. */
export async function stripePayoutFailed(env: Env, po: StripePayout): Promise<boolean> {
  const t = now();
  // a failure that comes before the paid event is kept, so the paid event that follows books nothing
  if (String(po.currency).toLowerCase() === 'gbp' && po.amount > 0)
    await env.DB.prepare("INSERT OR IGNORE INTO stripe_payouts (id, amount, currency, status, paid_at) VALUES (?, ?, 'gbp', 'failed', ?)").bind(po.id, po.amount, t).run();
  const [r] = await env.DB.batch([
    env.DB.prepare("UPDATE stripe_payouts SET status = 'failed' WHERE id = ? AND status = 'paid'").bind(po.id),
    // reversed only if it was booked as paid
    ...journal(env, po.id, 'stripe_payout_failed', [['stripe_clearing', po.amount], ['cash_in_transit', -po.amount]],
      { evidence: `stripe payout ${po.id} failed`, at: t, guard: { sql: "EXISTS (SELECT 1 FROM stripe_payouts WHERE id = ? AND status = 'failed') AND EXISTS (SELECT 1 FROM finance_journal WHERE entry = ?)", args: [po.id, `${po.id}:stripe_payout`] } }),
  ]);
  if (!(r as any)?.meta?.changes) {
    const arrived = await env.DB.prepare("SELECT 1 FROM stripe_payouts WHERE id = ? AND status = 'arrived'").bind(po.id).first();
    if (arrived) await moneyAlertMail(env, 'a Stripe payout failed after it reached Wise', [`Stripe payout ${po.id} (${po.amount} pence) failed, but a Wise credit of the same amount was matched to it. Check both statements and correct the books.`]).catch(() => 0);
    return false;
  }
  return true;
}

/** Matches a Wise credit to a Stripe payout in one transaction: the credit is claimed only while unclaimed, the payout
 *  moves only while in transit and only with that claim, and the journal lines post only if both happened. */
async function match(env: Env, creditId: string, payoutId: string, amount: number): Promise<boolean> {
  const t = now();
  const res = await env.DB.batch([
    env.DB.prepare('UPDATE wise_credits SET payout_id = ? WHERE id = ? AND payout_id IS NULL').bind(payoutId, creditId),
    env.DB.prepare("UPDATE stripe_payouts SET status = 'arrived', arrived_at = ?, wise_credit = ? WHERE id = ? AND status = 'paid' AND EXISTS (SELECT 1 FROM wise_credits WHERE id = ? AND payout_id = ?)")
      .bind(t, creditId, payoutId, creditId, payoutId),
    ...journal(env, payoutId, 'wise_credit', [['wise_cash', amount], ['cash_in_transit', -amount]],
      { evidence: `wise credit ${creditId}`, at: t, guard: { sql: "EXISTS (SELECT 1 FROM stripe_payouts WHERE id = ? AND status = 'arrived' AND wise_credit = ?)", args: [payoutId, creditId] } }),
    // in the same transaction: a claim on a payout that had already moved to another credit is released
    env.DB.prepare('UPDATE wise_credits SET payout_id = NULL WHERE id = ? AND payout_id = ? AND NOT EXISTS (SELECT 1 FROM stripe_payouts WHERE id = ? AND wise_credit = ?)').bind(creditId, payoutId, payoutId, creditId),
  ]);
  return !!(res[1] as any)?.meta?.changes;
}

/**
 * A credit and a payout are matched only when the pair is the one answer (audit R13): the same amount, the credit landing
 * within MATCH_WINDOW_DAYS of the payout's expected arrival, and no other open payout or unclaimed credit of that amount
 * in the window. A credit of the same amount from elsewhere (an owner's top-up) far from any payout is never taken for a
 * settlement, and two candidates are left for an admin: the late-payout alert sends them to reconcile by hand.
 */
const MATCH_WINDOW_DAYS = 5;
/** The only balances#update channel a Stripe payout can arrive on (audit R13). */
export const SETTLEMENT_CHANNEL = 'TRANSFER';
const WINDOW = MATCH_WINDOW_DAYS * DAY;

/** The open payouts a credit could be: same amount, expected arrival within the window of when the credit landed. */
async function payoutsFor(env: Env, amount: number, at: number): Promise<string[]> {
  return (await env.DB.prepare("SELECT id FROM stripe_payouts WHERE status = 'paid' AND amount = ?1 AND ABS(COALESCE(arrival_date, paid_at) - ?2) <= ?3 ORDER BY paid_at LIMIT 3")
    .bind(amount, at, WINDOW).all<{ id: string }>()).results.map((r) => r.id);
}

/** The unclaimed settlement credits a payout could be: same amount, landed within the window of its expected arrival. */
/** SQL: when a credit landed, by Wise's own occurred_at (review v1 P1-16: the time the webhook reached us let a credit
 *  delivered 12 days late match a payout of the same amount), else when it reached us. */
const LANDED = "COALESCE(CAST(strftime('%s', occurred_at) AS INTEGER) * 1000, received_at)";
async function creditsFor(env: Env, amount: number, at: number): Promise<string[]> {
  return (await env.DB.prepare(`SELECT id FROM wise_credits WHERE payout_id IS NULL AND settlement = 1 AND amount = ?1 AND ABS(${LANDED} - ?2) <= ?3 ORDER BY ${LANDED} LIMIT 3`)
    .bind(amount, at, WINDOW).all<{ id: string }>()).results.map((r) => r.id);
}

/** A stored, unmatched settlement credit: the one open payout it can be, when exactly one can. */
async function matchCredit(env: Env, creditId: string): Promise<boolean> {
  const c = await env.DB.prepare(`SELECT amount, ${LANDED} AS received_at FROM wise_credits WHERE id = ? AND payout_id IS NULL AND settlement = 1`).bind(creditId).first<{ amount: number; received_at: number }>();
  if (!c) return false;
  const open = await payoutsFor(env, c.amount, c.received_at);
  if (open.length !== 1) return false;
  const po = (await env.DB.prepare('SELECT COALESCE(arrival_date, paid_at) AS at FROM stripe_payouts WHERE id = ?').bind(open[0]).first<{ at: number }>())!;
  if ((await creditsFor(env, c.amount, po.at)).length !== 1) return false;
  return match(env, creditId, open[0], c.amount);
}

/** An open payout: the one unmatched settlement credit it can be, when exactly one can. */
async function matchPayout(env: Env, payoutId: string): Promise<boolean> {
  const po = await env.DB.prepare("SELECT amount, COALESCE(arrival_date, paid_at) AS at FROM stripe_payouts WHERE id = ? AND status = 'paid'").bind(payoutId).first<{ amount: number; at: number }>();
  if (!po) return false;
  const credits = await creditsFor(env, po.amount, po.at);
  if (credits.length !== 1) return false;
  const c = (await env.DB.prepare(`SELECT ${LANDED} AS received_at FROM wise_credits WHERE id = ?`).bind(credits[0]).first<{ received_at: number }>())!;
  if ((await payoutsFor(env, po.amount, c.received_at)).length !== 1) return false;
  return match(env, credits[0], payoutId, po.amount);
}

export interface WiseBalanceUpdate { amount?: number; currency?: string; transaction_type?: string; channel_name?: string; transfer_reference?: string; occurred_at?: string; step_id?: number | string; balance_id?: number | string; resource?: { profile_id?: number | string } }

/** The balance transaction a balances#update reports, whatever delivery carried it (external review 2026-12-13): Wise's
 *  step_id on the balance (docs.wise.com balances#update), else its transfer reference, time and amount. Null when the
 *  event carries none of them. A manual redelivery has a new X-Delivery-Id but the same transaction. */
export function creditKey(d: WiseBalanceUpdate, pence: number): string | null {
  if (d.step_id != null && String(d.step_id) !== '') return `step:${d.balance_id ?? ''}:${d.step_id}`.slice(0, 120);
  if (d.transfer_reference && d.occurred_at) return `ref:${d.transfer_reference}:${d.occurred_at}:${pence}`.slice(0, 160);
  return null;
}

/** Wise balances#update: a GBP credit on the platform's profile is matched to the oldest open Stripe payout of the same
 *  amount. Debits (the platform's own payouts) and credits that match nothing (a returned creator payout, booked when it
 *  is followed) are stored and left alone. */
export async function wiseBalanceUpdate(env: Env, deliveryId: string, d: WiseBalanceUpdate): Promise<string> {
  if (String(d.transaction_type).toLowerCase() !== 'credit' || String(d.currency).toUpperCase() !== 'GBP') return 'ignored';
  if (env.WISE_PROFILE_ID && (d.resource?.profile_id == null || String(d.resource.profile_id) !== String(env.WISE_PROFILE_ID))) return 'ignored';
  const pence = Math.round(Number(d.amount) * 100);
  if (!Number.isFinite(pence) || pence <= 0) return 'ignored';
  // A credit whose transfer_reference is one of the platform's own transfers is that transfer coming back (docs.wise.com,
  // refund to balance: "refund credits will reference a specific transfer ID you created"); it is booked when the payout
  // is followed, so it is never a settlement.
  const ref = d.transfer_reference ? String(d.transfer_reference).slice(0, 80) : null;
  const own = ref ? !!(await env.DB.prepare('SELECT 1 FROM payouts WHERE wise_transfer_id = ?').bind(ref).first()) : false;
  // Only a bank transfer can be a Stripe payout (audit R13): Stripe pays into the GBP account details, which Wise reports
  // with channel_name TRANSFER (docs.wise.com balances#update, credit sample). Anything else (a card top-up arrives as
  // CARD, seen in the Wise sandbox 2026-12-13) or a credit with no channel is stored but never matched to a payout; an
  // unmatched payout still goes to an admin after its grace days.
  const channel = d.channel_name ? String(d.channel_name).slice(0, 40) : null;
  const bank = String(channel || '').toUpperCase() === SETTLEMENT_CHANNEL;
  // the same balance transaction delivered again under another delivery id is the credit already stored, never a second
  const key = creditKey(d, pence);
  const known = key ? await env.DB.prepare('SELECT id FROM wise_credits WHERE txn_key = ?').bind(key).first<{ id: string }>() : null;
  const id = known?.id || deliveryId;
  // A credit with no stable identity of its own (no step id, no reference and time) is never matched automatically
  // (review v1 P1-17: the same credit delivered twice under two delivery ids matched two payouts of the same amount): it is
  // stored for an admin, and the payout it may be goes to them as late.
  const anon = !key;
  const ins = known ? { meta: { changes: 0 } } : await env.DB.prepare("INSERT OR IGNORE INTO wise_credits (id, amount, currency, occurred_at, channel, reference, settlement, received_at, txn_key) VALUES (?, ?, 'GBP', ?, ?, ?, ?, ?, ?)")
    .bind(deliveryId, pence, d.occurred_at ? String(d.occurred_at).slice(0, 40) : null, channel, ref, own || !bank || anon ? 0 : 1, now(), key).run();
  if (own) return 'returned_transfer';
  if (!bank) return 'not_settlement';
  if (anon) return 'unmatched_no_reference';
  // a redelivery of a credit stored before a failed match tries the match again
  const done = !ins.meta.changes && !!(await env.DB.prepare('SELECT 1 FROM wise_credits WHERE id = ? AND payout_id IS NOT NULL').bind(id).first());
  if (done) return 'duplicate';
  return (await matchCredit(env, id)) ? 'matched' : 'unmatched';
}

/** Every run: Stripe payouts still in transit some days after their expected arrival are sent to an admin, once each. */
export async function reconcileCash(env: Env): Promise<number> {
  const t = now();
  // matches a failed webhook left undone (a credit and a payout of the same amount, both open) are made first
  const pending = (await env.DB.prepare("SELECT DISTINCT p.id FROM stripe_payouts p JOIN wise_credits c ON c.amount = p.amount AND c.payout_id IS NULL AND c.settlement = 1 WHERE p.status = 'paid' ORDER BY p.paid_at LIMIT 20").all<{ id: string }>()).results;
  for (const p of pending) await matchPayout(env, p.id);
  const late = (await env.DB.prepare("SELECT id, amount, arrival_date, paid_at FROM stripe_payouts WHERE status = 'paid' AND alerted_at IS NULL AND COALESCE(arrival_date, paid_at) < ? LIMIT 20")
    .bind(t - ARRIVAL_GRACE_DAYS * DAY).all<{ id: string; amount: number; arrival_date: number | null; paid_at: number }>()).results;
  for (const p of late) {
    const r = await env.DB.prepare('UPDATE stripe_payouts SET alerted_at = ? WHERE id = ? AND alerted_at IS NULL').bind(t, p.id).run();
    if (!r.meta.changes) continue;
    await moneyAlertMail(env, 'a Stripe payout has not reached Wise', [
      `Stripe payout ${p.id} of ${(p.amount / 100).toFixed(2)} GBP was due ${new Date(p.arrival_date ?? p.paid_at).toISOString().slice(0, 10)}, and no Wise GBP credit of that amount has been matched to it.`,
      'Compare the Stripe payout with the Wise balance statement. A credit of a different amount (a bank fee), one far from the expected arrival, or two credits or payouts of the same amount at once are not matched automatically.']).catch(() => 0);
  }
  return late.length;
}

/** The fees in a dispute's balance transactions (the dispute fee, and its return if reinstated), as provider expense. */
export async function disputeFees(env: Env, d: StripeDispute): Promise<number> {
  const stmts = [];
  for (const bt of d.balance_transactions || []) {
    if (!bt.id || String(bt.currency || '').toLowerCase() !== 'gbp' || !bt.fee) continue;
    stmts.push(...journal(env, d.id, `dispute_fee:${bt.id}`, [['provider_expense', bt.fee], ['stripe_clearing', -bt.fee]], { evidence: `${bt.id} fee ${bt.fee} on dispute ${d.id}` }));
  }
  if (stmts.length) await env.DB.batch(stmts);
  return stmts.length;
}

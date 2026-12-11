// Creator payouts (payments v5, /legal/payouts). The platform owes each creator their revenue share, kept in US dollars
// in creator_ledger (src/earnings.ts). A creator gives their payout details once (a payout profile), an admin checks them
// and the tax form, and the creator then asks for their available earnings once they reach the minimum. The platform pays
// from its own funds through Wise Business; the admin who sends the transfer records it here (paid, or failed, which gives
// the amount back). Stripe is only used to take payments: nothing here calls it except reading a sale's processing fee.
import { AppError, bad, type Env } from './env';
import type { Settings } from './settings';
import { stripe } from './stripe';
import { setProcessingFee, type Item } from './earnings';
import { now, rid } from './util';

export const TAX_FORMS = ['W-9', 'W-8BEN', 'W-8BEN-E'] as const;
export type TaxForm = typeof TAX_FORMS[number];
/** Countries a US business cannot pay (OFAC comprehensive sanctions) or Wise does not send to. */
export const NO_PAYOUT_COUNTRIES = ['CU', 'IR', 'KP', 'SY', 'RU', 'BY'];
/** Currencies a creator can ask to receive; Wise converts from USD. */
export const PAYOUT_CURRENCIES = ['USD', 'EUR', 'GBP', 'CAD', 'AUD', 'NZD', 'JPY', 'HKD', 'SGD', 'CNY', 'KRW', 'TWD', 'MXN', 'BRL', 'INR', 'CHF', 'SEK', 'NOK', 'DKK', 'PLN', 'CZK', 'HUF', 'RON', 'TRY', 'ZAR', 'IDR', 'MYR', 'PHP', 'THB', 'VND', 'AED', 'ILS'];

export interface PayoutProfile { legal_name: string; entity: 'individual' | 'company'; country: string; tax_form: TaxForm; wise_email: string; currency: string; submitted_at: number; updated_at: number; verified_at: number | null }
export interface Balance { total: number; available: number; pending: number; held: number }

/** SQL: whether a ledger row (alias l) counts towards the available balance at time ?1: it has cleared its review period,
 *  and, for a credit, no refund request for its sale is still waiting for a decision. */
const CLEARED = `(l.available_at <= ?1 AND NOT (l.amount_cents > 0 AND EXISTS (SELECT 1 FROM refund_requests rr WHERE rr.purchase_id = l.ref AND rr.status = 'pending')))`;

/** What the platform owes a creator: in total, available to ask for now, and still in its review period (pending). held is
 *  the part of pending that waits on an open refund request. Never negative: a debit larger than what is available (a
 *  refund of a sale already paid out) comes off future earnings. */
export async function balanceOf(env: Env, userId: string, at = now()): Promise<Balance> {
  const r = await env.DB.prepare(`SELECT COALESCE(SUM(l.amount_cents), 0) AS total, COALESCE(SUM(CASE WHEN ${CLEARED} THEN l.amount_cents ELSE 0 END), 0) AS available,
      COALESCE(SUM(CASE WHEN l.amount_cents > 0 AND l.available_at <= ?1 AND NOT ${CLEARED} THEN l.amount_cents ELSE 0 END), 0) AS held
    FROM creator_ledger l WHERE l.user_id = ?2`).bind(at, userId).first<{ total: number; available: number; held: number }>();
  const total = r?.total || 0, available = Math.max(0, Math.min(total, r?.available || 0));
  return { total, available, pending: Math.max(0, total - available), held: Math.max(0, r?.held || 0) };
}

export async function profileOf(env: Env, userId: string): Promise<PayoutProfile | null> {
  return await env.DB.prepare('SELECT legal_name, entity, country, tax_form, wise_email, currency, submitted_at, updated_at, verified_at FROM payout_profiles WHERE user_id = ?').bind(userId).first<PayoutProfile>();
}

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,40}$/;

/** Checks and saves a creator's payout details. Changing them takes the verification away again: an admin checks the new
 *  details before the next payout, and a payout already requested keeps the details it was requested with. */
export async function setProfile(env: Env, userId: string, b: Record<string, unknown>): Promise<PayoutProfile> {
  const legal_name = String(b.legal_name || '').trim().replace(/\s+/g, ' ');
  const entity = b.entity === 'company' ? 'company' : b.entity === 'individual' ? 'individual' : null;
  const country = String(b.country || '').trim().toUpperCase();
  const tax_form = TAX_FORMS.find((f) => f === b.tax_form);
  const wise_email = String(b.wise_email || '').trim().toLowerCase();
  const currency = String(b.currency || '').trim().toUpperCase();
  if (legal_name.length < 2 || legal_name.length > 140) throw bad('Enter your full legal name (or your company\'s), as on your bank account.');
  if (!entity) throw bad('Choose whether you are paid as an individual or a company.');
  if (!/^[A-Z]{2}$/.test(country)) throw bad('Choose your country of tax residence.');
  if (NO_PAYOUT_COUNTRIES.includes(country)) throw new AppError(409, 'We cannot pay creators resident in this country.', 'payout_country');
  if (!tax_form) throw bad('Choose your tax form: W-9, W-8BEN or W-8BEN-E.');
  // US persons give a W-9; everyone else a W-8BEN (individuals) or W-8BEN-E (entities)
  const want: TaxForm = country === 'US' ? 'W-9' : entity === 'company' ? 'W-8BEN-E' : 'W-8BEN';
  if (tax_form !== want) throw new AppError(400, `For your country and type, the tax form is ${want}.`, 'tax_form');
  if (!EMAIL.test(wise_email)) throw bad('Enter the email address Wise should pay.');
  if (!PAYOUT_CURRENCIES.includes(currency)) throw bad('Choose a payout currency.');
  if (b.confirm !== true) throw bad('Confirm that the details are yours and true.');
  const t = now();
  await env.DB.prepare(`INSERT INTO payout_profiles (user_id, legal_name, entity, country, tax_form, wise_email, currency, submitted_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)
      ON CONFLICT(user_id) DO UPDATE SET verified_at = CASE WHEN legal_name = ?2 AND entity = ?3 AND country = ?4 AND tax_form = ?5 AND wise_email = ?6 AND currency = ?7 THEN verified_at ELSE NULL END,
        verified_by = CASE WHEN legal_name = ?2 AND entity = ?3 AND country = ?4 AND tax_form = ?5 AND wise_email = ?6 AND currency = ?7 THEN verified_by ELSE NULL END,
        legal_name = ?2, entity = ?3, country = ?4, tax_form = ?5, wise_email = ?6, currency = ?7, updated_at = ?8`)
    .bind(userId, legal_name, entity, country, tax_form, wise_email, currency, t).run();
  return (await profileOf(env, userId))!;
}

/** Asks for a payout of all available earnings. Needs verified details and at least the minimum (admin setting
 *  payout_min_cents); one request at a time. The amount is reserved at once. */
export async function requestPayout(env: Env, s: Pick<Settings, 'payout_min_cents'>, userId: string): Promise<{ id: string; amount_cents: number }> {
  const prof = await profileOf(env, userId);
  if (!prof) throw new AppError(409, 'Add your payout details first.', 'payout_profile_required');
  if (!prof.verified_at) throw new AppError(409, 'Your payout details are waiting to be checked. You can ask for a payout once they are.', 'payout_profile_unverified');
  if (await env.DB.prepare("SELECT 1 FROM payouts WHERE user_id = ? AND status = 'requested'").bind(userId).first())
    throw new AppError(409, 'A payout is already on its way. You can ask for the next one when it has been sent.', 'payout_open');
  const t = now(), bal = await balanceOf(env, userId, t), min = Math.max(1, s.payout_min_cents || 0), minUsd = (min / 100).toFixed(2);
  if (bal.available < min) throw new AppError(409, `You can ask for a payout once at least USD ${minUsd} is available.`, 'payout_below_minimum');
  const id = 'po_' + rid(20), amount = bal.available;
  // the reservation is guarded on the balance it was worked out from still being there (two requests at once)
  const [ins] = await env.DB.batch([
    env.DB.prepare(`INSERT INTO payouts (id, user_id, amount_cents, status, legal_name, wise_email, currency, requested_at)
        SELECT ?1, ?2, ?3, 'requested', ?4, ?5, ?6, ?7 WHERE NOT EXISTS (SELECT 1 FROM payouts WHERE user_id = ?2 AND status = 'requested')`)
      .bind(id, userId, amount, prof.legal_name, prof.wise_email, prof.currency, t),
    env.DB.prepare("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at) SELECT ?1, 'payout', ?2, ?3, 'Payout through Wise', ?4, ?4 WHERE EXISTS (SELECT 1 FROM payouts WHERE id = ?3)")
      .bind(userId, -amount, id, t),
  ]);
  if (!ins.meta.changes) throw new AppError(409, 'A payout is already on its way.', 'payout_open');
  return { id, amount_cents: amount };
}

/** An admin records what happened to a payout: sent through Wise (with the transfer's id), or failed / cancelled, which
 *  gives the amount back to the creator's available earnings. Only a requested payout can be decided, once. */
export async function decidePayout(env: Env, adminId: string, payoutId: string, outcome: 'paid' | 'failed' | 'canceled', ref: string, note: string): Promise<void> {
  const p = await env.DB.prepare("SELECT id, user_id, amount_cents FROM payouts WHERE id = ? AND status = 'requested'").bind(payoutId).first<{ id: string; user_id: string; amount_cents: number }>();
  if (!p) throw new AppError(409, 'This payout has already been decided.', 'payout_decided');
  const wiseRef = String(ref || '').trim().slice(0, 80);
  if (outcome === 'paid' && !wiseRef) throw bad('Enter the Wise transfer id.');
  const t = now();
  const [upd] = await env.DB.batch([
    env.DB.prepare("UPDATE payouts SET status = ?1, wise_ref = ?2, note = ?3, decided_at = ?4, decided_by = ?5 WHERE id = ?6 AND status = 'requested'")
      .bind(outcome, wiseRef || null, String(note || '').trim().slice(0, 500) || null, t, adminId, p.id),
    ...(outcome === 'paid' ? [] : [env.DB.prepare("INSERT OR IGNORE INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at) SELECT ?1, 'payout_returned', ?2, ?3, ?4, ?5, ?5 WHERE EXISTS (SELECT 1 FROM payouts WHERE id = ?3 AND decided_at = ?5)")
      .bind(p.user_id, p.amount_cents, p.id, outcome === 'failed' ? 'Payout failed, amount returned' : 'Payout cancelled, amount returned', t)]),
  ]);
  if (!upd.meta.changes) throw new AppError(409, 'This payout has already been decided.', 'payout_decided');
}

/** An admin has checked a creator's details and received their tax form. */
export async function verifyProfile(env: Env, adminId: string, userId: string, on: boolean): Promise<void> {
  const r = await env.DB.prepare('UPDATE payout_profiles SET verified_at = ?1, verified_by = ?2 WHERE user_id = ?3').bind(on ? now() : null, on ? adminId : null, userId).run();
  if (!r.meta.changes) throw new AppError(404, 'This creator has no payout details.', 'not_found');
}

/** The creator's own payout history and ledger, newest first. */
export async function payoutView(env: Env, userId: string) {
  const [balance, profile, payouts, ledger] = await Promise.all([
    balanceOf(env, userId), profileOf(env, userId),
    env.DB.prepare('SELECT id, amount_cents, status, currency, wise_ref, note, requested_at, decided_at FROM payouts WHERE user_id = ? ORDER BY requested_at DESC LIMIT 50').bind(userId).all(),
    env.DB.prepare('SELECT kind, amount_cents, ref, note, available_at, created_at FROM creator_ledger WHERE user_id = ? ORDER BY id DESC LIMIT 50').bind(userId).all(),
  ]);
  return { balance, profile, payouts: payouts.results, ledger: ledger.results };
}

/** Payouts waiting for an admin, and creators whose details wait to be checked. */
export async function adminPayouts(env: Env) {
  const [open, recent, profiles] = await Promise.all([
    env.DB.prepare("SELECT p.*, u.name, u.email FROM payouts p JOIN users u ON u.id = p.user_id WHERE p.status = 'requested' ORDER BY p.requested_at LIMIT 100").all(),
    env.DB.prepare("SELECT p.*, u.name, u.email FROM payouts p JOIN users u ON u.id = p.user_id WHERE p.status != 'requested' ORDER BY p.decided_at DESC LIMIT 50").all(),
    env.DB.prepare('SELECT f.*, u.name, u.email FROM payout_profiles f JOIN users u ON u.id = f.user_id ORDER BY f.verified_at IS NOT NULL, f.updated_at DESC LIMIT 200').all(),
  ]);
  return { open: open.results, recent: recent.results, profiles: profiles.results };
}

/**
 * Stripe's processing fee on a sale, in USD cents: the fee on the charge's balance transaction, as a share of what the
 * charge settled for, applied to the sale's USD price. So it holds whatever currency the buyer paid in (Adaptive Pricing)
 * and whatever currency the platform settles in. null while Stripe has not made the balance transaction yet.
 */
export async function stripeProcessingCents(env: Env, paymentIntent: string, priceCents: number): Promise<number | null> {
  const pi = await stripe<any>(env, 'GET', `/payment_intents/${encodeURIComponent(paymentIntent)}`, { 'expand[]': 'latest_charge.balance_transaction' });
  const bt = pi?.latest_charge?.balance_transaction;
  if (!bt || typeof bt !== 'object' || !(bt.amount > 0)) return null;
  return Math.max(0, Math.round(priceCents * Math.max(0, bt.fee || 0) / bt.amount));
}

/** Fills in Stripe's fee on recent sales recorded before Stripe had it (a few each run, from the scheduled job). */
export async function fillProcessingFees(env: Env, max = 10): Promise<number> {
  const rows = (await env.DB.prepare(`SELECT 'game' AS item, id, payment_intent, price_cents FROM purchases WHERE processing_cents IS NULL AND provider = 'stripe' AND stripe_account IS NULL AND payment_intent IS NOT NULL AND duplicate = 0 AND created_at > ?1
      UNION ALL SELECT 'skill', id, payment_intent, price_cents FROM skill_purchases WHERE processing_cents IS NULL AND provider = 'stripe' AND stripe_account IS NULL AND payment_intent IS NOT NULL AND created_at > ?1 LIMIT ?2`)
    .bind(now() - 30 * 86400000, max).all<{ item: Item; id: string; payment_intent: string; price_cents: number }>()).results;
  let n = 0;
  for (const r of rows) {
    const fee = await stripeProcessingCents(env, r.payment_intent, r.price_cents).catch((e) => { console.warn('processing fee lookup failed', r.id, e); return null; });
    if (fee != null && await setProcessingFee(env, r.item, r.id, fee)) n++;
  }
  return n;
}

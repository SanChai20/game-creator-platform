// Creator withdrawals (payments v7.3 §7, /legal/payouts). The platform owes each creator their GBP share of each sale, kept
// in creator_ledger (src/earnings.ts). A creator who is eligible (payee, agreement, identity and tax checks) binds a Wise
// recipient, asks for a GBP amount between the minimum (default £100) and what is available, sees a Wise quote (receiving
// currency, estimated receipt, timing, withholding) and authorises it. The amount is reserved at once. A scheduled job
// then funds it from Horylo's Wise GBP balance without an operator: it rechecks refunds and disputes, refreshes an expired
// quote (and asks again when the new one falls outside what was authorised), reserves cash, creates the transfer with a
// fixed customerTransactionId and funds it once, then follows Wise until the money is sent, delivered or returned.
// Wise's fees are billed to Horylo and never come out of the creator's amount. v7.3 adds: withdrawals are funded oldest
// first (a request that cannot be paid in full makes the later ones wait), only from cash above the owner-approved GBP
// reserve floor; a changed payout account is used only 48 hours after the change; a step the creator must take has 7
// days before an unfunded attempt is cancelled; and a final settlement below the minimum when an account ends.
import { AppError, bad, type Env } from './env';
import type { Settings } from './settings';
import { stripe } from './stripe';
import { journal, setProcessingFee, type Item } from './earnings';
import { CURRENCY, gbp } from './money';
import { WiseUnknown, WISE_CANCELLED, WISE_FINAL_RETURNED, WISE_SENT, wise, wiseMode, type WiseApi } from './wise';
import { now, rid } from './util';
import { payoutActionMail } from './mail';
import { keyMode as stripeKeyMode } from './stripe-sandbox';

export const TAX_FORMS = ['W-9', 'W-8BEN', 'W-8BEN-E'] as const;
export type TaxForm = typeof TAX_FORMS[number];
/** Countries a US business cannot pay (OFAC comprehensive sanctions) or Wise does not send to. */
export const NO_PAYOUT_COUNTRIES = ['CU', 'IR', 'KP', 'SY', 'RU', 'BY'];
/** Currencies a creator can ask to receive; Wise converts from GBP. */
export const PAYOUT_CURRENCIES = ['GBP', 'EUR', 'USD', 'CAD', 'AUD', 'NZD', 'JPY', 'HKD', 'SGD', 'CNY', 'KRW', 'MXN', 'BRL', 'INR', 'CHF', 'SEK', 'NOK', 'DKK', 'PLN', 'CZK', 'HUF', 'RON', 'TRY', 'ZAR', 'IDR', 'MYR', 'PHP', 'THB', 'VND', 'AED', 'ILS'];
/** The agreement version a creator accepts with their payout details (Creator Distribution Agreement + Earnings and
 *  Payout Policy). Bump it with a material change to either text. */
export const AGREEMENT_VERSION = '2026-12-11.v7.3';

export interface PayoutProfile {
  legal_name: string; entity: 'individual' | 'company'; country: string; tax_form: TaxForm; currency: string;
  agreement_version: string | null; agreement_accepted_at: number | null;
  eligibility: 'pending' | 'approved' | 'rejected'; eligibility_source: 'fixture' | 'review' | null; identity_status: string; tax_status: string;
  wise_recipient_id: string | null; recipient_currency: string | null; recipient_type: string | null; recipient_summary: string | null; recipient_verified_at: number | null;
  /** a changed recipient is used for a withdrawal only from this time */
  recipient_usable_at: number | null;
  submitted_at: number; updated_at: number;
}
/** In GBP pence. available: free to withdraw; pending: in review or held by an open refund; reserved: in a withdrawal on
 *  its way; offset: owed back by the creator after a refund of earnings already paid, taken from future earnings. */
export interface Balance { total: number; available: number; pending: number; held: number; reserved: number; offset: number; currency: 'gbp' }

const OPEN = "('quoted', 'reauth', 'authorized', 'funding', 'unknown', 'held')";

/** SQL: whether a ledger row (alias l) counts towards the available balance at time ?1: it has cleared its review period,
 *  and, for a credit, no refund request for its sale is still open (asked for, or sent to Stripe and not yet succeeded). */
const CLEARED = `(l.available_at <= ?1 AND l.evidence_hold = 0 AND NOT (l.amount_cents > 0 AND EXISTS (SELECT 1 FROM refund_requests rr WHERE rr.purchase_id = l.ref AND rr.status IN ('pending', 'refunding'))))`;

/** What the platform owes a creator in GBP. Never a negative available amount: a debit larger than what is there (a
 *  refund of a sale already paid out) is an offset that comes off future earnings. */
export async function balanceOf(env: Env, userId: string, at = now()): Promise<Balance> {
  const r = await env.DB.prepare(`SELECT COALESCE(SUM(l.amount_cents), 0) AS total, COALESCE(SUM(CASE WHEN ${CLEARED} THEN l.amount_cents ELSE 0 END), 0) AS available,
      COALESCE(SUM(CASE WHEN l.amount_cents > 0 AND l.available_at <= ?1 AND NOT ${CLEARED} THEN l.amount_cents ELSE 0 END), 0) AS held,
      COALESCE(-SUM(CASE WHEN l.kind = 'payout' THEN l.amount_cents WHEN l.kind = 'payout_returned' THEN l.amount_cents ELSE 0 END), 0) AS out
    FROM creator_ledger l WHERE l.user_id = ?2 AND l.currency = ?3`).bind(at, userId, CURRENCY).first<{ total: number; available: number; held: number; out: number }>();
  const reserved = (await env.DB.prepare(`SELECT COALESCE(SUM(amount_pence), 0) AS n FROM payouts WHERE user_id = ? AND status IN ('authorized', 'reauth', 'funding', 'unknown', 'held')`).bind(userId).first<{ n: number }>())?.n || 0;
  const total = r?.total || 0, available = Math.max(0, Math.min(total, r?.available || 0));
  return { total, available, pending: Math.max(0, total - available), held: Math.max(0, r?.held || 0), reserved, offset: Math.max(0, -total), currency: 'gbp' };
}

export async function profileOf(env: Env, userId: string): Promise<PayoutProfile | null> {
  return await env.DB.prepare('SELECT * FROM payout_profiles WHERE user_id = ?').bind(userId).first<PayoutProfile>();
}

/** Whether this deployment may treat a pre-approved test creator as eligible: only against a Wise sandbox (or the mock)
 *  and a Stripe test key. A fixture can never approve a live payout. */
export const fixturesAllowed = (env: Env) => { const w = wiseMode(env); return (w === 'sandbox' || w === 'mock') && stripeKeyMode(env) !== 'live'; };

/** One eligibility decision for both phases: phase 1 sandbox fixtures and phase 2 recorded reviews. */
export function eligible(env: Env, p: PayoutProfile | null): { ok: boolean; reason?: string } {
  if (!p) return { ok: false, reason: 'payout_profile_required' };
  if (p.eligibility !== 'approved') return { ok: false, reason: p.eligibility === 'rejected' ? 'payout_ineligible' : 'payout_review_pending' };
  if (p.eligibility_source === 'fixture' ? !fixturesAllowed(env) : p.eligibility_source !== 'review') return { ok: false, reason: 'payout_review_pending' };
  if (p.agreement_version !== AGREEMENT_VERSION || !p.agreement_accepted_at) return { ok: false, reason: 'agreement_required' };
  if (p.identity_status !== 'approved' || p.tax_status !== 'approved') return { ok: false, reason: 'payout_review_pending' };
  return { ok: true };
}

/** Checks and saves a creator's payee details and their acceptance of the agreement. Changing who is paid sends the
 *  profile back to review and unbinds the recipient; a withdrawal already authorised keeps its recipient. */
export async function setProfile(env: Env, userId: string, b: Record<string, unknown>): Promise<PayoutProfile> {
  const legal_name = String(b.legal_name || '').trim().replace(/\s+/g, ' ');
  const entity = b.entity === 'company' ? 'company' : b.entity === 'individual' ? 'individual' : null;
  const country = String(b.country || '').trim().toUpperCase();
  const tax_form = TAX_FORMS.find((f) => f === b.tax_form);
  const currency = String(b.currency || '').trim().toUpperCase();
  if (legal_name.length < 2 || legal_name.length > 140) throw bad('Enter your full legal name (or your company\'s), as on your bank account.');
  if (!entity) throw bad('Choose whether you are paid as an individual or a company.');
  if (!/^[A-Z]{2}$/.test(country)) throw bad('Choose your country of tax residence.');
  if (NO_PAYOUT_COUNTRIES.includes(country)) throw new AppError(409, 'We cannot pay creators resident in this country.', 'payout_country');
  if (!tax_form) throw bad('Choose your tax form: W-9, W-8BEN or W-8BEN-E.');
  const want: TaxForm = country === 'US' ? 'W-9' : entity === 'company' ? 'W-8BEN-E' : 'W-8BEN';
  if (tax_form !== want) throw new AppError(400, `For your country and type, the tax form is ${want}.`, 'tax_form');
  if (!PAYOUT_CURRENCIES.includes(currency)) throw bad('Choose a payout currency.');
  if (b.confirm !== true) throw bad('Confirm that the details are yours and true.');
  if (b.accept !== true) throw new AppError(400, 'Accept the Creator Distribution Agreement and the Earnings and Payout Policy.', 'agreement_required');
  const t = now();
  await env.DB.prepare(`INSERT INTO payout_profiles (user_id, legal_name, entity, country, tax_form, currency, agreement_version, agreement_accepted_at, submitted_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8, ?8)
      ON CONFLICT(user_id) DO UPDATE SET
        eligibility = CASE WHEN legal_name = ?2 AND entity = ?3 AND country = ?4 AND tax_form = ?5 THEN eligibility ELSE 'pending' END,
        identity_status = CASE WHEN legal_name = ?2 AND entity = ?3 AND country = ?4 THEN identity_status ELSE 'pending' END,
        tax_status = CASE WHEN country = ?4 AND tax_form = ?5 AND entity = ?3 THEN tax_status ELSE 'pending' END,
        wise_recipient_id = CASE WHEN legal_name = ?2 AND currency = ?6 THEN wise_recipient_id ELSE NULL END,
        recipient_verified_at = CASE WHEN legal_name = ?2 AND currency = ?6 THEN recipient_verified_at ELSE NULL END,
        legal_name = ?2, entity = ?3, country = ?4, tax_form = ?5, currency = ?6, agreement_version = ?7, agreement_accepted_at = ?8, updated_at = ?8`)
    .bind(userId, legal_name, entity, country, tax_form, currency, AGREEMENT_VERSION, t).run();
  return (await profileOf(env, userId))!;
}

/** Phase 1: a sandbox-only test creator whose payee, agreement, identity and tax checks are pre-approved. Refused on a
 *  live deployment. */
export async function seedFixtureCreator(env: Env, adminId: string, userId: string): Promise<PayoutProfile> {
  if (!fixturesAllowed(env)) throw new AppError(403, 'Test creators can only be set up against the Wise sandbox and a Stripe test key.', 'fixture_live');
  const t = now();
  await env.DB.prepare(`INSERT INTO payout_profiles (user_id, legal_name, entity, country, tax_form, currency, agreement_version, agreement_accepted_at, eligibility, eligibility_source, identity_status, tax_status, reviewed_by, reviewed_at, submitted_at, updated_at)
      VALUES (?1, 'Sandbox Test Creator', 'individual', 'GB', 'W-8BEN', 'GBP', ?2, ?3, 'approved', 'fixture', 'approved', 'approved', ?4, ?3, ?3, ?3)
      ON CONFLICT(user_id) DO UPDATE SET agreement_version = ?2, agreement_accepted_at = ?3, eligibility = 'approved', eligibility_source = 'fixture', identity_status = 'approved', tax_status = 'approved', reviewed_by = ?4, reviewed_at = ?3, updated_at = ?3`)
    .bind(userId, AGREEMENT_VERSION, t, adminId).run();
  return (await profileOf(env, userId))!;
}

/** Phase 2: an admin records the outcome of a creator's identity and tax review. Approving needs both to pass. */
export async function reviewProfile(env: Env, adminId: string, userId: string, r: { identity: 'approved' | 'rejected' | 'pending'; tax: 'approved' | 'rejected' | 'pending' }): Promise<void> {
  const ok = ['approved', 'rejected', 'pending'];
  if (!ok.includes(r.identity) || !ok.includes(r.tax)) throw bad('identity and tax are approved, rejected or pending.');
  const decision = r.identity === 'approved' && r.tax === 'approved' ? 'approved' : r.identity === 'rejected' || r.tax === 'rejected' ? 'rejected' : 'pending';
  const u = await env.DB.prepare("UPDATE payout_profiles SET identity_status = ?1, tax_status = ?2, eligibility = ?3, eligibility_source = 'review', reviewed_by = ?4, reviewed_at = ?5, updated_at = ?5 WHERE user_id = ?6")
    .bind(r.identity, r.tax, decision, adminId, now(), userId).run();
  if (!u.meta.changes) throw new AppError(404, 'This creator has no payout details.', 'not_found');
}

/** Account types a creator can bind. Alipay (mainland China, GBP to CNY) only once its separate release checks passed. */
const RECIPIENT_TYPES = ['sort_code', 'iban', 'aba', 'swift_code', 'email', 'alipay', 'canadian', 'australian', 'hongkong', 'japanese', 'korean', 'indian', 'mexican', 'brazil', 'singapore'];

/** Binds a Wise recipient in the creator's own name, once they are eligible. Wise validates the details. */
export async function bindRecipient(env: Env, s: Pick<Settings, 'payout_alipay_enabled' | 'payout_account_hold_hours'>, userId: string, b: Record<string, unknown>, api: WiseApi = wise(env)): Promise<PayoutProfile> {
  const p = await profileOf(env, userId), e = eligible(env, p);
  if (!e.ok) throw new AppError(409, 'Your payout account can be linked once your identity, tax and agreement checks have passed.', e.reason);
  const type = String(b.type || ''), details = (b.details && typeof b.details === 'object' ? b.details : {}) as Record<string, unknown>;
  if (!RECIPIENT_TYPES.includes(type)) throw bad('Choose how you are paid.');
  if (type === 'alipay' && (!s.payout_alipay_enabled || p!.currency !== 'CNY')) throw new AppError(409, 'Alipay payouts are not available yet.', 'alipay_off');
  const r = await api.createRecipient({ currency: p!.currency, type, holder: p!.legal_name, details });
  // A change of payout account (any account linked before) is used only after a wait, and the creator is told, so a
  // takeover of the account cannot redirect money at once. A withdrawal already submitted keeps its own recipient.
  const t = now(), changed = !!p!.recipient_summary, usable = changed ? t + Math.max(0, s.payout_account_hold_hours) * 3600000 : t;
  await env.DB.prepare('UPDATE payout_profiles SET wise_recipient_id = ?, recipient_currency = ?, recipient_type = ?, recipient_summary = ?, recipient_verified_at = ?, recipient_usable_at = ?, updated_at = ? WHERE user_id = ?')
    .bind(r.id, r.currency, r.type, r.summary.slice(0, 80), t, usable, t, userId).run();
  if (changed) await payoutActionMail(env, userId, 'account_changed', { until: usable }).catch((e) => console.error('payout account mail failed', e));
  return (await profileOf(env, userId))!;
}

/** Tax withheld by law from a withdrawal, in pence. None applies under the launch schedule (Form W-8BEN treaty review is
 *  part of the phase 2 tax review); the field is carried so any statutory withholding is shown apart, never as a fee. */
export function withholdingFor(_p: PayoutProfile, _amount: number): number { return 0; }

type PayoutRow = { id: string; user_id: string; final?: number; action_due_at?: number | null; requested_at?: number; amount_pence: number; withholding_pence: number; net_pence: number; status: string; recipient_id: string; target_currency: string; quote_id: string | null; quote_expires_at: number | null; wise_fee_pence: number | null; source_debit_pence: number | null; target_estimate: number | null; min_receipt: number | null; customer_transaction_id: string | null; wise_transfer_id: string | null; wise_status: string | null; funded_at: number | null; attempts: number };

/** A quote with Wise's fee kept off the creator's principal: same currency, the creator receives exactly the GBP asked
 *  for; another currency, the whole net GBP is converted and Wise's fee is added on top of Horylo's debit. */
async function quoteFor(api: WiseApi, net: number, target: string, recipientId: string) {
  if (target === 'GBP') return api.quote({ target, targetMinor: net, recipientId });
  const first = await api.quote({ target, sourcePence: net, recipientId });
  const q = await api.quote({ target, sourcePence: net + first.fee, recipientId });
  return q;
}

/** Disclosure shown before the creator authorises. */
export function disclosure(p: PayoutRow & { rate?: number | null }) {
  return {
    id: p.id, status: p.status, amount_pence: p.amount_pence, withholding_pence: p.withholding_pence, net_pence: p.net_pence,
    receive_currency: p.target_currency, estimated_receipt: p.target_estimate, rate: p.rate ?? null, quote_expires_at: p.quote_expires_at,
    fee_paid_by_hearthcade_pence: p.wise_fee_pence, timing: 'Usually within 1 to 2 business days once sent',
    note: 'HearthCade pays the Wise fee. Your bank or receiving institution may apply its own charges.',
  };
}

/** Step 1: the creator asks for a GBP amount. Checks eligibility, the minimum and what is available, and gets a quote.
 *  Nothing is reserved yet. */
export async function requestPayout(env: Env, s: Pick<Settings, 'payout_min_cents' | 'payouts_enabled' | 'payout_fee_cap_percent'>, userId: string, amountPence: number, api: WiseApi = wise(env), opts: { final?: boolean } = {}) {
  if (!s.payouts_enabled) throw new AppError(409, 'Withdrawals are not open yet.', 'payouts_off');
  const prof = await profileOf(env, userId), e = eligible(env, prof);
  if (!e.ok) throw new AppError(409, 'Your payout checks are not complete yet.', e.reason);
  if (!prof!.wise_recipient_id || !prof!.recipient_verified_at) throw new AppError(409, 'Link your payout account first.', 'recipient_required');
  const t = now();
  if ((prof!.recipient_usable_at || 0) > t) throw new AppError(409, `Your new payout account can be used from ${new Date(prof!.recipient_usable_at!).toISOString().slice(0, 16).replace('T', ' ')} UTC.`, 'payout_account_hold');
  // a final settlement (the account or agreement ends) pays what is left, even below the usual minimum
  const amount = Math.round(Number(amountPence)), min = opts.final ? 1 : Math.max(1, s.payout_min_cents || 0);
  if (!Number.isInteger(amount) || amount <= 0) throw bad('Enter the amount to withdraw, in pounds.');
  // a quote nobody authorised within its life is dropped, so it never blocks a new request
  await env.DB.prepare("UPDATE payouts SET status = 'canceled', closed_at = ?1, updated_at = ?1, note = 'Quote not authorised' WHERE user_id = ?2 AND status = 'quoted' AND quote_expires_at < ?1").bind(t, userId).run();
  if (await env.DB.prepare(`SELECT 1 FROM payouts WHERE user_id = ? AND status IN ${OPEN}`).bind(userId).first())
    throw new AppError(409, 'A withdrawal is already in progress. You can ask for the next one when it has been sent.', 'payout_open');
  const bal = await balanceOf(env, userId, t);
  if (bal.available < min) throw new AppError(409, `You can withdraw once at least ${gbp(min)} is available.`, 'payout_below_minimum', gbp(min));
  if (amount < min || amount > bal.available) throw new AppError(400, `Withdraw from ${gbp(min)} to ${gbp(bal.available)}.`, 'payout_amount', `${gbp(min)}..${gbp(bal.available)}`);
  const withholding = withholdingFor(prof!, amount), net = amount - withholding;
  const q = await quoteFor(api, net, prof!.recipient_currency || prof!.currency, prof!.wise_recipient_id);
  if (!opts.final && q.fee > Math.ceil(net * Math.max(0, s.payout_fee_cap_percent) / 100) + 100) throw new AppError(409, 'This payout route costs more than HearthCade can cover for this amount. Try a larger amount or another payout account.', 'payout_route_cost');
  const id = 'po_' + rid(20);
  await env.DB.prepare(`INSERT INTO payouts (id, user_id, amount_pence, withholding_pence, net_pence, status, recipient_id, target_currency, quote_id, quote_expires_at, rate, wise_fee_pence, source_debit_pence, target_estimate, final, requested_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'quoted', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(id, userId, amount, withholding, net, prof!.wise_recipient_id, q.targetCurrency, q.id, q.expiresAt, q.rate, q.fee, q.sourceAmount, q.targetAmount, opts.final ? 1 : 0, t, t).run()
    .catch((err) => { if (/UNIQUE/i.test(String(err))) throw new AppError(409, 'A withdrawal is already in progress.', 'payout_open'); throw err; });
  return disclosure((await env.DB.prepare('SELECT * FROM payouts WHERE id = ?').bind(id).first<PayoutRow & { rate: number }>())!);
}

/** Step 2: the creator authorises the quote they saw. The amount is reserved at once (a 'payout' debit), guarded on it
 *  still being available. An expired quote is refreshed; one that now gives less than they saw waits for them again. */
export async function authorizePayout(env: Env, userId: string, payoutId: string, api: WiseApi = wise(env)) {
  const p = await env.DB.prepare("SELECT * FROM payouts WHERE id = ? AND user_id = ? AND status IN ('quoted', 'reauth')").bind(payoutId, userId).first<PayoutRow & { rate: number }>();
  if (!p) throw new AppError(404, 'No withdrawal waits for your authorisation.', 'not_found');
  const t = now();
  if ((p.quote_expires_at || 0) <= t) {
    const q = await quoteFor(api, p.net_pence, p.target_currency, p.recipient_id);
    await env.DB.prepare("UPDATE payouts SET quote_id = ?, quote_expires_at = ?, rate = ?, wise_fee_pence = ?, source_debit_pence = ?, target_estimate = ?, status = 'reauth', updated_at = ? WHERE id = ?")
      .bind(q.id, q.expiresAt, q.rate, q.fee, q.sourceAmount, q.targetAmount, t, p.id).run();
    if (q.targetAmount < (p.target_estimate || 0)) return { authorized: false, quote: disclosure((await env.DB.prepare('SELECT * FROM payouts WHERE id = ?').bind(p.id).first<PayoutRow>())!), reason: 'quote_changed' };
    p.target_estimate = q.targetAmount;
  }
  if (p.status === 'quoted') {
    const bal = await balanceOf(env, userId, t);
    if (p.amount_pence > bal.available) throw new AppError(409, 'Your available earnings changed. Ask for a new withdrawal.', 'payout_amount');
  }
  const ctid = p.customer_transaction_id || crypto.randomUUID();
  const [upd] = await env.DB.batch([
    env.DB.prepare("UPDATE payouts SET status = 'authorized', authorized_at = ?1, min_receipt = ?2, customer_transaction_id = ?3, updated_at = ?1 WHERE id = ?4 AND status IN ('quoted', 'reauth')").bind(t, p.target_estimate, ctid, p.id),
    env.DB.prepare("INSERT OR IGNORE INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) SELECT ?1, 'payout', ?2, ?3, 'Withdrawal through Wise', ?4, ?4, ?5, 'payout:' || ?3 WHERE EXISTS (SELECT 1 FROM payouts WHERE id = ?3 AND status = 'authorized' AND authorized_at = ?4)")
      .bind(userId, -p.amount_pence, p.id, t, CURRENCY),
    ...journal(env, p.id, 'payout_reserve', [['creator_payable', p.amount_pence], ['payout_payable', -p.net_pence], ['withholding', -p.withholding_pence]], { guard: { sql: 'EXISTS (SELECT 1 FROM payouts WHERE id = ? AND authorized_at = ?)', args: [p.id, t] }, at: t }),
  ]);
  if (!upd.meta.changes) throw new AppError(409, 'This withdrawal was already authorised.', 'payout_open');
  return { authorized: true, id: p.id };
}

/** The creator cancels a withdrawal that has not been funded yet: the reserved amount comes back. */
export async function cancelPayout(env: Env, userId: string, payoutId: string): Promise<void> {
  const p = await env.DB.prepare(`SELECT * FROM payouts WHERE id = ? AND user_id = ? AND status IN ('quoted', 'reauth', 'authorized', 'held') AND wise_transfer_id IS NULL`).bind(payoutId, userId).first<PayoutRow>();
  if (!p) throw new AppError(409, 'This withdrawal can no longer be cancelled.', 'payout_locked');
  await restore(env, p, 'canceled', 'Cancelled by the creator');
}

/** Gives a withdrawal's reserved amount back once (cancelled, returned, failed, or conclusively unfunded). A transfer
 *  Wise reports returned after it was sent, or after the creator confirmed it arrived, is returned the same way. */
async function restore(env: Env, p: PayoutRow, status: 'canceled' | 'returned' | 'failed', note: string): Promise<boolean> {
  const t = now(), funded = !!p.funded_at;
  const guard = { sql: 'EXISTS (SELECT 1 FROM payouts WHERE id = ? AND closed_at = ?)', args: [p.id, t] };
  const reserved = !!(await env.DB.prepare("SELECT 1 FROM creator_ledger WHERE event_key = 'payout:' || ?").bind(p.id).first());
  const [upd] = await env.DB.batch([
    env.DB.prepare(`UPDATE payouts SET status = ?1, note = ?2, closed_at = ?3, updated_at = ?3 WHERE id = ?4 AND status NOT IN ('returned', 'failed', 'canceled')`).bind(status, note, t, p.id),
    env.DB.prepare(`INSERT OR IGNORE INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) SELECT ?1, 'payout_returned', -amount_cents, ?2, ?3, ?4, ?4, currency, 'payout_returned:' || ?2 FROM creator_ledger WHERE event_key = 'payout:' || ?2 AND EXISTS (SELECT 1 FROM payouts WHERE id = ?2 AND closed_at = ?4)`)
      .bind(p.user_id, p.id, `${note}: amount returned`, t),
    ...(reserved ? journal(env, p.id, 'payout_returned', funded
      ? [['wise_cash', p.net_pence], ['withholding', p.withholding_pence], ['creator_payable', -p.amount_pence]]
      : [['payout_payable', p.net_pence], ['withholding', p.withholding_pence], ['creator_payable', -p.amount_pence]], { guard, at: t }) : []),
  ]);
  return !!upd.meta.changes;
}

async function setStatus(env: Env, id: string, from: string[], patch: Record<string, unknown>): Promise<boolean> {
  const keys = Object.keys(patch), t = now();
  const r = await env.DB.prepare(`UPDATE payouts SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ? AND status IN (${from.map(() => '?').join(', ')})`)
    .bind(...keys.map((k) => patch[k]), t, id, ...from).run();
  return !!r.meta.changes;
}

/**
 * The scheduled job: funds authorised withdrawals and follows the ones on their way. Each payout is handled on its own,
 * so one held or failing route never stops the others. Ordinary withdrawals need no operator.
 */
export type RunSettings = Pick<Settings, 'payouts_enabled' | 'payout_reserve_floor_cents' | 'payout_reserve_floor_set' | 'payout_action_days'>;

export async function runPayouts(env: Env, s: RunSettings, api: WiseApi = wise(env), max = 20): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  const bump = (k: string) => { out[k] = (out[k] || 0) + 1; };
  // Withdrawals with something already at Wise are followed on their own: one route never stops another.
  const moving = (await env.DB.prepare(`SELECT * FROM payouts WHERE status IN ('funding', 'unknown', 'sent') OR (status = 'held' AND wise_transfer_id IS NOT NULL) ORDER BY updated_at LIMIT ?`).bind(max).all<PayoutRow>()).results;
  for (const p of moving) {
    try { bump(await step(env, s, api, p, false)); }
    catch (e) { console.error('payout step failed', p.id, (e as Error).message); bump('error'); }
  }
  // New funding goes oldest request first. Requests that cannot go yet (a check, a changed account, a new quote) are
  // skipped; when the oldest fundable one does not fit in the spendable cash, it and every later one wait.
  const queue = (await env.DB.prepare(`SELECT * FROM payouts WHERE status IN ('authorized', 'held') AND wise_transfer_id IS NULL ORDER BY requested_at, id LIMIT ?`).bind(max).all<PayoutRow>()).results;
  let blocked = false;
  for (const p of queue) {
    if (blocked) { bump('queued'); continue; }
    try {
      const r = await step(env, s, api, p, false);
      if (r === 'insufficient_cash' || r === 'reserve_floor_unset') blocked = true;
      bump(r);
    } catch (e) { console.error('payout step failed', p.id, (e as Error).message); bump('error'); }
  }
  return out;
}

/** Reasons that need the creator to act (or Horylo, for its own Wise profile): the attempt waits payout_action_days. */
const ACTION_REASONS = new Set(['payout_review_pending', 'agreement_required', 'payout_profile_required', 'payout_ineligible', 'recipient_changed', 'recipient_invalid', 'security_action']);

async function step(env: Env, s: RunSettings, api: WiseApi, p: PayoutRow, _fifo: boolean): Promise<string> {
  // Something already happened at Wise: look it up before anything else is decided.
  if (p.wise_transfer_id || p.status === 'unknown') return follow(env, api, p, s);
  if (!s.payouts_enabled) return 'paused';
  // A step the creator had to take and did not: the unfunded attempt is cancelled and its amount returned once.
  if (p.status === 'held' && p.action_due_at && p.action_due_at < now()) {
    await restore(env, p, 'canceled', 'Cancelled: the required step was not completed in time');
    return 'action_expired';
  }
  // Before funding: the creator is still eligible, the recipient is still the one authorised, and later refunds or
  // disputes have not taken back what the reservation stands on.
  const prof = await profileOf(env, p.user_id), e = eligible(env, prof);
  if (!e.ok || prof!.wise_recipient_id !== p.recipient_id) return hold(env, p, e.reason || 'recipient_changed', s);
  if ((prof!.recipient_usable_at || 0) > now()) return hold(env, p, 'recipient_change_hold', s);
  const bal = await balanceOf(env, p.user_id);
  if (bal.total < 0) { await restore(env, p, 'canceled', 'Stopped before sending: a refund or dispute changed your earnings'); return 'canceled_refund'; }
  // An expired quote is refreshed; when the new one gives less than the creator authorised, it waits for them again.
  let quoteId = p.quote_id!, debit = p.source_debit_pence || 0;
  if ((p.quote_expires_at || 0) <= now() + 60000) {
    const q = await quoteFor(api, p.net_pence, p.target_currency, p.recipient_id);
    await setStatus(env, p.id, [p.status], { quote_id: q.id, quote_expires_at: q.expiresAt, rate: q.rate, wise_fee_pence: q.fee, source_debit_pence: q.sourceAmount, target_estimate: q.targetAmount });
    quoteId = q.id; debit = q.sourceAmount;
    if (q.targetAmount < (p.min_receipt || 0)) { await setStatus(env, p.id, [p.status], { status: 'reauth', hold_reason: 'quote_changed' }); return 'reauth'; }
  }
  // Cash: Horylo's GBP balance, less the owner-approved reserve floor and what other withdrawals being funded have
  // claimed but Wise has not debited yet. Without an approved floor nothing is funded.
  if (!s.payout_reserve_floor_set) { await hold(env, p, 'reserve_floor_unset', s); return 'reserve_floor_unset'; }
  const claimed = (await env.DB.prepare("SELECT COALESCE(SUM(source_debit_pence), 0) AS n FROM payouts WHERE status IN ('funding', 'unknown') AND funded_at IS NULL AND id != ?").bind(p.id).first<{ n: number }>())?.n || 0;
  if ((await api.gbpBalance()) - Math.max(0, s.payout_reserve_floor_cents) - claimed < debit) { await hold(env, p, 'insufficient_cash', s); return 'insufficient_cash'; }
  // The transfer is created with the id fixed at authorisation, and its id is kept before it is funded.
  if (!(await setStatus(env, p.id, ['authorized', 'held'], { status: 'funding', hold_reason: null, action_due_at: null, attempts: p.attempts + 1 }))) return 'raced';
  let tr;
  try { tr = await api.createTransfer({ recipientId: p.recipient_id, quoteId, customerTransactionId: p.customer_transaction_id!, reference: 'HearthCade earnings' }); }
  catch (err) {
    if (err instanceof WiseUnknown) { await setStatus(env, p.id, ['funding'], { status: 'unknown', hold_reason: 'create_unknown' }); return 'unknown'; }
    // refused before any transfer existed (for example the recipient details): the creator corrects them
    await setStatus(env, p.id, ['funding'], { status: 'authorized' });
    return hold(env, { ...p, status: 'authorized' }, /recipient|account/i.test(String((err as AppError).hint || (err as Error).message)) ? 'recipient_invalid' : 'transfer_refused', s);
  }
  await setStatus(env, p.id, ['funding'], { wise_transfer_id: tr.id, wise_status: tr.status });
  return fund(env, api, { ...p, wise_transfer_id: tr.id, status: 'funding', source_debit_pence: debit }, s);
}

/** Pauses a withdrawal. A reason that needs someone to act starts the action period once and tells the creator. */
async function hold(env: Env, p: PayoutRow, reason: string, s: Pick<Settings, 'payout_action_days'>): Promise<string> {
  const due = ACTION_REASONS.has(reason) ? (p.action_due_at || now() + Math.max(1, s.payout_action_days) * 86400000) : (p.action_due_at ?? null);
  await setStatus(env, p.id, [p.status], { status: 'held', hold_reason: reason, action_due_at: due });
  if (ACTION_REASONS.has(reason) && !p.action_due_at) await payoutActionMail(env, p.user_id, reason, { until: due! }).catch((e) => console.error('payout action mail failed', e));
  return 'held';
}

/** Funds a created transfer from the GBP balance, exactly once. */
async function fund(env: Env, api: WiseApi, p: PayoutRow, s: Pick<Settings, 'payout_action_days'>): Promise<string> {
  let r;
  try { r = await api.fund(p.wise_transfer_id!); }
  catch (err) {
    if (err instanceof WiseUnknown) { await setStatus(env, p.id, ['funding', 'unknown'], { status: 'unknown', hold_reason: 'fund_unknown' }); return 'unknown'; }
    // already funded (a lost answer from an earlier attempt): follow the transfer instead
    if (/already/i.test((err as Error).message)) return follow(env, api, { ...p, status: 'unknown' }, s);
    throw err;
  }
  if (r.status !== 'COMPLETED') {
    // Not funded. Short of cash: it is funded on a later run. Anything else (a security step on Horylo's Wise profile)
    // starts the action period; the transfer stays reserved until it is funded or Wise confirms it cancelled.
    const cash = /insufficient/i.test(r.errorCode);
    const due = cash ? p.action_due_at ?? null : p.action_due_at || now() + Math.max(1, s.payout_action_days) * 86400000;
    await setStatus(env, p.id, ['funding', 'unknown'], { status: 'funding', hold_reason: r.errorCode.slice(0, 80), action_due_at: due });
    return cash ? 'insufficient_cash' : 'fund_rejected';
  }
  return funded(env, p);
}

async function funded(env: Env, p: PayoutRow): Promise<string> {
  const t = now();
  if (!(await setStatus(env, p.id, ['funding', 'unknown'], { status: 'funding', funded_at: t, hold_reason: null }))) return 'raced';
  const fee = Math.max(0, (p.source_debit_pence || p.net_pence) - p.net_pence);
  await env.DB.batch(journal(env, p.id, 'payout_funded', [['payout_payable', p.net_pence], ['provider_expense', fee], ['wise_cash', -(p.net_pence + fee)]], { evidence: `wise transfer ${p.wise_transfer_id}`, at: t }));
  return 'funded';
}

/** Follows a payout that has (or may have) a Wise transfer, from Wise's own record. */
async function follow(env: Env, api: WiseApi, p: PayoutRow, s: Pick<Settings, 'payout_action_days'>): Promise<string> {
  if (!p.wise_transfer_id) {
    // the create call gave no answer: repeating it with the same customerTransactionId returns the transfer if it exists
    let tr;
    try { tr = await api.createTransfer({ recipientId: p.recipient_id, quoteId: p.quote_id!, customerTransactionId: p.customer_transaction_id!, reference: 'HearthCade earnings' }); }
    catch (err) {
      if (err instanceof WiseUnknown) return 'unknown';
      // refused (the quote expired before any transfer existed): conclusively unfunded, so it is quoted again
      if (!(await setStatus(env, p.id, ['unknown'], { status: 'authorized', hold_reason: null, quote_expires_at: 0 }))) return 'raced';
      return 'requeued';
    }
    await setStatus(env, p.id, ['unknown'], { wise_transfer_id: tr.id, wise_status: tr.status, status: 'funding' });
    return fund(env, api, { ...p, wise_transfer_id: tr.id, status: 'funding' }, s);
  }
  let tr;
  try { tr = await api.getTransfer(p.wise_transfer_id); } catch (err) { if (err instanceof WiseUnknown) return 'unknown'; throw err; }
  await setStatus(env, p.id, [p.status], { wise_status: tr.status });
  if (tr.status === 'incoming_payment_waiting') {
    if (p.funded_at) return 'waiting';
    // the action period ran out on an unfunded transfer: cancel it at Wise, and return the amount once Wise confirms
    if (p.action_due_at && p.action_due_at < now()) {
      const c = await api.cancelTransfer(p.wise_transfer_id).catch((err) => { if (err instanceof WiseUnknown) return null; throw err; });
      if (c?.status === WISE_CANCELLED) { await restore(env, p, 'canceled', 'Cancelled: the required step was not completed in time'); return 'action_expired'; }
      return 'cancel_pending';
    }
    // not funded: safe to fund now (Wise refuses a second funding of the same transfer)
    return fund(env, api, { ...p, status: p.status === 'unknown' ? 'unknown' : 'funding' }, s);
  }
  if (!p.funded_at && tr.status !== WISE_CANCELLED) await funded(env, { ...p, status: 'funding' });
  if (tr.status === WISE_SENT) { await setStatus(env, p.id, ['funding', 'unknown'], { status: 'sent', sent_at: now(), target_sent: tr.targetValue ?? null }); return 'sent'; }
  if (WISE_FINAL_RETURNED.has(tr.status)) { await restore(env, { ...p, funded_at: p.funded_at || now() }, 'returned', 'Returned by the receiving bank'); return 'returned'; }
  if (tr.status === WISE_CANCELLED) { await restore(env, p, p.funded_at ? 'returned' : 'failed', 'Transfer cancelled'); return 'canceled'; }
  return 'processing';
}

/**
 * An admin correction to a creator's earnings (a returned payment Wise could not report, a goodwill credit, a
 * correction): one ledger row and one balanced journal entry, both keyed on the correction, with the admin and the
 * reason kept on it. A credit is available at once; a debit can take the balance below zero, as an offset.
 */
export async function adjustEarnings(env: Env, adminId: string, userId: string, amountPence: number, note: string, key: string = crypto.randomUUID()): Promise<boolean> {
  const amount = Math.round(amountPence), why = String(note || '').trim().slice(0, 300);
  if (!Number.isFinite(amount) || amount === 0 || Math.abs(amount) > 10_000_000) throw new AppError(400, 'Enter a non-zero amount in pounds.', 'amount_nonzero');
  if (!why) throw new AppError(400, 'Add a note saying why.', 'note_required');
  if (!(await env.DB.prepare('SELECT 1 FROM users WHERE id = ?').bind(userId).first())) throw new AppError(404, 'No such creator.', 'not_found');
  const t = now(), ref = 'adj_' + String(key).replace(/[^\w-]/g, '').slice(0, 40);
  const [ins] = await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES (?1, 'adjustment', ?2, ?3, ?4, ?5, ?5, ?6, 'adjustment:' || ?3)")
      .bind(userId, amount, ref, `${why} (admin ${adminId})`.slice(0, 400), t, CURRENCY),
    ...journal(env, ref, 'adjustment', [['creator_payable', -amount], ['platform_adjustment', amount]], { evidence: `admin ${adminId}: ${why}`.slice(0, 400), at: t }),
  ]);
  return !!ins.meta.changes;
}

/** The creator (or an admin with the bank's confirmation) confirms the money arrived. */
export async function confirmReceipt(env: Env, userId: string | null, payoutId: string): Promise<void> {
  const r = await env.DB.prepare(`UPDATE payouts SET status = 'delivered', delivered_at = ?1, updated_at = ?1 WHERE id = ?2 AND status = 'sent'${userId ? ' AND user_id = ?3' : ''}`).bind(now(), payoutId, ...(userId ? [userId] : [])).run();
  if (!r.meta.changes) throw new AppError(409, 'Only a sent withdrawal can be marked as received.', 'payout_state');
}

/** A Wise webhook named a transfer: its payout is followed at once from Wise's own record (the event body is not trusted). */
export async function wiseEvent(env: Env, s: Pick<Settings, 'payout_action_days'>, deliveryId: string, transferId: string, state: string, api: WiseApi = wise(env)): Promise<string> {
  const ins = await env.DB.prepare('INSERT OR IGNORE INTO wise_events (id, transfer_id, state, received_at) VALUES (?, ?, ?, ?)').bind(deliveryId, transferId, state, now()).run();
  if (!ins.meta.changes) return 'duplicate';
  const p = await env.DB.prepare('SELECT * FROM payouts WHERE wise_transfer_id = ?').bind(transferId).first<PayoutRow>();
  if (!p) return 'unknown_transfer';
  return follow(env, api, p, s);
}

/** The creator's own withdrawals and ledger, newest first. */
export async function payoutView(env: Env, userId: string) {
  const [balance, profile, payouts, ledger] = await Promise.all([
    balanceOf(env, userId), profileOf(env, userId),
    env.DB.prepare('SELECT id, amount_pence, withholding_pence, net_pence, status, target_currency, target_estimate, target_sent, rate, quote_expires_at, wise_fee_pence, hold_reason, action_due_at, final, note, requested_at, authorized_at, sent_at, delivered_at, closed_at FROM payouts WHERE user_id = ? ORDER BY requested_at DESC LIMIT 50').bind(userId).all(),
    env.DB.prepare('SELECT kind, amount_cents, currency, ref, note, available_at, created_at FROM creator_ledger WHERE user_id = ? ORDER BY id DESC LIMIT 50').bind(userId).all(),
  ]);
  return { balance, profile, eligibility: eligible(env, profile), payouts: payouts.results, ledger: ledger.results };
}

/** Withdrawals that need a look (held, unknown, returned), recent ones, and creators waiting for review. */
export async function adminPayouts(env: Env) {
  const [attention, recent, profiles, holds] = await Promise.all([
    env.DB.prepare("SELECT p.*, u.name, u.email FROM payouts p JOIN users u ON u.id = p.user_id WHERE p.status IN ('held', 'unknown', 'reauth', 'authorized', 'funding') ORDER BY p.updated_at LIMIT 100").all(),
    env.DB.prepare("SELECT p.*, u.name, u.email FROM payouts p JOIN users u ON u.id = p.user_id WHERE p.status NOT IN ('held', 'unknown', 'reauth', 'authorized', 'funding') ORDER BY p.updated_at DESC LIMIT 50").all(),
    env.DB.prepare('SELECT f.*, u.name, u.email FROM payout_profiles f JOIN users u ON u.id = f.user_id ORDER BY f.eligibility = \'approved\', f.updated_at DESC LIMIT 200').all(),
    env.DB.prepare(`SELECT 'game' AS item, id, owner_id, price_cents, currency, settlement_issue, created_at FROM purchases WHERE settlement_issue IS NOT NULL AND settlement_issue NOT LIKE 'resolved:%'
      UNION ALL SELECT 'skill', id, owner_id, price_cents, currency, settlement_issue, created_at FROM skill_purchases WHERE settlement_issue IS NOT NULL AND settlement_issue NOT LIKE 'resolved:%' ORDER BY created_at LIMIT 100`).all(),
  ]);
  const failed = (await env.DB.prepare('SELECT id, payment_intent, purchase_id, amount, status, failure_reason, failed_at FROM stripe_refunds WHERE failed_at IS NOT NULL AND resolved_at IS NULL ORDER BY failed_at LIMIT 100').all()).results;
  return { open: attention.results, recent: recent.results, profiles: profiles.results, settlement_holds: holds.results, failed_refunds: failed };
}

/**
 * Stripe's processing fee on a GBP sale, in pence: the fee on the charge's balance transaction (GBP is the settlement
 * currency). A sale settled in anything else is reported for investigation instead of being converted here. null while
 * Stripe has not made the balance transaction yet.
 */
export async function stripeProcessingCents(env: Env, paymentIntent: string): Promise<{ fee: number; evidence: string; currency: string } | null> {
  const pi = await stripe<any>(env, 'GET', `/payment_intents/${encodeURIComponent(paymentIntent)}`, { 'expand[]': 'latest_charge.balance_transaction' });
  const bt = pi?.latest_charge?.balance_transaction;
  if (!bt || typeof bt !== 'object' || !(bt.amount > 0)) return null;
  return { fee: Math.max(0, Math.round(bt.fee || 0)), evidence: `${bt.id} ${bt.currency} gross ${bt.amount} fee ${bt.fee} net ${bt.net} available ${bt.available_on}`, currency: String(bt.currency).toLowerCase() };
}

/** Records Stripe's fee on recent GBP sales as a platform expense (a few each run, from the scheduled job). */
export async function fillProcessingFees(env: Env, max = 10): Promise<number> {
  const rows = (await env.DB.prepare(`SELECT 'game' AS item, id, payment_intent FROM purchases WHERE processing_cents IS NULL AND settlement_issue IS NULL AND currency = ?1 AND provider = 'stripe' AND payment_intent IS NOT NULL AND duplicate = 0 AND created_at > ?2
      UNION ALL SELECT 'skill', id, payment_intent FROM skill_purchases WHERE processing_cents IS NULL AND settlement_issue IS NULL AND currency = ?1 AND provider = 'stripe' AND payment_intent IS NOT NULL AND created_at > ?2 LIMIT ?3`)
    .bind(CURRENCY, now() - 30 * 86400000, max).all<{ item: Item; id: string; payment_intent: string }>()).results;
  let n = 0;
  for (const r of rows) {
    const fee = await stripeProcessingCents(env, r.payment_intent).catch((e) => { console.warn('processing fee lookup failed', r.id, e); return null; });
    if (!fee) continue;
    if (fee.currency !== CURRENCY) { await holdForSettlement(env, r.item, r.id, `settled in ${fee.currency.toUpperCase()}: ${fee.evidence}`); continue; }
    if (await setProcessingFee(env, r.item, r.id, fee.fee, fee.evidence)) n++;
  }
  return n;
}

/** A sale whose Stripe settlement is not in GBP (v7.3 §4): its earnings stay on hold until an admin has investigated. */
export async function holdForSettlement(env: Env, item: Item, id: string, issue: string): Promise<void> {
  const table = item === 'skill' ? 'skill_purchases' : 'purchases';
  console.error('sale settled outside GBP; its earnings are held for investigation', item, id, issue);
  await env.DB.batch([
    env.DB.prepare(`UPDATE ${table} SET settlement_issue = ? WHERE id = ? AND settlement_issue IS NULL`).bind(issue.slice(0, 300), id),
    env.DB.prepare("UPDATE creator_ledger SET evidence_hold = 1 WHERE ref = ? AND kind = ? AND amount_cents > 0").bind(id, item === 'skill' ? 'skill_sale' : 'sale'),
  ]);
}

/** An admin has reconciled the settlement of a held sale: its earnings follow their normal review period again. */
export async function releaseSettlementHold(env: Env, item: Item, id: string, note: string): Promise<boolean> {
  const table = item === 'skill' ? 'skill_purchases' : 'purchases';
  const [u] = await env.DB.batch([
    env.DB.prepare(`UPDATE ${table} SET settlement_issue = 'resolved: ' || substr(?, 1, 200) WHERE id = ? AND settlement_issue IS NOT NULL AND settlement_issue NOT LIKE 'resolved:%'`).bind(note, id),
    env.DB.prepare('UPDATE creator_ledger SET evidence_hold = 0 WHERE ref = ? AND evidence_hold = 1').bind(id),
  ]);
  return !!u.meta.changes;
}

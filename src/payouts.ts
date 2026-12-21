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
import { SANCTIONED, countryOpen } from './regions';
import { AppError, bad, type Env } from './env';
import { getSettings, type Settings } from './settings';
import { stripe } from './stripe';
import { chargeRiskCheck, journal, refreshHoldFree, setProcessingFee, type Item } from './earnings';
import { enqueueRisk, firstPayoutAutoPass, withdrawalsPaused, type RiskSettings } from './risk';
import { safetyGate } from './safety';
import { CURRENCY, gbp } from './money';
import { TRANSFER_REFERENCE, isBusinessAccountType, isRoyaltyOrServicePurpose, transferDetails, WiseNoBalanceOption, WiseUnknown, WISE_CANCELLED, WISE_FINAL_RETURNED, WISE_SENT, last4Of, wise, wiseMode, type WiseAccountType, type WiseApi, type WiseRecipient, type WiseTransfer, type WiseVerification } from './wise';
import { now, rid } from './util';
import { moneyAlertMail, notifyAdmins, payoutActionMail, payoutWaitMail } from './mail';
import { keyMode as stripeKeyMode } from './stripe-sandbox';
import { acquire, release, renew, type Lease } from './locks';
import { aiNameMatch, clearNameReviewHits, sanctionsHold, screenCreator, type SanctionsStatus } from './sanctions';
import { hasNonLatin, transliterateToLatin } from './sanctions-core';
import { payeeKey } from './identity';
import { PENALTY_HELD } from './risk-penalty';

export const TAX_FORMS = ['W-9', 'W-8BEN'] as const;
export type TaxForm = typeof TAX_FORMS[number];
/** Strict withdrawal pool separation: sales royalties vs official contest cash prizes (never 'mixed'). */
export type PayoutKind = 'royalty' | 'prize';
export type BalancePool = 'all' | PayoutKind;
/** Hard floor for cash prize withdrawals (£150 = 15,000p), ensuring net after 30% withholding still clears the 5% + £1 fee cap. */
export const PRIZE_MIN_PENCE = 15000;
/** Default IRS Chapter 3 withholding percent on U.S.-source contest prizes paid to non-US payees without a verified treaty rate. */
export const PRIZE_WITHHOLDING_DEFAULT_PERCENT = 30;
/** Countries a US business cannot pay (OFAC comprehensive sanctions) or Wise does not send to. */
export const NO_PAYOUT_COUNTRIES = SANCTIONED;
/** Currencies a creator can ask to receive; Wise converts from GBP. */
export const PAYOUT_CURRENCIES = ['GBP', 'EUR', 'USD', 'CAD', 'AUD', 'NZD', 'JPY', 'HKD', 'SGD', 'CNY', 'KRW', 'MXN', 'BRL', 'INR', 'CHF', 'SEK', 'NOK', 'DKK', 'PLN', 'CZK', 'HUF', 'RON', 'TRY', 'ZAR', 'IDR', 'MYR', 'PHP', 'THB', 'VND', 'AED', 'ILS'];
/** The agreement version a creator accepts with their payout details (Creator Distribution Agreement + Earnings and
 *  Payout Policy). Bump it with a material change to either text. */
export const AGREEMENT_VERSION = '2026-12-21.v7.7';

export interface PayoutProfile {
  user_id: string;
  legal_name: string; country: string; tax_form: TaxForm; currency: string;
  agreement_version: string | null; agreement_accepted_at: number | null;
  eligibility: 'pending' | 'approved' | 'rejected'; eligibility_source: 'fixture' | 'review' | null; identity_status: string; tax_status: string;
  wise_recipient_id: string | null; recipient_currency: string | null; recipient_type: string | null; recipient_summary: string | null; recipient_verified_at: number | null;
  /** a changed recipient is used for a withdrawal only from this time */
  recipient_usable_at: number | null;
  /** masked display details (v7.5 §7.1): never the account identifier itself */
  recipient_country: string | null; recipient_holder: string | null; recipient_last4: string | null;
  verification_type: string | null; verification_outcome: string | null; verification_resolved_name: string | null;
  verification_status: VerificationStatus | null; verification_attempts: number;
  tier2_status: 'none' | 'required' | 'approved' | 'rejected'; tier2_ref: string | null; tier2_at: number | null;
  fallback_doc_reviewed_at: number | null; first_payout_reviewed_at: number | null;
  tax_form_ref: string | null; tax_signed_at: number | null; tax_expires_at: number | null; tax_treaty: string | null;
  tin_match: 'unchecked' | 'matched' | 'mismatch' | 'missing'; tax_renewal_noticed_at: number | null;
  /** US sanctions screening (src/sanctions.ts): review or blocked holds every withdrawal */
  sanctions_status?: SanctionsStatus;
  transliterated_name?: string | null; name_check_status?: string | null; name_check_note?: string | null;
  submitted_at: number; updated_at: number;
}
/** In GBP pence. available: free to withdraw; pending: in review or held by an open refund; reserved: in a withdrawal on
 *  its way; offset: owed back by the creator after a refund of earnings already paid, taken from future earnings. */
export interface Balance { total: number; available: number; pending: number; held: number; reserved: number; offset: number; currency: 'gbp';
  /** the cleared ledger sum, reservations included, not clamped: below zero means the open withdrawals stand on earnings
   *  that have not cleared (or were taken back) */
  cleared: number }

/** SQL: the sale behind ledger row l still has a reason to hold its earnings: a risk hold or a settlement issue, each
 *  until it is resolved on its own (risk review v1, P0-05: one reason cleared the shared evidence_hold flag while the
 *  other still stood, e.g. a risk re-check releasing a sale settled in USD). Read from the sale itself, so no release
 *  path can open a sale another reason still holds. */
const SALE_HELD = (t: string) => `EXISTS (SELECT 1 FROM ${t} hx WHERE hx.id = l.ref AND ((hx.risk_hold IS NOT NULL AND hx.risk_hold NOT LIKE 'resolved:%') OR (hx.settlement_issue IS NOT NULL AND hx.settlement_issue NOT LIKE 'resolved:%')
  OR EXISTS (SELECT 1 FROM projects tg WHERE tg.id = hx.project_id AND tg.takedown_category IS NOT NULL AND tg.takedown_category != 'minor' AND (tg.takedown_held_at IS NULL${t === 'purchases' ? " OR (hx.status = 'paid' AND hx.created_at >= COALESCE(tg.removal_refund_since, 0) AND hx.created_at <= COALESCE(tg.takedown_at, hx.created_at) AND COALESCE(hx.risk_hold, '') NOT LIKE 'resolved:%')" : ''}))))`;

/** SQL: a jam_prize ledger row is held while its jam_awards row is 'held', OR while its linked project has an incomplete
 *  non-minor violation takedown (takedown_held_at IS NULL, closing the Worker crash window). */
const PRIZE_HELD = `EXISTS (SELECT 1 FROM jam_awards ha WHERE ha.id = l.ref AND (ha.status = 'held'
  OR (ha.project_id IS NOT NULL AND EXISTS (SELECT 1 FROM projects tg WHERE tg.id = ha.project_id AND tg.takedown_category IS NOT NULL AND tg.takedown_category != 'minor' AND tg.takedown_held_at IS NULL))))`;

export const OPEN = "('quoted', 'reauth', 'authorized', 'funding', 'unknown', 'held')";
const OPEN_OR_SENT = "('quoted', 'reauth', 'authorized', 'funding', 'unknown', 'held', 'sent')";

/** SQL: whether a ledger row (alias l) counts towards the available balance at time ?1: it has cleared its review period,
 *  and, for a credit, no refund request for its sale is still open (asked for, or sent to Stripe and not yet succeeded),
 *  and no refund of its payment is pending at Stripe, also one made in the Stripe Dashboard with no request here (audit
 *  R14 re-review).
 *  A sale waiting on a refund waits whole, what is left of it (review v1 P1-12: its credit waited but an earlier partial
 *  refund's debit still counted, so a sale half refunded took £4.25 out of the creator's other sales).
 *  Every line of a sale whose credit is held waits with it, also one booked after the hold: a debit (refund, dispute)
 *  never comes out of the creator's other sales, and a restoration (dispute won, failed refund) is not paid out before
 *  an admin releases the hold. */
export const CLEARED = `(l.available_at <= ?1 AND l.evidence_hold = 0 AND NOT (l.ref IS NOT NULL AND EXISTS (SELECT 1 FROM refund_requests rr WHERE rr.purchase_id = l.ref AND rr.status IN ('pending', 'refunding')))
  AND NOT (l.ref IS NOT NULL AND EXISTS (SELECT 1 FROM stripe_refunds sr WHERE sr.purchase_id = l.ref AND sr.status IN ('pending', 'requires_action')))
  AND NOT (l.ref IS NOT NULL AND EXISTS (SELECT 1 FROM creator_ledger h WHERE h.ref = l.ref AND h.user_id = l.user_id AND h.amount_cents > 0 AND h.evidence_hold = 1))
  AND NOT (l.ref IS NOT NULL AND ${SALE_HELD('purchases')}) AND NOT (l.ref IS NOT NULL AND ${SALE_HELD('skill_purchases')}) AND NOT (l.ref IS NOT NULL AND ${PRIZE_HELD}))`;

/** SQL: the part of the creator's (?2) held sales that was already withdrawn when the hold began (hold_free_pence), at
 *  most what is left of each sale's cleared share at ?1: it counts as paid from that sale, so a hold takes only the rest
 *  out of the available balance (owner decision 2026-12-13: £70 held of a £170 sale with £100 withdrawn, not £170). */
const HOLD_FREE_ROYALTY = ['purchases', 'skill_purchases'].map((t) => `(SELECT COALESCE(SUM(MIN(x.hold_free_pence, MAX(0, (SELECT COALESCE(SUM(h.amount_cents), 0) FROM creator_ledger h
    WHERE h.ref = x.id AND h.user_id = ?2 AND h.currency = ?3 AND h.available_at <= ?1)))), 0) FROM ${t} x
    WHERE x.owner_id = ?2 AND x.hold_free_pence > 0 AND x.risk_hold IS NOT NULL AND x.risk_hold NOT LIKE 'resolved:%' AND (x.settlement_issue IS NULL OR x.settlement_issue LIKE 'resolved:%'))`).join(' + ');

/** SQL: owner-level hold_free_pence for held jam_awards (never exposed in project-ledger.ts FREE). */
const HOLD_FREE_PRIZE = `(SELECT COALESCE(SUM(MIN(a.hold_free_pence, MAX(0, (SELECT COALESCE(SUM(h.amount_cents), 0) FROM creator_ledger h
    WHERE h.ref = a.id AND h.user_id = ?2 AND h.currency = ?3 AND h.available_at <= ?1)))), 0) FROM jam_awards a
    WHERE a.user_id = ?2 AND a.status = 'held' AND a.hold_free_pence > 0)`;

export const HOLD_FREE = `${HOLD_FREE_ROYALTY} + ${HOLD_FREE_PRIZE}`;

/** SQL predicate identifying ledger rows belonging to the dedicated 'prize' withdrawal pool. */
const POOL_PRIZE = `(l.kind IN ('jam_prize', 'jam_prize_clawback') OR (l.kind IN ('payout', 'payout_returned') AND EXISTS (SELECT 1 FROM payouts po WHERE po.id = l.ref AND po.payout_kind = 'prize')))`;

async function rawBalance(env: Env, userId: string, at: number, pool: BalancePool): Promise<Balance> {
  const poolWhere = pool === 'prize' ? ` AND ${POOL_PRIZE}` : pool === 'royalty' ? ` AND NOT ${POOL_PRIZE}` : '';
  const holdFreeExpr = pool === 'prize' ? HOLD_FREE_PRIZE : pool === 'royalty' ? HOLD_FREE_ROYALTY : HOLD_FREE;
  const resWhere = pool === 'prize' ? " AND payout_kind = 'prize'" : pool === 'royalty' ? " AND COALESCE(payout_kind, 'royalty') = 'royalty'" : '';
  const r = await env.DB.prepare(`SELECT COALESCE(SUM(l.amount_cents), 0) AS total, COALESCE(SUM(CASE WHEN ${CLEARED} THEN l.amount_cents ELSE 0 END), 0) AS available,
      COALESCE(SUM(CASE WHEN (l.amount_cents > 0 OR l.ref IS NOT NULL) AND l.available_at <= ?1 AND NOT ${CLEARED} THEN l.amount_cents ELSE 0 END), 0) AS held,
      COALESCE(-SUM(CASE WHEN l.kind = 'payout' THEN l.amount_cents WHEN l.kind = 'payout_returned' THEN l.amount_cents ELSE 0 END), 0) AS out
    , ${holdFreeExpr} AS free, ${pool === 'prize' ? '0' : PENALTY_HELD('?2')} AS penalty
    FROM creator_ledger l WHERE l.user_id = ?2 AND l.currency = ?3${poolWhere}`).bind(at, userId, CURRENCY).first<{ total: number; available: number; held: number; out: number; free: number; penalty: number }>();
  const reserved = (await env.DB.prepare(`SELECT COALESCE(SUM(amount_pence), 0) AS n FROM payouts WHERE user_id = ? AND status IN ('authorized', 'reauth', 'funding', 'unknown', 'held')${resWhere}`).bind(userId).first<{ n: number }>())?.n || 0;
  // a risk penalty part in its appeal window (src/risk-penalty.ts) is held: released with its sale, not yet booked
  const free = r?.free || 0, penalty = r?.penalty || 0, cleared = (r?.available || 0) + free - penalty;
  const total = r?.total || 0, available = Math.max(0, Math.min(total, cleared));
  return { total, available, pending: Math.max(0, total - available), held: Math.max(0, (r?.held || 0) - free) + penalty, reserved, offset: Math.max(0, -total), currency: 'gbp', cleared };
}

/** What the platform owes a creator in GBP. Never a negative available amount: a debit larger than what is there (a
 *  refund or prize clawback of earnings already paid out) is an offset that comes off future earnings. When `pool` is
 *  'royalty' or 'prize', available is strictly capped at Math.min(poolAvailable, globalBalance.available) so any
 *  post-payout clawback or refund offset blocks BOTH withdrawal pools. */
export async function balanceOf(env: Env, userId: string, at = now(), pool: BalancePool = 'all'): Promise<Balance> {
  if (pool === 'all') return rawBalance(env, userId, at, 'all');
  const [poolBal, globalBal] = await Promise.all([rawBalance(env, userId, at, pool), rawBalance(env, userId, at, 'all')]);
  const available = Math.max(0, Math.min(poolBal.available, globalBal.available));
  const cleared = Math.min(poolBal.cleared, globalBal.cleared);
  return {
    ...poolBal,
    available,
    pending: Math.max(0, poolBal.total - available),
    offset: Math.max(poolBal.offset, globalBal.offset),
    cleared,
  };
}

export async function profileOf(env: Env, userId: string): Promise<PayoutProfile | null> {
  return await env.DB.prepare('SELECT * FROM payout_profiles WHERE user_id = ?').bind(userId).first<PayoutProfile>();
}

/** Whether this deployment may treat a pre-approved test creator as eligible: only against a Wise sandbox (or the mock)
 *  and a Stripe test key. A fixture can never approve a live payout. */
export const fixturesAllowed = (env: Env) => { const w = wiseMode(env); return (w === 'sandbox' || w === 'mock') && stripeKeyMode(env) !== 'live'; };

/** One eligibility decision for both phases: phase 1 sandbox fixtures and phase 2 recorded reviews. */
export function eligible(env: Env, p: PayoutProfile | null, o: { final?: boolean } = {}): { ok: boolean; reason?: string } {
  if (!p) return { ok: false, reason: 'payout_profile_required' };
  if (p.eligibility !== 'approved') return { ok: false, reason: p.eligibility === 'rejected' ? 'payout_ineligible' : 'payout_review_pending' };
  if (p.eligibility_source === 'fixture' ? !fixturesAllowed(env) : p.eligibility_source !== 'review') return { ok: false, reason: 'payout_review_pending' };
  // a final settlement pays what is owed under the agreement the creator accepted: a newer version is not asked for
  if ((!o.final && p.agreement_version !== AGREEMENT_VERSION) || !p.agreement_accepted_at) return { ok: false, reason: 'agreement_required' };
  if (p.identity_status !== 'approved' || p.tax_status !== 'approved') return { ok: false, reason: 'payout_review_pending' };
  // every real creator must pass the live document and selfie identity check before linking a payout account or withdrawing
  if (p.eligibility_source !== 'fixture' && p.tier2_status !== 'approved') return { ok: false, reason: 'identity_check' };
  return { ok: true };
}

/** Checks and saves a creator's payee details and their acceptance of the agreement. Changing who is paid sends the
 *  profile back to review and unbinds the recipient; a withdrawal already authorised keeps its recipient. */
export type ProfileSettings = Partial<Pick<Settings, 'payout_recipient_currencies' | 'payout_countries' | 'payout_alipay_enabled'>>;
export type ProfileFields = { legal_name: string; country: string; tax_form: TaxForm; currency: string };
/** Abbreviated legal forms that only a company or other entity carries in its name (Inc, Ltd, LLC, GmbH, PLC,
 *  有限公司 ...). The platform pays individuals only, so a legal name with one of them is refused when it is entered,
 *  not first at the identity check. Whole words that are also real surnames or given names (Holding, Corp, Company,
 *  Studio, Foundation, Limited, Pty ...) are deliberately left out: the identity check's name match is the real gate,
 *  and refusing a real person's name here would leave them unable to be paid (review 2026-12-19 A6). */
const COMPANY_WORDS = /(?:^|[\s,.(&])(?:inc|ltd|llc|l\.l\.c|llp|plc|gmbh|sarl|s\.a\.r\.l|srl|s\.r\.l)\.?(?=$|[\s,.)&])/i;
const COMPANY_CJK = /有限公司|有限責任|股份|公司|工作室|株式会社|合同会社|有限会社|주식회사|유한회사/;
export const looksLikeCompany = (name: string) => COMPANY_WORDS.test(name.normalize('NFKC')) || COMPANY_CJK.test(name);
/** The payee details checked and tidied, as setProfile saves them; the creator's own declarations are not part of it. A
 *  team member preparing a change for the owner (src/payout-delegation.ts) is checked by the same rules. */
export function checkProfile(b: Record<string, unknown>, s: ProfileSettings = {}): ProfileFields {
  const legal_name = String(b.legal_name || '').trim().replace(/\s+/g, ' ');
  const country = String(b.country || '').trim().toUpperCase();
  const tax_form = TAX_FORMS.find((f) => f === b.tax_form);
  const currency = String(b.currency || '').trim().toUpperCase();
  if (legal_name.length < 2 || legal_name.length > 140) throw bad('Enter your full legal name, as on your personal bank account.');
  if (!/\p{Script=Latin}/u.test(legal_name.normalize('NFKD')) || hasNonLatin(legal_name)) {
    throw new AppError(409, 'Enter your full legal name in Latin letters, as on your personal payout account or passport.', 'latin_legal_name');
  }
  if (looksLikeCompany(legal_name)) {
    throw new AppError(409, 'Enter your own personal legal name. HearthCade pays individuals only, so company, LLC or studio names are not accepted.', 'company_legal_name');
  }
  if (!/^[A-Z]{2}$/.test(country)) throw bad('Choose your country of tax residence.');
  if (NO_PAYOUT_COUNTRIES.includes(country)) throw new AppError(409, 'We cannot pay creators resident in this country.', 'payout_country');
  if (!payoutCountryOpen(s, country, currency)) throw new AppError(409, 'Payouts are not available in this country yet. The Creator Earnings and Payout Policy lists where we can pay.', 'payout_country');
  if (!tax_form) throw new AppError(400, 'Choose your tax form: W-9 or W-8BEN.', 'tax_form');
  const want: TaxForm = country === 'US' ? 'W-9' : 'W-8BEN';
  if (tax_form !== want) throw new AppError(400, `For your country, the tax form is ${want}.`, 'tax_form');
  if (!PAYOUT_CURRENCIES.includes(currency)) throw bad('Choose a payout currency.');
  if (!currencyAllowed(s, currency)) throw new AppError(409, 'Payouts in this currency are not available yet. Choose another payout currency.', 'payout_currency_closed');
  if (currency === 'CNY') alipayPayee(country, legal_name);
  return { legal_name, country, tax_form, currency };
}

export async function setProfile(env: Env, userId: string, b: Record<string, unknown>, s: ProfileSettings = {}): Promise<PayoutProfile> {
  if (await env.DB.prepare("SELECT 1 FROM final_settlements WHERE user_id = ? AND status = 'open'").bind(userId).first()) throw new AppError(409, 'Your payout account cannot be changed while your final settlement is paid.', 'settlement_account_locked');
  const { legal_name, country, tax_form, currency } = checkProfile(b, s);
  if (b.confirm !== true) throw bad('Confirm that the details are yours and true.');
  if (b.accept !== true) throw new AppError(400, 'Accept the Creator Distribution Agreement and the Earnings and Payout Policy.', 'agreement_required');
  const prev = await env.DB.prepare('SELECT legal_name, country, eligibility, tier2_status FROM payout_profiles WHERE user_id = ?')
    .bind(userId).first<{ legal_name: string; country: string; eligibility: string; tier2_status: string }>();
  const t = now();
  await env.DB.prepare(`INSERT INTO payout_profiles (user_id, legal_name, country, tax_form, currency, agreement_version, agreement_accepted_at, submitted_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7, ?7)
      ON CONFLICT(user_id) DO UPDATE SET
        eligibility = CASE WHEN legal_name = ?2 AND country = ?3 AND tax_form = ?4 THEN eligibility ELSE 'pending' END,
        identity_status = CASE WHEN legal_name = ?2 AND country = ?3 THEN identity_status ELSE 'pending' END,
        tax_status = CASE WHEN legal_name = ?2 AND country = ?3 AND tax_form = ?4 THEN tax_status ELSE 'pending' END,
        wise_recipient_id = CASE WHEN legal_name = ?2 AND currency = ?5 THEN wise_recipient_id ELSE NULL END,
        recipient_verified_at = CASE WHEN legal_name = ?2 AND currency = ?5 THEN recipient_verified_at ELSE NULL END,
        verification_status = CASE WHEN legal_name = ?2 AND currency = ?5 THEN verification_status ELSE NULL END,
        -- another payee (R09 re-review: a new name, country or tax form) keeps none of the old
        -- payee's tax form, TIN match or document check: each is done again for the new one
        tax_form_ref = CASE WHEN legal_name = ?2 AND country = ?3 AND tax_form = ?4 THEN tax_form_ref ELSE NULL END,
        tax_signed_at = CASE WHEN legal_name = ?2 AND country = ?3 AND tax_form = ?4 THEN tax_signed_at ELSE NULL END,
        tax_expires_at = CASE WHEN legal_name = ?2 AND country = ?3 AND tax_form = ?4 THEN tax_expires_at ELSE NULL END,
        tax_treaty = CASE WHEN legal_name = ?2 AND country = ?3 AND tax_form = ?4 THEN tax_treaty ELSE NULL END,
        tin_match = CASE WHEN legal_name = ?2 AND country = ?3 AND tax_form = ?4 THEN tin_match ELSE 'unchecked' END,
        tier2_status = CASE WHEN legal_name = ?2 AND country = ?3 THEN tier2_status ELSE 'none' END,
        tier2_ref = CASE WHEN legal_name = ?2 AND country = ?3 THEN tier2_ref ELSE NULL END,
        tier2_at = CASE WHEN legal_name = ?2 AND country = ?3 THEN tier2_at ELSE NULL END,
        transliterated_name = CASE WHEN legal_name = ?2 THEN transliterated_name ELSE NULL END,
        name_check_status = CASE WHEN legal_name = ?2 THEN name_check_status ELSE NULL END,
        name_check_note = CASE WHEN legal_name = ?2 THEN name_check_note ELSE NULL END,
        legal_name = ?2, country = ?3, tax_form = ?4, currency = ?5, agreement_version = ?6, agreement_accepted_at = ?7, updated_at = ?7
      WHERE payout_profiles.payout_locked_at IS NULL AND NOT EXISTS (SELECT 1 FROM final_settlements s WHERE s.user_id = ?1 AND s.status = 'open')`)
    .bind(userId, legal_name, country, tax_form, currency, AGREEMENT_VERSION, t).run();
  // checked again at the write itself: a final settlement or a lock that began after the checks above wins (P1-26)
  const wrote = await env.DB.prepare('SELECT 1 FROM payout_profiles WHERE user_id = ? AND updated_at = ? AND legal_name = ? AND currency = ?').bind(userId, t, legal_name, currency).first();
  if (!wrote) {
    if (await env.DB.prepare("SELECT 1 FROM final_settlements WHERE user_id = ? AND status = 'open'").bind(userId).first()) throw new AppError(409, 'Your payout account cannot be changed while your final settlement is paid.', 'settlement_account_locked');
    throw new AppError(403, 'Your payout details are locked because you told us recent changes were not you. Contact support to unlock them.', 'payout_details_locked');
  }
  // a recipient unbound by the change is kept for history and deactivated at Wise by the scheduled job
  await env.DB.prepare("UPDATE payout_recipients SET replaced_at = ?1 WHERE user_id = ?2 AND replaced_at IS NULL AND id != COALESCE((SELECT wise_recipient_id FROM payout_profiles WHERE user_id = ?2), '')").bind(t, userId).run();
  if (prev && (prev.eligibility === 'approved' || prev.tier2_status === 'approved') && (prev.legal_name !== legal_name || prev.country !== country)) {
    console.log(JSON.stringify({ event: 'payee_changed_after_approval', user: userId, from: payeeKey(prev), to: payeeKey({ legal_name, country }) }));
    await notifyAdmins(env, {
      category: 'security',
      kind: 'payee_changed_after_approval',
      subject: 'Approved creator changed core payout details',
      lines: [
        `Creator ${userId} changed core payee details after prior approval.`,
        `Previous: ${prev.legal_name} (${prev.country}) -> New: ${legal_name} (${country}).`,
        'Tax and identity checks were reset, and the next identity check will require manual review.',
      ],
      dedupeKey: `payee_change:${userId}:${t}`,
      cooldownMs: 0,
    }).catch(() => 0);
  }
  return (await profileOf(env, userId))!;
}

/** Phase 1: a sandbox-only test creator whose payee, agreement, identity and tax checks are pre-approved. Refused on a
 *  live deployment. */
export async function seedFixtureCreator(env: Env, adminId: string, userId: string): Promise<PayoutProfile> {
  if (!fixturesAllowed(env)) throw new AppError(403, 'Test creators can only be set up against the Wise sandbox and a Stripe test key.', 'fixture_live');
  const t = now();
  await env.DB.prepare(`INSERT INTO payout_profiles (user_id, legal_name, country, tax_form, currency, agreement_version, agreement_accepted_at, eligibility, eligibility_source, identity_status, tax_status, reviewed_by, reviewed_at, submitted_at, updated_at)
      VALUES (?1, 'Sandbox Test Creator', 'GB', 'W-8BEN', 'GBP', ?2, ?3, 'approved', 'fixture', 'approved', 'approved', ?4, ?3, ?3, ?3)
      ON CONFLICT(user_id) DO UPDATE SET agreement_version = ?2, agreement_accepted_at = ?3, eligibility = 'approved', eligibility_source = 'fixture', identity_status = 'approved', tax_status = 'approved', reviewed_by = ?4, reviewed_at = ?3, updated_at = ?3`)
    .bind(userId, AGREEMENT_VERSION, t, adminId).run();
  return (await profileOf(env, userId))!;
}

/** Phase 2: an admin records the outcome of a creator's tax review (or marks a payee ineligible). Identity approval
 *  comes only from a passed live identity check for the current payee, never by hand. */
/** The payee an admin's review was opened for (legal name, country, tax form). A review decision or a tax form record is
 *  written only while the creator's payout details still name that payee (review 2026-12-19 A3: a payee changed while the
 *  admin was looking got the earlier payee's tax form and tax approval). */
export type SeenPayee = { legal_name: string; country: string; tax_form: string };
const PAYEE_CHANGED = "Reload this creator's payout details and review them again.";
export function seenPayee(v: unknown): SeenPayee | null {
  const o = v && typeof v === 'object' ? v as Record<string, unknown> : null;
  if (!o || typeof o.legal_name !== 'string' || typeof o.country !== 'string' || typeof o.tax_form !== 'string') return null;
  return { legal_name: o.legal_name, country: o.country, tax_form: o.tax_form };
}
const samePayee = (a: { legal_name: string | null; country: string | null; tax_form: string | null }, b: SeenPayee) => a.legal_name === b.legal_name && a.country === b.country && a.tax_form === b.tax_form;

export async function reviewProfile(
  env: Env,
  adminId: string,
  userId: string,
  r: { identity?: 'approved' | 'rejected' | 'pending'; tax: 'approved' | 'rejected' | 'pending'; note?: string },
  seen?: SeenPayee | null,
): Promise<void> {
  const ok = ['approved', 'rejected', 'pending'];
  if (!ok.includes(r.tax) || (r.identity !== undefined && !ok.includes(r.identity))) throw bad('identity and tax are approved, rejected or pending.');
  const cur = await env.DB.prepare(
    'SELECT legal_name, country, tax_form, tax_form_ref, tax_signed_at, identity_status, tier2_status, eligibility_source FROM payout_profiles WHERE user_id = ?'
  ).bind(userId).first<{
    legal_name: string; country: string; tax_form: string; tax_form_ref: string | null;
    tax_signed_at: number | null; identity_status: string; tier2_status: string; eligibility_source: string | null;
  }>();
  if (!cur) throw new AppError(404, 'This creator has no payout details.', 'not_found');
  if (seen && !samePayee(cur, seen)) throw new AppError(409, PAYEE_CHANGED, 'payee_changed');
  if (r.tax === 'approved') {
    if (!cur.tax_form_ref) throw new AppError(409, 'Record the tax form reference before approving the tax review.', 'tax_form_required');
    // a W-8 is approved only with the date it was signed on record: that date is what makes it expire (daily payment check)
    if (cur.tax_form !== 'W-9' && !cur.tax_signed_at) throw new AppError(409, 'Record the date the W-8 was signed before approving the tax review.', 'tax_date_required');
  }
  const nextIdentity = r.identity ?? (cur.identity_status as 'approved' | 'rejected' | 'pending');
  const isFixture = cur.eligibility_source === 'fixture' && fixturesAllowed(env);
  if (r.identity === 'approved' && !isFixture) {
    const passed = cur.tier2_status === 'approved' && !!(await env.DB.prepare(
      "SELECT 1 FROM identity_checks WHERE user_id = ? AND status = 'approved' AND payee = ? AND identity_ref IS NOT NULL LIMIT 1"
    ).bind(userId, payeeKey(cur)).first());
    if (!passed) throw new AppError(409, 'Identity can only be approved by a passed identity check.', 'identity_check_required');
  }
  const identityPassed = nextIdentity === 'approved' && (isFixture || cur.tier2_status === 'approved');
  // Rejecting tax (or marking a payee ineligible) sets eligibility='rejected', blocking payouts and payout-account binding
  // without stopping sales; rejecting only identity likewise holds payouts/binding without stopping sales.
  const decision = identityPassed && r.tax === 'approved' ? 'approved' : r.tax === 'rejected' ? 'rejected' : 'pending';
  const nextTier2 = r.identity === 'rejected' ? 'rejected' : cur.tier2_status;
  // written only onto the payee that was read (and checked) above: a change in between makes the write miss
  const upd = await env.DB.prepare(`UPDATE payout_profiles SET identity_status = ?1, tier2_status = ?2, tax_status = ?3, eligibility = ?4, eligibility_source = 'review', reviewed_by = ?5, reviewed_at = ?6, updated_at = ?6
      WHERE user_id = ?7 AND legal_name IS ?8 AND country IS ?9 AND tax_form IS ?10 AND tax_form_ref IS ?11 AND tax_signed_at IS ?12`)
    .bind(nextIdentity, nextTier2, r.tax, decision, adminId, now(), userId, cur.legal_name, cur.country, cur.tax_form, cur.tax_form_ref, cur.tax_signed_at).run();
  if (!upd.meta.changes) throw new AppError(409, PAYEE_CHANGED, 'payee_changed');
  console.log(JSON.stringify({ event: 'payout_profile_review', user: userId, by: adminId, identity: nextIdentity, tax: r.tax, eligibility: decision, ...(r.note ? { note: String(r.note).slice(0, 300) } : {}) }));
}

export type VerificationStatus = 'passed' | 'review' | 'blocked' | 'retry' | 'fallback' | 'fallback_passed';

/** Names compared after normalising case, spaces and punctuation (v7.5 §7.1 fallback check). */
export const sameName = (a: string | null | undefined, b: string | null | undefined) => {
  const n = (x: string | null | undefined) => String(x || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return !!n(a) && n(a) === n(b);
};

/**
 * HearthCade's action for Wise's recipient verification (v7.5 §7.1). The name submitted is always the legal payee name.
 * A result Wise marks requiresCustomerAcceptance (for example a partial or failed name check on some routes) is never
 * passed automatically: an operator compares it, and approving it accepts it at Wise (recordChecks, F10).
 */
export function verificationAction(v: WiseVerification[], type: string, legalName: string): { status: VerificationStatus; type: string | null; outcome: string | null; resolved: string | null } {
  const name = v.find((x) => x.type === 'NAME_MATCHING' || x.type === 'NAME_RESOLUTION');
  const exists = v.find((x) => x.type === 'ACCOUNT_EXISTENCE');
  const pick = name || (type === 'chinese_alipay' ? exists : null);
  const by = (o: string): VerificationStatus => o === 'SUCCESS' ? 'passed' : o === 'PARTIAL_FAILURE' ? 'review' : o === 'FAILURE' ? 'blocked' : o === 'COULD_NOT_CHECK' ? 'retry' : 'review';
  if (pick) {
    let status = by(pick.outcome);
    // a resolved name that is not the legal payee is compared by an operator, never passed automatically
    if (status === 'passed' && pick.resolvedName && !sameName(pick.resolvedName, legalName)) status = 'review';
    if (status === 'passed' && pick.requiresAcceptance) status = 'review';
    return { status, type: pick.type, outcome: pick.outcome, resolved: pick.resolvedName ?? null };
  }
  // an account Wise says does not exist is blocked; an existence check alone (KRW) or no check (USD, SWIFT) uses the fallback
  if (exists?.outcome === 'FAILURE') return { status: 'blocked', type: exists.type, outcome: exists.outcome, resolved: null };
  return { status: 'fallback', type: exists?.type ?? null, outcome: exists?.outcome ?? null, resolved: null };
}

/** CNY is paid only to Alipay (Wise's chinese_alipay), which takes individuals who are mainland China, Hong Kong or Macau
 *  residents, with the name in Pinyin as on their ID (Wise's name pattern takes Latin letters only; Chinese characters are
 *  refused). The legal payee name is the one sent to Wise, screened and compared, so for CNY it must be the Pinyin name.
 *  (Wise help: Sending CNY via Alipay; account requirements GBP to CNY, checked 2026-12-13.) */
export const ALIPAY_COUNTRIES = ['CN', 'HK', 'MO'];
export const ALIPAY_MAX_FEN = 5_000_000;
/** Alipay's yearly cap per recipient on the Services purpose, 300,000 CNY in fen (Wise help, Sending CNY via Alipay,
 *  2026-12-14). It counts what the recipient gets from every sender; we stop our own payouts at it so a transfer is not
 *  refused after it was funded. Counted per calendar year in China time (UTC+8). */
export const ALIPAY_YEAR_FEN = 30_000_000;
const CHINA_MS = 8 * 3600_000;
/** The CNY (fen) already paid or on its way to this Alipay payee in the China calendar year of t, other than the payout
 *  `except`. The cap is the payee's, not the account's (review 2026-12-15): every payout to the same Alipay recipient
 *  counts, from any creator account (Wise gives the same holder and account the same recipient id; a matching account
 *  hash counts too). Sent and delivered payouts count in the year they went out; every withdrawal still on its way counts
 *  now; returned, failed, cancelled and unauthorised quotes do not. */
export async function alipayYearFen(env: Env, recipientId: string, t: number, except?: string): Promise<number> {
  const y = new Date(t + CHINA_MS).getUTCFullYear(), from = Date.UTC(y, 0, 1) - CHINA_MS, to = Date.UTC(y + 1, 0, 1) - CHINA_MS;
  const r = await env.DB.prepare(`SELECT COALESCE(SUM(COALESCE(target_sent, target_estimate, 0)), 0) AS fen FROM payouts WHERE target_currency = 'CNY'
      AND (recipient_id = ?1 OR recipient_id IN (SELECT o.id FROM payout_recipients o WHERE o.recipient_hash IS NOT NULL AND o.recipient_hash IN (SELECT m.recipient_hash FROM payout_recipients m WHERE m.id = ?1)))
      AND status NOT IN ('returned', 'failed', 'canceled', 'quoted', 'reauth') AND id IS NOT ?2
      AND (status IN ('authorized', 'funding', 'unknown', 'held') OR COALESCE(delivered_at, sent_at, funded_at, requested_at) >= ?3 AND COALESCE(delivered_at, sent_at, funded_at, requested_at) < ?4)`)
    .bind(recipientId, except ?? null, from, to).first<{ fen: number }>();
  return Number(r?.fen || 0);
}
/** The refusal when a CNY quote would take this creator past the yearly cap: with the most that still fits, in GBP. */
function alipayYearRefusal(used: number, q: { targetAmount: number }, gbpAmount: number): AppError {
  const left = Math.max(0, ALIPAY_YEAR_FEN - used), most = q.targetAmount > 0 ? Math.floor(gbpAmount * left / q.targetAmount / 100) * 100 : 0;
  return new AppError(409, `For Alipay, you can receive at most 300,000 CNY a year from us. About ${gbp(most)} is left this year; withdraw that much or less.`, 'alipay_year_limit', gbp(most));
}
export const PINYIN_NAME = /^[A-Za-zÜü]+(?:['.-]?[A-Za-zÜü]+)*(?: [A-Za-zÜü]+(?:['.-]?[A-Za-zÜü]+)*)+$/;
export function alipayPayee(country: string, legalName: string) {
  if (!ALIPAY_COUNTRIES.includes(String(country).toUpperCase())) throw new AppError(409, 'Alipay payouts (CNY) are for residents of mainland China, Hong Kong or Macau.', 'alipay_country');
  if (!PINYIN_NAME.test(String(legalName).trim())) throw new AppError(400, 'For Alipay, enter your full name in Pinyin (Latin letters) as on your ID, with a space between surname and given name, for example ZHANG San.', 'alipay_pinyin_name');
}

/** Whether the owner allows paying out in this currency (payout_recipient_currencies; empty allows every route). */
/** Whether creators resident in a country can be paid: the open list, plus, when Alipay payouts are on, mainland China
 *  and, for CNY payouts only, Hong Kong and Macao (their residents with a Mainland travel permit receive on the same
 *  Alipay route, as country CN: Wise support, 2026-12-14). */
export function payoutCountryOpen(s: Partial<Pick<Settings, 'payout_countries' | 'payout_alipay_enabled'>>, country: string, currency?: string | null): boolean {
  const c = country.toUpperCase();
  if (s.payout_countries === undefined) return !SANCTIONED.includes(c);
  if (countryOpen(s.payout_countries, country)) return true;
  if (!s.payout_alipay_enabled) return false;
  return c === 'CN' || ((c === 'HK' || c === 'MO') && String(currency || '').toUpperCase() === 'CNY');
}

export function currencyAllowed(s: Partial<Pick<Settings, 'payout_recipient_currencies'>>, currency: string): boolean {
  const list = String(s.payout_recipient_currencies || '').toUpperCase().split(/[\s,]+/).filter(Boolean);
  return !list.length || list.includes(currency.toUpperCase());
}

type RecipientSettings = Pick<Settings, 'payout_alipay_enabled' | 'payout_account_hold_hours' | 'payout_recipient_currencies' | 'payout_requirements_cache_hours' | 'payout_verification_retries' | 'payout_min_cents'>;

const personalAccountOnly = () => new AppError(400, 'Only personal payout accounts in your own legal name are supported. Business or company accounts are not accepted.', 'personal_account_only');

/** Refuses any explicit non-PRIVATE legalType (flat, dotted, padded, or nested) before anything goes to Wise. */
function assertPersonalDetails(d: unknown): void {
  if (!d || typeof d !== 'object') return;
  if (Array.isArray(d)) { for (const x of d) assertPersonalDetails(x); return; }
  for (const [k, v] of Object.entries(d as Record<string, unknown>)) {
    if (k.split('.').some((seg) => seg.trim().toLowerCase() === 'legaltype')) {
      if (v !== undefined && v !== null && ((typeof v === 'object' && !Array.isArray(v)) || (String(v).trim() !== '' && String(v).trim().toUpperCase() !== 'PRIVATE'))) {
        throw personalAccountOnly();
      }
    } else if (v && typeof v === 'object') {
      assertPersonalDetails(v);
    }
  }
}

/** Account types a creator may use: personal routes only (never business-only types); Alipay only once its separate
 *  release checks passed. (Wise's email type never gets this far: parseRequirements drops it, and bindRecipient refuses it.) */
const typeAllowed = (s: Pick<Settings, 'payout_alipay_enabled'>, type: string, currency = '') => !isBusinessAccountType(type)
  && !/wechat/i.test(type) && (!/alipay/i.test(type) || !!s.payout_alipay_enabled)
  // CNY is paid to Alipay only. Wise also offers a business profile CNY to Hong Kong accounts (hongkong, hong_kong_fps)
  // and to mainland company accounts (chinese_local_business); none of these has been tested or approved (sandbox, 2026-12-13).
  && (currency.toUpperCase() !== 'CNY' || type === 'chinese_alipay');

/** Matches parseRequirements / allowsPrivate on stale cached rows: drops any type whose cached legalType field
 *  has a non-empty values/valuesAllowed list omitting 'PRIVATE'. */
function cachedTypeAllowsPrivate(x: WiseAccountType): boolean {
  const fields = Array.isArray(x?.fields) ? x.fields : [];
  for (const f of fields) {
    if (!f || String(f.key || '').trim().toLowerCase() !== 'legaltype') continue;
    const rawVals = (f as WiseAccountType['fields'][number] & { valuesAllowed?: { key?: unknown }[] }).values
      ?? (f as WiseAccountType['fields'][number] & { valuesAllowed?: { key?: unknown }[] }).valuesAllowed;
    if (Array.isArray(rawVals) && rawVals.length > 0) {
      if (!rawVals.some((v) => String(v?.key ?? '').trim().toUpperCase() === 'PRIVATE')) return false;
    }
  }
  return true;
}

/** Defense-in-depth filter applied on read (including cached wise_requirements rows): drops email/disallowed/business
 *  types (including non-PRIVATE cached legalType value lists) and strips accountHolderName and legalType from fields. */
const sanitizeRequirementTypes = (list: WiseAccountType[], s: Pick<Settings, 'payout_alipay_enabled'>, currency: string): WiseAccountType[] =>
  (Array.isArray(list) ? list : [])
    .filter((x) => x && String(x.type).toLowerCase() !== 'email' && typeAllowed(s, x.type, currency) && cachedTypeAllowsPrivate(x))
    .map((x) => ({
      ...x,
      fields: (Array.isArray(x.fields) ? x.fields : []).filter((f) => f && f.key !== 'accountHolderName' && String(f.key || '').trim().toLowerCase() !== 'legaltype'),
    }));

/** A quote to ask Wise's account requirements against (the requirements depend on it); nothing is reserved. */
async function requirementsQuote(env: Env, s: Pick<Settings, 'payout_min_cents'>, userId: string, currency: string, api: WiseApi) {
  const bal = await balanceOf(env, userId);
  return api.quote({ target: currency, sourcePence: Math.max(bal.available, s.payout_min_cents || 10000, 100) });
}

/**
 * The payout account form (v7.5 §7.1): Wise's account types and fields for the creator's currency, from a quote. Kept
 * for payout_requirements_cache_hours per currency; with current values (after a refreshing field changed) Wise is
 * always asked again.
 */
export async function payoutRequirements(env: Env, s: RecipientSettings, userId: string, current: { type?: unknown; details?: unknown } | null = null, api: WiseApi = wise(env)): Promise<{ currency: string; holder: string; types: WiseAccountType[] }> {
  const p = await profileOf(env, userId), e = eligible(env, p);
  if (!e.ok) throw new AppError(409, 'Your payout account can be linked once your identity, tax and agreement checks have passed.', e.reason);
  // a final settlement pays only the account linked when it started (owner's decision, 2026-12-13)
  if (await env.DB.prepare("SELECT 1 FROM final_settlements WHERE user_id = ? AND status = 'open'").bind(userId).first()) throw new AppError(409, 'Your payout account cannot be changed while your final settlement is paid.', 'settlement_account_locked');
  if ((p as PayoutProfile & { payout_locked_at?: number | null })?.payout_locked_at) throw new AppError(403, 'Your payout details are locked because you told us recent changes were not you. Contact support to unlock them.', 'payout_details_locked');
  const currency = p!.currency.toUpperCase();
  if (!currencyAllowed(s, currency)) throw new AppError(409, 'Payouts in this currency are not available yet. Choose another payout currency.', 'payout_currency_closed');
  if (current) {
    if (current.type != null) {
      if (typeof current.type !== 'string') {
        if (isBusinessAccountType(String(current.type))) throw personalAccountOnly();
        throw bad('Choose how you are paid.');
      }
      if (isBusinessAccountType(current.type)) throw personalAccountOnly();
    }
    assertPersonalDetails(current.details);
  }
  const t = now(), keep = Math.max(0, s.payout_requirements_cache_hours) * 3600000;
  let types: WiseAccountType[] | null = null;
  if (!current) {
    const c = await env.DB.prepare('SELECT body, fetched_at FROM wise_requirements WHERE currency = ?').bind(currency).first<{ body: string; fetched_at: number }>();
    if (c && c.fetched_at + keep > t) { try { types = JSON.parse(c.body); } catch { types = null; } }
  }
  if (!types) {
    const q = await requirementsQuote(env, s, userId, currency, api);
    const cur = current && typeof current.type === 'string' && current.type.trim() ? { type: current.type, holder: p!.legal_name, details: { ...cleanDetails(current.details), legalType: 'PRIVATE' } } : undefined;
    types = await api.requirements(q.id, cur);
    if (!cur) await env.DB.prepare('INSERT INTO wise_requirements (currency, body, fetched_at) VALUES (?, ?, ?) ON CONFLICT(currency) DO UPDATE SET body = excluded.body, fetched_at = excluded.fetched_at').bind(currency, JSON.stringify(types), t).run();
  }
  return { currency, holder: p!.legal_name, types: sanitizeRequirementTypes(types, s, currency) };
}

const FORBIDDEN_DETAIL_KEYS = /^(__proto__|constructor|prototype)$/i;

/** Values the creator typed, as plain strings; anything else (and any legalType or prototype key) is dropped. Never logged or stored. */
function cleanDetails(d: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (d && typeof d === 'object' && !Array.isArray(d)) for (const [k, v] of Object.entries(d as Record<string, unknown>)) {
    const segs = k.split('.');
    if (segs.some((seg) => !seg || FORBIDDEN_DETAIL_KEYS.test(seg) || seg.trim().toLowerCase() === 'legaltype')) continue;
    if (/^[\w.]{1,80}$/.test(k) && (typeof v === 'string' || typeof v === 'number')) out[k] = String(v).trim().slice(0, 200);
  }
  return out;
}

/**
 * Binds a Wise recipient in the creator's legal name, once they are eligible (v7.5 §7.1). The details go straight to
 * Wise and are never kept: D1 stores only Wise's recipient id and masked display details. The requirements are asked
 * again first and fields that are no longer asked for are dropped. Nothing is saved until Wise returns an id. A changed
 * account is a new recipient: the old one is kept for history and deactivated, and the change starts the 48-hour hold.
 */
export async function bindRecipient(env: Env, s: RecipientSettings, userId: string, b: Record<string, unknown>, api: WiseApi = wise(env)): Promise<PayoutProfile> {
  return applyRecipient(env, s, userId, await prepareRecipient(env, s, userId, b, api), api);
}

/** A recipient created at Wise for the creator but not yet linked: Wise's answer and the masked account (no details). */
export interface PreparedRecipient { r: WiseRecipient; type: string; last4: string | null; holder: string; currency: string; quoteId: string; at: number }

/** The checks before an account is linked, and the recipient created at Wise (bindRecipient's first half). Nothing is
 *  saved. A team member's prepared change keeps this until the owner confirms it (src/payout-delegation.ts). */
export async function prepareRecipient(env: Env, s: RecipientSettings, userId: string, b: Record<string, unknown>, api: WiseApi = wise(env)): Promise<PreparedRecipient> {
  const p = await profileOf(env, userId), e = eligible(env, p);
  if (!e.ok) throw new AppError(409, 'Your payout account can be linked once your identity, tax and agreement checks have passed.', e.reason);
  // a final settlement pays only the account linked when it started (owner's decision, 2026-12-13)
  if (await env.DB.prepare("SELECT 1 FROM final_settlements WHERE user_id = ? AND status = 'open'").bind(userId).first()) throw new AppError(409, 'Your payout account cannot be changed while your final settlement is paid.', 'settlement_account_locked');
  if ((p as PayoutProfile & { payout_locked_at?: number | null })?.payout_locked_at) throw new AppError(403, 'Your payout details are locked because you told us recent changes were not you. Contact support to unlock them.', 'payout_details_locked');
  const type = String(b.type || ''), currency = p!.currency.toUpperCase();
  if (!currencyAllowed(s, currency)) throw new AppError(409, 'Payouts in this currency are not available yet. Choose another payout currency.', 'payout_currency_closed');
  if (!type) throw bad('Choose how you are paid.');
  // Personal accounts only (owner's decision, 2026-12-16): refuse business-only types and non-PRIVATE legalType before any Wise call
  if (isBusinessAccountType(type)) throw personalAccountOnly();
  assertPersonalDetails(b.details);
  // Wise's email type is not supported at all (owner's decision, 2026-12-12): refused before anything goes to Wise
  if (type.toLowerCase() === 'email') throw new AppError(409, 'This payout account cannot be paid automatically yet. Choose another payout account or currency.', 'payout_route_unsupported');
  // WeChat Pay takes personal senders only; HearthCade pays from a business account (Wise help, 2026-12-13)
  if (/wechat/i.test(type)) throw new AppError(409, 'This payout account cannot be paid automatically yet. Choose another payout account or currency.', 'payout_route_unsupported');
  if (!typeAllowed(s, type)) throw new AppError(409, 'Alipay payouts are not available yet.', 'alipay_off');
  if (!typeAllowed(s, type, currency)) throw new AppError(409, 'This payout account cannot be paid automatically yet. Choose another payout account or currency.', 'payout_route_unsupported');
  if (/alipay/i.test(type)) alipayPayee(p!.country, p!.legal_name);
  const typed = cleanDetails(b.details);
  const q = await requirementsQuote(env, s, userId, currency, api);
  const req = (await api.requirements(q.id, { type, holder: p!.legal_name, details: { ...typed, legalType: 'PRIVATE' } })).find((x) => x.type === type);
  if (!req) throw bad('Choose how you are paid.');
  // only the fields Wise asks for now: a value for a field that disappeared after a refresh is not sent
  const details: Record<string, string> = {};
  for (const f of req.fields) if (typed[f.key] !== undefined && typed[f.key] !== '') details[f.key] = typed[f.key];
  details.legalType = 'PRIVATE';
  const r = await api.createRecipient({ currency, type, holder: p!.legal_name, details });
  return { r, type, last4: last4Of(details) || null, holder: p!.legal_name, currency, quoteId: q.id, at: now() };
}

// the profile write of applyRecipient took effect (the rows that go with it are written only then)
const LINKED_NOW = 'EXISTS (SELECT 1 FROM payout_profiles WHERE user_id = ? AND wise_recipient_id = ? AND recipient_verified_at = ?)';

/** Links a prepared recipient (bindRecipient's second half): the owner's own link, or their confirmation of a change a
 *  team member prepared. The profile is read again, so a recipient prepared for another payee or currency is refused. */
export async function applyRecipient(env: Env, s: RecipientSettings, userId: string, prep: PreparedRecipient, api: WiseApi = wise(env)): Promise<PayoutProfile> {
  const p = await profileOf(env, userId), e = eligible(env, p);
  if (!e.ok) throw new AppError(409, 'Your payout account can be linked once your identity, tax and agreement checks have passed.', e.reason);
  if (await env.DB.prepare("SELECT 1 FROM final_settlements WHERE user_id = ? AND status = 'open'").bind(userId).first()) throw new AppError(409, 'Your payout account cannot be changed while your final settlement is paid.', 'settlement_account_locked');
  if ((p as PayoutProfile & { payout_locked_at?: number | null })?.payout_locked_at) throw new AppError(403, 'Your payout details are locked because you told us recent changes were not you. Contact support to unlock them.', 'payout_details_locked');
  if (prep.holder !== p!.legal_name || prep.currency !== p!.currency.toUpperCase()) throw new AppError(409, 'The payout details changed since this account was entered. Enter the account again.', 'payout_change_stale');
  const { r, type, currency } = prep;
  if (!type) throw bad('Choose how you are paid.');
  if (isBusinessAccountType(type) || isBusinessAccountType(r?.type || '')) throw personalAccountOnly();
  if (
    String(type).toLowerCase() === 'email' || /wechat/i.test(type) || !typeAllowed(s, type, currency)
    || (r?.type && (String(r.type).toLowerCase() === 'email' || /wechat/i.test(r.type) || !typeAllowed(s, r.type, currency)))
  ) {
    throw new AppError(409, 'This payout account cannot be paid automatically yet. Choose another payout account or currency.', 'payout_route_unsupported');
  }
  // a recipient confirmed later (a team member's prepared change) is checked against a fresh quote: Wise's quotes expire
  const q = now() - prep.at > 10 * 60000 ? await requirementsQuote(env, s, userId, currency, api) : { id: prep.quoteId };
  // The same account linked again (F14): Wise answers with the recipient already on file, for the same route and account.
  // Nothing changes then: no new wait, no reset of passed checks, no "account changed" mail. Only a recipient Wise could
  // not check yet (retry, blocked) is checked again, still without a new wait.
  const pp = p as PayoutProfile & { recipient_hash?: string | null };
  const same = !!p!.wise_recipient_id && r.id === p!.wise_recipient_id && r.type === p!.recipient_type && r.currency.toUpperCase() === String(p!.recipient_currency || '').toUpperCase()
    && (prep.last4 || null) === (p!.recipient_last4 || null) && (r.accountHash ?? null) === (pp.recipient_hash ?? null);
  // ... unless Wise now asks for something new about it (R09 re-review): a check result that needs acceptance, or one
  // that no longer passes as it did. Then the check is recorded again (still without a new wait or a change mail).
  // The comparison is with what Wise said last time (its outcome and the confirmation quote), so a result an admin already
  // reviewed or accepted is not reopened when Wise simply repeats it.
  const pa = p as PayoutProfile & { recipient_accept_quote?: string | null };
  const recheck = same && ((verificationAction(r.verifications, type, p!.legal_name).outcome ?? null) !== (p!.verification_outcome ?? null)
    || (r.verifications.some((x) => x.requiresAcceptance) && (r.confirmationQuoteId ?? null) !== (pa.recipient_accept_quote ?? null)));
  if (same && !recheck && p!.verification_status !== 'retry' && p!.verification_status !== 'blocked') return p!;
  // Wise's live transfer requirements for this route (never a hard-coded list, owner's decision 2026-12-12): a route
  // asking for a detail the platform cannot fill is refused now, not when the first withdrawal is sent. No answer from
  // Wise: the check is left to the transfer itself.
  const need = await transferDetails(api, { recipientId: r.id, quoteId: q.id, reference: TRANSFER_REFERENCE }).catch((err) => { if (err instanceof WiseUnknown) return null; throw err; });
  if (need && (need.missing.length || (need.referenceMax != null && need.referenceMax < TRANSFER_REFERENCE.length))) {
    await api.deactivateRecipient(r.id).catch(() => {});
    console.warn('payout route needs transfer details at bind', currency, type, need.missing.join(','));
    throw new AppError(409, 'This payout account cannot be paid automatically yet. Choose another payout account or currency.', 'payout_route_unsupported');
  }
  let v = verificationAction(r.verifications, type, p!.legal_name);
  const t = now(), old = p!.wise_recipient_id;
  // Wise could not check: the creator enters the details again later; after the owner-set number of tries, the fallback
  const attempts = v.status === 'retry' ? (p!.verification_status === 'retry' ? (p!.verification_attempts || 0) + 1 : 1) : 0;
  if (v.status === 'retry' && s.payout_verification_retries > 0 && attempts > s.payout_verification_retries) v = { ...v, status: 'fallback' };
  const last4 = prep.last4, summary = `${type.replace(/_/g, ' ')}${last4 ? ` ••${last4}` : ''}`;
  // A change of payout account (any account linked before) is used only after a wait, and the creator is told, so a
  // takeover of the account cannot redirect money at once. A withdrawal already submitted keeps its own recipient.
  const changed = !same && !!(old || p!.recipient_summary), usable = same ? Math.max(t, p!.recipient_usable_at || 0) : changed ? t + Math.max(0, s.payout_account_hold_hours) * 3600000 : t;
  await env.DB.batch([
    env.DB.prepare(`UPDATE payout_profiles SET wise_recipient_id = ?, recipient_currency = ?, recipient_type = ?, recipient_summary = ?, recipient_verified_at = ?, recipient_usable_at = ?,
        recipient_country = ?, recipient_holder = ?, recipient_last4 = ?, verification_type = ?, verification_outcome = ?, verification_resolved_name = ?, verification_status = ?, verification_attempts = ?,
        fallback_doc_reviewed_at = NULL, fallback_doc_reviewed_by = NULL, recipient_hash = ?, recipient_accept_required = ?, recipient_accept_quote = ?,
        transliterated_name = NULL, name_check_status = NULL, name_check_note = NULL, updated_at = ? WHERE user_id = ?
        AND COALESCE(wise_recipient_id, '') = COALESCE(?, '') AND legal_name = ? AND upper(currency) = ? AND payout_locked_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM final_settlements s WHERE s.user_id = payout_profiles.user_id AND s.status = 'open')`)
      .bind(r.id, r.currency, r.type, summary.slice(0, 80), t, usable, r.country, p!.legal_name, last4, v.type, v.outcome, v.resolved, v.status, attempts, r.accountHash ?? null,
        r.verifications.some((x) => x.requiresAcceptance) ? 1 : 0, r.confirmationQuoteId ?? null, t, userId,
        old ?? null, p!.legal_name, currency),
    // keyed per creator: Wise returns the same recipient id for the same holder and account on another creator (F8)
    env.DB.prepare(`INSERT OR REPLACE INTO payout_recipients (id, user_id, currency, type, country, holder, last4, verification_type, verification_outcome, resolved_name, verification_status, recipient_hash, created_at)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${LINKED_NOW}`)
      .bind(r.id, userId, r.currency, r.type, r.country, p!.legal_name, last4, v.type, v.outcome, v.resolved, v.status, r.accountHash ?? null, t, userId, r.id, t),
    ...(old && old !== r.id ? [env.DB.prepare(`UPDATE payout_recipients SET replaced_at = ? WHERE id = ? AND user_id = ? AND replaced_at IS NULL AND ${LINKED_NOW}`).bind(t, old, userId, userId, r.id, t)] : []),
  ]);
  // Nothing was linked: between the checks above and this write a final settlement started, the details were locked, or
  // the payee, currency or linked account changed (P1-26). The settlement keeps the account it started with.
  const linked = await env.DB.prepare(`SELECT 1 FROM payout_profiles WHERE user_id = ? AND wise_recipient_id = ? AND recipient_verified_at = ?`).bind(userId, r.id, t).first();
  if (!linked) {
    if (await env.DB.prepare("SELECT 1 FROM final_settlements WHERE user_id = ? AND status = 'open'").bind(userId).first()) throw new AppError(409, 'Your payout account cannot be changed while your final settlement is paid.', 'settlement_account_locked');
    const now2 = await profileOf(env, userId) as PayoutProfile & { payout_locked_at?: number | null } | null;
    if (now2?.payout_locked_at) throw new AppError(403, 'Your payout details are locked because you told us recent changes were not you. Contact support to unlock them.', 'payout_details_locked');
    throw new AppError(409, 'The payout details changed since this account was entered. Enter the account again.', 'payout_change_stale');
  }
  if (old && old !== r.id) await retireRecipients(env, api).catch((err) => console.error('recipient deactivation failed', (err as Error).message));
  if (changed) await payoutActionMail(env, userId, 'account_changed', { until: usable }).catch((err) => console.error('payout account mail failed', err));
  await enqueueRisk(env, userId, 'payout account');
  // the names on the new account are screened at once; a match only holds withdrawals (src/sanctions.ts).
  // If Wise returned review solely because resolvedName is in a non-Latin script, transliterate + Workers AI name_match
  // and upgrade verification_status to 'passed' when name_match === 'match' and sanctions_status === 'clear'.
  const nonLatinResolved = v.status === 'review' && v.outcome === 'SUCCESS' && !r.verifications.some((x) => x.requiresAcceptance) && !!v.resolved && hasNonLatin(v.resolved);
  const sx = await screenCreator(env, userId, 'bind').catch((err) => { console.error('sanctions screening at bind failed', (err as Error).message); return null; });
  if (nonLatinResolved) {
    let nameCheckStatus = sx?.nameCheckStatus ?? null;
    if (!sx?.screened) {
      const tr = transliterateToLatin(v.resolved!);
      const transliteratedName = tr.text || null;
      let nameCheckNote: string | null = null;
      if (!tr.testable) {
        nameCheckStatus = 'uncertain';
        nameCheckNote = `Untestable script (${tr.script})`;
      } else {
        const ai = await aiNameMatch(env, { legalName: p!.legal_name, localName: v.resolved!, transliteratedName: tr.text });
        if (ai) {
          nameCheckStatus = ai.verdict === 'match' ? 'matched' : ai.verdict;
          nameCheckNote = ai.note || null;
        } else if (sameName(tr.text, p!.legal_name)) {
          nameCheckStatus = 'matched';
          nameCheckNote = 'Normalized transliteration match';
        } else {
          nameCheckStatus = 'uncertain';
          nameCheckNote = 'AI unavailable for non-Latin name check';
        }
      }
      await env.DB.prepare('UPDATE payout_profiles SET transliterated_name = ?, name_check_status = ?, name_check_note = ? WHERE user_id = ?')
        .bind(transliteratedName, nameCheckStatus, nameCheckNote, userId).run();
    }
    if (nameCheckStatus === 'matched' && sx?.status === 'clear') {
      await env.DB.batch([
        env.DB.prepare("UPDATE payout_profiles SET verification_status = 'passed' WHERE user_id = ? AND wise_recipient_id = ? AND recipient_verified_at = ?").bind(userId, r.id, t),
        env.DB.prepare("UPDATE payout_recipients SET verification_status = 'passed' WHERE id = ? AND user_id = ?").bind(r.id, userId),
      ]);
    } else {
      await notifyAdmins(env, {
        category: 'money',
        kind: 'recipient_name_review',
        subject: 'Payout recipient non-Latin name needs review',
        lines: [
          `Creator ${userId}: payout account returned "${v.resolved}" for legal name "${p!.legal_name}" (${type}, ${currency}).`,
          `Name check: ${nameCheckStatus || 'unverified'}; sanctions status: ${sx?.status || 'unscreened'}.`,
          'Review in Admin, Payouts before allowing withdrawals.',
        ],
        dedupeKey: `recipient_review:${userId}:${r.id}`,
        cooldownMs: 3600_000,
      }).catch(() => 0);
    }
  }
  return (await profileOf(env, userId))!;
}

/** Deactivates replaced recipients at Wise once no withdrawal in progress uses them; they stay in the history. */
export async function retireRecipients(env: Env, api: WiseApi = wise(env), max = 10): Promise<number> {
  // A recipient Wise shares between creators (same holder and account) is deactivated only when no creator still uses it
  // and no withdrawal to it is open (F8).
  const rows = (await env.DB.prepare(`SELECT r.id, r.user_id FROM payout_recipients r WHERE r.replaced_at IS NOT NULL AND r.deactivated_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM payouts p WHERE p.recipient_id = r.id AND p.status IN ${OPEN_OR_SENT})
      AND NOT EXISTS (SELECT 1 FROM payout_profiles f WHERE f.wise_recipient_id = r.id)
      AND NOT EXISTS (SELECT 1 FROM payout_recipients o WHERE o.id = r.id AND o.user_id != r.user_id AND o.replaced_at IS NULL) LIMIT ?`).bind(max).all<{ id: string; user_id: string }>()).results;
  let n = 0;
  for (const r of rows) {
    try { await api.deactivateRecipient(r.id); }
    catch (err) { if (err instanceof WiseUnknown) continue; console.error('recipient deactivation refused', r.id, (err as Error).message); }
    await env.DB.prepare('UPDATE payout_recipients SET deactivated_at = ? WHERE id = ?').bind(now(), r.id).run();   // every creator's row of it
    n++;
  }
  return n;
}

/** The recipient may be paid: Wise's name check passed, or the fallback check is complete. */
export const recipientCleared = (p: Pick<PayoutProfile, 'verification_status'>) => p.verification_status === 'passed' || p.verification_status === 'fallback_passed';

/** The reason the recipient cannot be paid yet: one the creator fixes, or one an operator reviews. */
function recipientBlock(p: PayoutProfile): string | null {
  if (p.recipient_type && isBusinessAccountType(p.recipient_type)) return 'recipient_invalid';
  // a Wise check result that still needs acceptance is never paid, whatever the platform's own review says (R09/E11)
  if ((p as PayoutProfile & { recipient_accept_required?: number }).recipient_accept_required) return 'recipient_review';
  if (recipientCleared(p)) return null;
  return p.verification_status === 'blocked' || p.verification_status === 'retry' ? 'recipient_invalid' : 'recipient_review';
}

/** Parses a verified Chapter 3 treaty rate for contest prizes from payout_profiles.tax_treaty, if recorded by review.
 *  Recognizes explicit prize/other-income treaty claims (e.g. "prize:0%", "other_income:15%", or JSON {"prize_percent":0});
 *  generic royalty treaty strings never zero out Chapter 3 prize withholding (26 CFR § 1.863-1(d)). */
export function prizeTreatyPercent(treaty: string | null | undefined): number | null {
  const raw = String(treaty || '').trim();
  if (!raw) return null;
  if (raw.startsWith('{')) {
    try {
      const o = JSON.parse(raw) as Record<string, unknown>;
      const v = o.prize_percent ?? o.prize ?? o.other_income_percent ?? o.other_income;
      if (v != null && Number.isFinite(Number(v))) return Math.max(0, Math.min(PRIZE_WITHHOLDING_DEFAULT_PERCENT, Number(v)));
    } catch { /* fall through */ }
  }
  const m = /(?:^|[\s;,|])(?:prize|prizes|other[_\s-]?income)\s*[:=]\s*(\d+(?:\.\d+)?)\s*%?/i.exec(raw);
  if (m) {
    const n = Number(m[1]);
    if (Number.isFinite(n)) return Math.max(0, Math.min(PRIZE_WITHHOLDING_DEFAULT_PERCENT, n));
  }
  return null;
}

/** Statutory withholding from a withdrawal, in pence, recorded as tax and shown apart (v7.5 §3):
 *  - US W-9 payee whose TIN is missing or mismatched: backup withholding (default 24%).
 *  - Non-US W-8BEN payee receiving a contest cash prize (`payoutKind === 'prize'`): IRS Chapter 3
 *    withholding (default 30% under 26 CFR § 1.863-1(d), unless a verified treaty rate is recorded on `tax_treaty`). */
export function withholdingFor(
  p: Pick<PayoutProfile, 'tax_form' | 'tin_match'> & Partial<Pick<PayoutProfile, 'tax_treaty' | 'country'>>,
  amount: number,
  s: Pick<Settings, 'backup_withholding_percent'> = { backup_withholding_percent: 24 },
  payoutKind: PayoutKind = 'royalty',
): number {
  if (p.tax_form === 'W-9') {
    if (p.tin_match === 'mismatch' || p.tin_match === 'missing') return Math.round(amount * Math.max(0, Math.min(100, s.backup_withholding_percent)) / 100);
    return 0;
  }
  if (payoutKind === 'prize') {
    const rate = prizeTreatyPercent(p.tax_treaty) ?? PRIZE_WITHHOLDING_DEFAULT_PERCENT;
    return Math.round(amount * rate / 100);
  }
  return 0;
}

/** When a W-8 form stops being valid: the end of the third calendar year after the year it was signed. */
export function w8ExpiresAt(signedAt: number): number {
  return Date.UTC(new Date(signedAt).getUTCFullYear() + 4, 0, 1) - 1;
}

/** Whether the creator is new (their first sale was less than new_creator_days ago), and the new-creator reserve. */
export async function newCreatorReserve(env: Env, s: Pick<Settings, 'new_creator_days' | 'new_creator_reserve_percent' | 'new_creator_reserve_days'>, userId: string, at = now()): Promise<{ isNew: boolean; reserve: number }> {
  const first = (await env.DB.prepare("SELECT MIN(created_at) AS t FROM creator_ledger WHERE user_id = ? AND kind IN ('sale', 'skill_sale')").bind(userId).first<{ t: number | null }>())?.t;
  const isNew = !first || first > at - Math.max(0, s.new_creator_days) * 86400000;
  if (!isNew || !(s.new_creator_reserve_percent > 0)) return { isNew, reserve: 0 };
  // each sale keeps the share for its own period after the sale; what was already reversed (refund, dispute) is not kept twice
  // GBP only, like the balance it is kept from (external review 2026-12-13: a sale credited in USD before the GBP switch
  // was added to the reserve as if its cents were pence)
  const r = await env.DB.prepare(`SELECT COALESCE(SUM(MAX(0, (SELECT SUM(x.amount_cents) FROM creator_ledger x WHERE x.ref = l.ref AND x.user_id = l.user_id AND x.currency = ?3))), 0) AS n
      FROM creator_ledger l WHERE l.user_id = ?1 AND l.kind IN ('sale', 'skill_sale') AND l.created_at > ?2 AND l.currency = ?3`).bind(userId, at - Math.max(0, s.new_creator_reserve_days) * 86400000, CURRENCY).first<{ n: number }>();
  return { isNew, reserve: Math.round((r?.n || 0) * Math.min(100, s.new_creator_reserve_percent) / 100) };
}

export type GateSettings = Pick<Settings, 'email_change_hold_hours' | 'tier2_threshold_cents' | 'new_creator_days' | 'new_creator_reserve_set' | 'new_creator_reserve_percent' | 'new_creator_reserve_days'>;

/**
 * Every check a withdrawal must pass beyond eligibility before it is requested or funded (v7.5 §3, §3.1, §3.2, §7.1):
 * the payout name check, a 48-hour wait after the sign-in email changed, the tax form (an expired W-8, a W-9 whose TIN has
 * not been matched yet), the Tier 2 identity check when it is required, and new creators while their reserve is not set
 * (bypassed for `payoutKind === 'prize'`, since official contest prizes have no chargeback reserve; `payout_first_review`
 * still applies). Returns the reason it waits, or null.
 */
export async function payoutGate(env: Env, s: GateSettings, p: PayoutProfile, at = now(), payoutKind: PayoutKind = 'royalty'): Promise<{ reason: string; until?: number } | null> {
  const rb = recipientBlock(p);
  if (rb) return { reason: rb };
  // a close sanctions match with a matching country, waiting for an admin (or confirmed): src/sanctions.ts
  if (p.sanctions_status === 'review' || p.sanctions_status === 'blocked') return { reason: 'sanctions_review' };
  const u = await env.DB.prepare('SELECT email_changed_at FROM users WHERE id = ?').bind(p.user_id).first<{ email_changed_at: number | null }>();
  const emailUntil = (u?.email_changed_at || 0) + Math.max(0, s.email_change_hold_hours) * 3600000;
  if (u?.email_changed_at && emailUntil > at) return { reason: 'email_change_hold', until: emailUntil };
  if (p.tax_form !== 'W-9' && p.tax_expires_at && p.tax_expires_at <= at) return { reason: 'tax_form_expired' };
  // a W-8 approved with no signing date on record has no end either (daily payment check): it waits for the review to
  // record the date, as a review still pending (the sandbox fixture creator has no form)
  if (p.tax_form !== 'W-9' && !p.tax_expires_at && p.eligibility_source !== 'fixture') return { reason: 'payout_review_pending' };
  if (p.tax_form === 'W-9' && p.tin_match === 'unchecked' && p.eligibility_source !== 'fixture') return { reason: 'tin_match_pending' };
  if (p.tier2_status === 'required' || p.tier2_status === 'rejected' || (p.eligibility_source !== 'fixture' && p.tier2_status !== 'approved')) return { reason: 'identity_check' };
  if (s.tier2_threshold_cents > 0 && p.tier2_status !== 'approved') {
    const earned = (await env.DB.prepare("SELECT COALESCE(SUM(amount_cents), 0) AS n FROM creator_ledger WHERE user_id = ? AND kind IN ('sale', 'skill_sale', 'adjustment', 'jam_prize') AND amount_cents > 0 AND COALESCE(currency, 'gbp') = 'gbp'").bind(p.user_id).first<{ n: number }>())?.n || 0;
    if (earned > s.tier2_threshold_cents) return { reason: 'identity_check' };
  }
  if (p.verification_status === 'fallback_passed' && p.tier2_status !== 'approved') return { reason: 'identity_check' };
  if (payoutKind !== 'prize' && !s.new_creator_reserve_set && (await newCreatorReserve(env, s, p.user_id, at)).isNew) return { reason: 'new_creator_reserve_unset' };
  return null;
}

/** What a creator can withdraw now: available earnings less the new-creator reserve (zero reserve for the 'prize' pool). */
export async function withdrawable(env: Env, s: GateSettings, userId: string, at = now(), pool: BalancePool = 'all'): Promise<{ balance: Balance; reserve: number; available: number }> {
  if (pool === 'prize') {
    const balance = await balanceOf(env, userId, at, 'prize');
    return { balance, reserve: 0, available: balance.available };
  }
  const [balance, r] = await Promise.all([balanceOf(env, userId, at, pool), newCreatorReserve(env, s, userId, at)]);
  return { balance, reserve: r.reserve, available: Math.max(0, balance.available - r.reserve) };
}

type PayoutRow = { id: string; user_id: string; final?: number; payout_kind?: string | null; award_id?: string | null; action_due_at?: number | null; requested_at?: number; authorized_at?: number | null; wait_alerted_at?: number | null; amount_pence: number; withholding_pence: number; net_pence: number; status: string; recipient_id: string; target_currency: string; quote_id: string | null; quote_expires_at: number | null; wise_fee_pence: number | null; source_debit_pence: number | null; target_estimate: number | null; min_receipt: number | null; customer_transaction_id: string | null; wise_transfer_id: string | null; wise_status: string | null; funded_at: number | null; attempts: number };

const payoutKindOf = (p: Pick<PayoutRow, 'payout_kind'>): PayoutKind => (p.payout_kind === 'prize' ? 'prize' : 'royalty');

/** A quote with Wise's fee kept off the creator's principal: same currency, the creator receives exactly the GBP asked
 *  for; another currency, the whole net GBP is converted and Wise's fee is added on top of Horylo's debit. */
async function quoteFor(api: WiseApi, net: number, target: string, recipientId: string) {
  if (target === 'GBP') return api.quote({ target, targetMinor: net, recipientId });
  // Wise's fee grows with the amount, so the second quote's fee can be a few pence above the first one's and leave the
  // creator short (W9): a third quote adds the difference. At most three quotes, so a quote limit is not run into (R2).
  const first = await api.quote({ target, sourcePence: net, recipientId });
  const q = await api.quote({ target, sourcePence: net + first.fee, recipientId });
  if (q.sourceAmount - q.fee >= net) return q;
  return api.quote({ target, sourcePence: net + q.fee + Math.max(1, Math.ceil(Math.max(0, q.fee - first.fee) * 0.1)), recipientId });
}

/** A reference to the quote a creator was shown, sent back when they authorise it (not the Wise quote id itself). */
export const quoteRef = (p: Pick<PayoutRow, 'id' | 'quote_id'>) => p.quote_id ? `${p.id}.${String(p.quote_id).slice(-12)}` : null;

/** Disclosure shown before the creator authorises. */
export function disclosure(p: PayoutRow & { rate?: number | null }) {
  return {
    id: p.id, status: p.status, payout_kind: payoutKindOf(p), award_id: p.award_id ?? null, quote_ref: quoteRef(p), amount_pence: p.amount_pence, withholding_pence: p.withholding_pence, net_pence: p.net_pence,
    receive_currency: p.target_currency, estimated_receipt: p.target_estimate, rate: p.rate ?? null, quote_expires_at: p.quote_expires_at,
    fee_paid_by_hearthcade_pence: p.wise_fee_pence, timing: 'Usually within 1 to 2 business days once sent',
    note: 'HearthCade pays the transfer fee. Your bank or receiving institution may apply its own charges.',
  };
}

/** Step 1: the creator asks for a GBP amount. Checks eligibility, the minimum and what is available, and gets a quote.
 *  Nothing is reserved yet. */
export type RequestSettings = Pick<Settings, 'payout_min_cents' | 'payouts_enabled' | 'payout_fee_cap_percent' | 'backup_withholding_percent' | 'payout_recipient_currencies'> & Partial<Pick<Settings, 'jam_cash_prizes_enabled' | 'wise_prize_purpose'>> & GateSettings;

/** Why a withdrawal cannot be requested now, as the creator reads it. */
const GATE_TEXT: Record<string, string> = {
  recipient_invalid: 'We could not confirm your payout account. Enter your account details again.',
  recipient_review: 'Your payout account is being checked. You can withdraw once the check is complete.',
  email_change_hold: 'Your sign-in email changed recently. For your safety, withdrawals wait 48 hours after the change.',
  tax_form_expired: 'Your tax form has expired. Send a new one to withdraw again.',
  tin_match_pending: 'Your taxpayer number is being matched with the IRS. You can withdraw once the match is complete.',
  identity_check: 'Withdrawals need an identity check (a document and a selfie) first.',
  new_creator_reserve_unset: 'Withdrawals for new creators open soon.',
  sanctions_review: 'Your payout details are being reviewed. You can withdraw once the review is complete.',
  sanctions_list_unavailable: 'Withdrawals are paused for a routine check. Try again later.',
};

export async function requestPayout(env: Env, s: RequestSettings, userId: string, amountPence: number, api: WiseApi = wise(env), opts: { final?: boolean; payoutKind?: PayoutKind | string; awardId?: string | null } = {}) {
  if (!s.payouts_enabled) throw new AppError(409, 'Withdrawals are not open yet.', 'payouts_off');
  const rawKind = opts.payoutKind ?? 'royalty';
  if (rawKind !== 'royalty' && rawKind !== 'prize') throw new AppError(400, 'Withdrawals must be requested separately for sales earnings or contest prizes.', 'payout_kind_invalid');
  const payoutKind: PayoutKind = rawKind;
  const awardId = opts.awardId ? String(opts.awardId).trim() : null;
  if (payoutKind === 'royalty' && awardId) throw new AppError(400, 'Award references apply only to contest prize withdrawals.', 'payout_kind_invalid');
  if (payoutKind === 'prize' && !s.jam_cash_prizes_enabled) throw new AppError(409, 'Contest prize withdrawals are not open yet.', 'prize_payouts_off');
  // A returned withdrawal no longer pays for the held sales/prizes it covered. That is set right after the return is booked;
  // a Worker stopped in between left it undone (retest 2026-12-14: £100 of held sales was withdrawn again), so it is
  // brought up to date before any amount is offered or reserved.
  await refreshHoldFree(env, userId);
  const prof = await profileOf(env, userId), e = eligible(env, prof, opts);
  if (!e.ok) throw new AppError(409, 'Your payout checks are not complete yet.', e.reason);
  if ((prof as PayoutProfile & { payout_locked_at?: number | null })?.payout_locked_at) throw new AppError(403, 'Your payout details are locked because you told us recent changes were not you. Contact support to unlock them.', 'payout_details_locked');
  if (!prof!.wise_recipient_id || !prof!.recipient_verified_at) throw new AppError(409, 'Link your payout account first.', 'recipient_required');
  const targetCur = String(prof!.recipient_currency || prof!.currency).toUpperCase();
  if (!currencyAllowed(s, targetCur)) throw new AppError(409, 'Payouts in this currency are not available yet. Choose another payout currency.', 'payout_currency_closed');
  if (payoutKind === 'prize' && targetCur === 'CNY') throw new AppError(409, 'Contest prizes cannot be paid to this payout route. Choose another payout account or currency.', 'payout_route_unsupported');
  const t = now();
  if ((prof!.recipient_usable_at || 0) > t) throw new AppError(409, `Your new payout account can be used from ${new Date(prof!.recipient_usable_at!).toISOString().slice(0, 16).replace('T', ' ')} UTC.`, 'payout_account_hold');
  const sx = await sanctionsHold(env, userId);
  if (sx) throw new AppError(409, GATE_TEXT[sx], sx);
  const gate = await payoutGate(env, s, (await profileOf(env, userId))!, t, payoutKind);
  if (gate) throw new AppError(409, GATE_TEXT[gate.reason] || 'Your payout checks are not complete yet.', gate.reason);
  // a final settlement (the account or agreement ends) pays what is left, even below the usual minimum;
  // cash prizes carry a £150 minimum floor so net after 30% withholding clears the transfer fee cap
  const amount = Math.round(Number(amountPence));
  const min = opts.final ? 1 : payoutKind === 'prize' ? Math.max(PRIZE_MIN_PENCE, s.payout_min_cents || 0) : Math.max(1, s.payout_min_cents || 0);
  if (!Number.isInteger(amount) || amount <= 0) throw bad('Enter the amount to withdraw, in pounds.');
  if (payoutKind === 'prize' && awardId) {
    const aw = await env.DB.prepare("SELECT id, amount_pence, status, kind FROM jam_awards WHERE id = ? AND user_id = ?").bind(awardId, userId).first<{ id: string; amount_pence: number; status: string; kind: string }>();
    if (!aw || aw.kind !== 'cash_gbp' || aw.status !== 'fulfilled') throw new AppError(409, 'This contest prize is not available to withdraw.', 'award_not_withdrawable');
    if (amount > aw.amount_pence) throw new AppError(400, `Withdraw at most ${gbp(aw.amount_pence)} for this prize.`, 'payout_amount');
  }
  // a quote nobody authorised within its life is dropped, so it never blocks a new request
  await env.DB.prepare("UPDATE payouts SET status = 'canceled', closed_at = ?1, updated_at = ?1, note = 'Quote not authorised' WHERE user_id = ?2 AND status = 'quoted' AND quote_expires_at < ?1").bind(t, userId).run();
  // so is a refreshed quote left waiting with nothing reserved (external review 2026-12-13: a Worker stopped between the
  // refresh and the authorisation left the withdrawal in 'reauth' for good, and every new request was refused as in
  // progress). One that holds its reservation is the creator's to confirm or cancel, and the run ends it after its period.
  await env.DB.prepare(`UPDATE payouts SET status = 'canceled', closed_at = ?1, updated_at = ?1, note = 'Quote not authorised' WHERE user_id = ?2 AND status = 'reauth' AND quote_expires_at < ?1 AND action_due_at IS NULL
      AND wise_transfer_id IS NULL AND funded_at IS NULL AND NOT EXISTS (SELECT 1 FROM creator_ledger WHERE event_key = 'payout:' || payouts.id)`).bind(t, userId).run();
  if (await env.DB.prepare(`SELECT 1 FROM payouts WHERE user_id = ? AND status IN ${OPEN}`).bind(userId).first())
    throw new AppError(409, 'A withdrawal is already in progress. You can ask for the next one when it has been sent.', 'payout_open');
  const bal = await withdrawable(env, s, userId, t, payoutKind);
  // What is left of a cash prize below the prize floor (after an earlier part withdrawal) is withdrawn whole, in one go:
  // the floor itself is unchanged, it only no longer freezes the last of a prize (review 2026-12-19 A4: £50 left of a
  // £200 prize could never be withdrawn).
  if (payoutKind === 'prize' && !opts.final && bal.available > 0 && bal.available < min) {
    if (amount !== bal.available) throw new AppError(400, `Withdraw from ${gbp(bal.available)} to ${gbp(bal.available)}.`, 'payout_amount', `${gbp(bal.available)}..${gbp(bal.available)}`);
  } else {
    if (bal.available < min) throw new AppError(409, `You can withdraw once at least ${gbp(min)} is available.`, 'payout_below_minimum', gbp(min));
    if (amount < min || amount > bal.available) throw new AppError(400, `Withdraw from ${gbp(min)} to ${gbp(bal.available)}.`, 'payout_amount', `${gbp(min)}..${gbp(bal.available)}`);
  }
  const withholding = withholdingFor(prof!, amount, s, payoutKind), net = amount - withholding;
  if (net <= 0) throw new AppError(400, 'The net payout amount must be above zero.', 'payout_amount');
  const q = await quoteFor(api, net, targetCur, prof!.wise_recipient_id);
  if (!opts.final && q.fee > Math.ceil(net * Math.max(0, s.payout_fee_cap_percent) / 100) + 100) throw new AppError(409, 'This payout route costs more than HearthCade can cover for this amount. Try a larger amount or another payout account.', 'payout_route_cost');
  // Alipay takes at most 50,000 CNY per transfer (Wise help, Sending CNY via Alipay, 2026-12-13): refused here with the
  // most that fits at this quote's rate, rather than funded and refused later
  if (String(q.targetCurrency).toUpperCase() === 'CNY' && q.targetAmount > ALIPAY_MAX_FEN) {
    const most = Math.floor(amount * ALIPAY_MAX_FEN / q.targetAmount / 100) * 100;
    throw new AppError(409, `For Alipay, one withdrawal can be at most 50,000 CNY, about ${gbp(most)} now. Withdraw a smaller amount.`, 'alipay_over_limit', gbp(most));
  }
  if (String(q.targetCurrency).toUpperCase() === 'CNY') {
    const used = await alipayYearFen(env, prof!.wise_recipient_id!, t);
    if (used + q.targetAmount > ALIPAY_YEAR_FEN) throw alipayYearRefusal(used, q, amount);
  }
  const id = 'po_' + rid(20);
  await env.DB.prepare(`INSERT INTO payouts (id, user_id, amount_pence, withholding_pence, net_pence, status, recipient_id, target_currency, quote_id, quote_expires_at, rate, wise_fee_pence, source_debit_pence, target_estimate, final, payout_kind, award_id, requested_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'quoted', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(id, userId, amount, withholding, net, prof!.wise_recipient_id, q.targetCurrency, q.id, q.expiresAt, q.rate, q.fee, q.sourceAmount, q.targetAmount, opts.final ? 1 : 0, payoutKind, awardId, t, t).run()
    .catch((err) => { if (/UNIQUE/i.test(String(err))) throw new AppError(409, 'A withdrawal is already in progress.', 'payout_open'); throw err; });
  await enqueueRisk(env, userId, 'withdrawal requested');
  return disclosure((await env.DB.prepare('SELECT * FROM payouts WHERE id = ?').bind(id).first<PayoutRow & { rate: number }>())!);
}

const ROUTE_COST_NOTE = 'Stopped before sending: this payout route now costs more than HearthCade can cover for this amount. Ask for a new withdrawal, or use another payout account.';
/** Why a quote may not be used for this withdrawal: the fee cap (not for a final settlement, which pays what is owed) and
 *  Alipay's 50,000 CNY per transfer. Checked on the first quote and on every refresh (risk review v1, P0-07 / audit A-11:
 *  a refreshed quote whose fee went from £0.20 to £20 was used without the cap). */
function quoteLimit(s: Partial<Pick<Settings, 'payout_fee_cap_percent'>>, p: { net_pence: number; final?: number | boolean | null }, q: { fee: number; targetAmount: number; targetCurrency?: string }): 'route_cost' | 'alipay_over_limit' | null {
  if (!p.final && s.payout_fee_cap_percent != null && q.fee > Math.ceil(p.net_pence * Math.max(0, s.payout_fee_cap_percent) / 100) + 100) return 'route_cost';
  if (String(q.targetCurrency || '').toUpperCase() === 'CNY' && q.targetAmount > ALIPAY_MAX_FEN) return 'alipay_over_limit';
  return null;
}

/** Step 2: the creator authorises the quote they saw. The amount is reserved at once (a 'payout' debit), guarded on it
 *  still being available and the creator still passing eligibility and payout gates. An expired quote is refreshed; one
 *  that now gives less than they saw waits for them again. */
export async function authorizePayout(env: Env, userId: string, payoutId: string, api: WiseApi = wise(env), s?: GateSettings & Partial<Pick<Settings, 'payout_fee_cap_percent' | 'payouts_enabled' | 'jam_cash_prizes_enabled'>>, seen?: { quote?: string | null; receive?: number | null }) {
  const p = await env.DB.prepare("SELECT * FROM payouts WHERE id = ? AND user_id = ? AND status IN ('quoted', 'reauth')").bind(payoutId, userId).first<PayoutRow & { rate: number }>();
  if (!p) throw new AppError(404, 'No withdrawal waits for your authorisation.', 'not_found');
  if (s?.payouts_enabled === false) throw new AppError(409, 'Withdrawals are not open yet.', 'payouts_off');
  const kind = payoutKindOf(p);
  if (kind === 'prize' && s && s.jam_cash_prizes_enabled === false) throw new AppError(409, 'Contest prize withdrawals are not open yet.', 'prize_payouts_off');
  await refreshHoldFree(env, userId);   // as in requestPayout: a return booked before a stop frees no held sale or prize
  const t = now();
  const prof = await profileOf(env, userId), e = eligible(env, prof, { final: !!p.final });
  if (!e.ok) throw new AppError(409, 'Your payout checks are not complete yet.', e.reason);
  if ((prof as PayoutProfile & { payout_locked_at?: number | null })?.payout_locked_at) throw new AppError(403, 'Your payout details are locked because you told us recent changes were not you. Contact support to unlock them.', 'payout_details_locked');
  if (!prof!.wise_recipient_id || !prof!.recipient_verified_at) throw new AppError(409, 'Link your payout account first.', 'recipient_required');
  if (prof!.wise_recipient_id !== p.recipient_id) throw new AppError(409, 'Your payout account changed. Ask for a new withdrawal.', 'recipient_changed');
  if (prof!.sanctions_status === 'review' || prof!.sanctions_status === 'blocked') throw new AppError(409, GATE_TEXT.sanctions_review, 'sanctions_review');
  if (s) {
    const gate = await payoutGate(env, s, prof!, t, kind);
    if (gate) throw new AppError(409, GATE_TEXT[gate.reason] || 'Your payout checks are not complete yet.', gate.reason);
  }
  // The creator authorises the amount they were shown (risk review v1, P0-07): a new, lower amount waits for its own
  // confirmation, and sending the earlier request again never authorises it. When the caller says what was shown (the
  // quote's reference or the amount to receive), it must be the quote stored now; a refreshed quote ('reauth') always
  // needs that.
  const shownQuote = seen?.quote ? String(seen.quote) : null, shownReceive = seen?.receive != null && Number.isFinite(Number(seen.receive)) ? Math.round(Number(seen.receive)) : null;
  if (p.status === 'reauth' && !shownQuote && shownReceive == null) throw new AppError(409, 'The amount you would receive changed. Check the new amount and confirm it.', 'quote_changed');
  if ((shownQuote && shownQuote !== quoteRef(p)) || (shownReceive != null && shownReceive !== (p.target_estimate ?? null)))
    throw new AppError(409, 'The amount you would receive changed. Check the new amount and confirm it.', 'quote_changed');
  if ((p.quote_expires_at || 0) <= t) {
    const q = await quoteFor(api, p.net_pence, p.target_currency, p.recipient_id);
    const lim = s ? quoteLimit(s, p, q) : null;
    if (lim === 'route_cost') throw new AppError(409, 'This payout route costs more than HearthCade can cover for this amount. Try a larger amount or another payout account.', 'payout_route_cost');
    if (lim === 'alipay_over_limit') { const most = Math.floor(p.amount_pence * ALIPAY_MAX_FEN / q.targetAmount / 100) * 100; throw new AppError(409, `For Alipay, one withdrawal can be at most 50,000 CNY, about ${gbp(most)} now. Withdraw a smaller amount.`, 'alipay_over_limit', gbp(most)); }
    if (String(q.targetCurrency || '').toUpperCase() === 'CNY') {
      const used = await alipayYearFen(env, p.recipient_id, t, p.id);
      if (used + q.targetAmount > ALIPAY_YEAR_FEN) throw alipayYearRefusal(used, q, p.amount_pence);
    }
    // only onto the quote that was read, on a withdrawal still waiting for the creator (audit R11): a cancel or another
    // refresh in between wins, and a cancelled withdrawal is never brought back by a late quote
    const r = await env.DB.prepare("UPDATE payouts SET quote_id = ?, quote_expires_at = ?, rate = ?, wise_fee_pence = ?, source_debit_pence = ?, target_estimate = ?, status = 'reauth', updated_at = ? WHERE id = ? AND status IN ('quoted', 'reauth') AND quote_id IS ?")
      .bind(q.id, q.expiresAt, q.rate, q.fee, q.sourceAmount, q.targetAmount, t, p.id, p.quote_id).run();
    if (!r.meta.changes) throw new AppError(409, 'This withdrawal changed meanwhile. Reload and try again.', 'payout_changed');
    p.quote_id = q.id;
    if (q.targetAmount < (p.target_estimate || 0)) return { authorized: false, quote: disclosure((await env.DB.prepare('SELECT * FROM payouts WHERE id = ?').bind(p.id).first<PayoutRow>())!), reason: 'quote_changed' };
    p.target_estimate = q.targetAmount;
  }
  // The availability check runs on every authorisation that creates the reservation (W7): a first authorisation, and a
  // 'reauth' whose refreshed quote came back before anything was reserved. A reauth that already holds its reservation
  // (the run refreshed an authorised quote) is not checked against itself.
  if (!(await env.DB.prepare("SELECT 1 FROM creator_ledger WHERE event_key = 'payout:' || ?").bind(p.id).first())) {
    // what can be withdrawn now, strictly within this withdrawal's own pool (and capped by global available)
    const bal = s ? await withdrawable(env, s, userId, t, kind) : { available: (await balanceOf(env, userId, t, kind)).available };
    if (p.amount_pence > bal.available) throw new AppError(409, 'Your available earnings changed. Ask for a new withdrawal.', 'payout_amount');
  }
  const ctid = p.customer_transaction_id || crypto.randomUUID();
  const [upd] = await env.DB.batch([
    // the quote the creator saw is the one authorised: a refresh in between makes this write miss (audit R11)
    env.DB.prepare("UPDATE payouts SET status = 'authorized', authorized_at = ?1, min_receipt = ?2, customer_transaction_id = ?3, hold_reason = NULL, action_due_at = NULL, updated_at = ?1 WHERE id = ?4 AND status IN ('quoted', 'reauth') AND quote_id IS ?5").bind(t, p.target_estimate, ctid, p.id, p.quote_id),
    env.DB.prepare("INSERT OR IGNORE INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) SELECT ?1, 'payout', ?2, ?3, ?6, ?4, ?4, ?5, 'payout:' || ?3 WHERE EXISTS (SELECT 1 FROM payouts WHERE id = ?3 AND status = 'authorized' AND authorized_at = ?4)")
      .bind(userId, -p.amount_pence, p.id, t, CURRENCY, kind === 'prize' ? 'Contest prize withdrawal' : 'Withdrawal'),
    ...journal(env, p.id, 'payout_reserve', [['creator_payable', p.amount_pence], ['payout_payable', -p.net_pence], ['withholding', -p.withholding_pence]], { guard: { sql: 'EXISTS (SELECT 1 FROM payouts WHERE id = ? AND authorized_at = ?)', args: [p.id, t] }, at: t }),
  ]);
  if (!upd.meta.changes) throw new AppError(409, 'This withdrawal was already authorised.', 'payout_open');
  return { authorized: true, id: p.id };
}

/** The creator cancels a withdrawal that has not been funded yet: the reserved amount comes back. */
/** Cancels the creator's final withdrawals that have nothing at Wise yet (a final settlement was cancelled, risk review
 *  v1, P0-08); one with a transfer already created is cancelled at Wise by the next run (accountBlock). */
export async function cancelFinalUnfunded(env: Env, userId: string, note: string): Promise<number> {
  const rows = (await env.DB.prepare(`SELECT * FROM payouts WHERE user_id = ? AND final = 1 AND status IN ${CANCELLABLE} AND wise_transfer_id IS NULL AND funded_at IS NULL`).bind(userId).all<PayoutRow>()).results;
  let n = 0;
  for (const p of rows) if (await restore(env, p, 'canceled', note, { unfunded: true })) n++;
  return n;
}

/** Cancels every withdrawal of the creator that has nothing at Wise yet (the safety track's "not me"). */
export async function cancelUnfunded(env: Env, userId: string, note: string): Promise<number> {
  const rows = (await env.DB.prepare(`SELECT * FROM payouts WHERE user_id = ? AND status IN ${CANCELLABLE} AND wise_transfer_id IS NULL AND funded_at IS NULL`).bind(userId).all<PayoutRow>()).results;
  let n = 0;
  for (const p of rows) if (await restore(env, p, 'canceled', note, { unfunded: true })) n++;
  return n;
}

export async function cancelPayout(env: Env, userId: string, payoutId: string): Promise<void> {
  const p = await env.DB.prepare(`SELECT * FROM payouts WHERE id = ? AND user_id = ? AND status IN ${CANCELLABLE} AND wise_transfer_id IS NULL AND funded_at IS NULL`).bind(payoutId, userId).first<PayoutRow>();
  if (!p) throw new AppError(409, 'This withdrawal can no longer be cancelled.', 'payout_locked');
  // guarded in the same statement that closes it: a payout run that claimed it for funding meanwhile wins
  if (!(await restore(env, p, 'canceled', 'Cancelled by the creator', { unfunded: true }))) throw new AppError(409, 'This withdrawal can no longer be cancelled.', 'payout_locked');
}

/** Statuses a withdrawal can be cancelled from: nothing has been sent to Wise for it. */
const CANCELLABLE = "('quoted', 'reauth', 'authorized', 'held')";

/** Gives a withdrawal's reserved amount back once (cancelled, returned, failed, or conclusively unfunded). A transfer
 *  Wise reports returned after it was sent, or after the creator confirmed it arrived, is returned the same way. */
async function restore(env: Env, p: PayoutRow, status: 'canceled' | 'returned' | 'failed', note: string, o: { unfunded?: boolean; returned?: number | null } = {}): Promise<boolean> {
  const t = now(), funded = !!p.funded_at;
  // what Wise gave back for a funded transfer (GBP pence); unknown means the whole net amount (and an admin is told)
  const back = funded ? Math.max(0, Math.min(p.net_pence, o.returned ?? p.net_pence)) : 0, short = funded ? p.net_pence - back : 0;
  // Wise refunds a returned transfer with its own fee (F11): the part above net is back in Wise cash and takes back the
  // fee booked as an expense at funding (never more than that fee). The creator still gets at most their net.
  const feeBooked = funded ? Math.max(0, (p.source_debit_pence || p.net_pence) - p.net_pence) : 0;
  const feeBack = funded && o.returned != null ? Math.max(0, Math.min(feeBooked, o.returned - p.net_pence)) : 0;
  // A cancellation on our side (the creator, an expired step, a refund before funding) only closes a withdrawal that has
  // nothing at Wise: still in a cancellable status, no transfer and never funded, checked in the closing statement itself.
  // A return or failure is only ever recorded from Wise's own record of the transfer.
  const only = o.unfunded ? ` AND status IN ${CANCELLABLE} AND wise_transfer_id IS NULL AND funded_at IS NULL` : '';
  // The reversal is booked only when this very write closed it and the reservation exists, both read inside the same
  // batch (R11 re-review): an authorisation that lands between a read outside the batch and the close can no longer
  // leave the creator's ledger returned but the journal's payout_payable open.
  const guard = { sql: "EXISTS (SELECT 1 FROM payouts WHERE id = ? AND closed_at = ?) AND EXISTS (SELECT 1 FROM creator_ledger WHERE event_key = 'payout:' || ?)", args: [p.id, t, p.id] };
  const [upd] = await env.DB.batch([
    env.DB.prepare(`UPDATE payouts SET status = ?1, note = ?2, closed_at = ?3, updated_at = ?3, returned_pence = ?5, hold_reason = NULL, next_check_at = NULL WHERE id = ?4 AND status NOT IN ('returned', 'failed', 'canceled')${only}`).bind(status, note, t, p.id, funded ? back : null),
    env.DB.prepare(`INSERT OR IGNORE INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) SELECT ?1, 'payout_returned', -amount_cents - ?5, ?2, ?3, ?4, ?4, currency, 'payout_returned:' || ?2 FROM creator_ledger WHERE event_key = 'payout:' || ?2 AND EXISTS (SELECT 1 FROM payouts WHERE id = ?2 AND closed_at = ?4)`)
      .bind(p.user_id, p.id, short > 0 ? `${note}: amount returned, less ${gbp(short)} the banks kept` : `${note}: amount returned`, t, short),
    ...(journal(env, p.id, 'payout_returned', funded
      ? [['wise_cash', back + feeBack], ...(feeBack ? [['provider_expense', -feeBack] as [string, number]] : []), ['withholding', p.withholding_pence], ['creator_payable', -(p.amount_pence - short)]]
      : [['payout_payable', p.net_pence], ['withholding', p.withholding_pence], ['creator_payable', -p.amount_pence]], { guard, at: t })),
  ]);
  // The owner's decision (2026-12-12): a shortfall on a returned transfer (fees the banks kept on a bounce-back) is the
  // creator's, so they get back what actually came back. An admin is told when Wise reported no amount.
  // what came back of a funded withdrawal is no longer paid from the sales it covered: a held sale holds it again
  if (upd.meta.changes && funded) await refreshHoldFree(env, p.user_id).catch((e) => console.error('hold refresh after a return failed', p.id, String(e)));
  if (upd.meta.changes && funded && o.returned == null)
    await moneyAlertMail(env, 'a returned withdrawal without a refund amount', [
      `Withdrawal ${p.id} (Wise transfer ${p.wise_transfer_id}) was returned, but Wise has not reported the refunded amount, so the whole net amount was given back and booked to Wise cash.`,
      'Check the Wise balance statement; if less came back, correct the creator\'s earnings with an adjustment.']).catch(() => 0);
  return !!upd.meta.changes;
}

/** Brings a returned withdrawal in line with the refund amount Wise reported after it was booked: the creator keeps what
 *  actually came back (the owner's decision, 2026-12-12), Wise cash follows it. Guarded on the figure booked before. */
async function correctReturn(env: Env, p: PayoutRow, back: number): Promise<boolean> {
  const was = (p as PayoutRow & { returned_pence?: number | null }).returned_pence;
  if (was == null || !p.funded_at) return false;
  // What the return booked so far in Wise cash, and what it should be now: everything Wise gave back is Wise cash; the
  // creator gets at most their net (the owner's decision, 2026-12-12); anything above that is Wise's own fee coming back,
  // which comes off the fee expense (review v1 P1-14, audit A-10: the amount was cut to the net, so a refund of £100.20
  // left Wise cash 20p short and the fee booked twice).
  const cashWas = (await env.DB.prepare("SELECT COALESCE(SUM(amount), 0) AS n FROM finance_journal WHERE ref = ? AND account = 'wise_cash' AND (kind = 'payout_returned' OR kind LIKE 'payout_return_fix:%')").bind(p.id).first<{ n: number }>())?.n || 0;
  const cash = Math.max(0, Math.round(back)), mine = Math.min(p.net_pence, cash);
  if (cash === cashWas && mine === was) return false;
  const dCash = cash - cashWas, dMine = mine - was, dFee = dCash - dMine, t = now();
  // each correction is its own entry, keyed by when it was made (the same amount reported again later, £95 → £90 → £95
  // → £90, is a new correction, not a replay of the first)
  const key = `payout_return_fix:${t}:${was}>${mine}`;
  const guard = { sql: 'EXISTS (SELECT 1 FROM payouts WHERE id = ? AND returned_pence = ? AND updated_at = ?)', args: [p.id, mine, t] };
  const [upd] = await env.DB.batch([
    env.DB.prepare("UPDATE payouts SET returned_pence = ?1, updated_at = ?2 WHERE id = ?3 AND status = 'returned' AND returned_pence = ?4").bind(mine, t, p.id, was),
    ...(dMine !== 0 ? [env.DB.prepare(`INSERT OR IGNORE INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) SELECT ?1, 'payout_returned', ?2, ?3, ?4, ?5, ?5, ?6, ?7 WHERE ${guard.sql}`)
      .bind(p.user_id, dMine, p.id, dMine < 0 ? `Returned withdrawal corrected: ${gbp(-dMine)} less came back` : `Returned withdrawal corrected: ${gbp(dMine)} more came back`, t, CURRENCY, `${key}:${p.id}`, ...guard.args)] : []),
    ...journal(env, p.id, key, [['wise_cash', dCash], ['creator_payable', -dMine], ['provider_expense', -dFee]], { guard, at: t }),
  ]);
  if (upd.meta.changes) await refreshHoldFree(env, p.user_id).catch(() => 0);
  if (upd.meta.changes) await moneyAlertMail(env, 'a returned withdrawal was corrected', [`Withdrawal ${p.id} (Wise transfer ${p.wise_transfer_id}) was booked back at ${gbp(cashWas)}; Wise now reports ${gbp(cash)} came back.`, `The creator's earnings were corrected by ${gbp(dMine)} and Wise cash by ${gbp(dCash)}.`]).catch(() => 0);
  return !!upd.meta.changes;
}

/** What Wise refunded to the GBP balance for a transfer, from its transfers#refund event (GBP pence); null if not known. */
async function refundedPence(env: Env, transferId: string): Promise<number | null> {
  const r = await env.DB.prepare("SELECT refund_amount, refund_currency FROM wise_events WHERE transfer_id = ? AND refund_amount IS NOT NULL ORDER BY received_at DESC, rowid DESC LIMIT 1").bind(transferId).first<{ refund_amount: number; refund_currency: string | null }>();
  if (!r) return null;
  if (String(r.refund_currency || 'GBP').toUpperCase() !== 'GBP') return null;
  return r.refund_amount;
}

/** A guarded status change: only from one of `from`. `unsent` also requires that nothing was created at Wise for it yet
 *  (no transfer id, never funded), for every change made before a transfer exists. */
async function setStatus(env: Env, id: string, from: string[], patch: Record<string, unknown>, unsent = false): Promise<boolean> {
  const keys = Object.keys(patch), t = now();
  const r = await env.DB.prepare(`UPDATE payouts SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ? AND status IN (${from.map(() => '?').join(', ')})${unsent ? ' AND wise_transfer_id IS NULL AND funded_at IS NULL' : ''}`)
    .bind(...keys.map((k) => patch[k]), t, id, ...from).run();
  return !!r.meta.changes;
}

/** Saves the transfer Wise made for a payout being funded. Only onto a payout still in 'funding' or 'unknown' that has
 *  no other transfer: false means the write did not happen, and the caller must not fund. */
async function saveTransfer(env: Env, id: string, tr: { id: string; status: string }): Promise<boolean> {
  const r = await env.DB.prepare("UPDATE payouts SET wise_transfer_id = ?1, wise_status = ?2, status = 'funding', updated_at = ?3 WHERE id = ?4 AND status IN ('funding', 'unknown') AND (wise_transfer_id IS NULL OR wise_transfer_id = ?1)")
    .bind(tr.id, tr.status, now(), id).run();
  return !!r.meta.changes;
}

/**
 * The scheduled job: funds authorised withdrawals and follows the ones on their way. Each payout is handled on its own,
 * so one held or failing route never stops the others. Ordinary withdrawals need no operator.
 */
/** The run's settings; `lease` is the payouts lease the caller holds: every funding call first checks it is still held
 *  (daily payment check 2026-12-13 item 1). */
export type RunSettings = { lease?: Lease } & Pick<Settings, 'payouts_enabled' | 'payout_recipient_currencies' | 'payout_countries' | 'payout_alipay_enabled' | 'payout_reserve_floor_cents' | 'payout_reserve_floor_set' | 'payout_action_days' | 'payout_first_review' | 'dispute_fee_cents' | 'payout_wait_alert_days' | 'tax_renewal_notice_days'> & Partial<Pick<Settings, 'backup_withholding_percent' | 'jam_cash_prizes_enabled' | 'wise_prize_purpose'>> & GateSettings & RiskSettings;

/** The lease every payout run and Wise webhook takes (src/locks.ts): one consumer works the payout queue at a time. */
export const PAYOUT_LEASE = 'payouts';
const LEASE_MS = 5 * 60000;

/**
 * The payout queue has one consumer at a time (2026-12-11 payments check, v7.5 §7): a run takes the payouts lease or,
 * when another run or a webhook holds it, does nothing (the cron comes back in 10 minutes). Inside a run each payout is
 * still claimed with a guarded status change before anything is sent to Wise, so even a run whose lease ran out can never
 * fund one twice. The lease is renewed before each payout; a run that lost it stops.
 */
export async function runPayouts(env: Env, s: RunSettings, api: WiseApi = wise(env), max = 20): Promise<Record<string, number>> {
  const lease = await acquire(env, PAYOUT_LEASE, LEASE_MS);
  if (!lease) return { locked: 1 };
  try { return await runQueue(env, { ...s, lease }, api, max, lease); }
  finally { await release(env, lease).catch((e) => console.error('payout lease release failed', (e as Error).message)); }
}

async function runQueue(env: Env, s: RunSettings, api: WiseApi, max: number, lease: Lease): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  const bump = (k: string) => { out[k] = (out[k] || 0) + 1; };
  // before each payout: still the holder, and Wise is not asking us to slow down
  const go = async () => {
    if (api.rateLimited) { out.rate_limited = 1; return false; }
    if (!(await renew(env, lease))) { out.lease_lost = 1; return false; }
    return true;
  };
  // Wise webhooks that arrived while a run held the lease were queued (wise_events.processed_at IS NULL): followed first.
  // One whose lookup failed waits for its retry time, so it never keeps newer events out (R10).
  const events = (await env.DB.prepare('SELECT id, transfer_id FROM wise_events WHERE processed_at IS NULL AND dead_at IS NULL AND (retry_at IS NULL OR retry_at <= ?) ORDER BY received_at LIMIT ?').bind(now(), max).all<{ id: string; transfer_id: string }>()).results;
  for (const ev of events) {
    if (!(await go())) return out;
    try { bump('event_' + (await followEvent(env, s, api, ev.id, ev.transfer_id))); }
    catch (e) { console.error('queued Wise event failed', ev.id, (e as Error).message); bump(await eventFailed(env, ev.id, ev.transfer_id, (e as Error).message)); }
  }
  // Withdrawals with something already at Wise are followed on their own: one route never stops another. Those being
  // funded (or whose outcome is unknown) come first; sent and delivered ones are looked at again only when their next
  // check is due (W4, R1): hourly for 3 days, daily to 30 days, then only through Wise's webhooks.
  const t0 = now();
  const urgent = (await env.DB.prepare(`SELECT * FROM payouts WHERE status IN ('funding', 'unknown') OR (status = 'held' AND wise_transfer_id IS NOT NULL)
      OR (status = 'reauth' AND action_due_at IS NOT NULL AND action_due_at < ?2) ORDER BY updated_at LIMIT ?1`).bind(max, t0).all<PayoutRow>()).results;
  const polled = (await env.DB.prepare(`SELECT * FROM payouts WHERE status IN ('sent', 'delivered') AND wise_transfer_id IS NOT NULL AND (next_check_at <= ?1 OR (next_check_at IS NULL AND COALESCE(sent_at, updated_at) > ?1 - ?2)) ORDER BY next_check_at LIMIT ?3`)
    .bind(t0, POLL_DAYS * 86400000, max).all<PayoutRow>()).results;
  // Transfers already made that wait only for cash keep their place in the request order (audit A-04): oldest first, and
  // once one does not fit, later ones (made or not) wait behind it, and its creator's wait is reported like any other.
  const cashWait = (p: PayoutRow) => p.status === 'funding' && ['insufficient_cash', 'reserve_floor_unset'].includes(String((p as PayoutRow & { hold_reason?: string | null }).hold_reason || ''));
  const waiting = urgent.filter(cashWait).sort((a, b) => (a.requested_at || 0) - (b.requested_at || 0) || (a.id < b.id ? -1 : 1));
  let cashBlockedAt: number | null = null;
  for (const p of [...urgent.filter((x) => !cashWait(x)), ...waiting, ...polled]) {
    if (cashWait(p) && cashBlockedAt != null) { bump('queued'); continue; }
    if (!(await go())) return out;
    try {
      const r = await step(env, s, api, p, false);
      if (cashWait(p) && (r === 'insufficient_cash' || r === 'reserve_floor_unset')) {
        cashBlockedAt = p.requested_at || 0;
        if (r === 'insufficient_cash') await waitAlert(env, s, p).catch((e) => console.error('payout wait alert failed', (e as Error).message));
      }
      bump(r);
      if (p.status === 'sent' || p.status === 'delivered') await schedulePoll(env, p.id);
    } catch (e) { console.error('payout step failed', p.id, (e as Error).message); bump('error'); }
  }
  // New funding goes oldest request first. Requests that cannot go yet (a check, a changed account, a new quote) are
  // skipped; when the oldest fundable one does not fit in the spendable cash, it and every later one wait.
  // Withdrawals that can be funded (authorised, or held only for cash) are taken oldest first; the other holds (a check,
  // a review, a refused route) are looked at separately, least recently touched first, so holds a run cannot clear never
  // use up the window of fundable ones (re-verification F13). Both go through in request order.
  const fundable = (await env.DB.prepare(`SELECT * FROM payouts WHERE wise_transfer_id IS NULL AND (status = 'authorized' OR (status = 'held' AND hold_reason IN ${CASH_WAITS})) ORDER BY requested_at, id LIMIT ?`).bind(max).all<PayoutRow>()).results;
  const holds = (await env.DB.prepare(`SELECT * FROM payouts WHERE wise_transfer_id IS NULL AND status = 'held' AND COALESCE(hold_reason, '') NOT IN ${CASH_WAITS}
      AND NOT (hold_reason IN ('transfer_refused', 'recipient_invalid') AND updated_at > ?1 - 3600000) ORDER BY updated_at LIMIT ?2`).bind(t0, max).all<PayoutRow>()).results;
  const queue = [...fundable, ...holds].sort((a, b) => (a.requested_at || 0) - (b.requested_at || 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  let blocked = false;
  for (const p of queue) {
    if (blocked || (cashBlockedAt != null && (p.requested_at || 0) > cashBlockedAt)) { bump('queued'); continue; }
    if (!(await go())) return out;
    try {
      const r = await step(env, s, api, p, false);
      if (r === 'insufficient_cash' || r === 'reserve_floor_unset') blocked = true;
      if (r === 'insufficient_cash') await waitAlert(env, s, p).catch((e) => console.error('payout wait alert failed', (e as Error).message));
      bump(r);
    } catch (e) { console.error('payout step failed', p.id, (e as Error).message); bump('error'); }
  }
  // housekeeping: replaced recipients are deactivated at Wise, and W-8 forms close to expiry are renewed
  await retireRecipients(env, api).then((n) => { if (n) out.recipients_retired = n; }).catch((e) => console.error('recipient retire failed', (e as Error).message));
  await taxRenewalNotices(env, s).then((n) => { if (n) out.tax_renewals = n; }).catch((e) => console.error('tax renewal notices failed', (e as Error).message));
  return out;
}

/** How long a sent transfer is still looked at for a bounce-back (Wise: most come back within 2 to 3 business days,
 *  some take weeks). After that only a Wise webhook reopens it. */
const POLL_DAYS = 30;
/** Hold reasons that only wait for cash: such withdrawals stay in the oldest-first funding order. */
const CASH_WAITS = "('insufficient_cash', 'reserve_floor_unset')";
/** Sets when a sent or delivered withdrawal is looked at next: hourly for its first 3 days, daily to 30 days, then never. */
async function schedulePoll(env: Env, id: string): Promise<void> {
  const t = now();
  // a transfer on its way back (or waiting for its refund amount) is looked at again soon, however old it is
  await env.DB.prepare(`UPDATE payouts SET next_check_at = CASE WHEN hold_reason LIKE 'refund_wait:%' THEN ?1 + 600000 WHEN hold_reason = 'returning' THEN ?1 + 3600000
      WHEN COALESCE(sent_at, updated_at) > ?1 - 3 * 86400000 THEN ?1 + 3600000
      WHEN COALESCE(sent_at, updated_at) > ?1 - ?2 THEN ?1 + 86400000 ELSE 9e15 END WHERE id = ?3 AND status IN ('sent', 'delivered')`).bind(t, POLL_DAYS * 86400000, id).run();
}

/** Whole weekdays (Monday to Friday, UTC) from one time to another. */
export function businessDaysBetween(from: number, to: number): number {
  let n = 0;
  for (let d = new Date(from + 86400000); d.getTime() <= to; d = new Date(d.getTime() + 86400000)) { const w = d.getUTCDay(); if (w !== 0 && w !== 6) n++; }
  return n;
}

/** The oldest eligible withdrawal has waited for cash longer than the alert threshold: the owner is told once (v7.5 §7). */
async function waitAlert(env: Env, s: Pick<Settings, 'payout_wait_alert_days'>, p: PayoutRow): Promise<void> {
  if (p.wait_alerted_at) return;
  const since = p.authorized_at || p.requested_at || now(), days = businessDaysBetween(since, now());
  if (days <= Math.max(0, s.payout_wait_alert_days)) return;
  const r = await env.DB.prepare('UPDATE payouts SET wait_alerted_at = ? WHERE id = ? AND wait_alerted_at IS NULL').bind(now(), p.id).run();
  if (r.meta.changes) await payoutWaitMail(env, { id: p.id, amount_pence: p.amount_pence, since, days });
}

/** Asks creators whose W-8 form expires within tax_renewal_notice_days to send a new one, once per form. */
export async function taxRenewalNotices(env: Env, s: Pick<Settings, 'tax_renewal_notice_days'>, at = now()): Promise<number> {
  const rows = (await env.DB.prepare("SELECT user_id, tax_expires_at FROM payout_profiles WHERE tax_form != 'W-9' AND tax_expires_at IS NOT NULL AND tax_expires_at > ? AND tax_expires_at <= ? AND (tax_renewal_noticed_at IS NULL OR tax_renewal_noticed_at < tax_signed_at) LIMIT 50")
    .bind(at, at + Math.max(0, s.tax_renewal_notice_days) * 86400000).all<{ user_id: string; tax_expires_at: number }>()).results;
  let n = 0;
  for (const r of rows) {
    await env.DB.prepare('UPDATE payout_profiles SET tax_renewal_noticed_at = ? WHERE user_id = ?').bind(at, r.user_id).run();
    if (await payoutActionMail(env, r.user_id, 'tax_renewal', { until: r.tax_expires_at }).catch(() => false)) n++;
  }
  return n;
}

/**
 * GBP the reserve floor must also cover for open disputes and early fraud warnings (v7.5 §7): each disputed amount plus
 * the dispute fee, net of the creator earnings still held or recoverable for it (2026-12-12 review, W8). A dispute takes
 * the creator's share back from their earnings; when that took their balance below zero (the share had already been paid
 * out), the part below zero is not held and stays in the exposure. An early fraud warning holds the share only while it
 * is still unpaid.
 */
export async function disputeExposure(env: Env, s: Pick<Settings, 'dispute_fee_cents'>): Promise<number> {
  const q = (t: string) => `SELECT owner_id, price_cents, COALESCE(refunded_cents, 0) AS refunded, net_cents, dispute_open_at IS NOT NULL AS disputed FROM ${t}
    WHERE status = 'paid' AND currency = ?1 AND (dispute_open_at IS NOT NULL OR (efw_ref IS NOT NULL AND risk_hold IS NOT NULL AND risk_hold NOT LIKE 'resolved:%'))`;
  const fee = Math.max(0, s.dispute_fee_cents || 0);
  type Row = { owner_id: string; price_cents: number; refunded: number; net_cents: number; disputed: number };
  const rows = [...(await env.DB.prepare(q('purchases')).bind(CURRENCY).all<Row>()).results, ...(await env.DB.prepare(q('skill_purchases')).bind(CURRENCY).all<Row>()).results];
  if (!rows.length) return 0;
  const totals = new Map<string, number>();
  for (const id of new Set(rows.map((r) => r.owner_id)))
    totals.set(id, (await env.DB.prepare('SELECT COALESCE(SUM(amount_cents), 0) AS n FROM creator_ledger WHERE user_id = ? AND currency = ?').bind(id, CURRENCY).first<{ n: number }>())?.n || 0);
  // what of each owner's balance is still there to stand behind their disputed sales: a deficit (below zero) uncovers
  // dispute debits; a positive balance covers early fraud warnings whose share is still unpaid
  const deficit = new Map([...totals].map(([k, v]) => [k, Math.max(0, -v)])), spare = new Map([...totals].map(([k, v]) => [k, Math.max(0, v)]));
  let n = 0;
  for (const r of rows) {
    const left = Math.max(0, r.price_cents - r.refunded), share = r.price_cents > 0 ? Math.floor(r.net_cents * left / r.price_cents) : 0;
    let covered: number;
    if (r.disputed) { const d = deficit.get(r.owner_id) || 0; covered = Math.max(0, share - d); deficit.set(r.owner_id, Math.max(0, d - share)); }
    else { const sp = spare.get(r.owner_id) || 0; covered = Math.min(share, sp); spare.set(r.owner_id, sp - covered); }
    n += Math.max(0, left + fee - covered);
  }
  return n;
}

/** Whether this withdrawal waits for an owner's review first (v7.5 §3.1, §7.1): a creator's first withdrawal, and the
 *  first one to a recipient that passed only the fallback check. */
async function needsFirstReview(env: Env, s: Pick<Settings, 'payout_first_review'> & RiskSettings, prof: PayoutProfile, p: PayoutRow): Promise<boolean> {
  const reviewed = prof.first_payout_reviewed_at || 0;
  if (s.payout_first_review && !reviewed && !(await env.DB.prepare("SELECT 1 FROM payouts WHERE user_id = ? AND status IN ('sent', 'delivered') LIMIT 1").bind(p.user_id).first())
    && !(await firstPayoutAutoPass(env, s, p.user_id, prof.verification_status))) return true;
  if (prof.verification_status === 'fallback_passed') {
    const rec = await env.DB.prepare('SELECT created_at FROM payout_recipients WHERE id = ? AND user_id = ?').bind(p.recipient_id, p.user_id).first<{ created_at: number }>();
    if (reviewed < (rec?.created_at || 0) && !(await env.DB.prepare("SELECT 1 FROM payouts WHERE recipient_id = ? AND user_id = ? AND status IN ('sent', 'delivered') LIMIT 1").bind(p.recipient_id, p.user_id).first())) return true;
  }
  return false;
}

/** Reasons that need the creator to act (or Horylo, for its own Wise profile): the attempt waits payout_action_days. */
const ACTION_REASONS = new Set(['safety_hold', 'payout_review_pending', 'agreement_required', 'payout_profile_required', 'payout_ineligible', 'recipient_changed', 'recipient_invalid', 'security_action', 'tax_form_expired', 'identity_check']);
/** Reasons the creator cannot act on that still end: the unfunded attempt is cancelled after payout_action_days and its
 *  amount returned (a route that needs details the platform cannot give, or has no usable balance option). */
const ENDING_REASONS = new Set(['transfer_details_required', 'route_unavailable', 'transfer_refused', 'payout_country_closed']);
/** Holds from a transfer Wise refused to create: asked again hourly, not every run (F12). */
const REFUSED_REASONS = new Set(['transfer_refused', 'recipient_invalid']);
/** Hold reasons that only wait for the platform's cash: never an action period, never cancelled for it. */
const CASH_REASONS = new Set(['insufficient_cash', 'reserve_floor_unset']);
/** A stored hold reason without its decorations ('prefund:identity_check' -> 'identity_check', 'fund_refused:<t>' -> 'fund_refused'). */
export function reasonKey(r: string | null | undefined): string {
  return String(r || '').replace(/^prefund:/, '').replace(/:\d+$/, '');
}
/**
 * The action period for a payout moving to `reason` (review 2026-12-15 Z2/Z3). A deadline belongs to the reason it was
 * given for: a reason that only waits (cash, a review) has none; the same reason keeps its deadline; any other reason
 * that ends starts a new one (fresh), and the creator is emailed again when it is theirs to act on. A deadline read
 * before a claim is never carried onto another reason, so a payout whose step was done is not cancelled under it.
 */
export function nextDue(p: { action_due_at?: number | null; hold_reason?: string | null }, reason: string, days: number, ends?: boolean): { due: number | null; fresh: boolean } {
  const key = reasonKey(reason);
  if (!(ends ?? (ACTION_REASONS.has(key) || ENDING_REASONS.has(key)))) return { due: null, fresh: false };
  if (p.action_due_at && reasonKey(p.hold_reason) === key) return { due: p.action_due_at, fresh: false };
  return { due: now() + Math.max(1, days) * 86400000, fresh: true };
}
const heldReason = (p: PayoutRow) => (p as PayoutRow & { hold_reason?: string | null }).hold_reason ?? null;

/** Tells the admins about a payout once per reason: a payout held or waiting on every run is not reported every run. */
async function alertOnce(env: Env, p: PayoutRow, reason: string, subject: string, lines: string[]): Promise<void> {
  const r = await env.DB.prepare('UPDATE payouts SET alerted_reason = ? WHERE id = ? AND COALESCE(alerted_reason, \'\') != ?').bind(reason, p.id, reason).run();
  if (r.meta.changes) await moneyAlertMail(env, subject, lines).catch(() => 0);
}

/** The account is still active and its payout country still open. An ended account is paid only through its final
 *  settlement (src/settlement.ts): a final withdrawal to the payout account locked when the settlement started. */
async function accountBlock(env: Env, s: Pick<Settings, 'payout_countries' | 'payout_alipay_enabled'>, userId: string, prof: PayoutProfile, p?: Pick<PayoutRow, 'final' | 'recipient_id'>): Promise<string | null> {
  const u = await env.DB.prepare('SELECT status FROM users WHERE id = ?').bind(userId).first<{ status: string | null }>();
  const settling = !!p?.final && !!(await env.DB.prepare("SELECT 1 FROM final_settlements WHERE user_id = ? AND status = 'open' AND recipient_id = ?").bind(userId, p.recipient_id).first());
  // a final withdrawal belongs to its settlement: once that is cancelled or closed it is not paid, even to an account
  // still active (risk review v1, P0-08: an admin cancelled the settlement and the £170 final withdrawal was funded)
  if (p?.final && !settling) return 'settlement_closed';
  if (!u || (u.status !== 'active' && !settling)) return 'account_restricted';
  if (prof.country && !payoutCountryOpen(s, prof.country, prof.currency)) return 'payout_country_closed';
  return null;
}

function prizePurposeMissing(s: Partial<Pick<Settings, 'wise_prize_purpose'>>): boolean {
  const pp = String(s.wise_prize_purpose || '').trim();
  return !pp || isRoyaltyOrServicePurpose(pp);
}

/**
 * Every check that must still hold the moment money is committed (audit R06, P0-02), for a transfer that already exists
 * at Wise but was never funded: a retry after a refused or lost funding, a webhook, an admin re-run. step() runs the same
 * checks before a transfer is created; this one runs before each later funding call, so a pause, a closed currency or
 * country, an expired tax form, a suspended account or a risk review stops the funding however it is reached. Returns
 * why it must wait, or null.
 */
async function fundBlock(env: Env, s: RunSettings, p: PayoutRow): Promise<string | null> {
  if (!s.payouts_enabled) return 'payouts_paused';
  const kind = payoutKindOf(p);
  if (kind === 'prize' && !s.jam_cash_prizes_enabled) return 'prize_payouts_off';
  if (kind === 'prize' && prizePurposeMissing(s)) return 'transfer_details_required';
  if (!currencyAllowed(s, p.target_currency)) return 'currency_closed';
  if (kind === 'prize' && String(p.target_currency || '').toUpperCase() === 'CNY') return 'currency_closed';
  const prof = await profileOf(env, p.user_id), e = eligible(env, prof, { final: !!p.final });
  if (!e.ok) return e.reason || 'payout_review_pending';
  if (prof!.wise_recipient_id !== p.recipient_id) return 'recipient_changed';
  if (withholdingChanged(prof!, p, s)) return 'withholding_changed';
  const block = await accountBlock(env, s, p.user_id, prof!, p);
  if (block) return block;
  // screened again right before the money is committed (src/sanctions.ts)
  const sx = await sanctionsHold(env, p.user_id);
  if (sx) return sx;
  const gate = await payoutGate(env, s, (await profileOf(env, p.user_id))!, now(), kind);
  if (gate) return gate.reason;
  const safe = await safetyGate(env, p.user_id);
  if (safe) return safe;
  if (await withdrawalsPaused(env, s, p.user_id)) return 'risk_review';
  const [poolBal, globalBal] = await Promise.all([balanceOf(env, p.user_id, now(), kind), balanceOf(env, p.user_id)]);
  const reserve = kind === 'prize' ? 0 : (await newCreatorReserve(env, s, p.user_id)).reserve;
  if (poolBal.total < 0 || poolBal.cleared < reserve || globalBal.total < 0 || globalBal.cleared < reserve) return 'earnings_reduced';
  if (await overAlipayYear(env, p)) return 'alipay_year_limit';
  return null;
}
/** Whether funding this CNY payout now would take its Alipay payee past the yearly cap: checked again right before the
 *  money is committed (review 2026-12-15), because another withdrawal to the same payee may have gone out since the quote. */
async function overAlipayYear(env: Env, p: PayoutRow, target = p.target_estimate): Promise<boolean> {
  if (String(p.target_currency).toUpperCase() !== 'CNY') return false;
  return (await alipayYearFen(env, p.recipient_id, now(), p.id)) + (target || 0) > ALIPAY_YEAR_FEN;
}
const ALIPAY_YEAR_NOTE = 'Stopped before sending: for Alipay you can receive at most 300,000 CNY a year from us, and this withdrawal would go past it. Ask for a smaller withdrawal.';

/** The withholding the creator's tax status calls for now differs from the one worked out at the request (external
 *  review 2026-12-13: a W-9 TIN that stopped matching after the authorisation was still funded with nothing withheld). */
function withholdingChanged(prof: PayoutProfile, p: PayoutRow, s: Partial<Pick<Settings, 'backup_withholding_percent'>>): boolean {
  return withholdingFor(prof, p.amount_pence, s.backup_withholding_percent != null ? { backup_withholding_percent: s.backup_withholding_percent } : undefined, payoutKindOf(p)) !== (p.withholding_pence || 0);
}
/**
 * Checks whether an unfunded Wise transfer would deliver less than the creator authorised. On an unfunded sourceAmount
 * quote, Wise's POST /v1/transfers provisionally computes targetValue using BANK_TRANSFER's higher fee until BALANCE
 * payment funds it; reading the quote's BALANCE paymentOption via getQuote checks Wise's live delivery amount (Wise
 * sandbox verified: Wise live-reprices GET /v3/profiles/{id}/quotes/{id} both for natively-FLOATING corridors like TRY
 * and for FIXED quotes that degraded to FLOATING after rateExpirationTime).
  *
 * Answers 'below' when the transfer would deliver less than was authorised: it is cancelled at Wise and the withdrawal
 * ends. Answers 'expired' when it still delivers the authorised amount but its quote can no longer be relied on
 * (EXPIRED/CANCELLED, a cross-currency FIXED rate past rateExpirationTime, or a natively-FLOATING corridor quote more
 * than 12h past its expiry; owner, #657): it is not funded, and a withdrawal that was only waiting (for the platform's
 * cash, a check) is quoted again and goes on (review 2026-12-19 A2) instead of ending as "below authorised".
 * 'unreadable': Wise answered the quote read with an error. Not evidence of anything: the transfer stays unfunded and the
 * read is repeated on the next run (never a cancel on tr.targetValue, which Wise prices on BANK_TRANSFER, eb6efe21).
 * Falls back to tr.targetValue only when getQuote is absent (mockWise) or the payout has no quote id.
 */
async function transferBelowAuthorized(api: WiseApi, p: PayoutRow, tr: WiseTransfer): Promise<'below' | 'expired' | 'unreadable' | false> {
  const min = p.min_receipt || 0;
  if (min <= 0) return false;
  if (api.getQuote && p.quote_id) {
    const q = await api.getQuote(p.quote_id).catch((err) => { if (err instanceof WiseUnknown) throw err; console.warn('payout quote read failed', p.id, (err as Error)?.message); return null; });
    if (!q) return 'unreadable';
    if (q.targetAmount < min) return 'below';
    const st = q.status ? q.status.toUpperCase() : '';
    if (st === 'EXPIRED' || st === 'CANCELLED') return 'expired';
    const cross = String(q.sourceCurrency || CURRENCY).toUpperCase() !== String(q.targetCurrency || p.target_currency || CURRENCY).toUpperCase();
    if (cross) {
      const rt = q.rateType ? q.rateType.toUpperCase() : '';
      if (rt !== 'FLOATING' && q.rateExpiresAt != null && Number.isFinite(q.rateExpiresAt) && q.rateExpiresAt <= now()) return 'expired';
      const ref = p.quote_expires_at || p.authorized_at || 0;
      if (rt === 'FLOATING' && ref > 0 && now() > ref + 12 * 3600000) return 'expired';
    }
    return false;
  }
  return tr.targetValue != null && tr.targetValue < min ? 'below' : false;
}

/** An unfunded transfer whose quote expired, cancelled at Wise (confirmed): the withdrawal keeps its reservation and goes
 *  back to 'authorized' with a fresh customerTransactionId and no quote, so the next run quotes it again under the usual
 *  rule (a new quote below what the creator authorised waits for them in 'reauth') and creates a new transfer. */
async function requote(env: Env, p: PayoutRow): Promise<string> {
  const r = await env.DB.prepare(`UPDATE payouts SET status = 'authorized', wise_transfer_id = NULL, wise_status = NULL, customer_transaction_id = ?1, quote_expires_at = 0, hold_reason = NULL, action_due_at = NULL, updated_at = ?2
      WHERE id = ?3 AND status IN ('funding', 'unknown', 'held') AND wise_transfer_id = ?4 AND funded_at IS NULL`).bind(crypto.randomUUID(), now(), p.id, p.wise_transfer_id).run();
  return r.meta.changes ? 'requoted' : 'raced';
}
/** The quote of an unfunded transfer could not be read: it stays unfunded, the admins are told once, and the next run
 *  reads it again (a transfer Wise leaves unfunded is cancelled by Wise after 14 days, which the follow-up returns). */
async function quoteUnreadable(env: Env, p: PayoutRow): Promise<string> {
  await setStatus(env, p.id, ['funding', 'unknown'], { status: 'funding', hold_reason: 'prefund:quote_unreadable' });
  await alertOnce(env, p, 'quote_unreadable', 'a withdrawal waits: its Wise quote could not be read', [`Withdrawal ${p.id} (Wise transfer ${p.wise_transfer_id}): reading quote ${p.quote_id} back from Wise failed, so what it delivers cannot be checked against what the creator authorised.`,
    'It is not funded and the read is repeated each run. Check the quote in Wise, or cancel the withdrawal in Admin, Payouts.']);
  return 'quote_unreadable';
}

const TAX_CHANGED_NOTE = 'Stopped before sending: your tax details changed, so the amount withheld is different. Ask for a new withdrawal.';
const BELOW_AUTHORIZED_NOTE = 'Stopped before sending: the amount you would receive fell below the amount you authorised. Ask for a new withdrawal.';
const QUOTE_EXPIRED_NOTE = 'Stopped before sending: the exchange rate quoted for this withdrawal expired before it could be sent. Ask for a new withdrawal.';

async function step(env: Env, s: RunSettings, api: WiseApi, p: PayoutRow, _fifo: boolean): Promise<string> {
  // Something already happened (or may have happened) at Wise: look it up before anything else is decided. A payout in
  // 'funding' without a transfer id is one whose create call was made by a run that stopped before saving the id.
  if (p.wise_transfer_id || p.status === 'unknown' || p.status === 'funding') return follow(env, api, p, s);
  // a lower quote the creator did not confirm in its action period (audit R12): cancelled, the amount returned once
  if (p.status === 'reauth' && p.action_due_at && p.action_due_at < now())
    return (await restore(env, p, 'canceled', 'Cancelled: the new amount was not confirmed in time', { unfunded: true })) ? 'action_expired' : 'raced';
  if (p.status !== 'authorized' && p.status !== 'held') return 'skipped';
  if (!s.payouts_enabled) return 'paused';
  const kind = payoutKindOf(p);
  if (kind === 'prize' && !s.jam_cash_prizes_enabled) return hold(env, p, 'prize_payouts_off', s);
  // A step the creator had to take and did not is cancelled in hold(), once the checks below show that the reason its
  // deadline was given for still applies (review 2026-12-15 Z2): a step done late but before this run lets it go on.
  // A currency the owner closed after the withdrawal was authorised: nothing goes to Wise; the amount returns and the
  // creator is asked to choose another payout currency (re-verification, 09 AC6).
  if (!currencyAllowed(s, p.target_currency)) {
    if (!(await restore(env, p, 'canceled', 'Cancelled: payouts in this currency are no longer available', { unfunded: true }))) return 'raced';
    await payoutActionMail(env, p.user_id, 'currency_closed', { until: now() }).catch((e) => console.error('payout currency mail failed', e));
    return 'currency_closed';
  }
  if (kind === 'prize' && String(p.target_currency || '').toUpperCase() === 'CNY') {
    if (!(await restore(env, p, 'canceled', 'Cancelled: contest prizes cannot be paid to this payout route', { unfunded: true }))) return 'raced';
    return 'currency_closed';
  }
  // Before funding: the creator is still eligible, the recipient is still the one authorised, and later refunds or
  // disputes have not taken back what the reservation stands on.
  const prof = await profileOf(env, p.user_id), e = eligible(env, prof, { final: !!p.final });
  if (!e.ok || prof!.wise_recipient_id !== p.recipient_id) return hold(env, p, e.reason || 'recipient_changed', s);
  // the tax status changed since the request: nothing goes to Wise on the old withholding; the creator asks again
  if (withholdingChanged(prof!, p, s)) return (await restore(env, p, 'canceled', TAX_CHANGED_NOTE, { unfunded: true })) ? 'withholding_changed' : 'raced';
  if ((prof!.recipient_usable_at || 0) > now()) return hold(env, p, 'recipient_change_hold', s);
  // The account and the country are read again too (audit R06/E08): a country the owner closed after the authorisation
  // waits, and ends with the amount returned if it stays closed; an account an admin suspended waits for an admin, who
  // settles what it is owed by hand. Nothing is taken from the creator either way.
  const block = await accountBlock(env, s, p.user_id, prof!, p);
  if (block === 'settlement_closed') return (await restore(env, p, 'canceled', 'Cancelled: the final settlement it belonged to was closed', { unfunded: true })) ? 'settlement_closed' : 'raced';
  if (block) {
    if (block === 'account_restricted') await alertOnce(env, p, 'account_restricted', 'a withdrawal waits: the account is not active', [`Withdrawal ${p.id} (${gbp(p.amount_pence)}) by ${p.user_id} is paused because the account is no longer active. Settle it by hand or cancel it in Admin, Payouts.`]);
    return hold(env, p, block, s);
  }
  // US sanctions screening before the transfer is created (src/sanctions.ts): a match under review holds it, without a
  // deadline (nothing for the creator to do); the admins were told when the match was found
  const sx = await sanctionsHold(env, p.user_id);
  if (sx) {
    if (sx === 'sanctions_list_unavailable') await alertOnce(env, p, sx, 'a withdrawal waits: no current sanctions list', [`Withdrawal ${p.id} (${gbp(p.amount_pence)}) waits because no sanctions list is stored, or the creator could not be screened against it. Refresh it in Admin, Money, Sanctions.`]);
    return hold(env, p, sx, s);
  }
  const gate = await payoutGate(env, s, (await profileOf(env, p.user_id))!, now(), kind);
  if (gate) return hold(env, p, gate.reason, s);
  // account safety track (risk model §8.4): a likely takeover waits for the creator's answer; "not me" cancels
  const safe = await safetyGate(env, p.user_id);
  if (safe === 'safety_no') return (await restore(env, p, 'canceled', 'Cancelled: you told us recent changes to your account were not you', { unfunded: true })) ? 'safety_canceled' : 'raced';
  if (safe) return hold(env, p, 'safety_hold', s);
  // the creator risk model (design §8.1): at L3, or paused by a reviewer, withdrawals wait; evaluated now, not from the queue
  if (await withdrawalsPaused(env, s, p.user_id)) {
    await alertOnce(env, p, 'risk_review', 'a withdrawal waits for a risk review', [`Withdrawal ${p.id} (${gbp(p.amount_pence)}) by creator ${p.user_id} is paused: their risk case is at L3. Review the case in Admin, Risk.`]);
    return hold(env, p, 'risk_review', s);
  }
  if (await needsFirstReview(env, s, prof!, p)) return hold(env, p, 'first_payout_review', s);
  // Alipay's yearly cap for the payee, again now: another withdrawal to the same payee may have gone out since the quote
  if (await overAlipayYear(env, p)) return (await restore(env, p, 'canceled', ALIPAY_YEAR_NOTE, { unfunded: true })) ? 'alipay_year_limit' : 'raced';
  // v7.5 §6: refunds, disputes and prize holds/clawbacks since authorisation are rechecked before funding within the
  // withdrawal's own pool AND globally (so a held prize cannot drain royalties, a refunded sale cannot drain prizes,
  // and any post-payout clawback offset blocks both pools).
  const [poolBal, globalBal] = await Promise.all([balanceOf(env, p.user_id, now(), kind), balanceOf(env, p.user_id)]);
  const reserve = kind === 'prize' ? 0 : (await newCreatorReserve(env, s, p.user_id)).reserve;
  if (poolBal.total < 0 || poolBal.cleared < reserve || globalBal.total < 0 || globalBal.cleared < reserve) return (await restore(env, p, 'canceled', 'Stopped before sending: your cleared earnings went down (a refund, a dispute, or sales placed under review)', { unfunded: true })) ? 'canceled_refund' : 'raced';
  // A transfer Wise refused to create is asked again only hourly, not every run (F12); a new payout account from the
  // creator moves it on at once (the recipient check above).
  const held = String((p as PayoutRow & { hold_reason?: string | null }).hold_reason || '');
  if (p.status === 'held' && REFUSED_REASONS.has(held) && (p as PayoutRow & { updated_at?: number }).updated_at! > now() - 3600000) return 'refused_backoff';
  // A stored quote already below what the creator authorised (left by a run that stopped between two writes before R12
  // re-review) is never funded: it waits for the creator like a lower new quote.
  if ((p.min_receipt || 0) > 0 && p.target_estimate != null && p.target_estimate < (p.min_receipt || 0) && (p.quote_expires_at || 0) > now() + 60000) {
    const due = now() + Math.max(1, s.payout_action_days) * 86400000;
    if (await setStatus(env, p.id, [p.status], { status: 'reauth', hold_reason: 'quote_changed', action_due_at: due }, true))
      await payoutActionMail(env, p.user_id, 'quote_changed', { until: due }).catch((e) => console.error('payout action mail failed', e));
    return 'reauth';
  }
  // An expired quote is refreshed; when the new one gives less than the creator authorised, it waits for them again.
  let quoteId = p.quote_id!, debit = p.source_debit_pence || 0;
  if ((p.quote_expires_at || 0) <= now() + 60000) {
    let q;
    try { q = await quoteFor(api, p.net_pence, p.target_currency, p.recipient_id); }
    catch (err) {
      // no usable balance option on this route now (W1): nothing is funded on other numbers; it waits and is tried again
      if (err instanceof WiseNoBalanceOption) {
        await alertOnce(env, p, 'route_unavailable', 'a withdrawal route is unavailable', [`Withdrawal ${p.id} (${p.target_currency}): Wise offers no usable balance payment on this route now (${(err as Error).message}).`,
          `It is tried again each run; if it is still unavailable after ${Math.max(1, s.payout_action_days)} days it is cancelled and the amount returns to the creator's available earnings.`]);
        return hold(env, p, 'route_unavailable', s);
      }
      throw err;
    }
    const quote = { quote_id: q.id, quote_expires_at: q.expiresAt, rate: q.rate, wise_fee_pence: q.fee, source_debit_pence: q.sourceAmount, target_estimate: q.targetAmount };
    // the limits checked at the request hold for the refreshed quote too (risk review v1, P0-07; audit A-11)
    const lim = quoteLimit(s as Partial<Pick<Settings, 'payout_fee_cap_percent'>>, p, q);
    if (lim) return (await restore(env, p, 'canceled', lim === 'route_cost' ? ROUTE_COST_NOTE : 'Stopped before sending: for Alipay one withdrawal can be at most 50,000 CNY at today\'s rate. Ask for a smaller withdrawal.', { unfunded: true })) ? lim : 'raced';
    if (await overAlipayYear(env, p, q.targetAmount)) return (await restore(env, p, 'canceled', ALIPAY_YEAR_NOTE, { unfunded: true })) ? 'alipay_year_limit' : 'raced';
    if (q.targetAmount < (p.min_receipt || 0)) {
      // the creator would receive less than they authorised: it waits for them to confirm the new amount, with the action
      // period and an email (audit R12), and ends with the amount returned if they do not; nothing is at Wise yet. The new
      // quote and the wait are one write (R12 re-review): a run that stops in between can never leave the lower quote on
      // an authorised payout for the next run to fund.
      const due = now() + Math.max(1, s.payout_action_days) * 86400000;
      if (await setStatus(env, p.id, [p.status], { ...quote, status: 'reauth', hold_reason: 'quote_changed', action_due_at: due }, true))
        await payoutActionMail(env, p.user_id, 'quote_changed', { until: due }).catch((e) => console.error('payout action mail failed', e));
      return 'reauth';
    }
    if (!(await setStatus(env, p.id, [p.status], quote, true))) return 'raced';
    quoteId = q.id; debit = q.sourceAmount; p = { ...p, quote_id: q.id, source_debit_pence: q.sourceAmount, target_estimate: q.targetAmount };
  }
  // Cash: Horylo's GBP balance, less the owner-approved reserve floor and what other withdrawals being funded have
  // claimed but Wise has not debited yet. Without an approved floor nothing is funded.
  if (!s.payout_reserve_floor_set) { await hold(env, p, 'reserve_floor_unset', s); return 'reserve_floor_unset'; }
  const claimed = await claimedCash(env, p.id);
  const floor = Math.max(0, s.payout_reserve_floor_cents) + await disputeExposure(env, s);
  if ((await api.gbpBalance()) - floor - claimed < debit) { await hold(env, p, 'insufficient_cash', s); return 'insufficient_cash'; }
  // Contest prizes require an explicitly configured, Wise-confirmed non-royalty/non-service purpose before any Wise call.
  const prizePurpose = kind === 'prize' ? String(s.wise_prize_purpose || '').trim() : undefined;
  if (kind === 'prize' && prizePurposeMissing(s)) {
    await alertOnce(env, p, 'transfer_details_required', 'a contest prize withdrawal needs a confirmed Wise transfer purpose', [
      `Withdrawal ${p.id} (${p.target_currency}) waits: wise_prize_purpose is not set to a Wise-confirmed contest prize purpose (royalties/services are never reused for prizes).`,
      `If nothing changes it is cancelled after ${Math.max(1, s.payout_action_days)} days and the amount returns to the creator's available earnings.`,
    ]);
    return hold(env, p, 'transfer_details_required', s);
  }
  // Wise: always call the transfer requirements before creating a transfer (W3). The reference already fits the
  // strictest route; a route that needs details HearthCade cannot fill on its own (a transfer purpose, a source of funds)
  // waits with a clear reason instead of being refused by Wise. No answer: tried again on the next run.
  let need;
  try { need = await transferDetails(api, { recipientId: p.recipient_id, quoteId, reference: TRANSFER_REFERENCE, payoutKind: kind, prizePurpose }); }
  catch (err) { if (err instanceof WiseUnknown) return 'requirements_unknown'; throw err; }
  if (need.missing.length || (need.referenceMax != null && need.referenceMax < TRANSFER_REFERENCE.length)) {
    console.warn('payout route needs transfer details', p.id, need.missing.join(','), need.referenceMax);
    await alertOnce(env, p, 'transfer_details_required', 'a withdrawal needs transfer details', [`Withdrawal ${p.id} (${p.target_currency}) waits: Wise asks for ${need.missing.join(', ') || 'a shorter reference'}, and none of the values it offers is on the platform's accepted list.`,
      `If nothing changes it is cancelled after ${Math.max(1, s.payout_action_days)} days and the amount returns to the creator's available earnings.`]);
    return hold(env, p, 'transfer_details_required', s);
  }
  const details = need.details;
  // Claimed with a guarded status change (still the status we read, nothing at Wise yet): if it changed meanwhile (the
  // creator cancelled, another run took it) nothing is sent. The transfer is created with the customerTransactionId fixed
  // at authorisation, and its id is saved before it is funded (v7.5 §7 steps 3 and 4).
  // the details declared to Wise (a transfer purpose, a source of funds) are kept on the payout for audit (N2)
  if (!(await setStatus(env, p.id, [p.status], { status: 'funding', hold_reason: null, action_due_at: null, attempts: p.attempts + 1, transfer_details: Object.keys(details).length ? JSON.stringify(details) : null }, true))) return 'raced';
  let tr;
  try { tr = await api.createTransfer({ recipientId: p.recipient_id, quoteId, customerTransactionId: p.customer_transaction_id!, reference: TRANSFER_REFERENCE, details, payoutKind: kind, prizePurpose }); }
  catch (err) {
    // Only Wise's own refusal (an answer with an error, code wise_error) proves no transfer was made; anything else may
    // have made one, so it is looked up by its customerTransactionId on the next run.
    if (err instanceof WiseUnknown || (err as AppError).code !== 'wise_error') { await setStatus(env, p.id, ['funding'], { status: 'unknown', hold_reason: 'create_unknown' }); return 'unknown'; }
    // refused before any transfer existed. About the payout account (Wise's code, message or field, for example
    // validation.failure.bankDetails.missing on field "account"): the creator corrects it within the action period.
    // Anything else: admins are told once, and it ends after the action period like an unusable route (F12).
    if (!(await setStatus(env, p.id, ['funding'], { status: 'authorized' }, true))) return 'raced';
    const e = err as AppError & { field?: string; detail?: string }, said = `${e.hint || ''} ${e.detail || ''} ${e.message || ''}`;
    const account = /recipient|account|bank/i.test(said) || /account/i.test(String(e.field || ''));
    if (!account) await alertOnce(env, p, 'transfer_refused', 'Wise refused to create a withdrawal\'s transfer', [`Withdrawal ${p.id} (${p.target_currency}): Wise answered ${String(e.hint || 'no code')}: ${String(e.detail || e.message || '').slice(0, 200)}.`,
      `It is asked again hourly; if nothing changes it is cancelled after ${Math.max(1, s.payout_action_days)} days and the amount returns to the creator's available earnings.`]);
    return hold(env, { ...p, status: 'authorized' }, account ? 'recipient_invalid' : 'transfer_refused', s);
  }
  // The transfer id is saved first; if that write does not go through, nothing is funded now: the next run finds the
  // transfer from its customerTransactionId and carries on from Wise's own record.
  if (!(await saveTransfer(env, p.id, tr))) return 'raced';
  // What Wise's transfer delivers, not the quote (risk review v1, P0-07: EUR 117 authorised, the transfer said 112, and
  // its first funding went ahead): below what the creator authorised, it is cancelled at Wise and the amount returned.
  let isBelow: 'below' | 'expired' | 'unreadable' | false = false;
  try { isBelow = await transferBelowAuthorized(api, p, tr); }
  catch (err) { if (err instanceof WiseUnknown) return 'unknown'; throw err; }
  if (isBelow === 'unreadable') return quoteUnreadable(env, { ...p, wise_transfer_id: tr.id, status: 'funding' });
  if (isBelow) {
    const c = await api.cancelTransfer(tr.id).catch((err) => { if (err instanceof WiseUnknown) return null; throw err; });
    // a quote reported expired on a transfer made a moment ago is not quoted again here (that could repeat every run):
    // it ends, with a note that says why (review 2026-12-19 A2)
    if (c?.status === WISE_CANCELLED) return (await restore(env, { ...p, wise_transfer_id: tr.id }, 'canceled', isBelow === 'expired' ? QUOTE_EXPIRED_NOTE : BELOW_AUTHORIZED_NOTE)) ? (isBelow === 'expired' ? 'quote_expired' : 'below_authorized') : 'raced';
    await setStatus(env, p.id, ['funding'], { status: 'funding', hold_reason: isBelow === 'expired' ? 'prefund:quote_expired' : 'prefund:below_authorized' });
    return 'cancel_pending';
  }
  return fund(env, api, { ...p, wise_transfer_id: tr.id, status: 'funding', source_debit_pence: debit }, s);
}

/** Pauses a withdrawal. A reason that needs someone to act starts the action period once and tells the creator. */
async function hold(env: Env, p: PayoutRow, reason: string, s: Pick<Settings, 'payout_action_days'>): Promise<string> {
  // A deadline belongs to the reasons that end (someone has to act, or the route cannot be used); a payout that moves on
  // to a reason that only waits (cash, a first-payout review) loses it, so it is never cancelled for a step nobody was
  // asked to take (re-verification F1). A new reason that ends gets its own deadline and email (review 2026-12-15 Z3).
  const { due, fresh } = nextDue({ action_due_at: p.action_due_at, hold_reason: heldReason(p) }, reason, s.payout_action_days);
  // only a payout that has nothing at Wise is held; one being funded is never moved back
  if (p.status !== 'authorized' && p.status !== 'held') return 'raced';
  // the same reason is still there after its deadline: the unfunded attempt is cancelled and its amount returned once
  if (due && !fresh && due < now()) {
    const why = ENDING_REASONS.has(reasonKey(reason)) ? 'Cancelled: this payout route could not be used in time' : 'Cancelled: the required step was not completed in time';
    return (await restore(env, p, 'canceled', why, { unfunded: true })) ? 'action_expired' : 'raced';
  }
  if (!(await setStatus(env, p.id, [p.status], { status: 'held', hold_reason: reason, action_due_at: due }, true))) return 'raced';
  if (ACTION_REASONS.has(reason) && fresh) await payoutActionMail(env, p.user_id, reason, { until: due! }).catch((e) => console.error('payout action mail failed', e));
  return 'held';
}

/** Funds a created transfer from the GBP balance, exactly once. */
async function fund(env: Env, api: WiseApi, p: PayoutRow, s: RunSettings): Promise<string> {
  const stop = await fundGate(env, api, p, s);
  if (stop) return stop;
  let r;
  try { r = await api.fund(p.wise_transfer_id!); }
  catch (err) {
    if (err instanceof WiseUnknown) { await setStatus(env, p.id, ['funding', 'unknown'], { status: 'unknown', hold_reason: 'fund_unknown' }); return 'unknown'; }
    // Refused (transfer.invalid-state, "already funded", anything else): most often an earlier funding whose answer was
    // lost did go through. Never treated as a failure, never funded again here and never given back to the balance: the
    // transfer's own state at Wise decides.
    const why = String((err as AppError).hint || (err as Error).message).slice(0, 80);
    console.warn('payout funding refused, looking the transfer up', p.id, why);
    // A refusal that is not about an earlier payment (for example 403 forbidden on the profile) will not go away on the
    // next run: admins are told once, the action period starts, and the funding call is not repeated for an hour (F3).
    // The transfer's own state is still read first on every run, so a funding that did go through is never missed.
    if (!/invalid-state|payment\.exists|already/i.test(why)) {
      await alertOnce(env, p, 'fund_refused', 'Wise refused to fund a withdrawal', [`Withdrawal ${p.id} (Wise transfer ${p.wise_transfer_id}): the funding call was refused: ${why}.`,
        `It is tried again hourly; if it is still refused after ${Math.max(1, s.payout_action_days)} days the transfer is cancelled and the amount returns to the creator's available earnings. Check the Wise profile (permissions, verification, Business Payment Approvals).`]);
      await setStatus(env, p.id, ['funding', 'unknown'], { status: 'funding', hold_reason: `fund_refused:${now()}`, action_due_at: nextDue({ action_due_at: p.action_due_at, hold_reason: heldReason(p) }, 'fund_refused', s.payout_action_days, true).due });
      return 'fund_refused';
    }
    return follow(env, api, { ...p, status: p.status === 'unknown' ? 'unknown' : 'funding' }, s, { noFund: String((err as AppError).hint || (err as Error).message).slice(0, 80) });
  }
  if (r.status === 'CREATED') {
    // A payment exists and Wise is processing it: not a refusal (2026-12-12 review, W2). It stays in funding, is never
    // funded again and never given back; the transfer's own state (followed by the next run or a webhook) decides.
    // A deadline left by an earlier reason (a creator step before funding) ends here: a payment is in progress, and
    // the transfer is never cancelled under the old deadline (review 2026-12-19 A7)
    await setStatus(env, p.id, ['funding', 'unknown'], { status: 'funding', hold_reason: `fund_created:${now()}`, action_due_at: null });
    return 'fund_created';
  }
  if (r.status !== 'COMPLETED') {
    // transfer.invalid-state or payment.exists: already funded (an earlier call whose answer was lost), cancelled or being
    // processed. Wise: retrieve the latest transfer state and reconcile, never fund again (docs.wise.com, funding errors).
    // So the transfer's own state decides, as for a refused call.
    if (/invalid-state|payment\.exists|already/i.test(r.errorCode)) return follow(env, api, { ...p, status: p.status === 'unknown' ? 'unknown' : 'funding' }, s, { noFund: r.errorCode.slice(0, 80) });
    // Not funded. Short of cash: it is funded on a later run. Anything else (a security step on Horylo's Wise profile)
    // starts the action period; the transfer stays reserved until it is funded or Wise confirms it cancelled.
    // short of cash is stored as insufficient_cash, the reason the funding order and the wait alert look for (review
    // 2026-12-15); a cash wait has no deadline, whatever an earlier reason had (Z2)
    const cash = /insufficient/i.test(r.errorCode);
    const reason = cash ? 'insufficient_cash' : r.errorCode.slice(0, 80);
    const due = nextDue({ action_due_at: p.action_due_at, hold_reason: heldReason(p) }, reason, s.payout_action_days, !cash).due;
    await setStatus(env, p.id, ['funding', 'unknown'], { status: 'funding', hold_reason: reason, action_due_at: due });
    if (!cash) await alertOnce(env, p, 'fund_rejected', 'Wise did not fund a withdrawal', [`Withdrawal ${p.id} (Wise transfer ${p.wise_transfer_id}): the funding was answered REJECTED (${r.errorCode.slice(0, 80)}).`,
      `It is tried again; if it is still not funded after ${Math.max(1, s.payout_action_days)} days the transfer is cancelled and the amount returns to the creator's available earnings. Check the Wise profile (security steps, Business Payment Approvals).`]);
    return cash ? 'insufficient_cash' : 'fund_rejected';
  }
  return funded(env, p, api);
}

/** Snapshots the GBP/USD rate onto payouts.gbp_usd_rate for IRS 1099/1042-S reporting (best-effort, never blocks funding). */
async function captureGbpUsdRate(env: Env, p: PayoutRow & { rate?: number | null; gbp_usd_rate?: string | null }, api?: WiseApi): Promise<void> {
  if (p.gbp_usd_rate) return;
  let usdRate: number | null = String(p.target_currency || '').toUpperCase() === 'USD' && p.rate && Number.isFinite(p.rate) && p.rate > 0 ? p.rate : null;
  if (usdRate == null && api?.quote) {
    const q = await api.quote({ target: 'USD', sourcePence: Math.max(10000, p.net_pence || 10000) }).catch(() => null);
    if (q && Number.isFinite(q.rate) && q.rate > 0) usdRate = q.rate;
  }
  if (usdRate == null) return;
  try {
    await env.DB.prepare('UPDATE payouts SET gbp_usd_rate = ? WHERE id = ? AND gbp_usd_rate IS NULL').bind(String(usdRate), p.id).run();
  } catch (e) {
    if (!/no such column/i.test(String((e as Error)?.message))) throw e;
  }
}

async function funded(env: Env, p: PayoutRow & { rate?: number | null; gbp_usd_rate?: string | null }, api?: WiseApi): Promise<string> {
  const t = now();
  // the funded mark and its journal entry are one write (audit R11): a run that stops between them can no longer leave a
  // funded payout without its books. The entry is guarded on this very mark, and keyed, so a replay adds nothing.
  const [upd] = await env.DB.batch([
    env.DB.prepare("UPDATE payouts SET status = 'funding', funded_at = ?1, hold_reason = NULL, action_due_at = NULL, updated_at = ?1 WHERE id = ?2 AND status IN ('funding', 'unknown')").bind(t, p.id),
    ...fundedJournal(env, p, t, { sql: 'EXISTS (SELECT 1 FROM payouts WHERE id = ? AND funded_at = ?)', args: [p.id, t] }),
  ]);
  if (upd.meta.changes) await captureGbpUsdRate(env, p, api);
  return upd.meta.changes ? 'funded' : 'raced';
}

function fundedJournal(env: Env, p: PayoutRow, at: number, guard?: { sql: string; args: unknown[] }) {
  const fee = Math.max(0, (p.source_debit_pence || p.net_pence) - p.net_pence);
  return journal(env, p.id, 'payout_funded', [['payout_payable', p.net_pence], ['provider_expense', fee], ['wise_cash', -(p.net_pence + fee)]], { evidence: `wise transfer ${p.wise_transfer_id}`, at, guard });
}

/** A payout marked funded before the mark and its entry were one write may lack the entry: only the entry is added. */
async function repairFunded(env: Env, p: PayoutRow): Promise<void> {
  if (!p.funded_at || await env.DB.prepare("SELECT 1 FROM finance_journal WHERE entry = ? LIMIT 1").bind(`${p.id}:payout_funded`).first()) return;
  await env.DB.batch(fundedJournal(env, p, p.funded_at));
}

/** Follows a payout that has (or may have) a Wise transfer, from Wise's own record. */
async function follow(env: Env, api: WiseApi, p: PayoutRow, s: RunSettings, o: { noFund?: string } = {}): Promise<string> {
  if (!p.wise_transfer_id) {
    // The create call was made but its transfer id was never saved (no answer, or the run stopped). Wise is asked what
    // it actually has for this customerTransactionId first; only when it has nothing is the create call repeated with
    // the same id, which Wise treats as the same request.
    let tr;
    try { tr = await api.findTransfer({ customerTransactionId: p.customer_transaction_id!, quoteId: p.quote_id, since: p.authorized_at || p.requested_at || now() - 30 * 86400000 }); }
    catch (err) { if (err instanceof WiseUnknown) return 'unknown'; throw err; }
    if (!tr) {
      const kind = payoutKindOf(p), prizePurpose = kind === 'prize' ? String(s.wise_prize_purpose || '').trim() : undefined;
      if (kind === 'prize' && (!s.jam_cash_prizes_enabled || prizePurposeMissing(s))) {
        await setStatus(env, p.id, ['unknown', 'funding'], { status: 'funding', hold_reason: !s.jam_cash_prizes_enabled ? 'prefund:prize_payouts_off' : 'prefund:transfer_details_required' });
        return 'prefund_hold';
      }
      try {
        const need = await transferDetails(api, { recipientId: p.recipient_id, quoteId: p.quote_id!, reference: TRANSFER_REFERENCE, payoutKind: kind, prizePurpose });
        if (need.missing.length) {
          await setStatus(env, p.id, ['unknown', 'funding'], { status: 'funding', hold_reason: 'prefund:transfer_details_required' });
          return 'prefund_hold';
        }
        tr = await api.createTransfer({ recipientId: p.recipient_id, quoteId: p.quote_id!, customerTransactionId: p.customer_transaction_id!, reference: TRANSFER_REFERENCE, details: need.details, payoutKind: kind, prizePurpose });
      }
      catch (err) {
        if (err instanceof WiseUnknown || (err as AppError).code !== 'wise_error') return 'unknown';
        // Wise has no transfer for it and refused to make one (the quote expired): conclusively unfunded, quoted again
        if (!(await setStatus(env, p.id, ['unknown', 'funding'], { status: 'authorized', hold_reason: null, quote_expires_at: 0 }, true))) return 'raced';
        return 'requeued';
      }
    }
    if (!(await saveTransfer(env, p.id, tr))) return 'raced';
    p = { ...p, wise_transfer_id: tr.id, status: 'funding' };
  }
  await repairFunded(env, p);
  let tr;
  try { tr = await api.getTransfer(p.wise_transfer_id!); } catch (err) { if (err instanceof WiseUnknown) return 'unknown'; throw err; }
  await setStatus(env, p.id, [p.status], { wise_status: tr.status });
  if (tr.status === 'incoming_payment_waiting') {
    if (p.funded_at) return 'waiting';
    // the action period ran out on an unfunded transfer: cancel it at Wise, and return the amount once Wise confirms.
    // Only while the reason it was given for still applies (review 2026-12-15 Z2): a cash wait never ends, and a check
    // the creator has since completed (or one that became another reason) does not cancel it under the old deadline.
    if (p.action_due_at && p.action_due_at < now()) {
      const was = heldReason(p), key = reasonKey(was);
      // a funding Wise accepted (CREATED) or whose answer was lost may be a payment in progress: never cancelled under
      // a deadline it inherited (review 2026-12-19 A7)
      const still = CASH_REASONS.has(key) || key === 'fund_created' || key === 'fund_unknown' ? false : String(was || '').startsWith('prefund:') && key !== 'below_authorized' ? (await fundBlock(env, s, p)) === key : true;
      if (still) {
        const c = await api.cancelTransfer(p.wise_transfer_id!).catch((err) => { if (err instanceof WiseUnknown) return null; throw err; });
        if (c?.status === WISE_CANCELLED) { await restore(env, p, 'canceled', 'Cancelled: the required step was not completed in time'); return 'action_expired'; }
        return 'cancel_pending';
      }
      await setStatus(env, p.id, ['funding', 'unknown'], { action_due_at: null });
      p = { ...p, action_due_at: null };
    }
    // Wise refused the funding but the transfer still waits: kept as it is for the next run (never funded twice in a
    // row, never given back); a security step or a lack of cash shows as the hold reason
    if (o.noFund) { await setStatus(env, p.id, ['funding', 'unknown'], { status: 'funding', hold_reason: o.noFund, action_due_at: null }); return 'fund_refused'; }
    // A funding Wise answered CREATED is being processed: not funded again while it settles. After a day without a change
    // the call is repeated, which Wise answers with payment.exists if that payment still stands (never a second debit).
    const created = /^fund_created:(\d+)$/.exec(String((p as PayoutRow & { hold_reason?: string | null }).hold_reason || ''));
    if (created && Number(created[1]) > now() - 86400000) return 'fund_pending';
    // a funding Wise refused outright is asked again only hourly (F3)
    const refused = /^fund_refused:(\d+)$/.exec(String((p as PayoutRow & { hold_reason?: string | null }).hold_reason || ''));
    if (refused && Number(refused[1]) > now() - 3600000) return 'fund_backoff';
    // Not funded yet, so the checks are made again before money is committed (audit R06/E09): a pause, a closed route,
    // an expired tax form or a risk review that came after the transfer was created stops this funding. The transfer
    // stays unfunded at Wise; a reason someone must act on starts the action period, after which it is cancelled at Wise
    // and the amount returned (above). Following, refunds and returns go on whatever the reason.
    // What Wise's own transfer would deliver now, not the quote stored here (external review 2026-12-13): a transfer
    // that waited for cash past its rate guarantee can deliver less (EUR 117 authorised, 112 at Wise) and is never funded
    // below what the creator authorised.
    let isBelow: 'below' | 'expired' | 'unreadable' | false = false;
    try { isBelow = await transferBelowAuthorized(api, p, tr); }
    catch (err) { if (err instanceof WiseUnknown) return 'unknown'; throw err; }
    if (isBelow === 'unreadable') return quoteUnreadable(env, p);
    const below = isBelow === 'below' ? 'below_authorized' : null;
    const block = below || await fundBlock(env, s, p);
    // A quote that expired while the transfer waited (for the platform's cash, a check): the transfer is not funded on
    // it, but the withdrawal is not ended either. Once Wise confirms the cancel it is quoted again and goes on (review
    // 2026-12-19 A2); any other block keeps its own handling below.
    if (!block && isBelow === 'expired') {
      // A funding already sent (Wise answered CREATED, or the answer was lost) may be a payment in progress: cancelling
      // it and quoting a new transfer could pay twice, since requote forgets this transfer. It is left as it is, not
      // funded again on the expired quote, and an admin is told once (review #678 item 3).
      const hr = String((p as PayoutRow & { hold_reason?: string | null }).hold_reason || '');
      if (hr.startsWith('fund_created:') || hr === 'fund_unknown' || hr === 'cancel_fund_unknown') {
        await alertOnce(env, p, 'fund_sent_quote_expired', 'a withdrawal whose funding was sent has an expired quote', [
          `Withdrawal ${p.id} (${gbp(p.amount_pence)}, Wise transfer ${p.wise_transfer_id}) by ${p.user_id}: a funding call was sent (${hr.startsWith('fund_created:') ? `Wise answered CREATED on ${new Date(Number(hr.slice(13))).toISOString().slice(0, 16)} UTC` : 'its answer was lost'}) and the transfer's quote has since expired.`,
          'It is not cancelled, quoted again or funded again automatically, because a payment may be in progress. Check the transfer and the balance statement in Wise, then let it complete or cancel it in Admin, Payouts.']);
        return 'fund_pending';
      }
      const c = await api.cancelTransfer(p.wise_transfer_id!).catch((err) => { if (err instanceof WiseUnknown || (err as AppError)?.code === 'wise_error') return null; throw err; });
      if (c?.status === WISE_CANCELLED) return requote(env, p);
      await setStatus(env, p.id, ['funding', 'unknown', 'held'], { status: 'funding', hold_reason: 'prefund:quote_expired' });
      return 'cancel_pending';
    }
    // after the expired-quote check above, which tells the admins about such a transfer under its own reason (the two
    // alerts share one alerted_reason and would otherwise take turns every run)
    if (created) await alertOnce(env, p, 'fund_created_stale', 'a withdrawal has not been funded a day after Wise accepted the payment', [
      `Withdrawal ${p.id} (Wise transfer ${p.wise_transfer_id}): Wise answered the funding with CREATED on ${new Date(Number(created[1])).toISOString().slice(0, 16)} UTC and the transfer still waits for its payment.`,
      'The funding call is repeated each run (Wise answers payment.exists while that payment stands, never a second debit). Check the transfer in Wise.']);
    if (block) {
      // Earnings that no longer cover it (a refund, a dispute, an adjustment): stopped like step() stops one with no
      // transfer yet. The unfunded transfer is cancelled at Wise and the reservation returned once Wise confirms; until
      // then it stays held and the cancel is asked again on the next run (re-verification F15). A tax status that changed
      // since the request, and a transfer that would now deliver less than was authorised, end the same way.
      const stop = {
        earnings_reduced: ['Stopped before sending: your cleared earnings went down (a refund, a dispute, or sales placed under review)', 'canceled_refund'],
        withholding_changed: [TAX_CHANGED_NOTE, 'withholding_changed'],
        below_authorized: [BELOW_AUTHORIZED_NOTE, 'below_authorized'],
        settlement_closed: ['Cancelled: the final settlement it belonged to was closed', 'settlement_closed'],
        route_cost: [ROUTE_COST_NOTE, 'route_cost'],
        alipay_year_limit: [ALIPAY_YEAR_NOTE, 'alipay_year_limit'],
        safety_no: ['Cancelled: you told us recent changes to your account were not you', 'safety_canceled'],
      }[block as 'earnings_reduced'];
      if (stop) {
        const c = await api.cancelTransfer(p.wise_transfer_id!).catch((err) => { if (err instanceof WiseUnknown || (err as AppError)?.code === 'wise_error') return null; throw err; });
        if (c?.status === WISE_CANCELLED) return (await restore(env, p, 'canceled', stop[0])) ? stop[1] : 'raced';
        await setStatus(env, p.id, ['funding', 'unknown', 'held'], { status: 'funding', hold_reason: `prefund:${block}` });
        return 'cancel_pending';
      }
      const ends = ACTION_REASONS.has(block) || ENDING_REASONS.has(block) || block === 'currency_closed';
      // a hold with no end that only an admin can lift (a suspended account, a risk review) is told to the admins once
      // (re-verification F15, 08 PF3); the owner's own pause is not
      if (!ends && block !== 'payouts_paused') await alertOnce(env, p, `prefund:${block}`, 'a withdrawal waits before funding', [`Withdrawal ${p.id} (${gbp(p.amount_pence)}, Wise transfer ${p.wise_transfer_id}) by ${p.user_id} was not funded: ${block}.`,
        'The transfer stays unfunded at Wise. Lift the condition and the next run funds it, or cancel it in Admin, Payouts.']);
      const nd = nextDue({ action_due_at: p.action_due_at, hold_reason: heldReason(p) }, block, s.payout_action_days, ends);
      if (await setStatus(env, p.id, ['funding', 'unknown'], { status: 'funding', hold_reason: `prefund:${block}`, action_due_at: nd.due }) && nd.fresh && ACTION_REASONS.has(block))
        await payoutActionMail(env, p.user_id, block, { until: nd.due! }).catch((e) => console.error('payout action mail failed', e));
      return 'prefund_hold';
    }
    // not funded: safe to fund now (Wise refuses a second funding of the same transfer)
    return fund(env, api, { ...p, status: p.status === 'unknown' ? 'unknown' : 'funding' }, s);
  }
  if (!p.funded_at && tr.status !== WISE_CANCELLED) {
    const f = await funded(env, { ...p, status: 'funding' }, api);
    if (f !== 'funded') return f;
  }
  if (tr.status === WISE_SENT) {
    await setStatus(env, p.id, ['funding', 'unknown'], { status: 'sent', sent_at: now(), target_sent: tr.targetValue ?? null, next_check_at: now() + 3600000 });
    await captureGbpUsdRate(env, p, api);
    return 'sent';
  }
  if (WISE_FINAL_RETURNED.has(tr.status)) {
    // The money is back in the balance only now (W5). What came back is Wise's own figure from its transfers#refund event
    // (a SWIFT bounce-back can lose intermediary fees); the creator is given back what came back (the owner's decision).
    const back = await refundedPence(env, p.wise_transfer_id!);
    // Already booked. A refund amount Wise reports after the booking (the whole net was given back while it had not said,
    // or it reports a smaller figure later) corrects the return by the difference, once per figure (external review
    // 2026-12-13: a return booked at the full amount was never brought down to what actually came back).
    if (p.status === 'returned') { if (back != null) await correctReturn(env, p, back); await refreshHoldFree(env, p.user_id); return 'returned'; }
    // Wise sends transfers#state-change and transfers#refund together; when the state change is handled first the refund
    // amount is not stored yet. It is waited for up to an hour (the refund event follows the payout at once) before the
    // whole net amount is given back with an admin alert (2026-12-12 re-verification, N3).
    if (back == null) {
      const hr = String((p as PayoutRow & { hold_reason?: string | null }).hold_reason || ''), w = /^refund_wait:(\d+)$/.exec(hr);
      if (!w) {
        await env.DB.prepare("UPDATE payouts SET hold_reason = ?, next_check_at = ?, updated_at = ? WHERE id = ? AND status NOT IN ('returned', 'failed', 'canceled')").bind(`refund_wait:${now()}`, now() + 600000, now(), p.id).run();
        return 'refund_pending';
      }
      if (Number(w[1]) > now() - 3600000) return 'refund_pending';
    }
    // a transfer that was sent came back from the receiving bank; one cancelled before it was sent was refunded (F7)
    await restore(env, { ...p, funded_at: p.funded_at || now() }, 'returned', (p as PayoutRow & { sent_at?: number | null }).sent_at ? 'Returned by the receiving bank' : 'Cancelled before it was sent, and refunded', { returned: back });
    return 'returned';
  }
  if (tr.status === WISE_CANCELLED) {
    // An unfunded transfer cancelled: nothing left the balance. A funded one is on Wise's way back (bounced_back,
    // cancelled, then funds_refunded): it is booked only when the money is refunded, and followed until then.
    // A funding sent whose answer was lost (or that Wise answered CREATED) may have moved money before the cancel (audit
    // A-05): never booked as "nothing left the balance". When Wise reports the refund, the funding and the return are
    // booked with what came back; until then it waits and an admin is told.
    const hr = String((p as PayoutRow & { hold_reason?: string | null }).hold_reason || '');
    if (!p.funded_at && (hr === 'fund_unknown' || hr.startsWith('fund_created:') || hr === 'cancel_fund_unknown')) {
      const back = await refundedPence(env, p.wise_transfer_id!);
      if (back != null) {
        if ((await funded(env, { ...p, status: 'funding' }, api)) !== 'funded') return 'raced';
        const cur = (await env.DB.prepare('SELECT * FROM payouts WHERE id = ?').bind(p.id).first<PayoutRow>())!;
        await restore(env, cur, 'returned', 'Cancelled after it was funded, and refunded', { returned: back });
        return 'returned';
      }
      if (hr !== 'cancel_fund_unknown') await setStatus(env, p.id, ['funding', 'unknown'], { status: 'unknown', hold_reason: 'cancel_fund_unknown' });
      await alertOnce(env, p, 'cancel_fund_unknown', 'a cancelled withdrawal may have been funded', [`Withdrawal ${p.id} (Wise transfer ${p.wise_transfer_id}) was cancelled at Wise after a funding call whose answer was lost or still pending.`,
        'Nothing was given back to the creator yet. It is booked when Wise reports the refund (transfers#refund). Check the transfer and the balance statement in Wise.']);
      return 'cancel_pending';
    }
    if (!p.funded_at) { await restore(env, p, 'failed', 'Transfer cancelled'); return 'canceled'; }
    await env.DB.prepare('UPDATE payouts SET hold_reason = ?, next_check_at = ?, updated_at = ? WHERE id = ? AND status NOT IN (\'returned\', \'failed\', \'canceled\')').bind('returning', now() + 3600000, now(), p.id).run();
    return 'returning';
  }
  return 'processing';
}

/**
 * An admin correction to a creator's earnings (a returned payment Wise could not report, a goodwill credit, a
 * correction): one ledger row and one balanced journal entry, both keyed on the correction, with the admin and the
 * reason kept on it. A credit is available at once; a debit can take the balance below zero, as an offset.
 */
export async function adjustEarnings(env: Env, adminId: string, userId: string, amountPence: number, note: string, key: string): Promise<boolean> {
  const amount = Math.round(amountPence), why = String(note || '').trim().slice(0, 300);
  if (!Number.isFinite(amount) || amount === 0 || Math.abs(amount) > 10_000_000) throw new AppError(400, 'Enter a non-zero amount in pounds.', 'amount_nonzero');
  if (!why) throw new AppError(400, 'Add a note saying why.', 'note_required');
  // every adjustment carries the business key its form made (audit R11), so a resent or doubled request adds it once
  if (!/^[\w-]{1,40}$/.test(String(key || ''))) throw new AppError(400, 'This adjustment has no request key. Reload the page and try again.', 'key_required');
  if (!(await env.DB.prepare('SELECT 1 FROM users WHERE id = ?').bind(userId).first())) throw new AppError(404, 'No such creator.', 'not_found');
  const t = now(), ref = 'adj_' + String(key).replace(/[^\w-]/g, '').slice(0, 40);
  const [ins] = await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES (?1, 'adjustment', ?2, ?3, ?4, ?5, ?5, ?6, 'adjustment:' || ?3)")
      .bind(userId, amount, ref, `${why} (admin ${adminId})`.slice(0, 400), t, CURRENCY),
    ...journal(env, ref, 'adjustment', [['creator_payable', -amount], ['platform_adjustment', amount]], { evidence: `admin ${adminId}: ${why}`.slice(0, 400), at: t }),
  ]);
  if (ins.meta.changes) return true;
  // the same key again: a resend of the same adjustment adds nothing; a different creator or amount under that key is a
  // mistake, refused rather than silently dropped (R11 re-review)
  const had = await env.DB.prepare("SELECT user_id, amount_cents FROM creator_ledger WHERE event_key = 'adjustment:' || ?").bind(ref).first<{ user_id: string; amount_cents: number }>();
  if (had && (had.user_id !== userId || had.amount_cents !== amount)) throw new AppError(409, 'This request key was already used for a different adjustment. Reload the page and enter it again.', 'key_conflict');
  return false;
}

/**
 * An admin records review results on a creator's payout profile (v7.5 §3, §3.1, §7.1). Only references, results and
 * dates are kept: tax forms and identity documents stay with their providers, bank statements in the restricted store.
 * - recipient: 'approve' passes a name check sent to review (a clear variant of the legal name); 'reject' blocks it
 * - fallback_doc: the bank statement or confirmation was reviewed; with a matching name and Tier 2 passed, the fallback
 *   check is complete
 * - tier2: the document and selfie check ('required', 'approved', 'rejected') and the provider's reference
 * - tax: the provider's form id, signature date (a W-8 expires at the end of the third calendar year after it), treaty
 *   claim summary and TIN-match result
 * - first_payout: the sales behind the creator's first withdrawal (or the first to a fallback recipient) were reviewed
 */
export async function recordChecks(env: Env, adminId: string, userId: string, b: Record<string, any>, api?: WiseApi, seen?: SeenPayee | null): Promise<PayoutProfile> {
  const p = await profileOf(env, userId);
  if (!p) throw new AppError(404, 'This creator has no payout details.', 'not_found');
  const taxed = !!(b.tax && typeof b.tax === 'object');
  if (taxed && seen && !samePayee(p, seen)) throw new AppError(409, PAYEE_CHANGED, 'payee_changed');
  const t = now(), set: string[] = [], args: unknown[] = [];
  const put = (col: string, v: unknown) => { set.push(`${col} = ?`); args.push(v); };
  const noteText = String(b.note || '').trim().slice(0, 200);
  if (b.recipient === 'approve' || b.recipient === 'reject') {
    if (p.verification_status !== 'review') throw new AppError(409, 'This payout account is not waiting for review.', 'payout_state');
    // Wise pays a recipient whose check result needs acceptance only once it is accepted (F10): accepted at Wise first;
    // if Wise refuses, its answer goes back to the admin and nothing is approved
    const q = p as PayoutProfile & { recipient_accept_required?: number; recipient_accept_quote?: string | null };
    if (b.recipient === 'approve' && q.recipient_accept_required && p.wise_recipient_id) {
      await (api || wise(env)).acceptConfirmation(p.wise_recipient_id, q.recipient_accept_quote);
      put('recipient_accept_required', 0);
    }
    put('verification_status', b.recipient === 'approve' ? 'passed' : 'blocked');
    if (b.recipient === 'approve' && (p.name_check_status === 'mismatch' || p.name_check_status === 'uncertain')) {
      put('name_check_status', 'matched');
      put('name_check_note', noteText ? `Approved by ${adminId}: ${noteText}` : `Approved by ${adminId}`);
    } else if (b.recipient === 'reject' && p.name_check_status) {
      put('name_check_status', null);
      put('name_check_note', null);
    }
  }
  const isFixture = p.eligibility_source === 'fixture' && fixturesAllowed(env);
  let tier2 = p.tier2_status;
  if (b.tier2 && typeof b.tier2 === 'object') {
    if (!['required', 'approved', 'rejected', 'none'].includes(b.tier2.status)) throw bad('tier2.status is required, approved, rejected or none.');
    if (b.tier2.status === 'approved' && !isFixture) {
      throw new AppError(409, 'Identity can only be approved by a passed identity check.', 'identity_check_required');
    }
    tier2 = b.tier2.status;
    put('tier2_status', tier2); put('tier2_ref', String(b.tier2.ref || '').slice(0, 120) || null); put('tier2_at', t);
    if (tier2 === 'rejected') {
      put('identity_status', 'rejected');
      if (p.eligibility === 'approved') put('eligibility', 'pending');
    }
  }
  if (b.fallback_doc === true) {
    if (p.verification_status !== 'fallback') throw new AppError(409, 'This payout account does not use the fallback check.', 'payout_state');
    if (!sameName(p.recipient_holder, p.legal_name)) throw new AppError(409, 'The account holder name does not match the legal payee name.', 'payout_name_mismatch');
    if (tier2 !== 'approved') throw new AppError(409, 'The fallback check needs the document and selfie check to pass first.', 'identity_check');
    // a check result that needs acceptance is accepted at Wise first, as for an approved review (audit R09/E11): the
    // platform's own fallback review never stands in for Wise's acceptance
    const q = p as PayoutProfile & { recipient_accept_required?: number; recipient_accept_quote?: string | null };
    if (q.recipient_accept_required && p.wise_recipient_id) {
      await (api || wise(env)).acceptConfirmation(p.wise_recipient_id, q.recipient_accept_quote);
      put('recipient_accept_required', 0);
    }
    put('fallback_doc_reviewed_at', t); put('fallback_doc_reviewed_by', adminId); put('verification_status', 'fallback_passed');
  }
  if (b.tax && typeof b.tax === 'object') {
    const x = b.tax;
    if (x.form_ref !== undefined) put('tax_form_ref', String(x.form_ref || '').slice(0, 120) || null);
    if (x.signed_on !== undefined) {
      const at = Date.parse(String(x.signed_on) + 'T00:00:00Z');
      if (!Number.isFinite(at) || at > t) throw bad('Enter the date the tax form was signed as YYYY-MM-DD.');
      put('tax_signed_at', at); put('tax_expires_at', p.tax_form === 'W-9' ? null : w8ExpiresAt(at));
    }
    if (x.treaty !== undefined) put('tax_treaty', String(x.treaty || '').slice(0, 200) || null);
    if (x.tin_match !== undefined) {
      if (!['unchecked', 'matched', 'mismatch', 'missing'].includes(x.tin_match)) throw bad('tin_match is unchecked, matched, mismatch or missing.');
      if (p.tax_form !== 'W-9' && x.tin_match !== 'unchecked') throw bad('TIN matching applies to W-9 forms.');
      put('tin_match', x.tin_match);
    }
  }
  if (b.first_payout === true) { put('first_payout_reviewed_at', t); put('first_payout_reviewed_by', adminId); }
  if (!set.length) throw bad('Nothing to record.');
  // a recipient decision applies only to the recipient that was reviewed (and accepted at Wise): if the creator linked
  // another account meanwhile, nothing is recorded and the admin looks again
  // The same goes for a fallback document review (R09 re-review): reviewed (and accepted at Wise) for account A, it is
  // never recorded on account B linked while the admin was looking.
  const decided = b.recipient === 'approve' || b.recipient === 'reject', docs = b.fallback_doc === true;
  // a tax form record applies only to the payee it was recorded for: if the creator changed their legal name, country
  // or tax form meanwhile, nothing is recorded and the admin looks again (review 2026-12-19 A3)
  const [upd] = await env.DB.batch([
    env.DB.prepare(`UPDATE payout_profiles SET ${set.join(', ')}, updated_at = ? WHERE user_id = ?${decided ? " AND wise_recipient_id IS ? AND verification_status = 'review'" : docs ? ' AND wise_recipient_id IS ?' : ''}${taxed ? ' AND legal_name IS ? AND country IS ? AND tax_form IS ?' : ''}`)
      .bind(...args, t, userId, ...(decided || docs ? [p.wise_recipient_id] : []), ...(taxed ? [p.legal_name, p.country, p.tax_form] : [])),
    ...(set.some((x) => x.startsWith('verification_status')) && p.wise_recipient_id ? [env.DB.prepare('UPDATE payout_recipients SET verification_status = (SELECT verification_status FROM payout_profiles WHERE user_id = ?1) WHERE id = ?2 AND user_id = ?1 AND EXISTS (SELECT 1 FROM payout_profiles WHERE user_id = ?1 AND wise_recipient_id = ?2 AND updated_at = ?3)').bind(userId, p.wise_recipient_id, t)] : []),
  ]);
  if (taxed && !upd.meta.changes && !(await env.DB.prepare('SELECT 1 FROM payout_profiles WHERE user_id = ? AND legal_name IS ? AND country IS ? AND tax_form IS ?').bind(userId, p.legal_name, p.country, p.tax_form).first()))
    throw new AppError(409, PAYEE_CHANGED, 'payee_changed');
  if ((decided || docs) && !upd.meta.changes) throw new AppError(409, 'This payout account is not waiting for review.', 'payout_state');
  if (decided) {
    const syncNote = noteText || (b.recipient === 'approve' ? 'Recipient name approved in Payouts' : 'Recipient blocked in Payouts; creator must link a matching account');
    await clearNameReviewHits(env, adminId, userId, syncNote);
  }
  console.log(JSON.stringify({ event: 'payout_checks', user: userId, by: adminId, keys: set.map((x) => x.split(' ')[0]), ...(noteText ? { note: noteText } : {}) }));
  return (await profileOf(env, userId))!;
}

/** The creator (or an admin with the bank's confirmation) confirms the money arrived. */
export async function confirmReceipt(env: Env, userId: string | null, payoutId: string): Promise<void> {
  const r = await env.DB.prepare(`UPDATE payouts SET status = 'delivered', delivered_at = ?1, updated_at = ?1 WHERE id = ?2 AND status = 'sent'${userId ? ' AND user_id = ?3' : ''}`).bind(now(), payoutId, ...(userId ? [userId] : [])).run();
  if (!r.meta.changes) throw new AppError(409, 'Only a sent withdrawal can be marked as received.', 'payout_state');
}

/** Extra facts a Wise event carries: its type and, for transfers#refund, what was refunded (major units, as Wise sends). */
export interface WiseEventInfo { type?: string | null; refundAmount?: number | null; refundCurrency?: string | null; failureCode?: string | null; failureDescription?: string | null }

/** Stores a Wise webhook delivery (deduplicated on its delivery id). False for a duplicate. Wise asks for an answer within
 *  5 seconds, so the webhook stores first and works afterwards (W6); a stored event is also picked up by the payout run. */
export async function storeWiseEvent(env: Env, deliveryId: string, transferId: string, state: string, info: WiseEventInfo = {}): Promise<boolean> {
  const { minorDecimals } = await import('./money');
  const cur = String(info.refundCurrency || '').toUpperCase() || null;
  const amount = info.refundAmount != null && Number.isFinite(Number(info.refundAmount)) ? Math.round(Number(info.refundAmount) * 10 ** minorDecimals(cur || '')) : null;
  const ins = await env.DB.prepare('INSERT OR IGNORE INTO wise_events (id, transfer_id, state, received_at, event_type, refund_amount, refund_currency, failure_code, failure_description) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(deliveryId, transferId, state, now(), info.type ? String(info.type).slice(0, 60) : null, amount, cur, info.failureCode ?? null, info.failureDescription ?? null).run();
  return !!ins.meta.changes;
}

/** Wise's transfers#payout-failure (F1): the reason (for example ACCOUNT_CLOSED) is kept on the payout and admins are
 *  told once. Not every payout failure changes the transfer's state, so the transfer is also followed as usual. */
export async function payoutFailure(env: Env, transferId: string, code: string | null, description: string | null): Promise<void> {
  const p = await env.DB.prepare('SELECT * FROM payouts WHERE wise_transfer_id = ?').bind(transferId).first<PayoutRow>();
  if (!p) return;
  const text = [code, description].filter(Boolean).join(': ').slice(0, 300) || 'no reason given';
  await env.DB.prepare('UPDATE payouts SET wise_failure = ?, updated_at = ? WHERE id = ?').bind(text, now(), p.id).run();
  await alertOnce(env, p, `payout_failure:${code || ''}`.slice(0, 80), 'Wise reported a payout failure', [`Withdrawal ${p.id} (Wise transfer ${transferId}, ${p.target_currency}): ${text}.`,
    'The transfer is followed from Wise\'s own record; a returned transfer gives the amount back to the creator once the money is back. Ask the creator to check their payout account if the reason is about it.']);
}

/** Works on a stored Wise event: its payout is followed at once from Wise's own record (the event body is not trusted
 *  for state) when no payout run holds the queue; otherwise it waits in wise_events for the run (one consumer). */
export async function processWiseEvent(env: Env, s: RunSettings, deliveryId: string, transferId: string, api: WiseApi = wise(env)): Promise<string> {
  // the same lease and length as a run: a follow-up that funds renews it first and stops if it was lost (item 1)
  const lease = await acquire(env, PAYOUT_LEASE, LEASE_MS);
  if (!lease) return 'queued';
  try { return await followEvent(env, { ...s, lease }, api, deliveryId, transferId); }
  catch (e) { console.error('Wise event failed', deliveryId, (e as Error).message); return eventFailed(env, deliveryId, transferId, (e as Error).message); }
  finally { await release(env, lease).catch((e) => console.error('payout lease release failed', (e as Error).message)); }
}

/** A Wise webhook named a transfer: stored, then followed (tests and callers that can wait use this one). */
export async function wiseEvent(env: Env, s: RunSettings, deliveryId: string, transferId: string, state: string, api: WiseApi = wise(env), info: WiseEventInfo = {}): Promise<string> {
  if (!(await storeWiseEvent(env, deliveryId, transferId, state, info))) return 'duplicate';
  return processWiseEvent(env, s, deliveryId, transferId, api);
}

/** Follows the payout a Wise event named, from Wise's own record, and marks the event done. A payout-failure event's
 *  reason is recorded here, by the one durable consumer, so a failed attempt is retried with the event (F1). */
async function followEvent(env: Env, s: RunSettings, api: WiseApi, deliveryId: string, transferId: string): Promise<string> {
  const ev = await env.DB.prepare('SELECT event_type, failure_code, failure_description FROM wise_events WHERE id = ?').bind(deliveryId).first<{ event_type: string | null; failure_code: string | null; failure_description: string | null }>();
  if (ev?.event_type === 'transfers#payout-failure') await payoutFailure(env, transferId, ev.failure_code, ev.failure_description);
  const p = await env.DB.prepare('SELECT * FROM payouts WHERE wise_transfer_id = ?').bind(transferId).first<PayoutRow>();
  const out = p ? await follow(env, api, p, s) : 'unknown_transfer';
  if (out === 'unknown_transfer') {
    // No payout has this transfer yet (audit R10): it may be another business's transfer, or one whose id this platform
    // saves a moment later. Kept and looked at again for a day before it is closed as not ours.
    const r = await env.DB.prepare('UPDATE wise_events SET attempts = attempts + 1, retry_at = ?2 + MIN(3600000, 60000 * (1 << MIN(attempts + 1, 6))) WHERE id = ?1 AND processed_at IS NULL AND received_at > ?2 - 86400000 RETURNING attempts').bind(deliveryId, now()).first<{ attempts: number }>();
    if (r) return 'unmatched';
  }
  if (out === 'unknown') {
    // Wise did not answer the lookup (audit R10/E12): the event is not done. It is tried again by the run, waiting 2, 4,
    // 8 … minutes up to an hour; admins are told once after a day of failed lookups.
    const r = await env.DB.prepare('UPDATE wise_events SET attempts = attempts + 1, retry_at = ?2 + MIN(3600000, 60000 * (1 << MIN(attempts + 1, 6))) WHERE id = ?1 AND processed_at IS NULL RETURNING attempts').bind(deliveryId, now()).first<{ attempts: number }>();
    if (r?.attempts === 30) await moneyAlertMail(env, 'a Wise event cannot be followed', [`Wise event ${deliveryId} (transfer ${transferId}): the transfer could not be looked up at Wise 30 times in a row.`, 'It keeps being tried hourly. Check the transfer in Wise and the API credentials.']).catch(() => 0);
    return out;
  }
  await env.DB.prepare('UPDATE wise_events SET processed_at = ? WHERE id = ?').bind(now(), deliveryId).run();
  return out;
}

/** Attempts before a Wise event whose follow-up keeps failing is set aside (dead letter) and admins are told. */
export const WISE_EVENT_TRIES = 8;

/** A Wise event's follow-up threw (a 403 or 404 from Wise, a database error): tried again after 2, 4, 8 … minutes up to
 *  an hour, and set aside with its error after WISE_EVENT_TRIES attempts, so it never keeps other events out of the
 *  queue (daily payment check 2026-12-13 item 2). The transfer itself is still followed by the runs. */
async function eventFailed(env: Env, deliveryId: string, transferId: string, error: string): Promise<string> {
  const t = now(), why = String(error || 'error').slice(0, 300);
  const r = await env.DB.prepare(`UPDATE wise_events SET attempts = attempts + 1, last_error = ?3, retry_at = ?2 + MIN(3600000, 60000 * (1 << MIN(attempts + 1, 6))),
      dead_at = CASE WHEN attempts + 1 >= ?4 THEN ?2 ELSE NULL END WHERE id = ?1 AND processed_at IS NULL AND dead_at IS NULL RETURNING attempts, dead_at`).bind(deliveryId, t, why, WISE_EVENT_TRIES).first<{ attempts: number; dead_at: number | null }>();
  if (r?.dead_at) {
    await moneyAlertMail(env, 'a Wise event was set aside', [`Wise event ${deliveryId} (transfer ${transferId}) failed ${r.attempts} times and was set aside: ${why}.`,
      'Its transfer is still followed by the payout runs. Check the error, then retry the event from the database (clear dead_at) or close it.']).catch(() => 0);
    return 'dead';
  }
  return 'error';
}

/**
 * The last checks before money moves (daily payment check 2026-12-13 item 1; audit R06), made right before every funding
 * call, whichever path reached it (a new transfer, a retry, a webhook, a run that took over):
 *   - the caller still holds the payouts lease (renewed here); a holder that lost it stops, so two consumers never fund
 *     at once and the cash check below stays true;
 *   - fundBlock again, with the recipient's waiting period: what changed while the transfer was being created counts;
 *   - the amount the creator authorised: the stored quote must still give at least what they agreed to receive (R12);
 *   - cash: the GBP balance less the reserve floor, open dispute exposure and what other fundings have claimed.
 * Returns null to go ahead, or the result to stop with (the transfer stays unfunded at Wise; the next run follows it).
 */
async function fundGate(env: Env, api: WiseApi, p: PayoutRow, s: RunSettings): Promise<string | null> {
  if (s.lease && !(await renew(env, s.lease))) return 'lease_lost';
  const cur = await env.DB.prepare('SELECT status, quote_id, target_estimate, min_receipt, source_debit_pence, funded_at FROM payouts WHERE id = ?').bind(p.id).first<{ status: string; quote_id: string | null; target_estimate: number | null; min_receipt: number | null; source_debit_pence: number | null; funded_at: number | null }>();
  if (!cur || cur.funded_at || (cur.status !== 'funding' && cur.status !== 'unknown')) return 'raced';
  const prof = await profileOf(env, p.user_id);
  const block = (prof && (prof.recipient_usable_at || 0) > now() ? 'recipient_change_hold' : null)
    || ((cur.min_receipt || 0) > 0 && (cur.target_estimate ?? 0) < (cur.min_receipt || 0) ? 'below_authorized' : null)
    || await fundBlock(env, s, p);
  if (block) {
    const nd = nextDue({ action_due_at: p.action_due_at, hold_reason: heldReason(p) }, block, s.payout_action_days);
    if (await setStatus(env, p.id, ['funding', 'unknown'], { status: 'funding', hold_reason: `prefund:${block}`, action_due_at: nd.due }) && nd.fresh && ACTION_REASONS.has(block))
      await payoutActionMail(env, p.user_id, block, { until: nd.due! }).catch((e) => console.error('payout action mail failed', e));
    return 'prefund_hold';
  }
  if (!s.payout_reserve_floor_set) { await setStatus(env, p.id, ['funding', 'unknown'], { status: 'funding', hold_reason: 'reserve_floor_unset' }); return 'reserve_floor_unset'; }
  const claimed = await claimedCash(env, p.id) + await olderWaiting(env, p);
  const floor = Math.max(0, s.payout_reserve_floor_cents) + await disputeExposure(env, s);
  if ((await api.gbpBalance()) - floor - claimed < (cur.source_debit_pence || p.source_debit_pence || p.net_pence)) {
    await setStatus(env, p.id, ['funding', 'unknown'], { status: 'funding', hold_reason: 'insufficient_cash' });
    return 'insufficient_cash';
  }
  // The checks above wait on Wise and on several reads: the lease can run out and another consumer take over, or an
  // admin pause the account or all payouts, meanwhile (risk review v1, P0-06: a run that lost its lease during the last
  // balance call still funded £100.20). After the last outside call, and right before the funding call, the lease, the
  // owner's switch (read fresh), the account and this payout's own row are read once more; nothing waits on Wise after this.
  return lastGate(env, s, p);
}

/** Cash claimed by fundings under way: one whose funding was sent or may have been (no hold, CREATED, an unknown
 *  answer). Not one waiting before its funding for a check, a review or cash (audit A-04: one creator's withdrawal held
 *  for a risk review took the cash every other creator's withdrawal needed, because step() counted every 'funding'). */
async function claimedCash(env: Env, exceptId: string): Promise<number> {
  return (await env.DB.prepare(`SELECT COALESCE(SUM(source_debit_pence), 0) AS n FROM payouts WHERE status IN ('funding', 'unknown') AND funded_at IS NULL AND id != ?
      AND (hold_reason IS NULL OR hold_reason LIKE 'fund_created:%' OR hold_reason IN ('fund_unknown', 'create_unknown'))`).bind(exceptId).first<{ n: number }>())?.n || 0;
}

/** Cash kept for older withdrawals that wait only for cash (or are authorised and not yet tried): a funding reached out
 *  of order (a webhook, a retry after a refused or unknown funding, an admin re-run) goes only if the cash also covers
 *  every older one, so the oldest-first order holds however a funding is reached (review 2026-12-15). */
async function olderWaiting(env: Env, p: PayoutRow): Promise<number> {
  return (await env.DB.prepare(`SELECT COALESCE(SUM(COALESCE(source_debit_pence, net_pence)), 0) AS n FROM payouts WHERE id != ?1 AND funded_at IS NULL
      AND (requested_at < ?2 OR (requested_at = ?2 AND id < ?1))
      AND (status = 'authorized' OR (status IN ('funding', 'held') AND hold_reason IN ${CASH_WAITS}))`).bind(p.id, p.requested_at || 0).first<{ n: number }>())?.n || 0;
}

async function lastGate(env: Env, s: RunSettings, p: PayoutRow): Promise<string | null> {
  if (s.lease && !(await renew(env, s.lease))) return 'lease_lost';
  // the stored switch as it is now (the run's settings were read when it started)
  const sw = await env.DB.prepare("SELECT value FROM settings WHERE key = 'payouts_enabled'").first<{ value: string }>();
  if (!s.payouts_enabled || (sw && !JSON.parse(sw.value))) return 'paused';
  if (payoutKindOf(p) === 'prize') {
    const psw = await env.DB.prepare("SELECT value FROM settings WHERE key = 'jam_cash_prizes_enabled'").first<{ value: string }>();
    if (!s.jam_cash_prizes_enabled || (psw && !JSON.parse(psw.value))) return 'paused';
  }
  const row = await env.DB.prepare(`SELECT p.status, p.funded_at, p.recipient_id, u.status AS account, f.wise_recipient_id, f.eligibility,
      (SELECT 1 FROM final_settlements fs WHERE fs.user_id = p.user_id AND fs.status = 'open' AND fs.recipient_id = p.recipient_id) AS settling
      FROM payouts p JOIN users u ON u.id = p.user_id LEFT JOIN payout_profiles f ON f.user_id = p.user_id WHERE p.id = ?`).bind(p.id)
    .first<{ status: string; funded_at: number | null; recipient_id: string; account: string | null; wise_recipient_id: string | null; eligibility: string | null; settling: number | null }>();
  if (!row || row.funded_at || (row.status !== 'funding' && row.status !== 'unknown')) return 'raced';
  if (p.final && !row.settling) return 'settlement_closed';
  if ((row.account !== 'active' && !(p.final && row.settling)) || row.eligibility !== 'approved' || row.wise_recipient_id !== row.recipient_id) {
    await setStatus(env, p.id, ['funding', 'unknown'], { status: 'funding', hold_reason: 'prefund:account_restricted' });
    return 'prefund_hold';
  }
  return null;
}

/** The creator's own withdrawals and ledger, newest first. */
export async function payoutView(env: Env, userId: string, s?: GateSettings) {
  const [balance, royalty, prize, profile, payouts, ledger, recipients] = await Promise.all([
    balanceOf(env, userId), balanceOf(env, userId, now(), 'royalty'), balanceOf(env, userId, now(), 'prize'), profileOf(env, userId),
    env.DB.prepare("SELECT id, amount_pence, withholding_pence, net_pence, status, COALESCE(payout_kind, 'royalty') AS payout_kind, award_id, target_currency, target_estimate, target_sent, rate, quote_expires_at, wise_fee_pence, hold_reason, action_due_at, final, note, requested_at, authorized_at, sent_at, delivered_at, closed_at FROM payouts WHERE user_id = ? ORDER BY requested_at DESC LIMIT 50").bind(userId).all(),
    env.DB.prepare('SELECT kind, amount_cents, currency, ref, note, available_at, created_at FROM creator_ledger WHERE user_id = ? ORDER BY id DESC LIMIT 50').bind(userId).all(),
    env.DB.prepare('SELECT id, currency, type, country, last4, verification_status, created_at, replaced_at, deactivated_at FROM payout_recipients WHERE user_id = ? ORDER BY created_at DESC LIMIT 20').bind(userId).all(),
  ]);
  const extra = s ? await withdrawable(env, s, userId) : null;
  const royaltyExtra = s ? await withdrawable(env, s, userId, now(), 'royalty') : null;
  const gate = s && profile && eligible(env, profile).ok && profile.wise_recipient_id ? await payoutGate(env, s, profile) : null;
  const prizeGate = s && profile && eligible(env, profile).ok && profile.wise_recipient_id ? await payoutGate(env, s, profile, now(), 'prize') : null;
  return {
    balance: extra ? { ...balance, reserve: extra.reserve, withdrawable: extra.available } : balance,
    pools: {
      royalty: royaltyExtra ? { ...royalty, reserve: royaltyExtra.reserve, withdrawable: royaltyExtra.available } : royalty,
      prize: { ...prize, reserve: 0, withdrawable: prize.available },
    },
    profile, eligibility: eligible(env, profile), gate, prize_gate: prizeGate,
    payouts: payouts.results, ledger: ledger.results, recipients: recipients.results,
  };
}

/** Withdrawals that need a look (held, unknown, returned), recent ones, and creators waiting for review. */
export async function adminPayouts(env: Env) {
  const [attention, recent, profiles, holds] = await Promise.all([
    env.DB.prepare("SELECT p.*, u.name, u.email FROM payouts p JOIN users u ON u.id = p.user_id WHERE p.status IN ('held', 'unknown', 'reauth', 'authorized', 'funding') ORDER BY p.updated_at LIMIT 100").all(),
    env.DB.prepare("SELECT p.*, u.name, u.email FROM payouts p JOIN users u ON u.id = p.user_id WHERE p.status NOT IN ('held', 'unknown', 'reauth', 'authorized', 'funding') ORDER BY p.updated_at DESC LIMIT 50").all(),
    env.DB.prepare('SELECT f.*, u.name, u.email FROM payout_profiles f JOIN users u ON u.id = f.user_id ORDER BY f.eligibility = \'approved\', f.updated_at DESC LIMIT 200').all(),
    env.DB.prepare(`SELECT 'game' AS item, 'settlement' AS hold, id, owner_id, price_cents, currency, settlement_issue, created_at FROM purchases WHERE settlement_issue IS NOT NULL AND settlement_issue NOT LIKE 'resolved:%'
      UNION ALL SELECT 'skill', 'settlement', id, owner_id, price_cents, currency, settlement_issue, created_at FROM skill_purchases WHERE settlement_issue IS NOT NULL AND settlement_issue NOT LIKE 'resolved:%'
      UNION ALL SELECT 'game', 'risk', id, owner_id, price_cents, currency, risk_hold, created_at FROM purchases WHERE risk_hold IS NOT NULL AND risk_hold NOT LIKE 'resolved:%'
      UNION ALL SELECT 'skill', 'risk', id, owner_id, price_cents, currency, risk_hold, created_at FROM skill_purchases WHERE risk_hold IS NOT NULL AND risk_hold NOT LIKE 'resolved:%' ORDER BY created_at LIMIT 100`).all(),
  ]);
  const failed = (await env.DB.prepare('SELECT id, payment_intent, purchase_id, amount, status, failure_reason, failed_at FROM stripe_refunds WHERE failed_at IS NOT NULL AND resolved_at IS NULL ORDER BY failed_at LIMIT 100').all()).results;
  return { open: attention.results, recent: recent.results, profiles: profiles.results, settlement_holds: holds.results, failed_refunds: failed };
}

/**
 * Stripe's processing fee on a GBP sale, in pence: the fee on the charge's balance transaction (GBP is the settlement
 * currency). A sale settled in anything else is reported for investigation instead of being converted here. null while
 * Stripe has not made the balance transaction yet.
 */
export async function stripeProcessingCents(env: Env, paymentIntent: string): Promise<{ amount: number; fee: number; evidence: string; currency: string; card?: string | null; riskLevel?: string | null; outcome?: string | null; threeDs?: string | null } | null> {
  const pi = await stripe<any>(env, 'GET', `/payment_intents/${encodeURIComponent(paymentIntent)}`, { 'expand[]': 'latest_charge.balance_transaction' });
  const bt = pi?.latest_charge?.balance_transaction;
  if (!bt || typeof bt !== 'object' || !(bt.amount > 0)) return null;
  return { amount: Math.round(bt.amount), fee: Math.max(0, Math.round(bt.fee || 0)), evidence: `${bt.id} ${bt.currency} gross ${bt.amount} fee ${bt.fee} net ${bt.net} available ${bt.available_on}`, currency: String(bt.currency).toLowerCase(), card: pi?.latest_charge?.payment_method_details?.card?.fingerprint || null, riskLevel: pi?.latest_charge?.outcome?.risk_level || null, outcome: pi?.latest_charge?.outcome?.type || null, threeDs: pi?.latest_charge?.payment_method_details?.card?.three_d_secure?.result || null };
}

/** A sale's risk_hold while its charge risk check (Radar, card) has not finished. */
export const CHARGE_RISK_PENDING = 'charge risk check pending';
/** tries before a sale's processing fee is left for an admin, and the settlement-hold prefix it is left with */
const FEE_ATTEMPTS = 20, FEE_UNREAD = 'fee unreadable: ';
/** Records Stripe's fee on recent GBP sales as a platform expense (a few each run, from the scheduled job). */
export async function fillProcessingFees(env: Env, max = 50): Promise<number> {
  // oldest first, and a sale whose fee cannot be read stops taking a slot after FEE_ATTEMPTS tries (F5); one an admin
  // released from that hold is tried again whatever its age
  // Every GBP sale is checked, whatever its age (review v1 P1-13: a sale older than 30 days whose fee was never read was
  // never looked at again, and could be paid out unchecked).
  const rows = (await env.DB.prepare(`SELECT * FROM (SELECT 'game' AS item, id, payment_intent, created_at, price_cents, presentment_amount FROM purchases WHERE processing_cents IS NULL AND settlement_issue IS NULL AND currency = ?1 AND provider = 'stripe' AND payment_intent IS NOT NULL AND duplicate = 0 AND fee_attempts < ?3
      UNION ALL SELECT 'skill', id, payment_intent, created_at, price_cents, presentment_amount FROM skill_purchases WHERE processing_cents IS NULL AND settlement_issue IS NULL AND currency = ?1 AND provider = 'stripe' AND payment_intent IS NOT NULL AND fee_attempts < ?3) ORDER BY created_at LIMIT ?2`)
    .bind(CURRENCY, max, FEE_ATTEMPTS).all<{ item: Item; id: string; payment_intent: string; price_cents: number; presentment_amount: number | null }>()).results;
  let n = 0, s: Settings | undefined;
  for (const r of rows) {
    // the payment service not answering (an outage, a rate limit) is not the sale's fault: it never counts towards the
    // tries that send a sale to the admins (review v1 P1-23), and the run stops until the next one
    let down = false;
    const fee = await stripeProcessingCents(env, r.payment_intent).catch((e) => { console.warn('processing fee lookup failed', r.id, e); down = (e as AppError)?.code === 'stripe_unknown'; return null; });
    if (down) break;
    if (!fee) {
      // out of tries: in the same batch as the last try, the sale goes to the admins' settlement holds (its earnings
      // wait) instead of dropping out silently; releasing that hold puts it back here for fresh tries (releaseSettlementHold)
      const table = r.item === 'skill' ? 'skill_purchases' : 'purchases';
      const [, held] = await env.DB.batch([
        env.DB.prepare(`UPDATE ${table} SET fee_attempts = fee_attempts + 1 WHERE id = ?`).bind(r.id),
        env.DB.prepare(`UPDATE ${table} SET settlement_issue = ? WHERE id = ? AND settlement_issue IS NULL AND fee_attempts >= ?`).bind(`${FEE_UNREAD}Stripe's processing fee for ${r.payment_intent} could not be read after ${FEE_ATTEMPTS} tries`, r.id, FEE_ATTEMPTS),
        // every line of the sale (its credit and any refund or dispute debits so far), so only what is left of it waits
        // and a reversal already booked does not come out of the creator's other sales
        env.DB.prepare(`UPDATE creator_ledger SET evidence_hold = 1 WHERE ref = ? AND amount_cents != 0 AND EXISTS (SELECT 1 FROM ${table} WHERE id = ? AND settlement_issue LIKE '${FEE_UNREAD}%')`).bind(r.id, r.id),
      ]);
      if (held.meta.changes) await moneyAlertMail(env, 'A sale\'s processing fee could not be read', [`${r.item === 'skill' ? 'Skill' : 'Game'} sale ${r.id} (${r.payment_intent}): Stripe's processing fee could not be read after ${FEE_ATTEMPTS} tries, so its earnings are held.`,
        'Check the charge in Stripe, then release the settlement hold in the admin payouts page: the fee is looked up again.']).catch(() => 0);
      continue;
    }
    // the charge's card and Stripe Radar's rating of it (src/earnings.ts chargeRiskCheck). A check that fails half way
    // (risk review v1, P0-05/R03: Radar said highest, then a database timeout) holds the sale and leaves its fee unbooked,
    // so the next run checks it again; before, the fee was booked and the sale never checked again.
    const table = r.item === 'skill' ? 'skill_purchases' : 'purchases';
    try { await chargeRiskCheck(env, s ??= await getSettings(env), r.item, r.id, fee); }
    catch (e) {
      console.error('charge risk check failed; the sale is held and checked again', r.id, (e as Error).message);
      // Every failed try counts, whatever risk_hold already holds, and at FEE_ATTEMPTS the sale leaves the query above: in
      // the same batch it goes to the admins' settlement holds with the fee-unreadable prefix (so releaseSettlementHold
      // puts it back for fresh tries), and the admins are told once, like a fee that cannot be read. Before, it dropped
      // out silently with its earnings held for good.
      const out = await env.DB.batch([
        env.DB.prepare(`UPDATE ${table} SET risk_hold = CASE WHEN risk_hold IS NULL OR risk_hold LIKE 'resolved:%' THEN ? ELSE risk_hold END, fee_attempts = fee_attempts + 1 WHERE id = ?`).bind(CHARGE_RISK_PENDING, r.id),
        env.DB.prepare(`UPDATE creator_ledger SET evidence_hold = 1 WHERE ref = ? AND kind = ? AND amount_cents > 0`).bind(r.id, r.item === 'skill' ? 'skill_sale' : 'sale'),
        env.DB.prepare(`UPDATE ${table} SET settlement_issue = ? WHERE id = ? AND settlement_issue IS NULL AND fee_attempts >= ?`).bind(`${FEE_UNREAD}the charge risk check for ${r.payment_intent} failed ${FEE_ATTEMPTS} times`, r.id, FEE_ATTEMPTS),
      ]).catch(() => null);
      if (out?.[2]?.meta.changes) await moneyAlertMail(env, 'A sale\'s charge risk check keeps failing', [`${r.item === 'skill' ? 'Skill' : 'Game'} sale ${r.id} (${r.payment_intent}): the charge risk check failed ${FEE_ATTEMPTS} times (last: ${String((e as Error).message).slice(0, 160)}), so its earnings are held.`,
        'Check the charge in Stripe, then release the settlement hold in the admin payouts page: the sale is checked again.']).catch(() => 0);
      continue;
    }
    if (fee.currency !== CURRENCY) {
      await env.DB.prepare(`UPDATE ${table} SET risk_hold = NULL WHERE id = ? AND risk_hold = ?`).bind(r.id, CHARGE_RISK_PENDING).run();
      await holdForSettlement(env, r.item, r.id, `settled in ${fee.currency.toUpperCase()}: ${fee.evidence}`);
      continue;
    }
    // the charge must be this sale's (review v1 P1-13: a £200 sale whose charge settled £100 was paid out as £200). A
    // charge the buyer paid in their own currency (Adaptive Pricing) settles at Stripe's rate, so a little either way.
    const slack = r.presentment_amount ? Math.max(2, Math.round(r.price_cents * 0.02)) : 0;
    if (Math.abs(fee.amount - r.price_cents) > slack) {
      await env.DB.prepare(`UPDATE ${table} SET risk_hold = NULL WHERE id = ? AND risk_hold = ?`).bind(r.id, CHARGE_RISK_PENDING).run();
      await holdForSettlement(env, r.item, r.id, `the charge settled ${gbp(fee.amount)}, not the sale's ${gbp(r.price_cents)}: ${fee.evidence}`);
      continue;
    }
    const recorded = await setProcessingFee(env, r.item, r.id, fee.fee, fee.evidence);
    // checked and fee booked: clear CHARGE_RISK_PENDING and release evidence_hold if no other hold stands
    await env.DB.batch([
      env.DB.prepare(`UPDATE ${table} SET risk_hold = NULL WHERE id = ? AND risk_hold = ?`).bind(r.id, CHARGE_RISK_PENDING),
      env.DB.prepare(`UPDATE creator_ledger SET evidence_hold = 0 WHERE ref = ? AND evidence_hold = 1 AND NOT EXISTS (SELECT 1 FROM ${table} WHERE id = ? AND ((risk_hold IS NOT NULL AND risk_hold NOT LIKE 'resolved:%') OR (settlement_issue IS NOT NULL AND settlement_issue NOT LIKE 'resolved:%')))`).bind(r.id, r.id),
    ]);
    if (recorded) n++;
  }
  return n;
}

/**
 * Records Stripe's fee on GBP payments that are not sales (review v1 P1-03, audit A-13): creator licenses and payments
 * given back (duplicates, prohibited places, a seller who may no longer sell). A refund does not return the fee, so it
 * is the platform's expense either way. A fee that cannot be read is tried again on later runs; after FEE_ATTEMPTS tries
 * an admin is told once.
 */
export async function fillPaymentFees(env: Env, max = 50): Promise<number> {
  const rows = (await env.DB.prepare("SELECT id, kind, payment_intent FROM payments WHERE processing_cents IS NULL AND payment_intent IS NOT NULL AND provider = 'stripe' AND lower(currency) = ?1 AND fee_attempts < ?2 ORDER BY created_at LIMIT ?3")
    .bind(CURRENCY, FEE_ATTEMPTS, max).all<{ id: string; kind: string; payment_intent: string }>()).results;
  let n = 0;
  for (const r of rows) {
    let down = false;
    const fee = await stripeProcessingCents(env, r.payment_intent).catch((e) => { console.warn('processing fee lookup failed', r.id, e); down = (e as AppError)?.code === 'stripe_unknown'; return null; });
    if (down) break;
    if (!fee || fee.currency !== CURRENCY) {
      const u = await env.DB.prepare('UPDATE payments SET fee_attempts = fee_attempts + ? WHERE id = ? RETURNING fee_attempts').bind(fee ? FEE_ATTEMPTS : 1, r.id).first<{ fee_attempts: number }>();
      if ((u?.fee_attempts ?? 0) >= FEE_ATTEMPTS) await moneyAlertMail(env, 'A payment\'s processing fee could not be booked', [`Payment ${r.id} (${r.kind}, ${r.payment_intent}): ${fee ? `settled in ${fee.currency.toUpperCase()}: ${fee.evidence}` : `Stripe's processing fee could not be read after ${FEE_ATTEMPTS} tries`}.`, 'Book the fee by hand from the charge in Stripe.']).catch(() => 0);
      continue;
    }
    const [u] = await env.DB.batch([
      env.DB.prepare('UPDATE payments SET processing_cents = ? WHERE id = ? AND processing_cents IS NULL').bind(fee.fee, r.id),
      ...journal(env, r.id, 'stripe_fee', [['provider_expense', fee.fee], ['stripe_clearing', -fee.fee]], { evidence: fee.evidence, guard: { sql: 'EXISTS (SELECT 1 FROM payments WHERE id = ? AND processing_cents = ?)', args: [r.id, fee.fee] } }),
    ]);
    if (u.meta.changes) n++;
  }
  return n;
}

/** A sale whose Stripe settlement is not in GBP (v7.3 §4): its earnings stay on hold until an admin has investigated. */
export async function holdForSettlement(env: Env, item: Item, id: string, issue: string): Promise<void> {
  const table = item === 'skill' ? 'skill_purchases' : 'purchases';
  console.error('sale settlement held for investigation', item, id, issue);
  await env.DB.batch([
    env.DB.prepare(`UPDATE ${table} SET settlement_issue = ? WHERE id = ? AND settlement_issue IS NULL`).bind(issue.slice(0, 300), id),
    env.DB.prepare("UPDATE creator_ledger SET evidence_hold = 1 WHERE ref = ? AND kind = ? AND amount_cents > 0").bind(id, item === 'skill' ? 'skill_sale' : 'sale'),
  ]);
}

/** An admin has reconciled the settlement of a held sale: its earnings follow their normal review period again. */
export async function releaseSettlementHold(env: Env, item: Item, id: string, note: string): Promise<boolean> {
  const table = item === 'skill' ? 'skill_purchases' : 'purchases';
  const [f, u] = await env.DB.batch([
    // a sale held because its fee could not be read goes back to the fee lookup with fresh tries (fillProcessingFees),
    // preserving evidence_hold = 1 and CHARGE_RISK_PENDING until fillProcessingFees succeeds
    env.DB.prepare(`UPDATE ${table} SET settlement_issue = NULL, fee_attempts = 0, fee_released_at = ?, risk_hold = CASE WHEN risk_hold IS NULL OR risk_hold LIKE 'resolved:%' THEN ? ELSE risk_hold END WHERE id = ? AND settlement_issue LIKE '${FEE_UNREAD}%'`).bind(now(), CHARGE_RISK_PENDING, id),
    env.DB.prepare(`UPDATE ${table} SET settlement_issue = 'resolved: ' || substr(?, 1, 200) WHERE id = ? AND settlement_issue IS NOT NULL AND settlement_issue NOT LIKE 'resolved:%'`).bind(note, id),
    env.DB.prepare(`UPDATE creator_ledger SET evidence_hold = 0 WHERE ref = ? AND evidence_hold = 1 AND EXISTS (SELECT 1 FROM ${table} WHERE id = ? AND settlement_issue LIKE 'resolved:%' AND (risk_hold IS NULL OR risk_hold LIKE 'resolved:%'))`).bind(id, id),
  ]);
  return !!(f.meta.changes || u.meta.changes);
}

/** An admin has reviewed a sale held for a risk reason (v7.5 §3.1): its earnings follow their normal review period again,
 *  unless a settlement issue still holds them. */
export async function releaseRiskHold(env: Env, item: Item, id: string, note: string, opts?: { onlyPrefix?: string }): Promise<boolean> {
  const table = item === 'skill' ? 'skill_purchases' : 'purchases';
  const tdGuard = item === 'game'
    ? ` AND NOT EXISTS (SELECT 1 FROM projects tg WHERE tg.id = ${table}.project_id AND tg.takedown_category IS NOT NULL AND tg.takedown_category != 'minor' AND ${table}.created_at >= COALESCE(tg.removal_refund_since, 0) AND ${table}.created_at <= COALESCE(tg.takedown_at, ${table}.created_at))`
    : '';
  const prefix = opts?.onlyPrefix;
  const prefixGuard = prefix ? ' AND substr(risk_hold, 1, ?) = ?' : '';
  const [u] = await env.DB.batch([
    env.DB.prepare(`UPDATE ${table} SET risk_hold = 'resolved: ' || substr(?, 1, 200) WHERE id = ? AND risk_hold IS NOT NULL AND risk_hold NOT LIKE 'resolved:%' AND risk_hold NOT LIKE 'takedown:%'${tdGuard}${prefixGuard}`)
      .bind(note, id, ...(prefix ? [prefix.length, prefix] : [])),
    env.DB.prepare(`UPDATE creator_ledger SET evidence_hold = 0 WHERE ref = ? AND evidence_hold = 1 AND NOT EXISTS (SELECT 1 FROM ${table} WHERE id = ? AND ((risk_hold IS NOT NULL AND risk_hold NOT LIKE 'resolved:%') OR (settlement_issue IS NOT NULL AND settlement_issue NOT LIKE 'resolved:%')))`).bind(id, id),
  ]);
  return !!u.meta.changes;
}

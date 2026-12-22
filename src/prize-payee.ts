// Who a Game Jam prize is paid to, and whether they can be paid (src/prize-payments.ts).
//
// This file is the only link between prizes and the way creators are paid. Today a winner uses the same details and
// checks as a creator who withdraws (identity, tax form, sanctions, payout account: src/payouts.ts). If royalties move to
// another payout service, only payeeOf changes: the claim, the admin's steps, the record and the tax export stay.
import { withholdingFor, eligible, payoutCountryOpen, payoutGate, profileOf, type PayoutProfile } from './payouts';
import type { Env } from './env';
import type { Settings } from './settings';
import { now, parseJson } from './util';

/** US withholding on US-source prizes paid to a person who is not a US taxpayer, unless a treaty lowers it. */
export const US_SOURCE_PERCENT = 30;

/** Steps only the winner can take; anything else waits for HearthCade. The reminders go out for these. */
export const WINNER_STEPS = ['payout_profile_required', 'agreement_required', 'identity_check', 'tax_form_expired', 'payout_country_closed', 'payout_account_required', 'recipient_invalid'];

/** The treaty rate for prizes an admin recorded with the winner's W-8BEN ("prize: 10" or {"prize_percent": 10}), 0 to 30. */
export function prizeTreatyPercent(raw: string | null | undefined): number {
  const text = String(raw || '').trim();
  if (!text) return US_SOURCE_PERCENT;
  let v: number | null = null;
  const j = parseJson<Record<string, unknown> | null>(text, null);
  if (j && typeof j === 'object') {
    for (const k of ['prize_percent', 'prize', 'other_income_percent', 'other_income']) if (j[k] != null && Number.isFinite(Number(j[k]))) { v = Number(j[k]); break; }
  } else {
    const m = text.match(/(?:^|[\s;,|])(?:prize|prizes|other[_\s-]?income)\s*[:=]\s*(\d+(?:\.\d+)?)\s*%?/i);
    if (m) v = Number(m[1]);
  }
  return v == null ? US_SOURCE_PERCENT : Math.max(0, Math.min(US_SOURCE_PERCENT, v));
}

export type WithholdingBasis = 'us_none' | 'us_backup' | 'foreign_source' | 'us_source' | 'us_source_treaty';
/** The tax kept back from a prize, or null while the owner has not recorded where the prize's income is sourced (setting
 *  jam_prize_withholding): that follows from how the company itself is taxed, so it is a tax adviser's answer, not a guess. */
export function prizeWithholding(
  p: Pick<PayoutProfile, 'tax_form' | 'tin_match' | 'tax_treaty'>,
  gross: number,
  s: Pick<Settings, 'jam_prize_withholding' | 'backup_withholding_percent'>,
): { pence: number; basis: WithholdingBasis; percent: number } | null {
  if (p.tax_form === 'W-9') {
    const pence = withholdingFor(p, gross, s);
    return pence ? { pence, basis: 'us_backup', percent: s.backup_withholding_percent } : { pence: 0, basis: 'us_none', percent: 0 };
  }
  if (s.jam_prize_withholding === 'not_us_source') return { pence: 0, basis: 'foreign_source', percent: 0 };
  if (s.jam_prize_withholding !== 'us_source') return null;
  const percent = prizeTreatyPercent(p.tax_treaty);
  return { pence: Math.round((gross * percent) / 100), basis: percent < US_SOURCE_PERCENT ? 'us_source_treaty' : 'us_source', percent };
}

/** Who is paid, as checked. `account` texts are for the admin: the full account details stay with the payment service. */
export interface Payee { name: string; country: string; tax_form: string; tax_form_ref: string | null; currency: string | null }
/** Why this winner cannot be paid yet: `reason` stops any payment; `account` is a missing or unchecked payout account,
 *  which an admin may get around by paying another way (with a note). */
export interface PayeeState { reason: string | null; account: string | null; canFallback?: boolean; payee: Payee | null; withholding: ReturnType<typeof prizeWithholding> }

export async function payeeOf(env: Env, s: Settings, userId: string, gross: number, at = now()): Promise<PayeeState> {
  const prof = await profileOf(env, userId);
  const no = (reason: string, x: { canFallback?: boolean } = {}): PayeeState => ({ reason, account: null, payee: null, withholding: null, ...x });
  if (!prof) return no('payout_profile_required');
  if (!payoutCountryOpen(s, prof.country, prof.currency)) return no('payout_country_closed', { canFallback: true });
  if (prof.sanctions_status === 'review' || prof.sanctions_status === 'blocked') return no('sanctions_review');
  const el = eligible(env, prof);
  if (!el.ok) return no(el.reason || 'payout_review_pending');
  // The same gate as a withdrawal, less the rules about a new creator's sales (a prize is not a sale). It is asked twice:
  // once with the payout account set aside, so an account that is not ready never hides a tax or identity problem.
  const gs = { ...s, new_creator_reserve_set: true, tier2_threshold_cents: 0 };
  const g = await payoutGate(env, gs, { ...prof, verification_status: 'passed', recipient_type: null, recipient_accept_required: 0 } as PayoutProfile, at);
  if (g) return no(g.reason);
  let account: string | null = prof.recipient_verified_at ? (await payoutGate(env, gs, prof, at))?.reason ?? null : 'payout_account_required';
  if (!account && (prof.recipient_usable_at || 0) > at) account = 'payout_account_hold';
  const withholding = prizeWithholding(prof, gross, s);
  if (!withholding) return no('tax_basis_unset');
  return { reason: null, account, payee: { name: prof.legal_name, country: prof.country, tax_form: prof.tax_form, tax_form_ref: prof.tax_form_ref, currency: prof.recipient_currency }, withholding };
}

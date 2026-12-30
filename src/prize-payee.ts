// Who a Game Jam cash prize is paid to, and whether they can be paid (src/prize-payments.ts).
//
// Creators are paid for their sales on their own selling accounts, so this site keeps nobody's legal name, bank account or
// tax form (docs/connect-usd.md). A cash prize is the one payment the company makes itself: for each winner an admin asks
// for what it takes outside the site, checks it, and records here only what the payment and the yearly tax return use (the
// legal name, the country, which tax form was given, when it was signed and where it is filed). No tax number, bank detail
// or document is kept here.
import { AppError, bad, type Env } from './env';
import { SANCTIONED } from './regions';
import type { Settings } from './settings';
import { now } from './util';

/** US withholding on US-source prizes paid to a person who is not a US taxpayer, unless a treaty lowers it. */
export const US_SOURCE_PERCENT = 30;

/** Steps that wait for the winner (the details an admin asked them for, or their choice of the reward package); anything
 *  else waits for HearthCade. The reminders go out for these. */
export const WINNER_STEPS = ['payee_details_required', 'prize_country_closed'];

export type TaxForm = 'W-9' | 'W-8BEN';
/** What an admin recorded about a winner. `payable` 0: cash cannot be sent to them, so they are offered the package. */
export interface PrizePayee {
  user_id: string; payable: number; country: string; legal_name: string | null; tax_form: TaxForm | null; tax_form_ref: string | null; tax_form_signed_at: number | null;
  /** W-8BEN: the treaty rate for prizes, when the winner claimed one */
  treaty_percent: number | null;
  /** W-9: backup withholding applies (the IRS asked for it, or the name and number did not match) */
  backup_withholding: number;
  note: string | null; checked_by: string; checked_at: number;
}

export const prizePayee = (env: Env, userId: string) => env.DB.prepare('SELECT * FROM prize_payees WHERE user_id = ?').bind(userId).first<PrizePayee>();

/** When a W-8 form stops being valid: the end of the third calendar year after the year it was signed. */
export const w8ExpiresAt = (signedAt: number): number => Date.UTC(new Date(signedAt).getUTCFullYear() + 4, 0, 1) - 1;

/** Legal-entity suffixes in the common languages. Prizes are paid to individuals only. Whole words that are also real
 *  surnames or given names (Holding, Corp, Studio, Limited ...) are left out: refusing a real person's name here would
 *  leave them unable to be paid (review 2026-12-19 A6). */
const COMPANY_WORDS = /(?:^|[\s,.(&])(?:inc|ltd|llc|l\.l\.c|llp|plc|gmbh|sarl|s\.a\.r\.l|srl|s\.r\.l)\.?(?=$|[\s,.)&])/i;
const COMPANY_CJK = /有限公司|有限責任|股份|公司|工作室|株式会社|合同会社|有限会社|주식회사|유한회사/;
export const looksLikeCompany = (name: string) => COMPANY_WORDS.test(name.normalize('NFKC')) || COMPANY_CJK.test(name);

/** Records what an admin checked with a winner, for all of their prizes; recording it again replaces it. */
export async function savePayee(env: Env, adminId: string, userId: string, b: Record<string, unknown>, at = now()): Promise<PrizePayee> {
  const country = String(b.country || '').trim().toUpperCase(), payable = b.payable === false ? 0 : 1, note = String(b.note || '').trim().slice(0, 500) || null;
  if (!/^[A-Z]{2}$/.test(country)) throw bad('Choose the country the winner lives in.');
  const save = (p: Omit<PrizePayee, 'user_id' | 'country' | 'payable' | 'note' | 'checked_by' | 'checked_at'>) => env.DB.prepare(`INSERT INTO prize_payees (user_id, payable, country, legal_name, tax_form, tax_form_ref, tax_form_signed_at, treaty_percent, backup_withholding, note, checked_by, checked_at)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
      ON CONFLICT(user_id) DO UPDATE SET payable = ?2, country = ?3, legal_name = ?4, tax_form = ?5, tax_form_ref = ?6, tax_form_signed_at = ?7, treaty_percent = ?8, backup_withholding = ?9, note = ?10, checked_by = ?11, checked_at = ?12`)
    .bind(userId, payable, country, p.legal_name, p.tax_form, p.tax_form_ref, p.tax_form_signed_at, p.treaty_percent, p.backup_withholding, note, adminId, at).run();
  if (!payable) {
    if (!note) throw bad('Write a note: why cash cannot be sent to this winner.');
    await save({ legal_name: null, tax_form: null, tax_form_ref: null, tax_form_signed_at: null, treaty_percent: null, backup_withholding: 0 });
    return (await prizePayee(env, userId))!;
  }
  if (SANCTIONED.includes(country)) throw new AppError(409, 'No prize can be paid to someone who lives in this country.', 'prize_country_closed');
  const legal_name = String(b.legal_name || '').trim().replace(/\s+/g, ' '), tax_form = b.tax_form === 'W-9' || b.tax_form === 'W-8BEN' ? b.tax_form : null;
  if (legal_name.length < 2 || legal_name.length > 140 || !/\p{Script=Latin}/u.test(legal_name)) throw bad('Enter the winner\'s full legal name in Latin letters, as on their tax form.');
  if (looksLikeCompany(legal_name)) throw new AppError(409, 'Prizes are paid to individuals only, so this has to be the winner\'s own legal name, not a company\'s.', 'company_legal_name');
  // the winner's country decides the form, as for anyone else the company pays
  const want: TaxForm = country === 'US' ? 'W-9' : 'W-8BEN';
  if (tax_form !== want) throw new AppError(400, `For this country, the tax form is ${want}.`, 'tax_form');
  const ref = String(b.tax_form_ref || '').trim().slice(0, 200), signed = Date.parse(`${String(b.tax_form_signed_on || '')}T12:00:00Z`);
  if (ref.length < 3) throw bad('Enter where the signed tax form is filed (its reference or file name).');
  if (!Number.isFinite(signed) || signed > at + 86400000) throw bad('Enter the day the tax form was signed.');
  if (tax_form === 'W-8BEN' && at > w8ExpiresAt(signed)) throw bad('This W-8BEN has expired. Ask the winner for a new one.');
  // the company pays the prize itself, so it checks the name against the US sanctions lists itself
  if (b.screened !== true) throw bad('Search the legal name in the US sanctions lists first, and confirm that there is no match.');
  const treaty = tax_form === 'W-9' || b.treaty_percent == null || b.treaty_percent === '' ? null : Number(b.treaty_percent);
  if (treaty != null && !(treaty >= 0 && treaty <= US_SOURCE_PERCENT)) throw bad(`Enter the treaty rate for prizes, from 0 to ${US_SOURCE_PERCENT} percent.`);
  await save({ legal_name, tax_form, tax_form_ref: ref, tax_form_signed_at: signed, treaty_percent: treaty, backup_withholding: tax_form === 'W-9' && b.backup_withholding === true ? 1 : 0 });
  return (await prizePayee(env, userId))!;
}

export type WithholdingBasis = 'us_none' | 'us_backup' | 'foreign_source' | 'us_source' | 'us_source_treaty';
/** The tax kept back from a prize, or null while the owner has not recorded where the prize's income is sourced (setting
 *  jam_prize_withholding): that follows from how the company itself is taxed, so it is a tax adviser's answer, not a guess. */
export function prizeWithholding(
  p: Pick<PrizePayee, 'tax_form' | 'treaty_percent' | 'backup_withholding'>,
  gross: number,
  s: Pick<Settings, 'jam_prize_withholding' | 'backup_withholding_percent'>,
): { cents: number; basis: WithholdingBasis; percent: number } | null {
  const at = (percent: number, basis: WithholdingBasis) => ({ cents: Math.round((gross * percent) / 100), basis, percent });
  if (p.tax_form === 'W-9') return p.backup_withholding ? at(Math.max(0, Math.min(100, s.backup_withholding_percent)), 'us_backup') : at(0, 'us_none');
  if (s.jam_prize_withholding === 'not_us_source') return at(0, 'foreign_source');
  if (s.jam_prize_withholding !== 'us_source') return null;
  const percent = p.treaty_percent == null ? US_SOURCE_PERCENT : Math.max(0, Math.min(US_SOURCE_PERCENT, p.treaty_percent));
  return at(percent, percent < US_SOURCE_PERCENT ? 'us_source_treaty' : 'us_source');
}

/** Who is paid, as checked. */
export interface Payee { name: string; country: string; tax_form: TaxForm; tax_form_ref: string | null }
/** `reason`: why this winner cannot be paid now (null: they can). `canFallback`: they may take the reward package instead. */
export interface PayeeState { reason: string | null; canFallback?: boolean; payee: Payee | null; withholding: ReturnType<typeof prizeWithholding> }

export async function payeeOf(env: Env, s: Settings, userId: string, gross: number, at = now()): Promise<PayeeState> {
  const p = await prizePayee(env, userId);
  const no = (reason: string, canFallback = false): PayeeState => ({ reason, payee: null, withholding: null, ...(canFallback ? { canFallback } : {}) });
  if (!p) return no('payee_details_required');
  if (SANCTIONED.includes(p.country)) return no('prize_country_closed');
  if (!p.payable) return no('prize_country_closed', true);
  if (!p.legal_name || !p.tax_form || !p.tax_form_signed_at || (p.tax_form === 'W-8BEN' && at > w8ExpiresAt(p.tax_form_signed_at))) return no('payee_details_required');
  const withholding = prizeWithholding(p, gross, s);
  if (!withholding) return no('tax_basis_unset');
  return { reason: null, payee: { name: p.legal_name, country: p.country, tax_form: p.tax_form, tax_form_ref: p.tax_form_ref }, withholding };
}

// The declaration a buyer makes before a creator license checkout (owner decision, 2026-12-19). Creator licenses are
// for individuals: a private person, a self-employed person or a sole proprietor buying in their own legal name, who
// can complete Form W-9 (US persons, "Individual/sole proprietor", own SSN or ITIN) or Form W-8BEN (everyone else).
// The buyer also names the country they live in: where payouts are not open there, the page advises against buying,
// and the buyer must acknowledge that earnings could not be withdrawn. A license is not refunded when withdrawals fail
// because the declaration was untrue or payouts are not open in that country (Purchase Terms section 4, Refund Policy
// section 4). Each declaration is kept (license_declarations) and its id travels with the checkout.
import { AppError, type Env } from './env';
import { isPayoutCountryOpen } from './contracts/commerce';
import type { Settings } from './settings';
import { now, rid } from './util';

/** Changes whenever the declaration's wording changes, so a stored row says which text the buyer confirmed. */
export const DECLARATION_VERSION = '2026-12-19.v1';

export interface Declaration { country: string; tax_form: 'W-9' | 'W-8BEN'; payout_supported: boolean; unsupported_ack: boolean }

/** Checks the answers sent with a license purchase. */
export function checkDeclaration(s: Partial<Pick<Settings, 'payout_countries' | 'payout_alipay_enabled'>>, raw: unknown): Declaration {
  const d = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  if (d.individual !== true) throw new AppError(400, 'Confirm that you are buying the license for yourself as an individual, not for a company, LLC or studio.', 'individual_required');
  const country = String(d.country || '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) throw new AppError(400, 'Choose the country you live in.', 'declaration_country');
  const payout_supported = isPayoutCountryOpen(s.payout_countries, country, !!s.payout_alipay_enabled);
  const unsupported_ack = d.unsupported_ack === true;
  if (!payout_supported && !unsupported_ack) throw new AppError(400, 'Payouts are not available in your country. Confirm that you understand you could not withdraw earnings.', 'declaration_unsupported_ack');
  if (d.truthful !== true) throw new AppError(400, 'Confirm that your answers are true and that the license is not refunded if they are not.', 'declaration_truthful');
  return { country, tax_form: country === 'US' ? 'W-9' : 'W-8BEN', payout_supported, unsupported_ack: !payout_supported && unsupported_ack };
}

/** Keeps the declaration and returns its id (sent with the checkout). */
export async function recordDeclaration(env: Env, userId: string, plan: string, d: Declaration): Promise<string> {
  const id = 'ld_' + rid(16);
  await env.DB.prepare('INSERT INTO license_declarations (id, user_id, plan, version, country, tax_form, payout_supported, unsupported_ack, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(id, userId, plan, DECLARATION_VERSION, d.country, d.tax_form, d.payout_supported ? 1 : 0, d.unsupported_ack ? 1 : 0, now()).run();
  return id;
}

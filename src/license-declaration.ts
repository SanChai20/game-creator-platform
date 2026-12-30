// The declaration a buyer makes before a creator license checkout (owner decision, 2026-12-19). Creator licenses are
// for individuals: a private person, a self-employed person or a sole proprietor buying in their own legal name. Not a
// company, an LLC or a studio. The buyer also names the country they live in: where a selling account cannot be opened
// (docs/connect-usd.md, "Where creators can sell"), the page advises against buying, and the buyer must acknowledge that
// they could not sell. A license is not refunded because the declaration was untrue or selling is not available in that
// country (Purchase Terms section 4, Refund Policy section 4). Each declaration is kept (license_declarations) and its id
// travels with the checkout.
import { AppError, type Env } from './env';
import { sellerCountryOpen } from './regions';
import type { Settings } from './settings';
import { now, rid } from './util';

/** Changes whenever the declaration's wording changes, so a stored row says which text the buyer confirmed. */
export const DECLARATION_VERSION = '2026-12-22.connect-1';

export interface Declaration { country: string; selling_supported: boolean; unsupported_ack: boolean }

/** Checks the answers sent with a license purchase. */
export function checkDeclaration(s: Partial<Pick<Settings, 'seller_countries'>>, raw: unknown): Declaration {
  const d = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  if (d.individual !== true) throw new AppError(400, 'Confirm that you are buying the license for yourself as an individual, not for a company, LLC or studio.', 'individual_required');
  const country = String(d.country || '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) throw new AppError(400, 'Choose the country you live in.', 'declaration_country');
  const selling_supported = sellerCountryOpen(s.seller_countries, country);
  const unsupported_ack = d.unsupported_ack === true;
  if (!selling_supported && !unsupported_ack) throw new AppError(400, 'Selling accounts are not available in your country. Confirm that you understand you could not sell games or build skills.', 'declaration_unsupported_ack');
  if (d.truthful !== true) throw new AppError(400, 'Confirm that your answers are true and that the license is not refunded if they are not.', 'declaration_truthful');
  return { country, selling_supported, unsupported_ack: !selling_supported && unsupported_ack };
}

/** Keeps the declaration and returns its id (sent with the checkout). */
export async function recordDeclaration(env: Env, userId: string, plan: string, d: Declaration): Promise<string> {
  const id = 'ld_' + rid(16);
  await env.DB.prepare('INSERT INTO license_declarations (id, user_id, plan, version, country, selling_supported, unsupported_ack, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(id, userId, plan, DECLARATION_VERSION, d.country, d.selling_supported ? 1 : 0, d.unsupported_ack ? 1 : 0, now()).run();
  return id;
}

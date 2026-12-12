// Where paid purchases and creator payouts are open (terms §8, purchases §2, payout policy §3).
//
// Paid purchases: the UK and the EU, where HearthCade registers for VAT before its first sale, and the countries whose
// tax on digital sales by a foreign seller only starts above a registration threshold far over HearthCade's sales
// (Stripe Tax's country pages, 2026-12-12; Stripe's threshold monitoring warns as a country gets close). Countries that
// tax a foreign seller's first digital sale (for example South Korea, India, Mexico, Türkiye, Saudi Arabia, the UAE,
// Chile, Colombia, Kenya) stay closed until HearthCade registers there. Free games are open everywhere.
//
// Creator payouts: countries Wise pays in their own currency through a local transfer from a US business account
// (wise.com "What currencies can I send to and from?", 2026-12-12), limited to the currencies open in
// payout_recipient_currencies. Sanctioned countries are never paid, whatever the setting says.
//
// Both lists are admin settings, so a country opens or closes without a deploy; the legal pages read them too.

export const EU = ['AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE'];
export const SALE_COUNTRIES_DEFAULT = ['GB', ...EU, 'US', 'CA', 'AU', 'NZ', 'JP', 'SG', 'HK', 'TW', 'MY', 'TH', 'PH', 'ID', 'CH', 'LI', 'NO', 'IS', 'ZA'].join(',');
export const PAYOUT_COUNTRIES_DEFAULT = ['GB', ...EU, 'IS', 'LI', 'NO', 'CH', 'US', 'CA', 'AU', 'NZ', 'JP', 'HK', 'SG', 'KR', 'MX', 'IN', 'TR', 'ZA', 'ID', 'MY', 'PH', 'TH', 'VN', 'AE', 'IL'].join(',');
/** Comprehensive US sanctions (OFAC) and the countries Wise and Stripe refuse: never sold to, never paid. */
export const SANCTIONED = ['CU', 'IR', 'KP', 'SY', 'RU', 'BY'];

/** The ISO codes in a comma-separated setting. */
export const countryList = (v: unknown): string[] => String(v || '').toUpperCase().split(/[\s,]+/).filter((c) => /^[A-Z]{2}$/.test(c));

/** Whether a country is in the open list (an empty list opens every country except the sanctioned ones). */
export function countryOpen(list: unknown, country: string): boolean {
  const c = String(country || '').toUpperCase();
  if (!/^[A-Z]{2}$/.test(c) || SANCTIONED.includes(c)) return false;
  const l = countryList(list);
  return !l.length || l.includes(c);
}

/** The country Cloudflare places a request in, or null when the request did not come through Cloudflare (local runs). */
export function requestCountry(req: Request): string | null {
  const cf = (req as unknown as { cf?: { country?: unknown } }).cf;
  if (!cf) return null;
  return typeof cf.country === 'string' ? cf.country.toUpperCase() : '';
}

// Where paid purchases and creator payouts are open (terms §8, payout policy §3).
//
// Paid purchases are open everywhere except where Stripe prohibits any dealings (stripe.com/legal/restricted-businesses,
// "High-Risk Jurisdictions", 2026-12-12): Cuba, Iran, North Korea and Syria, and the Crimea, Donetsk and Luhansk regions
// of Ukraine. Checkout refuses a request Cloudflare places there (country, or ISO 3166-2 region for the three Ukrainian
// regions), and a payment whose billing address is in one of the four countries is refunded in full before anything is
// granted (src/routes/api.ts blockedRefund). Tax is collected where HearthCade is registered (Stripe Tax, setting
// stripe_tax_enabled); there is no tax-based region limit (the owner's decision, 2026-12-12).
//
// Creator payouts: countries Wise pays in their own currency through a local transfer from a US business account
// (wise.com "What currencies can I send to and from?", 2026-12-12), limited to the currencies open in
// payout_recipient_currencies (so Japan, Mexico, India, Indonesia and the UAE are out while JPY, MXN, INR, IDR and AED
// are closed; Hungary stays, paid in EUR by SEPA). Sanctioned countries are never paid, whatever the setting says.
//
// The list is an admin setting, so a country opens or closes without a deploy; the legal pages read it too.

export const EU = ['AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE'];
export const PAYOUT_COUNTRIES_DEFAULT = ['GB', ...EU, 'IS', 'LI', 'NO', 'CH', 'US', 'CA', 'AU', 'NZ', 'HK', 'SG', 'KR', 'TR', 'ZA', 'MY', 'PH', 'TH', 'VN', 'IL'].join(',');
/** Comprehensive US sanctions (OFAC) and the countries Wise and Stripe refuse: never sold to, never paid. */
export const SANCTIONED = ['CU', 'IR', 'KP', 'SY', 'RU', 'BY'];

/** Where Stripe prohibits dealings: whole countries, and ISO 3166-2 regions (Crimea UA-43, Sevastopol UA-40, Donetsk
 *  UA-14, Luhansk UA-09). */
export const STRIPE_PROHIBITED_COUNTRIES = ['CU', 'IR', 'KP', 'SY'];
export const STRIPE_PROHIBITED_REGIONS = ['UA-43', 'UA-40', 'UA-14', 'UA-09'];

/** Where Cloudflare places a request: { country, region } in ISO codes, or null when it did not come through Cloudflare. */
export function requestPlace(req: Request): { country: string; region: string } | null {
  const cf = (req as unknown as { cf?: { country?: unknown; regionCode?: unknown } }).cf;
  if (!cf) return null;
  const country = typeof cf.country === 'string' ? cf.country.toUpperCase() : '';
  const code = typeof cf.regionCode === 'string' ? cf.regionCode.toUpperCase() : '';
  return { country, region: code ? (code.includes('-') ? code : `${country}-${code}`) : '' };
}

/** Whether a place is one where Stripe prohibits dealings. */
export function prohibitedPlace(country: string, region = ''): boolean {
  const c = String(country || '').toUpperCase(), r = String(region || '').toUpperCase();
  return STRIPE_PROHIBITED_COUNTRIES.includes(c) || STRIPE_PROHIBITED_REGIONS.includes(r);
}

/** A billing address in Crimea, Sevastopol, Donetsk or Luhansk: Stripe's address has no ISO region code, so the state
 *  and city are matched by name (Ukrainian, Russian and English spellings) for an address in Ukraine or Russia. */
const PROHIBITED_PLACE_NAMES = /(?:crimea|krym|crimée|крым|крим|sevastopol|sebastopol|севастополь|donetsk|donetska|донецк|донецьк|luhansk|lugansk|luhanska|луганск|луганськ)/i;
export function prohibitedAddress(a: { country?: unknown; state?: unknown; city?: unknown } | null | undefined): boolean {
  const country = String(a?.country || '').toUpperCase();
  if (prohibitedPlace(country)) return true;
  if (country !== 'UA' && country !== 'RU') return false;
  return PROHIBITED_PLACE_NAMES.test(`${a?.state || ''} ${a?.city || ''}`);
}

/** The ISO codes in a comma-separated setting. */
export const countryList = (v: unknown): string[] => String(v || '').toUpperCase().split(/[\s,]+/).filter((c) => /^[A-Z]{2}$/.test(c));

/** Whether a country is in the open list (an empty list opens every country except the sanctioned ones). */
export function countryOpen(list: unknown, country: string): boolean {
  const c = String(country || '').toUpperCase();
  if (!/^[A-Z]{2}$/.test(c) || SANCTIONED.includes(c)) return false;
  const l = countryList(list);
  return !l.length || l.includes(c);
}

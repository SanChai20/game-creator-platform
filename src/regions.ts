// Where paid purchases and creators' selling accounts are open (terms §8, selling and payout policy §1).
//
// Paid purchases are open everywhere except where Stripe prohibits any dealings (stripe.com/legal/restricted-businesses,
// "High-Risk Jurisdictions", 2026-12-12): Cuba, Iran, North Korea and Syria, and the Crimea, Donetsk and Luhansk regions
// of Ukraine. Checkout refuses a request Cloudflare places there (country, or ISO 3166-2 region for the three Ukrainian
// regions), and a payment whose billing address is in one of the four countries is refunded in full before anything is
// granted (src/services/orders.ts).
//
// Creators sell on their own Stripe accounts, so where they can sell is where Stripe opens an Express account for this
// platform: src/seller-countries.js says which countries and why some are left out. The admin setting `seller_countries`
// narrows that list without a deploy; the license page and the legal pages read it too.
import { SELLER_COUNTRIES, sellerCountrySupported } from './seller-countries.js';

export const SELLER_COUNTRIES_DEFAULT = SELLER_COUNTRIES.map(([c]) => c).join(',');
/** Comprehensive US sanctions (OFAC) and the countries Stripe refuses: never sold to, never a selling account. */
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

/** The countries a selling account can be opened in now: the admin's list, never more than the platform supports. */
export function sellerCountries(list: unknown): string[] {
  const l = countryList(list), all = SELLER_COUNTRIES.map(([c]) => c).filter((c) => !SANCTIONED.includes(c));
  return l.length ? all.filter((c) => l.includes(c)) : all;
}

/** Whether a creator who lives in this country can open a selling account now. */
export function sellerCountryOpen(list: unknown, country: string): boolean {
  const c = String(country || '').toUpperCase();
  return sellerCountrySupported(c) && sellerCountries(list).includes(c);
}

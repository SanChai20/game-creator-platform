// Where creator payouts are open (terms §8, payout policy §3). Paid purchases are open everywhere except sanctioned
// countries (the owner's decision, 2026-12-12): tax is collected where HearthCade is registered (Stripe Tax, setting
// stripe_tax_enabled), and Stripe's threshold monitoring warns where a registration may become due.
//
// Creator payouts: countries Wise pays in their own currency through a local transfer from a US business account
// (wise.com "What currencies can I send to and from?", 2026-12-12), limited to the currencies open in
// payout_recipient_currencies. Sanctioned countries are never paid, whatever the setting says.
//
// The list is an admin setting, so a country opens or closes without a deploy; the legal pages read it too.

export const EU = ['AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE'];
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

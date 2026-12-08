// Where a creator's bank account can be for Stripe payouts. HearthCade is a US platform paying creators with separate
// charges and transfers, so Stripe can transfer only to connected accounts in the US, the UK, the EEA, Canada and
// Switzerland (docs.stripe.com/connect/connect-cross-border-payouts). Global Payouts, the route to other countries, needs
// a US representative on the platform account, which HearthCade does not have. Creators elsewhere use the manual method.
export const PAYOUT_COUNTRIES = [
  ['US', 'United States'], ['GB', 'United Kingdom'], ['CA', 'Canada'], ['CH', 'Switzerland'],
  ['AT', 'Austria'], ['BE', 'Belgium'], ['BG', 'Bulgaria'], ['HR', 'Croatia'], ['CY', 'Cyprus'], ['CZ', 'Czechia'],
  ['DK', 'Denmark'], ['EE', 'Estonia'], ['FI', 'Finland'], ['FR', 'France'], ['DE', 'Germany'], ['GR', 'Greece'],
  ['HU', 'Hungary'], ['IE', 'Ireland'], ['IT', 'Italy'], ['LV', 'Latvia'], ['LI', 'Liechtenstein'], ['LT', 'Lithuania'],
  ['LU', 'Luxembourg'], ['MT', 'Malta'], ['NL', 'Netherlands'], ['NO', 'Norway'], ['PL', 'Poland'], ['PT', 'Portugal'],
  ['RO', 'Romania'], ['SK', 'Slovakia'], ['SI', 'Slovenia'], ['ES', 'Spain'], ['SE', 'Sweden'],
];
export const PLATFORM_COUNTRY = 'US';
export const payoutCountrySupported = (country) => PAYOUT_COUNTRIES.some(([c]) => c === country);

/**
 * The Accounts v2 configuration for a creator's payout account. In the platform's own country the creator is a
 * recipient that only receives Transfers. Anywhere else Stripe refuses stripe_transfers unless card_payments is also
 * requested (capability_not_available_without_other_capability), which puts the account on the full service agreement
 * that cross-border transfers need. HearthCade still charges every buyer itself; the creator never takes card payments.
 */
export function payoutAccountConfiguration(country) {
  const recipient = { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } };
  // 5816 is Digital Goods: Games. Setting it here spares the creator the industry question in onboarding.
  return country === PLATFORM_COUNTRY ? { recipient } : { merchant: { mcc: '5816', capabilities: { card_payments: { requested: true } } }, recipient };
}

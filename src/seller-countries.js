// Where a creator can open their selling account. Creators sell with Stripe direct charges on their own connected account
// (docs/stripe.md), so the money settles in the creator's own country and currency and Stripe pays it out to their bank
// there: no cross-border transfer from the platform is involved, and a US platform can create Express accounts in most
// countries Stripe supports (docs.stripe.com/connect/express-accounts, stripe.com/global).
// Stripe's US Express Dashboard lists 42 countries (these 40 plus AE and TH), but HearthCade opens 40 on purpose:
//   BR  a platform outside Brazil cannot collect application fees from Brazilian accounts (docs.stripe.com/connect/direct-charges, Collect fees)
//   IN  Stripe India is invite only, and Indian accounts cannot sell abroad through a foreign platform
//   AE  Stripe UAE requires a UAE trade license / company entity and does not support `entity_type: 'individual'`; Express onboarding is not self-serve (support.stripe.com/questions/connect-availability-in-the-uae)
//   TH  Stripe prohibits US platforms from collecting `application_fee_amount` on Direct Charges for Thai connected accounts; Express onboarding is not self-serve (support.stripe.com/questions/stripe-thailand-support-for-marketplace)
//   MY  US platforms cannot offer full-service Express onboarding or collect cross-border `application_fee_amount` for Malaysian accounts (Settings, Connect, Onboarding options, Countries)
// Each country here must also be turned on for onboarding in the Stripe Dashboard (Settings, Connect, Onboarding options,
// Countries), or Stripe refuses to create the account.
export const SELLER_COUNTRIES = [
  ['US', 'United States'], ['GB', 'United Kingdom'], ['CA', 'Canada'], ['AU', 'Australia'], ['NZ', 'New Zealand'],
  ['HK', 'Hong Kong'], ['JP', 'Japan'], ['SG', 'Singapore'], ['MX', 'Mexico'],
  ['CH', 'Switzerland'], ['GI', 'Gibraltar'],
  ['AT', 'Austria'], ['BE', 'Belgium'], ['BG', 'Bulgaria'], ['HR', 'Croatia'], ['CY', 'Cyprus'], ['CZ', 'Czechia'],
  ['DK', 'Denmark'], ['EE', 'Estonia'], ['FI', 'Finland'], ['FR', 'France'], ['DE', 'Germany'], ['GR', 'Greece'],
  ['HU', 'Hungary'], ['IE', 'Ireland'], ['IT', 'Italy'], ['LV', 'Latvia'], ['LI', 'Liechtenstein'], ['LT', 'Lithuania'],
  ['LU', 'Luxembourg'], ['MT', 'Malta'], ['NL', 'Netherlands'], ['NO', 'Norway'], ['PL', 'Poland'], ['PT', 'Portugal'],
  ['RO', 'Romania'], ['SK', 'Slovakia'], ['SI', 'Slovenia'], ['ES', 'Spain'], ['SE', 'Sweden'],
];
export const sellerCountrySupported = (country) => SELLER_COUNTRIES.some(([c]) => c === country);

/**
 * The Accounts v2 configuration of a creator's selling account: a merchant that takes card payments (Stripe adds the
 * payouts to their own bank). MCC 5816 is Digital Goods: Games, which spares the creator the industry question.
 */
export function sellerAccountConfiguration() {
  return { merchant: { mcc: '5816', capabilities: { card_payments: { requested: true } } } };
}

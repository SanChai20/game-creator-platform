// Stripe payout countries: a US platform can transfer only to connected accounts in the US, UK, EEA, Canada and
// Switzerland, and outside the US Stripe refuses stripe_transfers without card_payments.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PAYOUT_COUNTRIES, payoutAccountConfiguration, payoutCountrySupported } from '../src/payout-countries.js';

const EEA = 'AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE NO LI'.split(' ');

test('the list is exactly the cross-border regions Stripe pays from a US platform', () => {
  const codes = PAYOUT_COUNTRIES.map(([c]) => c);
  assert.equal(new Set(codes).size, codes.length);
  assert.deepEqual([...codes].sort(), ['US', 'GB', 'CA', 'CH', ...EEA].sort());
  for (const c of ['JP', 'AU', 'SG', 'HK', 'CN', 'MX', 'BR', 'IN']) assert.equal(payoutCountrySupported(c), false, c);
});

test('US creators are transfer-only recipients; others also request card_payments', () => {
  assert.deepEqual(payoutAccountConfiguration('US'), { recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } } });
  for (const c of ['GB', 'DE', 'CA', 'CH']) {
    const cfg = payoutAccountConfiguration(c);
    assert.equal(cfg.merchant.capabilities.card_payments.requested, true, c);
    assert.equal(cfg.recipient.capabilities.stripe_balance.stripe_transfers.requested, true, c);
  }
});

test('the server refuses other countries and the web picker offers only these', async () => {
  const { readFile } = await import('node:fs/promises');
  const api = await readFile(new URL('../src/routes/api.ts', import.meta.url), 'utf8');
  assert.match(api, /if \(!payoutCountrySupported\(country\)\) throw bad\(/);
  assert.match(api, /configuration: payoutAccountConfiguration\(country\)/);
  const web = await readFile(new URL('../web/src/pages/Earnings.tsx', import.meta.url), 'utf8');
  assert.match(web, /const COUNTRIES = PAYOUT_COUNTRIES;/);
});

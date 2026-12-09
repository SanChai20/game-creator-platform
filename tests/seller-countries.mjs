// Where creators can open a selling account, and what that account asks Stripe for (src/seller-countries.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SELLER_COUNTRIES, sellerAccountConfiguration, sellerCountrySupported } from '../src/seller-countries.js';

test('creators in Hong Kong, Japan, Singapore and Australia can sell; Brazil, India, the UAE and Thailand cannot yet', () => {
  for (const c of ['US', 'GB', 'HK', 'JP', 'SG', 'AU', 'NZ', 'MX', 'MY', 'DE', 'CH']) assert.equal(sellerCountrySupported(c), true, c);
  for (const c of ['BR', 'IN', 'AE', 'TH', 'CN', 'xx', '']) assert.equal(sellerCountrySupported(c), false, c);
  assert.equal(new Set(SELLER_COUNTRIES.map(([c]) => c)).size, SELLER_COUNTRIES.length);
});

test('a selling account is a merchant taking card payments, never a transfer recipient', () => {
  const cfg = sellerAccountConfiguration();
  assert.deepEqual(cfg, { merchant: { mcc: '5816', capabilities: { card_payments: { requested: true } } } });
  assert.equal('recipient' in cfg, false);
});

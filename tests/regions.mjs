// Where paid purchases and creator payouts are open (src/regions.ts, terms §8).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
register('./ts-hook.mjs', import.meta.url);
const { countryOpen, countryList, requestCountry, SALE_COUNTRIES_DEFAULT, PAYOUT_COUNTRIES_DEFAULT, SANCTIONED } = await import('../src/regions.ts');
const { payoutCountryOpen } = await import('../src/payouts.ts');

test('paid purchases open in the UK, the EU and threshold countries, not where the first sale needs a tax registration', () => {
  for (const c of ['GB', 'DE', 'IE', 'US', 'CA', 'AU', 'JP']) assert.ok(countryOpen(SALE_COUNTRIES_DEFAULT, c), c);
  for (const c of ['KR', 'IN', 'MX', 'TR', 'SA', 'AE', 'CL', 'KE', 'BR', 'CN', 'XX', 'T1', '']) assert.ok(!countryOpen(SALE_COUNTRIES_DEFAULT, c), c);
});

test('sanctioned countries are never open, even with an empty list', () => {
  for (const c of SANCTIONED) { assert.ok(!countryOpen('', c)); assert.ok(!countryOpen(c, c)); }
  assert.ok(countryOpen('', 'BR'));
  assert.deepEqual(countryList(' gb, de ,x1,fra'), ['GB', 'DE']);
});

test('payouts open where Wise pays locally, and mainland China only with Alipay on', () => {
  const s = { payout_countries: PAYOUT_COUNTRIES_DEFAULT, payout_alipay_enabled: false };
  for (const c of ['GB', 'FR', 'US', 'KR', 'IN', 'IL', 'NO']) assert.ok(payoutCountryOpen(s, c), c);
  for (const c of ['CN', 'BR', 'NG', 'RU', 'IR']) assert.ok(!payoutCountryOpen(s, c), c);
  assert.ok(payoutCountryOpen({ ...s, payout_alipay_enabled: true }, 'CN'));
});

test('the buyer country comes from Cloudflare, and a local request is not checked', () => {
  assert.equal(requestCountry(new Request('https://x.test/')), null);
  const r = new Request('https://x.test/'); Object.defineProperty(r, 'cf', { value: { country: 'kr' } });
  assert.equal(requestCountry(r), 'KR');
});

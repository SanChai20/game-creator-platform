// Where creator payouts are open (src/regions.ts, terms §8).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
register('./ts-hook.mjs', import.meta.url);
const { countryOpen, countryList, PAYOUT_COUNTRIES_DEFAULT, SANCTIONED, prohibitedPlace, prohibitedAddress, requestPlace } = await import('../src/regions.ts');
const { payoutCountryOpen } = await import('../src/payouts.ts');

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

test('purchases are refused only where Stripe prohibits dealings', () => {
  for (const c of ['CU', 'IR', 'KP', 'SY']) assert.ok(prohibitedPlace(c), c);
  for (const r of ['UA-43', 'UA-40', 'UA-14', 'UA-09']) assert.ok(prohibitedPlace('UA', r), r);
  for (const c of ['GB', 'US', 'CN', 'KR', 'UA', 'BR', '']) assert.ok(!prohibitedPlace(c, c === 'UA' ? 'UA-30' : ''), c);
});

test('the place comes from Cloudflare, and a local request is not checked', () => {
  assert.equal(requestPlace(new Request('https://x.test/')), null);
  const r = new Request('https://x.test/'); Object.defineProperty(r, 'cf', { value: { country: 'ua', regionCode: '43' } });
  assert.deepEqual(requestPlace(r), { country: 'UA', region: 'UA-43' });
});

test('a billing address in a prohibited place is caught by country, or by region name in Ukraine and Russia', () => {
  assert.ok(prohibitedAddress({ country: 'IR', city: 'Tehran' }));
  assert.ok(prohibitedAddress({ country: 'UA', state: 'Donetska oblast' }));
  assert.ok(prohibitedAddress({ country: 'RU', state: 'Республика Крым' }));
  assert.ok(prohibitedAddress({ country: 'UA', city: 'Sevastopol' }));
  assert.ok(!prohibitedAddress({ country: 'UA', state: 'Kyiv' }));
  assert.ok(!prohibitedAddress({ country: 'GB', city: 'Donetsk Road' }));
  assert.ok(!prohibitedAddress(null));
});

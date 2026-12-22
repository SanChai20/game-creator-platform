// Where paid purchases and creators' selling accounts are open (src/regions.ts, terms §8, selling and payout policy §1).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
register('./ts-hook.mjs', import.meta.url);
const { countryList, sellerCountries, sellerCountryOpen, SELLER_COUNTRIES_DEFAULT, SANCTIONED, prohibitedPlace, prohibitedAddress, requestPlace } = await import('../src/regions.ts');

test('a selling account is never opened in a sanctioned country, whatever the admin setting says', () => {
  for (const c of SANCTIONED) { assert.ok(!sellerCountryOpen('', c), c); assert.ok(!sellerCountryOpen(c, c), c); }
  assert.deepEqual(countryList(' gb, de ,x1,fra'), ['GB', 'DE']);
});

test('selling accounts open where Stripe opens one for this platform; the admin setting only narrows the list', async () => {
  for (const c of ['GB', 'FR', 'HU', 'US', 'JP', 'HK', 'SG', 'MX']) assert.ok(sellerCountryOpen(SELLER_COUNTRIES_DEFAULT, c), c);
  // Stripe takes no application fee from Brazilian accounts, and opens none for this platform in the others
  for (const c of ['CN', 'BR', 'IN', 'AE', 'NG', 'RU', 'IR', '', 'xx']) assert.ok(!sellerCountryOpen(SELLER_COUNTRIES_DEFAULT, c), c);
  assert.deepEqual(sellerCountries(''), sellerCountries(SELLER_COUNTRIES_DEFAULT), 'an empty setting is the built-in list');
  assert.deepEqual(sellerCountries('us, gb, cn'), ['GB', 'US'].sort((a, b) => SELLER_COUNTRIES_DEFAULT.indexOf(a) - SELLER_COUNTRIES_DEFAULT.indexOf(b)), 'a country outside the built-in list cannot be added');
  assert.ok(sellerCountryOpen('us', 'us') && !sellerCountryOpen('us', 'GB'));
  const { SETTING_DEFS } = await import('../src/settings.ts');
  assert.equal(SETTING_DEFS.seller_countries.public, true, 'the license page and the policy read it');
  assert.equal(SETTING_DEFS.seller_countries.v, SELLER_COUNTRIES_DEFAULT);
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

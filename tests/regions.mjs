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
  for (const c of ['GB', 'FR', 'HU', 'US', 'KR', 'IL', 'NO', 'VN']) assert.ok(payoutCountryOpen(s, c), c);
  // closed with their currencies (owner's rule 2026-12-12: only sandbox-passed currencies)
  for (const c of ['CN', 'BR', 'NG', 'RU', 'IR', 'IN', 'JP', 'MX', 'ID', 'AE']) assert.ok(!payoutCountryOpen(s, c), c);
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

test('payout currencies: only the sandbox-passed ones are open by default (owner\'s rule 2026-12-12)', async () => {
  const { SETTING_DEFS } = await import('../src/settings.ts');
  const open = SETTING_DEFS.payout_recipient_currencies.v.split(',');
  assert.equal(open.length, 23);
  for (const c of ['INR', 'JPY', 'MXN', 'IDR', 'HUF', 'AED', 'BRL', 'CNY']) assert.ok(!open.includes(c), c);
  assert.equal(SETTING_DEFS.payout_recipient_currencies.public, true, 'the payout form and policy read it');
});

// Where creator payouts are open (src/regions.ts, terms §8).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
register('./ts-hook.mjs', import.meta.url);
const { countryOpen, countryList, PAYOUT_COUNTRIES_DEFAULT, SANCTIONED } = await import('../src/regions.ts');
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

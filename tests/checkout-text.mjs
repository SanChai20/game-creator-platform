// The seller-of-record note under Stripe Checkout's Pay button (src/checkout-text.ts): labelled Markdown links, never
// raw URLs, and the note in every web app language.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sellerNote, CHECKOUT_LOCALE } from '../src/checkout-text.ts';
import { LANGS } from '../web/src/i18n/langs.ts';

const o = { brand: 'HearthCade', operator: 'Horylo LLC', origin: 'https://hearthcade.com' };

test('every language names the seller and links the terms and refund policy with labels', () => {
  for (const { code: l } of LANGS) {
    const n = sellerNote(l, o);
    assert.ok(n.includes('Horylo LLC'), l);
    assert.match(n, /\[[^\]]+\]\(https:\/\/hearthcade\.com\/legal\/terms\)/, l);
    assert.match(n, /\[[^\]]+\]\(https:\/\/hearthcade\.com\/legal\/refunds\)/, l);
    assert.doesNotMatch(n.replace(/\]\([^)]+\)/g, ']'), /https?:\/\//, `${l}: a bare URL`);
    assert.ok(CHECKOUT_LOCALE[l], l);
  }
});

test('a creator sale names the creator as the seller, in every language', () => {
  for (const { code: l } of LANGS) {
    const n = sellerNote(l, { ...o, creator: 'Pixel Forge', waiver: true });
    assert.ok(n.includes('Pixel Forge'), l);
    assert.ok(n.includes('Horylo LLC'), l);   // the operator of the marketplace is still named
    assert.match(n, /14/, `${l}: the withdrawal waiver`);
  }
  assert.match(sellerNote('en', { ...o, creator: 'Pixel Forge' }), /^Sold by Pixel Forge/);
  assert.doesNotMatch(sellerNote('en', { ...o, creator: 'Pixel Forge' }), /the seller of this purchase/);
  // a creator name cannot inject a link either
  assert.ok(!sellerNote('en', { ...o, creator: 'X](https://evil.example)[' }).includes('](https://evil.example)'));
});

test('skill and gift notes; a friend name cannot break the links', () => {
  assert.match(sellerNote('en', { ...o, skill: true }), /Build skills are non-refundable\./);
  const g = sellerNote('en', { ...o, giftFor: 'Ann](https://evil.example)[' });
  assert.ok(!g.includes('](https://evil.example)'));
  assert.match(g, /gift for Ann/);
});

test('the empty console card no longer shows the sample agent prompt', () => {
  const src = readFileSync(new URL('../web/src/pages/Console.tsx', import.meta.url), 'utf8');
  assert.ok(!src.includes('starterPrompt'));
});

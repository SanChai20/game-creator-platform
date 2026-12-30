// The seller note under Stripe Checkout's Pay button (src/checkout-text.ts): labelled Markdown links, never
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

test('a creator sale names the creator as the seller the payment goes to, in every language; a creator license names Horylo LLC', () => {
  // docs/connect-usd.md: a game, gift or build skill is a payment on the creator's own selling account
  const sold = {
    en: /^Sold by Pixel Forge, an independent creator on HearthCade \(operated by Horylo LLC\)\. Your payment goes directly to Pixel Forge\./,
    zh: /独立创作者 Pixel Forge 出售，你的付款直接付给 Pixel Forge/,
    'zh-TW': /獨立創作者 Pixel Forge 出售，你的款項直接付給 Pixel Forge/,
    ja: /独立クリエイター Pixel Forge が販売しています。お支払いは Pixel Forge に直接届きます/,
    ko: /독립 크리에이터 Pixel Forge이\(가\) 판매합니다\. 결제 금액은 Pixel Forge에게 바로 지급됩니다/,
    es: /^Lo vende Pixel Forge, creador independiente en HearthCade \(operado por Horylo LLC\)\. El pago va directamente a Pixel Forge/,
  };
  const platformSells = {
    en: /Horylo LLC, the seller of this purchase/,
    zh: /Horylo LLC 是本次购买的销售方/,
    'zh-TW': /Horylo LLC 是本次購買的銷售方/,
    ja: /Horylo LLC がこの購入の販売者です/,
    ko: /Horylo LLC이\(가\) 이 구매의 판매자입니다/,
    es: /Horylo LLC, el vendedor de esta compra/,
  };
  for (const { code: l } of LANGS) {
    const n = sellerNote(l, { ...o, creator: 'Pixel Forge', waiver: true });
    assert.match(n, sold[l], `${l}: the creator sells`);
    assert.doesNotMatch(n, platformSells[l], `${l}: HearthCade is not the seller of a creator's game`);
    assert.match(n, /14/, `${l}: the withdrawal waiver`);
    const own = sellerNote(l, o);
    assert.match(own, platformSells[l], `${l}: a creator license is HearthCade's own sale`);
    assert.doesNotMatch(own, sold[l], l);
  }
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

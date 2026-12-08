// The seller-of-record note under Stripe Checkout's Pay button (custom_text.submit), in the six web app languages.
// Stripe renders Markdown links in custom text (docs.stripe.com/payments/checkout/custom-components "Customize text"),
// so the terms and the refund policy show as two labelled links instead of raw URLs.
import type { Lang } from '../web/src/i18n/langs';

type Note = { seller: (brand: string, op: string) => string; skill: string; gift: (to: string) => string; terms: string; refunds: string };

const NOTE: Record<Lang, Note> = {
  en: { seller: (b, o) => `${b} is developed and operated by ${o}, the seller of this purchase.`, skill: 'Build skills are non-refundable.', gift: (to) => `This is a gift for ${to}: gifts are non-refundable.`, terms: 'Terms', refunds: 'Refund policy' },
  zh: { seller: (b, o) => `${b} 由 ${o} 开发和运营，${o} 是本次购买的销售方。`, skill: '构建技能不可退款。', gift: (to) => `这是送给 ${to} 的礼物：赠送的游戏不可退款。`, terms: '条款', refunds: '退款政策' },
  'zh-TW': { seller: (b, o) => `${b} 由 ${o} 開發和營運，${o} 是本次購買的銷售方。`, skill: '構建技能不可退款。', gift: (to) => `這是送給 ${to} 的禮物：贈送的遊戲不可退款。`, terms: '條款', refunds: '退款政策' },
  ja: { seller: (b, o) => `${b} は ${o} が開発・運営しており、${o} がこの購入の販売者です。`, skill: 'ビルドスキルは返金できません。', gift: (to) => `${to} へのギフトです。ギフトは返金できません。`, terms: '利用規約', refunds: '返金ポリシー' },
  ko: { seller: (b, o) => `${b}은(는) ${o}이(가) 개발하고 운영하며, ${o}이(가) 이 구매의 판매자입니다.`, skill: '빌드 스킬은 환불되지 않습니다.', gift: (to) => `${to}님에게 보내는 선물입니다. 선물은 환불되지 않습니다.`, terms: '이용약관', refunds: '환불 정책' },
  es: { seller: (b, o) => `${b} está desarrollado y operado por ${o}, el vendedor de esta compra.`, skill: 'Las habilidades de creación no son reembolsables.', gift: (to) => `Es un regalo para ${to}: los regalos no son reembolsables.`, terms: 'Términos', refunds: 'Política de reembolso' },
};

/** Stripe Checkout locales for the web app languages (docs.stripe.com/api/checkout/sessions/create#locale). */
export const CHECKOUT_LOCALE: Record<Lang, string> = { en: 'en', zh: 'zh', 'zh-TW': 'zh-TW', ja: 'ja', ko: 'ko', es: 'es' };

// Square brackets in a name would break the Markdown link syntax around it.
const plain = (s: string) => s.replace(/[[\]()]/g, '');

export function sellerNote(lang: Lang, o: { brand: string; operator: string; origin: string; skill?: boolean; giftFor?: string }): string {
  const n = NOTE[lang] || NOTE.en;
  return [
    n.seller(o.brand, o.operator),
    o.skill ? n.skill : '',
    o.giftFor ? n.gift(plain(o.giftFor)) : '',
    `[${n.terms}](${o.origin}/legal/terms) · [${n.refunds}](${o.origin}/legal/refunds)`,
  ].filter(Boolean).join(lang === 'zh' || lang === 'zh-TW' || lang === 'ja' ? '' : ' ');
}

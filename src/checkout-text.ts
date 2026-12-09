// The note under Stripe Checkout's Pay button (custom_text.submit), in the six web app languages. It names the seller:
// Horylo LLC for a creator license (the platform's own sale), the creator for a game, gift or build skill (a direct charge
// on the creator's Stripe account, docs/stripe.md). Stripe renders Markdown links in custom text
// (docs.stripe.com/payments/checkout/custom-components "Customize text"), so the terms and the refund policy show as two
// labelled links instead of raw URLs.
import type { Lang } from '../web/src/i18n/langs';

type Note = {
  platform: (brand: string, op: string) => string;
  creator: (creator: string, brand: string, op: string) => string;
  waiver: string; skill: string; gift: (to: string) => string; terms: string; refunds: string;
};

const NOTE: Record<Lang, Note> = {
  en: {
    platform: (b, o) => `${b} is developed and operated by ${o}, the seller of this purchase.`,
    creator: (c, b, o) => `Sold by ${c}, an independent creator on ${b} (operated by ${o}). You pay ${c} directly through Stripe.`,
    waiver: 'You asked for access right away, so the 14-day right to cancel no longer applies.',
    skill: 'Build skills are non-refundable.', gift: (to) => `This is a gift for ${to}: gifts are non-refundable.`, terms: 'Terms', refunds: 'Refund policy',
  },
  zh: {
    platform: (b, o) => `${b} 由 ${o} 开发和运营，${o} 是本次购买的销售方。`,
    creator: (c, b, o) => `本商品由 ${b}（由 ${o} 运营）上的独立创作者 ${c} 出售，你通过 Stripe 直接付款给 ${c}。`,
    waiver: '你已要求立即获得内容，因此不再适用 14 天内取消的权利。',
    skill: '构建技能不可退款。', gift: (to) => `这是送给 ${to} 的礼物：赠送的游戏不可退款。`, terms: '条款', refunds: '退款政策',
  },
  'zh-TW': {
    platform: (b, o) => `${b} 由 ${o} 開發和營運，${o} 是本次購買的銷售方。`,
    creator: (c, b, o) => `本商品由 ${b}（由 ${o} 營運）上的獨立創作者 ${c} 出售，你透過 Stripe 直接付款給 ${c}。`,
    waiver: '你已要求立即取得內容，因此不再適用 14 天內取消的權利。',
    skill: '構建技能不可退款。', gift: (to) => `這是送給 ${to} 的禮物：贈送的遊戲不可退款。`, terms: '條款', refunds: '退款政策',
  },
  ja: {
    platform: (b, o) => `${b} は ${o} が開発・運営しており、${o} がこの購入の販売者です。`,
    creator: (c, b, o) => `${b}（運営：${o}）の独立クリエイター ${c} が販売しています。お支払いは Stripe を通じて ${c} に直接届きます。`,
    waiver: 'すぐに利用することを選んだため、14 日間の撤回権は適用されません。',
    skill: 'ビルドスキルは返金できません。', gift: (to) => `${to} へのギフトです。ギフトは返金できません。`, terms: '利用規約', refunds: '返金ポリシー',
  },
  ko: {
    platform: (b, o) => `${b}은(는) ${o}이(가) 개발하고 운영하며, ${o}이(가) 이 구매의 판매자입니다.`,
    creator: (c, b, o) => `${b}(운영: ${o})의 독립 크리에이터 ${c}이(가) 판매합니다. 결제 금액은 Stripe를 통해 ${c}에게 바로 지급됩니다.`,
    waiver: '바로 이용하기를 요청하셨으므로 14일 이내 청약 철회 권리가 적용되지 않습니다.',
    skill: '빌드 스킬은 환불되지 않습니다.', gift: (to) => `${to}님에게 보내는 선물입니다. 선물은 환불되지 않습니다.`, terms: '이용약관', refunds: '환불 정책',
  },
  es: {
    platform: (b, o) => `${b} está desarrollado y operado por ${o}, el vendedor de esta compra.`,
    creator: (c, b, o) => `Lo vende ${c}, creador independiente en ${b} (operado por ${o}). Pagas directamente a ${c} a través de Stripe.`,
    waiver: 'Pediste acceso inmediato, así que el derecho a cancelar en 14 días ya no se aplica.',
    skill: 'Las habilidades de creación no son reembolsables.', gift: (to) => `Es un regalo para ${to}: los regalos no son reembolsables.`, terms: 'Términos', refunds: 'Política de reembolso',
  },
};

/** Stripe Checkout locales for the web app languages (docs.stripe.com/api/checkout/sessions/create#locale). */
export const CHECKOUT_LOCALE: Record<Lang, string> = { en: 'en', zh: 'zh', 'zh-TW': 'zh-TW', ja: 'ja', ko: 'ko', es: 'es' };

// Square brackets in a name would break the Markdown link syntax around it.
const plain = (s: string) => s.replace(/[[\]()]/g, '').trim();

/**
 * The note for one checkout. `creator`: the creator's name when a creator sells (a game, a gift or a build skill), absent
 * for a creator license, which the platform sells itself. `waiver`: the buyer asked for immediate access on the site.
 */
export function sellerNote(lang: Lang, o: { brand: string; operator: string; origin: string; creator?: string; waiver?: boolean; skill?: boolean; giftFor?: string }): string {
  const n = NOTE[lang] || NOTE.en;
  const creator = o.creator ? plain(o.creator).slice(0, 60) || 'the creator' : '';
  return [
    creator ? n.creator(creator, o.brand, o.operator) : n.platform(o.brand, o.operator),
    o.waiver ? n.waiver : '',
    o.skill ? n.skill : '',
    o.giftFor ? n.gift(plain(o.giftFor)) : '',
    `[${n.terms}](${o.origin}/legal/terms) · [${n.refunds}](${o.origin}/legal/refunds)`,
  ].filter(Boolean).join(lang === 'zh' || lang === 'zh-TW' || lang === 'ja' ? '' : ' ');
}

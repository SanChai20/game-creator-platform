// The violation categories an admin takes a game down for (src/takedown.ts VIOLATIONS, AGENTS.md), for the Games
// takedown dialog and the risk review's content findings.
import { t } from '../lib';

/** Violation categories (src/takedown.ts VIOLATIONS, AGENTS.md): what was wrong decides removal and refunds. */
export const VIOLATION_CATEGORIES = (): [string, string, 'serious' | 'buyer_harm' | 'minor'][] => [
  ['illegal', t('Illegal content', '违法内容'), 'serious'],
  ['infringing', t('Infringes someone\'s rights', '侵权'), 'serious'],
  ['fraud', t('Fraud: does not work as sold', '诈骗：无法按描述游玩'), 'serious'],
  ['malware', t('Malware or phishing', '恶意软件或钓鱼'), 'serious'],
  ['hate', t('Hateful content', '仇恨内容'), 'serious'],
  ['undeclared_mature', t('Adult content not declared', '未申报的成人内容'), 'buyer_harm'],
  ['misleading', t('Misleading listing', '商品页误导'), 'buyer_harm'],
  ['broken', t('A core feature is broken', '核心功能损坏'), 'buyer_harm'],
  ['offplatform_money', t('Real money outside the platform', '平台外真钱交易'), 'buyer_harm'],
  ['minor', t('Minor, can be fixed', '轻微违规，可修正'), 'minor'],
];
export const violationEffect = (sev: string) => sev === 'serious'
  ? t('Removed. Buyers of the last 60 days are refunded from the creator\'s selling account, and the platform gives back its commission on those sales.', '移除。近 60 天内的买家全额退款，款项从创作者的收款商户账户支付，平台退回这些销售的抽成。')
  : sev === 'buyer_harm'
    ? t('Taken offline until a fixed, newer version is published. Buyers of the last 60 days are refunded from the creator\'s selling account, and the platform gives back its commission; older buyers keep playing.', '下线，直到发布修正后的新版本。近 60 天内的买家全额退款，款项从创作者的收款商户账户支付，平台退回抽成；更早的买家照常可玩。')
    : t('Taken offline until a fixed version is published. Nothing is refunded; buyers keep playing.', '下线，直到发布修正后的新版本。不退款，已购玩家照常可玩。');

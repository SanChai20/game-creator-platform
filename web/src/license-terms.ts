import { t, usd, type Config } from './lib';

export function releaseTerms(s: Config['settings']) {
  const base = Number(s.publish_cap_base);
  const extra = Number(s.publish_cap_per_good);
  const max = Math.max(base, Number(s.publish_cap_max) || base);
  if (!Number.isFinite(base)) return t('Publish games within the platform’s release limits.', '按平台发布额度上线游戏。');
  if (base <= 0) return t('No rolling 7-day quota on new releases.', '新游戏首发没有滚动 7 天配额。');
  if (extra > 0 && max > base) {
    return t('Start with {base} new releases per rolling 7 days. Each well-rated live game adds {extra}, up to {max}. Updates use no slots.',
      '每连续 7 天可首发 {base} 款。每款达到好评标准的在架游戏增加 {extra} 个名额，最多 {max} 款。已发布游戏的更新不占名额。', { base, extra, max });
  }
  return t('Up to {base} new releases per rolling 7 days. Updates use no slots.', '每连续 7 天最多首发 {base} 款。已发布游戏的更新不占名额。', { base });
}

export function gameCommission(s: Config['settings']) {
  const cut = s.platform_fee_percent, open = s.platform_fee_open_percent;
  const commission = open == null || open === cut
    ? t('The platform keeps {cut}% of each sale', '平台从每笔销售中收取 {cut}%', { cut })
    : t('The platform keeps {cut}% of each game sale, {open}% on games that share their build skill for free', '平台从每笔游戏销售中收取 {cut}%，免费分享构建技能的游戏收取 {open}%。', { cut, open });
  const pct = Number(s.sale_processing_percent) || 0, fixed = Number(s.sale_processing_fixed_cents) || 0;
  if (!pct && !fixed) return commission;
  return [commission, t('Additional processing fee per sale is {pct}% plus {fixed}.', '每笔交易另收 {pct}% 加 {fixed} 的处理费。', { pct, fixed: usd(fixed) })].join(' · ');
}

// The legal documents' titles in the reader's language, without their text (the shell's footer links to two of them).
import { t } from './lib';
import type { LegalDoc } from './legal-docs';

export const legalTitle = (d: LegalDoc) => ({
  terms: t('Terms of service', '服务条款'), purchases: t('Purchase terms', '购买条款'), refunds: t('Refund policy', '退款政策'),
  content: t('Content rules', '内容规范'), creators: t('Creator agreement', '创作者协议'), payouts: t('Selling and payouts', '销售与打款'),
  privacy: t('Privacy policy', '隐私政策'), cookies: t('Cookies and storage', 'Cookie 与本地存储'), copyright: t('Copyright', '版权'),
}[d]);

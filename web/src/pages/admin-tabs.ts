// The admin site's tabs, for the shell's menu and header. Its own small module so the shell does not pull the admin pages
// into every site's first download.
import { t } from '../lib';

export const adminTabs = (): [string, string][] => [['overview', t('Overview', '概览')], ['settings', t('Settings', '参数设置')], ['users', t('Users', '用户')], ['games', t('Games', '游戏')], ['jams', t('Jams & prizes', '活动与奖项')], ['money', t('Money', '资金')], ['risk', t('Risk', '风控')], ['reports', t('Reports', '举报')], ['helpdesk', t('Helpdesk', '客服')]];

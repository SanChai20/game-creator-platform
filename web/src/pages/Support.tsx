// Help and support (/support): one page on every site. A signed-in person writes to support here and reads the answers
// (support-ui.tsx MyRequests, src/support.ts); everyone sees the address players and creators can also write to, what to
// put in the email, and the pages that already answer the common questions. The address is the admin setting support_email, else
// OPERATOR.supportEmail. It is the only inbox the site shows: where its mail is forwarded is set up outside the code.
import type { ReactNode } from 'react';
import { Link, t, useApp } from '../lib';
import { OPERATOR, DEFAULT_BRAND } from '../operator';
import { currentSite, siteUrl, type Site } from '../site';
import { Button, Card, Icon } from '../ui';
import { Skeleton, SkBtn, SkT } from '../ui/skeleton';
import { MyRequests, MyRequestsSkeleton } from '../support-ui';

/** The support address shown everywhere on the site. */
export const supportEmail = (settings: Record<string, unknown>) => String(settings.support_email || OPERATOR.supportEmail);

/** A link to a page on `site`: in-app when that is this site, otherwise to the other site's address. */
function Go({ site, to, children }: { site: Site; to: string; children: ReactNode }) {
  return currentSite() === site
    ? <Link className="hc-link" to={to}>{children}</Link>
    : <a className="hc-link" href={siteUrl(site, to)}>{children}</a>;
}

function SupportHelpGrid() {
  return (
    <div className="support-grid">
      <Card pad title={t('Help for players', '玩家常见问题')}>
        <ul className="support-list">
          <li><Go site="play" to="/purchases">{t('Purchases and refunds', '购买记录')}</Go>: {t('see what you bought and ask for a refund of a game.', '查看已购内容，为游戏申请退款。')}</li>
          <li><Go site="play" to="/legal/refunds">{t('Refund policy', '退款政策')}</Go>: {t('when a game can be refunded.', '游戏在什么情况下可以退款。')}</li>
          <li><Go site="play" to="/account">{t('Account settings', '账户设置')}</Go>: {t('sign-in methods, two-factor sign-in, your email and deleting your account.', '登录方式、两步验证、邮箱以及删除账户。')}</li>
          <li><Go site="play" to="/download">{t('Get the app', '下载应用')}</Go>: {t('install HearthCade on a computer, phone or tablet.', '在电脑、手机或平板上安装 HearthCade。')}</li>
          <li>{t('A game that breaks the rules: open its page and choose Report this game.', '违规的游戏：打开它的页面，选择“举报这款游戏”。')}</li>
        </ul>
      </Card>
      <Card pad title={t('Help for creators', '创作者常见问题')}>
        <ul className="support-list">
          <li><Go site="creator" to="/docs">{t('Docs', '文档')}</Go>: {t('connecting your agent, uploading a build, verification and going live.', '连接智能体、上传构建、验证与上线。')}</li>
          <li><Go site="creator" to="/console/earnings">{t('Sales', '销售')}</Go>: {t('your earnings, payout details, payouts and orders.', '收益、打款资料、打款记录与订单。')}</li>
          <li><Go site="creator" to="/license">{t('Creator license', '创作者许可证')}</Go>: {t('what the license covers and how to buy or renew it.', '许可证包含什么，以及如何购买或续期。')}</li>
          <li>{t('When a game fails verification, include the project and the version number in your email.', '如果游戏验证失败，请在邮件中写上项目和版本号。')}</li>
        </ul>
      </Card>
    </div>
  );
}

export function SupportSkeleton({ signedIn, brand: brandProp }: { signedIn?: boolean; brand?: string }) {
  const brand = brandProp || DEFAULT_BRAND, isPlay = currentSite() === 'play';
  const title = t('Help and support', '帮助与客服');
  const sub = t('Questions about a game, a purchase, your account or selling on {brand}? Write to us and a person will answer.', '对游戏、购买、账户或在 {brand} 上销售有疑问？给我们留言，会有专人回复你。', { brand });
  return (
    <Skeleton className="hc-col" style={{ gap: isPlay ? 'var(--section-gap)' : 28 }}>
      {isPlay ? (
        <section className="pl-hero"><h1 className="hc-display">{title}</h1><p>{sub}</p></section>
      ) : (
        <div className="ap-head"><div><h1>{title}</h1><p>{sub}</p></div></div>
      )}
      {signedIn && <MyRequestsSkeleton bare />}
      <Card pad title={t('Email support', '邮件联系客服')}>
        <p className="support-email"><SkT w={220} /></p>
        <p className="hc-mute">{t('Players and creators both write to this address. Write in any language the site speaks.', '玩家和创作者都可以写信到这个地址。网站支持的任何语言都可以。')}</p>
        <div className="hc-row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <SkBtn w={132} />
          <SkBtn w={128} />
        </div>
        <h4>{t('Put this in your email so we can help faster', '邮件里写上这些，能帮我们更快处理')}</h4>
        <ul className="support-list">
          <li>{t('The email address of your {brand} account.', '你的 {brand} 账户邮箱。', { brand })}</li>
          <li>{t('The game or project it is about, with its link if you have it.', '相关的游戏或项目，最好附上链接。')}</li>
          <li>{t('What you did, what happened and what you expected.', '你做了什么、发生了什么、你本来期望怎样。')}</li>
          <li>{t('A screenshot, and your device and browser, if something looks broken.', '如果有显示异常，请附上截图，以及你的设备和浏览器。')}</li>
        </ul>
      </Card>
      <SupportHelpGrid />
      <p className="hc-mute hc-small">
        {t('Legal notices and privacy requests go to', '法律通知和隐私请求请发送至')} <a className="hc-link" href={`mailto:${OPERATOR.legalEmail}`}>{OPERATOR.legalEmail}</a>. <Link className="hc-link" to="/legal/terms">{t('Terms and privacy', '条款与隐私')}</Link>
      </p>
    </Skeleton>
  );
}

export function Support() {
  const { config, toast, user } = useApp(), s = config.settings, brand = String(s.brand_name || DEFAULT_BRAND);
  const email = supportEmail(s), isPlay = currentSite() === 'play';
  const copy = async () => {
    try { await navigator.clipboard.writeText(email); toast(t('Email address copied.', '邮箱地址已复制。')); }
    catch { toast(t('Copying is blocked here. Select the text and copy it.', '此处无法复制，请选中文本后手动复制。'), true); }
  };
  const title = t('Help and support', '帮助与客服');
  const sub = t('Questions about a game, a purchase, your account or selling on {brand}? Write to us and a person will answer.', '对游戏、购买、账户或在 {brand} 上销售有疑问？给我们留言，会有专人回复你。', { brand });

  return (
    <div className="hc-col" style={{ gap: isPlay ? 'var(--section-gap)' : 28 }}>
      {isPlay ? (
        <section className="pl-hero"><h1 className="hc-display">{title}</h1><p>{sub}</p></section>
      ) : (
        <div className="ap-head"><div><h1>{title}</h1><p>{sub}</p></div></div>
      )}

      {user && <MyRequests />}

      <Card pad title={t('Email support', '邮件联系客服')}>
        <p className="support-email"><a className="hc-link" href={`mailto:${email}`}>{email}</a></p>
        <p className="hc-mute">{t('Players and creators both write to this address. Write in any language the site speaks.', '玩家和创作者都可以写信到这个地址。网站支持的任何语言都可以。')}</p>
        <div className="hc-row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <Button variant="primary" href={`mailto:${email}`}><Icon kind="send" />{t('Write an email', '写邮件')}</Button>
          <Button onClick={copy}><Icon kind="copy" />{t('Copy address', '复制地址')}</Button>
        </div>
        <h4>{t('Put this in your email so we can help faster', '邮件里写上这些，能帮我们更快处理')}</h4>
        <ul className="support-list">
          <li>{t('The email address of your {brand} account.', '你的 {brand} 账户邮箱。', { brand })}</li>
          <li>{t('The game or project it is about, with its link if you have it.', '相关的游戏或项目，最好附上链接。')}</li>
          <li>{t('What you did, what happened and what you expected.', '你做了什么、发生了什么、你本来期望怎样。')}</li>
          <li>{t('A screenshot, and your device and browser, if something looks broken.', '如果有显示异常，请附上截图，以及你的设备和浏览器。')}</li>
        </ul>
      </Card>

      <SupportHelpGrid />

      <p className="hc-mute hc-small">
        {t('Legal notices and privacy requests go to', '法律通知和隐私请求请发送至')} <a className="hc-link" href={`mailto:${OPERATOR.legalEmail}`}>{OPERATOR.legalEmail}</a>. <Link className="hc-link" to="/legal/terms">{t('Terms and privacy', '条款与隐私')}</Link>
      </p>
    </div>
  );
}

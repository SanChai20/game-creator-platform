// Creator license purchase, status and console entry.
import { useEffect, useState, type ReactNode } from 'react';
import { api, date, Link, navigate, query, t, gbp, useApp, type License as Lic } from '../lib';
import { Badge, Button, Icon, Notice, Ticks, type IconKind } from '../ui';
import { Skeleton, Sk, SkBtn, SkT, SkText } from '../ui/skeleton';
import { gameCommission, releaseTerms } from '../license-terms';
import '../license.css';

const DAY = 86400000;
type Plan = 'term' | 'lifetime';

export function termLength(days: number) {
  const years = days / 365;
  if (Number.isInteger(years)) return years === 1 ? t('1 year', '1 年') : t('{n} years', '{n} 年', { n: years });
  return days === 1 ? t('1 day', '1 天') : t('{n} days', '{n} 天', { n: days });
}

function useOffers() {
  const { config } = useApp(), s = config.settings;
  return {
    term: { cents: Number(s.license_term_cents) || 0, days: Math.max(1, Number(s.license_term_days) || 365) },
    lifetime: { cents: Number(s.license_lifetime_cents) || 0 },
    payments: config.payments,
  };
}

async function getLicense(plan: Plan): Promise<boolean> {
  const r = await api<{ url?: string; ok?: boolean }>('/billing/license', { body: { plan } });
  if (r.url) { location.href = r.url; return false; }
  return true;
}

function PlanCard({ title, price, duration, features, action }: {
  title: ReactNode; price: ReactNode; duration: ReactNode; features: ReactNode[]; action: ReactNode;
}) {
  return (
    <section className="surface lic-plan">
      <h2>{title}</h2>
      <p className="lic-price"><b>{price}</b><span>{duration}</span></p>
      <Ticks items={features} />
      {action}
    </section>
  );
}

export function License() {
  const { user, config, refresh, toast } = useApp(), offers = useOffers(), [busy, setBusy] = useState<Plan | 'confirm' | null>(null);
  const [pendingPay, setPendingPay] = useState(false);
  const s = config.settings;

  useEffect(() => {
    const paid = query().get('paid');
    if (!paid) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setBusy('confirm');
    const confirm = (tries: number): void => void api<{ result: string }>('/billing/confirm', { body: { session_id: paid } }).then(async (r) => {
      if (!live) return;
      if (r.result === 'unpaid') {
        if (tries === 0) {
          setBusy(null);
          setPendingPay(true);
          navigate('/license', true);
          toast(t('Your payment is still being processed. Your creator license activates as soon as it goes through.', '你的付款仍在处理中，付款完成后创作者许可会立即生效。'));
        }
        if (tries < 12) timer = setTimeout(() => confirm(tries + 1), 10_000);
        return;
      }
      setPendingPay(false);
      await refresh();
      if (!live) return;
      if (r.result === 'blocked_refunded' || r.result === 'blocked_refund_pending') { toast(r.result === 'blocked_refunded' ? t('Paid purchases are not available in the country of your billing address, so your payment was refunded in full.', '你账单地址所在的国家或地区不提供付费购买，你的付款已全额退回。') : t('Paid purchases are not available in the country of your billing address, so your payment is being refunded in full.', '你账单地址所在的国家或地区不提供付费购买，你的付款正在全额退回。'), true); navigate('/license', true); return; }
      if (r.result === 'unavailable_refunded' || r.result === 'unavailable_refund_pending') { toast(r.result === 'unavailable_refunded' ? t('This item stopped being for sale before your payment went through, so your payment was refunded in full.', '该商品在你付款完成前已停止销售，你的付款已全额退回。') : t('This item stopped being for sale before your payment went through, so your payment is being refunded in full.', '该商品在你付款完成前已停止销售，你的付款正在全额退回。'), true); navigate('/license', true); return; }
      if (r.result === 'duplicate_refunded') { toast(t('You already had a creator license, so this payment was refunded.', '你已拥有创作者许可，本次付款已退回。')); navigate('/console', true); return; }
      toast(t('Creator license active. Welcome to the console.', '创作者许可已生效，欢迎来到控制台。'));
      navigate('/console', true);
    }, (e) => { if (!live) return; setBusy(null); setPendingPay(false); navigate('/license', true); toast((e as Error).message, true); });
    confirm(0);
    return () => { live = false; if (timer) clearTimeout(timer); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  if (user?.creator && busy !== 'confirm') return <MyLicense />;
  if (busy === 'confirm') return <div className="ap-center" style={{ paddingTop: 64 }}><Skeleton className="ap-panel" style={{ width: 'min(420px, 100%)' }}><SkT w="60%" /><SkText lines={2} /></Skeleton><p role="status">{t('Activating your license…', '正在激活许可…')}</p></div>;

  const pick = async (plan: Plan) => {
    setBusy(plan);
    try { if (await getLicense(plan)) { await refresh(); toast(t('Creator license active.', '创作者许可已生效。')); navigate('/console', true); } else return; }
    catch (e) { toast((e as Error).message, true); }
    setBusy(null);
  };
  const len = termLength(offers.term.days);
  const noPay = (cents: number) => cents > 0 && !offers.payments;
  const features = [
    t('Workbench', '工作台'),
    ...(s.projects_per_user != null ? [t('Own up to {n} projects at once.', '同时最多可拥有 {n} 个项目。', { n: s.projects_per_user })] : []),
    releaseTerms(s),
    t('Team projects', '团队项目'),
    t('Play time, retention, funnels, and versions.', '游玩时长、留存、漏斗与版本对比。'),
    ...(s.paid_games_enabled && config.payments ? [gameCommission(s)] : []),
  ];
  const choices = [
    { plan: 'term', title: t('Time-limited', '限时'), duration: t('one-time · valid {len}', '一次性 · 有效期 {len}', { len }), choose: t('Choose {len}', '选择 {len}', { len }) },
    { plan: 'lifetime', title: t('Lifetime', '永久'), duration: t('one-time · never expires', '一次性 · 永不过期'), choose: t('Choose lifetime', '选择永久') },
  ] as const;

  return (
    <div className="ap-flow lic-offers">
      <div className="ap-head">
        <div>
          <h1>{t('Creator license', '创作者许可')}</h1>
          <p>{t('Pay once. No subscription, nothing renews by itself — unlock a lightweight workflow built for individual creators to turn ideas into playable web games and iterate fast.', '一次付清，不是订阅，不会自动续费——解锁专为个人创作者打造的轻量工作流，把想法快速做成可玩网页游戏并持续迭代。')}</p>
        </div>
      </div>

      {pendingPay && (
        <Notice tone="info">
          {t('Your payment is still being processed. Your creator license activates as soon as it goes through.', '你的付款仍在处理中，付款完成后创作者许可会立即生效。')}
        </Notice>
      )}

      {user?.license.expired && (
        <Notice tone="info" title={t('Your license ended on {date}', '你的许可已于 {date} 到期', { date: date(user.license.until) })}>
          {t('Choose a license to open the console again. Your live games stay live.', '选择一种许可即可重新打开控制台。已上线的游戏会继续上线。')}
        </Notice>
      )}

      {(noPay(offers.term.cents) || noPay(offers.lifetime.cents)) && (
        <Notice tone="bad">{t('Payments are not set up on this platform yet.', '平台尚未开通支付。')}</Notice>
      )}

      <section className="ap-panel">
        <header><h3>{t('Why creators build on HearthCade', '为什么选择在 HearthCade 创作')}</h3></header>
        <Ticks items={[
          t('Faster than heavyweight pipelines: no servers to maintain, no native store packaging, and no human review queues.', '告别重度开发与发布流程：无需自建服务器、无需多端打包，也没有漫长的人工审核排队。'),
          t('Built for rapid iteration: every update gets a separate preview, automated real-browser verification, and instant rollback — updates never use release slots.', '为快速迭代而生：每次更新自带独立预览、真实浏览器自动验证和秒级回滚，更新不占首发名额。'),
          t('Ready-made game services: cloud hosting, cloud saves, leaderboards, multiplayer rooms, and six-language store pages included.', '平台能力开箱即用：全球托管、云存档、排行榜、多人房间与六国语言商店页一步到位。'),
        ]} />
      </section>

      <div className="lic-plans">
        {choices.map(({ plan, title, duration, choose }) => {
          const { cents } = offers[plan];
          return (
            <PlanCard key={plan} title={title} duration={duration} features={features}
              price={cents > 0 ? gbp(cents) : t('Free', '免费')}
              action={<Button variant="primary" size="lg" block loading={busy === plan}
                onClick={() => void pick(plan)} disabled={!!busy || noPay(cents)}>
                {cents > 0 ? choose : t('Get it free', '免费获取')}
              </Button>}
            />
          );
        })}
      </div>
      <div className="hc-col" style={{ gap: 6 }}>
        <p className="hc-small lic-terms">
          {t('HearthCade and creator licenses are for individual natural-person creators only (solo or collaborating on a project; the project owner is always the individual payee). Company and business accounts are not supported.', 'HearthCade 及创作者许可仅面向个人自然人创作者（可单人或邀请协作成员，收款人始终为项目所有者本人），不支持企业或公司账户。')}
        </p>
        <p className="hc-small lic-terms">
          {t('The two licenses cannot be converted into each other, and while one is valid you cannot buy the other.', '两种许可不能互相转换；在一种许可有效期内，不能购买另一种。')}{' '}
          <Link to="/legal/refunds">{t('Refund policy', '退款政策')}</Link>
        </p>
      </div>
    </div>
  );
}

function standing(license: Lic, termDays: number) {
  const life = license.plan === 'lifetime';
  const left = !life && license.until ? Math.max(0, Math.ceil((license.until - Date.now()) / DAY)) : 0;
  return { life, left, share: life ? 1 : Math.min(1, left / Math.max(1, termDays)) };
}

function MyLicense() {
  const { user, config } = useApp(), lic = user!.license;
  const termDays = Math.max(1, Number(config.settings.license_term_days) || 365);
  const { life, left, share } = standing(lic, termDays);
  const brand = String(config.settings.brand_name || 'HearthCade');
  const opens: [IconKind, string, string, string][] = [
    ['desk', '/console', t('Creator console', '创作者控制台'), t('Follow your games, previews and players.', '管理你的游戏、预览与玩家。')],
    ['wand', '/console/workbench', t('Workbench', '工作台'), releaseTerms(config.settings)],
    ['coin', '/console/earnings', t('Sell your games', '出售游戏'), t('Sell games and earn a share of each sale, withdrawn to your own payout account.', '出售游戏并从每笔销售中获得分成，可提现到你本人的收款账户。')],
    ['tag', '/creator-store', t('Creator Store', '创作者商店'), t('Share and sell the skills your agent builds.', '分享和出售你的智能体构建的技能。')],
  ];

  return (
    <div className="ap-flow">
      <div className="ap-head">
        <div>
          <h1>{t('Your license', '你的许可')}</h1>
          <p>{life ? t('A lifetime license: it never expires and there is nothing to renew.', '永久许可：永不过期，无需续期。') : t('A time-limited license, valid until {date}.', '限时许可，有效期至 {date}。', { date: date(lic.until) })}</p>
        </div>
        <div className="acts"><Button to="/console" variant="primary">{t('Open console', '打开控制台')} →</Button></div>
      </div>

      {!life && left <= 30 && (
        <Notice tone="info" title={t('Your license ends in {n} days', '你的许可将在 {n} 天后到期', { n: left })}>
          {t('Once it ends, come back here to get a new one. Your live games stay live in the meantime.', '到期后回到这里即可获取新许可。在此期间，已上线的游戏会继续上线。')}
        </Notice>
      )}

      <div className="ap-license">
        <section className="ap-panel">
          <header><h3>{t('Details', '详情')}</h3><span className="hc-spacer" /><Badge tone="good">{t('Active', '有效')}</Badge></header>
          <div className="ap-list">
            <div><span><b>{t('Holder', '持有人')}</b></span><span className="r">{user!.name}</span></div>
            <div><span><b>{t('Plan', '类型')}</b></span><span className="r">{life ? t('Lifetime', '永久') : t('Time-limited · {len}', '限时 · {len}', { len: termLength(termDays) })}</span></div>
            <div><span><b>{t('Started', '开始于')}</b></span><span className="r">{date(lic.since)}</span></div>
            <div><span><b>{t('Ends', '到期')}</b></span><span className="r">{life ? t('Never', '永不') : `${date(lic.until)} · ${t('{n} days left', '剩余 {n} 天', { n: left })}`}</span></div>
            <div><span><b>{t('Payment', '付款')}</b></span><span className="r">{t('One-time, no subscription', '一次性，非订阅')}</span></div>
            <div><span><b>{t('Renewal', '续期')}</b></span><span className="r">{life ? t('Nothing to renew', '无需续期') : t('Never automatic', '从不自动续费')}</span></div>
          </div>
        </section>

        <div className="ap-price lic-card">
          <i className="lc-orb" aria-hidden="true" />
          <div className="lc-top">
            <span className="hc-mark"><i aria-hidden="true" />{brand}</span>
            <Badge tone="good">{t('Active', '有效')}</Badge>
          </div>
          <div className="lc-main">
            <small>{t('Creator license', '创作者许可')}</small>
            <div className="v">{life ? t('Lifetime', '永久') : t('{n} days left', '剩余 {n} 天', { n: left })}</div>
            <p>{life ? t('Never expires, nothing to renew', '永不过期，无需续期') : t('Valid until {date}', '有效期至 {date}', { date: date(lic.until) })}</p>
            <span className="lc-meter" role="img" aria-label={life ? t('Lifetime', '永久') : t('{n} days left', '剩余 {n} 天', { n: left })}><i style={{ width: `${Math.round(share * 100)}%` }} /></span>
          </div>
          <dl className="lc-fields">
            <div className="wide"><dt>{t('Holder', '持有人')}</dt><dd>{user!.name}</dd></div>
            <div><dt>{t('Since', '开始于')}</dt><dd>{date(lic.since)}</dd></div>
            <div><dt>{t('Ends', '到期')}</dt><dd>{life ? t('Never', '永不') : date(lic.until)}</dd></div>
          </dl>
        </div>
      </div>

      <section className="ap-sec">
        <header><h2>{t('What your license opens', '你的许可包含')}</h2></header>
        <div className="ap-feats">
          {opens.map(([icon, to, title, text]) => (
            <Link key={to} to={to} className="ap-feat">
              <span className="ap-ic accent"><Icon kind={icon} /></span>
              <h3>{title}</h3>
              <p>{text}</p>
            </Link>
          ))}
        </div>
      </section>
    </div>
  );
}

const FeatureOutline = () => {
  const cards: [IconKind, string, ReactNode][] = [
    ['desk', t('Creator console', '创作者控制台'), t('Follow your games, previews and players.', '管理你的游戏、预览与玩家。')],
    ['wand', t('Workbench', '工作台'), <SkT key="wb" w="84%" />],
    ['coin', t('Sell your games', '出售游戏'), t('Sell games and earn a share of each sale, withdrawn to your own payout account.', '出售游戏并从每笔销售中获得分成，可提现到你本人的收款账户。')],
    ['tag', t('Creator Store', '创作者商店'), t('Share and sell the skills your agent builds.', '分享和出售你的智能体构建的技能。')],
  ];
  return (
    <div className="ap-feats">
      {cards.map(([icon, title, text]) => (
        <div className="ap-feat" key={title}>
          <span className="ap-ic accent"><Icon kind={icon} /></span>
          <h3>{title}</h3>
          <p>{text}</p>
        </div>
      ))}
    </div>
  );
};

export function LicenseSkeleton({ active }: { active?: boolean }) {
  const staticFeatures: ReactNode[] = [
    t('Workbench', '工作台'),
    <SkT key="f1" w={195} />,
    <SkT key="f2" w={206} />,
    t('Team projects', '团队项目'),
    t('Play time, retention, funnels, and versions.', '游玩时长、留存、漏斗与版本对比。'),
    <SkT key="f5" w={210} />,
  ];
  return (
    <Skeleton className={active ? 'ap-flow' : 'ap-flow lic-offers'}>
      <div className="ap-head">
        <div>
          <h1>{active ? t('Your license', '你的许可') : t('Creator license', '创作者许可')}</h1>
          <p>{active ? <SkT w="min(340px, 72vw)" /> : t('Pay once. No subscription, nothing renews by itself — unlock a lightweight workflow built for individual creators to turn ideas into playable web games and iterate fast.', '一次付清，不是订阅，不会自动续费——解锁专为个人创作者打造的轻量工作流，把想法快速做成可玩网页游戏并持续迭代。')}</p>
        </div>
        {active && <div className="acts"><SkBtn w={142} /></div>}
      </div>
      {active ? (
        <div className="ap-license">
          <section className="ap-panel">
            <header><h3>{t('Details', '详情')}</h3><span className="hc-spacer" /><Sk kind="tag" className="sk-badge" /></header>
            <div className="ap-list">
              {[t('Holder', '持有人'), t('Plan', '类型'), t('Started', '开始于'), t('Ends', '到期'), t('Payment', '付款'), t('Renewal', '续期')].map((label) => (
                <div key={label}><span><b>{label}</b></span><span className="r"><SkT w={100} /></span></div>
              ))}
            </div>
          </section>
          <div className="ap-price lic-card">
            <i className="lc-orb" aria-hidden="true" />
            <div className="lc-top"><span className="hc-mark"><i aria-hidden="true" /><SkT w={96} /></span><Sk kind="tag" className="sk-badge" /></div>
            <div className="lc-main">
              <small>{t('Creator license', '创作者许可')}</small>
              <div className="v"><SkT w={150} /></div>
              <p><SkT w={190} /></p>
              <span className="lc-meter" aria-hidden="true"><i className="sk" style={{ width: '100%' }} /></span>
            </div>
            <dl className="lc-fields">
              <div className="wide"><dt>{t('Holder', '持有人')}</dt><dd><SkT w={120} /></dd></div>
              <div><dt>{t('Since', '开始于')}</dt><dd><SkT w={90} /></dd></div>
              <div><dt>{t('Ends', '到期')}</dt><dd><SkT w={90} /></dd></div>
            </dl>
          </div>
        </div>
      ) : (
        <>
          <section className="ap-panel">
            <header><h3>{t('Why creators build on HearthCade', '为什么选择在 HearthCade 创作')}</h3></header>
            <Ticks items={[
              t('Faster than heavyweight pipelines: no servers to maintain, no native store packaging, and no human review queues.', '告别重度开发与发布流程：无需自建服务器、无需多端打包，也没有漫长的人工审核排队。'),
              t('Built for rapid iteration: every update gets a separate preview, automated real-browser verification, and instant rollback — updates never use release slots.', '为快速迭代而生：每次更新自带独立预览、真实浏览器自动验证和秒级回滚，更新不占首发名额。'),
              t('Ready-made game services: cloud hosting, cloud saves, leaderboards, multiplayer rooms, and six-language store pages included.', '平台能力开箱即用：全球托管、云存档、排行榜、多人房间与六国语言商店页一步到位。'),
            ]} />
          </section>
          <div className="lic-plans">
            <PlanCard title={t('Time-limited', '限时')} price={<SkT w={120} />} duration={<SkT w={150} />}
              features={staticFeatures}
              action={<SkBtn size="lg" w="100%" />}
            />
            <PlanCard title={t('Lifetime', '永久')} price={<SkT w={120} />} duration={t('one-time · never expires', '一次性 · 永不过期')}
              features={staticFeatures}
              action={<SkBtn size="lg" w="100%" />}
            />
          </div>
          <div className="hc-col" style={{ gap: 6 }}>
            <p className="hc-small lic-terms">
              {t('HearthCade and creator licenses are for individual natural-person creators only (solo or collaborating on a project; the project owner is always the individual payee). Company and business accounts are not supported.', 'HearthCade 及创作者许可仅面向个人自然人创作者（可单人或邀请协作成员，收款人始终为项目所有者本人），不支持企业或公司账户。')}
            </p>
            <p className="hc-small lic-terms">
              {t('The two licenses cannot be converted into each other, and while one is valid you cannot buy the other.', '两种许可不能互相转换；在一种许可有效期内，不能购买另一种。')}{' '}
              <Link to="/legal/refunds">{t('Refund policy', '退款政策')}</Link>
            </p>
          </div>
        </>
      )}
      {active && <section className="ap-sec"><header><h2>{t('What your license opens', '你的许可包含')}</h2></header><FeatureOutline /></section>}
    </Skeleton>
  );
}

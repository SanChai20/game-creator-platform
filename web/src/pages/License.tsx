// Creator licenses (/license, LicenseGate): quiet software .ap-license layout with dark .ap-price panels.
import { useEffect, useState } from 'react';
import { api, date, Link, navigate, query, t, usd, useApp, type License as Lic } from '../lib';
import { Badge, Button, Icon, Notice, Spinner, type IconKind } from '../ui';
import { Skeleton, Sk, SkBtn, SkT, SkText } from '../ui/skeleton';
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

/** Shown instead of the console to an account without a valid creator license. */
export function LicenseGate() {
  const { user, refresh, toast } = useApp(), offers = useOffers(), [busy, setBusy] = useState(false);
  const lic = user!.license;
  const go = async () => {
    if (offers.lifetime.cents > 0) { navigate('/license'); return; }
    setBusy(true);
    const curPath = location.pathname.replace(/\/+$/, '') || '/console';
    const dest = curPath === '/workbench' ? '/console/workbench' : curPath.startsWith('/console') ? curPath : '/console';
    try { if (await getLicense('lifetime')) { await refresh(); toast(t('Creator license active.', '创作者许可已生效。')); navigate(dest, true); } }
    catch (e) { toast((e as Error).message, true); }
    finally { setBusy(false); }
  };
  return (
    <div className="ap-center" style={{ paddingTop: 48 }}>
      <span className="ap-ic accent" style={{ width: 72, height: 72, borderRadius: 22 }}><Icon kind="rocket" /></span>
      <h1>{lic?.expired ? t('Your license has ended', '你的许可已到期') : t('Become a creator', '成为创作者')}</h1>
      <p>{lic?.expired
        ? t('Your time-limited creator license ended on {date}. Get a license to open the console again. Your live games stay live.', '你的限时创作者许可已于 {date} 到期。获取许可即可重新打开控制台。已上线的游戏会继续上线。', { date: date(lic.until) })
        : t('The Web Workbench and console open with a creator license.', '获取创作者许可后即可使用网页工作台与控制台。')}</p>
      <div className="hc-row wrap" style={{ justifyContent: 'center' }}>
        <Button variant="primary" size="lg" onClick={go} disabled={busy}>{t('Get License', '获取许可')} →</Button>
        <Button to="/docs" variant="ghost" size="lg">{t('Read docs', '阅读文档')}</Button>
      </div>
    </div>
  );
}

export function License() {
  const { user, config, refresh, toast } = useApp(), offers = useOffers(), [busy, setBusy] = useState<Plan | 'confirm' | null>(null);
  const keep = 100 - Number(config.settings.platform_fee_percent ?? 10);

  useEffect(() => {
    const paid = query().get('paid');
    if (!paid) return;
    setBusy('confirm');
    api<{ result: string }>('/billing/confirm', { body: { session_id: paid } }).then(async (r) => {
      await refresh();
      if (r.result === 'duplicate_refunded') { toast(t('You already had a creator license, so this payment was refunded.', '你已拥有创作者许可，本次付款已退回。')); navigate('/console', true); return; }
      toast(t('Creator license active. Welcome to the console.', '创作者许可已生效，欢迎来到控制台。'));
      navigate('/console', true);
    }, (e) => { setBusy(null); navigate('/license', true); toast((e as Error).message, true); });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  if (user?.creator && busy !== 'confirm') return <MyLicense />;
  if (busy === 'confirm') return <div className="ap-center" style={{ paddingTop: 64 }}><Spinner /><p>{t('Activating your license…', '正在激活许可…')}</p></div>;

  const pick = async (plan: Plan) => {
    setBusy(plan);
    try { if (await getLicense(plan)) { await refresh(); toast(t('Creator license active.', '创作者许可已生效。')); navigate('/console', true); } else return; }
    catch (e) { toast((e as Error).message, true); }
    setBusy(null);
  };
  const len = termLength(offers.term.days);
  const noPay = (cents: number) => cents > 0 && !offers.payments;
  const common = [
    t('The creator console', '创作者控制台'),
    t('Publish as many games as you like', '不限数量发布游戏'),
    t('Sell games and withdraw earnings', '出售游戏并提现收益'),
  ];

  return (
    <div className="ap-flow">
      <div className="ap-head">
        <div>
          <h1>{t('Creator license', '创作者许可')}</h1>
          <p>{t('Pay once. No subscription, nothing renews by itself.', '一次付清。不是订阅，不会自动续费。')}</p>
        </div>
      </div>

      {user?.license.expired && (
        <Notice tone="info" title={t('Your license ended on {date}', '你的许可已于 {date} 到期', { date: date(user.license.until) })}>
          {t('Choose a license to open the console again. Your live games stay live.', '选择一种许可即可重新打开控制台。已上线的游戏会继续上线。')}
        </Notice>
      )}

      {(noPay(offers.term.cents) || noPay(offers.lifetime.cents)) && (
        <Notice tone="bad">{t('Payments are not set up on this platform yet.', '平台尚未开通支付。')}</Notice>
      )}

      <div className="ap-license">
        <div className="hc-col" style={{ gap: 16 }}>
          <div className="ap-feats" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))' }}>
            <div className="ap-feat"><span className="ap-ic accent"><Icon kind="rocket" /></span><h3>{t('Publish without limits', '不限数量发布')}</h3><p>{t('Make and ship as many games as you like.', '想做多少款游戏都可以发布。')}</p></div>
            <div className="ap-feat"><span className="ap-ic accent"><Icon kind="coin" /></span><h3>{keep}%</h3><p>{t('Sell games and take out your earnings.', '出售游戏并提取你的收益。')}</p></div>
            <div className="ap-feat"><span className="ap-ic accent"><Icon kind="users" /></span><h3>{t('Team projects', '团队项目')}</h3><p>{t('Collaborate with branches and change requests.', '通过分支与变更请求与团队协作。')}</p></div>
            <div className="ap-feat"><span className="ap-ic accent"><Icon kind="chart" /></span><h3>{t('Clear analytics', '完整数据')}</h3><p>{t('Play time, retention, funnels, and versions.', '游玩时长、留存、漏斗与版本对比。')}</p></div>
          </div>

          <section className="ap-panel">
            <header><h3>{t('Creator · {len}', '创作者 · {len}', { len })}</h3><span className="hc-spacer" /><Badge>{t('Time-limited', '限时')}</Badge></header>
            <p>{t('Everything a creator needs, for {len}.', '创作者所需的一切，为期 {len}。', { len })}</p>
            <div className="hc-row wrap" style={{ justifyContent: 'space-between', alignItems: 'baseline' }}>
              <b style={{ fontSize: 36, fontVariantNumeric: 'tabular-nums' }}>{offers.term.cents > 0 ? usd(offers.term.cents) : t('Free', '免费')}</b>
              <span className="hc-small">{t('one-time · valid {len}', '一次性 · 有效期 {len}', { len })}</span>
            </div>
            <Button size="lg" block onClick={() => void pick('term')} disabled={!!busy || noPay(offers.term.cents)}>
              {busy === 'term' ? <Spinner /> : (offers.term.cents > 0 ? t('Choose {len}', '选择 {len}', { len }) : t('Get it free', '免费获取'))}
            </Button>
          </section>
        </div>

        <div className="ap-price">
          <div className="hc-row" style={{ justifyContent: 'space-between' }}>
            <span style={{ opacity: 0.72, fontWeight: 600 }}>{t('Lifetime', '永久')}</span>
            <Badge tone="accent">{t('Best value', '最划算')}</Badge>
          </div>
          <div className="v">
            {offers.lifetime.cents > 0 ? usd(offers.lifetime.cents) : t('Free', '免费')}
            <small>{t('one-time · never expires', '一次性 · 永不过期')}</small>
          </div>
          <ul>
            {[...common, t('Never expires, nothing to renew', '永不过期，无需续期')].map((p) => (
              <li key={p}><Icon kind="check" />{p}</li>
            ))}
          </ul>
          <Button variant="primary" size="lg" block onClick={() => void pick('lifetime')} disabled={!!busy || noPay(offers.lifetime.cents)}>
            {busy === 'lifetime' ? <Spinner /> : (offers.lifetime.cents > 0 ? t('Choose lifetime', '选择永久') : t('Get it free', '免费获取'))}
          </Button>
          <p style={{ opacity: 0.65, fontSize: 13 }}>
            {t('The two licenses cannot be converted into each other, and while one is valid you cannot buy the other. Payment by Stripe.', '两种许可不能互相转换；在一种许可有效期内，不能购买另一种。通过 Stripe 支付。')}{' '}
            <Link to="/legal/refunds" style={{ color: 'inherit', textDecoration: 'underline' }}>{t('Refund policy', '退款政策')}</Link>
          </p>
        </div>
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
  const { life, left } = standing(lic, termDays);
  const brand = String(config.settings.brand_name || 'HearthCade');
  const opens: [IconKind, string, string, string][] = [
    ['desk', '/console', t('Creator console', '创作者控制台'), t('Follow your games, previews and players.', '管理你的游戏、预览与玩家。')],
    ['wand', '/console/workbench', t('Publish without limits', '不限数量发布'), t('Make and ship as many games as you like.', '想做多少款游戏都可以发布。')],
    ['coin', '/console/earnings', t('Sell and withdraw', '出售并提现'), t('Sell games and take out your earnings.', '出售游戏并提取你的收益。')],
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

        <div className="ap-price">
          <div className="hc-row" style={{ justifyContent: 'space-between' }}>
            <span style={{ opacity: 0.72, fontWeight: 700 }}>{brand}</span>
            <Badge tone="good">{t('Active', '有效')}</Badge>
          </div>
          <div className="v" style={{ fontSize: 38 }}>{life ? t('Lifetime', '永久') : t('{n} days left', '剩余 {n} 天', { n: left })}</div>
          <p style={{ opacity: 0.75 }}>{t('Creator license', '创作者许可')} · {user!.name}</p>
        </div>
      </div>

      <section className="ap-sec">
        <header><h2>{t('What your license opens', '你的许可包含')}</h2></header>
        <div className="ap-feats" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))' }}>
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

const FeatureOutline = () => (
  <div className="ap-feats" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))' }}>
    {[0, 1, 2, 3].map((i) => (
      <div className="ap-feat" key={i}>
        <Sk kind="box" className="ap-ic" />
        <h3><SkT w={130} /></h3>
        <SkText lines={2} />
      </div>
    ))}
  </div>
);

export function LicenseSkeleton({ active }: { active?: boolean }) {
  return (
    <Skeleton className="ap-flow">
      <div className="ap-head">
        <div>
          <h1>{active ? t('Your license', '你的许可') : t('Creator license', '创作者许可')}</h1>
          <p>{active ? <SkT w="min(340px, 72vw)" /> : t('Pay once. No subscription, nothing renews by itself.', '一次付清。不是订阅，不会自动续费。')}</p>
        </div>
        {active && <div className="acts"><SkBtn w={142} /></div>}
      </div>
      <div className="ap-license">
        {active ? (
          <section className="ap-panel">
            <header><h3>{t('Details', '详情')}</h3><span className="hc-spacer" /><Sk kind="tag" /></header>
            <div className="ap-list">
              {[t('Holder', '持有人'), t('Plan', '类型'), t('Started', '开始于'), t('Ends', '到期'), t('Payment', '付款'), t('Renewal', '续期')].map((label) => (
                <div key={label}><span><b>{label}</b></span><span className="r"><SkT w={100} /></span></div>
              ))}
            </div>
          </section>
        ) : (
          <div className="hc-col" style={{ gap: 16 }}>
            <FeatureOutline />
            <section className="ap-panel">
              <header><h3><SkT w={128} /></h3><span className="hc-spacer" /><Sk kind="tag" /></header>
              <SkText lines={1} />
              <div className="hc-row wrap" style={{ justifyContent: 'space-between', alignItems: 'baseline' }}>
                <b style={{ fontSize: 36 }}><SkT w={80} /></b><span className="hc-small"><SkT w={110} /></span>
              </div>
              <SkBtn size="lg" w="100%" />
            </section>
          </div>
        )}
        <div className="ap-price">
          <div className="hc-row" style={{ justifyContent: 'space-between' }}><SkT w={90} /><Sk kind="tag" /></div>
          <div className="v" style={active ? { fontSize: 38 } : undefined}>
            <SkT w={110} />
            {!active && <small><SkT w={130} /></small>}
          </div>
          {active ? <SkText lines={1} /> : <><SkText lines={4} /><SkBtn size="lg" w="100%" /><SkText lines={3} /></>}
        </div>
      </div>
      {active && <section className="ap-sec"><header><h2>{t('What your license opens', '你的许可包含')}</h2></header><FeatureOutline /></section>}
    </Skeleton>
  );
}

export function LicenseGateSkeleton() {
  return (
    <Skeleton className="ap-center" style={{ paddingTop: 48 }}>
      <Sk kind="box" w={72} h={72} style={{ borderRadius: 22 }} />
      <h1><SkT w="min(260px, 80vw)" /></h1>
      <SkText lines={2} w="min(440px, 90vw)" />
      <div className="hc-row wrap" style={{ justifyContent: 'center' }}><SkBtn size="lg" w={150} /><SkBtn size="lg" w={145} /></div>
    </Skeleton>
  );
}

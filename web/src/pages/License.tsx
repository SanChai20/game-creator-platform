// Creator licenses in the web app (the rules are in src/license.ts).
//   LicenseGate  what /console and every page under it show to an account without a valid license: a Get License button
//   License      /license: for a creator, their license (the only place it is shown); otherwise the two licenses side by
//                side, where choosing one opens Stripe Checkout, or grants a free one at once
import { useEffect, useState } from 'react';
import { api, date, Link, navigate, query, t, usd, useApp, type License as Lic } from '../lib';
import { Badge, Button, Eyebrow, Notice, PageHeader, Spinner } from '../ui';
import { PainterlyCanvas } from '../taste-fx';
import { Icon, type IconKind } from '../ui/icons';
import '../license.css';

const DAY = 86400000;
type Plan = 'term' | 'lifetime';

/** "1 year", "2 years" or "90 days": how long a time-limited license lasts. */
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

/** Asks for a license: a free one is granted at once, a paid one goes to Stripe. Resolves true when it was granted. */
async function getLicense(plan: Plan): Promise<boolean> {
  const r = await api<{ url?: string; ok?: boolean }>('/billing/license', { body: { plan } });
  if (r.url) { location.href = r.url; return false; }
  return true;
}

/** Shown instead of the console to an account that has no valid creator license. */
export function LicenseGate() {
  const { user, refresh, toast } = useApp(), offers = useOffers(), [busy, setBusy] = useState(false);
  const lic = user!.license;
  const go = async () => {
    // A free lifetime license leaves nothing to choose: the button grants it and opens the intended workspace.
    if (offers.lifetime.cents > 0) { navigate('/license'); return; }
    setBusy(true);
    const curPath = location.pathname.replace(/\/+$/, '') || '/console';
    const dest = curPath === '/workbench' ? '/console/workbench' : curPath.startsWith('/console') ? curPath : '/console';
    try { if (await getLicense('lifetime')) { await refresh(); toast(t('Creator license active.', '创作者许可已生效。')); navigate(dest, true); } }
    catch (e) { toast((e as Error).message, true); }
    finally { setBusy(false); }
  };
  return (
    <div className="wrap page">
      <section className="empty-stage ink lic-gate">
        <PainterlyCanvas />
        <div className="empty-stage-in">
          <Eyebrow tone="accent">{t('Creator', '创作者')}</Eyebrow>
          <h1>{lic?.expired ? t('Your license has ended', '你的许可已到期') : t('Become a creator', '成为创作者')}</h1>
          <p>{lic?.expired
            ? t('Your time-limited creator license ended on {date}. Get a license to open the console again. Your live games stay live.', '你的限时创作者许可已于 {date} 到期。获取许可即可重新打开控制台。已上线的游戏会继续上线。', { date: date(lic.until) })
            : t('The Web Workbench and console open with a creator license.', '获取创作者许可后即可使用网页工作台与控制台。')}</p>
          <div className="row wrapx">
            <Button variant="primary" size="lg" onClick={go} disabled={busy}>{t('Get License', '获取许可')} <em aria-hidden="true">→</em></Button>
            <Button to="/docs" variant="ghost" size="lg">{t('Read docs', '阅读文档')}</Button>
          </div>
        </div>
      </section>
    </div>
  );
}

function Plan({ plan, featured, cents, unit, name, pitch, perks, cta, busy, disabled, onPick }: {
  plan: Plan; featured?: boolean; cents: number; unit: string; name: string; pitch: string; perks: string[]; cta: string; busy: boolean; disabled: boolean; onPick: () => void;
}) {
  return (
    <article className={'lic-plan' + (featured ? ' ink featured' : '')} aria-labelledby={`lic-${plan}`}>
      {featured && <span className="lic-ribbon">{t('Best value', '最划算')}</span>}
      <header>
        <span className="lic-kind">{plan === 'lifetime' ? t('Lifetime', '永久') : t('Time-limited', '限时')}</span>
        <h2 id={`lic-${plan}`}>{name}</h2>
        <p>{pitch}</p>
      </header>
      <div className="lic-price">
        <b>{cents > 0 ? usd(cents) : t('Free', '免费')}</b>
        <span>{unit}</span>
      </div>
      <ul className="ticks">{perks.map((p) => <li key={p}>{p}</li>)}</ul>
      <Button variant={featured ? 'primary' : 'secondary'} size="lg" block onClick={onPick} disabled={disabled}>{busy ? <Spinner /> : cta}</Button>
    </article>
  );
}

/** /license: the creator's own license, or both licenses side by side for everyone else. */
export function License() {
  const { user, refresh, toast } = useApp(), offers = useOffers(), [busy, setBusy] = useState<Plan | 'confirm' | null>(null);

  // Back from Stripe: the license is granted from the paid session (the webhook does the same), then the console opens.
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
  if (busy === 'confirm') return <div className="wrap page lic-wait"><Spinner /><p className="mute">{t('Activating your license…', '正在激活许可…')}</p></div>;

  const pick = async (plan: Plan) => {
    setBusy(plan);
    try { if (await getLicense(plan)) { await refresh(); toast(t('Creator license active.', '创作者许可已生效。')); navigate('/console', true); } else return; }
    catch (e) { toast((e as Error).message, true); }
    setBusy(null);
  };
  const len = termLength(offers.term.days);
  const noPay = (cents: number) => cents > 0 && !offers.payments;
  const common = [t('The creator console', '创作者控制台'), t('Publish as many games as you like', '不限数量发布游戏'), t('Sell games and withdraw earnings', '出售游戏并提现收益')];

  return (
    <div className="wrap page lic-page">
      {user?.license.expired && <Notice tone="info" title={t('Your license ended on {date}', '你的许可已于 {date} 到期', { date: date(user.license.until) })}>{t('Choose a license to open the console again. Your live games stay live.', '选择一种许可即可重新打开控制台。已上线的游戏会继续上线。')}</Notice>}
      <header className="lic-head">
        <Eyebrow tone="accent">{t('Creator license', '创作者许可')}</Eyebrow>
        <h1>{t('Choose your license', '选择你的许可')}</h1>
        <p className="mute">{t('Pay once. No subscription, nothing renews by itself.', '一次付清。不是订阅，不会自动续费。')}</p>
      </header>

      <div className="lic-plans">
        <Plan plan="term" cents={offers.term.cents} name={t('Creator · {len}', '创作者 · {len}', { len })}
          pitch={t('Everything a creator needs, for {len}.', '创作者所需的一切，为期 {len}。', { len })}
          unit={t('one-time · valid {len}', '一次性 · 有效期 {len}', { len })}
          perks={[...common, t('Valid for {len} from the day you get it', '自获取之日起 {len} 内有效', { len })]}
          cta={offers.term.cents > 0 ? t('Choose {len}', '选择 {len}', { len }) : t('Get it free', '免费获取')}
          busy={busy === 'term'} disabled={!!busy || noPay(offers.term.cents)} onPick={() => void pick('term')} />
        <Plan plan="lifetime" featured cents={offers.lifetime.cents} name={t('Creator · Lifetime', '创作者 · 永久')}
          pitch={t('Pay once and keep creating for good.', '一次付费，永久创作。')}
          unit={t('one-time · never expires', '一次性 · 永不过期')}
          perks={[...common, t('Never expires, nothing to renew', '永不过期，无需续期')]}
          cta={offers.lifetime.cents > 0 ? t('Choose lifetime', '选择永久') : t('Get it free', '免费获取')}
          busy={busy === 'lifetime'} disabled={!!busy || noPay(offers.lifetime.cents)} onPick={() => void pick('lifetime')} />
      </div>

      <div className="lic-foot">
        {(noPay(offers.term.cents) || noPay(offers.lifetime.cents)) && <Notice tone="bad">{t('Payments are not set up on this platform yet.', '平台尚未开通支付。')}</Notice>}
        <p className="dim fs-sm">{t('The two licenses cannot be converted into each other, and while one is valid you cannot buy the other. Payment by Stripe.', '两种许可不能互相转换；在一种许可有效期内，不能购买另一种。通过 Stripe 支付。')} <a href="/legal/refunds">{t('Refund policy', '退款政策')}</a></p>
      </div>
    </div>
  );
}

/** How a creator's license stands now: days left and the share of the term still to run. */
function standing(license: Lic, termDays: number) {
  const life = license.plan === 'lifetime';
  const left = !life && license.until ? Math.max(0, Math.ceil((license.until - Date.now()) / DAY)) : 0;
  return { life, left, share: life ? 1 : Math.min(1, left / Math.max(1, termDays)) };
}

/** The license as a card: a foil credential with the plan, the holder and how long it runs. */
function LicenseCard({ license, name, brand, termDays }: { license: Lic; name: string; brand: string; termDays: number }) {
  const { life, left, share } = standing(license, termDays);
  return (
    <div className={'lic-card ink' + (life ? ' life' : '')} role="group" aria-label={t('Creator license', '创作者许可')}>
      <div className="lic-card-top">
        <span className="lic-brand">{brand}</span>
        <Badge tone="good">{t('Active', '有效')}</Badge>
      </div>
      <div className="lic-card-mid">
        <div className="lic-seal" aria-hidden="true"><svg viewBox="0 0 40 40"><path d="M20 3l4.2 8.6 9.5 1.4-6.9 6.7 1.6 9.4L20 24.7l-8.4 4.4 1.6-9.4-6.9-6.7 9.5-1.4z" /></svg></div>
        <div className="lic-body">
          <span className="lic-eye">{t('Creator license', '创作者许可')}</span>
          <b className="lic-title">{life ? t('Lifetime', '永久') : t('Time-limited', '限时')}</b>
          <span className="lic-meta">{life ? t('Never expires', '永不过期') : t('{n} days left', '剩余 {n} 天', { n: left })}</span>
        </div>
      </div>
      {!life && <span className="lic-meter" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(share * 100)} aria-label={t('Time left', '剩余时间')}><i style={{ width: `${Math.max(4, Math.round(share * 100))}%` }} /></span>}
      <div className="lic-card-foot">
        <span><small>{t('Holder', '持有人')}</small><b className="clip">{name}</b></span>
        <span><small>{t('Since', '起始')}</small><b>{date(license.since)}</b></span>
        <span><small>{t('Valid until', '有效期至')}</small><b>{life ? t('Forever', '永久') : date(license.until)}</b></span>
      </div>
    </div>
  );
}

/** /license for a creator: their license, what it opens, and the terms it was bought on. */
function MyLicense() {
  const { user, config } = useApp(), lic = user!.license;
  const termDays = Math.max(1, Number(config.settings.license_term_days) || 365);
  const { life, left } = standing(lic, termDays);
  const brand = String(config.settings.brand_name || 'HearthCade');
  const opens: [IconKind, string, string, string][] = [
    ['desk', '/console', t('Creator console', '创作者控制台'), t('Follow your games, previews and players.', '管理你的游戏、预览与玩家。')],
    ['wand', '/console/workbench', t('Publish without limits', '不限数量发布'), t('Make and ship as many games as you like.', '想做多少款游戏都可以发布。')],
    ['spark', '/console/earnings', t('Sell and withdraw', '出售并提现'), t('Sell games and take out your earnings.', '出售游戏并提取你的收益。')],
    ['store', '/creator-store', t('Creator Store', '创作者商店'), t('Share and sell the skills your agent builds.', '分享和出售你的智能体构建的技能。')],
  ];
  return (
    <div className="wrap page lic-own">
      <PageHeader eyebrow={t('Creator license', '创作者许可')} title={t('Your license', '你的许可')}
        sub={life ? t('A lifetime license: it never expires and there is nothing to renew.', '永久许可：永不过期，无需续期。') : t('A time-limited license, valid until {date}.', '限时许可，有效期至 {date}。', { date: date(lic.until) })}
        actions={<Button to="/console" variant="primary">{t('Open console', '打开控制台')} <em aria-hidden="true">→</em></Button>} />

      <div className="lic-own-grid">
        <LicenseCard license={lic} name={user!.name} brand={brand} termDays={termDays} />
        <section className="card lic-facts" aria-label={t('License details', '许可详情')}>
          <header><h3>{t('Details', '详情')}</h3></header>
          <dl>
            <div><dt>{t('Status', '状态')}</dt><dd><Badge tone="good">{t('Active', '有效')}</Badge></dd></div>
            <div><dt>{t('Plan', '类型')}</dt><dd>{life ? t('Lifetime', '永久') : t('Time-limited · {len}', '限时 · {len}', { len: termLength(termDays) })}</dd></div>
            <div><dt>{t('Started', '开始于')}</dt><dd>{date(lic.since)}</dd></div>
            <div><dt>{t('Ends', '到期')}</dt><dd>{life ? t('Never', '永不') : <>{date(lic.until)} <span className="dim">· {t('{n} days left', '剩余 {n} 天', { n: left })}</span></>}</dd></div>
            <div><dt>{t('Payment', '付款')}</dt><dd>{t('One-time, no subscription', '一次性，非订阅')}</dd></div>
            <div><dt>{t('Renewal', '续期')}</dt><dd>{life ? t('Nothing to renew', '无需续期') : t('Never automatic', '从不自动续费')}</dd></div>
          </dl>
        </section>
      </div>

      {!life && left <= 30 && (
        <Notice tone="info" title={t('Your license ends in {n} days', '你的许可将在 {n} 天后到期', { n: left })}>
          {t('Once it ends, come back here to get a new one. Your live games stay live in the meantime.', '到期后回到这里即可获取新许可。在此期间，已上线的游戏会继续上线。')}
        </Notice>
      )}

      <section className="lic-opens" aria-labelledby="lic-opens-h">
        <h2 id="lic-opens-h">{t('What your license opens', '你的许可包含')}</h2>
        <div className="lic-tiles">
          {opens.map(([icon, to, title, text]) => (
            <Link key={to} to={to} className="lic-tile surface">
              <span className="lic-tile-i"><Icon kind={icon} /></span>
              <b>{title}</b>
              <span>{text}</span>
            </Link>
          ))}
        </div>
      </section>

      <p className="dim fs-sm lic-own-note">{t('The two licenses cannot be converted into each other, and while one is valid you cannot buy the other. Payment by Stripe.', '两种许可不能互相转换；在一种许可有效期内，不能购买另一种。通过 Stripe 支付。')} <a href="/legal/refunds">{t('Refund policy', '退款政策')}</a></p>
    </div>
  );
}

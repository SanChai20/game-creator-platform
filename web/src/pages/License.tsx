// Creator license purchase, status and console entry.
import { useEffect, useState, type ReactNode } from 'react';
import { api, countryName, countryOptions, date, Link, navigate, query, t, usd, useApp, type License as Lic } from '../lib';
import { Badge, Button, Field, Icon, Notice, Select, Ticks, type IconKind } from '../ui';
import { ISO_COUNTRIES, sellerCountries, sellerCountryOpen } from '../../../src/contracts/commerce.ts';
import { Skeleton, Sk, SkBtn, SkT, SkText } from '../ui/skeleton';
import { gameCommission } from '../license-terms';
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

/** The buyer's declaration before a license checkout (src/license-declaration.ts): kept by the server with each purchase. */
type Decl = { individual: boolean; country: string; unsupported_ack: boolean; truthful: boolean };
const DECL0: Decl = { individual: false, country: '', unsupported_ack: false, truthful: false };

async function getLicense(plan: Plan, declaration: Decl): Promise<boolean> {
  const r = await api<{ url?: string; ok?: boolean }>('/billing/license', { body: { plan, declaration } });
  if (r.url) { location.href = r.url; return false; }
  return true;
}

const sellingOpen = (s: Record<string, unknown>, c: string) => sellerCountryOpen(s.seller_countries, c);
/** Every answer the declaration needs is given. */
const declared = (d: Decl, s: Record<string, unknown>) => d.individual && !!d.country && d.truthful && (sellingOpen(s, d.country) || d.unsupported_ack);

/** Who a creator license is for and whether a selling account can be opened in the buyer's country, both confirmed before
 *  checkout. Companies cannot sell here, and buyers where selling accounts are closed are advised not to buy. */
function Declaration({ value: d, onChange, settings: s }: { value: Decl; onChange: (d: Decl) => void; settings: Record<string, unknown> }) {
  const set = <K extends keyof Decl>(k: K, v: Decl[K]) => onChange({ ...d, [k]: v });
  const list = countryOptions(ISO_COUNTRIES);
  const supported = sellerCountries(s.seller_countries);
  const supportedNames = countryOptions(supported).map(([, name]) => name).join(t(', ', '、'));
  const open = d.country ? sellingOpen(s, d.country) : null;
  const check = (k: 'individual' | 'unsupported_ack' | 'truthful', text: ReactNode) => (
    <label className="hc-check-row hc-small">
      <input className="hc-check" type="checkbox" checked={d[k]} onChange={(e) => set(k, e.target.checked)} />
      <span>{text}</span>
    </label>
  );
  return (
    <section className="surface lic-decl">
      <h2>{t('Before you buy: your declaration', '购买前声明')}</h2>
      <p className="hc-small">{t('Creator licenses are for individuals only. To sell, you open a selling account with our payment provider in your own legal name.', '创作者许可仅面向个人。要销售作品，你需要以本人法定姓名在支付服务商开通收款商户账户。')}</p>
      <p className="hc-small">{t('Private persons, self-employed people and sole proprietors can open one. Companies, LLCs (including single-member LLCs), studios and other organisations cannot, so they could not sell.', '个人、自雇人士和个体经营者（独资经营者）都可以开通。公司、有限责任公司（包括一人 LLC）、工作室和其他组织不能开通，因此将无法销售。')}</p>
      {check('individual', t('I am an individual (a private person, self-employed person or sole proprietor) buying for myself, and I will sell in my own legal name.', '我是个人（个人、自雇人士或个体经营者），为自己购买，并将以本人法定姓名进行销售。'))}
      <Field label={t('Country you live in', '你居住的国家或地区')}>
        <Select value={d.country} onChange={(e) => onChange({ ...d, country: e.target.value, unsupported_ack: false })}>
          <option value="">{t('Choose…', '请选择…')}</option>
          {list.map(([c, n]) => <option key={c} value={c}>{n}</option>)}
        </Select>
      </Field>
      <details className="surface-sub lic-countries">
        <summary>
          <span>{t('View currently supported countries & regions for selling accounts ({n})', '查看当前支持开通收款商户账户的国家/地区（共 {n} 个）', { n: supported.length })}</span>
        </summary>
        <div className="lic-countries-body">
          {supportedNames && <p className="lic-countries-list">{supportedNames}</p>}
          <p className="hc-small">
            {t('Creators living elsewhere can still create and publish free games without a creator license.', '居住在其他国家或地区的创作者仍可创作和发布免费游戏，无需创作者许可。')}{' '}
            <Link className="hc-link" to="/legal/payouts">{t('Selling and payouts', '销售与打款')}</Link>
          </p>
        </div>
      </details>
      {open === true && <Notice tone="good">{t('You can open a selling account in {country}.', '你可以在{country}开通收款商户账户。', { country: countryName(d.country) })}</Notice>}
      {open === false && <Notice tone="warn">{t('Selling accounts are not available in {country} yet, so you could not sell games or build skills. We do not recommend buying a creator license. The list of countries is in the selling and payout policy.', '{country}暂不支持开通收款商户账户，你将无法销售游戏或构建技能。我们不建议你购买创作者许可。支持的国家和地区见《销售与打款政策》。', { country: countryName(d.country) })} <Link className="hc-link" to="/legal/payouts">{t('Selling and payouts', '销售与打款')}</Link></Notice>}
      {open === false && check('unsupported_ack', t('I understand that I could not sell anything, and I still want to buy.', '我了解我将无法进行任何销售，但仍然要购买。'))}
      {check('truthful', <>{t('My answers are true. If they are not, for example I am not an individual or I do not live in the country I chose, and I cannot sell because of that, the license is not refunded.', '以上回答真实无误。如回答不实（例如我不是个人，或我并不居住在所选国家或地区），因此无法销售的，许可费用不予退还。')} <Link className="hc-link" to="/legal/refunds">{t('Refund policy', '退款政策')}</Link></>)}
    </section>
  );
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
  const [pendingPay, setPendingPay] = useState(false), [decl, setDecl] = useState<Decl>(DECL0);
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
    try { if (await getLicense(plan, decl)) { await refresh(); toast(t('Creator license active.', '创作者许可已生效。')); navigate('/console', true); } else return; }
    catch (e) { toast((e as Error).message, true); }
    setBusy(null);
  };
  const len = termLength(offers.term.days);
  const noPay = (cents: number) => cents > 0 && !offers.payments;
  const features = [
    s.paid_games_enabled && config.payments
      ? t('Paid games and promotions (sales, free trials, coupons and bundles). {commission}', '付费游戏与促销（限时特价、免费试玩、折扣码与合集）。{commission}', { commission: gameCommission(s) })
      : t('Paid games and promotions (sales, free trials, coupons and bundles).', '付费游戏与促销（限时特价、免费试玩、折扣码与合集）。'),
    t('Creator AI assistant in the console.', '控制台中的创作者 AI 助手。'),
    t('Your own selling account, sales reports and payouts to your bank.', '你自己的收款商户账户、销售报表以及打款到你的银行账户。'),
    t('Sell build skills in the Creator Store.', '在创作者商店出售构建技能。'),
    t('Invite team members to collaborate on your projects.', '邀请团队成员协作开发你的项目。'),
    t('Host Game Jams and festivals.', '主办游戏创作节与游戏节。'),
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
          <p>{t('Free games and the Workbench are free for everyone. Pay once to unlock paid games and your own selling account, the creator AI assistant, team invitations and hosting jams. No subscription, never auto-renews.', '免费游戏与工作台对所有人免费开放。一次付清即可解锁付费游戏与你自己的收款商户账户、创作者 AI 助手、团队邀请以及主办活动。非订阅，永不自动续费。')}</p>
        </div>
      </div>

      <Notice tone="info">
        {t('Creating and publishing free games and using the Workbench are free for everyone — no creator license required.', '创作和发布免费游戏以及使用工作台对所有人免费开放——无需创作者许可。')}
      </Notice>

      {pendingPay && (
        <Notice tone="info">
          {t('Your payment is still being processed. Your creator license activates as soon as it goes through.', '你的付款仍在处理中，付款完成后创作者许可会立即生效。')}
        </Notice>
      )}

      {user?.license.expired && (
        <Notice tone="info" title={t('Your license ended on {date}', '你的许可已于 {date} 到期', { date: date(user.license.until) })}>
          {t('You can still manage and publish free games, use the Workbench, and open your selling account. Choose a license to publish paid game updates, set prices, use the creator assistant, invite team members or host jams again. Your live games stay live.', '你仍可管理和发布免费游戏、使用工作台，并进入你的收款商户账户。选择一种许可即可重新发布付费游戏更新、设置价格、使用创作者助手、邀请团队成员或主办活动。已上线的游戏会继续保持在线。')}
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

      <Declaration value={decl} onChange={setDecl} settings={s} />
      <div className="lic-plans">
        {choices.map(({ plan, title, duration, choose }) => {
          const { cents } = offers[plan];
          return (
            <PlanCard key={plan} title={title} duration={duration} features={features}
              price={cents > 0 ? usd(cents) : t('Free', '免费')}
              action={<Button variant="primary" size="lg" block loading={busy === plan}
                onClick={() => void pick(plan)} disabled={!!busy || noPay(cents) || !declared(decl, s)}>
                {cents > 0 ? choose : t('Get it free', '免费获取')}
              </Button>}
            />
          );
        })}
      </div>
      <div className="hc-col" style={{ gap: 6 }}>
        <p className="hc-small lic-terms">
          {t('HearthCade and creator licenses are for individual natural-person creators only (solo or collaborating on a project; the project owner is always the seller). Company and business accounts are not supported.', 'HearthCade 及创作者许可仅面向个人自然人创作者（可单人或邀请协作成员，卖家始终为项目所有者本人），不支持企业或公司账户。')}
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
    ['coin', '/console/earnings', t('Sell your games', '出售游戏'), t('Paid games, promotions and sales reports. Players pay straight into your own selling account.', '付费游戏、促销活动与销售报表。玩家直接付款到你自己的收款商户账户。')],
    ['ask', '/console', t('Creator AI assistant', '创作者 AI 助手'), t('Ask the AI assistant anywhere across the creator console.', '在创作者控制台的各个页面随时使用 AI 助手。')],
    ['tag', '/creator-store', t('Creator Store', '创作者商店'), t('Sell the build skills your agent builds.', '出售你的智能体构建的构建技能。')],
    ['users', '/console', t('Team projects and jams', '团队项目与活动'), t('Invite team members to collaborate and host Game Jams on Events.', '邀请团队成员协作开发，并在活动页主办游戏创作节与游戏节。')],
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
          {t('After it ends, you can still manage and publish free games and open your selling account, while paid-game updates, pricing, the creator assistant, team invitations and hosting jams pause until you get a new license. Your live games stay live.', '到期后你仍可管理和发布免费游戏并进入你的收款商户账户，而付费游戏更新、定价、创作者助手、团队邀请和主办活动会暂停，直到获取新许可。已上线的游戏会继续保持在线。')}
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
            <Link key={title} to={to} className="ap-feat">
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
    ['coin', t('Sell your games', '出售游戏'), t('Paid games, promotions and sales reports. Players pay straight into your own selling account.', '付费游戏、促销活动与销售报表。玩家直接付款到你自己的收款商户账户。')],
    ['ask', t('Creator AI assistant', '创作者 AI 助手'), t('Ask the AI assistant anywhere across the creator console.', '在创作者控制台的各个页面随时使用 AI 助手。')],
    ['tag', t('Creator Store', '创作者商店'), t('Sell the build skills your agent builds.', '出售你的智能体构建的构建技能。')],
    ['users', t('Team projects and jams', '团队项目与活动'), t('Invite team members to collaborate and host Game Jams on Events.', '邀请团队成员协作开发，并在活动页主办游戏创作节与游戏节。')],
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
    <SkT key="f0" w={220} />,
    t('Creator AI assistant in the console.', '控制台中的创作者 AI 助手。'),
    t('Your own selling account, sales reports and payouts to your bank.', '你自己的收款商户账户、销售报表以及打款到你的银行账户。'),
    t('Sell build skills in the Creator Store.', '在创作者商店出售构建技能。'),
    t('Invite team members to collaborate on your projects.', '邀请团队成员协作开发你的项目。'),
    t('Host Game Jams and festivals.', '主办游戏创作节与游戏节。'),
  ];
  return (
    <Skeleton className={active ? 'ap-flow' : 'ap-flow lic-offers'}>
      <div className="ap-head">
        <div>
          <h1>{active ? t('Your license', '你的许可') : t('Creator license', '创作者许可')}</h1>
          <p>{active ? <SkT w="min(340px, 72vw)" /> : t('Free games and the Workbench are free for everyone. Pay once to unlock paid games and your own selling account, the creator AI assistant, team invitations and hosting jams. No subscription, never auto-renews.', '免费游戏与工作台对所有人免费开放。一次付清即可解锁付费游戏与你自己的收款商户账户、创作者 AI 助手、团队邀请以及主办活动。非订阅，永不自动续费。')}</p>
        </div>
        {active && <div className="acts"><SkBtn w={142} /></div>}
      </div>
      {!active && (
        <Notice tone="info">
          {t('Creating and publishing free games and using the Workbench are free for everyone — no creator license required.', '创作和发布免费游戏以及使用工作台对所有人免费开放——无需创作者许可。')}
        </Notice>
      )}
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
              {t('HearthCade and creator licenses are for individual natural-person creators only (solo or collaborating on a project; the project owner is always the seller). Company and business accounts are not supported.', 'HearthCade 及创作者许可仅面向个人自然人创作者（可单人或邀请协作成员，卖家始终为项目所有者本人），不支持企业或公司账户。')}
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

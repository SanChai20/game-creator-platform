// Creator Sales (/console/earnings): the creator's own shop. Players pay the creator directly: every game, gift and build
// skill sale is charged on the creator's own selling account (src/sellers.ts, docs/connect-usd.md), so there is no balance
// here and nothing to withdraw. The page sets that account up and opens its dashboard (balance, payouts, refunds, disputes,
// tax forms), and shows the platform's record of each sale. Who the payment partner is stays out of the copy
// (tests/no-vendor-names.mjs). Quiet software: .ap-head + selling account panel + .ap-stats + orders, then sales by game
// and by skill.
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, date, dateTime, Fail, getLang, Link, locale, navigate, num, query, t, usd, useAct, useApp, useData } from '../lib';
import { ask } from '../ask';
import { Badge, Button, Field, Help, KeyValue, ListPager, Modal, Notice, Select, Stat, StatusBadge, Switch, Table, Textarea, Ticks } from '../ui';
import { awardStatusLabel, localizedLabel, prizeKindLabel, trackLabel } from '../jam-badges';
import { Sk, Skeleton, SkBtn, SkLines, SkT, SkTable } from '../ui/skeleton';
import {
  DEFAULT_PLATFORM_FEE_OPEN_PERCENT,
  DEFAULT_PLATFORM_FEE_PERCENT,
  DEFAULT_SKILL_FEE_PERCENT,
  formatSaleBreakdown,
  orderStatusKey,
  type SaleBreakdown,
} from '../../../src/contracts/commerce.ts';

interface EarningsOrder {
  id: string;
  item: 'game' | 'skill';
  project_id: string;
  title: string;
  slug: string;
  price_cents: number;
  refunded_cents?: number;
  fee_cents: number;
  net_cents: number;
  currency?: string;
  status: string;
  created_at: number;
  refunded_at?: number | null;
  gift?: number | boolean;
  duplicate?: number | boolean;
  refund_status?: string | null;
  breakdown?: SaleBreakdown;
}

/** The creator's selling account as the server reads it (src/sellers.ts sellerView). */
interface SellerDto {
  has_account: boolean;
  ready: boolean;
  requirements_due: boolean;
  /** the way in is locked after "it wasn't me" (src/safety.ts) */
  locked: boolean;
  country: string | null;
  can_reset: boolean;
  agreement: { version: string; accepted: boolean; accepted_at: number | null };
  countries: string[];
  suggested_country: string | null;
  priced_items?: number;
  /** what stops a sale now (src/earnings.ts sellerBlock), null when nothing does */
  block?: string | null;
}
/** What the payment service says about the account when it is asked now. */
interface SellerState { ready: boolean; requirements_due: boolean; closed: boolean; rejected: boolean; other_mode?: boolean }

interface EarningsData {
  seller?: SellerDto;
  mfa_ready?: boolean;
  commission_change?: { on: string; cut?: number; open?: number; skill?: number } | null;
  fee_percent?: number;
  fee_open_percent?: number;
  skill_fee_percent?: number;
  game_sales?: { n?: number; gross?: number; fees?: number; net?: number };
  skill_sales?: { n?: number; gross?: number; fees?: number; net?: number };
  payments?: boolean;
  risk?: any;
  safety?: any;
  user?: { creator?: boolean };
  policy?: { fee_percent?: number; fee_open_percent?: number; skill_fee_percent?: number };
  summary?: { total_sales?: number; total_gross_cents?: number; total_fees_cents?: number; total_net_cents?: number };
  jam_cash_prizes_enabled?: boolean;
  jam_commercial_promos_enabled?: boolean;
  jam_awards?: any[];
  promos?: any[];
}

function orderStatus(o: EarningsOrder) {
  const k = orderStatusKey(o);
  if (k === 'refund_pending') return <Badge tone="warn">{t('Refund pending', '退款处理中')}</Badge>;
  if (k === 'refund_failed') return <Badge tone="bad">{t('Refund failed', '退款失败')}</Badge>;
  if (k === 'duplicate_refunded') return <Badge>{t('Duplicate, refunded', '重复付款·已退款')}</Badge>;
  if (k === 'partly_refunded') return <Badge tone="warn">{t('Partly refunded', '部分退款')}</Badge>;
  return <StatusBadge status={o.status} />;
}

/** Orders, newest first: all of the creator's games, or one game's (project) on its Sales data tab. */
export function OrdersCard({ stamp, pending, bare, project, actions }: { stamp: number; pending?: boolean; bare?: boolean; project?: string; actions?: ReactNode }) {
  const [page, setPage] = useState(1);
  const { data, error, loading, stale, reload } = useData<any>(pending ? null : `/console/earnings/orders?page=${page}&per_page=15${project ? `&project=${encodeURIComponent(project)}` : ''}`);
  useEffect(() => { if (stamp > 0) void reload(); }, [stamp]); // eslint-disable-line react-hooks/exhaustive-deps
  const head = [t('When', '时间'), t('Item', '商品'), t('Status', '状态'), t('Price', '售价'), t('Platform fee', '平台抽成'), t('To you', '归你所得')];
  const tableSk = <SkTable rows={stale ? data.orders?.length || 3 : 3} head={head} num={[3, 4, 5]} />;
  return (
    <section className="ap-sec ap-earnings-history">
      <header>
        <h2>{t('Orders', '订单')}</h2>
        <Help label={t('About orders', '关于订单')} text={t('Every sale of your games, gifts and build skills. The platform fee is our commission on the price before tax. To you is what is left, before the card fee our payment partner takes from your selling account. That account shows each payment with its fee, and your payouts.', '你的游戏、礼物和构建技能的每一笔销售。平台抽成按不含税售价计算；“归你所得”是剩下的部分，未扣除支付合作方从你的收款商户账户中收取的支付手续费。该账户里可以看到每笔付款及其手续费，以及你的打款记录。')} />
        {actions && <><span className="hc-spacer" />{actions}</>}
      </header>
      {error && !data ? <Fail error={error} retry={reload} />
        : pending || (loading && !data) || stale ? (bare ? tableSk : <Skeleton>{tableSk}</Skeleton>)
        : data?.orders?.length ? (
          <>
            <Table>
              <thead><tr>{head.map((h, i) => <th key={i} className={i >= 3 ? 'n' : undefined}>{h}</th>)}</tr></thead>
              <tbody>{data.orders.map((o: any) => {
                const bd: SaleBreakdown = o.breakdown ?? formatSaleBreakdown(o);
                return (
                <tr key={o.item + o.id}>
                  <td className="hc-mute when">{dateTime(o.created_at)}</td>
                  <td className="note"><span title={o.title}>
                    {project ? <span>{o.title}</span> : <Link className="hc-link" to={`/console/p/${o.project_id}/revenue`}>{o.title}</Link>}
                    <span className="hc-mute"> · {o.item === 'skill' ? t('Build skill', '构建技能') : o.gift ? t('Gift', '礼物') : t('Game', '游戏')}</span>
                  </span></td>
                  <td className="what">{orderStatus(o)}</td>
                  <td className="n">{usd(bd.grossCents)}</td>
                  <td className="n hc-mute">{usd(bd.feeCents)}</td>
                  <td className="n amt" style={bd.isSettled ? { color: 'var(--good)', fontWeight: 700 } : { fontWeight: 700, textDecoration: 'line-through' }}>{usd(bd.netCents)}</td>
                </tr>
                );
              })}</tbody>
            </Table>
            <ListPager flush page={page} total={data.total} perPage={data.per_page || 15} onPage={setPage} />
          </>
        ) : <div className="ap-panel"><p className="hc-mute">{t('No orders yet. Sales of your paid games and build skills appear here.', '暂无订单。付费游戏和构建技能的销售会显示在这里。')}</p></div>}
    </section>
  );
}

function ByGameCard({ stamp, pending, bare }: { stamp: number; pending?: boolean; bare?: boolean }) {
  const [page, setPage] = useState(1);
  const { data, error, loading, stale, reload } = useData<any>(pending ? null : `/console/earnings/by-game?page=${page}&per_page=10`);
  useEffect(() => { if (stamp > 0) void reload(); }, [stamp]); // eslint-disable-line react-hooks/exhaustive-deps
  const head = [t('Game', '游戏'), t('Sales', '销量'), t('Buyers paid', '买家支付'), t('Platform fees', '平台抽成'), t('To you', '归你所得')];
  const tableSk = <SkTable rows={stale ? data.by_game?.length || 3 : 3} head={head} num={[1, 2, 3, 4]} />;
  return (
    <section className="ap-sec ap-earnings-sales">
      <header><h2>{t('Game sales by game', '按游戏统计游戏销售')}</h2></header>
      {error && !data ? <Fail error={error} retry={reload} />
        : pending || (loading && !data) || stale ? (bare ? tableSk : <Skeleton>{tableSk}</Skeleton>)
        : data?.by_game?.length ? (
          <>
            <Table>
              <thead><tr>{head.map((h, i) => <th key={i} className={i ? 'n' : undefined}>{h}</th>)}</tr></thead>
              <tbody>{data.by_game.map((g: any) => <tr key={g.slug}><td><Link className="hc-link clip2" to={`/console/p/${g.id}/revenue`} title={g.title}>{g.title}</Link></td><td className="n">{g.n}</td><td className="n">{usd(g.gross || 0)}</td><td className="n">{usd(g.fees || 0)}</td><td className="n">{usd(g.net)}</td></tr>)}</tbody>
            </Table>
            <ListPager flush compact page={page} total={data.total} perPage={data.per_page || 10} onPage={setPage} />
          </>
        ) : <div className="ap-panel"><p className="hc-mute">{t('No sales yet. Set a price on a game from its project page.', '还没有销售。可以在项目页面为游戏设置价格。')}</p></div>}
    </section>
  );
}

function BySkillCard({ stamp, pending, bare }: { stamp: number; pending?: boolean; bare?: boolean }) {
  const [page, setPage] = useState(1);
  const { data, error, loading, stale, reload } = useData<any>(pending ? null : `/console/earnings/by-skill?page=${page}&per_page=10`);
  useEffect(() => { if (stamp > 0) void reload(); }, [stamp]); // eslint-disable-line react-hooks/exhaustive-deps
  const head = [t('Skill of', '技能所属游戏'), t('Copies', '复制次数'), t('Sales', '销量'), t('Buyers paid', '买家支付'), t('Platform fees', '平台抽成'), t('To you', '归你所得')];
  const tableSk = <SkTable rows={stale ? data.by_skill?.length || 3 : 3} head={head} num={[1, 2, 3, 4, 5]} />;
  return (
    <section className="ap-sec ap-earnings-sales">
      <header>
        <h2>{t('Skill sales by game', '按游戏统计技能销售')}</h2>
        <span className="hc-spacer" />
        <Link className="hc-link hc-small" to="/creator-store">{t('Creator Store', '创作者商店')} →</Link>
      </header>
      {error && !data ? <Fail error={error} retry={reload} />
        : pending || (loading && !data) || stale ? (bare ? tableSk : <Skeleton>{tableSk}</Skeleton>)
        : data?.by_skill?.length ? (
          <>
            <Table>
              <thead><tr>{head.map((h, i) => <th key={i} className={i ? 'n' : undefined}>{h}</th>)}</tr></thead>
              <tbody>{data.by_skill.map((g: any) => <tr key={g.slug}><td><Link className="hc-link clip2" to={`/console/p/${g.id}/revenue`} title={g.title}>{g.title}</Link></td><td className="n">{num(g.copies)}</td><td className="n">{g.n}</td><td className="n">{usd(g.gross || 0)}</td><td className="n">{usd(g.fees || 0)}</td><td className="n">{usd(g.net)}</td></tr>)}</tbody>
            </Table>
            <ListPager flush compact page={page} total={data.total} perPage={data.per_page || 10} onPage={setPage} />
          </>
        ) : <div className="ap-panel"><p className="hc-mute">{t('No shared skills yet. Turn on Open Implementation on a game to put its build skill in the Creator Store.', '还没有分享的技能。为游戏开启开放实现，即可将其构建技能上架创作者商店。')}</p></div>}
    </section>
  );
}

/** Country codes as names in the reader's language, sorted. */
function countryOptions(codes: string[]): [string, string][] {
  let dn: Intl.DisplayNames | null = null;
  try { dn = new Intl.DisplayNames([locale()], { type: 'region' }); } catch { /* older browser: codes only */ }
  return codes.map((c): [string, string] => [c, dn?.of(c) || c]).sort((a, b) => a[1].localeCompare(b[1], locale()));
}
const countryName = (c?: string | null) => (c ? countryOptions([c])[0][1] : '—');

export const EarningsSkeleton = () => (
  <Skeleton className="ap-flow">
    <div className="ap-head">
      <div style={{ flex: 1, minWidth: 0 }}>
        <h1>{t('Sales', '销售')}</h1>
        <p><SkLines lines={getLang() === 'en' || getLang() === 'es' ? 4 : 3} w="100%" last="44%" /></p>
      </div>
    </div>
    <section className="ap-sec">
      <header>
        <h2>{t('Your selling account', '你的收款商户账户')}</h2>
        <Sk kind="tag" className="sk-badge" w={104} />
        <span className="hc-spacer" />
        <SkBtn w={168} />
      </header>
      <div className="ap-panel">
        <div className="ap-split even">
          <SkLines lines={5} w="100%" last="60%" />
          <KeyValue items={[
            [t('Country', '国家/地区'), <SkT key="c" w={96} />],
            [t('Payouts', '打款'), <SkT key="p" w={150} />],
            [t('Platform commission', '平台抽成'), <SkT key="f" w={120} />],
          ]} />
        </div>
      </div>
    </section>
    <div className="ap-stats">
      <Stat label={t('Game sales', '游戏销量')} value={<SkT w={56} />} sub={<SkT w={104} />} />
      <Stat label={t('Skill sales', '技能销量')} value={<SkT w={56} />} sub={<SkT w={104} />} />
      <Stat label={t('Platform commission', '平台抽成')} value={<SkT w={72} />} sub={t('taken from each sale', '从每笔销售中收取')} />
      <Stat label={t('To you', '归你所得')} value={<SkT w={72} />} sub={t('before card fees', '未扣支付手续费')} />
    </div>
    <OrdersCard stamp={0} pending bare />
    <ByGameCard stamp={0} pending bare />
    <BySkillCard stamp={0} pending bare />
  </Skeleton>
);

const RISK_REASON = (r?: string | null) => ({
  unauthorised: t('Several recent payments were reported as unauthorised.', '近期有几笔付款被报告为未经授权。'),
  connected: t('Some recent sales appear to come from accounts connected to yours.', '近期有些销售似乎来自与你有关联的账户。'),
} as Record<string, string>)[r || ''] || t('Some recent activity on your account needs a check.', '你账户近期的一些活动需要核查。');

/** "Was this you?" after sign-in changes from a new device (account safety track): the way into the selling account waits. */
function SafetyCheck({ check, onChanged }: { check: any; onChanged: () => void }) {
  const { busy, act } = useAct();
  const answer = (yes: boolean) => act('safety', async () => { await api(`/console/safety/${check.id}`, { body: { answer: yes ? 'yes' : 'no' } }); onChanged(); },
    yes ? t('Thanks. You can open your selling account again.', '谢谢，你又可以打开收款商户账户了。') : t('Your selling account is locked here and other devices are signed out. We will contact you.', '这里已锁定你的收款商户账户入口，其他设备已退出登录。我们会联系你。'));
  return (
    <Notice tone="warn" title={t('Was this you?', '是你本人操作的吗？')} actions={<>
      <Button size="sm" variant="primary" disabled={busy === 'safety'} onClick={() => answer(true)}>{t('Yes, it was me', '是我本人')}</Button>
      <Button size="sm" variant="danger" disabled={busy === 'safety'} onClick={() => answer(false)}>{t("No, it wasn't me", '不是我')}</Button>
    </>}>
      {t('Your sign-in details were changed from a new device on {date}. Your selling account cannot be opened until you answer. Your sales go on.', '{date} 你的登录信息在一台新设备上被更改。在你回答之前无法打开收款商户账户，你的销售照常进行。', { date: dateTime(check.created_at) })}
    </Notice>
  );
}

/** New sales are paused while some sales are checked, and a way to ask for a review (src/risk.ts creatorRiskStatus). */
function RiskNotice({ risk, onChanged }: { risk: any; onChanged: () => void }) {
  const { busy, act } = useAct();
  const [open, setOpen] = useState(false), [text, setText] = useState('');
  if (!risk?.paused) return null;
  const send = () => act('appeal', async () => { await api('/console/earnings/risk/appeal', { body: { statement: text } }); setOpen(false); setText(''); onChanged(); }, t('Thanks. We received your request and will answer within 5 business days.', '谢谢。我们已收到你的申请，会在 5 个工作日内答复。'));
  const action = risk.appeal ? <Badge tone="info">{t('Review requested on {date}', '已于 {date} 申请复核', { date: date(risk.appeal.at) })}</Badge>
    : <Button size="sm" onClick={() => setOpen(true)}>{t('Tell us about these sales', '向我们说明这些销售')}</Button>;
  return (
    <>
      <Notice tone="warn" title={t('New sales are paused while we check some sales', '核查部分销售期间，已暂停新的销售')} actions={action}>
        {RISK_REASON(risk.reason)} {t('Your free games stay online, buyers keep what they own, and the money in your selling account is yours as before.', '你的免费游戏照常在线，买家保留已购内容，收款商户账户里的款项仍归你所有。')} {risk.until ? t('We will finish by {date}.', '我们会在 {date} 前完成。', { date: date(risk.until) }) : ''}
      </Notice>
      {open && (
        <Modal title={t('Ask for a review', '申请复核')} onClose={() => setOpen(false)} footer={<><Button onClick={() => setOpen(false)}>{t('Cancel', '取消')}</Button><Button variant="primary" disabled={busy === 'appeal' || text.trim().length < 10} onClick={send}>{t('Send', '发送')}</Button></>}>
          <Field label={t('What should we know about these sales?', '关于这些销售，我们需要了解什么？')}>
            <Textarea rows={5} maxLength={4000} value={text} onChange={(e) => setText(e.target.value)} />
          </Field>
        </Modal>
      )}
    </>
  );
}

/** Opens a page of the payment partner. Its links work once and only for a few minutes, so a new one is asked for each time;
 *  the server wants a fresh check with an authenticator app or a passkey first (api() shows that dialog). */
const goTo = async (path: string, body: Record<string, unknown> = {}) => { const r = await api<{ url: string }>(path, { body }); window.location.assign(r.url); };
const SETUP = '/billing/seller-account', DASHBOARD = '/billing/seller-account/dashboard';

/**
 * The creator's selling account: opening it, finishing what is missing, and the way into it. Everything about the creator's
 * identity, bank account and tax is entered on the payment partner's own pages.
 */
function SellerCard({ data, state, onState, onChanged }: { data: EarningsData; state: SellerState | null; onState: (s: SellerState | null) => void; onChanged: () => void }) {
  const { config } = useApp(), { busy, act } = useAct();
  const sel = data.seller || { has_account: false, ready: false, requirements_due: false, locked: false, country: null, can_reset: false, agreement: { version: '', accepted: false, accepted_at: null }, countries: [], suggested_country: null } as SellerDto;
  const [country, setCountry] = useState(sel.suggested_country || ''), [agree, setAgree] = useState(false);
  const options = useMemo(() => countryOptions(sel.countries), [sel.countries]);
  const has = sel.has_account, ready = has && sel.ready, due = has && sel.requirements_due;
  const cut = data.policy?.fee_percent ?? data.fee_percent ?? DEFAULT_PLATFORM_FEE_PERCENT, skill = data.policy?.skill_fee_percent ?? data.skill_fee_percent ?? DEFAULT_SKILL_FEE_PERCENT;

  const setup = () => act('setup', () => goTo(SETUP, has ? {} : { country, agree }));
  const enter = () => act('enter', () => goTo(DASHBOARD));
  const check = () => act('check', async () => { onState(await api<SellerState>('/billing/seller-account/refresh', { method: 'POST' })); onChanged(); });
  const accept = () => act('accept', async () => { await api('/billing/seller-account/agreement', { body: { agree: true } }); onChanged(); }, t('Thanks. You accepted the current agreement.', '谢谢，你已接受最新协议。'));
  const reset = async () => {
    const gone = state?.closed || state?.other_mode;
    if (!gone && !(await ask({ title: t('Start the setup again with another country? What you entered so far is dropped.', '要用其他国家/地区重新开始设置吗？你目前填写的内容将被丢弃。'), confirm: t('Start again', '重新开始'), danger: true }))) return;
    act('reset', async () => { await api('/billing/seller-account/reset', { body: {} }); onState(null); onChanged(); }, t('Choose the country you sell from, then set up your selling account again.', '请选择你开展销售的国家/地区，然后重新设置收款商户账户。'));
  };
  // an account that waits for nothing from the creator and still cannot take payments: ask what the payment partner says
  useEffect(() => {
    if (!has || ready || due || state) return;
    let live = true;
    api<SellerState>('/billing/seller-account/refresh', { method: 'POST' }).then((r) => { if (live) { onState(r); if (r.ready || r.requirements_due) onChanged(); } }, () => undefined);
    return () => { live = false; };
  }, [has, ready, due]); // eslint-disable-line react-hooks/exhaustive-deps

  const badge = sel.locked ? <Badge tone="bad">{t('Locked', '已锁定')}</Badge>
    : ready ? <Badge tone="good">{t('Taking payments', '可以收款')}</Badge>
    : !has ? <Badge>{t('Not set up', '未设置')}</Badge>
    : state?.closed ? <Badge tone="bad">{t('Closed', '已关闭')}</Badge>
    : state?.rejected ? <Badge tone="bad">{t('Not approved', '未获批准')}</Badge>
    : due || state?.other_mode ? <Badge tone="warn">{t('Setup not finished', '设置未完成')}</Badge> : <Badge tone="info">{t('Being checked', '核查中')}</Badge>;
  const legal = <><Link className="hc-link" to="/legal/creators">{t('Creator agreement', '创作者协议')}</Link>{' · '}<Link className="hc-link" to="/legal/payouts">{t('Selling and payouts', '销售与打款')}</Link></>;
  const changeCountry = has && sel.can_reset && !state?.closed && !state?.other_mode
    ? <Button variant="ghost" onClick={reset} disabled={busy === 'reset'}>{t('Change country', '更改国家/地区')}{sel.country ? ` (${sel.country})` : ''}</Button> : null;
  // an account that has sold keeps its way in even while it cannot take payments: the money in it is the creator's
  const enterButton = (variant: 'primary' | 'ghost') => <Button variant={variant} onClick={enter} disabled={busy === 'enter'}>{t('Open my selling account', '打开我的收款商户账户')} ↗</Button>;

  return (
    <section className="ap-sec">
      <header>
        <h2>{t('Your selling account', '你的收款商户账户')}</h2>
        {data.payments !== false && badge}
        <span className="hc-spacer" />
        {ready && !sel.locked && enterButton('primary')}
      </header>
      {data.safety && <SafetyCheck check={data.safety} onChanged={onChanged} />}
      {data.risk && <RiskNotice risk={data.risk} onChanged={onChanged} />}
      {sel.locked && <Notice tone="bad">{t('The way into your selling account is locked here, because you told us someone else changed your account. Players can still buy your games. Contact support to unlock it.', '你告诉过我们有人改动了你的账户，因此这里已锁定收款商户账户的入口。玩家仍可购买你的游戏。请联系客服解锁。')}</Notice>}
      {has && !sel.agreement.accepted && (
        <Notice tone="warn" title={t('The Creator Distribution Agreement has changed', '《创作者分发协议》已更新')} actions={<Button size="sm" variant="primary" onClick={accept} disabled={busy === 'accept'}>{t('Accept', '接受')}</Button>}>
          {t('Please read the new version and accept it.', '请阅读新版本并接受。')} {legal}
        </Notice>
      )}
      <div className="ap-panel">
        {!data.payments ? <Notice>{t('Selling is not open yet on this platform. You can still publish free games.', '本平台暂未开放销售。你仍然可以发布免费游戏。')}</Notice>
          : ready ? (
            <div className="ap-split even">
              <div className="hc-col" style={{ gap: 12 }}>
                <p>{t('You are the seller of your paid games and build skills. Each payment goes to the balance of your selling account, and our payment partner pays it out to your bank on your own schedule.', '你是付费游戏和构建技能的卖家。每笔付款都会进入你收款商户账户的余额，由支付合作方按你设定的周期打到你的银行账户。')}</p>
                <p className="hc-small hc-mute">{t('The account shows your balance, payouts, refunds, disputes and tax forms. Refunds under the refund policy are paid from your balance automatically, and the platform gives its commission back.', '账户里可以查看余额、打款、退款、争议和税表。符合退款政策的退款会自动从你的余额中支付，平台会退回相应的抽成。')}</p>
                {due && <Notice tone="warn" actions={<Button size="sm" onClick={setup} disabled={busy === 'setup' || sel.locked}>{t('Add the details', '补充信息')}</Button>}>{t('Our payment partner needs a few more details from you. If they are not added in time, players can no longer pay you.', '支付合作方还需要你补充一些信息。如果没有及时补充，玩家将无法再向你付款。')}</Notice>}
              </div>
              <KeyValue items={[
                [t('Country', '国家/地区'), countryName(sel.country)],
                [t('Payouts', '打款'), t('To your bank account', '打到你的银行账户')],
                [t('Platform commission', '平台抽成'), `${cut}% · ${t('skills', '技能')} ${skill}%`],
              ]} />
            </div>
          ) : (
            <div className="hc-col" style={{ gap: 16 }}>
              <p>{!has ? t('To sell games or build skills, open your own selling account. It takes a few minutes and is done once.', '要出售游戏或构建技能，请先开通你自己的收款商户账户。只需几分钟，且只需设置一次。')
                : state?.closed ? t('This selling account was closed. You can set up a new one.', '此收款商户账户已关闭。你可以重新开通一个。')
                : state?.other_mode ? t('This selling account was set up in the other payment mode (test or live). Set up a new one to sell.', '此收款商户账户是在另一种支付模式（测试或正式）下开通的。请重新开通一个以便销售。')
                : state?.rejected ? t('Our payment partner could not approve this account. Open it to see why, or contact support.', '支付合作方未能批准此账户。请打开账户查看原因，或联系客服。')
                : due ? t('A few details are still missing before players can pay you. Continue where you left off; it takes a few minutes.', '还缺少一些信息，补齐后玩家才能向你付款。从上次中断的地方继续即可，只需几分钟。')
                : t('Your details are being checked. This usually takes a few minutes, sometimes a few days. You do not need to do anything now.', '你的信息正在核验中，通常只需几分钟，有时需要几天。你现在无需操作。')}</p>
              {!!sel.priced_items && <Notice tone="warn">{t('You have priced games or skills. Players cannot buy them until your selling account is ready.', '你有已定价的游戏或技能。在收款商户账户就绪之前，玩家无法购买。')}</Notice>}
              {!has && (
                <>
                  <Ticks items={[
                    t('You are the seller: players pay you directly, and the platform takes its commission from each sale.', '你是卖家：玩家直接向你付款，平台从每笔销售中收取抽成。'),
                    t('You give your identity, tax and bank details to our payment partner on its own page. HearthCade never sees them.', '身份、税务和银行信息由你在支付合作方的页面上填写，HearthCade 看不到这些信息。'),
                    t('Our payment partner pays your balance out to your bank account.', '支付合作方会把你的余额打到你的银行账户。'),
                  ]} />
                  {config.settings.creator_fee_required && data.user?.creator === false && <Notice actions={<Button size="sm" to="/license">{t('Get a creator license', '获取创作者许可')}</Button>}>{t('A creator license comes first: with it you can open a selling account and sell.', '请先获取创作者许可：有了它才能开通收款商户账户并开始销售。')}</Notice>}
                  <Field label={t('Country you live in and sell from', '你居住并开展销售的国家/地区')} hint={t('It cannot be changed once the account has sales. Countries not listed are not open yet; you can still publish free games.', '账户有销售记录后便不能更改。未列出的国家/地区暂未开放，你仍然可以发布免费游戏。')}>
                    <Select style={{ maxWidth: 320 }} value={country} onChange={(e) => setCountry(e.target.value)}>
                      <option value="">{t('Choose a country', '选择国家/地区')}</option>
                      {options.map(([c, n]) => <option key={c} value={c}>{n}</option>)}
                    </Select>
                  </Field>
                  <label className="hc-row hc-small" style={{ gap: 10, alignItems: 'flex-start' }}>
                    <Switch checked={agree} onChange={(e) => setAgree(e.target.checked)} />
                    <span>{t('I sell as an individual, in my own name, and I accept the Creator Distribution Agreement and the Selling and Payout Policy.', '我以个人身份、以本人名义销售，并接受《创作者分发协议》和《销售与打款政策》。')} {legal}</span>
                  </label>
                </>
              )}
              {data.mfa_ready === false && <Notice>{t('Opening your selling account needs two-factor sign-in or a passkey. Add one on your account page first.', '打开收款商户账户需要两步验证或通行密钥。请先在账户页面添加。')} <Link className="hc-link" to="/account">{t('Account', '账户')}</Link></Notice>}
              <div className="hc-row wrap">
                {!has ? <Button variant="primary" onClick={setup} disabled={!country || !agree || busy === 'setup'} loading={busy === 'setup'}>{t('Set up my selling account', '开通我的收款商户账户')} ↗</Button>
                  : state?.closed || state?.other_mode ? <Button variant="primary" onClick={reset} disabled={busy === 'reset'}>{t('Set up a new account', '重新开通账户')}</Button>
                  : due ? <Button variant="primary" onClick={setup} disabled={busy === 'setup' || sel.locked} loading={busy === 'setup'}>{t('Continue setup', '继续设置')} ↗</Button>
                  : state?.rejected ? null : <Button onClick={check} disabled={busy === 'check'}>{t('Check again', '重新检查')}</Button>}
                {has && !sel.locked && (state?.rejected || !sel.can_reset) && enterButton('ghost')}
                {changeCountry}
              </div>
            </div>
          )}
      </div>
    </section>
  );
}

/** What a claimed cash prize is waiting for, in the winner's words (reasons from src/prize-payee.ts). */
const prizeStep = (r: string) => ({
  payee_details_required: t('Next: we email you to ask for your details: your name, country, tax form and how to pay you. Please answer that email.', '下一步：我们会发邮件询问你的资料：姓名、国家/地区、税表和收款方式。请回复那封邮件。'),
  prize_country_closed: t('We cannot send cash to your country. You can switch this award to equivalent platform benefits right away.', '我们无法向你所在的国家或地区发放现金。你可以立即将此奖金切换为等值平台权益包。'),
} as Record<string, string>)[r] || t('We are checking your details. You do not need to do anything now.', '我们正在核对你的资料，你暂时不需要做任何事。');

/** Official Jam Awards panel: claim cash prizes (license-free, rules + 18+ + fresh MFA) or switch to equivalent platform
 *  benefits. A cash prize is paid by the platform itself, by hand, and is no sale. */
function JamAwardsCard({ data, onChanged }: { data: EarningsData; onChanged: () => void }) {
  const { toast } = useApp(), { busy, act } = useAct();
  const awards: any[] = data.jam_awards || [];
  const [claimAward, setClaimAward] = useState<any | null>(null);
  const [rulesAccepted, setRulesAccepted] = useState(false);
  const [age18, setAge18] = useState(false);
  const [fallbackAward, setFallbackAward] = useState<any | null>(null);
  if (!awards.length) return null;

  const cashEnabled = !!data.jam_cash_prizes_enabled;
  const openClaim = (a: any) => { setClaimAward(a); setRulesAccepted(false); setAge18(false); };
  const openFallback = (a: any) => { setFallbackAward(a); setRulesAccepted(false); setAge18(false); };
  const submitClaim = () => claimAward && act('claim:' + claimAward.id, async () => {
    const r = await api<{ status: string; reason?: string; ready?: boolean }>(
      `/console/awards/${encodeURIComponent(claimAward.id)}/claim`,
      { body: { rules_accepted: rulesAccepted, age_18_confirmed: age18 } },
    );
    setClaimAward(null);
    onChanged();
    toast(r.ready || !r.reason ? t('Prize claimed. We will send it to your account.', '已领取。我们会把奖金汇到你的账户。') : `${t('Prize claimed.', '已领取。')} ${prizeStep(r.reason)}`);
  });

  const submitFallback = () => fallbackAward && act('fb:' + fallbackAward.id, async () => {
    await api(`/console/awards/${encodeURIComponent(fallbackAward.id)}/fallback`, {
      body: { rules_accepted: rulesAccepted, age_18_confirmed: age18 },
    });
    setFallbackAward(null);
    onChanged();
  }, t('Switched to equivalent platform benefits. Your package has been applied.', '已切换为等值平台权益包，相关权益已生效。'));

  return (
    <section className="ap-sec">
      <header>
        <h2>{t('Official event awards', '官方活动奖项')}</h2>
        <Help label={t('About official event awards', '关于官方活动奖项')} text={t('Awards earned by your games in official HearthCade jams and festivals. Claiming them is always free and never requires a creator license.', '你的作品在 HearthCade 官方创作节与游戏节中获得的奖项。领取完全免费，也不需要创作者许可证。')} />
        <span className="hc-spacer" />
        <Badge tone="accent" dot={false}>{num(awards.length)}</Badge>
      </header>
      <div className="ap-panel hc-col" style={{ gap: 12 }}>
        <Notice tone="info">
          {t('Claiming is free and never requires a creator license or a selling account. We send a cash prize straight to you: it is not one of your sales.', '领取完全免费，不需要创作者许可证，也不需要收款商户账户。现金奖金由我们直接汇给你，不计入你的销售。')}
        </Notice>
        {awards.map((a) => {
          const [stText, stTone] = awardStatusLabel(a.status);
          const isCash = a.kind === 'cash';
          const canClaim = isCash && a.status === 'awaiting_claim' && cashEnabled;
          const canFallback = isCash && cashEnabled && (a.status === 'awaiting_claim' || a.status === 'checking') && !a.being_paid;
          return (
            <div key={a.id} className="surface-sub hc-col" style={{ gap: 10, padding: 14, borderRadius: 'var(--r-ctrl, 12px)' }}>
              <div className="hc-row wrap" style={{ justifyContent: 'space-between', gap: 8 }}>
                <div className="hc-row wrap" style={{ gap: 8 }}>
                  <b>{localizedLabel(a.label || a.slot_key, a.label_i18n)}</b>
                  {a.rank != null && <Badge tone="accent" dot={false}>#{a.rank}</Badge>}
                  <Badge tone={stTone} dot={false}>{stText}</Badge>
                </div>
                {isCash && a.amount_cents > 0 && <b style={{ color: 'var(--good)', fontVariantNumeric: 'tabular-nums' }}>{usd(a.amount_cents)}</b>}
              </div>
              <div className="hc-small hc-mute">
                <Link className="hc-link" to={`/jams/${encodeURIComponent(a.jam_slug)}`}>{a.jam_title}</Link>
                {a.project_title && <> · {a.project_slug ? <Link className="hc-link" to={`/g/${encodeURIComponent(a.project_slug)}`}>{a.project_title}</Link> : a.project_title}</>}
                {' · '}{trackLabel(a.track)}{' · '}{prizeKindLabel(a.kind)}
              </div>
              {a.status === 'awaiting_claim' && a.claim_due_at && (
                <p className="hc-small hc-mute">{t('Claim by {date}. No creator license required.', '请在 {date} 前领取，无需创作者许可证。', { date: date(a.claim_due_at) })}</p>
              )}
              {isCash && a.status === 'checking' && (
                <p className="hc-small hc-mute">
                  {a.ready || a.being_paid ? t('Everything is in place. We will send the prize to your account and tell you when it is on its way.', '资料已齐全。我们会把奖金汇到你的账户，汇出后会通知你。') : prizeStep(a.check_reason || '')}
                  {a.winner_step && a.claim_due_at ? ` ${t('Please finish by {date}.', '请在 {date} 前完成。', { date: date(a.claim_due_at) })}` : ''}
                </p>
              )}
              {isCash && a.payment && (
                <p className="hc-small hc-mute">
                  {t('Sent on {date}: {amount}. Transaction {ref}.', '已于 {date} 汇出：{amount}。交易编号 {ref}。', { date: date(a.payment.sent_at), amount: a.payment.sent, ref: a.payment.ref })}
                  {a.payment.withheld && ` ${t('{amount} was kept back for tax.', '其中 {amount} 为依法预扣税款。', { amount: a.payment.withheld })}`}
                  {' '}<a className="hc-link" href={`/api/console/awards/${encodeURIComponent(a.id)}/record`} target="_blank" rel="noopener">{t('Payment record', '付款凭证')}</a>
                </p>
              )}
              {a.status === 'held' && (
                <p className="hc-small" style={{ color: 'var(--warn)' }}>{t('This award is temporarily held while our team reviews the entry.', '我们的团队正在复核该参赛作品，此奖项暂时冻结。')}</p>
              )}
              {a.status === 'revoked' && (
                <p className="hc-small" style={{ color: 'var(--bad)' }}>{t('Revoked: {reason}', '已撤销：{reason}', { reason: a.revoked_reason || t('Rule violation', '违反活动规则') })}</p>
              )}
              {isCash && a.status === 'awaiting_claim' && !cashEnabled && (
                <p className="hc-small hc-mute">{t('Cash prize claims are not enabled yet. You can claim this award or switch it to platform benefits once they open.', '现金奖金申领暂未开启。开启后，你可以领取此奖金或将其切换为平台权益包。')}</p>
              )}
              {(canClaim || canFallback) && (
                <div className="hc-row wrap" style={{ gap: 8 }}>
                  {canClaim && (
                    <Button size="sm" variant="primary" disabled={busy === 'claim:' + a.id} onClick={() => openClaim(a)}>
                      {t('Claim cash prize', '领取现金奖金')}
                    </Button>
                  )}
                  {canFallback && (
                    <Button size="sm" variant="secondary" disabled={busy === 'fb:' + a.id} onClick={() => openFallback(a)}>
                      {t('Switch to equivalent platform benefits', '一键兑换等值平台权益')}
                    </Button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {claimAward && (
        <Modal
          onClose={() => setClaimAward(null)}
          title={t('Claim official cash prize ({amount})', '领取官方现金奖金（{amount}）', { amount: usd(claimAward.amount_cents) })}
          footer={<>
            <Button variant="ghost" onClick={() => setClaimAward(null)}>{t('Cancel', '取消')}</Button>
            <Button variant="primary" disabled={!rulesAccepted || !age18 || busy === 'claim:' + claimAward.id} loading={busy === 'claim:' + claimAward.id} onClick={() => void submitClaim()}>
              {t('Confirm & claim', '确认并领取')}
            </Button>
          </>}
        >
          <div className="hc-col" style={{ gap: 14 }}>
            <Notice tone="info">
              {t('Claiming is free and never requires a creator license. You will be asked to confirm with two-step verification.', '领取完全免费，也不需要创作者许可证。提交时需要通过两步验证确认。')}
            </Notice>
            <p className="hc-small hc-mute">
              {t('Event: {jam} · Award: {label}', '活动：{jam} · 奖项：{label}', { jam: claimAward.jam_title, label: localizedLabel(claimAward.label || claimAward.slot_key, claimAward.label_i18n) })}
            </p>
            <label className="hc-row hc-small" style={{ gap: 10, alignItems: 'flex-start' }}>
              <Switch checked={rulesAccepted} onChange={(e) => setRulesAccepted(e.target.checked)} />
              <span>{t('I accept the Official Rules for this event.', '我接受本次活动的《官方规则》。')}</span>
            </label>
            <label className="hc-row hc-small" style={{ gap: 10, alignItems: 'flex-start' }}>
              <Switch checked={age18} onChange={(e) => setAge18(e.target.checked)} />
              <span>{t('I confirm that I am at least 18 years old and the project owner entitled to receive this award.', '我确认已年满 18 周岁，且是该作品有权领取此奖项的项目所有者。')}</span>
            </label>
          </div>
        </Modal>
      )}

      {fallbackAward && (
        <Modal
          onClose={() => setFallbackAward(null)}
          title={t('Switch to equivalent platform benefits', '切换为等值平台权益包')}
          footer={<>
            <Button variant="ghost" onClick={() => setFallbackAward(null)}>{t('Cancel', '取消')}</Button>
            <Button variant="primary" disabled={!rulesAccepted || !age18 || busy === 'fb:' + fallbackAward.id} loading={busy === 'fb:' + fallbackAward.id} onClick={() => void submitFallback()}>
              {t('Switch now', '立即兑换')}
            </Button>
          </>}
        >
          <div className="hc-col" style={{ gap: 12 }}>
            <p className="hc-small">
              {t('If cash payouts are not open in your country, you can convert your {amount} cash award into an equivalent non-cash platform reward package (creator license upgrade, store spotlight, storage expansion, and assistant quota boost).', '如果你所在国家或地区暂未开放现金收款，你可以将 {amount} 现金奖金直接兑换为等值的平台非现金权益包（包含创作者许可升级、商店首页聚焦曝光、存储扩容与助手配额扩容）。', { amount: usd(fallbackAward.amount_cents) })}
            </p>
            <Notice tone="warn">
              {t('This switch is permanent and applies your platform benefits immediately instead of a cash payout. You will be asked to confirm with two-step verification.', '此操作不可撤销：兑换后平台权益会立即生效，不再发放现金奖金。提交时需要通过两步验证确认。')}
            </Notice>
            <label className="hc-row hc-small" style={{ gap: 10, alignItems: 'flex-start' }}>
              <Switch checked={rulesAccepted} onChange={(e) => setRulesAccepted(e.target.checked)} />
              <span>{t('I accept the Official Rules for this event.', '我接受本次活动的《官方规则》。')}</span>
            </label>
            <label className="hc-row hc-small" style={{ gap: 10, alignItems: 'flex-start' }}>
              <Switch checked={age18} onChange={(e) => setAge18(e.target.checked)} />
              <span>{t('I confirm that I am at least 18 years old and the project owner entitled to receive this award.', '我确认已年满 18 周岁，且是该作品有权领取此奖项的项目所有者。')}</span>
            </label>
          </div>
        </Modal>
      )}
    </section>
  );
}

/** Activatable Commercial Vouchers panel (commission_bps and subsidy_pool vouchers from official jams). */
function PromosCard({ data, onChanged }: { data: any; onChanged: () => void }) {
  const { busy, act } = useAct();
  const promos: any[] = data.promos || [];
  const enabled = !!data.jam_commercial_promos_enabled;
  if (!promos.length) return null;

  const activate = (p: any) => act('promo:' + p.id, async () => {
    await api(`/console/promos/${encodeURIComponent(p.id)}/activate`, { method: 'POST', body: {} });
    onChanged();
  }, t('Commercial voucher activated! Your promotional window has started.', '商业加速凭证已激活！优惠有效期现已开始计时。'));

  const promoStatus = (s: string): [string, 'good' | 'warn' | 'bad' | 'info' | undefined] => ({
    pending_activation: [t('Ready to activate', '待激活'), 'info'],
    active: [t('Active', '生效中'), 'good'],
    expired: [t('Expired', '已过期'), undefined],
    revoked: [t('Revoked', '已撤销'), 'bad'],
  } as Record<string, [string, 'good' | 'warn' | 'bad' | 'info' | undefined]>)[s] || [s, undefined];

  return (
    <section className="ap-sec">
      <header>
        <h2>{t('Activatable commercial vouchers', '可激活商业加速凭证')}</h2>
        <Help label={t('About commercial vouchers', '关于商业加速凭证')} text={t('Promotional commission discounts and platform-funded sales subsidies earned in official events. Activate a voucher when your game is live with a paid price; only one commercial voucher can be active per game at a time.', '在官方活动中获得的限时优惠抽成或平台出资销售补贴凭证。当你的作品以付费价格正式上线时可手动激活；每款游戏同一时间仅可激活一项商业凭证。')} />
        <span className="hc-spacer" />
        <Badge tone="accent" dot={false}>{num(promos.length)}</Badge>
      </header>
      <div className="ap-panel hc-col" style={{ gap: 12 }}>
        {!enabled && (
          <Notice tone="info">
            {t('Commercial voucher activation is not open on the platform yet. Your earned vouchers are safely stored here until activation opens.', '平台暂未开放商业加速凭证激活。你已获得的凭证会安全保留在此处，待开放后即可激活。')}
          </Notice>
        )}
        {promos.map((p) => {
          const [stLabel, stTone] = promoStatus(p.status);
          const isComm = p.kind === 'commission_bps';
          const desc = isComm
            ? t('{pct}% promotional platform commission', '{pct}% 限时优惠平台抽成', { pct: (Number(p.value_int || 0) / 100).toFixed(1).replace(/\.0$/, '') })
            : p.kind === 'subsidy_pool'
              ? t('{pct}% platform-funded sales subsidy', '{pct}% 平台全额出资销售补贴', { pct: Number(p.value_int || 0) })
              : prizeKindLabel(p.kind);
          return (
            <div key={p.id} className="surface-sub hc-col" style={{ gap: 8, padding: 14, borderRadius: 'var(--r-ctrl, 12px)' }}>
              <div className="hc-row wrap" style={{ justifyContent: 'space-between', gap: 8 }}>
                <div className="hc-row wrap" style={{ gap: 8 }}>
                  <b>{desc}</b>
                  <Badge tone={stTone} dot={false}>{stLabel}</Badge>
                </div>
                {p.cap_cents > 0 && (
                  <span className="hc-small hc-mute">
                    {t('Used {used} of {cap}', '已用 {used} / {cap}', { used: usd(p.spent_cents || 0), cap: usd(p.cap_cents) })}
                  </span>
                )}
              </div>
              <div className="hc-small hc-mute">
                <Link className="hc-link" to={`/console/p/${encodeURIComponent(p.project_id)}/selling`}>{p.project_title || p.project_slug || p.project_id}</Link>
                {p.duration_days ? ` · ${t('{days} days once activated', '激活后有效 {days} 天', { days: p.duration_days })}` : ''}
                {p.status === 'pending_activation' && p.activate_by ? ` · ${t('Activate by {date}', '请于 {date} 前激活', { date: date(p.activate_by) })}` : ''}
                {p.status === 'active' && p.ends_at ? ` · ${t('Active until {date}', '有效期至 {date}', { date: date(p.ends_at) })}` : ''}
              </div>
              {p.status === 'pending_activation' && (
                <div className="hc-row wrap" style={{ gap: 8 }}>
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={!enabled || busy === 'promo:' + p.id}
                    loading={busy === 'promo:' + p.id}
                    onClick={() => void activate(p)}
                  >
                    {t('Activate voucher', '激活凭证')}
                  </Button>
                  <span className="hc-small hc-mute">{t('Requires this game to be live with a paid price.', '需该游戏已以付费价格正式上线。')}</span>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

export function Earnings() {
  const { toast, refresh } = useApp(), { act } = useAct();
  const { data, error, loading, reload } = useData<EarningsData>('/console/earnings?summary=1');
  const [stamp, setStamp] = useState(0), [state, setState] = useState<SellerState | null>(null);
  const changed = () => { void refresh(); void reload(); setStamp((n) => n + 1); };

  // Coming back from the payment partner: the setup was finished or left (seller=done), its link had expired (seller=retry:
  // a new one is made at once), or a link into the account had (dashboard=1: likewise). An older email about a buyer's
  // message (?case=) opens it in the buyer messages inbox.
  useEffect(() => {
    const q = query(), seller = q.get('seller'), dash = q.get('dashboard'), kase = q.get('case');
    if (kase) { navigate(`/console/messages?case=${encodeURIComponent(kase)}`, true); return; }
    if (!seller && !dash) return;
    navigate('/console/earnings', true);
    if (seller === 'retry') { void act('setup', () => goTo(SETUP)); return; }
    if (dash) { void act('enter', () => goTo(DASHBOARD)); return; }
    // Turning payments on often takes a few seconds after the last step: while nothing is asked of the creator, the page
    // checks again for up to a minute instead of saying that details are missing.
    let stop = false;
    const check = (tries: number): Promise<void> => api<SellerState>('/billing/seller-account/refresh', { method: 'POST' }).then(async (r) => {
      if (stop) return;
      setState(r);
      if (!r.ready && !r.requirements_due && !r.closed && !r.rejected && !r.other_mode && tries > 0) {
        if (tries === 12) toast(t('Your details are being checked. This page updates as soon as you can sell.', '正在核验你的信息，可以开始销售时本页会自动更新。'));
        await new Promise((ok) => setTimeout(ok, 5000));
        return check(tries - 1);
      }
      toast(r.ready ? t('Your selling account is ready. Players can buy your games now.', '收款商户账户已就绪，玩家现在可以购买你的游戏了。') : r.requirements_due ? t('A few more details are needed before you can sell.', '还需要补充一些信息，之后才能开始销售。') : t('Your details are still being checked. Come back to this page in a few minutes.', '仍在核验你的信息，请几分钟后再回到本页查看。'), !r.ready && r.requirements_due);
      changed();
    }, (e) => { if (!stop) toast((e as Error).message, true); });
    void check(12);
    return () => { stop = true; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  if (error && !data) return <div className="ap-page"><Fail error={error} retry={reload} /></div>;
  if (loading && !data) return <EarningsSkeleton />;
  const d = data!;
  const g = d.game_sales || { n: 0, gross: 0, fees: 0, net: 0 }, k = d.skill_sales || { n: 0, gross: 0, fees: 0, net: 0 };
  const pol = d.policy, sum = d.summary;
  const cut = pol?.fee_percent ?? d.fee_percent ?? DEFAULT_PLATFORM_FEE_PERCENT, open = pol?.fee_open_percent ?? d.fee_open_percent ?? DEFAULT_PLATFORM_FEE_OPEN_PERCENT, skill = pol?.skill_fee_percent ?? d.skill_fee_percent ?? DEFAULT_SKILL_FEE_PERCENT;

  return (
    <div className="ap-flow">
      <div className="ap-head">
        <div>
          <h1>{t('Sales', '销售')}</h1>
          <p>{t('Players pay you directly in US dollars, on your own selling account. The platform takes {cut}% of each game sale ({open}% while a game shares its build skill for free) and {skill}% of each skill sale. Our payment partner takes its card fee from your account and pays the rest out to your bank.', '玩家以美元直接付款到你自己的收款商户账户。平台从每笔游戏销售中收取 {cut}%（免费分享构建技能的游戏为 {open}%），从每笔技能销售中收取 {skill}%。支付合作方从你的账户中收取支付手续费，其余款项打到你的银行账户。', { cut, open, skill })}</p>
        </div>
      </div>

      <SellerCard data={d} state={state} onState={setState} onChanged={changed} />
      {d.commission_change && <Notice>{t('From {date}, new orders use a platform commission of {cut}% ({open}% for games that share their build skill for free, {skill}% on build skill sales). Orders before then keep their rate.', '自 {date} 起，新订单的平台抽成为 {cut}%（免费分享构建技能的游戏为 {open}%，构建技能销售为 {skill}%）。此前的订单保持原费率。', { date: d.commission_change.on, cut: d.commission_change.cut ?? cut, open: d.commission_change.open ?? open, skill: d.commission_change.skill ?? skill })}</Notice>}
      <JamAwardsCard data={d} onChanged={changed} />
      <PromosCard data={d} onChanged={changed} />

      <div className="ap-stats">
        <Stat label={t('Game sales', '游戏销量')} value={num(g.n || 0)} sub={`${usd(g.gross || 0)} ${t('paid by buyers', '买家支付')}`} />
        <Stat label={t('Skill sales', '技能销量')} value={num(k.n || 0)} sub={`${usd(k.gross || 0)} ${t('paid by buyers', '买家支付')}`} />
        <Stat label={t('Platform commission', '平台抽成')} value={usd(sum?.total_fees_cents ?? ((g.fees || 0) + (k.fees || 0)))} sub={t('taken from each sale', '从每笔销售中收取')} />
        <Stat label={t('To you', '归你所得')} value={usd(sum?.total_net_cents ?? ((g.net || 0) + (k.net || 0)))} sub={t('before card fees', '未扣支付手续费')} />
      </div>

      <OrdersCard stamp={stamp} />
      <ByGameCard stamp={stamp} />
      <BySkillCard stamp={stamp} />
    </div>
  );
}

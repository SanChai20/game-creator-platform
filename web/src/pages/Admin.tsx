// Admin Console (admin.hearthcade.com): intentionally follows Creator's quiet-software design (.ap-head, .ap-stats, .ap-panel, .ap-split, .hc-table-wrap, .ap-savebar).
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ago, api, money, bytes, date, dateTime, Fail, Link, num, playTime, query, series, t, tr, gbp, useAct, useApp, useData, useLocation, count, getLang } from '../lib';
import { Badge, Bars, Button, ChartBlock, CheckRow, Field, Help, Icon, Modal, Notice, Input, ListPager, SearchInput, Segmented, Stat, StatusBadge, Switch, RowMenu, Select, Table, Tabs, Textarea, keyStyle, useClientPage, type IconKind } from '../ui';
import { AlertRow, markAlertsRead, queueLabel, queuePath, useAttention, type AdminAlert } from '../admin-alerts';
import { CaseStatusBadge, ChatDialog, topicLabel } from '../purchase-help-ui';
import { Sk, Skeleton, SkBars, SkLines, SkT, SkTable, SkText } from '../ui/skeleton';
import { siteUrl } from '../site';
import { AdminPrizes } from './AdminPrizes';
import { AdminRisk } from './AdminRisk';
import { VIOLATION_CATEGORIES, violationEffect } from './violations';
import { awardStatusLabel, localizedLabel, PRIZE_KINDS, prizeKindLabel, rankRangeLabel, trackLabel } from '../jam-badges';
import { parseAdminNumber } from '../ux-helpers';

const MB = 1024 * 1024;
const ADMIN_PAGE_SIZE = 15;

import { adminTabs } from './admin-tabs';
export { adminTabs };
const tabs = adminTabs;

// What each page is for, in one line under its title.
const ABOUT = (): Record<string, string> => ({
  overview: t('What waits for you, your notifications and how the platform is doing.', '待办事项、通知和平台概况。'),
  settings: t('Platform parameters and the health of the system.', '平台参数与系统运行状态。'),
  users: t('Find an account and act on it.', '查找账户并处理。'),
  games: t('Every game, and what waits for a decision before release or in the store.', '全部游戏，以及发布前和上架中等待决定的事项。'),
  jams: t('Game jams, festivals, prizes and judges.', '游戏活动、展会、奖项和评委。'),
  money: t('Disputes, refunds, withdrawals and every sale.', '纠纷、退款、提现和全部销售记录。'),
  risk: t('Creators the risk model flagged, and their appeals.', '风控模型标记的创作者及其申诉。'),
  reports: t('Copyright notices and what players reported.', '版权通知和玩家举报。'),
  helpdesk: t('Support requests from players and creators.', '玩家和创作者的客服请求。'),
});

export function Admin({ tab }: { tab: string }) {
  return (
    <div className="ap-flow">
      <div className="ap-head">
        <div>
          <h1>{tabs().find(([k]) => k === tab)?.[1] || t('Admin', '管理后台')}</h1>
          <p>{ABOUT()[tab] || ''}</p>
        </div>
      </div>
      {tab === 'overview' ? <Overview /> : tab === 'settings' ? <SettingsPage /> : tab === 'users' ? <Users /> : tab === 'games' ? <Games /> : tab === 'jams' ? <AdminJams /> : tab === 'money' ? <Money /> : tab === 'risk' ? <AdminRisk /> : tab === 'reports' ? <Reports /> : tab === 'helpdesk' ? <Helpdesk /> : null}
    </div>
  );
}

// ---- Page sections --------------------------------------------------------------------------------------------------
// A page with several sections shows one at a time under a row of tabs (?view=<key>), like the Creator console. A tab
// with something waiting carries its count (src/admin-inbox.ts), so the next thing to do is always one click away.
interface View { key: string; label: string; queues?: string[]; body: () => ReactNode }
function useView(views: View[], pick?: (q: URLSearchParams) => string | null): string {
  const loc = useLocation(), q = new URLSearchParams(loc.split('?')[1] || '');
  const want = q.get('view') || pick?.(q) || '';
  return views.some((v) => v.key === want) ? want : views[0].key;
}
function Sections({ base, views, pick }: { base: string; views: View[]; pick?: (q: URLSearchParams) => string | null }) {
  const active = useView(views, pick), a = useAttention();
  const count = (v: View) => (v.queues || []).reduce((n, k) => n + (a?.queues.find((x) => x.key === k)?.n || 0), 0);
  const cur = views.find((v) => v.key === active)!;
  return (
    <>
      <Tabs active={active} items={views.map((v) => {
        const n = count(v);
        return { key: v.key, to: `${base}?view=${v.key}`, label: <>{v.label}{n > 0 && <span className="n num" aria-label={t('{n} waiting', '{n} 项待处理', { n })}>{n > 99 ? '99+' : n}</span>}</> };
      })} />
      <div className="ap-flow" key={active}>{cur.body()}</div>
    </>
  );
}

// ---- Skeletons ------------------------------------------------------------------------------------------------------
const HEADS = {
  flags: [[t('Game', '游戏'), t('Creator', '创作者'), t('Why', '原因'), t('When', '时间')], [3]],
  cases: [[t('Purchase', '订单'), t('Buyer / creator', '买家 / 创作者'), t('Status', '状态'), t('Updated', '更新时间'), ''], [4]],
  refunds: [[t('Game', '游戏'), t('Buyer', '买家'), t('Price', '价格'), t('Played', '已游玩'), t('Asked', '申请时间'), t('Status', '状态'), t('Books', '账目'), ''], [2]],
  sales: [[t('Game', '游戏'), t('Buyer', '买家'), t('Creator', '创作者'), t('Price', '价格'), t('Platform', '平台'), t('Creator', '创作者'), t('Status', '状态'), t('When', '时间'), ''], [3, 4, 5]],
  pay: [[t('User', '用户'), t('Amount', '金额'), t('Source', '来源'), t('When', '时间')], [1]],
} as unknown as Record<string, [string[], number[]]>;

const TableSk = ({ h, rows = 3 }: { h: [ReactNode[], number[]]; rows?: number }) => <Skeleton><SkTable rows={rows} head={h[0]} num={h[1]} /></Skeleton>;
const USERS_SEARCH = () => t('Search by email or name', '按邮箱或名称搜索');
const GAMES_SEARCH = () => t('Search by title, address or creator email', '按标题、地址或创作者邮箱搜索');
const SearchSk = ({ placeholder }: { placeholder: string }) => <div style={{ maxWidth: 420 }}><SearchInput placeholder={placeholder} disabled /></div>;

const OverviewStatsSkeleton = () => (
  <Skeleton className="ap-flow">
    <div className="ap-stats cols-4">{[t('Users', '用户'), t('Games live', '在线游戏'), t('Sales', '销售额'), t('Platform revenue', '平台收入')].map((l, i) => <Stat key={i} label={l} value={<SkT w={56} />} sub={<SkT w={90} />} />)}</div>
    <section className="ap-panel"><header><h3>{t('Last 30 days', '近 30 天')}</h3></header><SkBars /></section>
  </Skeleton>
);
const OverviewSkeleton = () => (
  <div className="ap-flow">
    <div className="ap-split even">{[0, 1].map((i) => <section key={i} className="ap-panel"><SkText lines={3} /></section>)}</div>
    <OverviewStatsSkeleton />
  </div>
);

const SettingsSkeleton = () => (
  <Skeleton className="ap-flow" style={{ maxWidth: 920 }}>
    {[3, 3, 4].map((n, g) => <section key={g} className="ap-panel"><header><h3><SkT w={120} /></h3></header><SkText lines={n} /></section>)}
  </Skeleton>
);

const USERS_HEAD = () => [t('User', '用户'), t('Status', '状态'), t('Games', '游戏'), t('Bought', '已购'), t('Played', '游玩'), t('Joined', '注册'), t('Seen', '最近活跃'), ''];
const GAMES_HEAD = () => [t('Game', '游戏'), t('Status', '状态'), t('Price', '价格'), t('Plays', '游玩'), t('7 days', '近 7 天'), t('Time', '时长'), t('Rating', '评分'), t('Sales', '销量'), t('Fees', '平台分成'), t('Errors', '错误'), t('Storage', '存储空间'), ''];
const UsersTableSkeleton = () => <Skeleton><SkTable dense sub rows={8} head={USERS_HEAD()} num={[2, 3, 4]} /></Skeleton>;
const GamesTableSkeleton = () => <Skeleton><SkTable dense sub rows={8} head={GAMES_HEAD()} num={[2, 3, 4, 5, 6, 7, 8, 9, 10]} /></Skeleton>;

function DailyChallengesSkeleton() {
  return (
    <section className="ap-panel">
      <header><h3>{t('Daily challenge', '每日挑战')}</h3></header>
      <Skeleton><SkText lines={5} /></Skeleton>
    </section>
  );
}

const PlayerReportsSkeleton = () => <Skeleton className="hc-col" style={{ gap: 12 }}>{[0, 1].map((i) => <section key={i} className="ap-panel"><SkLines lines={3} /></section>)}</Skeleton>;
const ReportListSkeleton = () => <Skeleton className="ap-panel"><Sk w="min(360px, 70%)" /></Skeleton>;

export function AdminSkeleton({ tab }: { tab: string }) {
  return (
    <div className="ap-flow">
      <div className="ap-head"><div><h1>{tabs().find(([k]) => k === tab)?.[1] || t('Admin', '管理后台')}</h1></div></div>
      {tab === 'overview' ? <OverviewSkeleton /> : tab === 'settings' ? <SettingsSkeleton />
        : tab === 'users' ? <div className="ap-flow"><SearchSk placeholder={USERS_SEARCH()} /><UsersTableSkeleton /></div>
        : tab === 'games' ? <div className="ap-flow"><DailyChallengesSkeleton /><SearchSk placeholder={GAMES_SEARCH()} /><GamesTableSkeleton /></div>
        : tab === 'jams' ? <div className="ap-flow"><ReportListSkeleton /><TableSk h={HEADS.flags} rows={4} /></div>
        : tab === 'money' ? <div className="ap-flow"><TableSk h={HEADS.refunds} /><TableSk h={HEADS.sales} /></div>
        : tab === 'risk' ? <TableSk h={HEADS.flags} rows={4} />
        : tab === 'reports' ? <div className="ap-flow"><ReportListSkeleton /><PlayerReportsSkeleton /></div>
        : null}
    </div>
  );
}

const EmptyQueue = ({ text }: { text: string }) => <div className="ap-panel"><p className="adm-allclear"><Icon kind="check" />{text}</p></div>;

const GRANT_NOTE = () => t('For support cases and testing. No charge is made and the creator is not credited.', '用于客服或测试场景。不产生扣款，创作者也不会获得收益。');

function FlaggedUploads() {
  const [page, setPage] = useState(1);
  const { data, error, loading, reload } = useData<any>(`/admin/flags?page=${page}&per_page=${ADMIN_PAGE_SIZE}`);
  return (
    <section className="ap-sec">
      <header>
        <h2>{t('Flagged uploads', '被标记的上传')}</h2>
        <span className="hc-spacer" />
        <span className="hc-small">{t('copies of other creators\' games and uploads that are not games, caught before publishing', '发布前拦截的抄袭作品与非游戏上传')}</span>
      </header>
      {error && !data ? <Fail error={error} retry={reload} />
        : loading && !data ? <TableSk h={HEADS.flags} />
        : data?.flags?.length ? (
          <>
            <Table>
              <thead><tr><th>{t('Game', '游戏')}</th><th>{t('Creator', '创作者')}</th><th>{t('Why', '原因')}</th><th className="n">{t('When', '时间')}</th></tr></thead>
              <tbody>{data.flags.map((f: any, i: number) => <tr key={f.id ?? i}><td><b>{f.title}</b> <span className="hc-code hc-small">v{f.version}</span></td><td className="hc-code hc-small">{f.email}</td><td className="hc-small"><Badge tone={f.kind === 'not_game_flagged' ? 'neutral' : 'accent'} dot={false}>{f.kind === 'copy_flagged' ? t('Copy', '抄袭') : f.kind === 'player_report' ? t('Player report', '玩家举报') : t('Not a game', '非游戏')}</Badge> <span className="hc-mute">{f.detail}</span></td><td className="n hc-small">{ago(f.created_at)}</td></tr>)}</tbody>
            </Table>
            <ListPager flush page={page} total={data.total} perPage={data.per_page || ADMIN_PAGE_SIZE} onPage={setPage} />
          </>
        ) : <div className="ap-panel"><p className="hc-mute">{t('Nothing flagged.', '暂无标记。')}</p></div>}
    </section>
  );
}

const QUEUE_ICON: Record<string, IconKind> = { cases: 'chat', refunds: 'coin', failed_refunds: 'coin', payouts: 'coin', settlement: 'coin', identity: 'user', sanctions: 'shield', risk: 'shield', support: 'inbox', copyright: 'file', reviews: 'check', shelf: 'shelf', storage: 'grid', game_reports: 'flag', players: 'flag', jam_reports: 'trophy' };

/** The overview: what waits for an admin first, then the notifications, then how the platform is doing. */
function Overview() {
  return <Sections base="/" views={[
    { key: 'summary', label: t('Summary', '概况'), body: () => <OverviewSummary /> },
    { key: 'alerts', label: t('Notifications', '通知'), body: () => <AllAlerts /> },
  ]} />;
}

function Todo() {
  const a = useAttention(), waiting = (a?.queues || []).filter((q) => q.n > 0);
  return (
    <section className="ap-panel">
      <header><h3>{t('Waiting for you', '待你处理')}</h3>{a && a.total > 0 && <Badge dot={false} tone="accent">{num(a.total)}</Badge>}</header>
      {!a ? <SkLines lines={3} />
        : !waiting.length ? <p className="adm-allclear"><Icon kind="check" />{t('All clear: nothing waits for an admin.', '一切就绪：没有等待管理员处理的事项。')}</p>
        : <div className="adm-todo">{waiting.map((q) => (
          <Link key={q.key} to={queuePath(q)}>
            <Icon kind={QUEUE_ICON[q.key] || 'flag'} />
            <span className="hc-col" style={{ gap: 0, minWidth: 0 }}>
              <span className="clip">{queueLabel(q)}</span>
              {q.oldest && <small>{t('oldest {when}', '最早 {when}', { when: ago(q.oldest) })}</small>}
            </span>
            <span className="n num">{q.n > 99 ? '99+' : q.n}</span>
          </Link>
        ))}</div>}
    </section>
  );
}

function LatestAlerts() {
  const a = useAttention();
  return (
    <section className="ap-panel">
      <header>
        <h3>{t('Notifications', '通知')}</h3>
        {!!a?.unread && <Badge dot={false} tone="accent">{t('{n} unread', '{n} 条未读', { n: a.unread })}</Badge>}
        <span className="hc-spacer" />
        {!!a?.unread && <Button size="sm" variant="ghost" onClick={() => void markAlertsRead('all')}>{t('Mark all read', '全部标为已读')}</Button>}
      </header>
      {!a ? <SkLines lines={3} />
        : !a.alerts.length ? <p className="hc-mute">{t('No notifications yet. Every email the admins get shows here too.', '还没有通知。发给管理员的每封邮件也会显示在这里。')}</p>
        : <div className="adm-alerts">{a.alerts.slice(0, 6).map((x) => <AlertRow key={x.id} a={x} />)}</div>}
      <div><Link className="hc-link hc-small" to="/?view=alerts">{t('See all notifications', '查看全部通知')}</Link></div>
    </section>
  );
}

/** Every notification, newest first; unread ones only when asked. Opening one marks it read. */
function AllAlerts() {
  const [unread, setUnread] = useState(false), [page, setPage] = useState(1), a = useAttention();
  useEffect(() => { setPage(1); }, [unread]);
  const { data, error, loading, reload } = useData<{ alerts: AdminAlert[]; unread: number; total: number; per_page: number; pages: number }>(`/admin/alerts?page=${page}&per_page=${ADMIN_PAGE_SIZE}${unread ? '&unread=1' : ''}`);
  // the bell or another tab read some: read the list again so its dots agree
  useEffect(() => { void reload(); }, [a?.unread, reload]);
  return (
    <section className="ap-panel">
      <header>
        <Segmented label={t('Show', '显示')} value={unread ? 'unread' : 'all'} onChange={(v) => setUnread(v === 'unread')} options={[['all', t('All', '全部')], ['unread', t('Unread', '未读')]]} />
        <span className="hc-spacer" />
        {!!data?.unread && <Button size="sm" variant="ghost" onClick={() => void markAlertsRead('all')}>{t('Mark all read', '全部标为已读')}</Button>}
      </header>
      {error && !data ? <Fail error={error} retry={reload} /> : loading && !data ? <SkLines lines={5} />
        : !data!.alerts.length ? <p className="hc-mute">{unread ? t('Nothing unread.', '没有未读通知。') : t('No notifications yet.', '还没有通知。')}</p>
        : <>
          <div className="adm-alerts">{data!.alerts.map((x) => (
            <div key={x.id}>
              <AlertRow a={x} />
              {x.body && <p className="hc-small hc-mute" style={{ margin: '0 10px 8px 28px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{x.body.length > 600 ? `${x.body.slice(0, 600)}…` : x.body}</p>}
            </div>
          ))}</div>
          <ListPager flush page={page} total={data!.total} perPage={data!.per_page || ADMIN_PAGE_SIZE} onPage={setPage} />
        </>}
    </section>
  );
}

type Health = Record<string, any>;
const healthItems = (h: Health): [string, boolean, string][] => [
  [t('Game deployment', '游戏部署'), h.deploy, h.deploy ? `${t('driver', '驱动')}: ${h.driver}` : t('CF_API_TOKEN and CF_ACCOUNT_ID are not set', '未设置 CF_API_TOKEN 与 CF_ACCOUNT_ID')],
  [t('Browser verification', '浏览器验证'), h.browser, h.browser ? t('ready', '就绪') : t('no browser binding', '缺少浏览器绑定')],
  [t('Payments (Stripe)', '支付（Stripe）'), h.payments, h.payments ? t('ready', '就绪') : t('STRIPE_SECRET_KEY is not set: creator licenses and sales are off', '未设置 STRIPE_SECRET_KEY：创作者许可证和销售均不可用')],
  ...(h.payments && h.stripe_mode ? [[t('Stripe mode', 'Stripe 模式'), h.stripe_mode === 'live', h.stripe_mode === 'live' ? t('live: real payments', '正式环境：真实收款') : t('test key: payments are sandbox only', '测试密钥：只有沙盒支付')] as [string, boolean, string]] : []),
  [t('Stripe webhook', 'Stripe Webhook'), h.webhook, h.webhook ? t('ready', '就绪') : t('STRIPE_WEBHOOK_SECRET is not set: sales, refunds and disputes will not sync', '未设置 STRIPE_WEBHOOK_SECRET：销售、退款和争议无法同步')],
  [t('Email', '邮件'), h.email_binding_ok && !h.outbox_dead, !h.email_binding_ok ? t('no email binding: nothing is sent', '缺少邮件绑定：不会发出任何邮件') : h.outbox_dead ? t('{n} emails could not be sent', '{n} 封邮件未能发出', { n: h.outbox_dead }) : t('ready', '就绪')],
];

function OverviewSummary() {
  const { data, error, loading, reload } = useData<any>('/admin/overview');
  const problems = data ? healthItems(data.health).filter(([, ok]) => !ok) : [];
  return (
    <>
      <div className="ap-split even" style={{ alignItems: 'start' }}>
        <Todo />
        <LatestAlerts />
      </div>
      {error && !data ? <Fail error={error} retry={reload} /> : loading && !data ? <OverviewStatsSkeleton /> : <>
        {problems.length > 0 && <Notice tone="warn" title={t('Something in the system needs attention', '系统有需要处理的问题')}>
          {problems.map(([label, , detail]) => <div key={label}><b>{label}</b>: {detail}</div>)}
          <div><Link className="hc-link" to="/settings?view=system">{t('Open System', '打开系统状态')}</Link></div>
        </Notice>}
        <div className="ap-stats cols-4">
          <Stat label={t('Users', '用户')} value={num(data.users.n)} sub={<>+{num(data.users.new30 || 0)} {t('in 30 days', '近 30 天')} · {num(data.users.creators || 0)} {t('creators', '位创作者')}</>} />
          <Stat label={t('Games live', '在线游戏')} value={num(data.games.live || 0)} sub={<>{num(data.games.paid || 0)} {t('paid', '款付费')} · {num(data.games.draft || 0)} {t('drafts', '款草稿')}</>} />
          <Stat label={t('Sales', '销售额')} value={gbp(data.sales.gross + (data.skill_sales?.gross || 0))} sub={<>{gbp(data.sales.gross30 + (data.skill_sales?.gross30 || 0))} {t('in 30 days', '近 30 天')}</>} />
          <Stat label={t('Platform revenue', '平台收入')} value={gbp(data.sales.fees + (data.skill_sales?.fees || 0) + data.creator_fees.total)} sub={<>{gbp(data.creator_fees.total)} {t('creator fees', '创作者费用')}</>} />
        </div>
        <section className="ap-panel">
          <header><h3>{t('Last 30 days', '近 30 天')}</h3><span className="hc-spacer" /><span className="hc-small hc-mute">{num(data.plays.plays)} {t('plays', '次游玩')} · {playTime(data.plays.seconds)}</span></header>
          <div className="ap-split even">
            <ChartBlock label={t('Plays per day', '每日游玩次数')}><Bars data={series<any>(data.daily, 30, (r) => r.plays)} tip={(d) => `${d.label} · ${d.value}`} /></ChartBlock>
            <ChartBlock label={t('Sales per day (GBP)', '每日销售额（英镑）')}><Bars data={series<any>(data.sales_daily, 30, (r) => r.gross / 100)} tip={(d) => `${d.label} · ${gbp(Math.round(d.value * 100))}`} /></ChartBlock>
          </div>
        </section>
      </>}
    </>
  );
}

/** Settings: the platform's parameters, and the system (health, scheduled jobs, the Stripe sandbox left-overs). */
function SettingsPage() {
  return <Sections base="/settings" views={[
    { key: 'params', label: t('Parameters', '参数'), body: () => <Settings /> },
    { key: 'system', label: t('System', '系统状态'), body: () => <SystemView /> },
    { key: 'ads', label: t('Ads', '广告'), body: () => <AdsView /> },
  ]} />;
}

// Reddit Ads (src/ads.ts, docs/ad-measurement.md): what is still missing, a test event, and what each campaign brought.
function AdsView() {
  const { data, error, loading, reload } = useData<any>('/admin/ads'), { busy, act } = useAct();
  const [testId, setTestId] = useState(''), [result, setResult] = useState<{ ok: boolean; status: number; detail: string } | null>(null);
  if (error && !data) return <Fail error={error} retry={reload} />;
  if (loading && !data) return <section className="ap-panel"><SkText lines={5} /></section>;
  const test = () => act('test', async () => setResult(await api('/admin/ads/test', { body: { test_id: testId.trim() } })));
  return (
    <>
      <section className="ap-panel">
        <header><h3>{t('Reddit Ads', 'Reddit 广告')}</h3><span className="hc-spacer" /><Badge tone={data.on ? 'good' : undefined}>{data.on ? t('On', '已开启') : t('Off', '未开启')}</Badge></header>
        <div>
          <CheckRow ok={data.pixel} title={t('Pixel ID', 'Pixel ID')} detail={data.pixel ? t('set', '已设置') : t('Copy it from Reddit Events Manager into Parameters, Ads', '从 Reddit Events Manager 复制，填到“参数设置”的“广告”分组')} />
          <CheckRow ok={data.token} title={t('Conversion access token', '转化访问令牌')} detail={data.token ? t('set', '已设置') : t('Add it as the Worker secret REDDIT_CONVERSIONS_TOKEN', '以 Worker 密钥 REDDIT_CONVERSIONS_TOKEN 添加')} />
          <CheckRow ok={data.policy} title={t('Cookie Policy and Privacy Policy', 'Cookie 政策与隐私政策')} detail={data.policy ? t('describe ad measurement', '已写明广告效果衡量') : t('The new text is not published yet, so nothing is asked or sent', '新文本尚未发布，因此不会询问访客，也不会发送任何数据')} />
          <CheckRow ok={!data.events.dead} title={t('Events', '事件')} detail={t('{sent} sent, {waiting} waiting, {dead} refused', '已发送 {sent}，等待 {waiting}，被拒绝 {dead}', { sent: num(data.events.sent), waiting: num(data.events.waiting), dead: num(data.events.dead) })} />
        </div>
      </section>
      {data.pixel && data.token && (
        <section className="ap-panel">
          <header><h3>{t('Send a test event', '发送测试事件')}</h3></header>
          <p className="hc-small hc-mute">{t('Open Event Testing in Reddit Events Manager, copy the test ID and send one made-up sign-up. It should appear there within seconds.', '在 Reddit Events Manager 打开 Event Testing，复制 test ID，然后发送一条虚构的注册事件。几秒内应会显示在那里。')}</p>
          <div className="hc-row">
            <Input value={testId} onChange={(e) => setTestId(e.target.value)} aria-label={t('Test ID', '测试 ID')} placeholder={t('Test ID', '测试 ID')} />
            <Button loading={busy === 'test'} disabled={!testId.trim()} onClick={() => void test()}>{t('Send', '发送')}</Button>
          </div>
          {result && <Notice tone={result.ok ? 'good' : 'bad'} role="status">{result.ok ? t('Reddit accepted the test event.', 'Reddit 已接受测试事件。') : t('Reddit refused it: {why}', 'Reddit 拒绝了该事件：{why}', { why: `${result.status || ''} ${result.detail}`.trim() })}</Notice>}
        </section>
      )}
      <section className="ap-panel">
        <header><h3>{t('Results by campaign, last 90 days', '各广告系列效果，近 90 天')}</h3></header>
        {!data.campaigns.length ? <p className="hc-mute">{t('Nothing yet.', '暂无数据。')}</p> : (
          <Table>
            <thead><tr><th>{t('Campaign', '广告系列')}</th><th>{t('Sign-ups', '注册')}</th><th>{t('First plays', '首次游玩')}</th><th>{t('First games published', '首次发布游戏')}</th><th>{t('Purchases', '购买')}</th><th>{t('Revenue after refunds', '扣除退款后的收入')}</th></tr></thead>
            <tbody>{data.campaigns.map((r: any) => <tr key={r.campaign}><td>{r.campaign || t('no campaign name', '未命名广告系列')}</td><td>{num(r.sign_ups)}</td><td>{num(r.first_plays)}</td><td>{num(r.first_publishes)}</td><td>{num(r.purchases)}</td><td>{gbp(r.revenue_pence)}</td></tr>)}</tbody>
          </Table>
        )}
        <p className="hc-small hc-mute">{t('Only people who allowed ad measurement are counted. Reddit Ads Manager shows spend and cost per result.', '仅统计允许广告效果衡量的用户。花费和单次成效费用请在 Reddit Ads Manager 查看。')}</p>
      </section>
    </>
  );
}

function SystemView() {
  const { data, error, loading, reload } = useData<any>('/admin/overview');
  if (error && !data) return <Fail error={error} retry={reload} />;
  if (loading && !data) return <section className="ap-panel"><SkText lines={5} /></section>;
  const h = data.health;
  return (
    <>
      <section className="ap-panel">
        <header><h3>{t('Services', '服务')}</h3></header>
        <div>{healthItems(h).map(([label, ok, detail]) => <CheckRow key={label} ok={ok} title={label} detail={detail} />)}</div>
      </section>
      {h.stripe_mode === 'live' && <StripeSandbox />}
      <Jobs jobs={data.jobs || []} picks={data.picks || []} />
    </>
  );
}

// Going live with Stripe (src/stripe-sandbox.ts): orders and licenses a sandbox left behind, looked up on demand, then
// cleared once. Every row taken out is archived; nothing is deleted at Stripe.
function StripeSandbox() {
  const { busy, act } = useAct(), [s, setS] = useState<any>(null), [licenses, setLicenses] = useState(true);
  const check = () => act('check', async () => setS(await api('/admin/stripe-sandbox')));
  const clear = () => act('clear', async () => { const r = await api<any>('/admin/stripe-sandbox/clear', { body: { licenses } }); setS(r.left); }, t('Sandbox data cleared.', '沙盒数据已清理。'));
  const found = s && (s.games + s.skills + s.licenses) > 0;
  return (
    <section className="ap-panel">
      <header><h3>{t('Sandbox data', '沙盒数据')}</h3><span className="hc-spacer" /><Button size="sm" loading={busy === 'check'} onClick={check}>{s ? t('Check again', '重新检查') : t('Check', '检查')}</Button></header>
      {!s ? <p className="hc-mute hc-small">{t('Orders paid with test cards and licenses bought with them are worth nothing in live mode: the buyers own games nobody paid for. Check for them once after going live.', '用测试卡支付的订单和用测试卡买的许可证在正式环境里没有价值：买家拥有无人付款的游戏。切到正式环境后请检查一次。')}</p>
        : !found ? <p className="hc-mute hc-small">{t('Nothing left from the sandbox.', '没有沙盒留下的数据。')}</p>
        : (
          <Notice tone="warn" title={t('Left over from the sandbox', '沙盒遗留数据')} actions={<Button variant="danger" size="sm" loading={busy === 'clear'} onClick={clear}>{t('Clear', '清理')}</Button>}>
            <p className="hc-small">{t('{g} game orders and {k} skill orders paid with test cards; {l} licenses ({u} accounts) bought with them. Rows are archived, not lost.', '{g} 笔游戏订单、{k} 笔技能订单用测试卡支付；{l} 个许可证（{u} 个账户）用测试卡购买。数据会存档而不是直接丢失。', { g: s.games, k: s.skills, l: s.licenses, u: s.license_users })}</p>
            {s.licenses > 0 && <label className="hc-row hc-small"><Switch checked={licenses} onChange={(e) => setLicenses(e.target.checked)} /><span>{t('Also take back licenses bought with test cards', '同时收回用测试卡购买的许可证')}</span></label>}
          </Notice>
        )}
    </section>
  );
}

const JOB_LABEL = (): Record<string, string> => ({
  playing: t('Playing now counts', '在线人数统计'), trending: t('Trending scores', '热门分数'), picks: t('Today\'s picks', '今日推荐'),
  rollout: t('Game runtime rollout', '游戏运行时更新'), mature: t('Age rating backfill', '年龄分级补全'),
  cleanup: t('Expired data cleanup', '过期数据清理'), fingerprints: t('Originality fingerprint backfill', '原创性指纹补全'),
});

function Jobs({ jobs, picks }: { jobs: { job: string; every: number; last_run_at: number | null; last_ok_at: number | null; last_error: string | null; runs: number }[]; picks: { id: string; slug: string; title: string; reason: string }[] }) {
  const L = JOB_LABEL(), late = (j: (typeof jobs)[number]) => !j.last_ok_at || Date.now() - j.last_ok_at > (j.every * 2 + 5) * 60000;
  return (
    <div className="ap-split even">
      <section className="ap-panel">
        <header><h3>{t('Scheduled jobs', '定时任务')}</h3><span className="hc-spacer" /><span className="hc-small">{t('They run on their own; nothing here needs doing', '自动运行，无需手动操作')}</span></header>
        <div>{jobs.map((j) => <CheckRow key={j.job} ok={!j.last_error && !late(j)} title={L[j.job] || j.job} detail={j.last_error ? j.last_error : j.last_ok_at ? t('Last ran {when}', '上次运行：{when}', { when: ago(j.last_ok_at) }) : t('Not run yet', '尚未运行')} />)}</div>
      </section>
      <section className="ap-panel">
        <header><h3>{t('Today\'s picks', '今日推荐')}</h3><span className="hc-spacer" /><span className="hc-small">{t('Chosen every day from play numbers and ratings', '每天根据游玩数据与评分自动选出')}</span></header>
        {picks.length ? (
          <div className="ap-list">
            {picks.map((p, i) => (
              <div key={p.id}>
                <span><b>{i + 1}. <Link className="hc-link" to={`/g/${p.slug}`}>{p.title}</Link></b><small>{p.reason}</small></span>
              </div>
            ))}
          </div>
        ) : <p className="hc-mute">{t('Chosen at the next run, within 10 minutes.', '将在下次运行时选出（10 分钟内）。')}</p>}
      </section>
    </div>
  );
}

function Settings() {
  const { refresh } = useApp(), { busy, act } = useAct();
  const { data, error, loading, reload } = useData<{ defs: Record<string, any>; values: Record<string, any>; ai_tasks?: AiTaskInfo[]; ai_prices?: Record<string, { in: number; out: number }>; ai_max_chain?: number }>('/admin/settings');
  const [draft, setDraft] = useState<Record<string, string | boolean>>({});
  useEffect(() => { setDraft({}); }, [data]);
  const groups = useMemo(() => { const g = new Map<string, string[]>(); for (const [k, d] of Object.entries(data?.defs || {})) g.set(d.group, [...(g.get(d.group) || []), k]); return [...g.entries()]; }, [data]);
  if (error && !data) return <Fail error={error} retry={reload} />;
  if (loading && !data) return <SettingsSkeleton />;
  const show = (k: string) => { const d = data!.defs[k], v = data!.values[k]; return k in draft ? draft[k] : d.type === 'cents' ? (v / 100).toFixed(2) : d.type === 'bytes' ? String(Math.round((v / MB) * 100) / 100) : d.type === 'bool' ? !!v : String(v); };
  const dirty = Object.keys(draft).length;
  const save = () => act('save', async () => {
    const out: Record<string, unknown> = {};
    for (const [k, raw] of Object.entries(draft)) {
      const d = data!.defs[k];
      if (d.type === 'bool' || d.type === 'text' || d.type === 'select') out[k] = raw;
      else {
        const n = parseAdminNumber(raw);
        if (n === null) throw new Error(`${tr(d.label)}: ${t('enter a number', '请输入数字')}`);
        out[k] = d.type === 'cents' ? Math.round(n * 100) : d.type === 'bytes' ? Math.round(n * MB) : d.type === 'int' ? Math.round(n) : n;
      }
    }
    await api('/admin/settings', { method: 'PUT', body: out }); await reload(); await refresh();
  }, t('Settings saved.', '设置已保存。'));

  return (
    <div className="ap-flow" style={{ maxWidth: 920 }}>
      {groups.map(([group, keys]) => (
        <section key={group} className="ap-panel">
          <header><h3>{tr(group)}</h3></header>
          <div>
            {keys.map((k, idx) => {
              const d = data!.defs[k], v = show(k), changed = k in draft;
              if (k === 'ai_models' && data!.ai_tasks?.length) return (
                <AiModelsSetting key={k} first={idx === 0} label={tr(d.label)} help={d.help ? tr(d.help) : ''} changed={changed} value={String(v)} tasks={data!.ai_tasks} prices={data!.ai_prices || {}} max={data!.ai_max_chain || 6} onChange={(s) => setDraft({ ...draft, [k]: s })} />
              );
              return (
                <label className="pl-setrow" key={k} style={idx === 0 ? { borderTop: 0 } : undefined}>
                  <span style={{ flex: 1, minWidth: 0 }}>
                    <b>{tr(d.label)}</b>
                    {d.help && <small style={{ display: 'block', marginTop: 2 }}>{tr(d.help)}</small>}
                    <small className="hc-code" style={{ display: 'block', marginTop: 2 }}>{k}{changed ? ` · ${t('changed', '已修改')}` : ''}</small>
                  </span>
                  {d.type === 'bool' ? (
                    <Switch checked={v as boolean} onChange={(e) => setDraft({ ...draft, [k]: e.target.checked })} />
                  ) : d.type === 'select' ? (
                    <Select style={{ width: 'auto', minWidth: 160 }} value={v as string} onChange={(e) => setDraft({ ...draft, [k]: e.target.value })}>
                      {(d.options || []).map((o: string) => <option key={o} value={o}>{tr(o)}</option>)}
                    </Select>
                  ) : (
                    <div className={d.type === 'text' ? 'hc-row adm-set-text' : 'hc-row'} style={{ gap: 8 }}>
                      {d.type === 'cents' && <span className="hc-mute">£</span>}
                      <Input style={{ width: d.type === 'text' ? '100%' : 160 }} mono={d.type !== 'text'} inputMode={d.type === 'text' ? 'text' : 'decimal'} value={v as string} onChange={(e) => setDraft({ ...draft, [k]: e.target.value })} />
                      {d.type === 'bytes' && <span className="hc-mute">MB</span>}
                    </div>
                  )}
                </label>
              );
            })}
          </div>
        </section>
      ))}
      {dirty > 0 && (
        <div className="ap-savebar">
          <span><b>{dirty}</b> {t('unsaved changes', '项未保存的修改')}</span>
          <Button variant="ghost" onClick={() => setDraft({})}>{t('Discard', '放弃')}</Button>
          <Button variant="primary" onClick={save} disabled={busy === 'save'}>{t('Save changes', '保存修改')}</Button>
        </div>
      )}
    </div>
  );
}

interface AiTaskInfo { id: string; kind: string; about: string; about_zh: string; why: string; why_zh?: string; default_models: string[] }
const AI_MODEL_ID = /^@(cf|hf)\/[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*){1,2}$/i;
const splitModels = (s: string) => [...new Set(s.split(/[,\s]+/).map((x) => x.trim()).filter(Boolean))];
/** The ai_models setting as saved: "use=model,model" lines, read the same way as src/ai-models.ts parseModelOverrides. */
function readAiModels(raw: string, ids: Set<string>) {
  const out: Record<string, string[]> = {};
  for (const line of raw.split(/[\n;]+/)) {
    const m = line.trim().match(/^([a-z_]+)\s*[=:]\s*(.+)$/i);
    if (m && ids.has(m[1])) { const l = splitModels(m[2]).filter((x) => AI_MODEL_ID.test(x)); if (l.length) out[m[1]] = l; }
  }
  return out;
}

/** Settings, AI: every AI use with the models it runs on now, in order. Only the uses changed from the default are saved. */
function AiModelsSetting({ first, label, help, changed, value, tasks, prices, max, onChange }: { first: boolean; label: string; help: string; changed: boolean; value: string; tasks: AiTaskInfo[]; prices: Record<string, { in: number; out: number }>; max: number; onChange: (s: string) => void }) {
  const ids = useMemo(() => new Set(tasks.map((x) => x.id)), [tasks]);
  const saved = useMemo(() => readAiModels(value, ids), [value, ids]);
  const [text, setText] = useState<Record<string, string>>({});
  useEffect(() => { if (!changed) setText({}); }, [changed, value]);   // saved or discarded: show what is stored
  const zh = getLang().startsWith('zh');
  const shown = (task: AiTaskInfo) => text[task.id] ?? (saved[task.id] || task.default_models).join(', ');
  const write = (next: Record<string, string>) => {
    setText(next);
    const lines: string[] = [];
    for (const task of tasks) {
      const l = splitModels(next[task.id] ?? (saved[task.id] || task.default_models).join(', ')).filter((x) => AI_MODEL_ID.test(x)).slice(0, max);
      if (l.length && l.join(',') !== task.default_models.join(',')) lines.push(`${task.id}=${l.join(',')}`);
    }
    onChange(lines.join('\n'));
  };
  const price = (m: string) => prices[m] ? `$${prices[m].in}${prices[m].out ? ` / $${prices[m].out}` : ''}` : '';
  return (
    <div className="pl-setrow" style={{ display: 'block', ...(first ? { borderTop: 0 } : {}) }}>
      <b>{label}</b>
      {help && <small style={{ display: 'block', marginTop: 2 }}>{help}</small>}
      <small className="hc-code" style={{ display: 'block', marginTop: 2 }}>ai_models{changed ? ` · ${t('changed', '已修改')}` : ''}</small>
      <div className="ap-flow" style={{ gap: 12, marginTop: 12 }}>
        {tasks.map((task) => {
          const now = splitModels(shown(task)), bad = now.filter((x) => !AI_MODEL_ID.test(x)), good = now.filter((x) => AI_MODEL_ID.test(x)).slice(0, max);
          const isDefault = good.join(',') === task.default_models.join(',');
          return (
            <div key={task.id} className="surface-sub" style={{ padding: 12 }}>
              <div className="hc-row wrap" style={{ gap: 8 }}>
                <b>{zh ? task.about_zh : task.about}</b>
                <span className="hc-code hc-small hc-mute">{task.id}</span>
                {isDefault ? <Badge dot={false}>{t('Default', '默认')}</Badge> : <Badge dot={false} tone="info">{t('Changed', '已修改')}</Badge>}
                <span className="hc-spacer" />
                {!isDefault && <Button variant="ghost" onClick={() => write({ ...text, [task.id]: task.default_models.join(', ') })}>{t('Use default', '恢复默认')}</Button>}
              </div>
              <Input mono style={{ width: '100%', marginTop: 8 }} value={shown(task)} aria-label={task.id} onChange={(e) => write({ ...text, [task.id]: e.target.value })} />
              <small className="hc-small hc-mute" style={{ display: 'block', marginTop: 6 }}>
                {good.map((m, i) => `${i + 1}. ${m.split('/').pop()}${price(m) ? ` (${price(m)})` : ''}`).join('  →  ')}
              </small>
              {bad.length > 0 && <small style={{ display: 'block', marginTop: 4, color: 'var(--bad)' }}>{t('Not a model id, skipped: {ids}', '不是模型 ID，已忽略：{ids}', { ids: bad.join(', ') })}</small>}
              {!isDefault && <small className="hc-small hc-mute" style={{ display: 'block', marginTop: 4 }}>{t('Default: {models}', '默认：{models}', { models: task.default_models.map((m) => m.split('/').pop()).join(' → ') })}</small>}
              <small className="hc-small hc-mute" style={{ display: "block", marginTop: 4 }}>{zh && task.why_zh ? task.why_zh : task.why}</small>
            </div>
          );
        })}
        <small className="hc-small hc-mute">{t('Prices are USD per million input / output tokens. Up to {n} models per use.', '价格为每百万输入 / 输出 token 的美元价。每项最多 {n} 个模型。', { n: max })}</small>
      </div>
    </div>
  );
}

function useSearch(base: string) {
  const [q, setQ] = useState(() => new URLSearchParams(location.search).get('q') || ''), [applied, setApplied] = useState(q), [page, setPage] = useState(1);
  useEffect(() => {
    if (q === applied) return;
    const i = setTimeout(() => { setApplied(q); setPage(1); }, 300);
    return () => clearTimeout(i);
  }, [q, applied]);
  const d = useData<any>(`${base}?q=${encodeURIComponent(applied)}&page=${page}&per_page=${ADMIN_PAGE_SIZE}`);
  const pager = d.data ? <ListPager flush page={page} total={d.data.total} perPage={d.data.per_page || ADMIN_PAGE_SIZE} onPage={(p) => { setPage(p); scrollTo({ top: 0 }); }} /> : null;
  return { q, setQ, pager, ...d };
}

const lic = (u: { creator: number; creator_plan: string | null; creator_until: number | null }) =>
  !u.creator ? 'none' : u.creator_plan !== 'term' ? 'lifetime' : (u.creator_until || 0) > Date.now() ? 'term' : 'expired';

function Users() {
  const { user: me } = useApp(), { busy, act } = useAct(), { q, setQ, pager, data, error, loading, reload } = useSearch('/admin/users');
  const patch = (id: string, body: Record<string, unknown>, msg: string) => act(id, async () => { await api(`/admin/users/${id}`, { method: 'PATCH', body }); await reload(); }, msg);
  return (
    <div className="ap-flow">
      <div style={{ maxWidth: 420 }}><SearchInput placeholder={USERS_SEARCH()} value={q} onChange={(e) => setQ(e.target.value)} /></div>
      {error && !data ? <Fail error={error} retry={reload} /> : loading && !data ? <UsersTableSkeleton /> : (
        <>
          <Table dense stickyEnd>
            <thead><tr><th>{t('User', '用户')}</th><th>{t('Status', '状态')}</th><th className="n">{t('Games', '游戏')}</th><th className="n">{t('Bought', '已购')}</th><th className="n">{t('Played', '游玩')}</th><th>{t('Joined', '注册')}</th><th>{t('Seen', '最近活跃')}</th><th /></tr></thead>
            <tbody>{data.users.map((u: any) => (
              <tr key={u.id}>
                <td>
                  <div className="hc-cell">
                    <span className="hc-avatar sm" style={keyStyle(u.id || u.name)}>{(u.name || '?').slice(0, 1).toUpperCase()}</span>
                    <span>{u.name}<small>{u.email}</small></span>
                  </div>
                </td>
                <td><div className="hc-row wrap" style={{ gap: 6 }}><StatusBadge status={u.status} />{u.role === 'admin' && <Badge tone="accent" dot={false}>admin</Badge>}{lic(u) === 'lifetime' && <Badge tone="good" dot={false}>{t('lifetime license', '永久许可')}</Badge>}{lic(u) === 'term' && <Badge tone="good" dot={false}>{t('license until {date}', '许可至 {date}', { date: date(u.creator_until) })}</Badge>}{lic(u) === 'expired' && <Badge dot={false}>{t('license ended {date}', '许可已于 {date} 到期', { date: date(u.creator_until) })}</Badge>}{!!u.stripe_charges_enabled && <Badge dot={false}>{t('selling', '可销售')} {u.stripe_country}</Badge>}{!!u.two_factor && <Badge dot={false}>{t('2FA', '两步验证')}</Badge>}</div></td>
                <td className="n">{u.live}/{u.projects}</td><td className="n">{u.bought}</td><td className="n">{playTime(u.played)}</td>
                <td className="hc-mute">{date(u.created_at)}</td><td className="hc-mute">{ago(u.last_seen_at)}</td>
                <td className="n"><RowMenu label={t('Actions for {name}', '{name} 的操作', { name: u.email })} disabled={busy === u.id} actions={[
                  lic(u) !== 'lifetime' && { label: t('Grant lifetime license', '授予永久许可'), onClick: () => patch(u.id, { license: 'lifetime' }, t('Updated.', '已更新。')) },
                  lic(u) !== 'term' && { label: t('Grant time-limited license', '授予限时许可'), onClick: () => patch(u.id, { license: 'term' }, t('Updated.', '已更新。')) },
                  (lic(u) === 'term' || lic(u) === 'lifetime') && { label: t('Remove license', '取消许可'), danger: true, onClick: () => patch(u.id, { license: 'none' }, t('Updated.', '已更新。')) },
                  u.id !== me!.id && { label: u.role === 'admin' ? t('Remove admin', '取消管理员') : t('Make admin', '设为管理员'), onClick: () => patch(u.id, { role: u.role === 'admin' ? 'user' : 'admin' }, t('Updated.', '已更新。')) },
                  !!u.two_factor && { label: t('Turn off two-factor', '关闭两步验证'), danger: true, onClick: () => { if (confirm(t('Turn off two-factor sign-in for {email}? Do this only after confirming it is really them, for example from their account email. They can then sign in with an email code alone.', '要为 {email} 关闭两步验证登录吗？请先确认确实是本人（例如通过其账户邮箱），再执行此操作。之后对方仅需邮箱验证码即可登录。', { email: u.email }))) void patch(u.id, { two_factor: false }, t('Two-factor sign-in turned off.', '已关闭两步验证登录。')); } },
                  u.id !== me!.id && { label: u.status === 'active' ? t('Suspend', '停用') : t('Restore', '恢复'), danger: u.status === 'active', onClick: () => patch(u.id, { status: u.status === 'active' ? 'suspended' : 'active' }, t('Updated.', '已更新。')) },
                ]} /></td>
              </tr>
            ))}</tbody>
          </Table>
          {!data.users.length && <p className="hc-mute">{t('No users match.', '没有匹配的用户。')}</p>}
          {pager}
        </>
      )}
    </div>
  );
}

function StorageRequests({ onChange }: { onChange: () => void }) {
  const [page, setPage] = useState(1);
  const { busy, act } = useAct(), { data, reload } = useData<any>(`/admin/storage-requests?page=${page}&per_page=10`);
  useEffect(() => { if (data && page > data.pages) setPage(data.pages); }, [data, page]);
  if (!data) return <ReportListSkeleton />;
  if (!(data.total > 0 || data.requests?.length)) return <EmptyQueue text={t('Nothing waiting: no game has asked for more storage.', '没有待处理事项：没有游戏申请更多存储空间。')} />;
  const decide = (r: any, approve: boolean) => {
    const mbs = approve ? prompt(t('Storage to grant "{title}", in MB', '为《{title}》分配的存储空间（MB）', { title: r.title }), String(Math.round(r.bytes / MB))) : '';
    if (mbs === null) return;
    const note = prompt(approve ? t('Note for the creator (optional)', '给创作者的备注（可选）') : t('Reason shown to the creator', '向创作者显示的原因'));
    if (note === null) return;
    void act(r.id, async () => { await api(`/admin/storage-requests/${r.id}`, { body: { action: approve ? 'approve' : 'deny', megabytes: mbs || undefined, note } }); await reload(); onChange(); }, approve ? t('Storage granted.', '已分配存储空间。') : t('Request denied.', '已拒绝申请。'));
  };
  const waiting = data.waiting ?? data.requests.filter((r: any) => r.status === 'pending').length;
  return (
    <section className="ap-sec">
      <header>
        <h2>{t('Storage requests', '存储空间申请')}</h2>
        <span className="hc-spacer" />
        {waiting > 0 && <Badge tone="accent">{waiting} {t('waiting', '笔待处理')}</Badge>}
      </header>
      <Table stickyEnd>
        <thead><tr><th>{t('Game', '游戏')}</th><th className="n">{t('Asked for', '申请')}</th><th className="n">{t('Has', '现有')}</th><th className="n">{t('Used', '已用')}</th><th>{t('Why', '原因')}</th><th>{t('Status', '状态')}</th><th /></tr></thead>
        <tbody>{data.requests.map((r: any) => <tr key={r.id}>
          <td style={{ minWidth: 200, maxWidth: 300, whiteSpace: 'normal' }}><b>{r.title}</b><div className="hc-small">{r.author} · {r.author_email} · {ago(r.created_at)}</div></td>
          <td className="n">{bytes(r.bytes)}</td><td className="n">{bytes(r.storage_bytes ?? data.default_bytes)}</td><td className="n">{bytes(r.used_now)}</td>
          <td className="hc-small" style={{ minWidth: 240, maxWidth: 360, whiteSpace: 'pre-wrap', overflowWrap: 'break-word' }}>{r.reason}{r.note && <div className="hc-mute">{t('Answer', '答复')}: {r.note}</div>}</td>
          <td><StatusBadge status={r.status} />{r.status === 'approved' && r.granted_bytes ? <div className="hc-small">{bytes(r.granted_bytes)}</div> : null}</td>
          <td className="n">{r.status === 'pending' && <div className="hc-row" style={{ justifyContent: 'flex-end' }}><Button size="sm" variant="primary" disabled={busy === r.id} onClick={() => decide(r, true)}>{t('Approve', '批准')}</Button><Button size="sm" variant="danger" disabled={busy === r.id} onClick={() => decide(r, false)}>{t('Deny', '拒绝')}</Button></div>}</td>
        </tr>)}</tbody>
      </Table>
      <ListPager flush page={page} total={data.total} perPage={data.per_page || 10} onPage={setPage} />
    </section>
  );
}

const SHELF_STATUS = (): Record<string, string> => ({ pending: t('awaiting a decision', '待处理'), approved: t('approved', '已批准'), declined: t('declined', '已拒绝'), closed: t('reached the main store', '已进入主商店') });
/** Creators' requests to move a game from the New shelf to the main store (src/shelf-requests.ts). */
function ShelfRequests({ onChange }: { onChange: () => void }) {
  const [page, setPage] = useState(1);
  const { busy, act } = useAct(), { data, reload } = useData<any>(`/admin/shelf-requests?page=${page}&per_page=10`);
  useEffect(() => { if (data && page > data.pages) setPage(data.pages); }, [data, page]);
  if (!data) return <ReportListSkeleton />;
  if (!(data.total > 0 || data.requests?.length)) return <EmptyQueue text={t('Nothing waiting: no creator has asked to join the main store.', '没有待处理事项：没有创作者申请进入主商店。')} />;
  const decide = (r: any, approve: boolean) => {
    const answer = prompt(approve ? t('Note for the creator (optional)', '给创作者的备注（可选）') : t('Reason shown to the creator (at least 10 characters)', '向创作者显示的原因（至少 10 个字符）'));
    if (answer === null) return;
    void act(r.id, async () => { await api(`/admin/shelf-requests/${r.id}`, { body: { action: approve ? 'approve' : 'decline', answer } }); await reload(); onChange(); }, approve ? t('Moved to the main store.', '已移到主商店。') : t('Request declined.', '已拒绝申请。'));
  };
  const rating = (r: any) => r.rating_count ? (r.rating_sum / r.rating_count).toFixed(1) : '—';
  return (
    <section className="ap-sec">
      <header>
        <h2>{t('Main store requests', '主商店申请')}</h2>
        <span className="hc-spacer" />
        {data.waiting > 0 && <Badge tone="accent">{data.waiting} {t('waiting', '笔待处理')}</Badge>}
      </header>
      <Table stickyEnd>
        <thead><tr><th>{t('Game', '游戏')}</th><th className="n">{t('Players', '玩家')}</th><th className="n">{t('Avg time', '平均时长')}</th><th className="n">{t('Quick exits', '秒退')}</th><th className="n">{t('Rating', '评分')}</th><th>{t('Why', '原因')}</th><th>{t('Status', '状态')}</th><th /></tr></thead>
        <tbody>{data.requests.map((r: any) => <tr key={r.id}>
          <td style={{ minWidth: 200, maxWidth: 300, whiteSpace: 'normal' }}>{r.game_status === 'live' ? <Link className="hc-link" to={`/g/${r.slug}`}><b>{r.title}</b></Link> : <b>{r.title}</b>}<div className="hc-small">{r.author} · {r.author_email} · {ago(r.created_at)}</div></td>
          <td className="n">{num(r.eng_players || 0)}</td><td className="n">{playTime(r.eng_avg_s || 0)}</td><td className="n">{r.eng_players ? `${r.eng_quit}%` : '—'}</td>
          <td className="n">{rating(r)} <span className="hc-mute">({r.rating_count})</span></td>
          <td className="hc-small" style={{ minWidth: 240, maxWidth: 360, whiteSpace: 'pre-wrap', overflowWrap: 'break-word' }}>{r.note}{r.answer && <div className="hc-mute">{t('Answer', '答复')}: {r.answer}</div>}</td>
          <td style={{ whiteSpace: 'nowrap' }}>{r.status === 'pending' ? <span className="hc-small">{SHELF_STATUS().pending}</span> : <Badge dot={false} tone={r.status === 'declined' ? 'bad' : 'good'}>{SHELF_STATUS()[r.status] || r.status}</Badge>}</td>
          <td className="n">{r.status === 'pending' && <div className="hc-row" style={{ justifyContent: 'flex-end' }}><Button size="sm" variant="primary" disabled={busy === r.id} onClick={() => decide(r, true)}>{t('Move to the main store', '移到主商店')}</Button><Button size="sm" variant="danger" disabled={busy === r.id} onClick={() => decide(r, false)}>{t('Decline', '拒绝')}</Button></div>}</td>
        </tr>)}</tbody>
      </Table>
      <ListPager flush page={page} total={data.total} perPage={data.per_page || 10} onPage={setPage} />
    </section>
  );
}

function Reviews({ onChange }: { onChange: () => void }) {
  const [page, setPage] = useState(1);
  const { busy, act } = useAct(), { data, reload } = useData<any>(`/admin/reviews?page=${page}&per_page=10`);
  useEffect(() => { if (data && page > data.pages) setPage(data.pages); }, [data, page]);
  if (!data) return <ReportListSkeleton />;
  if (!(data.total > 0 || data.reviews?.length)) return <EmptyQueue text={t('Nothing waiting: no version waits for a review.', '没有待处理事项：没有等待审核的版本。')} />;
  const decide = (r: any, approve: boolean) => {
    const note = prompt(approve ? t('Note for the creator (optional)', '给创作者的备注（可选）') : t('Reason shown to the creator', '向创作者显示的原因'));
    if (note === null) return;
    const key = `${r.project_id}:${r.n}`;
    // an approval publishes the version only when its creator asked for that (a preview or a dry run never does)
    void act(key, async () => { await api(`/admin/reviews/${r.project_id}/${r.n}`, { body: { action: approve ? 'approve' : 'deny', note } }); await reload(); onChange(); }, approve ? (r.publish_requested ? t('Approved. The version is being published.', '已批准，该版本正在发布。') : t('Approved. The creator has not asked to publish it, so it stays unpublished until they do.', '已批准。创作者尚未申请发布，因此在其申请前不会上线。')) : t('Review denied.', '已拒绝审核。'));
  };
  const waiting = data.waiting ?? data.reviews.filter((r: any) => r.review === 'pending').length;
  const why = (w: string) => (w === 'originality' ? t('Like another creator\'s game; the originality check could not finish', '与其他创作者的游戏相似，原创性检查未能完成') : w === 'not_game' ? t('Is it a game? The check found no game in it', '是游戏吗？检查未发现游戏内容') : w === 'content' ? t('Content: the AI review was unsure it is fine to show players', '内容：AI 审查拿不准是否适合玩家') : w === 'webgpu' ? t('Needs WebGPU', '需要 WebGPU') : w === 'no_browser' ? t('Browser unavailable', '浏览器不可用') : t('Other', '其他'));
  return (
    <section className="ap-sec">
      <header>
        <h2>{t('Version reviews', '版本审核')}</h2>
        <span className="hc-spacer" />
        {waiting > 0 && <Badge tone="accent">{waiting} {t('waiting', '笔待处理')}</Badge>}
      </header>
      <Table stickyEnd>
        <thead><tr><th>{t('Game', '游戏')}</th><th className="n">{t('Version', '版本')}</th><th>{t('Why', '原因')}</th><th>{t('Status', '状态')}</th><th /></tr></thead>
        <tbody>{data.reviews.map((r: any) => { const key = `${r.project_id}:${r.n}`; return <tr key={key}>
          <td><b>{r.title}</b> <a className="hc-link hc-small" href={siteUrl('play', `/g/${encodeURIComponent(r.slug)}`)} target="_blank" rel="noreferrer">{t('Open game page', '前往游戏详情')}</a><div className="hc-small">{r.author} · {r.author_email} · {ago(r.created_at)}</div></td>
          <td className="n">{r.n}</td>
          <td className="hc-small">{(r.reasons?.length ? r.reasons : [r.why]).map((w: string) => <div key={w}>{why(w)}</div>)}{r.content_why && <div className="hc-mute">{r.content_why}</div>}{r.similar && <div className="hc-mute">{t('Compare with', '对比')}: <a className="hc-link" href={siteUrl('play', `/g/${encodeURIComponent(r.similar.slug)}`)} target="_blank" rel="noreferrer">{r.similar.title}</a></div>}{r.review === 'pending' && <div className="hc-mute">{r.publish_requested ? t('The creator asked to publish it: approving publishes it.', '创作者已申请发布：批准后即上线。') : t('Not asked to publish yet: approving does not publish it.', '尚未申请发布：批准不会使其上线。')}</div>}{r.review_note && <div className="hc-mute">{t('Answer', '答复')}: {r.review_note}</div>}{r.findings?.length > 0 && <div style={{ color: 'var(--bad)', fontWeight: 600 }}>{t('Failed checks that a review cannot override', '审核无法豁免的失败检查')}: {r.findings.map((f: any) => f.label).join('; ')}</div>}</td>
          <td><StatusBadge status={r.review} /></td>
          <td className="n">{r.review === 'pending' && <div className="hc-row" style={{ justifyContent: 'flex-end' }}>{!(r.findings?.length > 0) && <Button size="sm" variant="primary" disabled={busy === key} onClick={() => decide(r, true)}>{t('Approve', '批准')}</Button>}<Button size="sm" variant="danger" disabled={busy === key} onClick={() => decide(r, false)}>{t('Deny', '拒绝')}</Button></div>}</td>
        </tr>; })}</tbody>
      </Table>
      <ListPager flush page={page} total={data.total} perPage={data.per_page || 10} onPage={setPage} />
    </section>
  );
}

function ReleasePanel({ game, onClose }: { game: any; onClose: () => void }) {
  const [version, setVersion] = useState<number | null>(null);
  const { busy, act } = useAct(), { data, error, loading, reload } = useData<any>(`/admin/games/${game.id}/release${version ? `?version=${version}` : ''}`);
  const rulePg = useClientPage<any>(data?.requirements?.rules || [], ADMIN_PAGE_SIZE, [game.id, version]);
  const waiverPg = useClientPage<any>(data?.waivers || [], 10, [game.id, version]);
  const tone = (st: string) => (st === 'pass' ? 'good' : st === 'fail' ? 'bad' : st === 'waived' ? 'accent' : 'neutral');
  const label = (st: string) => (st === 'pass' ? t('Met', '满足') : st === 'fail' ? t('Not met', '未满足') : st === 'waived' ? t('Waived', '已豁免') : t('Not checked', '未检查'));
  const n = data?.version;
  const waiveRule = (r: any) => {
    const reason = prompt(t('Why may version {n} go live although "{rule}" is not met? This stays on record with the release.', '为什么允许版本 {n} 在未满足“{rule}”的情况下上线？此原因会随发布记录保存。', { n, rule: r.title }));
    if (reason === null) return;
    const days = prompt(t('For how many days (1 to 30)?', '有效天数（1 至 30）？'), '7');
    if (days === null) return;
    void act(r.id, async () => { await api(`/admin/games/${game.id}/release/${n}/waivers`, { body: { rule: r.id, reason, days: Number(days) } }); await reload(); }, t('Waived for this version.', '已为该版本豁免。'));
  };
  const unwaive = (rule: string) => act(rule, async () => { await api(`/admin/games/${game.id}/release/${n}/waivers/${rule}`, { method: 'DELETE' }); await reload(); }, t('Waiver removed.', '已撤销豁免。'));
  const publish = () => act('publish', async () => { await api(`/admin/games/${game.id}/release/${n}/publish`, { body: {} }); await reload(); }, t('Publishing. Every requirement is checked again before it goes live.', '正在发布。上线前会再次检查所有要求。'));

  return (
    <section className="ap-panel">
      <header>
        <h3>{t('Release requirements: {title}', '发布要求：{title}', { title: game.title })}</h3>
        <span className="hc-spacer" />
        <div className="hc-row wrap">
          {data?.versions?.length > 0 && <Select style={{ width: 'auto' }} value={n ?? ''} onChange={(e) => setVersion(Number(e.target.value))} aria-label={t('Version', '版本')}>{data.versions.map((v: any) => <option key={v.n} value={v.n}>v{v.n} · {v.status}{v.published_at ? ` · ${t('was live', '曾上线')}` : ''}</option>)}</Select>}
          {data?.requirements?.ok && <Button size="sm" variant="primary" disabled={busy === 'publish'} onClick={() => void publish()}>{t('Publish v{n}', '发布 v{n}', { n })}</Button>}
          <Button size="sm" onClick={onClose}>{t('Close', '关闭')}</Button>
        </div>
      </header>
      {error && !data ? <Fail error={error} retry={reload} /> : loading && !data ? <p className="hc-mute">{t('Checking…', '检查中…')}</p> : !data?.requirements ? <p className="hc-mute">{t('This game has no versions yet.', '该游戏还没有版本。')}</p> : (
        <>
          <div>{data.requirements.ok ? <Badge tone="good">{t('Version {n} meets every requirement', '版本 {n} 满足全部要求', { n })}</Badge> : <Badge tone="bad">{t('Version {n} cannot go live', '版本 {n} 无法上线', { n })}</Badge>}</div>
          <Table dense>
            <thead><tr><th>{t('Requirement', '要求')}</th><th>{t('Status', '状态')}</th><th>{t('Why and what to do', '原因与处理')}</th><th /></tr></thead>
            <tbody>{rulePg.slice.map((r) => <tr key={r.id}>
              <td><b>{r.title}</b><div className="hc-code hc-small">{r.id}</div></td>
              <td><Badge tone={tone(r.status) as any}>{label(r.status)}</Badge></td>
              <td className="hc-small">{r.reason}{r.fix && <div className="hc-mute">{r.fix}</div>}{r.waiver_reason && <div className="hc-mute">{t('Waived until {d}: {why}', '豁免至 {d}：{why}', { d: dateTime(Date.parse(r.waived_until)), why: r.waiver_reason })}</div>}</td>
              <td className="n">{r.status === 'fail' && data.waivable.includes(r.id) && <Button size="sm" disabled={busy === r.id} onClick={() => waiveRule(r)}>{t('Waive', '豁免')}</Button>}
                {r.status === 'waived' && <Button size="sm" variant="danger" disabled={busy === r.id} onClick={() => void unwaive(r.id)}>{t('Remove waiver', '撤销豁免')}</Button>}</td>
            </tr>)}</tbody>
          </Table>
          <ListPager flush compact page={rulePg.page} total={rulePg.total} perPage={rulePg.perPage} onPage={rulePg.setPage} />
          {waiverPg.total > 0 && (
            <div className="hc-col" style={{ gap: 6 }}>
              <b className="hc-small">{t('Waivers on record', '豁免记录')}</b>
              {waiverPg.slice.map((w: any, i: number) => (
                <div key={w.id ?? i} className="hc-small"><span className="hc-code">v{w.version} {w.rule}</span> ({w.admin_email || w.created_by}, {w.revoked_at ? t('removed', '已撤销') : w.expires_at < Date.now() ? t('ended', '已到期') : t('until {d}', '至 {d}', { d: date(w.expires_at) })}): {w.reason}</div>
              ))}
              <ListPager flush compact page={waiverPg.page} total={waiverPg.total} perPage={waiverPg.perPage} onPage={waiverPg.setPage} />
            </div>
          )}
        </>
      )}
    </section>
  );
}

function DailyChallenges() {
  const { busy, act } = useAct();
  const { data, error, reload } = useData<{ days: { day: string; game: { id: string; slug: string; title: string } | null; board: string | null; picked_by: 'auto' | 'admin' | null }[]; games: { id: string; slug: string; title: string; boards: string[] }[] }>('/admin/challenges');
  const [edit, setEdit] = useState<{ day: string; game: string; board: string } | null>(null);
  if (error && !data) return <Fail error={error} retry={reload} />;
  if (!data) return <DailyChallengesSkeleton />;
  const today = data.days[0]?.day;
  const game = edit ? data.games.find((g) => g.id === edit.game) : null;
  const save = () => edit && act('dc' + edit.day, async () => { await api(`/admin/challenges/${edit.day}`, { method: 'PUT', body: { project: edit.game, board: edit.board } }); setEdit(null); await reload(); }, t('The daily challenge is set.', '每日挑战已设置。'));
  const auto = (day: string) => act('dc' + day, async () => { await api(`/admin/challenges/${day}`, { method: 'DELETE' }); await reload(); }, t('That day goes back to the automatic pick.', '该日已恢复为自动选择。'));
  const label = (day: string) => (day === today ? t('Today', '今天') : date(Date.parse(day + 'T12:00:00Z')));
  return (
    <section className="ap-panel">
      <header><h3>{t('Daily challenge', '每日挑战')}</h3></header>
      <p>{t('Each day the platform picks a free game with a busy leaderboard by itself. Choose the game yourself for today or the next six days. Changing today starts its board over.', '平台每天会自动挑选一款排行榜活跃的免费游戏。你也可以为今天或之后六天亲自选择游戏。更改今天的挑战会让当天排行榜重新开始。')}</p>
      {!data.games.length && <p className="hc-small">{t('No free live game has a leaderboard yet, so there is nothing to pick.', '还没有带排行榜的已上线免费游戏，暂时无法选择。')}</p>}
      <div className="ap-list">
        {data.days.map((d) => (
          <div key={d.day} style={{ flexDirection: 'column', alignItems: 'stretch', gap: 10 }}>
            <div className="hc-row wrap">
              <b style={{ minWidth: 96 }}>{label(d.day)}</b>
              <span style={{ flex: 1 }}>{d.game ? <><Link className="hc-link" to={`/g/${d.game.slug}`}>{d.game.title}</Link> <span className="hc-small">· {d.board}</span></> : <span className="hc-mute">{d.day === today ? t('No game qualifies today', '今天没有符合条件的游戏') : t('Picked automatically on the day', '当天自动选择')}</span>}</span>
              {d.picked_by && <Badge dot={false} tone={d.picked_by === 'admin' ? 'accent' : undefined}>{d.picked_by === 'admin' ? t('Picked by an admin', '管理员选择') : t('Automatic', '自动')}</Badge>}
              {!!data.games.length && <Button size="sm" variant="secondary" disabled={busy === 'dc' + d.day} onClick={() => { const g = data.games.find((x) => x.id === d.game?.id) || data.games[0]; setEdit({ day: d.day, game: g.id, board: d.board && g.boards.includes(d.board) ? d.board : g.boards[0] }); }}>{t('Choose game', '选择游戏')}</Button>}
              {d.picked_by === 'admin' && d.day !== today && <Button size="sm" variant="ghost" disabled={busy === 'dc' + d.day} onClick={() => void auto(d.day)}>{t('Back to automatic', '恢复自动')}</Button>}
            </div>
            {edit?.day === d.day && game && (
              <div className="hc-row wrap">
                <Select style={{ width: 'auto' }} value={edit.game} aria-label={t('Game', '游戏')} onChange={(e) => { const g = data.games.find((x) => x.id === e.target.value)!; setEdit({ ...edit, game: g.id, board: g.boards[0] }); }}>{data.games.map((g) => <option key={g.id} value={g.id}>{g.title}</option>)}</Select>
                <Select style={{ width: 'auto' }} value={edit.board} aria-label={t('Leaderboard', '排行榜')} onChange={(e) => setEdit({ ...edit, board: e.target.value })}>{game.boards.map((b) => <option key={b} value={b}>{b}</option>)}</Select>
                <Button size="sm" variant="primary" disabled={busy === 'dc' + d.day} onClick={() => void save()}>{t('Save', '保存')}</Button>
                <Button size="sm" variant="ghost" onClick={() => setEdit(null)}>{t('Cancel', '取消')}</Button>
              </div>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}

/** A takedown for a violation (owner decisions 2026-12-13): its category decides whether buyers are refunded. */
function TakedownDialog({ down, set, busy, onDone }: { down: { g: any; category: string; reason: string }; set: (d: { g: any; category: string; reason: string } | null) => void; busy: boolean; onDone: (body: Record<string, unknown>, msg: string) => void }) {
  const cats = VIOLATION_CATEGORIES(), sev = cats.find(([k]) => k === down.category)?.[2] || 'minor';
  const send = () => onDone({ action: 'takedown', category: down.category, reason: down.reason }, sev === 'minor' ? t('Game taken offline until fixed.', '游戏已下线，待修正。') : t('Game taken down; refunds are on their way.', '游戏已下架，退款处理中。'));
  return (
    <Modal onClose={() => set(null)} title={t('Take down "{title}"', '下架《{title}》', { title: down.g.title })} footer={<>
      <Button variant="ghost" onClick={() => set(null)}>{t('Cancel', '取消')}</Button>
      <Button variant="danger" disabled={busy || !down.reason.trim()} onClick={send}>{sev === 'minor' ? t('Take offline', '下线') : t('Take down and refund', '下架并退款')}</Button>
    </>}>
      <div className="ap-flow">
        <Select value={down.category} onChange={(e) => set({ ...down, category: e.target.value })}>
          {cats.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
        </Select>
        <Notice>{violationEffect(sev)}</Notice>
        <Input value={down.reason} onChange={(e) => set({ ...down, reason: e.target.value })} placeholder={t('The reason shown to its creator', '向创作者显示的原因')} />
      </div>
    </Modal>
  );
}

/** Games: every game, and the three queues that wait for a decision (release reviews, main store, storage). */
function Games() {
  return <Sections base="/games" views={[
    { key: 'all', label: t('All games', '全部游戏'), body: () => <GameList /> },
    { key: 'reviews', label: t('Release reviews', '发布审核'), queues: ['reviews'], body: () => <Reviews onChange={() => {}} /> },
    { key: 'shelf', label: t('Main store requests', '主商店申请'), queues: ['shelf'], body: () => <ShelfRequests onChange={() => {}} /> },
    { key: 'storage', label: t('Storage requests', '存储空间申请'), queues: ['storage'], body: () => <StorageRequests onChange={() => {}} /> },
    { key: 'challenges', label: t('Daily challenge', '每日挑战'), body: () => <DailyChallenges /> },
  ]} />;
}

function GameList() {
  const { config } = useApp(), defaultStorage = config.settings.bundle_max_bytes as number;
  const { busy, act } = useAct(), { q, setQ, pager, data, error, loading, reload } = useSearch('/admin/games');
  const [release, setRelease] = useState<any>(null);
  const storage = (g: any) => {
    const raw = prompt(t('Storage for "{title}" in MB. Leave empty for the platform default ({mb} MB).', '《{title}》的存储空间（MB）。留空则使用平台默认值（{mb} MB）。', { title: g.title, mb: Math.round(defaultStorage / MB) }), g.storage_bytes != null ? String(Math.round(g.storage_bytes / MB)) : '');
    if (raw === null) return;
    if (raw.trim() && !(Number(raw) > 0)) return;
    void patch(g.id, { storage_mb: raw.trim() ? Number(raw) : null }, t('Storage updated.', '存储空间已更新。'));
  };
  const patch = (id: string, body: Record<string, unknown>, msg: string) => act(id, async () => { await api(`/admin/games/${id}`, { method: 'PATCH', body }); await reload(); }, msg);
  const [down, setDown] = useState<{ g: any; category: string; reason: string } | null>(null);
  const remove = (g: any) => setDown({ g, category: 'minor', reason: '' });
  // the takedown followed a confirmed risk finding that was wrong: the finding is withdrawn and the takedown undone, so
  // refunds stop, the held earnings are released in full, its Game Jam prizes come back and no penalty is taken
  // (src/takedown.ts withdrawWrongFinding); the note goes in the creator's risk case record
  const restoreWrong = (g: any) => {
    const reason = prompt(t('Why was the risk finding on "{title}" wrong? This goes in the case record.', '《{title}》的风控认定为什么有误？这会记入案件记录。', { title: g.title }), '');
    if (reason === null || reason.trim().length < 3) return;
    void patch(g.id, { action: 'restore', finding_wrong: true, reason: reason.trim() }, t('Game restored. The finding was withdrawn and no penalty is taken.', '游戏已恢复。认定已撤销，不扣罚金。'));
  };

  return (
    <div className="ap-flow">
      {release && <ReleasePanel key={release.id} game={release} onClose={() => { setRelease(null); void reload(); }} />}
      {down && <TakedownDialog down={down} set={setDown} busy={busy === down.g.id} onDone={(body, msg) => { void patch(down.g.id, body, msg); setDown(null); }} />}
      <div style={{ maxWidth: 420 }}><SearchInput placeholder={GAMES_SEARCH()} value={q} onChange={(e) => setQ(e.target.value)} /></div>
      {error && !data ? <Fail error={error} retry={reload} /> : loading && !data ? <GamesTableSkeleton /> : (
        <>
          <Table dense stickyEnd className="adm-games-tbl">
            <thead><tr><th>{t('Game', '游戏')}</th><th>{t('Status', '状态')}</th><th className="n">{t('Price', '价格')}</th><th className="n">{t('Plays', '游玩')}</th><th className="n">{t('7 days', '近 7 天')}</th><th className="n">{t('Time', '时长')}</th><th className="n">{t('Rating', '评分')}</th><th className="n">{t('Sales', '销量')}</th><th className="n">{t('Fees', '平台分成')}</th><th className="n">{t('Errors', '错误')}</th><th className="n">{t('Storage', '存储空间')}</th><th /></tr></thead>
            <tbody>{data.games.map((g: any) => (
              <tr key={g.id}>
                <td>{g.status === 'live' ? <Link className="hc-link" to={`/g/${g.slug}`}><b>{g.title}</b></Link> : <b>{g.title}</b>}<div className="hc-small">{g.author} · {g.author_email}</div>{g.removed_reason && <div className="hc-small" style={{ color: 'var(--bad)' }}>{g.removed_reason}</div>}</td>
                <td><div className="hc-row wrap" style={{ gap: 6 }}><StatusBadge status={g.status} />{!!g.featured && <Badge tone="accent" dot={false}>{t('featured', '精选')}</Badge>}{g.status === 'live' && g.shelf === 'new' && <Badge dot={false}>{t('New shelf', '新品架')}</Badge>}{!!g.hidden_at && <Badge tone="bad" dot={false}>{t('hidden', '已隐藏')}</Badge>}</div><div className="hc-code hc-small" style={{ marginTop: 4 }}>{g.live_version ? `v${g.live_version}` : '—'}</div></td>
                <td className="n">{g.price_cents > 0 ? gbp(g.price_cents) : t('Free', '免费')}</td><td className="n">{num(g.plays)}</td><td className="n">{num(g.plays7)}</td><td className="n">{playTime(g.seconds)}</td>
                <td className="n">{g.rating_count ? (g.rating_sum / g.rating_count).toFixed(1) : '—'} <span className="hc-mute">({g.rating_count})</span></td>
                <td className="n">{g.sales}</td><td className="n">{gbp(g.fees)}</td><td className="n" style={g.errors > 0 ? { color: 'var(--bad)' } : undefined}>{num(g.errors)}</td>
                <td className="n" style={g.used_bytes > (g.storage_bytes ?? defaultStorage) ? { color: 'var(--bad)' } : undefined}>{bytes(g.used_bytes)}<div className="hc-small">{t('of {size}', '共 {size}', { size: bytes(g.storage_bytes ?? defaultStorage) })}{g.storage_bytes != null && ` · ${t('set for this game', '单独设置')}`}</div></td>
                <td className="n"><RowMenu label={t('Actions for {name}', '{name} 的操作', { name: g.title })} disabled={busy === g.id} actions={[
                  { label: t('Release requirements', '发布要求'), onClick: () => setRelease(g) },
                  { label: t('Storage', '存储空间'), onClick: () => storage(g) },
                  g.status === 'live' && { label: g.featured ? t('Unfeature', '取消精选') : t('Feature', '设为精选'), onClick: () => patch(g.id, { featured: !g.featured }, t('Updated.', '已更新。')) },
                  g.status === 'live' && (g.shelf === 'new' ? { label: t('Move to the main store', '移到主商店'), onClick: () => patch(g.id, { shelf: 'main' }, t('Moved to the main store.', '已移到主商店。')) } : { label: t('Move to the New shelf', '移回新品架'), onClick: () => patch(g.id, { shelf: 'new' }, t('Moved to the New shelf.', '已移回新品架。')) }),
                  g.status === 'live' && { label: t('Take offline', '下线'), onClick: () => patch(g.id, { action: 'offline' }, t('Game taken offline.', '游戏已下线。')) },
                  g.status === 'removed' ? { label: g.takedown_finding_ref ? t('Restore (the risk finding stands: penalty window applies)', '恢复（风控认定成立：适用罚金申诉期）') : t('Restore', '恢复'), onClick: () => patch(g.id, { action: 'restore' }, t('Game restored.', '游戏已恢复。')) } : { label: t('Take down', '下架处理'), danger: true, onClick: () => remove(g) },
                  // taken offline by a direct takedown that was a mistake: undone, with nothing left of it
                  g.status === 'offline' && !!g.takedown_category && !g.takedown_finding_ref && { label: t('Undo the takedown (it was a mistake)', '撤销下架处理（误操作）'), onClick: () => patch(g.id, { action: 'restore' }, t('Takedown undone. The creator can put the game back online.', '已撤销下架处理，创作者可以重新上线游戏。')) },
                  g.status !== 'live' && !!g.takedown_category && !!g.takedown_finding_ref && { label: t('Restore: the risk finding was wrong (no penalty)', '恢复：风控认定有误（不扣罚金）'), onClick: () => restoreWrong(g) },
                ]} /></td>
              </tr>
            ))}</tbody>
          </Table>
          {!data.games.length && <p className="hc-mute">{t('No games match.', '没有匹配的游戏。')}</p>}
          {pager}
        </>
      )}
    </div>
  );
}

const REVIEW: Record<string, () => string> = {
  play_unconfirmed: () => t('Play time could not be confirmed', '无法确认游玩时间'),
  frequent: () => t('Account refunds often: self-service turned off', '该账户退款频繁：已关闭自助退款'),
  account: () => t('Account without self-service refunds', '该账户无自助退款权限'),
  manual: () => t('Automatic refunds are off', '自动退款已关闭'),
  refund_failed: () => t('Stripe did not refund it: try again', 'Stripe 未能退款：请重试'),
  admin: () => t('Refunded by an admin', '由管理员退款'),
  creator: () => t('Refunded by the creator', '由创作者退款'),
  creator_short: () => t('The creator agreed, but their earnings do not cover their share', '创作者已同意，但其收益不足以抵扣其分成'),
};

/** Purchase help cases (src/purchase-help.ts): platform-first buyer support; buyers write to the platform directly,
 *  support handles refunds and asks the creator for technical help when needed. ?case=<id> opens one. */
function MoneyCases({ bump }: { bump: () => void }) {
  const [page, setPage] = useState(1);
  const [all, setAll] = useState(false);
  const [openId, setOpenId] = useState<string | null>(() => query().get('case'));
  const { data, error, loading, reload } = useData<any>(`/admin/money/cases?page=${page}&per_page=${ADMIN_PAGE_SIZE}${all ? '&all=1' : ''}`);
  return (
    <section className="ap-sec">
      <header>
        <h2>{t('Purchase help', '购买纠纷')}</h2>
        <Help label={t('About purchase help', '关于购买纠纷')} text={t('Buyers write to the platform directly about a purchase. Support handles the case here and asks the creator for technical help when needed. Refund pays the buyer back whatever the refund policy says, and takes the creator\'s share of that sale back from their earnings.', '买家就购买问题直接联系平台。客服在这里处理事项，如需技术协助再请创作者介入。退款会向买家退款，不受退款政策限制，并从创作者收益中扣回其在该笔销售中的分成。')} />
        <span className="hc-spacer" />
        {data?.waiting > 0 && <Badge tone="warn">{t('{n} waiting', '{n} 条待处理', { n: data.waiting })}</Badge>}
        <Segmented label={t('Which cases', '显示哪些事项')} value={all ? 'all' : 'platform'} onChange={(v) => { setAll(v === 'all'); setPage(1); }} options={[['platform', t('Sent to the platform', '已提交平台')], ['all', t('All conversations', '全部对话')]]} />
      </header>
      {error && !data ? <Fail error={error} retry={reload} />
        : loading && !data ? <TableSk h={HEADS.cases} />
        : data?.cases?.length ? (
          <>
            <Table>
              <thead><tr>{HEADS.cases[0].map((h, i) => <th key={i}>{h}</th>)}</tr></thead>
              <tbody>{data.cases.map((x: any) => <tr key={x.id}>
                <td><b>{x.title}</b><div className="hc-small hc-mute">{x.item === 'skill' ? t('Build skill', '构建技能') : t('Game', '游戏')} · {topicLabel(x.topic)}</div></td>
                <td className="hc-small">{x.buyer || '—'}<div className="hc-mute">{x.creator || '—'}</div></td>
                <td><CaseStatusBadge c={x} /></td>
                <td className="hc-small hc-mute">{dateTime(x.escalated_at || x.updated_at)}</td>
                <td className="n"><Button size="sm" onClick={() => setOpenId(x.id)}>{t('Open', '打开')}</Button></td>
              </tr>)}</tbody>
            </Table>
            <ListPager flush page={page} total={data.total} perPage={data.per_page || ADMIN_PAGE_SIZE} onPage={setPage} />
          </>
        ) : <div className="ap-panel"><p className="hc-mute">{t('No cases.', '暂无事项。')}</p></div>}
      {openId && (
        <ChatDialog viewer="admin" caseId={openId} title={data?.cases?.find((x: any) => x.id === openId)?.title || t('Case', '事项')}
          onClose={() => { setOpenId(null); void reload(); }} onChanged={(x) => { void reload(); if (x?.resolution === 'refunded') bump(); }} />
      )}
    </section>
  );
}

function MoneyRefunds({ stamp, bump }: { stamp: number; bump: () => void }) {
  const [page, setPage] = useState(1);
  const { busy, act } = useAct();
  const { data, error, loading, reload } = useData<any>(`/admin/money/refunds?page=${page}&per_page=${ADMIN_PAGE_SIZE}`);
  useEffect(() => { if (stamp > 0) void reload(); }, [stamp]); // eslint-disable-line react-hooks/exhaustive-deps
  const decide = (r: any, action: 'approve' | 'deny') => {
    const note = action === 'deny' ? prompt(t('Reason shown to the buyer', '向买家显示的原因')) : '';
    if (note === null) return;
    if (action === 'approve' && !confirm(t('Refund {price} to {buyer}?', '确定向 {buyer} 退款 {price} 吗？', { price: gbp(r.price_cents), buyer: r.buyer || '—' }))) return;
    void act(r.id, async () => { await api(`/admin/refunds/${r.id}`, { body: { action, note } }); await reload(); bump(); }, action === 'approve' ? t('Refunded.', '已退款。') : t('Declined. The buyer was told why.', '已拒绝，并已告知买家原因。'));
  };
  const restore = (r: any) => act('rv' + r.user_id, async () => { await api(`/admin/users/${r.user_id}/refund-review`, { body: { on: false } }); await reload(); }, t('Self-service refunds are back on for this account.', '已为该账户恢复自助退款。'));
  const open = data?.waiting || 0;
  return (
    <section className="ap-sec">
      <header>
        <h2>{t('Refunds', '退款')}</h2>
        <span className="hc-spacer" />
        {open > 0 && <Badge tone="accent">{open} {t('waiting', '笔待处理')}</Badge>}
      </header>
      {error && !data ? <Fail error={error} retry={reload} />
        : loading && !data ? <TableSk h={HEADS.refunds} />
        : data?.refunds?.length ? (
          <>
            <Table dense stickyEnd className="adm-money-tbl adm-refunds-tbl">
              <thead><tr><th>{t('Game', '游戏')}</th><th>{t('Buyer', '买家')}</th><th className="n">{t('Price', '价格')}</th><th>{t('Played', '已游玩')}</th><th>{t('Asked', '申请时间')}</th><th>{t('Status', '状态')}</th><th>{t('Books', '账目')}</th><th /></tr></thead>
              <tbody>{data.refunds.map((r: any) => <tr key={r.id}>
                <td><Link className="hc-link" to={`/g/${r.slug}`}>{r.title}</Link>{r.note && <div className="hc-small" style={{ whiteSpace: 'pre-wrap' }}>“{r.note}”</div>}</td>
                <td className="hc-mute">{r.buyer || '—'}{r.buyer_review_at && <div><Badge dot={false} tone="accent">{t('no self-service', '无自助退款')}</Badge></div>}</td>
                <td className="n">{money(r.price_cents, r.currency)}</td>
                <td className="hc-small"><div>{t('{n} min', '{n} 分钟', { n: Math.floor((r.played_seconds || 0) / 60) })}</div><div className="hc-mute">{t('bought {when}', '购买于 {when}', { when: dateTime(r.bought_at) })}</div></td>
                <td className="hc-small">{dateTime(r.created_at)}</td>
                <td><StatusBadge status={r.status} />{r.review_reason && REVIEW[r.review_reason] && <div className="hc-small">{REVIEW[r.review_reason]()}</div>}{r.decided_by && !(r.review_reason === 'admin' && r.decided_by.startsWith('admin:')) && !(r.review_reason === 'creator' && r.decided_by.startsWith('creator:')) && <div className="hc-small">{r.decided_by === 'auto' ? t('automatic', '自动') : r.decided_by.startsWith('admin:') ? t('by an admin', '由管理员') : r.decided_by.startsWith('creator:') ? t('by the creator', '由创作者') : t('from Stripe', '来自 Stripe')}</div>}{r.decision_note && <div className="hc-small">{r.decision_note}</div>}</td>
                <td className="hc-small">{r.status === 'refunded' && r.creator_net_cents != null ? <>
                  <div>{t('Creator −{amount}', '创作者 −{amount}', { amount: gbp(r.creator_net_cents) })}</div>
                  <div className="hc-mute">{t('Platform fee −{amount}', '平台抽成 −{amount}', { amount: gbp(r.platform_fee_cents || 0) })}</div>
                  {r.stripe_refund_status && r.stripe_refund_status !== 'succeeded' && <div style={r.stripe_refund_status === 'failed' ? { color: 'var(--bad)' } : undefined}>{r.stripe_refund_status === 'failed' ? t('Stripe refund failed: {why}. Follow up in the Stripe Dashboard.', 'Stripe 退款失败：{why}。请在 Stripe 后台跟进。', { why: r.failure_reason || '—' }) : t('Stripe refund {status}: waiting for the creator\'s balance', 'Stripe 退款状态 {status}：等待创作者余额', { status: r.stripe_refund_status })}</div>}
                </> : '—'}</td>
                <td className="n">{r.status === 'pending' ? <div className="hc-row" style={{ justifyContent: 'flex-end' }}><Button size="sm" variant="primary" disabled={busy === r.id} onClick={() => decide(r, 'approve')}>{t('Refund', '退款')}</Button><Button size="sm" variant="danger" disabled={busy === r.id} onClick={() => decide(r, 'deny')}>{t('Decline', '拒绝')}</Button></div>
                  : r.buyer_review_at ? <Button size="sm" disabled={busy === 'rv' + r.user_id} onClick={() => restore(r)}>{t('Restore self-service', '恢复自助退款')}</Button> : null}</td>
              </tr>)}</tbody>
            </Table>
            <ListPager flush page={page} total={data.total} perPage={data.per_page || ADMIN_PAGE_SIZE} onPage={setPage} />
          </>
        ) : <div className="ap-panel"><p className="hc-mute">{t('No refunds yet.', '暂无退款。')}</p></div>}
    </section>
  );
}

function MoneySales({ stamp, bump }: { stamp: number; bump: () => void }) {
  const [page, setPage] = useState(1);
  const { busy, act } = useAct();
  const { data, error, loading, reload } = useData<any>(`/admin/money/sales?page=${page}&per_page=${ADMIN_PAGE_SIZE}`);
  useEffect(() => { if (stamp > 0) void reload(); }, [stamp]); // eslint-disable-line react-hooks/exhaustive-deps
  const refund = (x: any) => { if (!x.price_cents ? confirm(t('Take this game back from {buyer}? Nothing was paid, so nothing is refunded.', '确定收回 {buyer} 的这款游戏吗？对方没有付款，所以不会退款。', { buyer: x.buyer })) : confirm(t('Refund {price} to {buyer}? Access is revoked, and the creator\'s share of the sale is taken back from their earnings.', '确定向 {buyer} 退款 {price} 吗？对方将失去访问权限，创作者在该笔销售中的分成将从其收益中扣回。', { price: gbp(x.price_cents), buyer: x.buyer }))) void act(x.id, async () => { await api(`/admin/purchases/${x.id}/refund`, { method: 'POST' }); await reload(); bump(); }, !x.price_cents ? t('Taken back.', '已收回。') : t('Refunded.', '已退款。')); };
  return (
    <section className="ap-sec">
      <header><h2>{t('Game sales', '游戏销售')}</h2></header>
      {error && !data ? <Fail error={error} retry={reload} />
        : loading && !data ? <TableSk h={HEADS.sales} />
        : data?.purchases?.length ? (
          <>
            <Table dense stickyEnd className="adm-money-tbl adm-sales-tbl">
              <thead><tr><th>{t('Game', '游戏')}</th><th>{t('Buyer', '买家')}</th><th>{t('Creator', '创作者')}</th><th className="n">{t('Price', '价格')}</th><th className="n">{t('Platform', '平台')}</th><th className="n">{t('Creator', '创作者')}</th><th>{t('Status', '状态')}</th><th>{t('When', '时间')}</th><th /></tr></thead>
              <tbody>{data.purchases.map((x: any) => <tr key={x.id}>
                <td>{x.item === 'skill' ? <><Link className="hc-link" to={`/creator-store/${x.slug}`}>{x.title}</Link> <Badge dot={false} tone="accent">{t('skill', '技能')}</Badge></> : <Link className="hc-link" to={`/g/${x.slug}`}>{x.title}</Link>}</td>
                <td className="hc-mute">{x.buyer}</td><td className="hc-mute">{x.creator}</td>
                <td className="n">{money(x.price_cents, x.currency)}</td><td className="n">{money(x.fee_cents, x.currency)}</td><td className="n">{money(x.net_cents, x.currency)}</td>
                <td><StatusBadge status={x.status} />{x.provider === 'admin' && <> <Badge dot={false}>{t('granted', '赠送')}</Badge></>}</td>
                <td className="hc-small">{dateTime(x.created_at)}</td>
                <td className="n">{x.status === 'paid' && x.gifted_by ? <span className="hc-small">{t('Gift · non-refundable', '礼物 · 不可退款')}</span> : x.status === 'paid' && x.item === 'skill' ? <span className="hc-small">{t('Non-refundable', '不可退款')}</span> : x.status === 'paid' && <Button size="sm" variant="danger" disabled={busy === x.id} onClick={() => refund(x)}>{x.provider === 'admin' || x.provider === 'kept' || !x.price_cents ? t('Revoke', '撤销') : t('Refund', '退款')}</Button>}</td>
              </tr>)}</tbody>
            </Table>
            <ListPager flush page={page} total={data.total} perPage={data.per_page || ADMIN_PAGE_SIZE} onPage={setPage} />
          </>
        ) : <div className="ap-panel"><p className="hc-mute">{t('No sales yet.', '暂无销售。')}</p></div>}
    </section>
  );
}

function MoneyPayments({ stamp }: { stamp: number }) {
  const [page, setPage] = useState(1);
  const { data, error, loading, reload } = useData<any>(`/admin/money/payments?page=${page}&per_page=${ADMIN_PAGE_SIZE}`);
  useEffect(() => { if (stamp > 0) void reload(); }, [stamp]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <section className="ap-sec">
      <header><h2>{t('Creator fee payments', '创作者费用')}</h2></header>
      {error && !data ? <Fail error={error} retry={reload} />
        : loading && !data ? <TableSk h={HEADS.pay} />
        : data?.payments?.length ? (
          <>
            <Table dense className="adm-money-tbl adm-pay-tbl">
              <thead><tr><th>{t('User', '用户')}</th><th className="n">{t('Amount', '金额')}</th><th>{t('Source', '来源')}</th><th>{t('When', '时间')}</th></tr></thead>
              <tbody>{data.payments.map((y: any) => <tr key={y.id}><td>{y.email}</td><td className="n">{money(y.amount_cents, y.currency)}</td><td className="hc-mute">{y.provider}</td><td className="hc-small">{dateTime(y.created_at)}</td></tr>)}</tbody>
            </Table>
            <ListPager flush page={page} total={data.total} perPage={data.per_page || ADMIN_PAGE_SIZE} onPage={setPage} />
          </>
        ) : <div className="ap-panel"><p className="hc-mute">{t('None yet.', '暂无记录。')}</p></div>}
    </section>
  );
}

/** Creator withdrawals (payments v7.3, src/payouts.ts): authorised withdrawals are funded from the Wise GBP balance by the
 *  scheduled job without an operator. Admins see the ones that need a look (held, outcome unknown, waiting for the
 *  creator), record identity and tax review outcomes, and in a sandbox set up pre-approved test creators. */
/** The payee an admin is looking at: a review or tax record is written only while the creator's details still name it. */
const payeeOf = (f: any) => ({ legal_name: f.legal_name, country: f.country, tax_form: f.tax_form });
function MoneyPayouts({ stamp }: { stamp: number }) {
  const { busy, act } = useAct();
  const { data, error, loading, reload } = useData<any>('/admin/payouts');
  useEffect(() => { if (stamp > 0) void reload(); }, [stamp]); // eslint-disable-line react-hooks/exhaustive-deps
  const review = (f: any, on: boolean) => act('v' + f.user_id, async () => { await api(`/admin/payouts/profiles/${f.user_id}/review`, { body: { ...(on ? { tax: 'approved' } : { identity: 'rejected', tax: 'rejected' }), payee: payeeOf(f) } }); await reload(); }, on ? t('Tax review recorded as passed.', '已记录税务审核通过。') : t('Recorded as not eligible.', '已记录为不符合条件。'));
  const run = () => act('run', async () => { await api('/admin/payouts/run', { body: {} }); await reload(); }, t('Withdrawals checked.', '已检查提现。'));
  // a final settlement when a creator's account or agreement ends (src/settlement.ts)
  const [fin, setFin] = useState<any>(null);
  const [note, setNote] = useState('');
  const release = (h: any) => act('h' + h.id, async () => { await api(`/admin/payouts/${h.hold === 'risk' ? 'risk' : 'settlement'}-holds/${h.item}/${h.id}/release`, { body: { note } }); setNote(''); await reload(); }, t('Hold released.', '已解除暂扣。'));
  // v7.5 review results on a creator's payout profile: references and results only
  const [chk, setChk] = useState<{ f: any; form_ref: string; signed_on: string; treaty: string; tin_match: string } | null>(null);
  const checks = (body: Record<string, unknown>, msg: string) => chk && act('c' + chk.f.user_id, async () => { const r = await api<{ profile: any }>(`/admin/payouts/profiles/${chk.f.user_id}/checks`, { body: { ...body, payee: payeeOf(chk.f) } }); setChk({ ...chk, f: { ...chk.f, ...r.profile } }); await reload(); }, msg);
  const openChecks = (f: any) => setChk({ f, form_ref: f.tax_form_ref || '', signed_on: f.tax_signed_at ? new Date(f.tax_signed_at).toISOString().slice(0, 10) : '', treaty: f.tax_treaty || '', tin_match: f.tin_match || 'unchecked' });
  // a correction to a creator's earnings (signed pounds, with the reason), and a failed refund followed up
  const [adj, setAdj] = useState<{ user: string; name: string; amount: string; note: string; key: string } | null>(null);
  const adjust = () => adj && act('adj', async () => { await api(`/admin/payouts/adjust/${adj.user}`, { body: { amount: adj.amount, note: adj.note, key: adj.key } }); setAdj(null); await reload(); }, t('Earnings adjusted.', '已调整收益。'));
  const [rnote, setRnote] = useState('');
  const resolve = (r: any) => act('r' + r.id, async () => { await api(`/admin/payouts/failed-refunds/${r.id}/resolve`, { body: { note: rnote } }); setRnote(''); await reload(); }, t('Marked as resolved.', '已标记为已处理。'));
  // Wise webhook subscriptions of the payout profile (src/wise.ts wiseWebhookSetup): checked, and the missing ones added
  const [hooks, setHooks] = useState<{ url: string; events: { event: string; status: string }[]; others: { event: string; url: string }[] } | null>(null);
  const checkHooks = () => act('hk', async () => { setHooks(await api('/admin/payouts/wise-webhooks')); });
  const setupHooks = () => act('hk', async () => { setHooks(await api('/admin/payouts/wise-webhooks', { body: {} })); }, t('Wise webhooks set up.', '已设置 Wise webhook。'));
  const open = data?.open || [], profiles = data?.profiles || [], holds = data?.settlement_holds || [], failed = data?.failed_refunds || [];
  return (
    <section className="ap-sec">
      <header>
        <h2>{t('Creator payouts', '创作者打款')}</h2>
        <Help label={t('About creator payouts', '关于创作者打款')} text={t('Withdrawals are sent through Wise automatically once the creator authorises them. This list shows the ones that need a look: on hold, waiting for the creator, or with an outcome still being confirmed with Wise. Record each creator\'s identity and tax review before they can link a payout account.', '创作者授权后，提现会通过 Wise 自动发送。此列表显示需要关注的提现：暂缓、等待创作者，或仍在与 Wise 核实结果的。创作者绑定收款账户前，请先记录其身份与税务审核结果。')} />
        <span className="hc-spacer" />
        {open.length > 0 && <Badge tone="warn">{t('{n} waiting', '{n} 条待处理', { n: open.length })}</Badge>}
        <Button size="sm" disabled={busy === 'hk'} onClick={checkHooks}>{t('Wise webhooks', 'Wise webhook')}</Button>
        <Button size="sm" disabled={busy === 'run'} onClick={run}>{t('Run now', '立即运行')}</Button>
      </header>
      {hooks && (
        <div className="ap-panel surface hc-col" style={{ gap: 8, marginBottom: 16 }}>
          <p className="hc-small hc-mute">{t('Sent to {url}', '发送到 {url}', { url: hooks.url })}</p>
          <div className="hc-row" style={{ gap: 8, flexWrap: 'wrap' }}>
            {hooks.events.map((e) => <Badge key={e.event} tone={e.status === 'missing' ? 'warn' : 'good'}>{e.event} · {e.status === 'missing' ? t('missing', '未订阅') : e.status === 'created' ? t('added', '已添加') : t('subscribed', '已订阅')}</Badge>)}
          </div>
          {hooks.others.length > 0 && <p className="hc-small hc-mute">{t('Other subscriptions on this profile: {list}', '该 profile 上的其他订阅：{list}', { list: hooks.others.map((o) => `${o.event} → ${o.url}`).join(', ') })}</p>}
          {hooks.events.some((e) => e.status === 'missing') && <div><Button size="sm" variant="primary" disabled={busy === 'hk'} onClick={setupHooks}>{t('Add the missing ones', '补上缺少的订阅')}</Button></div>}
        </div>
      )}
      {error && !data ? <Fail error={error} retry={reload} />
        : loading && !data ? <TableSk h={HEADS.pay} />
        : (
          <div className="hc-col" style={{ gap: 16 }}>
            {open.length ? (
              <Table>
                <thead><tr><th>{t('Creator', '创作者')}</th><th className="n">{t('Amount', '金额')}</th><th>{t('Status', '状态')}</th><th>{t('Why', '原因')}</th><th>{t('Updated', '更新时间')}</th></tr></thead>
                <tbody>{open.map((p: any) => <tr key={p.id}>
                  <td>{p.name || '—'}<div className="hc-small hc-mute">{p.email}</div></td>
                  <td className="n">{gbp(p.amount_pence)}<div className="hc-small hc-mute">{p.target_currency}</div></td>
                  <td><StatusBadge status={p.status} /></td>
                  <td className="hc-small hc-mute">{p.hold_reason || p.wise_status || '—'}</td>
                  <td className="hc-small">{dateTime(p.updated_at)}</td>
                </tr>)}</tbody>
              </Table>
            ) : <div className="ap-panel"><p className="hc-mute">{t('No payouts waiting.', '暂无待处理的打款。')}</p></div>}
            {profiles.length > 0 && (
              <Table stickyEnd>
                <thead><tr><th>{t('Creator', '创作者')}</th><th>{t('Payout details', '打款资料')}</th><th>{t('Tax form', '税表')}</th><th>{t('Status', '状态')}</th><th /></tr></thead>
                <tbody>{profiles.map((f: any) => <tr key={f.user_id}>
                  <td>{f.name || '—'}<div className="hc-small hc-mute">{f.email}</div></td>
                  <td className="hc-small">{f.legal_name} · {f.country}<div className="hc-mute">{f.currency}{f.recipient_summary ? ` · ${f.recipient_summary}` : ''}{f.verification_status ? ` · ${f.verification_status}` : ''}</div></td>
                  <td>{f.tax_form}</td>
                  <td>{f.eligibility === 'approved' ? <Badge tone="good">{f.eligibility_source === 'fixture' ? t('Sandbox test creator', '沙盒测试创作者') : t('Checked', '已核对')}</Badge> : f.eligibility === 'rejected' ? <Badge tone="bad">{t('Not eligible', '不符合条件')}</Badge> : <Badge tone="warn">{t('To check', '待核对')}</Badge>}<div className="hc-small hc-mute">{t('Tax: {tax} · ID: {id}', '税务：{tax} · 身份：{id}', { tax: f.tax_status || 'pending', id: f.tier2_status === 'approved' ? 'approved' : f.identity_status || 'pending' })}</div><div className="hc-small hc-mute">{dateTime(f.updated_at)}</div></td>
                  <td className="n"><div className="hc-row" style={{ justifyContent: 'flex-end' }}>
                    {f.payout_locked_at && <Button size="sm" disabled={busy === 'u' + f.user_id} onClick={() => act('u' + f.user_id, async () => { await api(`/admin/payouts/profiles/${f.user_id}/unlock`, { body: {} }); await reload(); }, t('Payout details unlocked.', '收款资料已解锁。'))}>{t('Unlock payout details', '解锁收款资料')}</Button>}
                    {f.tax_status !== 'approved' && <Button size="sm" variant="primary" disabled={busy === 'v' + f.user_id} onClick={() => review(f, true)}>{t('Approve tax', '通过税务')}</Button>}
                    {f.eligibility !== 'rejected' && <Button size="sm" disabled={busy === 'v' + f.user_id} onClick={() => review(f, false)}>{t('Not eligible', '不符合条件')}</Button>}
                    {f.recipient_verified_at && <Button size="sm" variant="ghost" onClick={() => setFin(f)}>{t('Final settlement', '最终结算')}</Button>}
                    <Button size="sm" variant="ghost" onClick={() => openChecks(f)}>{t('Checks', '审核')}</Button>
                    <Button size="sm" variant="ghost" onClick={() => setAdj({ user: f.user_id, name: f.name || f.email, amount: '', note: '', key: crypto.randomUUID() })}>{t('Adjust earnings', '调整收益')}</Button>
                  </div></td>
                </tr>)}</tbody>
              </Table>
            )}
            {fin && <FinalSettlement f={fin} onClose={() => setFin(null)} onChanged={reload} />}
            {chk && (
              <Notice title={t('Checks: {name}', '审核：{name}', { name: chk.f.name || chk.f.email || chk.f.legal_name })} actions={<Button size="sm" variant="ghost" onClick={() => setChk(null)}>{t('Close', '关闭')}</Button>}>
                <div className="hc-col" style={{ gap: 10 }}>
                  <p className="hc-small">{t('Payout name check: {s}. Wise result: {o} ({ty}). Name Wise resolved: {r}. Legal payee: {l}.', '收款户名核验：{s}。Wise 结果：{o}（{ty}）。Wise 解析的户名：{r}。法定收款人：{l}。', { s: chk.f.verification_status || '—', o: chk.f.verification_outcome || '—', ty: chk.f.verification_type || '—', r: chk.f.verification_resolved_name || '—', l: chk.f.legal_name })}</p>
                  {chk.f.verification_status === 'review' && <div className="hc-row wrap" style={{ gap: 8 }}>
                    <Button size="sm" variant="primary" onClick={() => checks({ recipient: 'approve' }, t('Name check approved.', '已通过户名核验。'))}>{t('Approve: a clear variant of the legal name', '通过：法定姓名的明显变体')}</Button>
                    <Button size="sm" onClick={() => checks({ recipient: 'reject' }, t('Name check blocked.', '已拒绝户名核验。'))}>{t('Block: ask for new details', '拒绝：要求重新填写')}</Button>
                  </div>}
                  {chk.f.verification_status === 'fallback' && <Button size="sm" variant="primary" onClick={() => checks({ fallback_doc: true }, t('Fallback check complete.', '备用核验已完成。'))}>{t('Bank document reviewed (holder name and last four {l4} match)', '银行证明已审核（户名和末四位 {l4} 一致）', { l4: chk.f.recipient_last4 || '—' })}</Button>}
                  <IdentityChecks userId={chk.f.user_id} onChanged={reload} />
                  <div className="hc-row wrap" style={{ gap: 8 }}>
                    <span className="hc-small hc-mute">{t('Document and selfie check: {status}', '证件和自拍核验：{status}', { status: chk.f.tier2_status || 'none' })}{chk.f.tier2_ref ? ` · ${chk.f.tier2_ref}` : ''}</span>
                    <Button size="sm" onClick={() => checks({ tier2: { status: 'required', ref: chk.f.tier2_ref || '' } }, t('Identity re-check requested.', '已要求重新进行身份核验。'))}>{t('Require re-check', '要求重新核验')}</Button>
                    <Button size="sm" onClick={() => checks({ tier2: { status: 'rejected', ref: chk.f.tier2_ref || '' } }, t('Identity check rejected.', '已拒绝身份核验。'))}>{t('Reject identity', '拒绝身份')}</Button>
                  </div>
                  <p className="hc-small"><b>{t('Individuals only.', '只接受个人。')}</b> {chk.f.tax_form === 'W-9'
                    ? t('Accept the W-9 only if line 1 is {name}, line 2 (business name) is empty, box 3a is "Individual/sole proprietor" and the TIN is their own SSN or ITIN. Reject it if it ticks LLC, C or S corporation, partnership or trust, names a business on line 2, or gives an EIN.', '只有第 1 行是 {name}、第 2 行（商号）为空、3a 栏勾选“Individual/sole proprietor”且税号是本人 SSN 或 ITIN 时才接受 W-9。勾选了 LLC、C 或 S 公司、合伙或信托，第 2 行填了商号，或填的是 EIN 的，一律退回。', { name: chk.f.legal_name })
                    : t('Accept only a W-8BEN in the name of {name}. Reject a W-8BEN-E or any other entity form (W-8ECI, W-8IMY, W-8EXP).', '只接受以 {name} 本人名义填写的 W-8BEN。W-8BEN-E 或其他实体表（W-8ECI、W-8IMY、W-8EXP）一律退回。', { name: chk.f.legal_name })}</p>
                  <div className="hc-row wrap" style={{ gap: 8 }}>
                    <Input value={chk.form_ref} onChange={(e) => setChk({ ...chk, form_ref: e.target.value })} placeholder={t('Tax form id at the provider', '税表在服务商处的编号')} />
                    <Input type="date" value={chk.signed_on} onChange={(e) => setChk({ ...chk, signed_on: e.target.value })} />
                    <Input value={chk.treaty} onChange={(e) => setChk({ ...chk, treaty: e.target.value })} placeholder={t('Treaty claim summary', '税收协定摘要')} />
                    {chk.f.tax_form === 'W-9' && <Select value={chk.tin_match} onChange={(e) => setChk({ ...chk, tin_match: e.target.value })}>{['unchecked', 'matched', 'mismatch', 'missing'].map((v) => <option key={v} value={v}>TIN: {v}</option>)}</Select>}
                    <Button size="sm" onClick={() => checks({ tax: { form_ref: chk.form_ref, ...(chk.signed_on ? { signed_on: chk.signed_on } : {}), treaty: chk.treaty, ...(chk.f.tax_form === 'W-9' ? { tin_match: chk.tin_match } : {}) } }, t('Tax form recorded.', '已记录税表。'))}>{t('Save', '保存')}</Button>
                  </div>
                  {chk.f.tax_expires_at && <p className="hc-small hc-mute">{t('The tax form expires on {d}.', '税表于 {d} 到期。', { d: dateTime(chk.f.tax_expires_at) })}</p>}
                  <div className="hc-row wrap" style={{ gap: 8 }}>
                    <Button size="sm" disabled={!!chk.f.first_payout_reviewed_at} onClick={() => checks({ first_payout: true }, t('First withdrawal reviewed.', '已审核首笔提现。'))}>{chk.f.first_payout_reviewed_at ? t('First withdrawal reviewed', '首笔提现已审核') : t('Sales behind the first withdrawal reviewed', '首笔提现对应的销售已审核')}</Button>
                  </div>
                </div>
              </Notice>
            )}
            {adj && (
              <Notice title={t('Adjust earnings: {name}', '调整收益：{name}', { name: adj.name })} actions={<><Button size="sm" variant="primary" disabled={!adj.amount.trim() || !adj.note.trim() || busy === 'adj'} onClick={adjust}>{t('Save', '保存')}</Button><Button size="sm" variant="ghost" onClick={() => setAdj(null)}>{t('Cancel', '取消')}</Button></>}>
                <p className="hc-small">{t('A credit in pounds (for example 12.50), or a debit with a minus sign (-12.50). The note is kept with your name.', '以英镑填写入账金额（例如 12.50），扣减请加负号（-12.50）。备注会和你的名字一起保存。')}</p>
                <div className="hc-row wrap" style={{ gap: 8 }}>
                  <Input value={adj.amount} onChange={(e) => setAdj({ ...adj, amount: e.target.value })} placeholder="12.50" />
                  <Input value={adj.note} onChange={(e) => setAdj({ ...adj, note: e.target.value })} placeholder={t('Why', '原因')} />
                </div>
              </Notice>
            )}
            {failed.length > 0 && (
              <div className="hc-col" style={{ gap: 8 }}>
                <Notice tone="warn">{t('These Stripe refunds failed. The buyer keeps the game and the sale counts again; contact the buyer, then mark each one resolved.', '这些 Stripe 退款失败了。买家保留游戏，销售重新计入；请联系买家，然后逐一标记为已处理。')}</Notice>
                <Input value={rnote} onChange={(e) => setRnote(e.target.value)} placeholder={t('How it was resolved', '处理方式')} />
                <Table>
                  <thead><tr><th>{t('Refund', '退款')}</th><th>{t('Why', '原因')}</th><th>{t('When', '时间')}</th><th /></tr></thead>
                  <tbody>{failed.map((r: any) => <tr key={r.id}><td className="hc-mono hc-small">{r.id}<div className="hc-mute">{gbp(r.amount)} · {r.payment_intent}</div></td><td className="hc-small hc-mute">{r.failure_reason || r.status}</td><td className="hc-small">{dateTime(r.failed_at)}</td>
                    <td className="n"><Button size="sm" disabled={!rnote.trim() || busy === 'r' + r.id} onClick={() => resolve(r)}>{t('Mark resolved', '标记已处理')}</Button></td></tr>)}</tbody>
                </Table>
              </div>
            )}
            {holds.length > 0 && (
              <div className="hc-col" style={{ gap: 8 }}>
                <Notice tone="warn">{t('These sales are on hold: they did not settle in GBP, or a risk check found an abnormal pattern on that sale (card testing, a highest Stripe Radar rating, an early fraud warning, a strong risk model signal, or two weak facts together). The reason is shown on each sale. Their earnings stay on hold until you release them; the Risk tab shows the full case.', '这些销售处于暂扣中：未以英镑结算，或风险检查在这笔销售上发现异常（盗卡测试、Stripe Radar 评为最高风险、早期欺诈预警、风控模型的强信号，或同时出现两个弱迹象）。每笔销售都标明了原因。在你解除前，相关收益保持暂扣；完整案件见“风控”标签页。')}</Notice>
                <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder={t('What you checked', '核对情况')} />
                <Table>
                  <thead><tr><th>{t('Sale', '销售')}</th><th>{t('Issue', '问题')}</th><th>{t('When', '时间')}</th><th /></tr></thead>
                  <tbody>{holds.map((h: any) => <tr key={h.id}><td className="hc-mono hc-small">{h.id}<div className="hc-mute">{money(h.price_cents, h.currency)}</div></td><td className="hc-small hc-mute">{h.settlement_issue}</td><td className="hc-small">{dateTime(h.created_at)}</td>
                    <td className="n"><Button size="sm" disabled={!note.trim() || busy === 'h' + h.id} onClick={() => release(h)}>{t('Release', '解除')}</Button></td></tr>)}</tbody>
                </Table>
              </div>
            )}
            {(data?.recent || []).length > 0 && (
              <Table>
                <thead><tr><th>{t('Creator', '创作者')}</th><th className="n">{t('Amount', '金额')}</th><th>{t('Status', '状态')}</th><th>{t('Wise transfer', 'Wise 转账')}</th><th>{t('When', '时间')}</th></tr></thead>
                <tbody>{data.recent.map((p: any) => <tr key={p.id}><td>{p.name || '—'}<div className="hc-small hc-mute">{p.email}</div></td><td className="n">{gbp(p.amount_pence)}</td><td><StatusBadge status={p.status} /></td><td className="hc-mute">{p.wise_transfer_id || p.note || '—'}</td><td className="hc-small">{dateTime(p.updated_at)}</td></tr>)}</tbody>
              </Table>
            )}
          </div>
        )}
    </section>
  );
}

/** US sanctions screening (src/sanctions.ts): OFAC's lists, refreshed daily. A close name with a matching country holds
 *  that creator's withdrawals until an admin clears it (another person) or confirms it; a close name alone is listed
 *  under "Recorded only" and holds nothing. */
/** A creator's final settlement (src/settlement.ts): each sale split into payable now, due later and held; starting one
 *  locks the payout account and emails the creator a one-time link; a new link; closing it by hand. */
function FinalSettlement({ f, onClose, onChanged }: { f: any; onClose: () => void; onChanged: () => void }) {
  const { busy, act } = useAct();
  const { data, reload } = useData<any>(`/admin/payouts/final/${f.user_id}`);
  const [reason, setReason] = useState(''), [note, setNote] = useState('');
  const st = data?.settlement, open = st?.status === 'open', a = data?.allocation;
  const start = () => act('fs', async () => { await api(`/admin/payouts/final/${f.user_id}`, { body: { reason } }); setReason(''); await reload(); onChanged(); }, t('Settlement started. The creator was emailed a link.', '结算已开始，已向创作者发送链接邮件。'));
  const resend = () => act('fs', async () => { await api(`/admin/payouts/final/${f.user_id}/resend`, { body: {} }); await reload(); }, t('A new link was emailed.', '已发送新链接邮件。'));
  const cancel = () => act('fs', async () => { await api(`/admin/payouts/final/${f.user_id}/cancel`, { body: { note } }); setNote(''); await reload(); onChanged(); }, t('Settlement closed.', '结算已关闭。'));
  return (
    <Notice title={t('Final settlement: {name}', '最终结算：{name}', { name: f.name || f.email || f.legal_name })} actions={<Button size="sm" variant="ghost" onClick={onClose}>{t('Close', '关闭')}</Button>}>
      {!data ? <p className="hc-mute">…</p> : (
        <div className="hc-col" style={{ gap: 10 }}>
          <p className="hc-small">{st ? t('{status} since {at}. Paid only to {account}. Link sent to {email} ({n} sent){active}.', '{status}，开始于 {at}。只支付到 {account}。链接发送至 {email}（已发 {n} 次）{active}。', {
            status: open ? t('Open', '进行中') : st.status === 'done' ? t('Done', '已完成') : t('Closed', '已关闭'), at: dateTime(st.created_at), account: st.recipient_summary || '—', email: st.email, n: st.links_sent,
            active: st.link_active ? t(', active until {until}', '，有效期至 {until}', { until: dateTime(st.link_expires_at) }) : '' }) : t('No settlement yet. Starting one locks the payout account linked now and emails the creator a one-time link; the reserve is paid at its normal date.', '尚未开始结算。开始后会锁定当前绑定的收款账户，并向创作者发送一次性链接；准备金按正常日期支付。')}</p>
          {a && <p className="hc-small">{t('Payable now {now} · due later {later} · held {held}{hold} · already paid {paid}{offset}', '现在可付 {now} · 稍后到期 {later} · 暂扣 {held}{hold} · 已支付 {paid}{offset}', {
            now: gbp(a.payable_now), later: gbp(a.totals.reserve + a.totals.clearing), held: gbp(a.totals.held), hold: a.hold ? ` (${a.hold})` : '', paid: gbp(a.totals.paid), offset: a.totals.offset ? t(' · owed back {n}', ' · 待扣回 {n}', { n: gbp(a.totals.offset) }) : '' })}{a.next_due ? ' · ' + t('next due {d}', '下一笔到期 {d}', { d: dateTime(a.next_due) }) : ''}</p>}
          {a?.sales?.length > 0 && <Table dense>
            <thead><tr><th>{t('Sale', '销售')}</th><th className="n">{t('Earned', '收益')}</th><th className="n">{t('Paid', '已付')}</th><th className="n">{t('Now', '现在')}</th><th className="n">{t('Reserve', '准备金')}</th><th className="n">{t('Clearing', '结算中')}</th><th className="n">{t('Held', '暂扣')}</th></tr></thead>
            <tbody>{a.sales.map((x: any) => <tr key={x.ref}><td className="hc-small hc-mono">{x.ref}<div className="hc-mute">{dateTime(x.created_at)}</div></td><td className="n">{gbp(x.earned)}</td><td className="n">{gbp(x.paid)}</td><td className="n">{gbp(x.now)}</td>
              <td className="n">{x.reserve ? <>{gbp(x.reserve)}<div className="hc-small hc-mute">{dateTime(x.reserve_due)}</div></> : '—'}</td>
              <td className="n">{x.clearing ? <>{gbp(x.clearing)}<div className="hc-small hc-mute">{dateTime(x.clearing_due)}</div></> : '—'}</td>
              <td className="n">{x.held ? <>{gbp(x.held)}<div className="hc-small hc-mute">{x.held_reason}</div></> : '—'}</td></tr>)}</tbody>
          </Table>}
          {data.payouts?.length > 0 && <p className="hc-small hc-mute">{data.payouts.map((p: any) => `${p.id} ${gbp(p.amount_pence)} ${p.status}${p.hold_reason ? ` (${p.hold_reason})` : ''}`).join(' · ')}</p>}
          {!open ? (
            <div className="hc-row" style={{ gap: 6 }}>
              <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder={t('Why the account or agreement ended', '账户或协议终止的原因')} />
              <Button size="sm" variant="primary" disabled={!reason.trim() || busy === 'fs'} onClick={start}>{t('Start settlement', '开始结算')}</Button>
            </div>
          ) : (
            <div className="hc-row" style={{ gap: 6 }}>
              <Button size="sm" disabled={busy === 'fs'} onClick={resend}>{t('Email a new link', '发送新链接')}</Button>
              <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder={t('Why you close it', '关闭原因')} />
              <Button size="sm" variant="ghost" disabled={!note.trim() || busy === 'fs'} onClick={cancel}>{t('Close settlement', '关闭结算')}</Button>
            </div>
          )}
        </div>
      )}
    </Notice>
  );
}

function MoneySanctions({ stamp }: { stamp: number }) {
  const { busy, act } = useAct();
  const [all, setAll] = useState(false);
  const { data, error, loading, reload } = useData<any>(`/admin/sanctions${all ? '?all=1' : ''}`);
  useEffect(() => { if (stamp > 0) void reload(); }, [stamp]); // eslint-disable-line react-hooks/exhaustive-deps
  const [notes, setNotes] = useState<Record<string, string>>({});
  const refresh = () => act('sx-refresh', async () => { await api('/admin/sanctions/refresh', { body: {} }); await reload(); }, t('Refresh queued: the list is checked within 10 minutes.', '已排队刷新：10 分钟内会检查名单。'));
  const decide = (h: any, decision: 'clear' | 'confirm') => act('sx' + h.id, async () => { await api(`/admin/sanctions/hits/${h.id}`, { body: { decision, note: notes[h.id] || '' } }); await reload(); },
    decision === 'clear' ? t('Cleared: withdrawals go on.', '已排除：提现恢复。') : t('Confirmed: withdrawals stay held.', '已确认：提现保持暂停。'));
  const hits = data?.hits || [];
  const nameReviews = data?.name_reviews || [];
  const nameCheckBadge = (st?: string | null) => {
    if (!st) return null;
    const tone = st === 'mismatch' ? 'bad' : st === 'uncertain' ? 'warn' : 'good';
    return <Badge dot={false} tone={tone}>{st}</Badge>;
  };
  return (
    <section className="ap-sec">
      <header>
        <h2>{t('Sanctions screening', '制裁名单筛查')}</h2>
        <Help label={t('About sanctions screening', '关于制裁名单筛查')} text={t('Creators are screened against OFAC\'s SDN and consolidated lists and the Commerce Department\'s Entity List and Denied Persons List when they link a payout account, before every withdrawal, and whenever the list changes (checked daily). A close name together with a matching country (where the creator lives or is paid) holds their withdrawals until you review it here. A close name alone is only recorded. Before confirming, compare the date of birth, address and identity documents on the listed entry.', '创作者在绑定收款账户时、每次提现前、以及名单更新后（每日检查）都会与 OFAC 的 SDN 和综合名单、美国商务部的实体清单（Entity List）和拒绝交易人员清单（Denied Persons List）比对。只有姓名高度相似且国家也一致（创作者所在国家或收款国家）时，才会暂停其提现，等待你在这里审核；只是姓名相似的只做记录。确认前，请核对名单条目上的出生日期、地址和证件信息。')} />
        <span className="hc-spacer" />
        {data?.open > 0 && <Badge tone="warn">{t('{n} to review', '{n} 条待审核', { n: data.open })}</Badge>}
        <Button size="sm" variant="ghost" onClick={() => setAll(!all)}>{all ? t('To review only', '只看待审核') : t('Show all', '显示全部')}</Button>
        <Button size="sm" disabled={busy === 'sx-refresh' || data?.refresh_pending} onClick={refresh}>{data?.refresh_pending ? t('Refresh queued', '已排队刷新') : t('Refresh now', '立即刷新')}</Button>
      </header>
      {error && !data ? <Fail error={error} retry={reload} />
        : loading && !data ? <TableSk h={HEADS.pay} />
        : (
          <div className="hc-col" style={{ gap: 12 }}>
            <p className="hc-small hc-mute">
              {data?.list ? t('List {v} from {src}: {n} entries, {m} names, stored {at}.', '名单 {v}（来源 {src}）：{n} 个条目，{m} 个名字，存入于 {at}。', { v: data.list.version, src: data.list.source, n: num(data.list.entries), m: num(data.list.names), at: dateTime(data.list.fetched_at) }) : t('No list stored yet. Live withdrawals wait until one is.', '尚未存入名单。在此之前，正式环境的提现会暂停。')}
              {' '}{data?.last_ok_at ? t('Last checked {at}.', '最近检查于 {at}。', { at: dateTime(data.last_ok_at) }) : ''}
              {data?.last_error ? ' ' + t('Last error: {e}', '最近错误：{e}', { e: data.last_error }) : ''}
            </p>
            {hits.length ? (
              <Table>
                <thead><tr><th>{t('Creator', '创作者')}</th><th>{t('Listed', '名单条目')}</th><th>{t('Countries', '国家')}</th><th className="n">{t('Score', '相似度')}</th><th>{t('Status', '状态')}</th><th>{t('Decision', '处理')}</th></tr></thead>
                <tbody>{hits.map((h: any) => <tr key={h.id}>
                  <td>{h.screened_name}
                    {(h.transliterated_name || h.transliterated_doc_name) && <div className="hc-small">{t('Transliterated: {name}', '音译：{name}', { name: h.transliterated_name || h.transliterated_doc_name })}</div>}
                    {h.name_check_status && <div className="hc-small hc-row wrap" style={{ gap: 6, marginTop: 2 }}>{nameCheckBadge(h.name_check_status)}{h.name_check_note && <span className="hc-mute">{h.name_check_note}</span>}</div>}
                    <div className="hc-small hc-mute">{h.email || h.user_id}</div></td>
                  <td>{h.listed_name}<div className="hc-small hc-mute">{h.list} {h.uid}{h.primary_name !== h.listed_name ? ` · ${h.primary_name}` : ''}{h.programs ? ` · ${h.programs}` : ''}</div></td>
                  <td className="hc-small">{t('Listed: {a}', '条目：{a}', { a: h.entry_countries || '—' })}<div className="hc-mute">{t('Creator: {b}', '创作者：{b}', { b: h.creator_countries || '—' })}</div>{h.doc_country && <div className="hc-mute">{t('ID country: {c}', '证件国家：{c}', { c: h.doc_country })}</div>}</td>
                  <td className="n">{Math.round(h.score * 100)}%</td>
                  <td>{h.status === 'open' ? <Badge tone="warn">{t('Withdrawals held', '提现已暂停')}</Badge> : h.status === 'confirmed' ? <Badge tone="bad">{t('Confirmed', '已确认')}</Badge> : h.status === 'cleared' ? <Badge tone="good">{t('Cleared', '已排除')}</Badge> : <Badge>{t('Recorded only', '仅记录')}</Badge>}
                    {h.reviewed_at && <div className="hc-small hc-mute">{dateTime(h.reviewed_at)}{h.note ? ` · ${h.note}` : ''}</div>}</td>
                  <td>{h.status === 'open' || h.status === 'logged' ? (
                    <div className="hc-col" style={{ gap: 6 }}>
                      <Input value={notes[h.id] || ''} onChange={(e) => setNotes({ ...notes, [h.id]: e.target.value })} placeholder={t('What you checked', '你核对了什么')} />
                      <div className="hc-row" style={{ gap: 6 }}>
                        <Button size="sm" disabled={!notes[h.id]?.trim() || busy === 'sx' + h.id} onClick={() => decide(h, 'clear')}>{t('Not this person', '不是此人')}</Button>
                        <Button size="sm" variant="ghost" disabled={!notes[h.id]?.trim() || busy === 'sx' + h.id} onClick={() => decide(h, 'confirm')}>{t('Confirm match', '确认命中')}</Button>
                      </div>
                    </div>) : null}</td>
                </tr>)}</tbody>
              </Table>
            ) : <div className="ap-panel"><p className="hc-mute">{all ? t('No matches recorded.', '没有任何匹配记录。') : t('Nothing to review.', '没有待审核的匹配。')}</p></div>}
            {nameReviews.length > 0 && (
              <div className="hc-col" style={{ gap: 8 }}>
                <b className="hc-small">{t('Non-Latin name checks to review', '待复核的非拉丁姓名核验')}</b>
                <Table dense>
                  <thead><tr><th>{t('Creator', '创作者')}</th><th>{t('Legal name', '法定姓名')}</th><th>{t('Resolved / transliterated', '解析 / 音译姓名')}</th><th>{t('ID country', '证件国家')}</th><th>{t('Name check', '姓名核验')}</th></tr></thead>
                  <tbody>{nameReviews.map((r: any) => <tr key={r.user_id}>
                    <td>{r.user_name || '—'}<div className="hc-small hc-mute">{r.email || r.user_id}</div></td>
                    <td className="hc-small">{r.legal_name}</td>
                    <td className="hc-small">{r.verification_resolved_name || '—'}<div className="hc-mute">{r.transliterated_name || r.transliterated_doc_name || '—'}</div></td>
                    <td className="hc-small">{r.doc_country || '—'}</td>
                    <td className="hc-small">{nameCheckBadge(r.name_check_status)}{r.name_check_note && <div className="hc-mute">{r.name_check_note}</div>}</td>
                  </tr>)}</tbody>
                </Table>
              </div>
            )}
          </div>
        )}
    </section>
  );
}

function Money() {
  const { busy, act } = useAct();
  const [stamp, setStamp] = useState(0);
  const bump = () => setStamp((n) => n + 1);
  const [grant, setGrant] = useState({ email: '', slug: '' });
  const doGrant = () => act('grant', async () => { await api('/admin/grant-game', { body: grant }); setGrant({ email: '', slug: '' }); bump(); }, t('Access granted.', '已授予访问权限。'));
  return <Sections base="/money" pick={(q) => (q.get('case') ? 'cases' : null)} views={[
    { key: 'cases', label: t('Disputes and help', '纠纷与求助'), queues: ['cases'], body: () => <MoneyCases bump={bump} /> },
    { key: 'refunds', label: t('Refunds', '退款'), queues: ['refunds'], body: () => <MoneyRefunds stamp={stamp} bump={bump} /> },
    { key: 'payouts', label: t('Payouts', '提现'), queues: ['failed_refunds', 'payouts', 'settlement', 'identity'], body: () => <MoneyPayouts stamp={stamp} /> },
    { key: 'prizes', label: t('Prizes to pay', '待付奖金'), queues: ['prizes'], body: () => <AdminPrizes /> },
    { key: 'sanctions', label: t('Sanctions', '制裁筛查'), queues: ['sanctions'], body: () => <MoneySanctions stamp={stamp} /> },
    { key: 'sales', label: t('Sales', '销售记录'), body: () => <MoneySales stamp={stamp} bump={bump} /> },
    { key: 'payments', label: t('Payments and grants', '付款与赠送'), body: () => (
      <div className="ap-split even">
        <MoneyPayments stamp={stamp} />
        <section className="ap-panel">
          <header><h3>{t('Give a player a game', '赠送游戏')}</h3></header>
          <p>{GRANT_NOTE()}</p>
          <div className="ap-form">
            <Input type="email" placeholder={t('Player email', '玩家邮箱')} value={grant.email} onChange={(e) => setGrant({ ...grant, email: e.target.value })} />
            <Input mono placeholder={t('Game address (the part after /g/) or project id', '游戏地址（/g/ 之后的部分）或项目 ID')} value={grant.slug} onChange={(e) => setGrant({ ...grant, slug: e.target.value })} />
            <div><Button variant="primary" disabled={!grant.email || !grant.slug || busy === 'grant'} onClick={doGrant}>{t('Grant access', '授予访问权限')}</Button></div>
          </div>
        </section>
      </div>
    ) },
  ]} />;
}

const REASONS = (): Record<string, string> => ({ harassment: t('Harassment or bullying', '骚扰或欺凌'), spam: t('Spam or scams', '垃圾信息或诈骗'), hate: t('Hate speech', '仇恨言论'), cheating: t('Cheating', '作弊'), name: t('Offensive name', '不当名称'), other: t('Something else', '其他') });
const GAME_REASONS = (): Record<string, string> => ({ broken: t('Broken', '无法运行'), low_effort: t('Low effort', '粗制滥造'), phishing: t('Phishing', '钓鱼'), malicious: t('Harmful', '有害'), stolen: t('Copied', '抄袭'), offensive: t('Offensive', '冒犯'), other: t('Other', '其他') });

function GameReports() {
  const [page, setPage] = useState(1);
  const { busy, act } = useAct(), { data, error, loading, reload } = useData<any>(`/admin/game-reports?page=${page}&per_page=${ADMIN_PAGE_SIZE}`);
  useEffect(() => { if (data && page > data.pages) setPage(data.pages); }, [data, page]);
  const decide = (g: any, action: string, msg: string) => act(g.id, async () => { await api(`/admin/game-reports/${g.id}`, { body: { action } }); await reload(); }, msg);
  if (error && !data) return <Fail error={error} retry={reload} />;
  if (loading && !data) return <section className="ap-sec"><header><h2>{t('Reported games', '被举报的游戏')}</h2></header><ReportListSkeleton /></section>;
  return (
    <section className="ap-sec">
      <header><h2>{t('Reported games', '被举报的游戏')}</h2></header>
      {!data.games.length ? <div className="ap-panel"><p className="hc-mute">{t('No game has open reports or is hidden.', '没有待处理举报或被隐藏的游戏。')}</p></div> : data.games.map((g: any) => (
        <article key={g.id} className="ap-thread">
          <div className="hc-row wrap" style={{ justifyContent: 'space-between' }}>
            <span className="hc-row wrap" style={{ gap: 8 }}>
              {g.status === 'live' ? <Link className="hc-link" to={`/g/${g.slug}`}><b>{g.title}</b></Link> : <b>{g.title}</b>}
              <span className="hc-small">{g.author} · {g.email}</span>
              <StatusBadge status={g.status} />
              {g.hidden_at && <Badge tone="bad">{g.hidden_reason === 'reports' ? t('hidden by reports', '因举报隐藏') : t('hidden by an admin', '管理员隐藏')}</Badge>}
            </span>
            <span className="hc-small">{t('{n} open of {th} that hide it · {players} players', '{n} 条待处理（达到 {th} 条隐藏）· {players} 位玩家', { n: g.open, th: g.threshold ?? '—', players: g.players })}</span>
          </div>
          <div className="hc-row wrap" style={{ gap: 6 }}>{Object.entries(g.reasons).map(([k, n]) => <Badge key={k}>{(GAME_REASONS()[k] || k) + ' ' + n}</Badge>)}</div>
          {g.reports.length > 0 && <div className="reply">{g.reports.map((r: any, i: number) => <div key={i} className="hc-small"><b>{GAME_REASONS()[r.reason] || r.reason}</b> · {r.name}{r.version ? ` · v${r.version}` : ''}{r.detail ? `: ${r.detail}` : ''} <span className="hc-mute">{ago(r.created_at)}</span> {r.ai_risk != null && <AiHint ai={{ risk: r.ai_risk, severity: r.ai_severity }} />}</div>)}</div>}
          <footer>
            <Button size="sm" variant="secondary" disabled={busy === g.id} onClick={() => void decide(g, 'dismiss', t('Reports dismissed; the game is back in the store.', '已驳回举报，游戏已回到商店。'))}>{t('Dismiss reports and show it', '驳回举报并恢复显示')}</Button>
            {!g.hidden_at || g.open > 0 ? <Button size="sm" variant="danger" disabled={busy === g.id} onClick={() => void decide(g, 'hide', t('The game stays hidden from the store.', '游戏将继续在商店中隐藏。'))}>{t('Uphold and keep it hidden', '维持举报并保持隐藏')}</Button> : null}
            {g.hidden_at && <Button size="sm" variant="ghost" disabled={busy === g.id} onClick={() => void decide(g, 'unhide', t('Back in the store.', '已回到商店。'))}>{t('Show it again', '恢复显示')}</Button>}
            <Button size="sm" variant="ghost" to={`/games?q=${encodeURIComponent(g.slug)}`}>{t('Take offline or remove in Games', '在“游戏”中下线或移除')}</Button>
          </footer>
        </article>
      ))}
      <ListPager page={page} total={data.total} perPage={data.per_page || ADMIN_PAGE_SIZE} onPage={setPage} />
    </section>
  );
}

function ContentReports() {
  const { busy, act } = useAct();
  const clips = useData<{ clips: any[] }>('/admin/clips/reported'), levels = useData<{ levels: any[] }>('/admin/levels/reported');
  const reload = async () => { await Promise.all([clips.reload(), levels.reload()]); };
  const items = [
    ...(clips.data?.clips || []).map((c) => ({ kind: 'clip' as const, ...c, open: `/clip/${encodeURIComponent(c.id)}`, base: `/clips/${encodeURIComponent(c.id)}` })),
    ...(levels.data?.levels || []).map((l) => ({ kind: 'level' as const, ...l, open: `/g/${encodeURIComponent(l.game.slug)}`, base: `/levels/${encodeURIComponent(l.id)}` })),
  ].sort((a, b) => b.reports - a.reports);
  const pg = useClientPage(items, ADMIN_PAGE_SIZE);
  const hide = (x: any, hidden: boolean) => act(x.id, async () => { await api(`${x.base}/hidden`, { method: 'PUT', body: { hidden } }); await reload(); }, hidden ? t('Kept hidden.', '已保持隐藏。') : t('Shown again; its reports are cleared.', '已恢复显示，举报已清除。'));
  const del = (x: any) => act(x.id, async () => { await api(x.base, { method: 'DELETE' }); await reload(); }, t('Deleted.', '已删除。'));
  const failed = clips.error || levels.error;
  return (
    <section className="ap-sec">
      <header><h2>{t('Reported clips and levels', '被举报的片段和关卡')}</h2></header>
      {failed && !clips.data && !levels.data ? <Fail error={failed} retry={reload} /> : !clips.data || !levels.data ? <ReportListSkeleton /> : !items.length ? <div className="ap-panel"><p className="hc-mute">{t('No reported clips or levels.', '没有被举报的片段或关卡。')}</p></div> : (
        <div className="hc-col" style={{ gap: 12 }}>{pg.slice.map((x) => (
          <article key={x.kind + x.id} className="ap-thread">
            <div className="hc-row wrap">
              <Badge>{x.kind === 'clip' ? t('Clip', '片段') : t('Level', '关卡')}</Badge>
              <Link className="hc-link" to={x.open}><b>{x.title || t('Untitled', '未命名')}</b></Link>
              <span className="hc-small">{t('in {game} · by {name}', '{game} · 作者 {name}', { game: x.game.title, name: x.by.name })}</span>
              <span className="hc-spacer" />
              {x.hidden && <Badge tone="bad">{t('Hidden by reports', '因举报已隐藏')}</Badge>}
              <Badge>{t('{n} reports', '{n} 条举报', { n: x.reports })}</Badge>
            </div>
            <footer>
              <Button size="sm" variant="secondary" disabled={busy === x.id} onClick={() => void hide(x, false)}>{t('Dismiss reports and show it', '驳回举报并恢复显示')}</Button>
              <Button size="sm" variant="secondary" disabled={busy === x.id} onClick={() => void hide(x, true)}>{t('Keep it hidden', '保持隐藏')}</Button>
              <Button size="sm" variant="danger" disabled={busy === x.id} onClick={() => void del(x)}>{t('Delete', '删除')}</Button>
            </footer>
          </article>
        ))}<ListPager page={pg.page} total={pg.total} perPage={pg.perPage} onPage={pg.setPage} /></div>
      )}
    </section>
  );
}

// ---- copyright notices (src/copyright.ts) ---------------------------------------------------------------------------
const CR_STATUS = (): Record<string, string> => ({ received: t('Waiting for you', '待处理'), rejected: t('Rejected', '已驳回'), disabled: t('Access disabled', '已禁用访问'), countered: t('Counter-notice accepted', '已接受反通知'), court: t('Court action', '已起诉'), restored: t('Restored', '已恢复'), withdrawn: t('Withdrawn', '已撤回'), accepted: t('Forwarded', '已转交') });
const CR_ACTIONS = (): Record<string, [string, 'primary' | 'secondary' | 'ghost' | 'danger']> => ({
  disable: [t('Disable access', '禁用访问'), 'danger'], reject: [t('Reject', '驳回'), 'ghost'], withdraw: [t('Mark withdrawn', '标记为已撤回'), 'ghost'],
  court: [t('Sender filed in court', '发送方已起诉'), 'secondary'], restore: [t('Restore now', '立即恢复'), 'secondary'],
  accept_counter: [t('Accept and forward', '接受并转交'), 'primary'], reject_counter: [t('Reject', '驳回'), 'ghost'],
});
function crActions(n: any): string[] {
  if (n.kind === 'counter') return n.status === 'received' ? ['accept_counter', 'reject_counter'] : [];
  return n.status === 'received' ? ['disable', 'reject'] : n.status === 'disabled' ? ['restore', 'withdraw'] : n.status === 'countered' ? ['court', 'restore', 'withdraw'] : n.status === 'court' ? ['restore', 'withdraw'] : [];
}

function CopyrightNotices() {
  const [closed, setClosed] = useState(false), [page, setPage] = useState(1), { busy, act } = useAct();
  const [notes, setNotes] = useState<Record<string, string>>({}), [games, setGames] = useState<Record<string, string>>({});
  useEffect(() => { setPage(1); }, [closed]);
  const { data, error, loading, reload } = useData<any>(`/admin/copyright?page=${page}&per_page=${ADMIN_PAGE_SIZE}${closed ? '&status=closed' : ''}`);
  useEffect(() => { if (data && page > data.pages) setPage(data.pages); }, [data, page]);
  const decide = (n: any, action: string) => act(n.id, async () => {
    const r = await api(`/admin/copyright/${n.id}`, { body: { action, note: notes[n.id] || '', project: games[n.id] || undefined } });
    await reload();
    if (r?.repeat_infringer) alert(t('This creator now has {n} copyright strikes in 12 months. Under the repeat infringer policy, consider terminating the account.', '该创作者 12 个月内已有 {n} 次版权警告。根据重复侵权政策，请考虑终止该账户。', { n: r.strikes }));
  }, t('Done. The people concerned were emailed.', '已完成，并已邮件通知相关方。'));
  const terminate = (n: any) => act(n.id, async () => { await api(`/admin/users/${n.owner_id}`, { method: 'PATCH', body: { status: 'suspended' } }); await reload(); }, t('Account terminated: suspended and its games taken off the store.', '账户已终止：已停用，其游戏已从商店下架。'));
  return (
    <section className="ap-sec">
      <header>
        <h2>{t('Copyright notices', '版权通知')}</h2>
        <span className="hc-spacer" />
        <label className="hc-row hc-small">
          <Switch checked={closed} onChange={(e) => setClosed(e.target.checked)} />
          <span>{t('Show decided', '显示已处理')}</span>
        </label>
      </header>
      {error && !data ? <Fail error={error} retry={reload} /> : loading && !data ? <ReportListSkeleton /> : !data.notices.length ? (
        <div className="ap-panel"><p className="hc-mute">{closed ? t('No decided notices.', '没有已处理的通知。') : t('No notice or counter-notice is waiting.', '没有待处理的通知或反通知。')}</p></div>
      ) : (
        <div className="hc-col" style={{ gap: 12 }}>
          {data.notices.map((n: any) => (
            <article key={n.id} className="ap-thread">
              <div className="hc-row wrap" style={{ justifyContent: 'space-between' }}>
                <span className="hc-row wrap" style={{ gap: 8 }}>
                  <Badge tone={n.kind === 'counter' ? 'accent' : undefined}>{n.kind === 'counter' ? t('Counter-notice', '反通知') : t('Notice', '通知')}</Badge>
                  <b className="mono">{n.id}</b>
                  {n.title ? (n.game_status === 'live' ? <Link className="hc-link" to={`/g/${n.slug}`}>{n.title}</Link> : <span>{n.title}</span>) : <span className="hc-mute">{t('No game matched', '未匹配到游戏')}</span>}
                  {n.game_status && <StatusBadge status={n.game_status} />}
                  <Badge tone={n.status === 'received' ? 'accent' : undefined}>{CR_STATUS()[n.status] || n.status}</Badge>
                </span>
                <span className="hc-small">{dateTime(n.created_at)}</span>
              </div>
              {n.owner_email && <div className="hc-row wrap hc-small" style={{ gap: 8 }}>
                <span>{t('Creator: {name} · {email}', '创作者：{name} · {email}', { name: n.owner_name, email: n.owner_email })}</span>
                <Badge tone={n.strikes >= 3 ? 'bad' : undefined}>{t('{n} strikes in 12 months', '12 个月内 {n} 次警告', { n: n.strikes })}</Badge>
                {n.owner_status !== 'active' && <Badge tone="bad">{n.owner_status}</Badge>}
                {n.strikes >= 3 && n.owner_status === 'active' && <Button size="sm" variant="danger" disabled={busy === n.id} onClick={() => { if (confirm(t('Terminate {name} as a repeat infringer? The account is suspended and its games leave the store.', '要将 {name} 作为重复侵权者终止账户吗？账户将被停用，其游戏将从商店下架。', { name: n.owner_name }))) void terminate(n); }}>{t('Terminate account', '终止账户')}</Button>}
              </div>}
              <div className="reply hc-small" style={{ whiteSpace: 'pre-wrap' }} lang="en">
                <div><b>{n.name}</b>{n.organization ? ` (${n.organization})` : ''} · {n.email} · {n.phone}</div>
                <div>{n.address}</div>
                {n.work && <div><b>Work:</b> {n.work}</div>}
                <div><b>{n.kind === 'counter' ? 'Material removed' : 'Material'}:</b> {n.material}</div>
                {n.explanation && <div><b>Also:</b> {n.explanation}</div>}
                <div><b>Signed:</b> {n.signature} · <b>Statements:</b> {Object.keys(n.statements || {}).join(', ')}</div>
                {n.notice_id && <div><b>Answers:</b> {n.notice_id}</div>}
                {n.restore_after && <div><b>Restores on:</b> {dateTime(n.restore_after)}</div>}
                {n.note && <div><b>Note:</b> {n.note}</div>}
              </div>
              <details className="hc-small"><summary>{t('History ({n})', '处理记录（{n}）', { n: n.history.length })}</summary>
                {n.history.map((h: any, i: number) => <div key={i}>{dateTime(h.created_at)} · <b>{h.action}</b> · {h.actor} · {h.detail}</div>)}
              </details>
              {crActions(n).length > 0 && <footer>
                {n.kind === 'notice' && n.status === 'received' && !n.project_id && <Input style={{ maxWidth: 200 }} placeholder={t('Game address', '游戏地址')} value={games[n.id] || ''} onChange={(e) => setGames((o) => ({ ...o, [n.id]: e.target.value }))} />}
                <Input style={{ maxWidth: 320 }} placeholder={t('Note to the people concerned (optional)', '给相关方的说明（可选）')} value={notes[n.id] || ''} onChange={(e) => setNotes((o) => ({ ...o, [n.id]: e.target.value }))} />
                {crActions(n).map((a) => <Button key={a} size="sm" variant={CR_ACTIONS()[a][1]} disabled={busy === n.id} onClick={() => void decide(n, a)}>{CR_ACTIONS()[a][0]}</Button>)}
              </footer>}
            </article>
          ))}
          <ListPager page={page} total={data.total} perPage={data.per_page || ADMIN_PAGE_SIZE} onPage={setPage} />
        </div>
      )}
    </section>
  );
}

/** Reports: copyright notices, and what players reported (games, players, event entries, clips and levels), with the
 *  uploads the checks flagged before publishing. */
function Reports() {
  return <Sections base="/reports" views={[
    { key: 'copyright', label: t('Copyright', '版权'), queues: ['copyright'], body: () => <CopyrightNotices /> },
    { key: 'games', label: t('Games', '游戏'), queues: ['game_reports'], body: () => <GameReports /> },
    { key: 'players', label: t('Players', '玩家'), queues: ['players'], body: () => <PlayerReports /> },
    { key: 'events', label: t('Events', '活动'), queues: ['jam_reports'], body: () => <AdminJamReportsSection /> },
    { key: 'content', label: t('Clips and levels', '片段与关卡'), body: () => <ContentReports /> },
    { key: 'flagged', label: t('Flagged uploads', '被标记的上传'), body: () => <FlaggedUploads /> },
  ]} />;
}

function PlayerReports() {
  const [closed, setClosed] = useState(false), [page, setPage] = useState(1), { busy, act } = useAct();
  useEffect(() => { setPage(1); }, [closed]);
  const { data, error, loading, reload } = useData<any>(`/admin/social-reports?page=${page}&per_page=${ADMIN_PAGE_SIZE}${closed ? '&status=closed' : ''}`);
  useEffect(() => { if (data && page > data.pages) setPage(data.pages); }, [data, page]);
  const set = (r: any, status: string) => act(String(r.id), async () => { await api(`/admin/social-reports/${r.id}`, { body: { status } }); await reload(); }, t('Updated.', '已更新。'));
  const suspend = (r: any) => act(String(r.id), async () => { await api(`/admin/users/${r.target.id}`, { method: 'PATCH', body: { status: 'suspended' } }); await api(`/admin/social-reports/${r.id}`, { body: { status: 'actioned' } }); await reload(); }, t('Player suspended.', '已停用该玩家。'));

  return (
    <div className="ap-flow">
      <section className="ap-sec">
        <header>
          <h2>{t('Reported players', '被举报的玩家')}</h2>
          <span className="hc-spacer" />
          <label className="hc-row hc-small">
            <Switch checked={closed} onChange={(e) => setClosed(e.target.checked)} />
            <span>{t('Show closed reports', '显示已处理的举报')}</span>
          </label>
        </header>
        {error && !data ? <Fail error={error} retry={reload} /> : loading && !data ? <PlayerReportsSkeleton /> : !data.reports.length ? (
          <div className="ap-panel"><p className="hc-mute">{closed ? t('No closed reports.', '没有已处理的举报。') : t('No open reports.', '没有待处理的举报。')}</p></div>
        ) : (
          <div className="hc-col" style={{ gap: 12 }}>
            {data.reports.map((r: any) => (
              <article key={r.id} className="ap-thread">
                <div className="hc-row wrap" style={{ justifyContent: 'space-between' }}>
                  <span className="hc-row wrap" style={{ gap: 8 }}>
                    <b>{r.target.name}</b>
                    <span className="hc-small">{r.target.email}</span>
                    {r.target.status !== 'active' && <Badge tone="bad">{r.target.status}</Badge>}
                    {r.target.reports > 1 && <Badge tone="accent">{t('{n} reports', '{n} 次举报', { n: r.target.reports })}</Badge>}
                    {r.status === 'open' && <AiHint ai={r.ai} />}
                  </span>
                  <span className="hc-small">{dateTime(r.created_at)}</span>
                </div>
                <div className="hc-row wrap" style={{ gap: 8 }}>
                  <Badge>{REASONS()[r.reason] || r.reason}</Badge>
                  <span className="hc-small">{t('by {name}', '举报人：{name}', { name: r.reporter.name })} · {r.reporter.email}</span>
                </div>
                {r.detail && <p style={{ whiteSpace: 'pre-wrap' }}>{r.detail}</p>}
                {r.messages.length > 0 && <div className="reply">{r.messages.map((m: any, i: number) => <div key={i} className="hc-small"><b>{m.from === r.target.id ? r.target.name : r.reporter.name}:</b> {m.body} <span className="hc-mute">{ago(m.at)}</span></div>)}</div>}
                <footer>
                  {r.status === 'open' ? (
                    <>
                      <Button size="sm" variant="ghost" disabled={busy === String(r.id)} onClick={() => void set(r, 'dismissed')}>{t('Dismiss', '驳回')}</Button>
                      <Button size="sm" variant="secondary" disabled={busy === String(r.id)} onClick={() => void set(r, 'actioned')}>{t('Mark handled', '标记为已处理')}</Button>
                      {r.target.status === 'active' && <Button size="sm" variant="danger" disabled={busy === String(r.id)} onClick={() => { if (confirm(t('Suspend {name}? They are signed out everywhere.', '要停用 {name} 吗？对方将在所有设备上退出登录。', { name: r.target.name }))) void suspend(r); }}>{t('Suspend player', '停用该玩家')}</Button>}
                    </>
                  ) : (
                    <>
                      <StatusBadge status={r.status} />
                      <Button size="sm" variant="ghost" disabled={busy === String(r.id)} onClick={() => void set(r, 'open')}>{t('Reopen', '重新打开')}</Button>
                    </>
                  )}
                </footer>
              </article>
            ))}
            <ListPager page={page} total={data.total} perPage={data.per_page || ADMIN_PAGE_SIZE} onPage={setPage} />
          </div>
        )}
      </section>
    </div>
  );
}

// ---- helpdesk: support requests (src/support.ts) and the AI layer (src/ai.ts) --------------------------------------
// The AI orders the queue and offers a draft or a translation; the admin reads, edits and sends every answer.
const pct = (p: number | null | undefined) => p == null ? '—' : `${Math.round(p * 100)}%`;
const SUPPORT_CAT = (): Record<string, string> => ({
  purchase: t('Purchase or refund', '购买或退款'), account: t('Account or sign-in', '账户或登录'), security: t('Security or fraud', '安全或欺诈'),
  game_problem: t('Game does not work', '游戏故障'), creator_money: t('Creator earnings', '创作者收益'), creator_publishing: t('Creator publishing', '创作者发布'),
  report_abuse: t('Report', '举报'), other: t('Other', '其他'),
});
const SEVERITY = (): Record<string, string> => ({ none: t('nothing wrong', '无问题'), low: t('minor', '轻微'), high: t('serious', '严重'), critical: t('critical', '紧急') });
/** The AI's hint on a report: how likely it breaks the rules, and how serious. A hint only. */
function AiHint({ ai }: { ai?: { risk: number; severity: string } | null }) {
  if (!ai) return null;
  const tone = ai.severity === 'critical' ? 'bad' : ai.severity === 'high' ? 'warn' : 'neutral';
  return <Badge dot={false} tone={tone as any}>{t('AI hint: {p} likely, {s}', 'AI 提示：违规可能 {p}，{s}', { p: pct(ai.risk), s: SEVERITY()[ai.severity] || ai.severity })}</Badge>;
}
const SUPPORT_STATUS = (): [string, string][] => [['waiting', t('Waiting', '待回复')], ['answered', t('Answered', '已回复')], ['closed', t('Closed', '已关闭')], ['all', t('All', '全部')]];

function HelpdeskTicket({ id, onChanged }: { id: string; onChanged: () => void }) {
  // keyed by id by its caller, and the stale check below too: an answer typed for one request never goes to another
  const { data, error, stale, reload } = useData<{ ticket: any }>(`/admin/support/${id}`);
  const { user } = useApp();
  const [text, setText] = useState(''), [busy, setBusy] = useState<string | null>(null), [err, setErr] = useState<string | null>(null);
  const [tr8, setTr8] = useState<Record<string, string>>({});
  useEffect(() => { setText(''); setTr8({}); setErr(null); }, [id]);
  const tk = stale || data?.ticket?.id !== id ? null : data?.ticket;
  const run = async (k: string, f: () => Promise<void>) => { setBusy(k); setErr(null); try { await f(); } catch (e) { setErr((e as Error).message); } finally { setBusy(null); } };
  const draft = () => run('draft', async () => { const r = await api<{ draft: string }>(`/admin/support/${id}/draft`, { method: 'POST' }); setText(r.draft); });
  const translate = () => run('tr', async () => {
    const r = await api<{ translations: { id: string; text: string | null }[] }>(`/admin/support/${id}/translate`, { body: { target: (user as any)?.lang === 'zh' ? 'zh' : 'en' } });
    setTr8(Object.fromEntries(r.translations.filter((x) => x.text).map((x) => [x.id, x.text!])));
  });
  const reply = (close: boolean) => run(close ? 'close-reply' : 'reply', async () => { await api(`/admin/support/${id}/reply`, { body: { body: text, close } }); setText(''); await reload(); onChanged(); });
  const status = (s: 'open' | 'closed') => run(s, async () => { await api(`/admin/support/${id}/status`, { body: { status: s } }); await reload(); onChanged(); });
  if (error && !data) return <Fail error={error} retry={reload} />;
  if (!tk) return <div className="ap-panel"><SkLines lines={6} /></div>;
  return (
    <div className="ap-panel hc-col" style={{ gap: 12 }}>
      <div className="hc-row wrap" style={{ gap: 8 }}>
        <b style={{ fontSize: 'var(--fs-lg)' }}>{tk.subject}</b>
        <Badge dot={false}>{tk.site === 'creator' ? t('Creator', '创作者') : t('Player', '玩家')}</Badge>
        {tk.source !== 'form' && <Badge dot={false} tone="info">{t('From the assistant', '由助手转来')}</Badge>}
        <Badge dot={false}>{tk.lang}</Badge>
      </div>
      <div className="hc-small">{tk.user?.name} · {tk.user?.email} · {dateTime(tk.created_at)}</div>
      {tk.ai && (
        <div className="surface-sub" style={{ padding: '8px 12px', borderRadius: 12 }}>
          <span className="hc-small"><b>{t('AI hint', 'AI 提示')}</b>: {SUPPORT_CAT()[tk.ai.category] || tk.ai.category} · {t('urgency {p}', '紧急度 {p}', { p: pct(tk.ai.urgency) })} · {t('needs a staff decision {p}', '需人工决定 {p}', { p: pct(tk.ai.human) })} <span className="hc-mute">({tk.ai.model})</span></span>
        </div>
      )}
      {tk.context?.messages?.length > 0 && (
        <details className="surface-sub" style={{ padding: '8px 12px', borderRadius: 12 }}>
          <summary className="hc-small" style={{ cursor: 'pointer' }}>{t('The assistant conversation it came from ({n} messages)', '转来前与助手的对话（{n} 条）', { n: tk.context.messages.length })}</summary>
          <div className="hc-col" style={{ gap: 6, marginTop: 8 }}>{tk.context.messages.map((m: any, i: number) => <div key={i} className="hc-small" style={{ whiteSpace: 'pre-wrap' }}><b>{m.role === 'user' ? t('Person', '用户') : t('Assistant', '助手')}:</b> {m.text}</div>)}</div>
        </details>
      )}
      <div className="hc-col" style={{ gap: 8 }}>
        {tk.messages.map((m: any) => (
          <div key={m.id} className="surface-sub" style={{ padding: '10px 12px', borderRadius: 12, background: m.author === 'support' ? 'rgb(var(--accent-rgb) / .08)' : undefined }}>
            <div className="hc-small hc-mute">{m.author === 'support' ? t('Support', '客服') : tk.user?.name} · {ago(m.created_at)}</div>
            <div style={{ whiteSpace: 'pre-wrap' }}>{m.body}</div>
            {tr8[m.id] && <div className="hc-small" style={{ whiteSpace: 'pre-wrap', marginTop: 6 }}><b>{t('Translation', '译文')}:</b> {tr8[m.id]}</div>}
          </div>
        ))}
      </div>
      <textarea className="input hc-textarea" rows={6} value={text} maxLength={4000} onChange={(e) => setText(e.target.value)} placeholder={t('Your answer. It is emailed to the person and shown on their Help and support page.', '你的回复。会通过邮件发给用户，并显示在其“帮助与客服”页面。')} />
      {err && <Notice tone="bad">{err}</Notice>}
      <div className="hc-row wrap" style={{ gap: 8 }}>
        <Button size="sm" variant="primary" disabled={!!busy || text.trim().length < 2} loading={busy === 'reply'} onClick={() => void reply(false)}>{t('Send answer', '发送回复')}</Button>
        <Button size="sm" variant="secondary" disabled={!!busy || text.trim().length < 2} loading={busy === 'close-reply'} onClick={() => void reply(true)}>{t('Send and close', '发送并关闭')}</Button>
        <Button size="sm" variant="ghost" disabled={!!busy} loading={busy === 'draft'} onClick={() => void draft()}>{t('Draft with AI', 'AI 起草')}</Button>
        <Button size="sm" variant="ghost" disabled={!!busy} loading={busy === 'tr'} onClick={() => void translate()}>{t('Translate', '翻译')}</Button>
        <span className="hc-spacer" />
        {tk.status === 'closed'
          ? <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => void status('open')}>{t('Reopen', '重新打开')}</Button>
          : <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => void status('closed')}>{t('Close without answer', '直接关闭')}</Button>}
      </div>
      <p className="hc-small hc-mute">{t('AI drafts are suggestions: check every fact, and never promise a refund or an account change you have not made.', 'AI 草稿仅供参考：请核对每个事实，不要承诺尚未执行的退款或账户变更。')}</p>
    </div>
  );
}

function AiUsage() {
  const { data, error, reload } = useData<any>('/admin/ai-usage?days=7');
  if (error && !data) return <Fail error={error} retry={reload} />;
  if (!data) return <SkTable />;
  const cost = (m: number) => `$${(Number(m || 0) / 1e6).toFixed(4)}`;
  const total = data.rows.reduce((a: number, r: any) => a + Number(r.cost_micro || 0), 0);
  return (
    <section className="ap-sec">
      <header><h2>{t('AI usage, last 7 days', 'AI 用量（近 7 天）')}</h2><span className="hc-spacer" /><span className="hc-small">{t('Total {c}', '合计 {c}', { c: cost(total) })}</span></header>
      <Table dense className="adm-ai-usage">
        <thead><tr><th>{t('Task', '任务')}</th><th>{t('Models, in order', '模型（按顺序）')}</th><th className="n">{t('Calls', '调用')}</th><th className="n">{t('Failed', '失败')}</th><th className="n">{t('Fallbacks', '回退')}</th><th className="n">{t('Avg time', '平均耗时')}</th><th className="n">{t('Cost', '成本')}</th></tr></thead>
        <tbody>{data.tasks.map((task: any) => {
          const rows = data.rows.filter((r: any) => r.task === task.id), calls = rows.reduce((a: number, r: any) => a + Number(r.calls), 0);
          const ok = rows.reduce((a: number, r: any) => a + Number(r.ok), 0), fb = rows.reduce((a: number, r: any) => a + Number(r.fallbacks), 0);
          const ms = calls ? Math.round(rows.reduce((a: number, r: any) => a + Number(r.avg_ms) * Number(r.calls), 0) / calls) : 0;
          return (
            <tr key={task.id}>
              <td><b>{getLang().startsWith('zh') && task.about_zh ? task.about_zh : task.about}</b><div className="hc-small hc-mute">{task.id}</div></td>
              <td className="hc-small">
                <div className="adm-model-chain">
                  {task.models.map((m: string, idx: number) => (
                    <span key={m + idx} className="adm-model-step">
                      {idx > 0 && <span className="hc-mute" aria-hidden="true">→</span>}
                      <span className="adm-model-chip hc-code" title={m}>{m.split('/').pop() || m}</span>
                    </span>
                  ))}
                  {task.overridden && <Badge dot={false} tone="info">{t('set in Settings', '已在设置中修改')}</Badge>}
                </div>
              </td>
              <td className="n">{num(calls)}</td><td className="n">{num(calls - ok)}</td><td className="n">{num(fb)}</td><td className="n">{calls ? `${ms} ms` : '—'}</td><td className="n">{cost(rows.reduce((a: number, r: any) => a + Number(r.cost_micro || 0), 0))}</td>
            </tr>
          );
        })}</tbody>
      </Table>
      <p className="hc-small hc-mute">{t('Change the models of a use under Settings, AI. The assistants are logged in the AI Gateway, not here. Costs are estimated from the tokens each call reported and the published price per model.', '可在“参数设置 → AI”中修改每项使用的模型。两个助手的调用记录在 AI Gateway 中，不在此表。成本根据每次调用返回的 token 数和各模型公布的单价估算。')}</p>
    </section>
  );
}

/** Helpdesk: the support requests, and what the AI layer that sorts and drafts them costs. */
function Helpdesk() {
  return <Sections base="/helpdesk" pick={(q) => (q.get('ticket') ? 'requests' : null)} views={[
    { key: 'requests', label: t('Requests', '请求'), queues: ['support'], body: () => <SupportRequests /> },
    { key: 'ai', label: t('AI usage', 'AI 用量'), body: () => <AiUsage /> },
  ]} />;
}

function SupportRequests() {
  const [status, setStatus] = useState('waiting'), [page, setPage] = useState(1);
  const [open, setOpen] = useState<string | null>(() => new URLSearchParams(location.search).get('ticket'));
  useEffect(() => { setPage(1); }, [status]);
  const { data, error, loading, reload } = useData<any>(`/admin/support?status=${status}&page=${page}&per_page=${ADMIN_PAGE_SIZE}`);
  return (
    <div className="ap-flow">
      <section className="ap-sec">
        <header>
          <h2>{t('Support requests', '客服请求')}</h2>
          {data && <Badge dot={false} tone={data.waiting ? 'accent' : 'neutral'}>{t('{n} waiting', '{n} 条待回复', { n: data.waiting })}</Badge>}
          <span className="hc-spacer" />
          <Segmented options={SUPPORT_STATUS() as [string, string][]} value={status} onChange={setStatus} />
        </header>
        {error && !data ? <Fail error={error} retry={reload} /> : loading && !data ? <SkTable /> : (
          <div className="ap-split" style={{ alignItems: 'start' }}>
            <div className="hc-col" style={{ gap: 6 }}>
              {!data.tickets.length ? <div className="ap-panel"><p className="hc-mute">{t('No requests here.', '这里没有请求。')}</p></div> : data.tickets.map((x: any) => (
                <button key={x.id} type="button" className="ap-panel" onClick={() => setOpen(x.id)} style={{ textAlign: 'left', cursor: 'pointer', background: open === x.id ? 'rgb(var(--accent-rgb) / .1)' : undefined, border: 0, font: 'inherit', color: 'inherit', display: 'grid', gap: 4 }}>
                  <span className="hc-row wrap" style={{ gap: 6 }}>
                    <b>{x.subject}</b>
                    {x.ai_urgency != null && x.ai_urgency >= 0.7 && <Badge dot={false} tone="bad">{t('urgent', '紧急')}</Badge>}
                    {x.ai_human != null && x.ai_human >= 0.7 && <Badge dot={false} tone="warn">{t('needs a decision', '需人工决定')}</Badge>}
                    {x.source !== 'form' && <Badge dot={false} tone="info">{t('assistant', '助手')}</Badge>}
                  </span>
                  <span className="hc-small hc-mute">{x.name} · {x.ai_category ? SUPPORT_CAT()[x.ai_category] || x.ai_category : t('not sorted yet', '尚未分类')} · {ago(x.updated_at)}</span>
                </button>
              ))}
              <ListPager page={page} total={data.total} perPage={data.per_page || ADMIN_PAGE_SIZE} onPage={setPage} />
            </div>
            {open ? <HelpdeskTicket key={open} id={open} onChanged={reload} /> : <div className="ap-panel"><p className="hc-mute">{t('Pick a request to read and answer it.', '选择一条请求查看并回复。')}</p></div>}
          </div>
        )}
      </section>
    </div>
  );
}

/** A creator's Didit identity checks (src/identity.ts): the outcome, why one waits for review, the review itself, and
 *  allowing an extra attempt when the creator hit the 30-day self-service cap. */
function IdentityChecks({ userId, onChanged }: { userId: string; onChanged: () => void }) {
  const { data, reload } = useData<{ checks: any[] }>(`/admin/payouts/profiles/${userId}/identity`);
  const { busy, act } = useAct();
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [retryNote, setRetryNote] = useState('');
  const list = data?.checks || [];
  const tone = (s: string) => s === 'approved' ? 'good' : s === 'declined' ? 'bad' : s === 'review' ? 'warn' : undefined;
  const grantRetry = () => act('retry' + userId, async () => {
    await api(`/admin/payouts/profiles/${userId}/identity/retry`, { body: { note: retryNote } });
    setRetryNote('');
    onChanged();
  }, t('Allowed one extra identity check attempt.', '已额外允许一次身份核验。'));
  return (
    <div className="hc-col" style={{ gap: 6 }}>
      {!list.length ? <p className="hc-small hc-mute">{t('Didit identity checks: none started yet.', 'Didit 身份核验：尚未开始。')}</p> : list.map((c) => <div key={c.session_id} className="hc-row wrap" style={{ gap: 8 }}>
        <Badge tone={tone(c.status) as any}>Didit · {c.status}</Badge>
        <span className="hc-small hc-mute">{dateTime(c.created_at)}{c.doc_country ? ` · ${c.doc_country}` : ''}{c.doc_type ? ` · ${c.doc_type}` : ''}{c.transliterated_doc_name ? ` · ${c.transliterated_doc_name}` : ''}{c.name_match === 0 ? ' · ' + t('name differs', '姓名不一致') : ''}{c.duplicate_of ? ' · ' + t('also on {u}', '另一账号 {u}', { u: c.duplicate_of }) : ''}{c.environment === 'sandbox' ? ' · sandbox' : ''}</span>
        {c.reason && <span className="hc-small">{c.reason}</span>}
        <span className="hc-small hc-mute" title={c.session_id}>{String(c.session_id).slice(0, 8)}</span>
        <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => act('r' + c.session_id, async () => { await api(`/admin/payouts/profiles/${userId}/identity/${c.session_id}/refresh`, { body: {} }); await reload(); onChanged(); })}>{t('Read again', '重新读取')}</Button>
        {c.status === 'review' && <>
          <Input value={notes[c.session_id] || ''} onChange={(e) => setNotes({ ...notes, [c.session_id]: e.target.value })} placeholder={t('Review note', '审核备注')} />
          <Button size="sm" variant="primary" disabled={!!busy || !(notes[c.session_id] || '').trim()} onClick={() => act('a' + c.session_id, async () => { await api(`/admin/payouts/profiles/${userId}/identity/${c.session_id}/decide`, { body: { approve: true, note: notes[c.session_id] || '' } }); setNotes({ ...notes, [c.session_id]: '' }); await reload(); onChanged(); }, t('Identity approved.', '已通过身份核验。'))}>{t('Approve', '通过')}</Button>
          <Button size="sm" disabled={!!busy || !(notes[c.session_id] || '').trim()} onClick={() => act('d' + c.session_id, async () => { await api(`/admin/payouts/profiles/${userId}/identity/${c.session_id}/decide`, { body: { approve: false, note: notes[c.session_id] || '' } }); setNotes({ ...notes, [c.session_id]: '' }); await reload(); onChanged(); }, t('Identity check declined.', '已拒绝身份核验。'))}>{t('Decline', '拒绝')}</Button>
        </>}
      </div>)}
      {list.length >= 5 && (
        <div className="hc-row wrap" style={{ gap: 8 }}>
          <Input value={retryNote} onChange={(e) => setRetryNote(e.target.value)} placeholder={t('Why another attempt is allowed', '允许额外核验的原因')} />
          <Button size="sm" variant="ghost" disabled={!!busy || !retryNote.trim()} onClick={grantRetry}>{t('Allow another attempt', '允许再核验一次')}</Button>
        </div>
      )}
    </div>
  );
}

// ---- Official Jams, Prizes, Judging, Freeze & Awards Management (src/jam-prizes.ts, src/routes/admin.ts) -----------

const toLocalInput = (ms: number) => {
  const d = new Date(ms - new Date(ms).getTimezoneOffset() * 60000);
  return d.toISOString().slice(0, 16);
};
const fromLocalInput = (s: string) => new Date(s).getTime();

const RESULTS_STATUS_TONE: Record<string, 'good' | 'warn' | 'info' | undefined> = {
  open: undefined,
  auditing: 'warn',
  jury_review: 'info',
  frozen: 'good',
};

function AdminJamSettings() {
  const { refresh } = useApp(), { busy, act } = useAct();
  const { data, error, reload } = useData<{ values: Record<string, any> }>('/admin/settings');
  const [promos, setPromos] = useState(false);
  const [cash, setCash] = useState(false);
  const [days, setDays] = useState('');
  const [min, setMin] = useState('');
  const [tax, setTax] = useState('unset');
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    if (!data?.values) return;
    setPromos(!!data.values.jam_commercial_promos_enabled);
    setCash(!!data.values.jam_cash_prizes_enabled);
    setDays(String(data.values.jam_prize_claim_days ?? ''));
    setMin(((Number(data.values.jam_cash_prize_min_cents) || 0) / 100).toFixed(2));
    setTax(String(data.values.jam_prize_withholding || 'unset'));
    setDirty(false);
  }, [data]);

  const save = () => act('jam-settings', async () => {
    const daysNum = parseAdminNumber(days);
    if (daysNum === null) throw new Error(`${t('Days a winner has to claim', '获奖者领奖天数')}: ${t('enter a number', '请输入数字')}`);
    const minNum = parseAdminNumber(min);
    if (minNum === null) throw new Error(`${t('Smallest cash prize', '单笔现金奖金下限')}: ${t('enter a number', '请输入数字')}`);
    await api('/admin/settings', {
      method: 'PUT',
      body: {
        jam_commercial_promos_enabled: promos,
        jam_cash_prizes_enabled: cash,
        jam_prize_claim_days: Math.round(daysNum),
        jam_cash_prize_min_cents: Math.round(minNum * 100),
        jam_prize_withholding: tax,
      },
    });
    await reload();
    await refresh();
  }, t('Jam prize settings saved.', '活动奖品设置已保存。'));

  if (error && !data) return <Fail error={error} retry={reload} />;
  if (!data) return <ReportListSkeleton />;

  return (
    <section className="ap-panel hc-col" style={{ gap: 14 }}>
      <header>
        <h3>{t('Official jam prizes', '官方活动奖品')}</h3>
        <span className="hc-spacer" />
        <Badge tone={cash ? 'good' : 'neutral'} dot={false}>{(cash ? t('Phase 2 cash ON', 'Phase 2 现金已开启') : t('Phase 2 cash OFF', 'Phase 2 现金关闭')).replace(/^(?:Phase|Fase)\s+(?:2|1B)\s+/i, '').replace(/^cash\b/i, 'Cash prizes').replace(/^[a-z]/, (c) => c.toUpperCase())}</Badge>
        <Badge tone={promos ? 'good' : 'neutral'} dot={false}>{(promos ? t('Phase 1B promos ON', 'Phase 1B 商业凭证已开启') : t('Phase 1B promos OFF', 'Phase 1B 商业凭证关闭')).replace(/^(?:Phase|Fase)\s+(?:2|1B)\s+/i, '').replace(/^[a-z]/, (c) => c.toUpperCase())}</Badge>
      </header>
      <div className="hc-col" style={{ gap: 10 }}>
        <label className="hc-row hc-small" style={{ gap: 10 }}>
          <Switch checked={promos} onChange={(e) => { setPromos(e.target.checked); setDirty(true); }} />
          <span>{t('Allow activating official jam commercial promos (commission discounts and platform-funded sales subsidies; also requires GBP prices confirmed)', '允许激活官方创作节商业加速凭证（限时抽成减免与平台出资销售补贴；同时需已确认 GBP 价格）')}</span>
        </label>
        <label className="hc-row hc-small" style={{ gap: 10 }}>
          <Switch checked={cash} onChange={(e) => { setCash(e.target.checked); setDirty(true); }} />
          <span>{t('Enable official jam cash prizes, paid by an admin from the business account (keep off until the legal and tax sign-offs are complete)', '启用官方活动现金奖金，由管理员从企业账户手动付款（法务与税务确认前请保持关闭）')}</span>
        </label>
        <Field label={t('Days a winner has to claim', '获奖者领奖天数')} hint={t('Reminders go out 7 and 2 days before the end.', '截止前 7 天和 2 天自动提醒。')}>
          <Input mono inputMode="numeric" value={days} onChange={(e) => { setDays(e.target.value); setDirty(true); }} />
        </Field>
        <Field label={t('Smallest cash prize', '单笔现金奖金下限')}>
          <Input mono inputMode="decimal" value={min} onChange={(e) => { setMin(e.target.value); setDirty(true); }} />
        </Field>
        <Field label={t('Tax on prizes to winners outside the US', '付给美国以外获奖者的奖金预扣税')} hint={t('Ask your tax adviser. It depends on how the company itself is taxed. Until it is set, winners who gave a W-8BEN cannot be paid.', '请先问税务顾问，取决于公司本身的报税身份。选定之前，提交 W-8BEN 的获奖者无法付款。')}>
          <Select value={tax} onChange={(e) => { setTax(e.target.value); setDirty(true); }}>
            <option value="unset">{t('Not decided yet', '尚未确定')}</option>
            <option value="us_source">{t('US income: keep back 30% or the treaty rate', '属美国来源：预扣 30% 或协定税率')}</option>
            <option value="not_us_source">{t('Not US income: keep back nothing', '不属美国来源：不预扣')}</option>
          </Select>
        </Field>
      </div>
      <div className="hc-row">
        <Button size="sm" variant="primary" disabled={!dirty || busy === 'jam-settings'} loading={busy === 'jam-settings'} onClick={() => void save()}>
          {t('Save prize settings', '保存奖品设置')}
        </Button>
      </div>
    </section>
  );
}

function AdminCreateJamForm({ onCreated, onCancel }: { onCreated: (id: string) => void; onCancel: () => void }) {
  const { busy, act } = useAct();
  const day = 86400000, start = Math.ceil(Date.now() / 3600000) * 3600000 + day;
  const [f, setF] = useState({
    kind: 'jam' as 'jam' | 'festival',
    title: '',
    theme: '',
    description: '',
    criteria: 'Fun\nOriginality\nPresentation\nTheme',
    starts: toLocalInput(start),
    ends: toLocalInput(start + 7 * day),
    voting: toLocalInput(start + 14 * day),
    new_only: true,
    allow_free_entry: true,
    judging_mode: 'jury' as 'community' | 'hybrid' | 'jury' | 'telemetry',
    audit_hours: '48',
    min_play_seconds: '120',
    official_rules_url: '',
  });
  const submit = () => act('create-jam', async () => {
    const criteria = f.criteria.split('\n').map((s) => s.trim()).filter(Boolean);
    const r = await api<{ ok: boolean; id: string }>('/admin/jams', {
      body: {
        kind: f.kind,
        title: f.title,
        theme: f.kind === 'jam' ? f.theme : undefined,
        description: f.description,
        criteria: f.kind === 'jam' ? criteria : [],
        starts_at: fromLocalInput(f.starts),
        ends_at: fromLocalInput(f.ends),
        voting_ends_at: f.kind === 'jam' ? fromLocalInput(f.voting) : undefined,
        new_only: f.new_only,
        featured: true,
        allow_free_entry: f.allow_free_entry,
        judging_mode: f.judging_mode,
        audit_hours: Math.max(0, Math.round(Number(f.audit_hours) || 0)),
        min_play_seconds: Math.max(0, Math.round(Number(f.min_play_seconds) || 0)),
        official_rules_url: f.official_rules_url.trim() || null,
      },
    });
    onCreated(r.id);
  }, t('Official event created.', '官方活动已创建。'));

  return (
    <section className="ap-panel hc-col" style={{ gap: 14 }}>
      <header>
        <h3>{t('Create official event', '创建官方活动')}</h3>
        <span className="hc-spacer" />
        <Button size="sm" variant="ghost" onClick={onCancel}>{t('Cancel', '取消')}</Button>
      </header>
      <Segmented value={f.kind} onChange={(k) => setF({ ...f, kind: k })} options={[['jam', t('Official Jam', '官方创作节')], ['festival', t('Official Festival', '官方游戏节')]]} />
      <div className="ap-split even">
        <Field label={t('Title', '标题')}><Input value={f.title} maxLength={80} onChange={(e) => setF({ ...f, title: e.target.value })} /></Field>
        {f.kind === 'jam' && <Field label={t('Theme (hidden until start)', '主题（开赛前隐藏）')}><Input value={f.theme} maxLength={80} onChange={(e) => setF({ ...f, theme: e.target.value })} /></Field>}
      </div>
      <Field label={t('Description', '活动说明')}><Textarea rows={3} maxLength={2000} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></Field>
      <div className="hc-row wrap" style={{ gap: 12 }}>
        <Field label={t('Starts', '开始时间')}><Input type="datetime-local" value={f.starts} onChange={(e) => setF({ ...f, starts: e.target.value })} /></Field>
        <Field label={f.kind === 'jam' ? t('Entries close', '投稿截止') : t('Ends', '结束时间')}><Input type="datetime-local" value={f.ends} onChange={(e) => setF({ ...f, ends: e.target.value })} /></Field>
        {f.kind === 'jam' && <Field label={t('Voting closes', '投票截止')}><Input type="datetime-local" value={f.voting} onChange={(e) => setF({ ...f, voting: e.target.value })} /></Field>}
      </div>
      <div className="ap-split even">
        <Field label={t('Judging mode', '评选模式')}>
          <Select value={f.judging_mode} onChange={(e) => setF({ ...f, judging_mode: e.target.value as any })}>
            <option value="community">{t('Community (trimmed Bayes)', '社区评选（加权截尾贝叶斯）')}</option>
            <option value="hybrid">{t('Hybrid (community + jury, non-cash)', '混合评选（社区+评审团，非现金）')}</option>
            <option value="jury">{t('Official Jury (required for cash)', '官方独立评审团（现金赛必选）')}</option>
            <option value="telemetry">{t('Telemetry (PlayClock)', '试玩活跃度（PlayClock）')}</option>
          </Select>
        </Field>
        <Field label={t('Official rules URL', '官方规则链接')}><Input value={f.official_rules_url} maxLength={500} onChange={(e) => setF({ ...f, official_rules_url: e.target.value })} placeholder="https://hearthcade.com/legal/terms" /></Field>
        <Field label={t('Audit window (hours)', '冷却审计窗（小时）')}><Input type="number" min={0} max={336} value={f.audit_hours} onChange={(e) => setF({ ...f, audit_hours: e.target.value })} /></Field>
        <Field label={t('Min PlayClock seconds to vote', '投票最低 PlayClock 时长（秒）')}><Input type="number" min={0} max={3600} value={f.min_play_seconds} onChange={(e) => setF({ ...f, min_play_seconds: e.target.value })} /></Field>
      </div>
      {f.kind === 'jam' && (
        <Field label={t('Criteria (one per line)', '评分项（每行一个）')}>
          <Textarea rows={3} value={f.criteria} onChange={(e) => setF({ ...f, criteria: e.target.value })} />
        </Field>
      )}
      <div className="hc-row wrap" style={{ gap: 18 }}>
        <label className="hc-row hc-small" style={{ gap: 8 }}>
          <Switch checked={f.allow_free_entry} onChange={(e) => setF({ ...f, allow_free_entry: e.target.checked })} />
          <span>{t('Allow free entry pass (No Purchase Necessary)', '开放免费参赛通行证（无需付费）')}</span>
        </label>
        {f.kind === 'jam' && (
          <label className="hc-row hc-small" style={{ gap: 8 }}>
            <Switch checked={f.new_only} onChange={(e) => setF({ ...f, new_only: e.target.checked })} />
            <span>{t('Only new games created after start', '仅接受开赛后创建的新作品')}</span>
          </label>
        )}
      </div>
      <div>
        <Button variant="primary" disabled={busy === 'create-jam' || !f.title.trim() || (f.kind === 'jam' && !f.theme.trim())} loading={busy === 'create-jam'} onClick={() => void submit()}>
          {t('Create official event', '创建官方活动')}
        </Button>
      </div>
    </section>
  );
}

function AdminJamDetail({ jamId, onClose, onListChanged }: { jamId: string; onClose: () => void; onListChanged: () => void }) {
  const { busy, act } = useAct();
  const { data, error, loading, reload } = useData<any>(`/admin/jams/${encodeURIComponent(jamId)}`);
  const [sub, setSub] = useState<'overview' | 'prizes' | 'judges' | 'entries' | 'awards' | 'reports'>('overview');

  // Overview edit form
  const [edit, setEdit] = useState<any>(null);
  useEffect(() => {
    if (!data?.jam) return;
    const j = data.jam;
    setEdit({
      title: j.title || '',
      theme: j.theme || '',
      description: j.description || '',
      official_rules_url: j.official_rules_url || '',
      allow_free_entry: !!j.allow_free_entry,
      judging_mode: j.judging_mode || 'community',
      audit_hours: String(j.audit_hours ?? 0),
      min_play_seconds: String(j.min_play_seconds ?? 30),
    });
  }, [data?.jam]);

  // Add Prize form
  const [pf, setPf] = useState({
    slot_key: '',
    track: 'overall',
    recipient_role: 'creator' as 'creator' | 'player',
    rank_from: '1',
    rank_to: '1',
    kind: 'badge',
    label_en: '',
    label_zh: '',
    amount_gbp: '',
    config_json: '{}',
  });

  // Add Judge form
  const [jf, setJf] = useState({ email: '', user_id: '', is_independent: true });

  // Jury Rubric score form
  const [sf, setSf] = useState<{ project_id: string; judge_id: string; scores: Record<string, string>; comment: string }>({ project_id: '', judge_id: '', scores: {}, comment: '' });

  // Jury Batch ranking form
  const [rf, setRf] = useState<{ batch_id: string; round: '1' | '2'; judge_id: string; order: string }>({ batch_id: 'r1-b1', round: '1', judge_id: '', order: '' });

  // Freeze form
  const [fz, setFz] = useState({ primary_criterion: '', jury_scale_mode: 'fixed' as 'fixed' | 'std', force: false, player_winners: '' });

  // Award action reason
  const [awardReason, setAwardReason] = useState<Record<string, string>>({});

  // Disqualify reason
  const [dqReason, setDqReason] = useState<Record<string, string>>({});

  if (error && !data) return <Fail error={error} retry={reload} />;
  if (loading && !data) return <section className="ap-panel"><SkLines lines={6} /></section>;
  if (!data?.jam) return null;

  const j = data.jam;
  const criteria: string[] = Array.isArray(j.criteria) ? j.criteria : (() => { try { return JSON.parse(j.criteria || '[]'); } catch { return []; } })();
  const prizes: any[] = data.prizes || [];
  const judges: any[] = data.judges || [];
  const entries: any[] = data.entries || [];
  const juryScores: any[] = data.jury_scores || [];
  const juryRankings: any[] = data.jury_rankings || [];
  const awards: any[] = data.awards || [];
  const reports: any[] = data.reports || [];
  const snapshot: any[] | null = data.frozen_snapshot || null;
  const hasIndependentJudge = judges.some((x) => !!x.is_independent);
  const hasCashPrize = prizes.some((p) => p.kind === 'cash_gbp');

  const saveEdit = () => edit && act('patch-jam', async () => {
    await api(`/admin/jams/${encodeURIComponent(jamId)}`, {
      method: 'PATCH',
      body: {
        title: edit.title,
        theme: j.kind === 'jam' ? edit.theme : undefined,
        description: edit.description,
        official_rules_url: edit.official_rules_url.trim() || null,
        allow_free_entry: edit.allow_free_entry,
        judging_mode: edit.judging_mode,
        audit_hours: Math.max(0, Math.round(Number(edit.audit_hours) || 0)),
        min_play_seconds: Math.max(0, Math.round(Number(edit.min_play_seconds) || 0)),
      },
    });
    await reload();
    onListChanged();
  }, t('Event settings updated.', '活动配置已更新。'));

  const addPrize = () => act('add-prize', async () => {
    let config: Record<string, unknown> = {};
    if (pf.config_json.trim()) {
      try { config = JSON.parse(pf.config_json); } catch { throw new Error(t('Config must be valid JSON.', '附加配置必须是合法的 JSON。')); }
    }
    const amountPence = pf.kind === 'cash_gbp' || pf.kind === 'commission_promo' || pf.kind === 'subsidy_pool'
      ? Math.round((Number(pf.amount_gbp) || 0) * 100)
      : 0;
    await api(`/admin/jams/${encodeURIComponent(jamId)}/prizes`, {
      body: {
        slot_key: pf.slot_key.trim(),
        track: pf.track.trim() || 'overall',
        recipient_role: pf.recipient_role,
        rank_from: Math.max(1, Math.round(Number(pf.rank_from) || 1)),
        rank_to: Math.max(1, Math.round(Number(pf.rank_to) || 1)),
        kind: pf.kind,
        label_i18n: { en: pf.label_en.trim() || pf.slot_key.trim(), ...(pf.label_zh.trim() ? { zh: pf.label_zh.trim() } : {}) },
        amount_pence: amountPence,
        config,
      },
    });
    setPf({ ...pf, slot_key: '', label_en: '', label_zh: '', amount_gbp: '' });
    await reload();
    onListChanged();
  }, t('Prize slot added.', '奖品槽位已添加。'));

  const delPrize = (prizeId: string) => act('dp:' + prizeId, async () => {
    await api(`/admin/jams/${encodeURIComponent(jamId)}/prizes/${encodeURIComponent(prizeId)}`, { method: 'DELETE' });
    await reload();
    onListChanged();
  }, t('Prize slot deleted.', '奖品槽位已删除。'));

  const addJudge = () => act('add-judge', async () => {
    await api(`/admin/jams/${encodeURIComponent(jamId)}/judges`, {
      body: {
        ...(jf.email.trim() ? { email: jf.email.trim() } : {}),
        ...(jf.user_id.trim() ? { user_id: jf.user_id.trim() } : {}),
        is_independent: jf.is_independent,
      },
    });
    setJf({ email: '', user_id: '', is_independent: true });
    await reload();
    onListChanged();
  }, t('Judge added to panel.', '已添加评委。'));

  const delJudge = (uid: string) => act('dj:' + uid, async () => {
    await api(`/admin/jams/${encodeURIComponent(jamId)}/judges/${encodeURIComponent(uid)}`, { method: 'DELETE' });
    await reload();
    onListChanged();
  }, t('Judge removed.', '已移除评委。'));

  const submitJuryScore = () => act('jury-score', async () => {
    const scores: Record<string, number> = {};
    for (const c of criteria) {
      const n = Math.round(Number(sf.scores[c]));
      if (!(n >= 1 && n <= 5)) throw new Error(t('Score every criterion from 1 to 5.', '每个评分维度须填写 1 到 5 的整数。'));
      scores[c] = n;
    }
    await api(`/admin/jams/${encodeURIComponent(jamId)}/jury-scores`, {
      body: {
        project_id: sf.project_id,
        ...(sf.judge_id ? { judge_id: sf.judge_id } : {}),
        scores,
        ...(sf.comment.trim() ? { comment: sf.comment.trim() } : {}),
      },
    });
    setSf({ ...sf, comment: '' });
    await reload();
  }, t('Jury rubric score saved.', '评委维度评分已保存。'));

  const submitJuryRanking = () => act('jury-rank', async () => {
    const order = rf.order.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
    if (order.length < 2) throw new Error(t('Enter at least 2 project IDs in rank order.', '请按名次顺序至少输入 2 个项目 ID。'));
    await api(`/admin/jams/${encodeURIComponent(jamId)}/jury-rankings`, {
      body: {
        batch_id: rf.batch_id.trim(),
        round: Number(rf.round) === 2 ? 2 : 1,
        ...(rf.judge_id ? { judge_id: rf.judge_id } : {}),
        order,
      },
    });
    setRf({ ...rf, order: '' });
    await reload();
  }, t('Jury batch ranking saved.', '评委批次排序已保存。'));

  const toggleDisqualify = (projectId: string, disqualified: boolean) => act('dq:' + projectId, async () => {
    await api(`/admin/jams/${encodeURIComponent(jamId)}/entries/${encodeURIComponent(projectId)}/disqualify`, {
      body: { disqualified, reason: dqReason[projectId] || '' },
    });
    await reload();
  }, disqualified ? t('Entry disqualified.', '已取消该作品参赛资格。') : t('Entry reinstated.', '已恢复该作品参赛资格。'));

  const freezeResults = () => act('freeze', async () => {
    let playerWinners: unknown = undefined;
    if (fz.player_winners.trim()) {
      try { playerWinners = JSON.parse(fz.player_winners); } catch { throw new Error(t('player_winners must be valid JSON.', 'player_winners 必须是合法 JSON。')); }
    }
    await api(`/admin/jams/${encodeURIComponent(jamId)}/freeze`, {
      body: {
        ...(fz.primary_criterion ? { primary_criterion: fz.primary_criterion } : {}),
        jury_scale_mode: fz.jury_scale_mode,
        force: fz.force,
        ...(playerWinners !== undefined ? { player_winners: playerWinners } : {}),
      },
    });
    await reload();
    onListChanged();
  }, t('Results frozen and awards queued.', '榜单已冻结，奖项已生成并排队发放。'));

  const actAward = (awardId: string, action: 'hold' | 'revoke' | 'reinstate') => act('aw:' + awardId + action, async () => {
    await api(`/admin/jam-awards/${encodeURIComponent(awardId)}/action`, {
      body: { action, reason: awardReason[awardId] || '' },
    });
    await reload();
  }, action === 'hold' ? t('Award placed on hold.', '奖项已暂缓。') : action === 'revoke' ? t('Award revoked.', '奖项已撤销。') : t('Award reinstated.', '奖项已恢复。'));

  return (
    <section className="ap-panel hc-col" style={{ gap: 16 }}>
      <header>
        <div className="hc-row wrap" style={{ gap: 8 }}>
          <h3>{j.title}</h3>
          {!!j.featured && <Badge tone="accent" dot={false}>{t('Official', '官方')}</Badge>}
          <Badge tone={RESULTS_STATUS_TONE[j.results_status || 'open']} dot={false}>{j.results_status || 'open'}</Badge>
          <a className="hc-link hc-small" href={siteUrl('play', `/jams/${encodeURIComponent(j.slug)}`)} target="_blank" rel="noreferrer">{t('Open public page', '打开公开页')}</a>
        </div>
        <span className="hc-spacer" />
        <Button size="sm" variant="ghost" onClick={onClose}>{t('Close', '关闭')}</Button>
      </header>

      <Segmented
        wrap
        value={sub}
        onChange={setSub}
        options={[
          ['overview', t('Overview', '配置')],
          ['prizes', t('Prizes ({n})', '奖品（{n}）', { n: prizes.length })],
          ['judges', t('Judges ({n})', '评审团（{n}）', { n: judges.length })],
          ['entries', t('Entries & freeze ({n})', '作品与冻结（{n}）', { n: entries.length })],
          ['awards', t('Awards ({n})', '发奖（{n}）', { n: awards.length })],
          ['reports', t('Reports ({n})', '举报（{n}）', { n: reports.length })],
        ]}
      />

      {sub === 'overview' && edit && (
        <div className="hc-col" style={{ gap: 12 }}>
          <div className="ap-split even">
            <Field label={t('Title', '标题')}><Input value={edit.title} maxLength={80} onChange={(e) => setEdit({ ...edit, title: e.target.value })} /></Field>
            {j.kind === 'jam' && <Field label={t('Theme', '主题')}><Input value={edit.theme} maxLength={80} onChange={(e) => setEdit({ ...edit, theme: e.target.value })} /></Field>}
          </div>
          <Field label={t('Description', '说明')}><Textarea rows={3} value={edit.description} onChange={(e) => setEdit({ ...edit, description: e.target.value })} /></Field>
          <div className="ap-split even">
            <Field label={t('Judging mode', '评选模式')}>
              <Select value={edit.judging_mode} onChange={(e) => setEdit({ ...edit, judging_mode: e.target.value })}>
                <option value="community">community</option>
                <option value="hybrid">hybrid</option>
                <option value="jury">jury</option>
                <option value="telemetry">telemetry</option>
              </Select>
            </Field>
            <Field label={t('Official rules URL', '官方规则链接')}><Input value={edit.official_rules_url} onChange={(e) => setEdit({ ...edit, official_rules_url: e.target.value })} /></Field>
            <Field label={t('Audit window (hours)', '冷却审计窗（小时）')}><Input type="number" min={0} max={336} value={edit.audit_hours} onChange={(e) => setEdit({ ...edit, audit_hours: e.target.value })} /></Field>
            <Field label={t('Min PlayClock seconds', '最低游玩时长（秒）')}><Input type="number" min={0} max={3600} value={edit.min_play_seconds} onChange={(e) => setEdit({ ...edit, min_play_seconds: e.target.value })} /></Field>
          </div>
          <label className="hc-row hc-small" style={{ gap: 8 }}>
            <Switch checked={edit.allow_free_entry} onChange={(e) => setEdit({ ...edit, allow_free_entry: e.target.checked })} />
            <span>{t('Allow free entry pass', '开放免费参赛通行证')}</span>
          </label>
          <div>
            <Button size="sm" variant="primary" disabled={busy === 'patch-jam'} loading={busy === 'patch-jam'} onClick={() => void saveEdit()}>{t('Save changes', '保存修改')}</Button>
          </div>
        </div>
      )}

      {sub === 'prizes' && (
        <div className="hc-col" style={{ gap: 14 }}>
          {prizes.length > 0 ? (
            <Table dense>
              <thead><tr><th>{t('Slot', '槽位')}</th><th>{t('Track', '赛道')}</th><th>{t('Ranks', '名次')}</th><th>{t('Role', '对象')}</th><th>{t('Kind', '类型')}</th><th className="n">{t('Amount', '金额')}</th><th /></tr></thead>
              <tbody>{prizes.map((p) => (
                <tr key={p.id}>
                  <td><b>{localizedLabel(p.label || p.slot_key, p.label_i18n)}</b><div className="hc-code hc-small">{p.slot_key}</div></td>
                  <td>{trackLabel(p.track)}</td>
                  <td>{rankRangeLabel(p.rank_from, p.rank_to)}</td>
                  <td><Badge dot={false}>{p.recipient_role}</Badge></td>
                  <td>{prizeKindLabel(p.kind)}</td>
                  <td className="n">{p.amount_pence > 0 ? gbp(p.amount_pence) : '—'}</td>
                  <td className="n"><Button size="sm" variant="danger" disabled={busy === 'dp:' + p.id} onClick={() => void delPrize(p.id)}>{t('Delete', '删除')}</Button></td>
                </tr>
              ))}</tbody>
            </Table>
          ) : <p className="hc-mute hc-small">{t('No prize slots configured yet.', '尚未配置奖品槽位。')}</p>}

          <div className="surface-sub hc-col" style={{ gap: 12, padding: 14, borderRadius: 'var(--r-ctrl, 12px)' }}>
            <b>{t('Add prize slot', '新增奖品槽位')}</b>
            <div className="ap-split even">
              <Field label={t('Slot key', '槽位键名')}><Input value={pf.slot_key} onChange={(e) => setPf({ ...pf, slot_key: e.target.value })} placeholder="grand_1st" /></Field>
              <Field label={t('Track', '赛道')}><Input value={pf.track} onChange={(e) => setPf({ ...pf, track: e.target.value })} placeholder="overall / players_choice / best_open_impl / criterion:Fun" /></Field>
              <Field label={t('Kind', '奖品类型')}>
                <Select value={pf.kind} onChange={(e) => setPf({ ...pf, kind: e.target.value })}>
                  {PRIZE_KINDS.map((k) => <option key={k} value={k}>{k} · {prizeKindLabel(k)}</option>)}
                </Select>
              </Field>
              <Field label={t('Recipient role', '获奖对象')}>
                <Select value={pf.recipient_role} onChange={(e) => setPf({ ...pf, recipient_role: e.target.value as 'creator' | 'player' })}>
                  <option value="creator">{t('Creator (project owner)', '创作者（项目所有者）')}</option>
                  <option value="player">{t('Player (13+)', '玩家（13+）')}</option>
                </Select>
              </Field>
              <Field label={t('Rank from', '起始名次')}><Input type="number" min={1} value={pf.rank_from} onChange={(e) => setPf({ ...pf, rank_from: e.target.value })} /></Field>
              <Field label={t('Rank to', '截止名次')}><Input type="number" min={1} value={pf.rank_to} onChange={(e) => setPf({ ...pf, rank_to: e.target.value })} /></Field>
              <Field label={t('Label (English)', '奖项名称（英文）')}><Input value={pf.label_en} onChange={(e) => setPf({ ...pf, label_en: e.target.value })} placeholder="Grand Prize Winner" /></Field>
              <Field label={t('Label (Chinese)', '奖项名称（中文）')}><Input value={pf.label_zh} onChange={(e) => setPf({ ...pf, label_zh: e.target.value })} placeholder="旗舰大奖冠军" /></Field>
            </div>
            {(pf.kind === 'cash_gbp' || pf.kind === 'commission_promo' || pf.kind === 'subsidy_pool') && (
              <Field
                label={pf.kind === 'cash_gbp' ? t('Cash amount in GBP (minimum £150)', '现金金额（GBP，最低 £150）') : t('Cap in GBP', '补贴/减免上限（GBP）')}
                hint={pf.kind === 'cash_gbp' ? t('Cash prizes need jury mode and at least the smallest prize set in Settings. Each cash winner needs complete scores from at least 2 judges, at least 1 of them independent.', '现金奖金需官方评审团模式，且不低于设置里的单笔下限。每个现金奖获奖作品需至少 2 名评委评完全部标准，其中至少 1 名为独立外部评委。') : undefined}
              >
                <Input type="number" step="0.01" min={pf.kind === 'cash_gbp' ? 150 : 0} value={pf.amount_gbp} onChange={(e) => setPf({ ...pf, amount_gbp: e.target.value })} placeholder={pf.kind === 'cash_gbp' ? '250.00' : '500.00'} />
              </Field>
            )}
            <Field label={t('Config JSON (optional)', '附加配置 JSON（选填）')} hint={t('e.g. {"duration_days":90,"commission_bps":500} or {"storage_mb":500}', '例如 {"duration_days":90,"commission_bps":500} 或 {"storage_mb":500}')}>
              <Input mono value={pf.config_json} onChange={(e) => setPf({ ...pf, config_json: e.target.value })} />
            </Field>
            <div>
              <Button size="sm" variant="primary" disabled={busy === 'add-prize' || !pf.slot_key.trim()} loading={busy === 'add-prize'} onClick={() => void addPrize()}>
                {t('Add prize slot', '添加奖品槽位')}
              </Button>
            </div>
          </div>
        </div>
      )}

      {sub === 'judges' && (
        <div className="hc-col" style={{ gap: 16 }}>
          {hasCashPrize && !hasIndependentJudge && (
            <Notice tone="warn" title={t('Independent judge required (UK ASA Rule 8.26)', '缺少独立外部评委（英国 ASA Rule 8.26）')}>
              {t('This event includes cash prizes. Add at least one independent judge (not affiliated with Horylo LLC) before freezing results. Each cash winner needs complete scores on every criterion from at least 2 judges, at least 1 of them independent.', '本活动包含现金大奖。冻结结果前请至少添加一名独立外部评委。每个现金奖获奖作品需至少 2 名评委评完全部标准，其中至少 1 名为独立外部评委。')}
            </Notice>
          )}
          {judges.length > 0 ? (
            <Table dense>
              <thead><tr><th>{t('Judge', '评委')}</th><th>{t('Independent', '独立外部评委')}</th><th>{t('Added', '添加时间')}</th><th /></tr></thead>
              <tbody>{judges.map((g) => (
                <tr key={g.user_id}>
                  <td><b>{g.name || g.user_id}</b><div className="hc-small hc-mute">{g.email || g.user_id}</div></td>
                  <td>{g.is_independent ? <Badge tone="good" dot={false}>{t('Independent', '独立评委')}</Badge> : <Badge dot={false}>{t('Internal', '内部评委')}</Badge>}</td>
                  <td className="hc-small hc-mute">{dateTime(g.added_at)}</td>
                  <td className="n"><Button size="sm" variant="danger" disabled={busy === 'dj:' + g.user_id} onClick={() => void delJudge(g.user_id)}>{t('Remove', '移除')}</Button></td>
                </tr>
              ))}</tbody>
            </Table>
          ) : <p className="hc-mute hc-small">{t('No judges assigned yet.', '尚未添加评审团成员。')}</p>}

          <div className="surface-sub hc-col" style={{ gap: 10, padding: 14, borderRadius: 'var(--r-ctrl, 12px)' }}>
            <b>{t('Add judge to roster', '添加评委')}</b>
            <div className="ap-split even">
              <Field label={t('User email', '用户邮箱')}><Input value={jf.email} onChange={(e) => setJf({ ...jf, email: e.target.value })} placeholder="judge@example.com" /></Field>
              <Field label={t('Or user ID', '或用户 ID')}><Input value={jf.user_id} onChange={(e) => setJf({ ...jf, user_id: e.target.value })} placeholder="u_..." /></Field>
            </div>
            <label className="hc-row hc-small" style={{ gap: 8 }}>
              <Switch checked={jf.is_independent} onChange={(e) => setJf({ ...jf, is_independent: e.target.checked })} />
              <span>{t('Independent external judge (UK ASA CAP Code Rule 8.26)', '独立外部评委（满足英国 ASA Rule 8.26）')}</span>
            </label>
            <div>
              <Button size="sm" variant="primary" disabled={busy === 'add-judge' || (!jf.email.trim() && !jf.user_id.trim())} loading={busy === 'add-judge'} onClick={() => void addJudge()}>{t('Add judge', '添加评委')}</Button>
            </div>
          </div>

          <div className="ap-split even">
            <div className="surface-sub hc-col" style={{ gap: 10, padding: 14, borderRadius: 'var(--r-ctrl, 12px)' }}>
              <b>{t('Submit jury rubric score (Olympic trimmed mean)', '录入评审团维度评分（奥林匹克截尾）')}</b>
              <Field label={t('Entry', '参赛作品')}>
                <Select value={sf.project_id} onChange={(e) => setSf({ ...sf, project_id: e.target.value })}>
                  <option value="">{t('Choose entry…', '选择参赛作品…')}</option>
                  {entries.filter((e) => !e.disqualified_at).map((e) => <option key={e.project_id} value={e.project_id}>{e.title} ({e.project_id})</option>)}
                </Select>
              </Field>
              {judges.length > 0 && (
                <Field label={t('Judge (optional; defaults to you)', '评委（可选，默认当前管理员）')}>
                  <Select value={sf.judge_id} onChange={(e) => setSf({ ...sf, judge_id: e.target.value })}>
                    <option value="">{t('Current admin', '当前管理员')}</option>
                    {judges.map((g) => <option key={g.user_id} value={g.user_id}>{g.name || g.email || g.user_id}</option>)}
                  </Select>
                </Field>
              )}
              {criteria.map((c) => (
                <Field key={c} label={`${c} (1–5)`}>
                  <Input type="number" min={1} max={5} value={sf.scores[c] || ''} onChange={(e) => setSf({ ...sf, scores: { ...sf.scores, [c]: e.target.value } })} />
                </Field>
              ))}
              <Field label={t('Judge note (optional)', '评审备注（选填）')}><Input value={sf.comment} onChange={(e) => setSf({ ...sf, comment: e.target.value })} /></Field>
              <div>
                <Button size="sm" variant="primary" disabled={busy === 'jury-score' || !sf.project_id} loading={busy === 'jury-score'} onClick={() => void submitJuryScore()}>{t('Save rubric score', '保存维度评分')}</Button>
              </div>
              {juryScores.length > 0 && (
                <p className="hc-small hc-mute">{t('{n} rubric scores recorded.', '已录入 {n} 条维度评分记录。', { n: juryScores.length })}</p>
              )}
            </div>

            <div className="surface-sub hc-col" style={{ gap: 10, padding: 14, borderRadius: 'var(--r-ctrl, 12px)' }}>
              <b>{t('Submit jury batch ranking (Plackett-Luce)', '录入评审团批次排序（Plackett-Luce）')}</b>
              <div className="ap-split even">
                <Field label={t('Batch ID', '批次 ID')}><Input value={rf.batch_id} onChange={(e) => setRf({ ...rf, batch_id: e.target.value })} placeholder="r1-b1" /></Field>
                <Field label={t('Round', '轮次')}>
                  <Select value={rf.round} onChange={(e) => setRf({ ...rf, round: e.target.value as '1' | '2' })}>
                    <option value="1">{t('Round 1 (qualifying)', '第 1 轮（分组初筛）')}</option>
                    <option value="2">{t('Round 2 (finalists)', '第 2 轮（决赛排位）')}</option>
                  </Select>
                </Field>
              </div>
              {judges.length > 0 && (
                <Field label={t('Judge (optional)', '评委（可选）')}>
                  <Select value={rf.judge_id} onChange={(e) => setRf({ ...rf, judge_id: e.target.value })}>
                    <option value="">{t('Current admin', '当前管理员')}</option>
                    {judges.map((g) => <option key={g.user_id} value={g.user_id}>{g.name || g.email || g.user_id}</option>)}
                  </Select>
                </Field>
              )}
              <Field label={t('Project IDs in rank order (1st first, comma or newline separated)', '按名次排序的项目 ID（第 1 名在前，逗号或换行分隔）')}>
                <Textarea rows={3} value={rf.order} onChange={(e) => setRf({ ...rf, order: e.target.value })} placeholder="proj_1, proj_2, proj_3" />
              </Field>
              <div>
                <Button size="sm" variant="primary" disabled={busy === 'jury-rank' || !rf.batch_id.trim()} loading={busy === 'jury-rank'} onClick={() => void submitJuryRanking()}>{t('Save batch ranking', '保存批次排序')}</Button>
              </div>
              {juryRankings.length > 0 && (
                <p className="hc-small hc-mute">{t('{n} ranking positions recorded.', '已录入 {n} 条批次排序记录。', { n: juryRankings.length })}</p>
              )}
            </div>
          </div>
        </div>
      )}

      {sub === 'entries' && (
        <div className="hc-col" style={{ gap: 16 }}>
          {entries.length > 0 ? (
            <Table dense stickyEnd>
              <thead><tr><th>{t('Entry', '参赛作品')}</th><th>{t('Owner', '所有者')}</th><th className="n">{t('Version', '锁定版本')}</th><th className="n">{t('Voters', '投票者')}</th><th>{t('Status', '状态')}</th><th /></tr></thead>
              <tbody>{entries.map((e) => (
                <tr key={e.project_id}>
                  <td><b>{e.title || e.project_id}</b><div className="hc-code hc-small">{e.project_id}</div></td>
                  <td className="hc-small">{e.author || e.user_id}</td>
                  <td className="n hc-code">{e.locked_version ? `v${e.locked_version}` : '—'}</td>
                  <td className="n">{num(e.voters || 0)}</td>
                  <td>{e.disqualified_at ? <Badge tone="bad" dot={false}>{t('Disqualified', '已取消资格')}</Badge> : <Badge tone="good" dot={false}>{t('Active', '正常')}</Badge>}{e.disqualified_reason && <div className="hc-small hc-mute">{e.disqualified_reason}</div>}</td>
                  <td className="n">
                    <div className="hc-row" style={{ gap: 6, justifyContent: 'flex-end' }}>
                      {!e.disqualified_at && <Input style={{ maxWidth: 160 }} value={dqReason[e.project_id] || ''} onChange={(ev) => setDqReason((x) => ({ ...x, [e.project_id]: ev.target.value }))} placeholder={t('Reason', '原因')} />}
                      <Button size="sm" variant={e.disqualified_at ? 'secondary' : 'danger'} disabled={busy === 'dq:' + e.project_id} onClick={() => void toggleDisqualify(e.project_id, !e.disqualified_at)}>
                        {e.disqualified_at ? t('Reinstate', '恢复资格') : t('Disqualify', '取消资格')}
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}</tbody>
            </Table>
          ) : <p className="hc-mute hc-small">{t('No entries in this event yet.', '本活动暂无参赛作品。')}</p>}

          <div className="surface-sub hc-col" style={{ gap: 12, padding: 14, borderRadius: 'var(--r-ctrl, 12px)' }}>
            <div className="hc-row wrap" style={{ justifyContent: 'space-between', gap: 8 }}>
              <b>{t('Freeze final results & generate awards', '冻结最终榜单并生成奖项')}</b>
              <Badge tone={RESULTS_STATUS_TONE[j.results_status || 'open']} dot={false}>{j.results_status || 'open'}</Badge>
            </div>
            {j.results_status === 'frozen' ? (
              <Notice tone="good">{t('Results were frozen on {date}. Snapshot is immutable.', '榜单已于 {date} 冻结，快照不可篡改。', { date: dateTime(j.results_frozen_at) })}</Notice>
            ) : (
              <>
                <div className="ap-split even">
                  <Field label={t('Primary tiebreak criterion', '首席破平局维度')}>
                    <Select value={fz.primary_criterion} onChange={(e) => setFz({ ...fz, primary_criterion: e.target.value })}>
                      <option value="">{t('First criterion (default)', '默认首个维度')}</option>
                      {criteria.map((c) => <option key={c} value={c}>{c}</option>)}
                    </Select>
                  </Field>
                  <Field label={t('Jury Plackett-Luce scale mode', 'Plackett-Luce 归一化尺度')}>
                    <Select value={fz.jury_scale_mode} onChange={(e) => setFz({ ...fz, jury_scale_mode: e.target.value as 'fixed' | 'std' })}>
                      <option value="fixed">fixed (s = 1.0)</option>
                      <option value="std">std (sample std dev)</option>
                    </Select>
                  </Field>
                </div>
                <Field label={t('Player winners JSON (optional, e.g. {"best_voter":["u_1"]})', '玩家奖项名单 JSON（选填，例如 {"best_voter":["u_1"]}）')}>
                  <Input mono value={fz.player_winners} onChange={(e) => setFz({ ...fz, player_winners: e.target.value })} placeholder='{}' />
                </Field>
                <label className="hc-row hc-small" style={{ gap: 8 }}>
                  <Switch checked={fz.force} onChange={(e) => setFz({ ...fz, force: e.target.checked })} />
                  <span>{t('Force freeze even before audit window completes', '忽略审计冷却期强制冻结')}</span>
                </label>
                <div>
                  <Button variant="primary" disabled={busy === 'freeze'} loading={busy === 'freeze'} onClick={() => { if (confirm(t('Freeze final results for "{title}" and instantiate all awards? This snapshot cannot be modified later.', '确认冻结《{title}》的最终榜单并生成所有奖项？冻结后的快照不可篡改。', { title: j.title }))) void freezeResults(); }}>
                    {t('Freeze results & issue awards', '冻结榜单并生成奖项')}
                  </Button>
                </div>
              </>
            )}
          </div>

          {snapshot && snapshot.length > 0 && (
            <div className="hc-col" style={{ gap: 8 }}>
              <b>{t('Immutable frozen snapshot', '不可变冻结快照')}</b>
              <Table dense>
                <thead><tr><th>{t('Rank', '名次')}</th><th>{t('Game', '作品')}</th><th className="n">{t('Valid voters', '有效票')}</th><th className="n">{t('Community', '社区分')}</th><th className="n">{t('Jury', '评审分')}</th><th className="n">{t('Final', '总分')}</th></tr></thead>
                <tbody>{snapshot.map((s) => (
                  <tr key={s.project_id}>
                    <td>{s.rank != null ? `#${s.rank}` : '—'}</td>
                    <td><b>{s.title || s.project_id}</b> <span className="hc-small hc-mute">{s.author}</span></td>
                    <td className="n">{s.valid_voters}</td>
                    <td className="n">{s.community_bayes != null ? Number(s.community_bayes).toFixed(2) : '—'}</td>
                    <td className="n">{s.jury_score != null ? Number(s.jury_score).toFixed(2) : '—'}</td>
                    <td className="n"><b>{s.final_score != null ? Number(s.final_score).toFixed(2) : '—'}</b></td>
                  </tr>
                ))}</tbody>
              </Table>
            </div>
          )}
        </div>
      )}

      {sub === 'awards' && (
        <div className="hc-col" style={{ gap: 12 }}>
          {awards.length > 0 ? (
            <Table dense stickyEnd>
              <thead><tr><th>{t('Award', '奖项')}</th><th>{t('Recipient', '获奖人')}</th><th>{t('Status', '状态')}</th><th className="n">{t('Amount', '金额')}</th><th /></tr></thead>
              <tbody>{awards.map((a) => {
                const [stLabel, stTone] = awardStatusLabel(a.status);
                return (
                  <tr key={a.id}>
                    <td><b>{localizedLabel(a.label || a.slot_key || a.kind, a.label_i18n)}</b><div className="hc-small hc-mute">{prizeKindLabel(a.kind)}{a.rank != null ? ` · #${a.rank}` : ''}</div></td>
                    <td className="hc-small">{a.recipient_name || a.recipient_email || a.user_id}{a.project_title ? <div className="hc-mute">{a.project_title}</div> : null}</td>
                    <td><Badge tone={stTone} dot={false}>{stLabel}</Badge>{a.revoked_reason && <div className="hc-small hc-mute">{a.revoked_reason}</div>}</td>
                    <td className="n">{a.amount_pence > 0 ? gbp(a.amount_pence) : '—'}</td>
                    <td className="n">
                      <div className="hc-row" style={{ gap: 6, justifyContent: 'flex-end' }}>
                        <Input style={{ maxWidth: 140 }} value={awardReason[a.id] || ''} onChange={(e) => setAwardReason((x) => ({ ...x, [a.id]: e.target.value }))} placeholder={t('Reason', '原因')} />
                        {a.status === 'fulfilled' && a.kind === 'cash_gbp' && <Button size="sm" disabled={busy === 'aw:' + a.id + 'hold'} onClick={() => void actAward(a.id, 'hold')}>{t('Hold', '冻结')}</Button>}
                        {a.status !== 'revoked' && <Button size="sm" variant="danger" disabled={busy === 'aw:' + a.id + 'revoke'} onClick={() => void actAward(a.id, 'revoke')}>{t('Revoke', '撤销')}</Button>}
                        {(a.status === 'held' || a.status === 'revoked') && <Button size="sm" variant="primary" disabled={busy === 'aw:' + a.id + 'reinstate'} onClick={() => void actAward(a.id, 'reinstate')}>{t('Reinstate', '恢复')}</Button>}
                      </div>
                    </td>
                  </tr>
                );
              })}</tbody>
            </Table>
          ) : <p className="hc-mute hc-small">{t('No awards instantiated yet.', '尚未生成任何奖项实例。')}</p>}
        </div>
      )}

      {sub === 'reports' && (
        <div className="hc-col" style={{ gap: 10 }}>
          {reports.length > 0 ? reports.map((r) => (
            <div key={r.id} className="surface-sub hc-col" style={{ gap: 6, padding: 12, borderRadius: 'var(--r-ctrl, 12px)' }}>
              <div className="hc-row wrap" style={{ justifyContent: 'space-between', gap: 8 }}>
                <span className="hc-row wrap" style={{ gap: 6 }}>
                  <Badge tone="bad" dot={false}>{r.reason}</Badge>
                  <StatusBadge status={r.status || 'open'} />
                </span>
                <span className="hc-small hc-mute">{dateTime(r.created_at)}</span>
              </div>
              {r.detail && <p className="hc-small" style={{ whiteSpace: 'pre-wrap' }}>{r.detail}</p>}
            </div>
          )) : <p className="hc-mute hc-small">{t('No reports filed against this event.', '该活动暂无举报记录。')}</p>}
        </div>
      )}
    </section>
  );
}

function AdminJamAwardsInspector() {
  const { busy, act } = useAct();
  const [status, setStatus] = useState('');
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const { data, error, loading, reload } = useData<{ awards: any[] }>(`/admin/jam-awards${status ? `?status=${encodeURIComponent(status)}` : ''}`);

  const actAward = (id: string, action: 'hold' | 'revoke' | 'reinstate') => act('gaw:' + id + action, async () => {
    await api(`/admin/jam-awards/${encodeURIComponent(id)}/action`, { body: { action, reason: reasons[id] || '' } });
    await reload();
  }, action === 'hold' ? t('Award placed on hold.', '奖项已暂缓。') : action === 'revoke' ? t('Award revoked.', '奖项已撤销。') : t('Award reinstated.', '奖项已恢复。'));

  return (
    <section className="ap-sec">
      <header>
        <h2>{t('Jam awards inspector', '活动发奖总览')}</h2>
        <span className="hc-spacer" />
        <Select style={{ width: 'auto' }} value={status} onChange={(e) => setStatus(e.target.value)} aria-label={t('Filter by status', '按状态筛选')}>
          <option value="">{t('All statuses', '全部状态')}</option>
          {['pending', 'awaiting_claim', 'checking', 'held', 'fulfilled', 'fallback_fulfilled', 'expired', 'revoked'].map((s) => <option key={s} value={s}>{s}</option>)}
        </Select>
      </header>
      {error && !data ? <Fail error={error} retry={reload} /> : loading && !data ? <TableSk h={HEADS.pay} /> : !(data?.awards || []).length ? (
        <div className="ap-panel"><p className="hc-mute">{t('No jam awards match.', '暂无符合条件的活动奖项。')}</p></div>
      ) : (
        <Table dense stickyEnd>
          <thead><tr><th>{t('Event / Award', '活动 / 奖项')}</th><th>{t('Recipient', '获奖人')}</th><th>{t('Status', '状态')}</th><th className="n">{t('Amount', '金额')}</th><th>{t('Updated', '更新时间')}</th><th /></tr></thead>
          <tbody>{data!.awards.map((a) => {
            const [stLabel, stTone] = awardStatusLabel(a.status);
            return (
              <tr key={a.id}>
                <td><b>{a.jam_title || a.jam_id}</b><div className="hc-small hc-mute">{prizeKindLabel(a.kind)}{a.rank != null ? ` · #${a.rank}` : ''}</div></td>
                <td className="hc-small">{a.recipient_name || a.recipient_email || a.user_id}{a.project_title ? <div className="hc-mute">{a.project_title}</div> : null}</td>
                <td><Badge tone={stTone} dot={false}>{stLabel}</Badge></td>
                <td className="n">{a.amount_pence > 0 ? gbp(a.amount_pence) : '—'}</td>
                <td className="hc-small hc-mute">{dateTime(a.updated_at)}</td>
                <td className="n">
                  <div className="hc-row" style={{ gap: 6, justifyContent: 'flex-end' }}>
                    <Input style={{ maxWidth: 140 }} value={reasons[a.id] || ''} onChange={(e) => setReasons((x) => ({ ...x, [a.id]: e.target.value }))} placeholder={t('Reason', '原因')} />
                    {a.status === 'fulfilled' && a.kind === 'cash_gbp' && <Button size="sm" disabled={busy === 'gaw:' + a.id + 'hold'} onClick={() => void actAward(a.id, 'hold')}>{t('Hold', '冻结')}</Button>}
                    {a.status !== 'revoked' && <Button size="sm" variant="danger" disabled={busy === 'gaw:' + a.id + 'revoke'} onClick={() => void actAward(a.id, 'revoke')}>{t('Revoke', '撤销')}</Button>}
                    {(a.status === 'held' || a.status === 'revoked') && <Button size="sm" variant="primary" disabled={busy === 'gaw:' + a.id + 'reinstate'} onClick={() => void actAward(a.id, 'reinstate')}>{t('Reinstate', '恢复')}</Button>}
                  </div>
                </td>
              </tr>
            );
          })}</tbody>
        </Table>
      )}
    </section>
  );
}

function AdminJamReportsSection() {
  const { data, error, loading, reload } = useData<{ reports: any[] }>('/admin/jam-reports');
  const { busy, act } = useAct();
  const set = (r: any, status: string) => act(r.id, async () => { await api(`/admin/social-reports/${r.id}`, { body: { status } }); await reload(); }, t('Updated.', '已更新。'));
  const list = data?.reports || [], open = list.filter((r) => (r.status || 'open') === 'open').length;
  return (
    <section className="ap-sec">
      <header>
        <h2>{t('Reported events', '被举报的活动')}</h2>
        <span className="hc-spacer" />
        {open > 0 && <Badge tone="warn" dot={false}>{t('{n} waiting', '{n} 条待处理', { n: open })}</Badge>}
      </header>
      {error && !data ? <Fail error={error} retry={reload} /> : loading && !data ? <ReportListSkeleton /> : !list.length ? (
        <div className="ap-panel"><p className="hc-mute">{t('No reported events.', '暂无被举报的活动。')}</p></div>
      ) : (
        <div className="hc-col" style={{ gap: 10 }}>
          {list.map((r) => (
            <article key={r.id} className="ap-thread">
              <div className="hc-row wrap" style={{ justifyContent: 'space-between', gap: 8 }}>
                <span className="hc-row wrap" style={{ gap: 8 }}>
                  <Badge tone="bad" dot={false}>{r.reason}</Badge>
                  <b>{r.context?.jam_title || r.context?.jam_slug || r.id}</b>
                  {r.context?.jam_slug && <a className="hc-link hc-small" href={siteUrl('play', `/jams/${encodeURIComponent(r.context.jam_slug)}`)} target="_blank" rel="noreferrer">{t('Open event', '打开活动')}</a>}
                  <StatusBadge status={r.status || 'open'} />
                </span>
                <span className="hc-small hc-mute">{dateTime(r.created_at)}</span>
              </div>
              {r.detail && <p className="hc-small" style={{ whiteSpace: 'pre-wrap' }}>{r.detail}</p>}
              <footer>
                {(r.status || 'open') === 'open' ? <>
                  <Button size="sm" variant="ghost" disabled={busy === r.id} onClick={() => void set(r, 'dismissed')}>{t('Dismiss', '驳回')}</Button>
                  <Button size="sm" variant="secondary" disabled={busy === r.id} onClick={() => void set(r, 'actioned')}>{t('Mark handled', '标记为已处理')}</Button>
                </> : <Button size="sm" variant="ghost" disabled={busy === r.id} onClick={() => void set(r, 'open')}>{t('Reopen', '重新打开')}</Button>}
              </footer>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

/** Jams & prizes: the events, the awards to hand out, and the settings for hosting them. Reports about events are under
 *  Reports, Events. */
function AdminJams() {
  return <Sections base="/admin/jams" views={[
    { key: 'events', label: t('Events', '活动'), body: () => <AdminJamList /> },
    { key: 'awards', label: t('Awards', '奖项'), body: () => <AdminJamAwardsInspector /> },
    { key: 'settings', label: t('Settings', '设置'), body: () => <AdminJamSettings /> },
  ]} />;
}

function AdminJamList() {
  const { data, error, loading, reload } = useData<{ jams: any[] }>('/admin/jams');
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  return (
    <div className="ap-flow">
      <section className="ap-sec">
        <header>
          <h2>{t('Jams & festivals', '创作节与游戏节')}</h2>
          <span className="hc-spacer" />
          <Button size="sm" variant="primary" onClick={() => setCreating((v) => !v)}>{creating ? t('Close form', '收起表单') : t('Create official event', '创建官方活动')}</Button>
        </header>

        {creating && <AdminCreateJamForm onCreated={(id) => { setCreating(false); setSelected(id); void reload(); }} onCancel={() => setCreating(false)} />}
        {selected && <AdminJamDetail key={selected} jamId={selected} onClose={() => setSelected(null)} onListChanged={() => void reload()} />}

        {error && !data ? <Fail error={error} retry={reload} /> : loading && !data ? <TableSk h={HEADS.flags} rows={4} /> : !(data?.jams || []).length ? (
          <div className="ap-panel"><p className="hc-mute">{t('No jams or festivals yet.', '暂无活动。')}</p></div>
        ) : (
          <Table dense stickyEnd>
            <thead><tr><th>{t('Event', '活动')}</th><th>{t('Kind', '类型')}</th><th>{t('Results', '榜单状态')}</th><th>{t('Dates', '时间')}</th><th className="n">{t('Entries', '作品')}</th><th /></tr></thead>
            <tbody>{data!.jams.map((j) => (
              <tr key={j.id}>
                <td>
                  <b>{j.title}</b> {j.featured ? <Badge tone="accent" dot={false}>{t('Official', '官方')}</Badge> : null}
                  <div className="hc-code hc-small">{j.slug}</div>
                </td>
                <td><Badge dot={false}>{j.kind}</Badge> <span className="hc-small hc-mute">{j.judging_mode || 'community'}</span></td>
                <td><Badge tone={RESULTS_STATUS_TONE[j.results_status || 'open']} dot={false}>{j.results_status || 'open'}</Badge></td>
                <td className="hc-small hc-mute">{date(j.starts_at)} – {date(j.voting_ends_at || j.ends_at)}</td>
                <td className="n">{num(j.entry_count ?? j.entries ?? 0)}</td>
                <td className="n">
                  <Button size="sm" variant={selected === j.id ? 'primary' : 'secondary'} onClick={() => setSelected(selected === j.id ? null : j.id)}>
                    {selected === j.id ? t('Selected', '已展开') : t('Manage', '管理')}
                  </Button>
                </td>
              </tr>
            ))}</tbody>
          </Table>
        )}
      </section>
    </div>
  );
}


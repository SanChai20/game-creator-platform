import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ago, api, ApiError, bytes, date, dateTime, Fail, Link, num, playTime, series, t, tr, usd, useAct, useApp, useData, count } from '../lib';
import { Badge, Bars, Button, Card, ChartBlock, CheckRow, Input, ListPager, PageHeader, SearchInput, Stat, StatGrid, StatusBadge, Switch, RowMenu, Select, Table, useClientPage } from '../ui';
import { Sk, Skeleton, SkBars, SkLines, SkT, SkTable, SkText } from '../ui/skeleton';
import { siteUrl } from '../site';

const MB = 1024 * 1024;

export const adminTabs = (): [string, string][] => [['overview', t('Overview', '概览')], ['settings', t('Settings', '参数设置')], ['users', t('Users', '用户')], ['games', t('Games', '游戏')], ['money', t('Money', '资金')], ['reports', t('Reports', '举报')]];
const tabs = adminTabs;

export function Admin({ tab }: { tab: string }) {
  return (
    <div className="wrap page">
      <PageHeader eyebrow={t('Admin', '管理后台')} title={tabs().find(([k]) => k === tab)?.[1] || t('Admin', '管理后台')} />
      {tab === 'overview' ? <Overview /> : tab === 'settings' ? <Settings /> : tab === 'users' ? <Users /> : tab === 'games' ? <Games /> : tab === 'money' ? <Money /> : tab === 'reports' ? <Reports /> : null}
    </div>
  );
}

// ---- outlines: each tab while it loads, in the tab's own cards with its real titles, labels and column names ----------
const HEADS = {
  flags: [[t('Game', '游戏'), t('Creator', '创作者'), t('Why', '原因'), t('When', '时间')], [3]],
  wd: [[t('Creator', '创作者'), t('Amount', '金额'), t('Method', '方式'), t('Status', '状态'), t('Requested', '申请时间'), ''], [1]],
  refunds: [[t('Game', '游戏'), t('Buyer', '买家'), t('Price', '价格'), t('Played', '已游玩'), t('Asked', '申请时间'), t('Status', '状态'), t('Books', '账目'), ''], [2]],
  sales: [[t('Game', '游戏'), t('Buyer', '买家'), t('Creator', '创作者'), t('Price', '价格'), t('Platform', '平台'), t('Creator', '创作者'), t('Status', '状态'), t('When', '时间'), ''], [3, 4, 5]],
  pay: [[t('User', '用户'), t('Amount', '金额'), t('Source', '来源'), t('When', '时间')], [1]],
} as unknown as Record<string, [string[], number[]]>;
/** Rows of a table on their way, under the table's real column names. */
const TableSk = ({ h, rows = 3 }: { h: [ReactNode[], number[]]; rows?: number }) => <Skeleton><SkTable rows={rows} head={h[0]} num={h[1]} /></Skeleton>;
const USERS_SEARCH = () => t('Search by email or name', '按邮箱或名称搜索');
const GAMES_SEARCH = () => t('Search by title, address or creator email', '按标题、地址或创作者邮箱搜索');
const SearchSk = ({ placeholder }: { placeholder: string }) => <div className="admin-tools"><SearchInput placeholder={placeholder} disabled /></div>;

const OverviewSkeleton = () => (
  <Skeleton className="stack l">
    <StatGrid>{[t('Users', '用户'), t('Games live', '在线游戏'), t('Plays, 30 days', '近 30 天游玩'), t('Platform revenue', '平台收入'), t('Game sales', '游戏销售额'), t('Skill sales', '技能销售额'), t('Owed to creators', '应付创作者')].map((l, i) => <Stat key={i} tone={i === 3 ? 'accent' : undefined} label={l} value={<SkT w={40 + (i * 17) % 40} />} sub={<SkLines lines={i === 3 ? 3 : 2} />} />)}</StatGrid>
    <div className="cols">
      <Card title={t('Last 30 days', '近 30 天')} pad><div className="stack l">{[t('Plays per day', '每日游玩次数'), t('Sign-ups per day', '每日注册'), t('Sales per day (USD)', '每日销售额（美元）')].map((l, i) => <ChartBlock key={i} label={l}><SkBars /></ChartBlock>)}</div></Card>
      <Card title={t('System', '系统状态')} pad><div>{[t('Game deployment', '游戏部署'), t('Browser verification', '浏览器验证'), t('Payments (Stripe)', '支付（Stripe）'), t('Stripe webhook', 'Stripe Webhook')].map((l, i) => <div key={i} className="check"><Sk kind="dot" className="sk-round" w={20} h={20} style={{ marginTop: 1 }} /><div><b>{l}</b><div className="mute fs-sm"><SkT w={90 + (i * 31) % 70} /></div></div></div>)}</div></Card>
    </div>
    <div className="cols">
      <Card title={t('Scheduled jobs', '定时任务')} aside={t('They run on their own; nothing here needs doing', '自动运行，无需手动操作')} pad><div>{Object.values(JOB_LABEL()).map((l, i) => <div key={i} className="check"><Sk kind="dot" className="sk-round" w={20} h={20} style={{ marginTop: 1 }} /><div><b>{l}</b><div className="mute fs-sm"><SkT w={110} /></div></div></div>)}</div></Card>
      <Card title={t('Today\'s picks', '今日推荐')} aside={t('Chosen every day from play numbers and ratings', '每天根据游玩数据与评分自动选出')} pad><SkText lines={3} /></Card>
    </div>
    <Card title={t('Flagged uploads', '被标记的上传')} aside={t('copies of other creators\' games and uploads that are not games, caught before publishing', '发布前拦截的抄袭作品与非游戏上传')}><TableSk h={HEADS.flags} /></Card>
  </Skeleton>
);

const SettingsSkeleton = () => (
  <Skeleton className="stack l" style={{ maxWidth: 900 }}>
    {[3, 3, 5, 4, 4].map((n, g) => <Card key={g} title={<SkT w={90 + (g * 37) % 70} />}>{Array.from({ length: n }, (_, k) => <div key={k} className="set-row"><div><b><SkT w={140 + (k * 37) % 120} /></b><div className="dim mono fs-xs"><SkT w={110} /></div></div><div className="row"><input className="input" disabled /></div></div>)}</Card>)}
  </Skeleton>
);

const USERS_HEAD = () => [t('User', '用户'), t('Status', '状态'), t('Games', '游戏'), t('Balance', '余额'), t('Bought', '已购'), t('Played', '游玩'), t('Joined', '注册'), t('Seen', '最近活跃'), ''];
const GAMES_HEAD = () => [t('Game', '游戏'), t('Status', '状态'), t('Price', '价格'), t('Plays', '游玩'), t('7 days', '近 7 天'), t('Time', '时长'), t('Rating', '评分'), t('Sales', '销量'), t('Fees', '平台分成'), t('Errors', '错误'), t('Storage', '存储空间'), ''];
const UsersTableSkeleton = () => <Card><Skeleton><SkTable dense sub rows={8} head={USERS_HEAD()} num={[2, 3, 4, 5]} /></Skeleton></Card>;
const GamesTableSkeleton = () => <Card><Skeleton><SkTable dense sub rows={8} head={GAMES_HEAD()} num={[2, 3, 4, 5, 6, 7, 8, 9, 10]} /></Skeleton></Card>;

function DailyChallengesSkeleton() {
  return (
    <Card title={t('Daily challenge', '每日挑战')} pad>
      <Skeleton className="stack s"><SkText lines={2} />{[0, 1, 2, 3, 4, 5, 6].map((i) => <div key={i} className="row"><Sk w={96} h={15} /><Sk w={`${30 + (i * 13) % 30}%`} h={15} /><Sk kind="slab" w={70} h={30} style={{ marginLeft: 'auto' }} /></div>)}</Skeleton>
    </Card>
  );
}

const PlayerReportsSkeleton = () => <Skeleton className="stack">{[0, 1].map((i) => <Card key={i} pad><div className="stack s"><div className="row" style={{ justifyContent: 'space-between' }}><b><SkT w={160} /></b><span className="mute fs-sm"><SkT w={110} /></span></div><div><Sk kind="tag" className="sk-badge" w={110} /></div><p><SkLines lines={2} /></p></div></Card>)}</Skeleton>;
const ReportsHead = ({ title }: { title: ReactNode }) => <h2 className="h3">{title}</h2>;
const ReportListSkeleton = () => <Skeleton><div className="card"><div className="pad"><Sk w="min(360px, 70%)" /></div></div></Skeleton>;

/** An admin tab while the app starts or the tab loads: the header and the tab's own outline. */
export function AdminSkeleton({ tab }: { tab: string }) {
  return (
    <div className="wrap page">
      <PageHeader eyebrow={t('Admin', '管理后台')} title={tabs().find(([k]) => k === tab)?.[1] || t('Admin', '管理后台')} />
      {tab === 'overview' ? <OverviewSkeleton /> : tab === 'settings' ? <SettingsSkeleton />
        : tab === 'users' ? <div className="stack l"><SearchSk placeholder={USERS_SEARCH()} /><UsersTableSkeleton /></div>
        : tab === 'games' ? <div className="stack l"><DailyChallengesSkeleton /><SearchSk placeholder={GAMES_SEARCH()} /><GamesTableSkeleton /></div>
        : tab === 'money' ? <div className="stack l">
            <Card title={t('Withdrawals', '提现')}><TableSk h={HEADS.wd} /></Card>
            <Card title={t('Refunds', '退款')}><TableSk h={HEADS.refunds} /></Card>
            <Card title={t('Game sales', '游戏销售')}><TableSk h={HEADS.sales} /></Card>
            <div className="cols"><Card title={t('Creator fee payments', '创作者费用')}><TableSk h={HEADS.pay} /></Card><Card title={t('Give a player a game', '赠送游戏')}><div className="pad stack"><p className="mute fs-sm">{GRANT_NOTE()}</p><Input type="email" disabled placeholder={t('Player email', '玩家邮箱')} /><Input mono disabled placeholder={t('Game address (the part after /g/) or project id', '游戏地址（/g/ 之后的部分）或项目 ID')} /><div><span className="btn btn-secondary" aria-disabled="true">{t('Grant access', '授予访问权限')}</span></div></div></Card></div>
          </div>
        : tab === 'reports' ? <div className="stack l">
            <section className="stack"><ReportsHead title={t('Reported games', '被举报的游戏')} /><ReportListSkeleton /></section>
            <section className="stack"><ReportsHead title={t('Reported clips and levels', '被举报的片段和关卡')} /><ReportListSkeleton /></section>
            <ReportsHead title={t('Reported players', '被举报的玩家')} />
            <div className="admin-tools row"><label className="row fs-sm"><Switch checked={false} disabled readOnly /> {t('Show closed reports', '显示已处理的举报')}</label></div>
            <PlayerReportsSkeleton />
          </div>
        : null}
    </div>
  );
}
const GRANT_NOTE = () => t('For support cases and testing. No charge is made and the creator is not credited.', '用于客服或测试场景。不产生扣款，创作者也不会获得收益。');

function FlaggedUploads() {
  const [page, setPage] = useState(1);
  const { data, error, loading, reload } = useData<any>(`/admin/flags?page=${page}&per_page=20`);
  return (
    <Card title={t('Flagged uploads', '被标记的上传')} aside={t('copies of other creators\' games and uploads that are not games, caught before publishing', '发布前拦截的抄袭作品与非游戏上传')}>
      {error && !data ? <div className="pad"><Fail error={error} retry={reload} /></div>
        : loading && !data ? <TableSk h={HEADS.flags} />
        : data?.flags?.length ? (
          <>
            <Table><thead><tr><th>{t('Game', '游戏')}</th><th>{t('Creator', '创作者')}</th><th>{t('Why', '原因')}</th><th className="n">{t('When', '时间')}</th></tr></thead>
              <tbody>{data.flags.map((f: any, i: number) => <tr key={f.id ?? i}><td><b>{f.title}</b> <span className="dim mono fs-xs">v{f.version}</span></td><td className="mono fs-sm">{f.email}</td><td className="fs-sm"><Badge tone={f.kind === 'not_game_flagged' ? 'neutral' : 'accent'} dot={false}>{f.kind === 'copy_flagged' ? t('Copy', '抄袭') : f.kind === 'player_report' ? t('Player report', '玩家举报') : t('Not a game', '非游戏')}</Badge> <span className="mute">{f.detail}</span></td><td className="n fs-sm">{ago(f.created_at)}</td></tr>)}</tbody></Table>
            <ListPager flush page={page} total={data.total} perPage={data.per_page || 20} onPage={setPage} />
          </>
        ) : <div className="pad mute">{t('Nothing flagged.', '暂无标记。')}</div>}
    </Card>
  );
}

function Overview() {
  const { data, error, loading, reload } = useData<any>('/admin/overview');
  if (error && !data) return <Fail error={error} retry={reload} />;
  if (loading && !data) return <OverviewSkeleton />;
  const h = data.health, items: [string, boolean, string][] = [
    [t('Game deployment', '游戏部署'), h.deploy, h.deploy ? `${t('driver', '驱动')}: ${h.driver}` : t('CF_API_TOKEN and CF_ACCOUNT_ID are not set', '未设置 CF_API_TOKEN 与 CF_ACCOUNT_ID')],
    [t('Browser verification', '浏览器验证'), h.browser, h.browser ? t('ready', '就绪') : t('no browser binding', '缺少浏览器绑定')],
    [t('Payments (Stripe)', '支付（Stripe）'), h.payments, h.payments ? t('ready', '就绪') : t('STRIPE_SECRET_KEY is not set: the creator fee, game sales and Stripe payouts are off', '未设置 STRIPE_SECRET_KEY：创作者费用、游戏销售与 Stripe 提现均不可用')],
    [t('Stripe webhook', 'Stripe Webhook'), h.webhook, h.webhook ? t('ready', '就绪') : t('STRIPE_WEBHOOK_SECRET is not set: refunds and delayed payments will not sync', '未设置 STRIPE_WEBHOOK_SECRET：退款与延迟到账的支付无法同步')],
  ];
  return (
    <div className="stack l">
      <StatGrid>
        <Stat label={t('Users', '用户')} value={num(data.users.n)} sub={<>+{num(data.users.new30 || 0)} {t('in 30 days', '近 30 天')} · {num(data.users.creators || 0)} {t('creators', '位创作者')}</>} />
        <Stat label={t('Games live', '在线游戏')} value={num(data.games.live || 0)} sub={<>{num(data.games.paid || 0)} {t('paid', '款付费')} · {num(data.games.draft || 0)} {t('drafts', '款草稿')} · {num(data.games.offline || 0)} {t('offline', '款下线')}</>} />
        <Stat label={t('Plays, 30 days', '近 30 天游玩')} value={num(data.plays.plays)} sub={<>{playTime(data.plays.seconds)} · {count(data.plays.sessions, 'session', 'sessions', '次会话')}</>} />
        <Stat tone="accent" label={t('Platform revenue', '平台收入')} value={usd(data.sales.fees + (data.skill_sales?.fees || 0) + data.creator_fees.total)} sub={<>{usd(data.sales.fees)} {t('from sales', '来自销售分成')} · {usd(data.skill_sales?.fees || 0)} {t('from skills', '来自技能')} · {usd(data.creator_fees.total)} {t('creator fees', '创作者费用')}</>} />
        <Stat label={t('Game sales', '游戏销售额')} value={usd(data.sales.gross)} sub={<>{count(data.sales.n, 'sale', 'sales', '笔')} · {usd(data.sales.gross30)} {t('in 30 days', '近 30 天')}</>} />
        <Stat label={t('Skill sales', '技能销售额')} value={usd(data.skill_sales?.gross || 0)} sub={<>{count(data.skill_sales?.n || 0, 'sale', 'sales', '笔')} · {t('{n} skills shared, {paid} paid', '已分享 {n} 个技能，{paid} 个付费', { n: data.skill_sales?.shared || 0, paid: data.skill_sales?.paid || 0 })}</>} />
        <Stat label={t('Owed to creators', '应付创作者')} value={usd(data.owed_cents)} sub={<>{data.pending_withdrawals.n} {t('withdrawals waiting', '笔提现待处理')} · {usd(data.pending_withdrawals.c)}</>} />
      </StatGrid>
      <div className="cols">
        <Card title={t('Last 30 days', '近 30 天')} pad><div className="stack l">
          <ChartBlock label={t('Plays per day', '每日游玩次数')}><Bars data={series<any>(data.daily, 30, (r) => r.plays)} tip={(d) => `${d.label} · ${d.value}`} /></ChartBlock>
          <ChartBlock label={t('Sign-ups per day', '每日注册')}><Bars data={series<any>(data.signups, 30, (r) => r.n)} tip={(d) => `${d.label} · ${d.value}`} /></ChartBlock>
          <ChartBlock label={t('Sales per day (USD)', '每日销售额（美元）')}><Bars data={series<any>(data.sales_daily, 30, (r) => r.gross / 100)} tip={(d) => `${d.label} · $${d.value.toFixed(2)}`} /></ChartBlock>
        </div></Card>
        <Card title={t('System', '系统状态')} pad><div>{items.map(([label, ok, detail]) => <CheckRow key={label} ok={ok} title={label} detail={detail} />)}</div></Card>
      </div>
      <Jobs jobs={data.jobs || []} picks={data.picks || []} />
      <FlaggedUploads />
    </div>
  );
}

const JOB_LABEL = (): Record<string, string> => ({
  playing: t('Playing now counts', '在线人数统计'), trending: t('Trending scores', '热门分数'), picks: t('Today\'s picks', '今日推荐'),
  transfers: t('Stripe transfer retries', 'Stripe 转账重试'), rollout: t('Game runtime rollout', '游戏运行时更新'), mature: t('Age rating backfill', '年龄分级补全'),
  payouts: t('Automatic payouts', '自动提现'), cleanup: t('Expired data cleanup', '过期数据清理'), fingerprints: t('Originality fingerprint backfill', '原创性指纹补全'),
});
/** The scheduled jobs: they run by themselves; this only shows that they do (a job late by more than two of its periods, or failing, is marked). */
function Jobs({ jobs, picks }: { jobs: { job: string; every: number; last_run_at: number | null; last_ok_at: number | null; last_error: string | null; runs: number }[]; picks: { id: string; slug: string; title: string; reason: string }[] }) {
  const L = JOB_LABEL(), late = (j: (typeof jobs)[number]) => !j.last_ok_at || Date.now() - j.last_ok_at > (j.every * 2 + 5) * 60000;
  return (
    <div className="cols">
      <Card title={t('Scheduled jobs', '定时任务')} aside={t('They run on their own; nothing here needs doing', '自动运行，无需手动操作')} pad><div>
        {jobs.map((j) => <CheckRow key={j.job} ok={!j.last_error && !late(j)} title={L[j.job] || j.job}
          detail={j.last_error ? j.last_error : j.last_ok_at ? t('Last ran {when}', '上次运行：{when}', { when: ago(j.last_ok_at) }) : t('Not run yet', '尚未运行')} />)}
      </div></Card>
      <Card title={t('Today\'s picks', '今日推荐')} aside={t('Chosen every day from play numbers and ratings', '每天根据游玩数据与评分自动选出')} pad>
        {picks.length ? <ol className="stack s">{picks.map((p) => <li key={p.id}><Link to={`/g/${p.slug}`}>{p.title}</Link> <span className="dim fs-xs">{p.reason}</span></li>)}</ol>
          : <div className="mute">{t('Chosen at the next run, within 10 minutes.', '将在下次运行时选出（10 分钟内）。')}</div>}
      </Card>
    </div>
  );
}

function Settings() {
  const { refresh } = useApp(), { busy, act } = useAct();
  const { data, error, loading, reload } = useData<{ defs: Record<string, any>; values: Record<string, any> }>('/admin/settings');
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
      else { const n = Number(raw); if (!Number.isFinite(n)) throw new Error(`${tr(d.label)}: ${t('enter a number', '请输入数字')}`); out[k] = d.type === 'cents' ? Math.round(n * 100) : d.type === 'bytes' ? Math.round(n * MB) : d.type === 'int' ? Math.round(n) : n; }
    }
    await api('/admin/settings', { method: 'PUT', body: out }); await reload(); await refresh();
  }, t('Settings saved.', '设置已保存。'));
  return (
    <div className="stack l" style={{ maxWidth: 900 }}>
      {groups.map(([group, keys]) => (
        <Card key={group} title={tr(group)}>
          {keys.map((k) => { const d = data!.defs[k], v = show(k), changed = k in draft; return (
            <label className="set-row" key={k}>
              <div><b>{tr(d.label)}</b>{d.help && <div className="mute fs-sm">{tr(d.help)}</div>}<div className="dim mono fs-xs">{k}{changed && <span className="sig"> · {t('changed', '已修改')}</span>}</div></div>
              {d.type === 'bool' ? <Switch checked={v as boolean} onChange={(e) => setDraft({ ...draft, [k]: e.target.checked })} />
                : d.type === 'select' ? <select className="input" value={v as string} onChange={(e) => setDraft({ ...draft, [k]: e.target.value })}>{(d.options || []).map((o: string) => <option key={o} value={o}>{tr(o)}</option>)}</select>
                : <div className="row">{d.type === 'cents' && <span className="mute">$</span>}<Input mono={d.type !== 'text'} inputMode={d.type === 'text' ? 'text' : 'decimal'} value={v as string} onChange={(e) => setDraft({ ...draft, [k]: e.target.value })} />{d.type === 'bytes' && <span className="mute">MB</span>}</div>}
            </label>); })}
        </Card>
      ))}
      {dirty > 0 && <div className="savebar"><span className="grow"><b className="sig">{dirty}</b> {t('unsaved changes', '项未保存的修改')}</span><Button variant="ghost" onClick={() => setDraft({})}>{t('Discard', '放弃')}</Button><Button variant="primary" onClick={save} disabled={busy === 'save'}>{t('Save changes', '保存修改')}</Button></div>}
    </div>
  );
}

/** A searched, paged admin list: the search waits for typing to pause, and a new search starts at page 1. */
function useSearch(base: string) {
  // ?q= in the address starts the search (the report queue links a game this way)
  const [q, setQ] = useState(() => new URLSearchParams(location.search).get('q') || ''), [applied, setApplied] = useState(q), [page, setPage] = useState(1);
  useEffect(() => { const i = setTimeout(() => { setApplied(q); setPage(1); }, 300); return () => clearTimeout(i); }, [q]);
  const d = useData<any>(`${base}?q=${encodeURIComponent(applied)}&page=${page}`);
  const pager = d.data ? <ListPager flush page={page} total={d.data.total} perPage={d.data.per_page || 50} onPage={(p) => { setPage(p); scrollTo({ top: 0 }); }} /> : null;
  return { q, setQ, pager, ...d };
}

/** An account's creator license as the users table shows it. */
const lic = (u: { creator: number; creator_plan: string | null; creator_until: number | null }) =>
  !u.creator ? 'none' : u.creator_plan !== 'term' ? 'lifetime' : (u.creator_until || 0) > Date.now() ? 'term' : 'expired';

function Users() {
  const { user: me } = useApp(), { busy, act } = useAct(), { q, setQ, pager, data, error, loading, reload } = useSearch('/admin/users');
  const patch = (id: string, body: Record<string, unknown>, msg: string) => act(id, async () => { await api(`/admin/users/${id}`, { method: 'PATCH', body }); await reload(); }, msg);
  const adjust = (u: any) => {
    const raw = prompt(t('Adjust the balance of {email} by how many dollars? Use a minus sign to deduct.', '将 {email} 的余额调整多少美元？扣减请加负号。', { email: u.email })); if (!raw) return;
    const n = Math.round(parseFloat(raw) * 100); if (!Number.isFinite(n) || n === 0) return;
    void patch(u.id, { adjust_cents: n, note: prompt(t('Note shown to the user', '向用户显示的备注')) || undefined }, t('Balance adjusted.', '余额已调整。'));
  };
  return (
    <div className="stack l">
      <div className="admin-tools"><SearchInput placeholder={USERS_SEARCH()} value={q} onChange={(e) => setQ(e.target.value)} /></div>
      {error && !data ? <Fail error={error} retry={reload} /> : loading && !data ? <UsersTableSkeleton /> : (
        <Card><Table dense stickyEnd>
          <thead><tr><th>{t('User', '用户')}</th><th>{t('Status', '状态')}</th><th className="n">{t('Games', '游戏')}</th><th className="n">{t('Balance', '余额')}</th><th className="n">{t('Bought', '已购')}</th><th className="n">{t('Played', '游玩')}</th><th>{t('Joined', '注册')}</th><th>{t('Seen', '最近活跃')}</th><th /></tr></thead>
          <tbody>{data.users.map((u: any) => (
            <tr key={u.id}>
              <td><b>{u.name}</b><div className="mute fs-sm">{u.email}</div></td>
              <td><div className="row wrapx" style={{ gap: 6 }}><StatusBadge status={u.status} />{u.role === 'admin' && <Badge tone="accent" dot={false}>admin</Badge>}{lic(u) === 'lifetime' && <Badge tone="good" dot={false}>{t('lifetime license', '永久许可')}</Badge>}{lic(u) === 'term' && <Badge tone="good" dot={false}>{t('license until {date}', '许可至 {date}', { date: date(u.creator_until) })}</Badge>}{lic(u) === 'expired' && <Badge dot={false}>{t('license ended {date}', '许可已于 {date} 到期', { date: date(u.creator_until) })}</Badge>}{!!u.stripe_payouts_enabled && <Badge dot={false}>{t('payouts', '可收款')} {u.payout_country}</Badge>}{!!u.two_factor && <Badge dot={false}>{t('2FA', '两步验证')}</Badge>}</div></td>
              <td className="n">{u.live}/{u.projects}</td><td className="n">{usd(u.balance)}</td><td className="n">{u.bought}</td><td className="n">{playTime(u.played)}</td>
              <td className="mute">{date(u.created_at)}</td><td className="mute">{ago(u.last_seen_at)}</td>
              <td><RowMenu label={t('Actions for {name}', '{name} 的操作', { name: u.email })} disabled={busy === u.id} actions={[
                lic(u) !== 'lifetime' && { label: t('Grant lifetime license', '授予永久许可'), onClick: () => patch(u.id, { license: 'lifetime' }, t('Updated.', '已更新。')) },
                lic(u) !== 'term' && { label: t('Grant time-limited license', '授予限时许可'), onClick: () => patch(u.id, { license: 'term' }, t('Updated.', '已更新。')) },
                (lic(u) === 'term' || lic(u) === 'lifetime') && { label: t('Remove license', '取消许可'), danger: true, onClick: () => patch(u.id, { license: 'none' }, t('Updated.', '已更新。')) },
                { label: t('Adjust', '调整余额'), onClick: () => adjust(u) },
                u.id !== me!.id && { label: u.role === 'admin' ? t('Remove admin', '取消管理员') : t('Make admin', '设为管理员'), onClick: () => patch(u.id, { role: u.role === 'admin' ? 'user' : 'admin' }, t('Updated.', '已更新。')) },
                !!u.two_factor && { label: t('Turn off two-factor', '关闭两步验证'), danger: true, onClick: () => { if (confirm(t('Turn off two-factor sign-in for {email}? Do this only after confirming it is really them, for example from their account email. They can then sign in with an email code alone.', '要为 {email} 关闭两步验证登录吗？请先确认确实是本人（例如通过其账户邮箱），再执行此操作。之后对方仅需邮箱验证码即可登录。', { email: u.email }))) void patch(u.id, { two_factor: false }, t('Two-factor sign-in turned off.', '已关闭两步验证登录。')); } },
                u.id !== me!.id && { label: u.status === 'active' ? t('Suspend', '停用') : t('Restore', '恢复'), danger: u.status === 'active', onClick: () => patch(u.id, { status: u.status === 'active' ? 'suspended' : 'active' }, t('Updated.', '已更新。')) },
              ]} /></td>
            </tr>))}</tbody>
        </Table>{!data.users.length && <div className="pad mute">{t('No users match.', '没有匹配的用户。')}</div>}{pager}</Card>
      )}
    </div>
  );
}

/** Creators' requests for more storage for one game: approve (with the amount asked, or another) or deny. */
function StorageRequests({ onChange }: { onChange: () => void }) {
  const [page, setPage] = useState(1);
  const { busy, act } = useAct(), { data, reload } = useData<any>(`/admin/storage-requests?page=${page}&per_page=10`);
  useEffect(() => { if (data && page > data.pages) setPage(data.pages); }, [data, page]);
  if (!data || !(data.total > 0 || data.requests?.length)) return null;
  const decide = (r: any, approve: boolean) => {
    const mbs = approve ? prompt(t('Storage to grant "{title}", in MB', '为《{title}》分配的存储空间（MB）', { title: r.title }), String(Math.round(r.bytes / MB))) : '';
    if (mbs === null) return;
    const note = prompt(approve ? t('Note for the creator (optional)', '给创作者的备注（可选）') : t('Reason shown to the creator', '向创作者显示的原因'));
    if (note === null) return;
    void act(r.id, async () => { await api(`/admin/storage-requests/${r.id}`, { body: { action: approve ? 'approve' : 'deny', megabytes: mbs || undefined, note } }); await reload(); onChange(); }, approve ? t('Storage granted.', '已分配存储空间。') : t('Request denied.', '已拒绝申请。'));
  };
  const waiting = data.waiting ?? data.requests.filter((r: any) => r.status === 'pending').length;
  return (
    <Card title={t('Storage requests', '存储空间申请')} aside={t('creators asking for more storage for one game', '创作者为单款游戏申请更多存储空间')} actions={waiting > 0 ? <Badge tone="accent">{waiting} {t('waiting', '笔待处理')}</Badge> : undefined}>
      <Table stickyEnd><thead><tr><th>{t('Game', '游戏')}</th><th className="n">{t('Asked for', '申请')}</th><th className="n">{t('Has', '现有')}</th><th className="n">{t('Used', '已用')}</th><th>{t('Why', '原因')}</th><th>{t('Status', '状态')}</th><th /></tr></thead>
        <tbody>{data.requests.map((r: any) => <tr key={r.id}>
          <td><b>{r.title}</b><div className="mute fs-sm">{r.author} · {r.author_email}</div><div className="dim fs-xs">{ago(r.created_at)}</div></td>
          <td className="n">{bytes(r.bytes)}</td><td className="n">{bytes(r.storage_bytes ?? data.default_bytes)}</td><td className="n">{bytes(r.used_now)}</td>
          <td className="fs-sm" style={{ maxWidth: 380, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{r.reason}{r.note && <div className="mute">{t('Answer', '答复')}: {r.note}</div>}</td>
          <td><StatusBadge status={r.status} />{r.status === 'approved' && r.granted_bytes ? <div className="dim fs-xs">{bytes(r.granted_bytes)}</div> : null}</td>
          <td>{r.status === 'pending' && <div className="row-actions"><Button size="sm" variant="primary" disabled={busy === r.id} onClick={() => decide(r, true)}>{t('Approve', '批准')}</Button><Button size="sm" variant="danger" disabled={busy === r.id} onClick={() => decide(r, false)}>{t('Deny', '拒绝')}</Button></div>}</td>
        </tr>)}</tbody></Table>
      <ListPager flush page={page} total={data.total} perPage={data.per_page || 10} onPage={setPage} />
    </Card>
  );
}

/** Versions the verification browser could not run (WebGPU, or no browser): approve to publish, or deny with a reason. */
function Reviews({ onChange }: { onChange: () => void }) {
  const [page, setPage] = useState(1);
  const { busy, act } = useAct(), { data, reload } = useData<any>(`/admin/reviews?page=${page}&per_page=10`);
  useEffect(() => { if (data && page > data.pages) setPage(data.pages); }, [data, page]);
  if (!data || !(data.total > 0 || data.reviews?.length)) return null;
  const decide = (r: any, approve: boolean) => {
    const note = prompt(approve ? t('Note for the creator (optional)', '给创作者的备注（可选）') : t('Reason shown to the creator', '向创作者显示的原因'));
    if (note === null) return;
    const key = `${r.project_id}:${r.n}`;
    void act(key, async () => { await api(`/admin/reviews/${r.project_id}/${r.n}`, { body: { action: approve ? 'approve' : 'deny', note } }); await reload(); onChange(); }, approve ? t('Approved. The version is being published.', '已批准，该版本正在发布。') : t('Review denied.', '已拒绝审核。'));
  };
  const waiting = data.waiting ?? data.reviews.filter((r: any) => r.review === 'pending').length;
  const why = (w: string) => (w === 'webgpu' ? t('Needs WebGPU', '需要 WebGPU') : w === 'no_browser' ? t('Browser unavailable', '浏览器不可用') : t('Other', '其他'));
  return (
    <Card title={t('Version reviews', '版本审核')} aside={t('versions the verification browser could not run, checked by a person before they go live', '验证浏览器无法运行的版本，上线前需人工检查')} actions={waiting > 0 ? <Badge tone="accent">{waiting} {t('waiting', '笔待处理')}</Badge> : undefined}>
      <Table stickyEnd><thead><tr><th>{t('Game', '游戏')}</th><th className="n">{t('Version', '版本')}</th><th>{t('Why', '原因')}</th><th>{t('Status', '状态')}</th><th /></tr></thead>
        <tbody>{data.reviews.map((r: any) => { const key = `${r.project_id}:${r.n}`; return <tr key={key}>
          <td><b>{r.title}</b> <a className="fs-sm" href={siteUrl('creator', `/console/p/${r.project_id}`)} target="_blank" rel="noreferrer">{t('Open project', '打开项目')}</a><div className="mute fs-sm">{r.author} · {r.author_email}</div><div className="dim fs-xs">{ago(r.created_at)}</div></td>
          <td className="n">{r.n}</td>
          <td className="fs-sm">{why(r.why)}{r.review_note && <div className="mute">{t('Answer', '答复')}: {r.review_note}</div>}</td>
          <td><StatusBadge status={r.review} /></td>
          <td>{r.review === 'pending' && <div className="row-actions"><Button size="sm" variant="primary" disabled={busy === key} onClick={() => decide(r, true)}>{t('Approve', '批准')}</Button><Button size="sm" variant="danger" disabled={busy === key} onClick={() => decide(r, false)}>{t('Deny', '拒绝')}</Button></div>}</td>
        </tr>; })}</tbody></Table>
      <ListPager flush page={page} total={data.total} perPage={data.per_page || 10} onPage={setPage} />
    </Card>
  );
}

// The release gate for one game (src/release-gate.ts): every platform requirement for a version, the waivers on it, and
// an admin's way to let one version through a rule a verifier got wrong. Every rule is checked again before it goes live.
function ReleasePanel({ game, onClose }: { game: any; onClose: () => void }) {
  const [version, setVersion] = useState<number | null>(null);
  const { busy, act } = useAct(), { data, error, loading, reload } = useData<any>(`/admin/games/${game.id}/release${version ? `?version=${version}` : ''}`);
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
    <Card title={t('Release requirements: {title}', '发布要求：{title}', { title: game.title })} aside={data ? t('ruleset {r}', '规则集 {r}', { r: data.ruleset }) : undefined}
      actions={<>
        {data?.versions?.length > 0 && <select value={n ?? ''} onChange={(e) => setVersion(Number(e.target.value))} aria-label={t('Version', '版本')}>{data.versions.map((v: any) => <option key={v.n} value={v.n}>v{v.n} · {v.status}{v.published_at ? ` · ${t('was live', '曾上线')}` : ''}</option>)}</select>}
        {data?.requirements?.ok && <Button size="sm" variant="primary" disabled={busy === 'publish'} onClick={() => void publish()}>{t('Publish v{n}', '发布 v{n}', { n })}</Button>}
        <Button size="sm" onClick={onClose}>{t('Close', '关闭')}</Button>
      </>}>
      {error && !data ? <Fail error={error} retry={reload} /> : loading && !data ? <div className="pad mute">{t('Checking…', '检查中…')}</div> : !data?.requirements ? <div className="pad mute">{t('This game has no versions yet.', '该游戏还没有版本。')}</div> : (<>
        <div className="pad">{data.requirements.ok ? <Badge tone="good">{t('Version {n} meets every requirement', '版本 {n} 满足全部要求', { n })}</Badge> : <Badge tone="bad">{t('Version {n} cannot go live', '版本 {n} 无法上线', { n })}</Badge>}</div>
        <Table dense><thead><tr><th>{t('Requirement', '要求')}</th><th>{t('Status', '状态')}</th><th>{t('Why and what to do', '原因与处理')}</th><th /></tr></thead>
          <tbody>{data.requirements.rules.map((r: any) => <tr key={r.id}>
            <td><b>{r.title}</b><div className="dim mono fs-xs">{r.id}</div></td>
            <td><Badge tone={tone(r.status) as any}>{label(r.status)}</Badge></td>
            <td className="fs-sm">{r.reason}{r.fix && <div className="mute">{r.fix}</div>}{r.waiver_reason && <div className="mute">{t('Waived until {d}: {why}', '豁免至 {d}：{why}', { d: dateTime(Date.parse(r.waived_until)), why: r.waiver_reason })}</div>}</td>
            <td>{r.status === 'fail' && data.waivable.includes(r.id) && <Button size="sm" disabled={busy === r.id} onClick={() => waiveRule(r)}>{t('Waive', '豁免')}</Button>}
              {r.status === 'waived' && <Button size="sm" variant="danger" disabled={busy === r.id} onClick={() => void unwaive(r.id)}>{t('Remove waiver', '撤销豁免')}</Button>}</td>
          </tr>)}</tbody></Table>
        {waiverPg.total > 0 && (
          <>
            <div className="pad fs-sm mute stack s">
              <b>{t('Waivers on record', '豁免记录')}</b>
              {waiverPg.slice.map((w: any, i: number) => (
                <div key={w.id ?? i}>
                  <span className="mono">v{w.version} {w.rule}</span> ({w.admin_email || w.created_by}, {w.revoked_at ? t('removed', '已撤销') : w.expires_at < Date.now() ? t('ended', '已到期') : t('until {d}', '至 {d}', { d: date(w.expires_at) })}): {w.reason}
                </div>
              ))}
            </div>
            <ListPager flush compact page={waiverPg.page} total={waiverPg.total} perPage={waiverPg.perPage} onPage={waiverPg.setPage} />
          </>
        )}
      </>)}
    </Card>
  );
}

/** The daily challenge (src/challenges.js): the platform picks one each day by itself; an admin can choose the game and
 * leaderboard of today or any of the next six days, or hand a later day back to the automatic pick. */
function DailyChallenges() {
  const { busy, act } = useAct();
  const { data, error, reload } = useData<{ days: { day: string; game: { id: string; slug: string; title: string } | null; board: string | null; picked_by: 'auto' | 'admin' | null }[]; games: { id: string; slug: string; title: string; boards: string[] }[] }>('/admin/challenges');
  const [edit, setEdit] = useState<{ day: string; game: string; board: string } | null>(null);
  if (error && !data) return <Fail error={error} retry={reload} />;
  // while it loads, the same card with seven day rows, so the search and the table below do not move when it arrives
  if (!data) return <DailyChallengesSkeleton />;
  const today = data.days[0]?.day;
  const game = edit ? data.games.find((g) => g.id === edit.game) : null;
  const save = () => edit && act('dc' + edit.day, async () => { await api(`/admin/challenges/${edit.day}`, { method: 'PUT', body: { project: edit.game, board: edit.board } }); setEdit(null); await reload(); }, t('The daily challenge is set.', '每日挑战已设置。'));
  const auto = (day: string) => act('dc' + day, async () => { await api(`/admin/challenges/${day}`, { method: 'DELETE' }); await reload(); }, t('That day goes back to the automatic pick.', '该日已恢复为自动选择。'));
  const label = (day: string) => (day === today ? t('Today', '今天') : date(Date.parse(day + 'T12:00:00Z')));
  return (
    <Card title={t('Daily challenge', '每日挑战')} pad>
      <div className="stack s">
        <p className="mute fs-sm">{t('Each day the platform picks a free game with a busy leaderboard by itself. Choose the game yourself for today or the next six days. Changing today starts its board over.', '平台每天会自动挑选一款排行榜活跃的免费游戏。你也可以为今天或之后六天亲自选择游戏。更改今天的挑战会让当天排行榜重新开始。')}</p>
        {!data.games.length && <p className="mute fs-sm">{t('No free live game has a leaderboard yet, so there is nothing to pick.', '还没有带排行榜的已上线免费游戏，暂时无法选择。')}</p>}
        {data.days.map((d) => (
          <div key={d.day} className="stack s">
            <div className="row wrap-row">
              <b style={{ minWidth: 96 }}>{label(d.day)}</b>
              <span className="grow">{d.game ? <><Link to={`/g/${d.game.slug}`}>{d.game.title}</Link> <span className="dim fs-sm">· {d.board}</span></> : <span className="dim">{d.day === today ? t('No game qualifies today', '今天没有符合条件的游戏') : t('Picked automatically on the day', '当天自动选择')}</span>}</span>
              {d.picked_by && <Badge dot={false} tone={d.picked_by === 'admin' ? 'accent' : undefined}>{d.picked_by === 'admin' ? t('Picked by an admin', '管理员选择') : t('Automatic', '自动')}</Badge>}
              {!!data.games.length && <Button size="sm" variant="secondary" disabled={busy === 'dc' + d.day} onClick={() => { const g = data.games.find((x) => x.id === d.game?.id) || data.games[0]; setEdit({ day: d.day, game: g.id, board: d.board && g.boards.includes(d.board) ? d.board : g.boards[0] }); }}>{t('Choose game', '选择游戏')}</Button>}
              {d.picked_by === 'admin' && d.day !== today && <Button size="sm" variant="ghost" disabled={busy === 'dc' + d.day} onClick={() => void auto(d.day)}>{t('Back to automatic', '恢复自动')}</Button>}
            </div>
            {edit?.day === d.day && game && (
              <div className="row wrap-row">
                <Select value={edit.game} aria-label={t('Game', '游戏')} onChange={(e) => { const g = data.games.find((x) => x.id === e.target.value)!; setEdit({ ...edit, game: g.id, board: g.boards[0] }); }}>{data.games.map((g) => <option key={g.id} value={g.id}>{g.title}</option>)}</Select>
                <Select value={edit.board} aria-label={t('Leaderboard', '排行榜')} onChange={(e) => setEdit({ ...edit, board: e.target.value })}>{game.boards.map((b) => <option key={b} value={b}>{b}</option>)}</Select>
                <Button size="sm" variant="primary" disabled={busy === 'dc' + d.day} onClick={() => void save()}>{t('Save', '保存')}</Button>
                <Button size="sm" variant="ghost" onClick={() => setEdit(null)}>{t('Cancel', '取消')}</Button>
              </div>
            )}
          </div>
        ))}
      </div>
    </Card>
  );
}

function Games() {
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
  const remove = (g: any) => { const reason = prompt(t('Remove "{title}" from the platform? Give the reason shown to its creator.', '确定将《{title}》从平台移除吗？请填写向创作者显示的原因。', { title: g.title })); if (reason !== null) void patch(g.id, { action: 'remove', reason }, t('Game removed.', '游戏已移除。')); };
  return (
    <div className="stack l">
      <Reviews onChange={reload} />
      <StorageRequests onChange={reload} />
      <DailyChallenges />
      {release && <ReleasePanel key={release.id} game={release} onClose={() => { setRelease(null); void reload(); }} />}
      <div className="admin-tools"><SearchInput placeholder={GAMES_SEARCH()} value={q} onChange={(e) => setQ(e.target.value)} /></div>
      {error && !data ? <Fail error={error} retry={reload} /> : loading && !data ? <GamesTableSkeleton /> : (
        <Card><Table dense stickyEnd>
          <thead><tr><th>{t('Game', '游戏')}</th><th>{t('Status', '状态')}</th><th className="n">{t('Price', '价格')}</th><th className="n">{t('Plays', '游玩')}</th><th className="n">{t('7 days', '近 7 天')}</th><th className="n">{t('Time', '时长')}</th><th className="n">{t('Rating', '评分')}</th><th className="n">{t('Sales', '销量')}</th><th className="n">{t('Fees', '平台分成')}</th><th className="n">{t('Errors', '错误')}</th><th className="n">{t('Storage', '存储空间')}</th><th /></tr></thead>
          <tbody>{data.games.map((g: any) => (
            <tr key={g.id}>
              <td>{g.status === 'live' ? <Link to={`/g/${g.slug}`}><b>{g.title}</b></Link> : <b>{g.title}</b>}<div className="mute fs-sm">{g.author} · {g.author_email}</div>{g.removed_reason && <div className="bad fs-sm">{g.removed_reason}</div>}</td>
              <td><div className="row" style={{ gap: 6 }}><StatusBadge status={g.status} />{!!g.featured && <Badge tone="accent" dot={false}>{t('featured', '精选')}</Badge>}{g.status === 'live' && g.shelf === 'new' && <Badge dot={false}>{t('New shelf', '新品架')}</Badge>}{!!g.hidden_at && <Badge tone="bad" dot={false}>{t('hidden', '已隐藏')}</Badge>}</div><div className="dim mono fs-xs" style={{ marginTop: 4 }}>{g.live_version ? `v${g.live_version}` : '—'}</div></td>
              <td className="n">{g.price_cents > 0 ? usd(g.price_cents) : t('Free', '免费')}</td><td className="n">{num(g.plays)}</td><td className="n">{num(g.plays7)}</td><td className="n">{playTime(g.seconds)}</td>
              <td className="n">{g.rating_count ? (g.rating_sum / g.rating_count).toFixed(1) : '—'} <span className="dim">({g.rating_count})</span></td>
              <td className="n">{g.sales}</td><td className="n">{usd(g.fees)}</td><td className={'n' + (g.errors > 0 ? ' bad' : '')}>{num(g.errors)}</td>
              <td className={'n' + (g.used_bytes > (g.storage_bytes ?? defaultStorage) ? ' bad' : '')}>{bytes(g.used_bytes)}<div className="dim fs-xs">{t('of {size}', '共 {size}', { size: bytes(g.storage_bytes ?? defaultStorage) })}{g.storage_bytes != null && ` · ${t('set for this game', '单独设置')}`}</div></td>
              <td><RowMenu label={t('Actions for {name}', '{name} 的操作', { name: g.title })} disabled={busy === g.id} actions={[
                { label: t('Release requirements', '发布要求'), onClick: () => setRelease(g) },
                { label: t('Storage', '存储空间'), onClick: () => storage(g) },
                g.status === 'live' && { label: g.featured ? t('Unfeature', '取消精选') : t('Feature', '设为精选'), onClick: () => patch(g.id, { featured: !g.featured }, t('Updated.', '已更新。')) },
                g.status === 'live' && (g.shelf === 'new' ? { label: t('Move to the main store', '移到主商店'), onClick: () => patch(g.id, { shelf: 'main' }, t('Moved to the main store.', '已移到主商店。')) } : { label: t('Move to the New shelf', '移回新品架'), onClick: () => patch(g.id, { shelf: 'new' }, t('Moved to the New shelf.', '已移回新品架。')) }),
                g.status === 'live' && { label: t('Take offline', '下线'), onClick: () => patch(g.id, { action: 'offline' }, t('Game taken offline.', '游戏已下线。')) },
                g.status === 'removed' ? { label: t('Restore', '恢复'), onClick: () => patch(g.id, { action: 'restore' }, t('Game restored.', '游戏已恢复。')) } : { label: t('Remove', '移除'), danger: true, onClick: () => remove(g) },
              ]} /></td>
            </tr>))}</tbody>
        </Table>{!data.games.length && <div className="pad mute">{t('No games match.', '没有匹配的游戏。')}</div>}{pager}</Card>
      )}
    </div>
  );
}

function MoneyWithdrawals({ stamp, bump }: { stamp: number; bump: () => void }) {
  const [page, setPage] = useState(1);
  const { busy, act } = useAct();
  const { data, error, loading, reload } = useData<any>(`/admin/money/withdrawals?page=${page}&per_page=20`);
  useEffect(() => { if (stamp > 0) void reload(); }, [stamp]); // eslint-disable-line react-hooks/exhaustive-deps
  const settle = (w: any, action: 'paid' | 'reject') => {
    const note = prompt(action === 'paid' ? t('Reference for this payment (for your records)', '本次打款的参考编号（用于留档）') : t('Reason shown to the creator', '向创作者显示的原因')); if (note === null) return;
    void act(w.id, async () => {
      try { await api(`/admin/withdrawals/${w.id}`, { body: { action, note } }); }
      catch (e) {
        // a Stripe transfer that may already have gone through: rejected only once the admin checked Stripe
        if (!(e instanceof ApiError && e.code === 'transfer_unconfirmed') || !confirm(`${e.message}\n\n${t('Reject it anyway? Only do this if the Stripe Dashboard shows no transfer for it.', '仍要拒绝吗？仅在 Stripe 后台确认没有这笔转账时才这样做。')}`)) throw e;
        await api(`/admin/withdrawals/${w.id}`, { body: { action, note, force: true } });
      }
      await reload(); bump();
    }, action === 'paid' ? t('Marked as paid.', '已标记为已打款。') : t('Rejected. The balance was returned.', '已拒绝，余额已退回。'));
  };
  const waiting = data?.waiting || 0;
  return (
    <Card title={t('Withdrawals', '提现')} actions={waiting > 0 ? <Badge tone="accent">{waiting} {t('waiting', '笔待处理')}</Badge> : undefined}>
      {error && !data ? <div className="pad"><Fail error={error} retry={reload} /></div>
        : loading && !data ? <TableSk h={HEADS.wd} />
        : data?.withdrawals?.length ? (
          <>
            <Table stickyEnd><thead><tr><th>{t('Creator', '创作者')}</th><th className="n">{t('Amount', '金额')}</th><th>{t('Method', '方式')}</th><th>{t('Status', '状态')}</th><th>{t('Requested', '申请时间')}</th><th /></tr></thead>
              <tbody>{data.withdrawals.map((w: any) => <tr key={w.id}>
                <td><b>{w.name}</b><div className="mute fs-sm">{w.email}</div></td><td className="n">{usd(w.amount_cents)}</td>
                <td>{w.method === 'stripe' ? 'Stripe' : t('Manual', '人工')}{w.details && <div className="mute fs-sm" style={{ maxWidth: 320, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{w.details}</div>}{w.provider_ref && <div className="dim mono fs-xs">{w.provider_ref}</div>}{w.error && <div className="bad fs-sm">{w.error}</div>}</td>
                <td><StatusBadge status={w.status} /></td><td className="mute">{dateTime(w.created_at)}</td>
                <td>{w.status === 'pending' && w.method === 'manual' && <div className="row-actions"><Button size="sm" variant="primary" disabled={busy === w.id} onClick={() => settle(w, 'paid')}>{t('Mark paid', '标记已打款')}</Button><Button size="sm" variant="danger" disabled={busy === w.id} onClick={() => settle(w, 'reject')}>{t('Reject', '拒绝')}</Button></div>}</td>
              </tr>)}</tbody></Table>
            <ListPager flush page={page} total={data.total} perPage={data.per_page || 20} onPage={setPage} />
          </>
        ) : <div className="pad mute">{t('No withdrawals yet.', '暂无提现。')}</div>}
    </Card>
  );
}

/** Every game refund, open requests first: the ones the platform could not settle by itself wait here for a decision. */
const REVIEW: Record<string, () => string> = {
  play_unconfirmed: () => t('Play time could not be confirmed', '无法确认游玩时间'),
  frequent: () => t('Account refunds often: self-service turned off', '该账户退款频繁：已关闭自助退款'),
  account: () => t('Account without self-service refunds', '该账户无自助退款权限'),
  manual: () => t('Automatic refunds are off', '自动退款已关闭'),
  refund_failed: () => t('Stripe did not refund it: try again', 'Stripe 未能退款：请重试'),
  admin: () => t('Refunded by an admin', '由管理员退款'),
};
function MoneyRefunds({ stamp, bump }: { stamp: number; bump: () => void }) {
  const [page, setPage] = useState(1);
  const { busy, act } = useAct();
  const { data, error, loading, reload } = useData<any>(`/admin/money/refunds?page=${page}&per_page=20`);
  useEffect(() => { if (stamp > 0) void reload(); }, [stamp]); // eslint-disable-line react-hooks/exhaustive-deps
  const decide = (r: any, action: 'approve' | 'deny') => {
    const note = action === 'deny' ? prompt(t('Reason shown to the buyer', '向买家显示的原因')) : '';
    if (note === null) return;
    if (action === 'approve' && !confirm(t('Refund {price} to {buyer}?', '确定向 {buyer} 退款 {price} 吗？', { price: usd(r.price_cents), buyer: r.buyer || '—' }))) return;
    void act(r.id, async () => { await api(`/admin/refunds/${r.id}`, { body: { action, note } }); await reload(); bump(); }, action === 'approve' ? t('Refunded.', '已退款。') : t('Declined. The buyer was told why.', '已拒绝，并已告知买家原因。'));
  };
  const restore = (r: any) => act('rv' + r.user_id, async () => { await api(`/admin/users/${r.user_id}/refund-review`, { body: { on: false } }); await reload(); }, t('Self-service refunds are back on for this account.', '已为该账户恢复自助退款。'));
  const open = data?.waiting || 0;
  return (
    <Card title={t('Refunds', '退款')} actions={open > 0 ? <Badge tone="accent">{open} {t('waiting', '笔待处理')}</Badge> : undefined}>
      {error && !data ? <div className="pad"><Fail error={error} retry={reload} /></div>
        : loading && !data ? <TableSk h={HEADS.refunds} />
        : data?.refunds?.length ? (
          <>
            <Table stickyEnd><thead><tr><th>{t('Game', '游戏')}</th><th>{t('Buyer', '买家')}</th><th className="n">{t('Price', '价格')}</th><th>{t('Played', '已游玩')}</th><th>{t('Asked', '申请时间')}</th><th>{t('Status', '状态')}</th><th>{t('Books', '账目')}</th><th /></tr></thead>
              <tbody>{data.refunds.map((r: any) => <tr key={r.id}>
                <td><Link to={`/g/${r.slug}`}>{r.title}</Link>{r.note && <div className="mute fs-sm" style={{ maxWidth: 280, whiteSpace: 'pre-wrap' }}>“{r.note}”</div>}</td>
                <td className="mute">{r.buyer || '—'}{r.buyer_review_at && <div><Badge dot={false} tone="accent">{t('no self-service', '无自助退款')}</Badge></div>}</td>
                <td className="n">{usd(r.price_cents)}</td>
                <td className="mute">{t('{n} min', '{n} 分钟', { n: Math.floor((r.played_seconds || 0) / 60) })} · {t('bought {when}', '购买于 {when}', { when: dateTime(r.bought_at) })}</td>
                <td className="mute">{dateTime(r.created_at)}</td>
                <td><StatusBadge status={r.status} />{r.review_reason && REVIEW[r.review_reason] && <div className="mute fs-sm">{REVIEW[r.review_reason]()}</div>}{r.decided_by && <div className="dim fs-xs">{r.decided_by === 'auto' ? t('automatic', '自动') : r.decided_by.startsWith('admin:') ? t('by an admin', '由管理员') : t('from Stripe', '来自 Stripe')}</div>}{r.decision_note && <div className="mute fs-sm">{r.decision_note}</div>}</td>
                <td className="mute fs-sm">{r.status === 'refunded' && r.creator_net_cents != null ? <>
                  {t('Creator −{amount}', '创作者 −{amount}', { amount: usd(r.creator_net_cents) })} · {t('Platform cut −{amount}', '平台分成 −{amount}', { amount: usd(r.platform_fee_cents || 0) })}
                  {r.stripe_fee_cents != null && <div>{t('Stripe fee {amount}, borne by the {who}', 'Stripe 手续费 {amount}，由{who}承担', { amount: usd(r.stripe_fee_cents), who: r.fee_bearer === 'creator' ? t('creator', '创作者') : t('platform', '平台') })}</div>}
                  {r.transfer_reversal_cents > 0 && <div>{t('{amount} taken back from payout {ref}', '已从打款 {ref} 收回 {amount}', { amount: usd(r.transfer_reversal_cents), ref: r.transfer_ref })}</div>}
                </> : '—'}</td>
                <td>{r.status === 'pending' ? <div className="row-actions"><Button size="sm" variant="primary" disabled={busy === r.id} onClick={() => decide(r, 'approve')}>{t('Refund', '退款')}</Button><Button size="sm" variant="danger" disabled={busy === r.id} onClick={() => decide(r, 'deny')}>{t('Decline', '拒绝')}</Button></div>
                  : r.buyer_review_at ? <Button size="sm" disabled={busy === 'rv' + r.user_id} onClick={() => restore(r)}>{t('Restore self-service', '恢复自助退款')}</Button> : null}</td>
              </tr>)}</tbody></Table>
            <ListPager flush page={page} total={data.total} perPage={data.per_page || 20} onPage={setPage} />
          </>
        ) : <div className="pad mute">{t('No refunds yet.', '暂无退款。')}</div>}
    </Card>
  );
}

function MoneySales({ stamp, bump }: { stamp: number; bump: () => void }) {
  const [page, setPage] = useState(1);
  const { busy, act } = useAct();
  const { data, error, loading, reload } = useData<any>(`/admin/money/sales?page=${page}&per_page=20`);
  useEffect(() => { if (stamp > 0) void reload(); }, [stamp]); // eslint-disable-line react-hooks/exhaustive-deps
  const refund = (x: any) => { if (confirm(t('Refund {price} to {buyer}? Access is revoked, the creator\'s credit is reversed (from their payout if it was already sent) and the platform gives back its cut.', '确定向 {buyer} 退款 {price} 吗？对方将失去访问权限，创作者的相应收益会被冲回（若已打款则从打款中收回），平台也会退回其分成。', { price: usd(x.price_cents), buyer: x.buyer }))) void act(x.id, async () => { await api(`/admin/purchases/${x.id}/refund`, { method: 'POST' }); await reload(); bump(); }, t('Refunded.', '已退款。')); };
  return (
    <Card title={t('Game sales', '游戏销售')}>
      {error && !data ? <div className="pad"><Fail error={error} retry={reload} /></div>
        : loading && !data ? <TableSk h={HEADS.sales} />
        : data?.purchases?.length ? (
          <>
            <Table stickyEnd><thead><tr><th>{t('Game', '游戏')}</th><th>{t('Buyer', '买家')}</th><th>{t('Creator', '创作者')}</th><th className="n">{t('Price', '价格')}</th><th className="n">{t('Platform', '平台')}</th><th className="n">{t('Creator', '创作者')}</th><th>{t('Status', '状态')}</th><th>{t('When', '时间')}</th><th /></tr></thead>
              <tbody>{data.purchases.map((x: any) => <tr key={x.id}><td>{x.item === 'skill' ? <><Link to={`/creator-store/${x.slug}`}>{x.title}</Link> <Badge dot={false} tone="accent">{t('skill', '技能')}</Badge></> : <Link to={`/g/${x.slug}`}>{x.title}</Link>}</td><td className="mute">{x.buyer}</td><td className="mute">{x.creator}</td><td className="n">{usd(x.price_cents)}</td><td className="n">{usd(x.fee_cents)}</td><td className="n">{usd(x.net_cents)}</td><td><StatusBadge status={x.status} />{x.provider === 'admin' && <Badge dot={false}>{t('granted', '赠送')}</Badge>}</td><td className="mute">{dateTime(x.created_at)}</td>
                <td style={{ textAlign: 'right' }}>{x.status === 'paid' && x.gifted_by ? <span className="dim fs-sm">{t('Gift · non-refundable', '礼物 · 不可退款')}</span> : x.status === 'paid' && x.item === 'skill' ? <span className="dim fs-sm">{t('Non-refundable', '不可退款')}</span> : x.status === 'paid' && <Button size="sm" variant="danger" disabled={busy === x.id} onClick={() => refund(x)}>{x.provider === 'admin' ? t('Revoke', '撤销') : t('Refund', '退款')}</Button>}</td></tr>)}</tbody></Table>
            <ListPager flush page={page} total={data.total} perPage={data.per_page || 20} onPage={setPage} />
          </>
        ) : <div className="pad mute">{t('No sales yet.', '暂无销售。')}</div>}
    </Card>
  );
}

function MoneyPayments({ stamp }: { stamp: number }) {
  const [page, setPage] = useState(1);
  const { data, error, loading, reload } = useData<any>(`/admin/money/payments?page=${page}&per_page=20`);
  useEffect(() => { if (stamp > 0) void reload(); }, [stamp]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <Card title={t('Creator fee payments', '创作者费用')}>
      {error && !data ? <div className="pad"><Fail error={error} retry={reload} /></div>
        : loading && !data ? <TableSk h={HEADS.pay} />
        : data?.payments?.length ? (
          <>
            <Table><thead><tr><th>{t('User', '用户')}</th><th className="n">{t('Amount', '金额')}</th><th>{t('Source', '来源')}</th><th>{t('When', '时间')}</th></tr></thead>
              <tbody>{data.payments.map((y: any) => <tr key={y.id}><td>{y.email}</td><td className="n">{usd(y.amount_cents)}</td><td className="mute">{y.provider}</td><td className="mute">{dateTime(y.created_at)}</td></tr>)}</tbody></Table>
            <ListPager flush page={page} total={data.total} perPage={data.per_page || 20} onPage={setPage} />
          </>
        ) : <div className="pad mute">{t('None yet.', '暂无记录。')}</div>}
    </Card>
  );
}

function Money() {
  const { busy, act } = useAct();
  const [stamp, setStamp] = useState(0);
  const bump = () => setStamp((n) => n + 1);
  const [grant, setGrant] = useState({ email: '', slug: '' });
  const doGrant = () => act('grant', async () => { await api('/admin/grant-game', { body: grant }); setGrant({ email: '', slug: '' }); bump(); }, t('Access granted.', '已授予访问权限。'));
  return (
    <div className="stack l">
      <MoneyWithdrawals stamp={stamp} bump={bump} />
      <MoneyRefunds stamp={stamp} bump={bump} />
      <MoneySales stamp={stamp} bump={bump} />
      <div className="cols">
        <MoneyPayments stamp={stamp} />
        <Card title={t('Give a player a game', '赠送游戏')}><div className="pad stack">
          <p className="mute fs-sm">{GRANT_NOTE()}</p>
          <Input type="email" placeholder={t('Player email', '玩家邮箱')} value={grant.email} onChange={(e) => setGrant({ ...grant, email: e.target.value })} />
          <Input mono placeholder={t('Game address (the part after /g/) or project id', '游戏地址（/g/ 之后的部分）或项目 ID')} value={grant.slug} onChange={(e) => setGrant({ ...grant, slug: e.target.value })} />
          <div><Button disabled={!grant.email || !grant.slug || busy === 'grant'} onClick={doGrant}>{t('Grant access', '授予访问权限')}</Button></div>
        </div></Card>
      </div>
    </div>
  );
}

// Players' reports of other players (the friends panel's Report). Open ones first; each shows the recent messages the
// reporter's chat held with the player, and lets the moderator close it, or suspend the player from the Users tab.
const REASONS = (): Record<string, string> => ({ harassment: t('Harassment or bullying', '骚扰或欺凌'), spam: t('Spam or scams', '垃圾信息或诈骗'), hate: t('Hate speech', '仇恨言论'), cheating: t('Cheating', '作弊'), name: t('Offensive name', '不当名称'), other: t('Something else', '其他') });
/** Games players reported (broken, low effort, …) and games hidden from the store until reviewed (src/store-quality.ts). */
const GAME_REASONS = (): Record<string, string> => ({ broken: t('Broken', '无法运行'), low_effort: t('Low effort', '粗制滥造'), phishing: t('Phishing', '钓鱼'), malicious: t('Harmful', '有害'), stolen: t('Copied', '抄袭'), offensive: t('Offensive', '冒犯'), other: t('Other', '其他') });
function GameReports() {
  const [page, setPage] = useState(1);
  const { busy, act } = useAct(), { data, error, loading, reload } = useData<any>(`/admin/game-reports?page=${page}&per_page=15`);
  useEffect(() => { if (data && page > data.pages) setPage(data.pages); }, [data, page]);
  const decide = (g: any, action: string, msg: string) => act(g.id, async () => { await api(`/admin/game-reports/${g.id}`, { body: { action } }); await reload(); }, msg);
  if (error && !data) return <Fail error={error} retry={reload} />;
  if (loading && !data) return <section className="stack"><h2 className="h3">{t('Reported games', '被举报的游戏')}</h2><Skeleton><div className="card"><div className="pad"><Sk w="min(360px, 70%)" /></div></div></Skeleton></section>;
  return (
    <section className="stack">
      <h2 className="h3">{t('Reported games', '被举报的游戏')}</h2>
      {!data.games.length ? <Card pad><span className="mute">{t('No game has open reports or is hidden.', '没有待处理举报或被隐藏的游戏。')}</span></Card> : data.games.map((g: any) => (
        <Card key={g.id} pad>
          <div className="stack s">
            <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
              <span>{g.status === 'live' ? <Link to={`/g/${g.slug}`}><b>{g.title}</b></Link> : <b>{g.title}</b>} <span className="mute fs-sm">{g.author} · {g.email}</span> <StatusBadge status={g.status} /> {g.hidden_at && <Badge tone="bad">{g.hidden_reason === 'reports' ? t('hidden by reports', '因举报隐藏') : t('hidden by an admin', '管理员隐藏')}</Badge>}</span>
              <span className="mute fs-sm">{t('{n} open of {th} that hide it · {players} players', '{n} 条待处理（达到 {th} 条隐藏）· {players} 位玩家', { n: g.open, th: g.threshold ?? '—', players: g.players })}</span>
            </div>
            <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>{Object.entries(g.reasons).map(([k, n]) => <Badge key={k}>{(GAME_REASONS()[k] || k) + ' ' + n}</Badge>)}</div>
            {g.reports.length > 0 && <div className="stack s fs-sm" style={{ background: 'var(--sunk)', borderRadius: 'var(--r-sm)', padding: '10px 12px' }}>{g.reports.map((r: any, i: number) => <div key={i}><b>{GAME_REASONS()[r.reason] || r.reason}</b> · {r.name}{r.version ? ` · v${r.version}` : ''}{r.detail ? `: ${r.detail}` : ''} <span className="dim">{ago(r.created_at)}</span></div>)}</div>}
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              <Button size="sm" variant="secondary" disabled={busy === g.id} onClick={() => void decide(g, 'dismiss', t('Reports dismissed; the game is back in the store.', '已驳回举报，游戏已回到商店。'))}>{t('Dismiss reports and show it', '驳回举报并恢复显示')}</Button>
              {!g.hidden_at || g.open > 0 ? <Button size="sm" variant="danger" disabled={busy === g.id} onClick={() => void decide(g, 'hide', t('The game stays hidden from the store.', '游戏将继续在商店中隐藏。'))}>{t('Uphold and keep it hidden', '维持举报并保持隐藏')}</Button> : null}
              {g.hidden_at && <Button size="sm" variant="ghost" disabled={busy === g.id} onClick={() => void decide(g, 'unhide', t('Back in the store.', '已回到商店。'))}>{t('Show it again', '恢复显示')}</Button>}
              <Link className="btn btn-ghost btn-sm" to={`/games?q=${encodeURIComponent(g.slug)}`}>{t('Take offline or remove in Games', '在“游戏”中下线或移除')}</Link>
            </div>
          </div>
        </Card>))}
      <ListPager page={page} total={data.total} perPage={data.per_page || 15} onPage={setPage} />
    </section>
  );
}

/** Clips and player-made levels that players reported (three reports hide one until an admin decides). */
function ContentReports() {
  const { busy, act } = useAct();
  const clips = useData<{ clips: any[] }>('/admin/clips/reported'), levels = useData<{ levels: any[] }>('/admin/levels/reported');
  const reload = async () => { await Promise.all([clips.reload(), levels.reload()]); };
  const items = [
    ...(clips.data?.clips || []).map((c) => ({ kind: 'clip' as const, ...c, open: `/clip/${encodeURIComponent(c.id)}`, base: `/clips/${encodeURIComponent(c.id)}` })),
    ...(levels.data?.levels || []).map((l) => ({ kind: 'level' as const, ...l, open: `/g/${encodeURIComponent(l.game.slug)}`, base: `/levels/${encodeURIComponent(l.id)}` })),
  ].sort((a, b) => b.reports - a.reports);
  const hide = (x: any, hidden: boolean) => act(x.id, async () => { await api(`${x.base}/hidden`, { method: 'PUT', body: { hidden } }); await reload(); }, hidden ? t('Kept hidden.', '已保持隐藏。') : t('Shown again; its reports are cleared.', '已恢复显示，举报已清除。'));
  const del = (x: any) => act(x.id, async () => { await api(x.base, { method: 'DELETE' }); await reload(); }, t('Deleted.', '已删除。'));
  const failed = clips.error || levels.error;
  return (
    <>
      <h2 className="h3">{t('Reported clips and levels', '被举报的片段和关卡')}</h2>
      {failed && !clips.data && !levels.data ? <Fail error={failed} retry={reload} /> : !clips.data || !levels.data ? <Skeleton><div className="card"><div className="pad"><Sk w="min(360px, 70%)" /></div></div></Skeleton> : !items.length ? <Card pad><span className="mute">{t('No reported clips or levels.', '没有被举报的片段或关卡。')}</span></Card> : (
        <div className="stack s">{items.map((x) => (
          <Card key={x.kind + x.id} pad><div className="stack s">
            <div className="row wrap-row">
              <Badge>{x.kind === 'clip' ? t('Clip', '片段') : t('Level', '关卡')}</Badge>
              <Link to={x.open}><b>{x.title || t('Untitled', '未命名')}</b></Link>
              <span className="mute fs-sm">{t('in {game} · by {name}', '{game} · 作者 {name}', { game: x.game.title, name: x.by.name })}</span>
              <span className="grow" />
              {x.hidden ? <Badge tone="bad">{t('Hidden by reports', '因举报已隐藏')}</Badge> : null}
              <Badge>{t('{n} reports', '{n} 条举报', { n: x.reports })}</Badge>
            </div>
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              <Button size="sm" variant="secondary" disabled={busy === x.id} onClick={() => void hide(x, false)}>{t('Dismiss reports and show it', '驳回举报并恢复显示')}</Button>
              <Button size="sm" variant="secondary" disabled={busy === x.id} onClick={() => void hide(x, true)}>{t('Keep it hidden', '保持隐藏')}</Button>
              <Button size="sm" variant="danger" disabled={busy === x.id} onClick={() => void del(x)}>{t('Delete', '删除')}</Button>
            </div>
          </div></Card>
        ))}</div>
      )}
    </>
  );
}

function Reports() {
  const [closed, setClosed] = useState(false), [page, setPage] = useState(1), { busy, act } = useAct();
  useEffect(() => { setPage(1); }, [closed]);
  const { data, error, loading, reload } = useData<any>(`/admin/social-reports?page=${page}&per_page=20${closed ? '&status=closed' : ''}`);
  useEffect(() => { if (data && page > data.pages) setPage(data.pages); }, [data, page]);
  const set = (r: any, status: string) => act(String(r.id), async () => { await api(`/admin/social-reports/${r.id}`, { body: { status } }); await reload(); }, t('Updated.', '已更新。'));
  const suspend = (r: any) => act(String(r.id), async () => { await api(`/admin/users/${r.target.id}`, { method: 'PATCH', body: { status: 'suspended' } }); await api(`/admin/social-reports/${r.id}`, { body: { status: 'actioned' } }); await reload(); }, t('Player suspended.', '已停用该玩家。'));
  return (
    <div className="stack l">
      <GameReports />
      <ContentReports />
      <h2 className="h3">{t('Reported players', '被举报的玩家')}</h2>
      <div className="admin-tools row"><label className="row fs-sm"><Switch checked={closed} onChange={(e) => setClosed(e.target.checked)} /> {t('Show closed reports', '显示已处理的举报')}</label></div>
      {error && !data ? <Fail error={error} retry={reload} /> : loading && !data ? <PlayerReportsSkeleton /> : !data.reports.length ? <Card pad><span className="mute">{closed ? t('No closed reports.', '没有已处理的举报。') : t('No open reports.', '没有待处理的举报。')}</span></Card> : (
        <div className="stack">
          {data.reports.map((r: any) => (
            <Card key={r.id} pad>
              <div className="stack s">
                <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                  <span><b>{r.target.name}</b> <span className="mute fs-sm">{r.target.email}</span> {r.target.status !== 'active' && <Badge tone="bad">{r.target.status}</Badge>} {r.target.reports > 1 && <Badge tone="accent">{t('{n} reports', '{n} 次举报', { n: r.target.reports })}</Badge>}</span>
                  <span className="mute fs-sm">{dateTime(r.created_at)}</span>
                </div>
                <div><Badge>{REASONS()[r.reason] || r.reason}</Badge> <span className="fs-sm">{t('by {name}', '举报人：{name}', { name: r.reporter.name })} <span className="mute">{r.reporter.email}</span></span></div>
                {r.detail && <p style={{ whiteSpace: 'pre-wrap' }}>{r.detail}</p>}
                {r.messages.length > 0 && <div className="stack s fs-sm" style={{ background: 'var(--sunk)', borderRadius: 'var(--r-sm)', padding: '10px 12px' }}>{r.messages.map((m: any, i: number) => <div key={i}><b>{m.from === r.target.id ? r.target.name : r.reporter.name}:</b> {m.body} <span className="dim">{ago(m.at)}</span></div>)}</div>}
                <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                  {r.status === 'open' ? <>
                    <Button size="sm" variant="ghost" disabled={busy === String(r.id)} onClick={() => void set(r, 'dismissed')}>{t('Dismiss', '驳回')}</Button>
                    <Button size="sm" variant="secondary" disabled={busy === String(r.id)} onClick={() => void set(r, 'actioned')}>{t('Mark handled', '标记为已处理')}</Button>
                    {r.target.status === 'active' && <Button size="sm" variant="danger" disabled={busy === String(r.id)} onClick={() => { if (confirm(t('Suspend {name}? They are signed out everywhere.', '要停用 {name} 吗？对方将在所有设备上退出登录。', { name: r.target.name }))) void suspend(r); }}>{t('Suspend player', '停用该玩家')}</Button>}
                  </> : <><StatusBadge status={r.status} /><Button size="sm" variant="ghost" disabled={busy === String(r.id)} onClick={() => void set(r, 'open')}>{t('Reopen', '重新打开')}</Button></>}
                </div>
              </div>
            </Card>))}
          <ListPager page={page} total={data.total} perPage={data.per_page || 20} onPage={setPage} />
        </div>
      )}
    </div>
  );
}

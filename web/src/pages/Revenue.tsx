// A game's sales over time (/console/p/:id/revenue): sales and money per day, month or year in the creator's own time zone,
// the same periods as a table, the game's orders, and CSV exports of both. Linked from the Sales page's game rows.
import { useState } from 'react';
import { errorMessage, Fail, num, t, gbp, useAct, useData } from '../lib';
import { Bars, Button, ChartBlock, EmptyState, Icon, ListPager, Segmented, Stat, StatusBadge, Table, useClientPage } from '../ui';
import { Sk, Skeleton, SkBars, SkBtn, SkT, SkTable } from '../ui/skeleton';
import { ProjectIdentity } from './ProjectIdentity';
import { OrdersCard, PayoutSetupCard, ProjectLedgerCard } from './Earnings';
import { CURRENCY, minorDecimals } from '../../../src/contracts/commerce.ts';

type By = 'day' | 'month' | 'year';
type Days = '7' | '30' | '90' | '365';
interface RevenueRow { period: string; games: number; skills: number; gross: number; fees: number; net: number }
interface RevenueWindowTotals { n: number; gross: number; fees: number; net: number }
interface RevenueAllTimeTotals { sales: number; gross: number; fees: number; net: number; refunded: number }
interface RevenueTotals { n: number; gross: number; fees: number; net: number; refunded: number }
interface RevenueData {
  project: { id: string; title: string; slug: string; status: string; price_cents: number; skill_price_cents: number; cover: string | null };
  mine?: boolean;
  by: By;
  days: number;
  game: RevenueTotals;
  skill: RevenueTotals;
  rows: RevenueRow[];
  summary?: {
    in_window?: RevenueWindowTotals;
    all_time?: RevenueAllTimeTotals;
  };
  currency?: string;
}
const BY = () => [['day', t('Daily', '按日')], ['month', t('Monthly', '按月')], ['year', t('Yearly', '按年')]] as [By, string][];
const DAYS = () => [['7', t('7 days', '7 天')], ['30', t('30 days', '30 天')], ['90', t('90 days', '90 天')], ['365', t('365 days', '365 天')]] as [Days, string][];
const HEAD = () => [t('Period', '时间'), t('Game sales', '游戏销量'), t('Skill sales', '技能销量'), t('Buyers paid', '买家支付'), t('Platform fees', '平台抽成'), t('To you', '归你所得')];
const NOTE = () => t('Amounts are in pounds (GBP). Days, months and years follow your own time zone. Sales refunded or disputed since are not counted. “To you” is your share after the platform commission; no payment fee is deducted from it.', '金额以英镑（GBP）计。日、月、年按你所在的时区划分。已退款或有争议的销售不计入。“归你所得”是扣除平台抽成后的分成，不再扣除任何支付手续费。');

// amounts in the CSV: major units of the row's own currency (GBP pence → pounds), never US dollars (audit R18)
const major = (minor: number, currency = CURRENCY) => {
  const exp = minorDecimals(currency);
  return ((minor || 0) / 10 ** exp).toFixed(exp);
};
const cell = (v: unknown) => {
  const raw = String(v ?? '');
  const s = /^[=+\-@\t\r]/.test(raw) ? "'" + raw : raw;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
function downloadCsvBlob(name: string, blob: Blob) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
function saveCsv(name: string, rows: unknown[][]) {
  // a BOM so spreadsheet apps read the titles as UTF-8
  downloadCsvBlob(name, new Blob(['﻿' + rows.map((r) => r.map(cell).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' }));
}
const fileSlug = (s: string) => (s || 'game').replace(/[^a-z0-9-]+/gi, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'game';

const periodTitle = (by: By) => (by === 'day' ? t('By day', '按日明细') : by === 'month' ? t('By month', '按月明细') : t('By year', '按年明细'));
const windowText = (by: By, days: Days) => (by === 'day' ? t('last {days} days', '最近 {days} 天', { days }) : by === 'month' ? t('last 12 months', '最近 12 个月') : t('all years', '全部年份'));

function Header({ id, project, mine = true }: { id: string; project?: any; mine?: boolean }) {
  return (
    <div className="ap-head">
      {project ? <ProjectIdentity compact project={project} badge={<StatusBadge status={project.status} />} subtitle={t('Sales data', '销售数据')} />
        : <ProjectIdentity compact title={<SkT w={240} />} badge={<Sk kind="tag" className="sk-badge" />} subtitle={t('Sales data', '销售数据')} />}
      {project ? (
        <div className="acts">
          {project.status === 'live' && <Button to={`/g/${project.slug}`}><Icon kind="eye" />{t('Store page', '商店页面')}</Button>}
          {mine && <Button to="/console/earnings">{t('All sales', '全部销售')}</Button>}
        </div>
      ) : (
        <div className="acts"><SkBtn w={120} /><SkBtn w={100} /></div>
      )}
    </div>
  );
}

function RevenueWindowSkeleton({ by = 'day', days = '30' }: { by?: By; days?: Days }) {
  const windowName = windowText(by, days);
  const [r0, r1, r2] = t('{amount} all time · {refunded} refunded', '累计 {amount} · {refunded} 笔已退款', { amount: '\0', refunded: '\0' }).split('\0');
  return (
    <>
      <div className="ap-stats">
        <Stat label={t('Sales', '销量')} value={<SkT w={48} />} sub={<SkT w={100} />} />
        <Stat label={t('Buyers paid', '买家支付')} value={<SkT w={64} />} sub={<SkT w={100} />} />
        <Stat label={t('Platform fees', '平台抽成')} value={<SkT w={56} />} sub={windowName} />
        <Stat tone="accent" label={t('To you', '归你所得')} value={<SkT w={64} />} sub={<>{r0}<SkT w={44} />{r1}<SkT w={14} />{r2}</>} />
      </div>
      <section className="ap-sec">
        <header>
          <h2>{t('Sales over time', '销售趋势')}</h2>
          <span className="hc-spacer" />
          <span className="hc-small">{windowName}</span>
        </header>
        <div className="ap-panel">
          <div className="hc-col" style={{ gap: 20 }}>
            <ChartBlock label={t('To you', '归你所得')} value={<SkT w={56} />}><SkBars /></ChartBlock>
            <ChartBlock label={t('Sales', '销量')} value={<SkT w={44} />}><SkBars height={140} /></ChartBlock>
          </div>
        </div>
        <p className="hc-small">{NOTE()}</p>
      </section>
      <section className="ap-sec">
        <header>
          <h2>{periodTitle(by)}</h2>
          <span className="hc-spacer" />
          <SkBtn size="sm" w={116} />
        </header>
        <SkTable rows={5} head={HEAD()} num={[1, 2, 3, 4, 5]} />
      </section>
    </>
  );
}

export function RevenueSkeleton({ id, by = 'day', days = '30', project, mine = true }: { id: string; by?: By; days?: Days; project?: any; mine?: boolean }) {
  return (
    <Skeleton className="hc-col" style={{ gap: 24 }}>
      <Header id={id} project={project} mine={mine} />
      <div className="hc-row wrap">
        <Segmented label={t('Group by', '统计方式')} value={by} onChange={() => {}} options={BY()} />
        {by === 'day' && <Segmented label={t('Window', '时间范围')} value={days} onChange={() => {}} options={DAYS()} />}
      </div>
      <RevenueWindowSkeleton by={by} days={days} />
      <ProjectLedgerCard project={id} pending bare />
      <OrdersCard stamp={0} project={id} pending bare actions={<SkBtn size="sm" w={168} />} />
    </Skeleton>
  );
}

export function Revenue({ id }: { id: string }) {
  const [by, setBy] = useState<By>('day');
  const [days, setDays] = useState<Days>('30');
  const tz = new Date().getTimezoneOffset();
  const { data, error, loading, stale, reload } = useData<RevenueData>(`/console/projects/${id}/revenue?by=${by}&days=${days}&tz=${tz}`);
  const rows = ((data?.rows || []) as RevenueRow[]).slice().reverse(); // newest first in the table
  const pg = useClientPage<RevenueRow>(rows, 15, [id, by, days]);
  const { busy, act } = useAct();

  const controls = (
    <div className="hc-row wrap">
      <Segmented label={t('Group by', '统计方式')} value={by} onChange={setBy} options={BY()} />
      {by === 'day' && <Segmented label={t('Window', '时间范围')} value={days} onChange={setDays} options={DAYS()} />}
    </div>
  );

  if (error && (!data || stale)) return <div className="ap-page"><Fail error={error} retry={reload} /></div>;
  if (loading && !data) return <RevenueSkeleton id={id} by={by} days={days} />;

  const d = data!;
  const p = d.project, g = d.game, s = d.skill;
  const all = d.rows;
  const inWindow: RevenueWindowTotals = d.summary?.in_window ?? all.reduce((a, r) => ({ n: a.n + r.games + r.skills, gross: a.gross + r.gross, fees: a.fees + r.fees, net: a.net + r.net }), { n: 0, gross: 0, fees: 0, net: 0 });
  const allTime: RevenueAllTimeTotals = d.summary?.all_time ?? {
    sales: g.n + s.n,
    gross: g.gross + s.gross,
    fees: (g.fees || 0) + (s.fees || 0),
    net: g.net + s.net,
    refunded: g.refunded + s.refunded,
  };
  const label = (period: string) => (by === 'day' ? period.slice(5) : period);
  const windowName = windowText(by, days);
  const ever = allTime.sales;

  const exportTable = () => saveCsv(`${fileSlug(p.slug)}-sales-${by}${by === 'day' ? `-${days}d` : ''}.csv`, [
    ['period', 'game_sales', 'skill_sales', 'buyers_paid_gbp', 'platform_fees_gbp', 'to_you_gbp'],
    ...all.map((r) => [r.period, r.games, r.skills, major(r.gross), major(r.fees), major(r.net)]),
  ]);
  // Stream full order export from server CSV endpoint (columns: 'order_id', 'project_id', 'title', 'item', 'gift', 'status', 'currency', 'price', 'platform_fee', 'to_you', 'created_at', 'refunded_at').
  const exportOrders = () => act('orders', async () => {
    const res = await fetch(`/api/console/projects/${encodeURIComponent(id)}/revenue/orders.csv`, { credentials: 'same-origin' });
    if (!res.ok) {
      const j = await res.json().catch(() => ({})) as { error?: string; key?: string; params?: Record<string, string> };
      throw new Error(await errorMessage(j, res.status));
    }
    downloadCsvBlob(`${fileSlug(p.slug)}-orders.csv`, await res.blob());
  });

  return (
    <div className="hc-col" style={{ gap: 24 }}>
      <Header id={id} project={p} mine={data?.mine !== false} />
      {controls}

      {stale ? (
        <Skeleton className="hc-col" style={{ gap: 24 }}><RevenueWindowSkeleton by={by} days={days} /></Skeleton>
      ) : (
        <>
          <div className="ap-stats">
            <Stat label={t('Sales', '销量')} value={num(inWindow.n)} sub={t('{n} all time', '累计 {n}', { n: num(ever) })} />
            <Stat label={t('Buyers paid', '买家支付')} value={gbp(inWindow.gross)} sub={t('{amount} all time', '累计 {amount}', { amount: gbp(allTime.gross) })} />
            <Stat label={t('Platform fees', '平台抽成')} value={gbp(inWindow.fees)} sub={windowName} />
            <Stat tone="accent" label={t('To you', '归你所得')} value={gbp(inWindow.net)} sub={t('{amount} all time · {refunded} refunded', '累计 {amount} · {refunded} 笔已退款', { amount: gbp(allTime.net), refunded: num(allTime.refunded) })} />
          </div>

          {!ever && !g.refunded && !s.refunded ? (
            <div className="ap-panel">
              <EmptyState title={t('No sales yet', '还没有销售')}>
                {p.price_cents > 0 || p.skill_price_cents > 0 ? t('Every sale of this game and its build skill shows up here by day, month and year.', '这款游戏及其构建技能的每笔销售都会按日、月、年显示在这里。') : t('This game is free. Set a price on its Sales and pricing tab to start selling.', '这款游戏是免费的。在“销售与定价”标签页设置价格即可开始销售。')}
              </EmptyState>
            </div>
          ) : (
            <>
              <section className="ap-sec">
                <header>
                  <h2>{t('Sales over time', '销售趋势')}</h2>
                  <span className="hc-spacer" />
                  <span className="hc-small">{windowName}</span>
                </header>
                <div className="ap-panel">
                  <div className="hc-col" style={{ gap: 20 }}>
                    <ChartBlock label={t('To you', '归你所得')} value={gbp(inWindow.net)}>
                      <Bars data={all.map((r) => ({ label: label(r.period), value: r.net }))} tip={(d) => `${d.label} · ${gbp(d.value)}`} />
                    </ChartBlock>
                    <ChartBlock label={t('Sales', '销量')} value={num(inWindow.n)}>
                      <Bars data={all.map((r) => ({ label: label(r.period), value: r.games + r.skills }))} tip={(d) => `${d.label} · ${d.value}`} height={140} />
                    </ChartBlock>
                  </div>
                </div>
                <p className="hc-small">{NOTE()}</p>
              </section>

              <section className="ap-sec">
                <header>
                  <h2>{periodTitle(by)}</h2>
                  <span className="hc-spacer" />
                  <Button size="sm" onClick={exportTable}><Icon kind="download" />{t('Export CSV', '导出 CSV')}</Button>
                </header>
                <Table>
                  <thead><tr>{HEAD().map((h, i) => <th key={i} className={i ? 'n' : undefined}>{h}</th>)}</tr></thead>
                  <tbody>{pg.slice.map((r: any) => (
                    <tr key={r.period} className={r.games + r.skills ? undefined : 'hc-mute'}>
                      <td className="num">{r.period}</td>
                      <td className="n">{r.games}</td>
                      <td className="n">{r.skills}</td>
                      <td className="n">{gbp(r.gross)}</td>
                      <td className="n">{gbp(r.fees)}</td>
                      <td className="n" style={r.net ? { fontWeight: 700 } : undefined}>{gbp(r.net)}</td>
                    </tr>
                  ))}</tbody>
                </Table>
                <ListPager flush page={pg.page} total={pg.total} perPage={pg.perPage} onPage={pg.setPage} />
              </section>
            </>
          )}
        </>
      )}

      {(ever > 0 || g.refunded > 0 || s.refunded > 0) && (
        <>
          <ProjectLedgerCard project={id} />
          <OrdersCard stamp={0} project={id} actions={<Button size="sm" loading={busy === 'orders'} onClick={() => void exportOrders()}><Icon kind="download" />{t('Export all orders (CSV)', '导出全部订单 (CSV)')}</Button>} />
        </>
      )}
      <PayoutSetupCard project={id} />
    </div>
  );
}

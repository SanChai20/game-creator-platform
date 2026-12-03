// The buyer's purchase history: every game and build skill they bought, newest first. Each game purchase carries its
// Refund button (enabled, or greyed out with every reason it cannot be refunded); build skills are final and say so.
import { useEffect, useState } from 'react';
import { artStyle, Fail, Link, date, price, t, useData } from '../lib';
import { Badge, Button, Card, EmptyState, KeyValue, ListPager, PageHeader, Segmented, StatusBadge, Table } from '../ui';
import { Sk, Skeleton, SkT } from '../ui/skeleton';
import { RefundBox, TIMELINE, policyLine, type RefundState } from '../refund-ui';

const PER = 20;

interface Purchase { id: string; item: 'game' | 'skill'; title: string; slug: string; price_cents: number; status: string; gift: boolean; gifted_by?: { id: string; name: string } | null; created_at: number; refunded_at: number | null; refund: RefundState | null }
interface Data { purchases: Purchase[]; total: number; page: number; per_page: number; pages: number; policy: { window_hours: number; max_play_minutes: number } }

const PolicyRest = () => <>{t('Build skills are non-refundable.', '构建技能不可退款。')} {t('Gifts are non-refundable.', '赠送的游戏不可退款。')} <Link to="/legal/refunds">{t('Refund policy', '退款政策')}</Link></>;

/** Purchases while they load: the header (the refund window is the platform's, so it is still on its way) and rows. */
export const PurchasesSkeleton = () => (
  <Skeleton className="wrap page purchases">
    <PageHeader back={{ to: '/library', label: t('Library', '游戏库') }} title={t('Purchases and refunds', '购买记录与退款')} sub={<><SkT w="min(520px, 80%)" /> <PolicyRest /></>} />
    <Card><ul className="purchase-list">{[0, 1, 2, 3].map((i) => (
      <li key={i} className="purchase-row">
        <div className="purchase-main"><b><SkT w={130 + (i * 37) % 80} /></b><div className="mute fs-sm"><SkT w={120} /></div></div>
        <div className="purchase-state"><Sk kind="tag" className="sk-badge" /></div>
        <div className="purchase-act"><span className="dim fs-sm"><SkT w={90} /></span></div>
      </li>
    ))}</ul></Card>
  </Skeleton>
);

export function Purchases() {
  const [page, setPage] = useState(1);
  const [statusF, setStatusF] = useState<'all' | 'paid' | 'refunded'>('all');
  const [selId, setSelId] = useState<string | null>(null);
  const { data, error, loading, reload } = useData<Data>(`/me/purchases?page=${page}&per_page=${PER}`);
  useEffect(() => { if (data && page > data.pages) setPage(data.pages); }, [data, page]);
  if (error && !data) return <div className="wrap page"><Fail error={error} retry={reload} /></div>;
  if (loading && !data) return <PurchasesSkeleton />;
  const d = data!, policy = { window_hours: d.policy.window_hours, max_play_seconds: d.policy.max_play_minutes * 60 };
  const rows = d.purchases.filter((x) => statusF === 'all' ? true : statusF === 'refunded' ? x.status === 'refunded' : x.status !== 'refunded');
  const sel = rows.find((x) => x.id === selId) || rows[0] || null;
  return (
    <div className="wrap page purchases">
      <PageHeader back={{ to: '/library', label: t('Library', '游戏库') }} title={t('Purchases and refunds', '购买记录与退款')}
        actions={<Segmented label={t('Filter transactions', '筛选交易')} value={statusF} onChange={(v) => { setStatusF(v); setSelId(null); }} options={[['all', t('All transactions', '全部交易')], ['paid', t('Completed', '已完成')], ['refunded', t('Refunded', '已退款')]]} />}
        sub={<>{policyLine(policy)} <PolicyRest /></>} />
      {!d.total && !d.purchases.length ? (
        <EmptyState title={t('No purchases yet', '还没有购买记录')} action={<Button to="/" variant="primary">{t('Find a game', '去找游戏')}</Button>}>{t('Games and build skills you buy are listed here, with their refunds.', '你购买的游戏和构建技能会列在这里，退款也在这里办理。')}</EmptyState>
      ) : (
        <div className="purch-grid">
          <div className="purch-list surface">
            <h2>{t('Purchase history', '购买记录')}</h2>
            <div className="table-wrap"><Table>
              <thead><tr><th>{t('Date', '日期')}</th><th>{t('Game', '游戏')}</th><th className="n">{t('Amount', '金额')}</th><th>{t('Status', '状态')}</th><th /></tr></thead>
              <tbody>{rows.map((x) => (
                <tr key={x.id} className={'purch-row' + (sel?.id === x.id ? ' on' : '')} onClick={() => setSelId(x.id)}>
                  <td className="mute fs-sm">{date(x.created_at)}</td>
                  <td><b>{x.title}</b>{x.item === 'skill' && <> <Badge dot={false} tone="accent">{t('Build skill', '构建技能')}</Badge></>}</td>
                  <td className="n">{x.gift ? t('Gift', '礼物') : price(x.price_cents)}</td>
                  <td><StatusBadge status={x.status === 'dispute_won' ? 'paid' : x.status} /></td>
                  <td className="n"><span className="mute fs-sm" style={{ fontWeight: 600 }}>{t('View', '查看')}</span></td>
                </tr>
              ))}</tbody>
            </Table></div>
            {!rows.length && <p className="mute fs-sm" style={{ padding: '16px 0' }}>{t('No transactions match this filter.', '没有符合该筛选条件的交易。')}</p>}
            <ListPager flush page={page} total={d.total} perPage={d.per_page || PER} onPage={(p) => { setPage(p); setSelId(null); scrollTo({ top: 0 }); }} />
          </div>
          {sel && (
            <aside className="purch-detail surface">
              <h2>{t('Order details', '订单详情')}</h2>
              <div className="purch-shot" style={artStyle(sel.slug)}><span className="mono-title">{sel.title}</span></div>
              <div>
                <Link to={sel.item === 'skill' ? `/creator-store/${sel.slug}` : `/g/${sel.slug}`} style={{ fontSize: 18, fontWeight: 800 }}>{sel.title}</Link>
                {sel.gifted_by && <p className="mute fs-sm" style={{ marginTop: 4 }}>{t('Gift from {name}', '来自 {name} 的礼物', { name: sel.gifted_by.name })}</p>}
              </div>
              <KeyValue items={[
                [t('Order ID', '订单编号'), <span className="mono">{sel.id.slice(0, 14)}</span>],
                [t('Amount', '支付金额'), sel.gift ? t('Gift', '礼物') : price(sel.price_cents)],
                [t('Status', '状态'), <StatusBadge status={sel.status === 'dispute_won' ? 'paid' : sel.status} />],
                [t('Date', '日期'), date(sel.created_at)],
                ...(sel.refunded_at ? [[t('Refunded', '退款时间'), date(sel.refunded_at)] as [string, any]] : []),
              ]} />
              <div className="purchase-act">
                {sel.item === 'skill' ? <span className="dim fs-sm">{t('Non-refundable', '不可退款')}</span>
                  : sel.status === 'refunded' ? (sel.refunded_at && Date.now() - sel.refunded_at < 14 * 86400000 ? <span className="dim fs-sm">{TIMELINE()}</span> : null)
                  : sel.refund ? <RefundBox st={sel.refund} title={sel.title} onDone={reload} compact /> : null}
              </div>
            </aside>
          )}
        </div>
      )}
    </div>
  );
}

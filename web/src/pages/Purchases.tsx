// The buyer's purchase history: every game and build skill they bought, newest first. Each game purchase carries its
// Refund button (enabled, or greyed out with every reason it cannot be refunded); build skills are final and say so.
import { useEffect, useState } from 'react';
import { Fail, Link, date, price, t, useData } from '../lib';
import { Badge, Button, EmptyState, Icon, ListPager, Segmented, StatusBadge, keyStyle } from '../ui';
import { Sk, Skeleton, SkT } from '../ui/skeleton';
import { RefundBox, TIMELINE, policyLine, type RefundState } from '../refund-ui';

const PER = 20;

interface Purchase { id: string; item: 'game' | 'skill'; title: string; slug: string; price_cents: number; status: string; gift: boolean; gifted_by?: { id: string; name: string } | null; created_at: number; refunded_at: number | null; refund: RefundState | null }
interface Data { purchases: Purchase[]; total: number; page: number; per_page: number; pages: number; policy: { window_hours: number; max_play_minutes: number } }

const PolicyRest = () => <>{t('Build skills are non-refundable.', '构建技能不可退款。')} {t('Gifts are non-refundable.', '赠送的游戏不可退款。')} <Link className="hc-link" to="/legal/refunds">{t('Refund policy', '退款政策')}</Link></>;

/** Purchases while they load: the hero and receipt rows. */
export const PurchasesSkeleton = () => (
  <Skeleton className="hc-col" style={{ gap: 'var(--section-gap)' }}>
    <section className="pl-hero">
      <h1 className="hc-display">{t('Purchases and refunds', '购买记录与退款')}</h1>
      <p><SkT w="min(520px, 80%)" /> <PolicyRest /></p>
    </section>
    <div className="pl-receipts">
      {[0, 1, 2, 3].map((i) => (
        <div key={i} className="pl-receipt">
          <span className="hc-thumb sk" />
          <div><b><SkT w={140 + (i * 37) % 80} /></b><small><SkT w={130} /></small></div>
          <Sk kind="tag" className="sk-badge" />
          <span className="amt"><SkT w={54} /></span>
        </div>
      ))}
    </div>
  </Skeleton>
);

export function Purchases() {
  const [page, setPage] = useState(1);
  const [statusF, setStatusF] = useState<'all' | 'paid' | 'refunded'>('all');
  const [selId, setSelId] = useState<string | null>(null);
  const { data, error, loading, reload } = useData<Data>(`/me/purchases?page=${page}&per_page=${PER}`);
  useEffect(() => { if (data && page > data.pages) setPage(data.pages); }, [data, page]);
  if (error && !data) return <div className="pl-hero"><Fail error={error} retry={reload} /></div>;
  if (loading && !data) return <PurchasesSkeleton />;
  const d = data!, policy = { window_hours: d.policy.window_hours, max_play_seconds: d.policy.max_play_minutes * 60 };
  const rows = d.purchases.filter((x) => statusF === 'all' ? true : statusF === 'refunded' ? x.status === 'refunded' : x.status !== 'refunded');
  const sel = rows.find((x) => x.id === selId) || rows[0] || null;

  return (
    <div className="hc-col" style={{ gap: 'var(--section-gap)' }}>
      <section className="pl-hero">
        <div className="hc-row">
          <Button to="/library" variant="ghost" size="sm">← {t('Library', '游戏库')}</Button>
        </div>
        <h1 className="hc-display">{t('Purchases and refunds', '购买记录与退款')}</h1>
        <p>{policyLine(policy)} <PolicyRest /></p>
      </section>

      {!d.total && !d.purchases.length ? (
        <EmptyState icon={<Icon kind="ticket" />} title={t('No purchases yet', '还没有购买记录')} action={<Button to="/" variant="ink">{t('Find a game', '去找游戏')}</Button>}>
          {t('Games and build skills you buy are listed here, with their refunds.', '你购买的游戏和构建技能会列在这里，退款也在这里办理。')}
        </EmptyState>
      ) : (
        <section className="pl-sec">
          <div className="pl-filters">
            <Segmented
              label={t('Filter transactions', '筛选交易')}
              value={statusF}
              onChange={(v) => { setStatusF(v); setSelId(null); }}
              options={[
                ['all', t('All transactions', '全部交易')],
                ['paid', t('Completed', '已完成')],
                ['refunded', t('Refunded', '已退款')],
              ]}
            />
          </div>

          <div className="pl-cols">
            <div className="hc-col" style={{ gap: 16 }}>
              <div className="pl-receipts">
                {rows.map((x) => {
                  const ks = keyStyle(x.slug);
                  const active = sel?.id === x.id;
                  return (
                    <button
                      key={x.id}
                      type="button"
                      className="pl-receipt"
                      style={{
                        ...ks,
                        textAlign: 'left',
                        cursor: 'pointer',
                        background: active ? 'var(--rise)' : 'var(--surface)',
                        boxShadow: active ? 'inset 0 0 0 2px var(--text)' : undefined,
                      }}
                      onClick={() => setSelId(x.id)}
                      aria-current={active ? 'true' : undefined}
                    >
                      <span className="hc-thumb" style={{ ...ks, display: 'grid', placeItems: 'center' }}>
                        <b style={{ color: 'var(--on-key)', fontFamily: 'var(--font-display)', fontSize: 22 }}>{(x.title || '?').slice(0, 1).toUpperCase()}</b>
                      </span>
                      <div style={{ minWidth: 0 }}>
                        <b>{x.title}</b>
                        <small>
                          {date(x.created_at)}
                          {x.item === 'skill' ? ` · ${t('Build skill', '构建技能')}` : ''}
                          {x.gifted_by ? ` · ${t('Gift from {name}', '来自 {name} 的礼物', { name: x.gifted_by.name })}` : ''}
                        </small>
                      </div>
                      <StatusBadge status={x.status === 'dispute_won' ? 'paid' : x.status} />
                      <span className="amt">{x.gift ? t('Gift', '礼物') : (x.status === 'refunded' ? `-${price(x.price_cents)}` : price(x.price_cents))}</span>
                    </button>
                  );
                })}
              </div>
              {!rows.length && <p className="hc-mute">{t('No transactions match this filter.', '没有符合该筛选条件的交易。')}</p>}
              <ListPager flush page={page} total={d.total} perPage={d.per_page || PER} onPage={(p) => { setPage(p); setSelId(null); scrollTo({ top: 0 }); }} />
            </div>

            {sel && (
              <aside>
                <div className="hc-surface hc-pad hc-col" style={{ gap: 20 }}>
                  <div className="pl-gift" style={{ ...keyStyle(sel.slug), width: '100%', padding: 24, aspectRatio: '16 / 9' }}>
                    <span className="hc-row" style={{ gap: 8 }}>
                      {sel.item === 'skill' && <Badge style={{ background: 'rgb(0 0 0 / .2)', color: 'inherit' }}>{t('Build skill', '构建技能')}</Badge>}
                      {sel.gift && <Badge style={{ background: 'rgb(0 0 0 / .2)', color: 'inherit' }}>{t('Gift', '礼物')}</Badge>}
                    </span>
                    <b style={{ fontSize: 'clamp(22px, 2.4vw, 30px)' }}>{sel.title}</b>
                  </div>

                  <div>
                    <Link to={sel.item === 'skill' ? `/creator-store/${sel.slug}` : `/g/${sel.slug}`} className="hc-link" style={{ fontSize: 18, fontWeight: 800 }}>
                      {sel.title}
                    </Link>
                    {sel.gifted_by && <p className="hc-mute hc-small" style={{ marginTop: 4 }}>{t('Gift from {name}', '来自 {name} 的礼物', { name: sel.gifted_by.name })}</p>}
                  </div>

                  <dl className="pl-facts">
                    <div><dt>{t('Order ID', '订单编号')}</dt><dd className="hc-code">{sel.id.slice(0, 14)}</dd></div>
                    <div><dt>{t('Amount', '支付金额')}</dt><dd>{sel.gift ? t('Gift', '礼物') : price(sel.price_cents)}</dd></div>
                    <div><dt>{t('Status', '状态')}</dt><dd><StatusBadge status={sel.status === 'dispute_won' ? 'paid' : sel.status} /></dd></div>
                    <div><dt>{t('Date', '日期')}</dt><dd>{date(sel.created_at)}</dd></div>
                    {sel.refunded_at && <div><dt>{t('Refunded', '退款时间')}</dt><dd>{date(sel.refunded_at)}</dd></div>}
                  </dl>

                  <div>
                    {sel.item === 'skill' ? <span className="hc-small">{t('Non-refundable', '不可退款')}</span>
                      : sel.status === 'refunded' ? (sel.refunded_at && Date.now() - sel.refunded_at < 14 * 86400000 ? <span className="hc-small">{TIMELINE()}</span> : null)
                      : sel.refund ? <RefundBox st={sel.refund} title={sel.title} onDone={reload} compact /> : null}
                  </div>
                </div>
              </aside>
            )}
          </div>
        </section>
      )}
    </div>
  );
}

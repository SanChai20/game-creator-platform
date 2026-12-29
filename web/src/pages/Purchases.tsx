// The buyer's purchase history: every game and build skill they bought, newest first. Each game purchase carries its
// Refund button (enabled, or greyed out with every reason it cannot be refunded); build skills are final and say so.
import { useEffect, useState } from 'react';
import { Fail, Link, date, price, query, t, useData } from '../lib';
import { Badge, Button, EmptyState, Icon, ListPager, Modal, Segmented, StatusBadge, keyStyle } from '../ui';
import { Sk, Skeleton, SkT } from '../ui/skeleton';
import { RefundBox, TIMELINE, policyLine, type RefundState } from '../refund-ui';
import { ChatDialog } from '../purchase-help-ui';
import { DEFAULT_REFUND_MAX_PLAY_MINUTES, DEFAULT_REFUND_WINDOW_HOURS, REFUND_SETTLEMENT_WAIT_DAYS, type PurchaseFilterStatus } from '../../../src/contracts/commerce.ts';

const PER = 20;

interface Purchase { id: string; item: 'game' | 'skill'; title: string; slug: string; price_cents: number; status: string; gift: boolean; gifted_by?: { id: string; name: string } | null; gifted_to?: { id: string; name: string } | null; takedown_refund?: boolean; created_at: number; refunded_at: number | null; refund_timeline_active?: boolean; refund: RefundState | null; help?: { id: string; status: 'open' | 'escalated' | 'resolved'; last_from: string } | null }
interface Data { purchases: Purchase[]; total: number; page: number; per_page: number; pages: number; policy: { window_hours: number; max_play_minutes: number } }

const PolicyRest = () => <>{t('Build skills are non-refundable.', '构建技能不可退款。')} {t('Gifts are non-refundable.', '赠送的游戏不可退款。')} <Link className="hc-link" to="/legal/refunds">{t('Refund policy', '退款政策')}</Link></>;
const filters = (): [PurchaseFilterStatus, string][] => [
  ['all', t('All transactions', '全部交易')],
  ['paid', t('Completed', '已完成')],
  ['refunded', t('Refunded', '已退款')],
];
function purchaseBadge(status: string, refundStatus?: string | null) {
  if (status === 'paid' && refundStatus === 'refunding') return <Badge tone="warn">{t('Refund processing', '退款处理中')}</Badge>;
  if (status === 'dispute_won' || status === 'won_duplicate') return <StatusBadge status="paid" />;
  if (status === 'dispute_lost') return <Badge tone="bad">{t('Payment reversed', '款项已退回')}</Badge>;
  return <StatusBadge status={status} />;
}

function PurchasesHero({ policy }: { policy?: Parameters<typeof policyLine>[0] }) {
  // Use the default policy only as an invisible measuring line until this buyer's policy arrives.
  const summary = policyLine(policy ?? { window_hours: DEFAULT_REFUND_WINDOW_HOURS, max_play_seconds: DEFAULT_REFUND_MAX_PLAY_MINUTES * 60 });
  return (
    <section className="pl-hero">
      <div className="hc-row"><Button to="/library" variant="ghost" size="sm">← {t('Library', '游戏库')}</Button></div>
      <h1 className="hc-display">{t('Purchases and refunds', '购买记录与退款')}</h1>
      <p>{policy ? summary : <span className="pl-sk-inline" aria-hidden="true">{summary}</span>} <PolicyRest /></p>
    </section>
  );
}

/** Purchases while they load: the hero and receipt rows. */
export const PurchasesSkeleton = () => (
  <Skeleton className="hc-col" style={{ gap: 'var(--section-gap)' }}>
    <PurchasesHero />
    <section className="pl-sec">
      <div className="pl-filters"><div className="seg hc-seg wrapx" aria-hidden="true">
        {filters().map(([k, label], i) => <button key={k} type="button" disabled aria-pressed={i === 0} className={i === 0 ? 'on' : ''}>{label}</button>)}
      </div></div>
      <div className="pl-receipts">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="pl-receipt">
            <span className="hc-thumb sk" />
            <div><b><SkT w={140 + (i * 37) % 80} /></b><small><SkT w={130} /></small></div>
            <Sk kind="tag" className="hc-badge sk-badge" />
            <span className="amt"><SkT w={54} /></span>
          </div>
        ))}
      </div>
    </section>
  </Skeleton>
);

export function Purchases() {
  const [page, setPage] = useState(1);
  const [statusF, setStatusF] = useState<PurchaseFilterStatus>('all');
  // an email about a purchase conversation links here with ?case=<purchase id>: that purchase opens
  const [selId, setSelId] = useState<string | null>(null);
  // a purchase help link opens the conversation with ?case=<purchase id>
  const [chat, setChat] = useState<{ id: string; title: string } | null>(() => { const id = query().get('case'); return id ? { id, title: '' } : null; });
  const { data, error, loading, reload } = useData<Data>(`/me/purchases?page=${page}&per_page=${PER}${statusF !== 'all' ? `&status=${statusF}` : ''}`);
  useEffect(() => { if (data && page > data.pages) setPage(data.pages); }, [data, page]);
  if (error && !data) return <div className="pl-hero"><Fail error={error} retry={reload} /></div>;
  if (loading && !data) return <PurchasesSkeleton />;
  const d = data!, policy = { window_hours: d.policy?.window_hours ?? DEFAULT_REFUND_WINDOW_HOURS, max_play_seconds: (d.policy?.max_play_minutes ?? DEFAULT_REFUND_MAX_PLAY_MINUTES) * 60 };
  const rows = d.purchases;
  const sel = d.purchases.find((x) => x.id === selId);

  const isEmpty = statusF === 'all' && !d.total && !d.purchases.length;

  return (
    <div className={isEmpty ? 'hc-col pl-purchases is-empty' : 'hc-col pl-purchases'} style={{ gap: isEmpty ? 'clamp(24px, 3vw, 40px)' : 'var(--section-gap)' }}>
      <PurchasesHero policy={policy} />

      {isEmpty ? (
        <EmptyState icon={<Icon kind="ticket" />} title={t('No purchases yet', '还没有购买记录')} action={<Button to="/" variant="ink">{t('Find a game', '去找游戏')}</Button>}>
          {t('Games and build skills you buy are listed here, with their refunds.', '你购买的游戏和构建技能会列在这里，退款也在这里办理。')}
        </EmptyState>
      ) : (
        <section className="pl-sec">
          <div className="pl-filters">
            <Segmented
              wrap
              label={t('Filter transactions', '筛选交易')}
              value={statusF}
              onChange={(v) => { setStatusF(v); setPage(1); setSelId(null); }}
              options={filters()}
            />
          </div>

          <div className="pl-receipts">
            {rows.map((x) => (
              <button key={x.id} type="button" className="pl-receipt" style={keyStyle(x.slug)} onClick={() => setSelId(x.id)} aria-haspopup="dialog">
                <span className="hc-thumb pl-receipt-fallback" aria-hidden="true">{(x.title || '?').slice(0, 1).toUpperCase()}</span>
                <div>
                  <b>{x.title}</b>
                  <small>
                    {date(x.created_at)}
                    {x.item === 'skill' ? ` · ${t('Build skill', '构建技能')}` : ''}
                    {x.gifted_by ? ` · ${t('Gift from {name}', '来自 {name} 的礼物', { name: x.gifted_by.name })}` : x.gifted_to ? ` · ${t('To {name}', '送给 {name}', { name: x.gifted_to.name })}` : ''}
                  </small>
                </div>
                {x.help && x.help.status !== 'resolved' && x.help.last_from !== 'buyer' ? <Badge tone="info">{t('New reply', '新回复')}</Badge> : purchaseBadge(x.status, x.refund?.request?.status)}
                <span className="amt">{x.takedown_refund ? `-${price(x.price_cents)}` : x.gift ? t('Gift', '礼物') : (x.status === 'refunded' || x.status === 'dispute_lost' ? `-${price(x.price_cents)}` : price(x.price_cents))}</span>
              </button>
            ))}
          </div>
          {!rows.length && <p className="hc-mute">{t('No transactions match this filter.', '没有符合该筛选条件的交易。')}</p>}
          <ListPager flush page={page} total={d.total} perPage={d.per_page || PER} onPage={(p) => { setPage(p); setSelId(null); scrollTo({ top: 0 }); }} />

          {chat && (
            <ChatDialog viewer="buyer" purchaseId={chat.id} title={chat.title || d.purchases.find((x) => x.id === chat.id)?.title || t('Your purchase', '你的购买')}
              onClose={() => { setChat(null); void reload(); }} onChanged={() => void reload()} />
          )}
          {sel && (
            <Modal title={<span className="pl-dialog-title">{sel.title}</span>} onClose={() => setSelId(null)}>
              <div className="hc-col" style={{ gap: 20 }}>
                {sel.gifted_by && <p className="hc-mute hc-small">{t('Gift from {name}', '来自 {name} 的礼物', { name: sel.gifted_by.name })}</p>}
                {sel.gifted_to && <p className="hc-mute hc-small">{t('To {name}', '送给 {name}', { name: sel.gifted_to.name })}</p>}
                <dl className="pl-facts">
                  <div><dt>{t('Order ID', '订单编号')}</dt><dd className="hc-code">{sel.id.slice(0, 14)}</dd></div>
                  <div><dt>{t('Amount', '支付金额')}</dt><dd>{sel.takedown_refund ? price(sel.price_cents) : sel.gift ? t('Gift', '礼物') : price(sel.price_cents)}</dd></div>
                  <div><dt>{t('Status', '状态')}</dt><dd>{purchaseBadge(sel.status, sel.refund?.request?.status)}</dd></div>
                  <div><dt>{t('Date', '日期')}</dt><dd>{date(sel.created_at)}</dd></div>
                  {sel.refunded_at && <div><dt>{t('Refunded', '退款时间')}</dt><dd>{date(sel.refunded_at)}</dd></div>}
                </dl>
                {sel.item === 'skill' ? <span className="hc-small">{t('Non-refundable', '不可退款')}</span>
                  : sel.status === 'dispute_lost' ? <span className="hc-small hc-mute">{t('This payment was reversed through your card issuer, so access was removed.', '该笔付款已通过发卡行退回，因此已移除访问权限。')}</span>
                  : sel.status === 'refunded' ? ((sel.refund_timeline_active ?? (!!sel.refunded_at && Date.now() - sel.refunded_at < REFUND_SETTLEMENT_WAIT_DAYS * 86400000)) ? <span className="hc-small">{TIMELINE()}</span> : null)
                  : sel.refund ? <RefundBox st={sel.refund} title={sel.title} onDone={reload} compact /> : null}
                {!sel.gifted_by && !sel.gifted_to && (
                  <div className="hc-row wrapx" style={{ gap: 8 }}>
                    <span className="hc-small hc-mute" style={{ flex: 1 }}>{sel.help ? t('Your purchase help', '订单帮助') : t('A problem with this purchase?', '这笔购买有问题？')}</span>
                    <Button size="sm" onClick={() => { setChat({ id: sel.id, title: sel.title }); setSelId(null); }}>
                      <Icon kind="send" />{sel.help ? (sel.help.status !== 'resolved' && sel.help.last_from !== 'buyer' ? t('Open conversation · new reply', '打开对话 · 有新回复') : t('Open conversation', '打开对话')) : t('Get help', '获取帮助')}
                    </Button>
                  </div>
                )}
                <div><Link to={sel.item === 'skill' ? `/creator-store/${sel.slug}` : `/g/${sel.slug}`} className="hc-link" onClick={() => setSelId(null)}>
                  {sel.item === 'skill' ? t('Open build skill', '打开构建技能') : t('Open game page', '前往游戏详情')}
                </Link></div>
              </div>
            </Modal>
          )}
        </section>
      )}
    </div>
  );
}

// Gifts between friends (src/gifts.ts): requests friends sent this player (gift it or decline), the player's own open
// requests (cancel), and the gifts they received and gave. Gifts are non-refundable.
import { useEffect, useState } from 'react';
import { Fail, Link, ago, api, date, price, t, useAct, useData } from '../lib';
import { Badge, Button, EmptyState, Icon, ListPager, Modal, Notice, keyStyle } from '../ui';
import { Skeleton, Sk, SkBtn, SkT } from '../ui/skeleton';
import { NON_REFUNDABLE, giveGift } from '../gift-ui';
import { useBuyConsent } from '../buy-consent';

const PER = 10;

interface Req { id: string; note: string | null; created_at: number; expires_at: number; friend: { id: string; name: string }; game: { id: string; slug: string; title: string; price_cents: number; sale_price_cents: number; sale_starts_at: number | null; sale_ends_at: number | null; live: boolean; age?: number | null; mature?: string[] }; owned: boolean }
interface Gift { id: string; order_id?: string | null; price_cents: number; status: string; dispute_open_at?: number | null; created_at: number; friend: { id: string; name: string }; game: { slug: string; title: string } }
/** What the game sells for now: its sale price while a sale runs (src/sales.ts saleOf). */
const priceNow = (g: Req['game']) => { const n = Date.now(); return g.sale_price_cents > 0 && g.sale_price_cents < g.price_cents && (g.sale_ends_at || 0) > n && (g.sale_starts_at || 0) <= n ? g.sale_price_cents : g.price_cents; };
interface Totals { incoming: number; outgoing: number; received: number; sent: number }
interface Data { enabled: boolean; per_page?: number; incoming: Req[]; outgoing: Req[]; received: Gift[]; sent: Gift[]; totals?: Totals }

const GiftsHero = () => (
  <section className="pl-hero">
    <div className="hc-row">
      <Button to="/library" variant="ghost" size="sm">← {t('Library', '游戏库')}</Button>
    </div>
    <h1 className="hc-display">{t('Gifts', '礼物')}</h1>
    <p>{t('Buy a game for a friend from its page, or ask a friend to gift you one. Gifts are only possible between friends.', '你可以在游戏页面为好友购买游戏，或请好友赠送给你。只有好友之间才能赠送。')} {t('Gifts are non-refundable.', '赠送的游戏不可退款。')}</p>
  </section>
);
const giftTabTitle = (tab: 'received' | 'sent') => tab === 'received' ? t('Gifts you received', '收到的礼物') : t('Gifts you gave', '送出的礼物');

/** Gifts while they load. */
export const GiftsSkeleton = () => (
  <Skeleton className="hc-col" style={{ gap: 'var(--section-gap)' }}>
    <GiftsHero />
    <div className="hc-col" style={{ gap: 36 }}>
      <div className="hc-tabs pl-tabs-wrap" role="tablist" aria-hidden="true">
        {(['received', 'sent'] as const).map((tab, i) => <button key={tab} type="button" role="tab" disabled aria-selected={i === 0}>{giftTabTitle(tab)}</button>)}
      </div>
      <section className="pl-sec">
        <div className="pl-task pl-gift-received">
          <div className="pl-gift" style={{ background: 'var(--surface)' }}>
            <b><SkT w="68%" /></b>
            <div><small><SkT w={150} /></small></div>
          </div>
          <SkBtn size="lg" w={170} />
        </div>
        <div className="pl-receipts">
          {[0, 1].map((i) => (
            <div key={i} className="pl-receipt">
              <span className="hc-thumb sk" />
              <div><b><SkT w={130 + i * 41} /></b><small><SkT w={150} /></small></div>
              <Sk kind="tag" className="hc-badge sk-badge" />
            </div>
          ))}
        </div>
      </section>
    </div>
  </Skeleton>
);

export function Gifts() {
  const [pg, setPg] = useState({ incoming: 1, outgoing: 1, received: 1, sent: 1 });
  const [tab, setTab] = useState<'received' | 'sent'>('received');
  const [selId, setSelId] = useState<string | null>(null);
  const path = `/me/gifts?incoming_page=${pg.incoming}&outgoing_page=${pg.outgoing}&received_page=${pg.received}&sent_page=${pg.sent}&per_page=${PER}`;
  const { data, error, loading, reload } = useData<Data>(path), { busy, act } = useAct();
  const consent = useBuyConsent();
  useEffect(() => {
    if (!data?.totals) return;
    const clamp = (cur: number, tot: number) => Math.min(cur, Math.max(1, Math.ceil(tot / PER)));
    const next = {
      incoming: clamp(pg.incoming, data.totals.incoming),
      outgoing: clamp(pg.outgoing, data.totals.outgoing),
      received: clamp(pg.received, data.totals.received),
      sent: clamp(pg.sent, data.totals.sent),
    };
    if (next.incoming !== pg.incoming || next.outgoing !== pg.outgoing || next.received !== pg.received || next.sent !== pg.sent) setPg(next);
  }, [data, pg]);
  if (error && !data) return <div className="pl-hero"><Fail error={error} retry={reload} /></div>;
  if (loading && !data) return <GiftsSkeleton />;
  const d = data!;
  const totals: Totals = d.totals || { incoming: d.incoming.length, outgoing: d.outgoing.length, received: d.received.length, sent: d.sent.length };
  const decline = (r: Req) => act('d' + r.id, async () => { await api(`/me/gifts/requests/${r.id}/decline`, { method: 'POST' }); await reload(); }, t('Declined. {name} was told.', '已拒绝，并已告知 {name}。', { name: r.friend.name }));
  const cancel = (r: Req) => act('c' + r.id, async () => { await api(`/me/gifts/requests/${r.id}`, { method: 'DELETE' }); await reload(); }, t('Request cancelled.', '请求已取消。'));
  const gift = async (r: Req) => { const isAdult = (r.game.age ?? 0) >= 18 || (r.game.mature?.length ?? 0) > 0; if (await consent.ask('gift', r.game.title, price(priceNow(r.game)), r.friend.name, isAdult)) void act('g' + r.id, () => giveGift(r.game.slug, r.friend.id, r.id)); };
  const empty = !totals.incoming && !totals.outgoing && !totals.received && !totals.sent;
  const activeList = tab === 'received' ? d.received : d.sent;
  const sel = activeList.find((x) => x.id === selId) || (tab === 'received' ? activeList[0] : null);

  return (
    <div className="hc-col" style={{ gap: 'var(--section-gap)' }}>
      <GiftsHero />
      {!d.enabled && <Notice tone="info">{t('Gifts are turned off on this platform right now.', '平台目前已关闭礼物功能。')}</Notice>}

      {empty ? (
        <EmptyState icon={<Icon kind="gift" />} title={t('No gifts yet', '还没有礼物')} action={<Button to="/" variant="ink">{t('Find a game', '去找游戏')}</Button>}>
          {t('Gift requests from friends and the gifts you give and receive show up here.', '好友的礼物请求，以及你赠送和收到的礼物都会显示在这里。')}
        </EmptyState>
      ) : (
        <div className="hc-col" style={{ gap: 36 }}>
          <div className="hc-tabs pl-tabs-wrap" role="tablist" aria-label={t('Gift type', '礼物分类')}>
            <button type="button" role="tab" aria-selected={tab === 'received'} onClick={() => { setTab('received'); setSelId(null); }}>
              {giftTabTitle('received')}{totals.received + totals.incoming ? ` ${totals.received + totals.incoming}` : ''}
            </button>
            <button type="button" role="tab" aria-selected={tab === 'sent'} onClick={() => { setTab('sent'); setSelId(null); }}>
              {giftTabTitle('sent')}{totals.sent + totals.outgoing ? ` ${totals.sent + totals.outgoing}` : ''}
            </button>
          </div>

          {tab === 'received' && totals.incoming > 0 && (
            <section className="pl-sec">
              <div className="pl-head">
                <h2 className="hc-display" style={{ fontSize: 'var(--fs-3xl)' }}>{t('Friends asking you', '好友的请求')}</h2>
                <p>{NON_REFUNDABLE()}</p>
              </div>
              <div className="hc-col" style={{ gap: 12 }}>
                {d.incoming.map((r) => {
                  const ks = keyStyle(r.game.slug);
                  return (
                    <div key={r.id} className="pl-lrow" style={ks}>
                      <span className="hc-thumb" style={{ ...ks, display: 'grid', placeItems: 'center' }}>
                        <Icon kind="gift" />
                      </span>
                      <div style={{ minWidth: 0 }}>
                        <b>{t('{name} would like {game}', '{name} 想要 {game}', { name: r.friend.name, game: r.game.title })}</b>
                        <small>
                          <Link className="hc-link" to={`/g/${r.game.slug}`}>{r.game.title}</Link> · {price(priceNow(r.game))} · {ago(r.created_at)}
                        </small>
                        {((r.game.age ?? 0) >= 18 || (r.game.mature?.length ?? 0) > 0) && (
                          <div className="hc-row wrap" style={{ marginTop: 6 }}>
                            <Badge tone="bad">{t('18+ · Adults only · Non-refundable', '18+ · 仅限成人 · 不可退款')}</Badge>
                          </div>
                        )}
                        {r.note && <p className="hc-small" style={{ marginTop: 6, color: 'var(--text-2)' }}>“{r.note}”</p>}
                      </div>
                      <div className="hc-row wrap">
                        {r.owned ? <Badge>{t('They have it now', '对方已拥有')}</Badge>
                          : <Button size="sm" variant="key" style={ks} onClick={() => void gift(r)} disabled={!d.enabled || !r.game.live || !!busy}>{t('Gift it · {price}', '赠送 · {price}', { price: price(priceNow(r.game)) })}</Button>}
                        <Button size="sm" variant="ghost" onClick={() => void decline(r)} disabled={!!busy}>{t('Decline', '拒绝')}</Button>
                      </div>
                    </div>
                  );
                })}
                <ListPager flush page={pg.incoming} total={totals.incoming} perPage={PER} onPage={(p) => setPg((s) => ({ ...s, incoming: p }))} />
              </div>
            </section>
          )}

          {tab === 'sent' && totals.outgoing > 0 && (
            <section className="pl-sec">
              <div className="pl-head">
                <h2 className="hc-display" style={{ fontSize: 'var(--fs-3xl)' }}>{t('Your requests', '你的请求')}</h2>
              </div>
              <div className="hc-col" style={{ gap: 12 }}>
                {d.outgoing.map((r) => {
                  const ks = keyStyle(r.game.slug);
                  return (
                    <div key={r.id} className="pl-lrow" style={ks}>
                      <span className="hc-thumb" style={{ ...ks, display: 'grid', placeItems: 'center' }}>
                        <Icon kind="gift" />
                      </span>
                      <div style={{ minWidth: 0 }}>
                        <b>{t('You asked {name} for {game}', '你向 {name} 请求了 {game}', { name: r.friend.name, game: r.game.title })}</b>
                        <small>{ago(r.created_at)} · {t('open until {when}', '有效期至 {when}', { when: date(r.expires_at) })}</small>
                      </div>
                      <Button size="sm" variant="ghost" onClick={() => void cancel(r)} disabled={!!busy}>{t('Cancel request', '取消请求')}</Button>
                    </div>
                  );
                })}
                <ListPager flush page={pg.outgoing} total={totals.outgoing} perPage={PER} onPage={(p) => setPg((s) => ({ ...s, outgoing: p }))} />
              </div>
            </section>
          )}

          {activeList.length > 0 ? (
            <section className="pl-sec">
              {sel && tab === 'received' && (
                <div className="pl-task pl-gift-received">
                  <div className="pl-gift" style={keyStyle(sel.game.slug)} aria-live="polite">
                    <b>{sel.game.title}</b>
                    <div>
                      <small>{t('From {name}', '来自 {name}', { name: sel.friend.name })} · {date(sel.created_at)}</small>
                      {sel.status !== 'paid' && <p>{t('On hold', '暂停')}</p>}
                    </div>
                  </div>
                  <Button to={`/g/${sel.game.slug}`} size="lg" variant="key" style={keyStyle(sel.game.slug)} icon={<Icon kind="play" />}>
                    {t('Open game page', '前往游戏详情')}
                  </Button>
                </div>
              )}
              {(tab === 'sent' || activeList.length > 1) && (
                <div className="pl-receipts">
                  {activeList.map((g) => (
                    <button
                      key={g.id}
                      type="button"
                      className="pl-receipt"
                      style={keyStyle(g.game.slug)}
                      onClick={() => setSelId(g.id)}
                      aria-haspopup={tab === 'sent' ? 'dialog' : undefined}
                      aria-current={tab === 'received' && sel?.id === g.id ? 'true' : undefined}
                    >
                      <span className="hc-thumb pl-receipt-fallback" aria-hidden="true"><Icon kind="gift" /></span>
                      <div>
                        <b>{g.game.title}</b>
                        <small>{tab === 'received' ? t('From {name}', '来自 {name}', { name: g.friend.name }) : t('To {name}', '送给 {name}', { name: g.friend.name })} · {date(g.created_at)}</small>
                      </div>
                      <Badge dot={false} tone={g.status === 'paid' ? 'good' : 'warn'}>
                        {g.status !== 'paid' ? t('On hold', '暂停') : tab === 'received' ? t('Received', '已收到') : t('Sent', '已送出')}
                      </Badge>
                      {tab === 'sent' && <span className="amt">{price(g.price_cents)}</span>}
                    </button>
                  ))}
                </div>
              )}
              <ListPager flush page={pg[tab]} total={totals[tab]} perPage={PER} onPage={(p) => { setPg((s) => ({ ...s, [tab]: p })); setSelId(null); }} />

              {sel && tab === 'sent' && (
                <Modal title={<span className="pl-dialog-title">{sel.game.title}</span>} onClose={() => setSelId(null)}>
                  <div className="hc-col" style={{ gap: 20 }}>
                    <p className="hc-mute">{t('To {name}', '送给 {name}', { name: sel.friend.name })}</p>
                    <dl className="pl-facts">
                      <div><dt>{t('Order ID', '订单号')}</dt><dd className="hc-mono">{sel.order_id || sel.id}</dd></div>
                      <div><dt>{t('Date', '日期')}</dt><dd>{date(sel.created_at)}</dd></div>
                      <div><dt>{t('Price', '金额')}</dt><dd>{price(sel.price_cents)}</dd></div>
                      <div><dt>{t('Refunds', '退款政策')}</dt><dd>{t('Non-refundable', '不可退款')}</dd></div>
                    </dl>
                    <div className="hc-col" style={{ gap: 8 }}>
                      <Button to={`/g/${sel.game.slug}`} variant="key" style={keyStyle(sel.game.slug)} onClick={() => setSelId(null)} block>
                        <Icon kind="play" />
                        {t('Open game page', '前往游戏详情')}
                      </Button>
                      <Button to={`/support?order=${encodeURIComponent(sel.order_id || sel.id)}`} variant="ghost" onClick={() => setSelId(null)} block>
                        {t('Need help with this purchase?', '这笔购买遇到问题？联系平台')}
                      </Button>
                    </div>
                  </div>
                </Modal>
              )}
            </section>
          ) : (
            !(tab === 'received' ? totals.incoming : totals.outgoing) && (
              <EmptyState icon={<Icon kind="gift" />} title={tab === 'received' ? t('No received gifts yet', '还没有收到过礼物') : t('No sent gifts yet', '还没有送出过礼物')} />
            )
          )}
        </div>
      )}
      {consent.dialog}
    </div>
  );
}

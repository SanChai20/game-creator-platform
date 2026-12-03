// Gifts between friends (src/gifts.ts): requests friends sent this player (gift it or decline), the player's own open
// requests (cancel), and the gifts they received and gave. Gifts are non-refundable.
import { useEffect, useState } from 'react';
import { artStyle, Fail, Link, ago, api, date, price, t, useAct, useData } from '../lib';
import { Badge, Button, Card, EmptyState, KeyValue, ListPager, PageHeader, Section, Segmented } from '../ui';
import { Skeleton, SkT } from '../ui/skeleton';
import { NON_REFUNDABLE, giveGift } from '../gift-ui';

const PER = 10;

interface Req { id: string; note: string | null; created_at: number; expires_at: number; friend: { id: string; name: string }; game: { id: string; slug: string; title: string; price_cents: number; sale_price_cents: number; sale_starts_at: number | null; sale_ends_at: number | null; live: boolean }; owned: boolean }
interface Gift { id: string; price_cents: number; status: string; created_at: number; friend: { id: string; name: string }; game: { slug: string; title: string } }
/** What the game sells for now: its sale price while a sale runs (src/sales.ts saleOf). */
const priceNow = (g: Req['game']) => { const n = Date.now(); return g.sale_price_cents > 0 && g.sale_price_cents < g.price_cents && (g.sale_ends_at || 0) > n && (g.sale_starts_at || 0) <= n ? g.sale_price_cents : g.price_cents; };
interface Totals { incoming: number; outgoing: number; received: number; sent: number }
interface Data { enabled: boolean; per_page?: number; incoming: Req[]; outgoing: Req[]; received: Gift[]; sent: Gift[]; totals?: Totals }

const GiftGlyph = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="3" y="8" width="18" height="4" rx="1" /><path d="M12 8v13" /><path d="M19 12v7a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-7" /><path d="M7.5 8a2.5 2.5 0 0 1 0-5A4.8 8 0 0 1 12 8a4.8 8 0 0 1 4.5-5 2.5 2.5 0 0 1 0 5" />
  </svg>
);

const GiftsHead = () => <PageHeader back={{ to: '/library', label: t('Library', '游戏库') }} title={t('Gifts', '礼物')}
  sub={<>{t('Buy a game for a friend from its page, or ask a friend to gift you one. Gifts are only possible between friends.', '你可以在游戏页面为好友购买游戏，或请好友赠送给你。只有好友之间才能赠送。')} {t('Gifts are non-refundable.', '赠送的游戏不可退款。')}</>} />;

/** Gifts while they load: the header, then one list of gifts with its heading still on the way. */
export const GiftsSkeleton = () => (
  <Skeleton className="wrap page gifts">
    <GiftsHead />
    <section className="stack l">
      <div className="section-h"><div className="grow"><h2><SkT w={190} /></h2></div></div>
      <Card><ul className="gift-list">{[0, 1, 2].map((i) => <li key={i} className="gift-row"><div className="gift-main"><b><SkT w={120 + (i * 41) % 90} /></b><div className="mute fs-sm"><SkT w={150} /></div></div></li>)}</ul></Card>
    </section>
  </Skeleton>
);

export function Gifts() {
  const [pg, setPg] = useState({ incoming: 1, outgoing: 1, received: 1, sent: 1 });
  const [tab, setTab] = useState<'received' | 'sent'>('received');
  const [selId, setSelId] = useState<string | null>(null);
  const path = `/me/gifts?incoming_page=${pg.incoming}&outgoing_page=${pg.outgoing}&received_page=${pg.received}&sent_page=${pg.sent}&per_page=${PER}`;
  const { data, error, loading, reload } = useData<Data>(path), { busy, act } = useAct();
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
  if (error && !data) return <div className="wrap page"><Fail error={error} retry={reload} /></div>;
  if (loading && !data) return <GiftsSkeleton />;
  const d = data!;
  const totals: Totals = d.totals || { incoming: d.incoming.length, outgoing: d.outgoing.length, received: d.received.length, sent: d.sent.length };
  const decline = (r: Req) => act('d' + r.id, async () => { await api(`/me/gifts/requests/${r.id}/decline`, { method: 'POST' }); await reload(); }, t('Declined. {name} was told.', '已拒绝，并已告知 {name}。', { name: r.friend.name }));
  const cancel = (r: Req) => act('c' + r.id, async () => { await api(`/me/gifts/requests/${r.id}`, { method: 'DELETE' }); await reload(); }, t('Request cancelled.', '请求已取消。'));
  const gift = (r: Req) => act('g' + r.id, () => giveGift(r.game.slug, r.friend.id, r.id));
  const empty = !totals.incoming && !totals.outgoing && !totals.received && !totals.sent;
  const activeList = tab === 'received' ? d.received : d.sent;
  const sel = activeList.find((x) => x.id === selId) || activeList[0] || null;
  return (
    <div className="wrap page gifts">
      <GiftsHead />
      {!d.enabled && <p className="mute">{t('Gifts are turned off on this platform right now.', '平台目前已关闭礼物功能。')}</p>}
      {empty ? <EmptyState title={t('No gifts yet', '还没有礼物')} action={<Button to="/" variant="primary">{t('Find a game', '去找游戏')}</Button>}>{t('Gift requests from friends and the gifts you give and receive show up here.', '好友的礼物请求，以及你赠送和收到的礼物都会显示在这里。')}</EmptyState> : (
        <>
          <div className="row" style={{ marginBottom: 22 }}>
            <Segmented label={t('Gift type', '礼物分类')} value={tab} onChange={(v) => { setTab(v); setSelId(null); }} options={[
              ['received', `${t('Gifts you received', '收到的礼物')}${totals.received + totals.incoming ? ` (${totals.received + totals.incoming})` : ''}`],
              ['sent', `${t('Gifts you gave', '送出的礼物')}${totals.sent + totals.outgoing ? ` (${totals.sent + totals.outgoing})` : ''}`],
            ]} />
          </div>

          {tab === 'received' && totals.incoming > 0 && (
            <Section title={t('Friends asking you', '好友的请求')} sub={NON_REFUNDABLE()}><Card><ul className="gift-list">{d.incoming.map((r) => (
              <li key={r.id} className="gift-row">
                <div className="gift-main">
                  <b>{t('{name} would like {game}', '{name} 想要 {game}', { name: r.friend.name, game: r.game.title })}</b>
                  <div className="mute fs-sm"><Link to={`/g/${r.game.slug}`}>{r.game.title}</Link> · {price(priceNow(r.game))} · {ago(r.created_at)}</div>
                  {r.note && <div className="fs-sm gift-note">“{r.note}”</div>}
                </div>
                <div className="gift-act">
                  {r.owned ? <span className="dim fs-sm">{t('They have it now', '对方已拥有')}</span>
                    : <Button size="sm" variant="primary" onClick={() => void gift(r)} disabled={!d.enabled || !r.game.live || !!busy}>{t('Gift it · {price}', '赠送 · {price}', { price: price(priceNow(r.game)) })}</Button>}
                  <Button size="sm" variant="ghost" onClick={() => void decline(r)} disabled={!!busy}>{t('Decline', '拒绝')}</Button>
                </div>
              </li>))}</ul><ListPager flush page={pg.incoming} total={totals.incoming} perPage={PER} onPage={(p) => setPg((s) => ({ ...s, incoming: p }))} /></Card></Section>
          )}

          {tab === 'sent' && totals.outgoing > 0 && (
            <Section title={t('Your requests', '你的请求')}><Card><ul className="gift-list">{d.outgoing.map((r) => (
              <li key={r.id} className="gift-row">
                <div className="gift-main"><b>{t('You asked {name} for {game}', '你向 {name} 请求了 {game}', { name: r.friend.name, game: r.game.title })}</b><div className="mute fs-sm">{ago(r.created_at)} · {t('open until {when}', '有效期至 {when}', { when: date(r.expires_at) })}</div></div>
                <div className="gift-act"><Button size="sm" variant="ghost" onClick={() => void cancel(r)} disabled={!!busy}>{t('Cancel request', '取消请求')}</Button></div>
              </li>))}</ul><ListPager flush page={pg.outgoing} total={totals.outgoing} perPage={PER} onPage={(p) => setPg((s) => ({ ...s, outgoing: p }))} /></Card></Section>
          )}

          {activeList.length > 0 ? (
            <div className="gifts-grid">
              <div className="gift-pick-list surface">
                <h2>{tab === 'received' ? t('Gifts you received', '收到的礼物') : t('Gifts you gave', '送出的礼物')}</h2>
                {activeList.map((g) => (
                  <button key={g.id} type="button" className={'gift-pick' + (sel?.id === g.id ? ' on' : '')} onClick={() => setSelId(g.id)}>
                    <span className="gift-ico"><GiftGlyph /></span>
                    <span className="grow" style={{ minWidth: 0 }}>
                      <b className="clip" style={{ display: 'block', fontSize: 15.5 }}>{g.game.title}</b>
                      <span className="mute fs-sm">{tab === 'received' ? t('From {name}', '来自 {name}', { name: g.friend.name }) : t('To {name}', '送给 {name}', { name: g.friend.name })} · {date(g.created_at)}</span>
                    </span>
                    <Badge dot={false} tone={g.status === 'paid' ? 'accent' : undefined}>
                      {g.status !== 'paid' ? t('On hold', '暂停') : tab === 'received' ? t('Received', '已收到') : t('Sent', '已送出')}
                    </Badge>
                  </button>
                ))}
                {tab === 'received'
                  ? <ListPager flush page={pg.received} total={totals.received} perPage={PER} onPage={(p) => { setPg((s) => ({ ...s, received: p })); setSelId(null); }} />
                  : <ListPager flush page={pg.sent} total={totals.sent} perPage={PER} onPage={(p) => { setPg((s) => ({ ...s, sent: p })); setSelId(null); }} />}
              </div>
              {sel && (
                <aside className="gift-detail surface">
                  <div className="row" style={{ gap: 12 }}>
                    <span className="gift-ico"><GiftGlyph /></span>
                    <div>
                      <h2 style={{ fontSize: 22, margin: 0 }}>{sel.game.title}</h2>
                      <div className="mute fs-sm">{tab === 'received' ? t('From {name}', '来自 {name}', { name: sel.friend.name }) : t('To {name}', '送给 {name}', { name: sel.friend.name })}</div>
                    </div>
                  </div>
                  <div className="gift-detail-shot" style={artStyle(sel.game.slug)}><span className="mono-title">{sel.game.title}</span></div>
                  <KeyValue items={[
                    [t('Date', '日期'), date(sel.created_at)],
                    ...(tab === 'sent' ? [[t('Price', '金额'), price(sel.price_cents)] as [string, string]] : []),
                    [t('Refunds', '退款政策'), t('Non-refundable', '不可退款')],
                  ]} />
                  <div><Button to={`/g/${sel.game.slug}`} variant="primary">{t('Open game page', '前往游戏详情')} →</Button></div>
                </aside>
              )}
            </div>
          ) : (
            !(tab === 'received' ? totals.incoming : totals.outgoing) && (
              <EmptyState title={tab === 'received' ? t('No received gifts yet', '还没有收到过礼物') : t('No sent gifts yet', '还没有送出过礼物')} />
            )
          )}
        </>
      )}
    </div>
  );
}

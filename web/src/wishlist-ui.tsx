// Coming soon pages and wishlists (src/wishlist.js): wishlist button, coming soon panel, store shelf, library wishlist, and Creator console panel.
import { CoverUpload } from './cover-ui';
import { useState } from 'react';
import { api, blurb, CoverImg, date, GameTile, Link, local, loginUrl, MatureTag, num, shown, t, useAct, useApp, useData, type GameCard } from './lib';
import { Badge, Button, Icon, Input, Label, keyStyle } from './ui';
import { Skeleton, SkBtn, SkT } from './ui/skeleton';
import { SectionHead, Shelf } from './store';

/** Add to or take off the wishlist. Signed-out visitors are sent to sign in first. */
export function WishButton({ slug, wished, onChange, block, size = 'sm' }: { slug: string; wished: boolean; onChange: (w: boolean) => void; block?: boolean; size?: 'sm' | 'lg' }) {
  const { user } = useApp(), { busy, act } = useAct();
  if (!user) return <Button size={size} block={block} variant="tint" to={loginUrl(`/g/${slug}`)}><Icon kind="heart" />{t('Add to wishlist', '加入愿望单')}</Button>;
  const flip = () => act('wish', async () => {
    await api(`/games/${encodeURIComponent(slug)}/wishlist`, { method: wished ? 'DELETE' : 'POST' });
    onChange(!wished);
  }, wished ? t('Taken off your wishlist.', '已从愿望单移除。') : t('On your wishlist. You will hear when it is out or on sale.', '已加入愿望单。游戏推出或促销时会通知你。'));
  return (
    <Button size={size} block={block} variant={wished ? 'onkey' : 'tint'} onClick={() => void flip()} disabled={busy === 'wish'} aria-pressed={wished}>
      <Icon kind="heart" />
      {wished ? t('On your wishlist', '已在愿望单中') : t('Add to wishlist', '加入愿望单')}
    </Button>
  );
}

/** The stage and buy panel of a game that is not out yet. */
export function ComingSoonPanel({ slug, note, wished, onChange, owner }: { slug: string; note: string | null; wished: boolean; onChange: (w: boolean) => void; owner: boolean }) {
  return (
    <div className="hc-col" style={{ gap: 14, alignItems: 'center', textAlign: 'center', padding: 24 }}>
      <Badge solid>{t('Coming soon', '即将推出')}</Badge>
      {note && <b style={{ fontSize: 'var(--fs-xl)' }}>{note}</b>}
      <p style={{ opacity: 0.85, maxWidth: '38ch' }}>{owner ? t('This is your coming soon page. Players wishlist the game here; they hear when it is released.', '这是你的即将推出页面。玩家在这里把游戏加入愿望单，发布时会收到通知。') : t('Wishlist it to hear the moment it is out.', '加入愿望单，游戏推出时第一时间通知你。')}</p>
      {!owner && <WishButton slug={slug} wished={wished} onChange={onChange} size="lg" />}
    </div>
  );
}

/** The store's Coming soon shelf in Key Colour .pl-continue split layout. */
export function ComingSoonShelf() {
  const { data } = useData<{ games: GameCard[] }>('/coming-soon?limit=12');
  if (!data?.games.length) return null;
  if (data.games.length < 2) {
    return <Shelf title={t('Coming soon', '即将推出')} note={t('Wishlist a game to hear the moment it is out.', '把游戏加入愿望单，推出时第一时间收到通知。')} games={data.games} />;
  }
  const [leadRaw, ...restRaw] = data.games, lead = shown(leadRaw), rest = restRaw.slice(0, 3).map(shown);
  const leadKs = keyStyle(lead.slug);
  return (
    <section className="pl-sec">
      <SectionHead title={t('Coming soon', '即将推出')} note={t('Wishlist a game to hear the moment it is out.', '把游戏加入愿望单，推出时第一时间收到通知。')} />
      <div className="pl-continue">
        <Link to={`/g/${lead.slug}`} className="main" style={leadKs}>
          {lead.cover && <CoverImg g={lead} src={lead.cover} />}
          <small>{lead.coming_soon?.release_note || t('Coming soon', '即将推出')} · {lead.author}</small>
          <h2 className="hc-display">{lead.title}</h2>
          {blurb(lead) && <span style={{ color: 'rgb(255 255 255 / .84)', maxWidth: '42ch' }}>{blurb(lead)}</span>}
        </Link>
        <div className="side">
          {rest.map((g) => {
            const ks = keyStyle(g.slug);
            return (
              <Link key={g.id} to={`/g/${g.slug}`} className="pl-lrow" style={ks}>
                <span className="hc-thumb" style={ks}>
                  {g.cover ? <CoverImg g={g} src={g.cover} /> : <b style={{ display: 'grid', placeItems: 'center', width: '100%', height: '100%', color: 'var(--on-key)' }}>{g.title.slice(0, 1)}</b>}
                  <MatureTag g={g} />
                </span>
                <div style={{ minWidth: 0 }}>
                  <b>{g.title}</b>
                  <small>{g.coming_soon?.release_note || blurb(g) || `${t('by', '作者')} ${g.author}`}</small>
                </div>
                <span className="hc-btn hc-btn--sm hc-btn--key" style={ks}>{t('View', '查看')}</span>
              </Link>
            );
          })}
        </div>
      </div>
    </section>
  );
}

/** The library's wishlist section. Optional `query` filters by title, localized titles, tagline or slug. */
export function WishlistSection({ bare, query }: { bare?: boolean; query?: string } = {}) {
  const { data, reload } = useData<{ games: (GameCard & { wished_at: number })[] }>('/me/wishlist');
  const { act } = useAct();
  if (!data?.games.length) return bare ? <p className="hc-mute">{t('Nothing on your wishlist yet.', '愿望单还是空的。')}</p> : null;
  const needle = (query || '').trim().toLowerCase();
  const list = needle
    ? data.games.filter((g) => {
      const i18nTitles = g.i18n ? Object.values(g.i18n).map((v) => `${v?.title || ''} ${v?.tagline || ''}`).join(' ') : '';
      return `${local(g, 'title')} ${g.title || ''} ${g.slug || ''} ${g.tagline || ''} ${i18nTitles}`.toLowerCase().includes(needle);
    })
    : data.games;
  if (!list.length) return bare ? <p className="hc-mute">{t('No matching games on your wishlist.', '愿望单里没有匹配的游戏。')}</p> : null;
  const drop = (g: GameCard) => act('unwish:' + g.slug, async () => { await api(`/games/${encodeURIComponent(g.slug)}/wishlist`, { method: 'DELETE' }); await reload(); });
  const grid = (
    <div className={bare ? 'pl-grid sm' : 'pl-grid'}>
      {list.map((g) => (
        <div key={g.id} className="hc-col" style={{ gap: 8 }}>
          <GameTile g={g} />
          <div className="hc-row" style={{ justifyContent: 'space-between' }}>
            <span className="hc-small">{t('Added {date}', '{date} 加入', { date: date(g.wished_at) })}</span>
            <button type="button" className="hc-link hc-small" onClick={() => void drop(g)}>{t('Remove', '移除')}</button>
          </div>
        </div>
      ))}
    </div>
  );
  if (bare) return grid;
  return (
    <section className="pl-sec" id="wishlist">
      <SectionHead title={t('Wishlist', '愿望单')} note={t('You hear when one comes out or goes on sale.', '有游戏推出或促销时会通知你。')} />
      {grid}
    </section>
  );
}

interface SoonState { coming_soon: boolean; release_note: string | null; coming_soon_at: number | null; released: boolean; issues: { field: string; message: string }[]; wishlists: number; recent: number; page: string }

const issueText = (i: { field: string; message: string }) => ({
  cover: t('Upload a cover: it is the picture of the coming soon page and of its store card. You can upload it right here.', '上传封面：它是即将推出页面和商店卡片上的图片。可以直接在下面上传。'),
  title: t('Give the game a title.', '给游戏起个标题。'),
  tagline: t('Write a tagline: one line that says what the game is.', '写一句简介：用一句话说明这是什么游戏。'),
} as Record<string, string>)[i.field] || i.message;

/** Skeleton matching ComingSoonCard while its state loads or on ProjectSkeleton. */
export const ComingSoonCardSkeleton = ({ bare }: { bare?: boolean } = {}) => {
  const body = (
    <>
      <header>
        <h3>{t('Coming soon page', '即将推出页面')}</h3>
      </header>
      <p>{t('Announce the game before it is out. Its page goes public with no Play button, players wishlist it and read your devlogs, and everyone who wishlisted it is told when you publish.', '在游戏推出前先公布。游戏页面会公开但没有开始按钮，玩家可以加入愿望单、阅读你的开发日志；发布时会通知所有加入愿望单的玩家。')}</p>
      <div className="hc-row wrap">
        <span className="hc-small"><SkT w={86} /></span>
        <Input style={{ flex: '1 1 200px' }} disabled />
      </div>
      <div><SkBtn size="sm" w={196} /></div>
    </>
  );
  return bare ? <section className="ap-panel" aria-hidden="true">{body}</section> : <Skeleton className="ap-panel">{body}</Skeleton>;
};

export function ComingSoonCard({ id, onChange }: { id: string; onChange?: () => void }) {
  const { data, reload } = useData<SoonState>(`/console/projects/${id}/coming-soon`);
  const { busy, act } = useAct(), [note, setNote] = useState<string | null>(null);
  if (!data) return <ComingSoonCardSkeleton />;
  const save = (body: Record<string, unknown>, ok: string) => act('soon', async () => {
    await api(`/console/projects/${id}/coming-soon`, { method: 'PUT', body });
    setNote(null); await reload(); onChange?.();
  }, ok);
  const wishes = <span className="hc-small">{data.wishlists === 1 ? t('1 player wishlisted it', '1 位玩家加入了愿望单') : t('{n} players wishlisted it', '{n} 位玩家加入了愿望单', { n: num(data.wishlists) })}{data.recent ? ` · ${t('{n} this week', '本周 {n} 位', { n: num(data.recent) })}` : ''}</span>;
  if (data.released) return data.wishlists ? (
    <section className="ap-panel">
      <header><h3>{t('Wishlists', '愿望单')}</h3></header>
      {wishes}
      <p>{t('Players who wishlisted the game hear when it goes on sale.', '把游戏加入愿望单的玩家会在促销时收到通知。')}</p>
    </section>
  ) : null;
  const value = note ?? data.release_note ?? '';
  return (
    <section className="ap-panel">
      <header>
        <h3>{t('Coming soon page', '即将推出页面')}</h3>
        <span className="hc-spacer" />
        {data.coming_soon && <Badge tone="good">{t('Up', '已上线')}</Badge>}
      </header>
      <p>{t('Announce the game before it is out. Its page goes public with no Play button, players wishlist it and read your devlogs, and everyone who wishlisted it is told when you publish.', '在游戏推出前先公布。游戏页面会公开但没有开始按钮，玩家可以加入愿望单、阅读你的开发日志；发布时会通知所有加入愿望单的玩家。')}</p>
      <div className="hc-row wrap">
        <Label help={t('Shown on the page where the Play button would be, so players know roughly when to expect the game. Up to 40 characters.', '显示在页面上原本开始按钮的位置，让玩家大致知道游戏何时推出。最多 40 个字。')}><span className="hc-small">{t('Release note', '推出时间说明')}</span></Label>
        <Input style={{ flex: '1 1 200px' }} value={value} maxLength={40} onChange={(e) => setNote(e.target.value)} placeholder={t('When, in your words: Spring 2027, Soon…', '何时推出，用你自己的话：2027 年春、即将……')} aria-label={t('Release note', '推出时间说明')} />
        {note !== null && note !== (data.release_note ?? '') && <Button size="sm" onClick={() => void save({ release_note: note }, t('Saved.', '已保存。'))} disabled={busy === 'soon'}>{t('Save', '保存')}</Button>}
      </div>
      {data.coming_soon ? (
        <div className="hc-row wrap" style={{ justifyContent: 'space-between' }}>
          {wishes}
          <div className="hc-row">
            <Link className="hc-link hc-small" to={new URL(data.page).pathname}>{t('View page', '查看页面')}</Link>
            <Button size="sm" variant="ghost" onClick={() => void save({ on: false }, t('The coming soon page is down.', '即将推出页面已下线。'))} disabled={busy === 'soon'}>{t('Take down', '下线')}</Button>
          </div>
        </div>
      ) : (
        <>
          {data.issues.length > 0 && <ul className="hc-small" style={{ paddingLeft: '1.2em', display: 'grid', gap: 6 }}>{data.issues.map((i) => <li key={i.field}>{issueText(i)}</li>)}</ul>}
          {data.issues.some((i) => i.field === 'cover') && <CoverUpload id={id} compact onChange={() => { void reload(); onChange?.(); }} />}
          <div><Button size="sm" variant="primary" onClick={() => void save({ on: true, ...(note !== null ? { release_note: note } : {}) }, t('Your coming soon page is up.', '即将推出页面已上线。'))} disabled={busy === 'soon' || data.issues.length > 0}>{t('Put up the coming soon page', '上线即将推出页面')}</Button></div>
        </>
      )}
    </section>
  );
}

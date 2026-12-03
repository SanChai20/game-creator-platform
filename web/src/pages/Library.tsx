// HearthCade 2027 · Key Colour Library page (`/library`)
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ago, api, CoverImg, Fail, Link, local, t, useAct, useData, type GameCard } from '../lib';
import { WishlistSection } from '../wishlist-ui';
import { Badge, Button, EmptyState, Icon, keyStyle, ListPager, Segmented } from '../ui';
import { Skeleton, SkT } from '../ui/skeleton';
import { ContinueCard, ContinueCardSkeleton, useHide, type ContinueGame } from '../continue';
import { SectionHead } from '../store';
import { FollowingList, FollowingSkeleton } from '../follow';

const CONT_PER = 12;
const OWN_PER = 24;

type Filter = 'all' | 'bought' | 'added';
interface LibraryInfo { source: 'bought' | 'added'; added_at: number; owned: boolean; last_played: number | null; achievements?: { unlocked: number; total: number } | null }
type OwnedGame = GameCard & { library: LibraryInfo };
interface Page<T> { games: T[]; more: boolean; total?: number; pages?: number }
interface LibraryData extends Page<ContinueGame> { owned: Page<OwnedGame> | null; counts: Record<Filter, number> | null }

export function Library() {
  const { data, error, loading, reload } = useData<LibraryData>(`/me/library?limit=${CONT_PER}`);
  const { act } = useAct();
  const contRef = useRef<HTMLElement>(null), ownRef = useRef<HTMLElement>(null);

  const [contPage, setContPage] = useState(1);
  const [playedList, setPlayedList] = useState<ContinueGame[] | null>(null);
  const [contTotal, setContTotal] = useState(0);
  const [busy, setBusy] = useState(false);

  const [filter, setFilter] = useState<Filter>('all');
  const [ownPage, setOwnPage] = useState(1);
  const [owned, setOwned] = useState<OwnedGame[] | null>(null);
  const [ownTotal, setOwnTotal] = useState(0);
  const [counts, setCounts] = useState<Record<Filter, number>>({ all: 0, bought: 0, added: 0 });
  const [ownBusy, setOwnBusy] = useState(false);
  const [qText, setQText] = useState('');
  const [tab, setTab] = useState<'all' | 'wishlist' | 'recent'>('all');

  useEffect(() => {
    if (!data) return;
    setPlayedList(data.games);
    setContTotal(data.total ?? data.games.length);
    setContPage(1);
    if (data.counts) setCounts(data.counts);
    if (data.owned && filter === 'all' && ownPage === 1) {
      setOwned(data.owned.games);
      setOwnTotal(data.owned.total ?? data.counts?.all ?? data.owned.games.length);
    }
  }, [data]); // eslint-disable-line react-hooks/exhaustive-deps

  const loadContinue = async (p: number, scroll = false) => {
    setBusy(true);
    try {
      const r = await api<Page<ContinueGame>>(`/me/continue?page=${p}&per_page=${CONT_PER}`);
      const maxP = Math.max(1, r.pages || 1);
      if (p > maxP) { await loadContinue(maxP, false); return; }
      setContPage(p);
      setPlayedList(r.games);
      setContTotal(r.total ?? r.games.length);
      if (scroll) contRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } finally { setBusy(false); }
  };

  const hideOnServer = useHide(() => { void loadContinue(contPage); });
  const hide = (slug: string) => {
    setPlayedList((l) => (l ? l.filter((g) => g.slug !== slug) : l));
    setContTotal((n) => Math.max(0, n - 1));
    hideOnServer(slug);
  };

  const loadOwned = async (f: Filter, p: number, scroll = false) => {
    setOwnBusy(true);
    try {
      const r = await api<Page<OwnedGame> & { counts?: Record<Filter, number> }>(`/me/library/games?filter=${f}&page=${p}&per_page=${OWN_PER}`);
      const maxP = Math.max(1, r.pages || 1);
      if (p > maxP) { await loadOwned(f, maxP, false); return; }
      setFilter(f);
      setOwnPage(p);
      setOwned(r.games);
      if (r.counts) setCounts(r.counts);
      setOwnTotal(r.total ?? r.games.length);
      if (scroll) ownRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } finally { setOwnBusy(false); }
  };

  const remove = (g: OwnedGame) => act('rm' + g.slug, async () => {
    await api(`/me/library/${encodeURIComponent(g.slug)}`, { method: 'DELETE' });
    await loadOwned(filter, ownPage);
  }, t('Removed from your library. Your progress is kept.', '已从游戏库移除，进度会保留。'));

  useEffect(() => { if (data && location.hash === '#following') document.getElementById('following')?.scrollIntoView({ block: 'start' }); }, [!!data]); // eslint-disable-line react-hooks/exhaustive-deps
  if (error && !data) return <Fail error={error} retry={reload} />;
  if (loading && !data) return <LibrarySkeleton />;

  const needle = qText.trim().toLowerCase();
  const played = (playedList ?? data!.games).filter((g) => !needle || local(g, 'title').toLowerCase().includes(needle));
  const kept = (owned ?? data!.owned?.games ?? []).filter((g) => !needle || local(g, 'title').toLowerCase().includes(needle));
  const hasCont = contTotal > 0 || played.length > 0;
  const hasOwn = counts.all > 0;

  return (
    <>
      <section className="pl-hero">
        <div className="hc-row wrap" style={{ alignItems: 'flex-end' }}>
          <h1 className="hc-display">{t('Library', '游戏库')}</h1>
          <span className="hc-spacer" />
          <div className="hc-row wrap" style={{ gap: 10 }}>
            <Button to="/purchases" size="sm" icon={<Icon kind="coin" />}>{t('Purchases', '购买记录')}</Button>
            <Button to="/redeem" size="sm" icon={<Icon kind="ticket" />}>{t('Redeem', '兑换码')}</Button>
          </div>
        </div>
        <div className="hc-row wrap" style={{ gap: 12 }}>
          <Segmented
            label={t('Library view', '游戏库视图')}
            value={tab}
            onChange={setTab}
            options={[
              ['all', t('All games', '全部游戏')],
              ['wishlist', t('Wishlist', '愿望单')],
              ['recent', t('Recently played', '最近游玩')],
            ]}
          />
          <div className="hc-search" style={{ maxWidth: 320, marginLeft: 'auto' }}>
            <Icon kind="search" />
            <input
              className="hc-input"
              type="search"
              value={qText}
              onChange={(e) => setQText(e.target.value)}
              placeholder={t('Search in library', '在游戏库中搜索')}
              aria-label={t('Search in library', '在游戏库中搜索')}
            />
          </div>
        </div>
      </section>

      {tab === 'wishlist' ? (
        <WishlistSection />
      ) : tab === 'recent' ? (
        hasCont ? (
          <section className="pl-sec" ref={contRef}>
            <SectionHead title={t('Continue playing', '继续游玩')} />
            <div className="hc-col" style={{ gap: 12 }} aria-busy={busy}>
              {played.map((g) => <ContinueCard key={g.id} g={g} onHide={hide} />)}
            </div>
            <ListPager page={contPage} total={contTotal} perPage={CONT_PER} onPage={(p) => void loadContinue(p, true)} />
          </section>
        ) : (
          <EmptyState icon="play" title={t('No recent plays yet', '还没有最近游玩记录')} action={<Button to="/" variant="ink">{t('Find a game', '去找游戏')}</Button>} />
        )
      ) : (
        <>
          {!hasCont && !hasOwn ? (
            <EmptyState
              icon="shelf"
              title={t('Nothing here yet', '这里还是空的')}
              action={<Button to="/" variant="ink" size="lg">{t('Find a game', '去找游戏')}</Button>}
            >
              {t('Games you buy are added here automatically. Add free games from their page, and games you play show up here with where you left off.', '你购买的游戏会自动出现在这里。免费游戏可以在游戏页面加入游戏库，玩过的游戏也会出现在这里，并记录你上次玩到哪里。')}
            </EmptyState>
          ) : (
            <>
              {hasCont && (
                <section className="pl-sec" ref={contRef}>
                  <SectionHead title={t('Continue playing', '继续玩')} />
                  <div className="hc-col" style={{ gap: 12 }} aria-busy={busy}>
                    {played.map((g) => <ContinueCard key={g.id} g={g} onHide={hide} />)}
                  </div>
                  <ListPager page={contPage} total={contTotal} perPage={CONT_PER} onPage={(p) => void loadContinue(p, true)} />
                </section>
              )}

              {hasOwn && (
                <section className="pl-sec" ref={ownRef}>
                  <SectionHead title={t('Added games', '已拥有的游戏')}>
                    {counts.bought > 0 && counts.added > 0 && (
                      <Segmented
                        label={t('Show', '显示')}
                        value={filter}
                        onChange={(f) => void loadOwned(f, 1)}
                        options={[
                          ['all', `${t('All', '全部')} · ${counts.all}`],
                          ['bought', `${t('Bought', '已购买')} · ${counts.bought}`],
                          ['added', `${t('Free', '免费')} · ${counts.added}`],
                        ]}
                      />
                    )}
                  </SectionHead>
                  <div className="hc-col" style={{ gap: 10 }} aria-busy={ownBusy}>
                    {kept.length ? kept.map((g) => (
                      <div key={g.id} className="pl-lrow" style={keyStyle(g.slug)}>
                        <Link to={`/g/${g.slug}`} className="hc-thumb" style={keyStyle(g.slug)}>
                          {g.cover && <CoverImg g={g} src={g.cover} />}
                        </Link>
                        <div style={{ minWidth: 0 }}>
                          <Link to={`/g/${g.slug}`}><b>{local(g, 'title')}</b></Link>
                          <div className="hc-row wrap" style={{ gap: 8, marginTop: 4 }}>
                            {g.library.source === 'bought' ? <Badge tone="good">{t('Bought', '已购买')}</Badge> : <Badge>{t('Added', '已添加')}</Badge>}
                            {g.library.last_played && <small>{ago(g.library.last_played)}</small>}
                            {g.library.achievements && <small>★ {g.library.achievements.unlocked}/{g.library.achievements.total}</small>}
                            {g.library.source === 'bought' && <Link to="/purchases" className="hc-link fs-xs">{t('Refund', '退款')}</Link>}
                            {g.library.source === 'added' && <button type="button" className="hc-link fs-xs" onClick={() => remove(g)}>{t('Remove', '移除')}</button>}
                          </div>
                        </div>
                        <Button to={g.library.owned ? `/g/${g.slug}?play=1` : `/g/${g.slug}`} size="sm" variant="key" icon={<Icon kind="play" />}>
                          {g.library.last_played ? t('Continue', '继续') : t('Play', '游玩')}
                        </Button>
                      </div>
                    )) : <p className="hc-mute">{t('No matching games in your collection.', '收藏中没有匹配的游戏。')}</p>}
                  </div>
                  <ListPager page={ownPage} total={ownTotal} perPage={OWN_PER} onPage={(p) => void loadOwned(filter, p, true)} />
                </section>
              )}
            </>
          )}
          <WishlistSection />
          <FollowingSection list={<FollowingList />} />
        </>
      )}
    </>
  );
}

const FollowingSection = ({ list }: { list: ReactNode }) => (
  <section id="following" className="pl-sec lib-following">
    <SectionHead title={t('Creators you follow', '你关注的创作者')} note={t('When one of them publishes a new game, it shows up under the bell.', '他们发布新游戏时，会出现在通知中。')} />
    {list}
  </section>
);

export const LibrarySkeleton = () => (
  <Skeleton className="pl-main">
    <section className="pl-hero"><SkT w={220} /></section>
    <div className="hc-col" style={{ gap: 12 }}>
      {[0, 1, 2, 3].map((i) => <ContinueCardSkeleton key={i} />)}
    </div>
    <FollowingSection list={<FollowingSkeleton />} />
  </Skeleton>
);

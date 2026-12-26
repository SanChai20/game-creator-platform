// HearthCade 2027 · Key Colour Library page (`/library`)
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { ago, api, CoverImg, Fail, Link, navigate, num, playTime, shown, t, useAct, useData, type GameCard } from '../lib';
import { WishlistSection } from '../wishlist-ui';
import { Button, Chip, coverFit, EmptyState, Icon, keyStyle, ListPager, RowMenu } from '../ui';
import { Skeleton, SkT } from '../ui/skeleton';
import { SkGame } from '../skeletons';
import { ContinueCard, ContinueCardSkeleton, useHide, whereLeft, type ContinueGame } from '../continue';
import { SectionHead } from '../store';
import { FollowingList, FollowingSkeleton } from '../follow';

const CONT_PER = 12;
/** A title's width in em (CJK characters about 1em, Latin about .6em), for sizing it to fit its lines. */
const titleEm = (s: string) => { let em = 0; for (const ch of s) em += /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(ch) ? 1 : 0.6; return Math.max(4, em).toFixed(1); };
const OWN_PER = 24;

type Filter = 'all' | 'bought' | 'added';
type View = Filter | 'recent' | 'wishlist';
interface LibraryInfo { source: 'bought' | 'added'; added_at: number; owned: boolean; last_played: number | null; achievements?: { unlocked: number; total: number } | null }
type OwnedGame = GameCard & { library: LibraryInfo };
interface Page<T> { games: T[]; more: boolean; total?: number; pages?: number }
interface LibraryData extends Page<ContinueGame> { owned: Page<OwnedGame> | null; counts: Record<Filter, number> | null }

export function Library() {
  const { data, error, loading, reload } = useData<LibraryData>(`/me/library?limit=${CONT_PER}`);
  const { data: wish } = useData<{ games: GameCard[] }>('/me/wishlist');
  const { act } = useAct();
  const contRef = useRef<HTMLElement>(null), ownRef = useRef<HTMLElement>(null);

  const [contPage, setContPage] = useState(1);
  const [playedList, setPlayedList] = useState<ContinueGame[] | null>(null);
  const [heroList, setHeroList] = useState<ContinueGame[] | null>(null);
  const [contTotal, setContTotal] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);

  const [filter, setFilter] = useState<Filter>('all');
  const [ownPage, setOwnPage] = useState(1);
  const [owned, setOwned] = useState<OwnedGame[] | null>(null);
  const [ownTotal, setOwnTotal] = useState(0);
  const [countsSet, setCounts] = useState<Record<Filter, number> | null>(null);
  const [ownBusy, setOwnBusy] = useState(false);
  const [qText, setQText] = useState('');
  const [debouncedQ, setDebouncedQ] = useState('');
  const [view, setView] = useState<View>('all');
  const ownSeq = useRef(0), contSeq = useRef(0), didInitQ = useRef(false);

  useEffect(() => {
    const h = setTimeout(() => setDebouncedQ(qText.trim()), 180);
    return () => clearTimeout(h);
  }, [qText]);

  useEffect(() => {
    if (!data) return;
    setHeroList(data.games);
    if (!debouncedQ) {
      setPlayedList(data.games);
      setContTotal(data.total ?? data.games.length);
      setContPage(1);
    }
    if (data.counts) setCounts(data.counts);
    if (data.owned && filter === 'all' && ownPage === 1 && !debouncedQ) {
      setOwned(data.owned.games);
      setOwnTotal(data.owned.total ?? data.counts?.all ?? data.owned.games.length);
    }
  }, [data]); // eslint-disable-line react-hooks/exhaustive-deps

  const loadContinue = async (p: number, scroll = false, q = debouncedQ) => {
    const n = ++contSeq.current;
    setBusy(true);
    try {
      const qs = q ? `&q=${encodeURIComponent(q)}` : '';
      const r = await api<Page<ContinueGame>>(`/me/continue?page=${p}&per_page=${CONT_PER}${qs}`);
      if (n !== contSeq.current) return;
      const maxP = Math.max(1, r.pages || 1);
      if (p > maxP) { await loadContinue(maxP, false, q); return; }
      setContPage(p);
      setPlayedList(r.games);
      if (p === 1 && !q) setHeroList(r.games);
      setContTotal(r.total ?? r.games.length);
      if (scroll) contRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } finally { if (n === contSeq.current) setBusy(false); }
  };

  const hideOnServer = useHide(
    (f) => {
      setPlayedList((l) => f(l ?? data?.games ?? []));
      setHeroList((l) => f(l ?? data?.games ?? []));
    },
    async () => {
      await loadContinue(contPage);
    },
  );
  const hide = (slug: string) => {
    setContTotal((n) => Math.max(0, (n ?? data?.total ?? data?.games.length ?? 0) - 1));
    hideOnServer(slug);
  };

  const loadOwned = async (f: Filter, p: number, scroll = false, q = debouncedQ) => {
    const n = ++ownSeq.current;
    setOwnBusy(true);
    try {
      const qs = q ? `&q=${encodeURIComponent(q)}` : '';
      const r = await api<Page<OwnedGame> & { counts?: Record<Filter, number> }>(`/me/library/games?filter=${f}&page=${p}&per_page=${OWN_PER}${qs}`);
      if (n !== ownSeq.current) return;
      const maxP = Math.max(1, r.pages || 1);
      if (p > maxP) { await loadOwned(f, maxP, false, q); return; }
      setFilter(f);
      setOwnPage(p);
      setOwned(r.games);
      if (r.counts) setCounts(r.counts);
      setOwnTotal(r.total ?? r.games.length);
      if (scroll) ownRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } finally { if (n === ownSeq.current) setOwnBusy(false); }
  };

  // Search across all pages on the server and reset to page 1 whenever the query changes.
  useEffect(() => {
    if (!data) return;
    if (!didInitQ.current) { didInitQ.current = true; if (!debouncedQ) return; }
    if (view === 'recent') void loadContinue(1, false, debouncedQ);
    else if (view === 'all' || view === 'bought' || view === 'added') void loadOwned(view, 1, false, debouncedQ);
  }, [debouncedQ]); // eslint-disable-line react-hooks/exhaustive-deps

  const remove = (g: OwnedGame) => act('rm' + g.slug, async () => {
    await api(`/me/library/${encodeURIComponent(g.slug)}`, { method: 'DELETE' });
    await loadOwned(filter, ownPage);
  }, t('Removed from your library. Your progress is kept.', '已从游戏库移除，进度会保留。'));

  useEffect(() => { if (data && location.hash === '#following') document.getElementById('following')?.scrollIntoView({ block: 'start' }); }, [!!data]); // eslint-disable-line react-hooks/exhaustive-deps
  if (error && !data) return <Fail error={error} retry={reload} />;
  if (loading && !data) return <LibrarySkeleton />;

  // derived from the first answer itself, so the frame it lands in never shows an empty library
  const counts = countsSet ?? data!.counts ?? { all: 0, bought: 0, added: 0 };
  const played = playedList ?? data!.games;
  const kept = owned ?? data!.owned?.games ?? [];
  const contCount = contTotal ?? data!.total ?? data!.games.length;
  const hasCont = contCount > 0 || played.length > 0;
  const hasOwn = counts.all > 0;
  const heroGames = heroList ?? data!.games;
  const lead = heroGames[0] ? shown(heroGames[0]) : null;
  const side = heroGames.slice(1, 3);
  const seconds = heroGames.reduce((a, g) => a + (g.progress?.seconds || 0), 0);
  const wishN = wish?.games.length || 0;
  const pick = (v: View) => {
    setView(v);
    if (v === 'all' || v === 'bought' || v === 'added') {
      void loadOwned(v, 1, false, debouncedQ);
    } else if (v === 'recent') {
      void loadContinue(1, false, debouncedQ);
    }
  };
  const chips: [View, string, number | null][] = [
    ['all', t('All', '全部'), counts.all],
    ...(counts.bought > 0 && counts.added > 0 ? [['bought', t('Bought', '已购买'), counts.bought], ['added', t('Free', '免费'), counts.added]] as [View, string, number][] : []),
    ...(hasCont ? [['recent', t('Recently played', '最近游玩'), contCount]] as [View, string, number][] : []),
    ...(wishN ? [['wishlist', t('Wishlist', '愿望单'), wishN]] as [View, string, number][] : []),
  ];

  if (!hasCont && !hasOwn && !wishN) return (
    <>
      <section className="pl-hero"><h1 className="hc-display">{t('Library', '游戏库')}</h1></section>
      <EmptyState
        icon="shelf"
        title={t('Nothing here yet', '这里还是空的')}
        action={<Button to="/" variant="ink" size="lg">{t('Find a game', '去找游戏')}</Button>}
      >
        {t('Games you buy are added here automatically. Add free games from their page, and games you play show up here with where you left off.', '你购买的游戏会自动出现在这里。免费游戏可以在游戏页面加入游戏库，玩过的游戏也会出现在这里，并记录你上次玩到哪里。')}
      </EmptyState>
      <FollowingSection list={<FollowingList />} />
    </>
  );

  return (
    <>
      <section className="pl-hero">
        <h1 className="hc-display">{t('Library', '游戏库')}</h1>
        <p>
          {seconds > 0
            ? t('{n} games, {time} played.', '{n} 款游戏，已玩 {time}。', { n: num(counts.all), time: playTime(seconds) })
            : t('{n} games.', '{n} 款游戏。', { n: num(counts.all) })}
        </p>
      </section>

      {lead && (
        <div className="pl-continue" ref={contRef as React.RefObject<HTMLDivElement>} style={!side.length ? { gridTemplateColumns: 'minmax(0, 1fr)' } : undefined}>
          <Link to={lead.progress.owned ? `/g/${lead.slug}?play=1` : `/g/${lead.slug}`} className="main" style={keyStyle(lead.slug)}>
            {lead.cover && <CoverImg g={lead} src={lead.cover} />}
            <small>{whereLeft(lead.progress)} · {ago(lead.progress.last_played)}</small>
            <h2 className="hc-display" title={lead.title} style={{ '--title-len': titleEm(lead.title) } as CSSProperties}>{lead.title}</h2>
            {lead.progress.resume?.progress != null && <div className="hc-meter"><i style={{ '--w': `${Math.round(lead.progress.resume.progress * 100)}%` } as CSSProperties} /></div>}
          </Link>
          {side.length > 0 && <div className="side">{side.map((g) => <ContinueCard key={g.id} g={g} onHide={hide} />)}</div>}
        </div>
      )}

      <section className="pl-sec" ref={ownRef}>
        <div className="pl-filters">
          <div className="chips" role="group" aria-label={t('Show', '筛选')}>
            {chips.map(([v, label, n]) => (
              <Chip key={v} active={view === v} onClick={() => pick(v)}>{label}{n != null ? ` ${num(n)}` : ''}</Chip>
            ))}
          </div>
          <div className="hc-search" style={{ width: 'min(320px, 100%)' }}>
            <Icon kind="search" />
            <input
              className="hc-input"
              type="search"
              value={qText}
              onChange={(e) => setQText(e.target.value)}
              placeholder={t('Find in your library', '在游戏库里找')}
              aria-label={t('Find in your library', '在游戏库里找')}
            />
          </div>
        </div>

        {view === 'wishlist' ? (
          <WishlistSection bare query={qText} />
        ) : view === 'recent' ? (
          <>
            {busy ? (
              <Skeleton className="hc-col" style={{ gap: 16 }}>{Array.from({ length: Math.max(1, Math.min(CONT_PER, played.length || CONT_PER)) }, (_, i) => <ContinueCardSkeleton key={i} />)}</Skeleton>
            ) : played.length ? (
              <div className="hc-col" style={{ gap: 16 }}>
                {played.map((g) => <ContinueCard key={g.id} g={g} onHide={hide} />)}
              </div>
            ) : (
              <p className="hc-mute">{t('No matching games in your library.', '游戏库里没有匹配的游戏。')}</p>
            )}
            <ListPager page={contPage} total={contCount} perPage={CONT_PER} onPage={(p) => void loadContinue(p, true, debouncedQ)} />
          </>
        ) : hasOwn ? (
          <>
            {ownBusy ? (
              <Skeleton className="pl-grid sm">{Array.from({ length: Math.max(1, Math.min(OWN_PER, kept.length || OWN_PER)) }, (_, i) => <div className="lib-tile" key={i}><SkGame withPrice={false} /></div>)}</Skeleton>
            ) : kept.length ? (
              <div className="pl-grid sm">
                {kept.map((raw) => {
                  const g = shown(raw), L = raw.library;
                  return (
                    <div key={g.id} className="lib-tile">
                      <Link to={L.owned ? `/g/${g.slug}?play=1` : `/g/${g.slug}`} className="pl-card" style={keyStyle(g.slug)}>
                        <span className="hc-cover">
                          {g.cover ? <CoverImg g={g} src={g.cover} /> : <span className="hc-cover-fallback" title={g.title} style={coverFit(g.title)}><span>{g.title}</span></span>}
                          <span className="go" aria-hidden="true"><Icon kind="play" /></span>
                        </span>
                        <span className="t"><b>{g.title}</b></span>
                        <span className="m">
                          <span>{L.source === 'bought' ? t('Bought', '已购买') : t('Added', '已添加')}</span>
                          {L.last_played ? <span>{ago(L.last_played)}</span> : null}
                          {L.achievements ? <span>★ {L.achievements.unlocked}/{L.achievements.total}</span> : null}
                        </span>
                      </Link>
                      <RowMenu icon className="lib-more" label={t('More for {title}', '{title} 的更多操作', { title: g.title })} actions={[
                        L.source === 'added'
                          ? { label: t('Remove from library', '从游戏库移除'), onClick: () => void remove(raw), danger: true }
                          : { label: t('Ask for a refund', '申请退款'), onClick: () => navigate('/purchases') },
                      ]} />
                    </div>
                  );
                })}
              </div>
            ) : <p className="hc-mute">{t('No matching games in your library.', '游戏库里没有匹配的游戏。')}</p>}
            <ListPager page={ownPage} total={ownTotal || data!.owned?.total || 0} perPage={OWN_PER} onPage={(p) => void loadOwned(filter, p, true)} />
          </>
        ) : (
          <EmptyState icon="shelf" title={t('No games added yet', '还没有加入的游戏')} action={<Button to="/" variant="ink">{t('Find a game', '去找游戏')}</Button>} />
        )}
      </section>

      <FollowingSection list={<FollowingList />} />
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
  <Skeleton className="pl-loading-sections">
    <section className="pl-hero"><h1 className="hc-display">{t('Library', '游戏库')}</h1><p><SkT w={176} /></p></section>
    <div className="pl-continue">
      <div className="main" style={{ background: 'var(--surface)' }}>
        <small><SkT w="min(180px, 70%)" /></small>
        <h2 className="hc-display"><SkT w="min(270px, 76%)" /></h2>
      </div>
      <div className="side">{[0, 1].map((i) => <ContinueCardSkeleton key={i} />)}</div>
    </div>
    <section className="pl-sec">
      <div className="pl-filters">
        <div className="chips">{[60, 78, 104].map((w) => <span key={w} className="hc-chip"><SkT w={w} /></span>)}</div>
        <div className="hc-search" style={{ width: 'min(320px, 100%)' }}>
          <Icon kind="search" />
          <input className="hc-input" type="search" placeholder={t('Find in your library', '在游戏库里找')} disabled />
        </div>
      </div>
      <div className="pl-grid sm">
        {Array.from({ length: 6 }, (_, i) => <div className="lib-tile" key={i}><SkGame withPrice={false} /></div>)}
      </div>
    </section>
    <FollowingSection list={<FollowingSkeleton />} />
  </Skeleton>
);

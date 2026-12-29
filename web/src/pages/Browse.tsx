// HearthCade 2027 · Key Colour Browse & Catalogue engine
// Wrapping filter chips (.pl-filters) + right-side DrawerSheet for deep filters + .pl-grid / list view + Pager.
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, ApiError, Fail, GameTile, genreName, tagGroupName, lastVisit, navigate, num, query, t, useLang, useLocation, type GameCard } from '../lib';
import { Button, Chip, DrawerSheet, EmptyState, Icon, keyColorFor, Notice, PillSelect } from '../ui';
import { SkGameRow, SkGrid } from '../skeletons';
import { Skeleton, SkT } from '../ui/skeleton';
import { GameRow, Pager, SearchBox, useGenres, type Genre } from '../store';

const PAGE = 30;
const FACET_GROUPS = ['genre', 'theme', 'mood', 'gameplay', 'players', 'style'] as const;
interface Page { games: GameCard[]; total: number; next_offset: number | null }

export function Catalogue({ pinned, base = '/browse', genres: own, head, pending }: {
  pinned?: string; base?: string; genres?: Genre[]; head?: ReactNode; pending?: boolean;
}) {
  const loc = useLocation(), q = query(), all = useGenres(), genres = own || all || [];
  const sort = q.get('sort') || 'trending', priceF = q.get('price') || '', search = q.get('q') || '', since = q.get('since') || '', rating = q.get('rating') || '';
  const shelfParam = q.get('shelf');
  const shelf = shelfParam === 'new' || shelfParam === 'all' || shelfParam === 'main' ? shelfParam : (sort === 'new' ? 'all' : '');
  const by = q.get('by') || '', who = q.get('who') || '', view = q.get('view') === 'list' ? 'list' : 'grid', page = Math.max(1, Number(q.get('page')) || 1);
  const tags = (q.get('tag') || '').split(',').map((x) => x.trim()).filter(Boolean);

  const href = (patch: Record<string, string | null>, keepPage = false) => {
    const n = query();
    for (const [k, v] of Object.entries(patch)) { if (v) n.set(k, v); else n.delete(k); }
    if (!keepPage && !('page' in patch)) n.delete('page');
    const s = n.toString();
    return base + (s ? '?' + s : '');
  };
  const set = (patch: Record<string, string | null>, replace = false) => navigate(href(patch), replace);
  const toggleTag = (tag: string) => {
    const has = tags.includes(tag);
    set({ tag: (has ? tags.filter((x) => x !== tag) : [...tags, tag]).join(',') || null });
  };

  const api_q = new URLSearchParams({ sort, limit: String(PAGE), offset: String((page - 1) * PAGE), facets: '0' });
  const tagParam = [pinned, ...tags].filter(Boolean).join(',');
  if (tagParam) api_q.set('tag', tagParam);
  if (priceF) api_q.set('price', priceF);
  if (search) api_q.set('q', search);
  if (since) api_q.set('since', since);
  if (rating) api_q.set('rating', rating);
  if (by) api_q.set('by', by);
  if (shelf) api_q.set('shelf', shelf);
  const key = api_q.toString();

  // Bind results & errors to their query key so a failed filter change never shows stale games under the new heading.
  const [res, setRes] = useState<{ key: string; data: Page } | null>(null);
  const [busy, setBusy] = useState(true);
  const [errState, setErrState] = useState<{ key: string; error: ApiError } | null>(null);
  const [drawer, setDrawer] = useState(false);
  const [draft, setDraft] = useState<{ price: string; rating: string; tags: string[] }>({ price: priceF, rating, tags });
  const seq = useRef(0), top = useRef<HTMLDivElement>(null), [fresh] = useState(() => lastVisit()), first = useRef(true);

  const load = () => {
    const reqKey = key;
    const n = ++seq.current;
    setBusy(true);
    setErrState(null);
    api<Page>(`/games?${reqKey}`).then(
      (r) => { if (n === seq.current) { setRes({ key: reqKey, data: r }); setErrState(null); setBusy(false); } },
      (e) => { if (n === seq.current) { setErrState({ key: reqKey, error: e }); setBusy(false); } },
    );
  };
  useEffect(() => { if (!pending) load(); }, [key, pending]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    const el = top.current;
    if (el && el.getBoundingClientRect().top < 0) el.scrollIntoView({ block: 'start' });
  }, [page]);
  useEffect(() => { setDrawer(false); }, [loc]);

  const openDrawer = () => {
    setDraft({ price: priceF, rating, tags: [...tags] });
    setGq('');
    setDrawer(true);
  };
  const closeDrawer = () => setDrawer(false);
  const toggleDraftTag = (tag: string) => setDraft((d) => ({ ...d, tags: d.tags.includes(tag) ? d.tags.filter((x) => x !== tag) : [...d.tags, tag] }));
  const commitDraft = () => {
    setDrawer(false);
    set({ price: draft.price || null, rating: draft.rating || null, tag: draft.tags.join(',') || null }, false);
  };

  const matched = res && res.key === key ? res.data : null;
  const error = errState && errState.key === key ? errState.error : null;
  const total = matched?.total ?? 0, pages = Math.max(1, Math.ceil(total / PAGE)), from = total ? (page - 1) * PAGE + 1 : 0, to = Math.min(total, page * PAGE);
  const sorts: [string, string][] = [['trending', t('Trending', '热门')], ['new', t('Newest', '最新')], ['top', t('Top rated', '好评')], ['playing', t('Playing now', '在玩')], ['played', t('Most played', '最多游玩')]];
  const prices: [string, string][] = [['', t('Any price', '任意价格')], ['free', t('Free', '免费')], ['under5', t('Under $5', '5 美元以下')], ['paid', t('Paid', '付费')], ['sale', t('On sale', '限时特价')], ['trial', t('Free trial', '可免费试玩')]];
  const ratings: [string, string][] = [['', t('Any rating', '任意评分')], ['3', '★ 3+'], ['4', '★ 4+'], ['4.5', '★ 4.5+']];

  const [gq, setGq] = useState('');
  const lang = useLang();
  const glist = useMemo(() => {
    const f = gq.trim().toLowerCase();
    return genres.filter((g) => g.tag !== pinned && (!f || g.tag.includes(f) || genreName(g.tag).toLowerCase().includes(f)));
  }, [genres, gq, pinned, lang]); // eslint-disable-line react-hooks/exhaustive-deps
  const groups = useMemo(() => FACET_GROUPS.map((k) => [k, glist.filter((g) => (g.group || 'genre') === k)] as const).filter(([, l]) => l.length), [glist]);

  const active: [string, () => void][] = [
    ...tags.map((x) => [genreName(x), () => toggleTag(x)] as [string, () => void]),
    ...(priceF ? [[prices.find((p) => p[0] === priceF)?.[1] || priceF, () => set({ price: null })] as [string, () => void]] : []),
    ...(rating ? [[`★ ${rating}+`, () => set({ rating: null })] as [string, () => void]] : []),
    ...(search ? [[`“${search}”`, () => set({ q: null })] as [string, () => void]] : []),
    ...(since ? [[t('Since your last visit', '自上次来访'), () => set({ since: null })] as [string, () => void]] : []),
    ...(by ? [[(who ? t('By {who}', '作者：{who}', { who }) : t('By this creator', '作者：该创作者')), () => set({ by: null, who: null })] as [string, () => void]] : []),
  ];

  const topGenres = genres.filter((g) => g.tag !== pinned).slice(0, 8);

  return (
    <>
      {head}
      <section className="pl-sec" ref={top}>
        {/* Key Colour filter toolbar: quick genre chips + free toggle + sort + view + deep filter sheet */}
        <div className="hc-col" style={{ gap: 16 }}>
        <div className="pl-filters">
          <div className="chips">
            <Chip active={!tags.length} onClick={() => set({ tag: null })}>{t('All', '全部')}</Chip>
            {!own && all === null && [76, 92, 84].map((w) => <span key={w} className="hc-chip"><SkT w={w} /></span>)}
            {topGenres.map((g) => (
              <Chip
                key={g.tag}
                active={tags.includes(g.tag)}
                dotColor={keyColorFor(g.tag).hex}
                onClick={() => toggleTag(g.tag)}
              >
                {genreName(g.tag)}
              </Chip>
            ))}
          </div>
        </div>

        <div className="pl-toolbar">
          <SearchBox initial={search} onSubmit={(s) => set({ q: s || null })} />
          <div className="pl-filter-actions">
            <label className="hc-switch">
              <input type="checkbox" checked={priceF === 'free'} onChange={(e) => set({ price: e.target.checked ? 'free' : null })} />
              <span className="hc-track" />
              <span>{t('Free only', '只看免费')}</span>
            </label>
            <PillSelect label={t('Sort by', '排序')} value={sort} options={sorts} onChange={(v) => set({ sort: v === 'trending' ? null : v })} />
            <div className="hc-seg" role="group" aria-label={t('View', '视图')}>
              <button type="button" aria-pressed={view === 'grid'} onClick={() => set({ view: null })} aria-label={t('Cards', '卡片')}><Icon kind="grid" /></button>
              <button type="button" aria-pressed={view === 'list'} onClick={() => set({ view: 'list' })} aria-label={t('List', '列表')}><Icon kind="list" /></button>
            </div>
            <Button size="sm" icon={<Icon kind="filter" />} onClick={openDrawer}>
              {t('Filters', '筛选')}{active.length > 0 ? ` (${active.length})` : ''}
            </Button>
          </div>
          <span className="pl-count-note hc-mute hc-small hc-num" aria-live="polite">
            {busy && !matched ? t('Searching…', '搜索中…')
              : error && !matched ? t('Could not load games', '未能加载游戏列表')
              : total ? t('{from}–{to} of {total} games', '第 {from}–{to} 款，共 {total} 款', { from: num(from), to: num(to), total: num(total) })
              : t('No games', '没有游戏')}
          </span>
        </div>

        {active.length > 0 && (
          <div className="hc-row wrap pl-active-filters" style={{ gap: 8 }}>
            {active.map(([l, off], k) => (
              <Chip key={k} active onClick={off}>{l} <Icon kind="x" /></Chip>
            ))}
            {/* with no results the empty state's own button clears them: one way to clear, not two */}
            {!(matched && !matched.games.length) && <Button variant="ghost" size="sm" onClick={() => navigate(base + (sort !== 'trending' ? '?sort=' + sort : ''), false)}>
              {t('Clear all', '全部清除')}
            </Button>}
          </div>
        )}
      </div>

      {/* Results */}
      {error && !matched ? (
        <Fail error={error} retry={load} />
      ) : !matched ? (
        view === 'list' ? <Skeleton className="hc-col" style={{ gap: 10 }}>
          {Array.from({ length: 6 }, (_, i) => <SkGameRow key={i} i={i} />)}
        </Skeleton> : <SkGrid />
      ) : matched.games.length ? (
        <div className="hc-col" style={{ gap: 28, opacity: busy ? 0.65 : 1, transition: 'opacity var(--dur-fast)' }}>
          {error && (
            <Notice tone="warn" title={t('Could not refresh results', '刷新结果失败')} actions={<Button size="sm" onClick={load}>{t('Retry', '重试')}</Button>}>
              {error.message}
            </Notice>
          )}
          {view === 'list' ? (
            <div className="hc-col" style={{ gap: 10 }}>
              {matched.games.map((g, i) => (
                <GameRow key={g.id} g={g} rank={sort === 'trending' || sort === 'top' || sort === 'played' ? from + i : undefined} />
              ))}
            </div>
          ) : (
            <div className="pl-grid">
              {matched.games.map((g) => (
                <GameTile key={g.id} g={g} fresh={!!fresh && !!g.published_at && g.published_at > fresh} />
              ))}
            </div>
          )}
          <Pager page={Math.min(page, pages)} pages={pages} href={(p) => href({ page: p > 1 ? String(p) : null }, true)} />
        </div>
      ) : (
        <EmptyState
          icon="search"
          title={page > 1 ? t('There is no page that far', '没有这么多页') : t('No games match that', '没有符合条件的游戏')}
          action={<Button variant="ink" onClick={() => navigate(page > 1 ? href({ page: null }) : base, false)}>{page > 1 ? t('Back to page 1', '回到第 1 页') : t('Clear filters', '清除筛选')}</Button>}
        >
          {t('Try a different search, another genre or fewer filters.', '换个关键词、换个类型，或者少选几个筛选条件。')}
        </EmptyState>
      )}

      {/* Filter DrawerSheet: holds draft selections until Done commits once; Cancel/Escape/backdrop discards draft */}
      <DrawerSheet
        open={drawer}
        onClose={closeDrawer}
        title={t('Filters', '筛选')}
        footer={
          <>
            <Button variant="ghost" onClick={() => setDraft({ price: '', rating: '', tags: [] })}>{t('Clear all', '全部清除')}</Button>
            <span className="hc-spacer" />
            <Button variant="ghost" onClick={closeDrawer}>{t('Cancel', '取消')}</Button>
            <Button variant="ink" onClick={commitDraft}>{t('Done', '完成')}</Button>
          </>
        }
      >
        <div className="hc-col" style={{ gap: 10 }}>
          <b className="hc-small">{t('Price', '价格')}</b>
          <div className="hc-row wrap" style={{ gap: 8 }}>
            {prices.map(([k, l]) => <Chip key={k || 'any'} active={draft.price === k} onClick={() => setDraft((d) => ({ ...d, price: k }))}>{l}</Chip>)}
          </div>
        </div>
        <div className="hc-col" style={{ gap: 10 }}>
          <b className="hc-small">{t('Players say', '玩家评分')}</b>
          <div className="hc-row wrap" style={{ gap: 8 }}>
            {ratings.map(([k, l]) => <Chip key={k || 'any'} active={draft.rating === k} onClick={() => setDraft((d) => ({ ...d, rating: k }))}>{l}</Chip>)}
          </div>
        </div>
        {genres.length > 10 && (
          <input
            className="hc-input"
            type="search"
            placeholder={t('Find a genre or tag', '查找类型或标签')}
            value={gq}
            onChange={(e) => setGq(e.target.value)}
            aria-label={t('Find a genre or tag', '查找类型或标签')}
          />
        )}
        {groups.map(([k, list]) => (
          <div className="hc-col" key={k} style={{ gap: 10 }}>
            <b className="hc-small">{k === 'genre' && pinned ? t('Narrow by genre', '再按类型筛选') : tagGroupName(k)}</b>
            <div className="hc-row wrap" style={{ gap: 8 }}>
              {list.slice(0, 24).map((g) => (
                <Chip key={g.tag} active={draft.tags.includes(g.tag)} dotColor={keyColorFor(g.tag).hex} onClick={() => toggleDraftTag(g.tag)}>
                  {genreName(g.tag)} <small style={{ opacity: 0.7 }}>{num(g.n)}</small>
                </Chip>
              ))}
            </div>
          </div>
        ))}
      </DrawerSheet>
      </section>
    </>
  );
}

export function Browse({ pending }: { pending?: boolean } = {}) {
  const q = query(), sort = q.get('sort') || '', tag = q.get('tag') || '', search = q.get('q') || '', since = q.get('since') || '', priceF = q.get('price') || '', who = q.get('who') || '', shelf = q.get('shelf') === 'new';
  const tags = tag.split(',').filter(Boolean);
  const title = search ? t('Results for “{search}”', '“{search}”的搜索结果', { search })
    : who ? t('Games by {who}', '{who} 的游戏', { who })
    : shelf ? t('New arrivals', '新上架')
    : since ? t('New since your last visit', '你上次来访后的新游戏')
    : tags.length === 1 ? t('{genre} games', '{genre}游戏', { genre: genreName(tags[0]) })
    : priceF === 'free' ? t('Free to play', '免费畅玩') : priceF === 'under5' ? t('Under $5', '5 美元以下') : priceF === 'trial' ? t('Try before you buy', '先试玩再购买') : priceF === 'sale' ? t('On sale', '限时特价')
    : sort === 'new' ? t('New releases', '新品上架') : sort === 'top' ? t('Top rated', '好评榜') : sort === 'playing' ? t('Playing now', '正在热玩') : sort === 'played' ? t('Most played', '最多游玩')
    : t('Browse all games', '浏览全部游戏');

  return (
    <Catalogue
      pending={pending}
      head={
        <section className="pl-hero">
          <h1 className="hc-display">{title}</h1>
          <p>{shelf
            ? t('Just released, and still earning their place in the store: a game moves to the main store once players stick with it. Play one and rate it.', '刚刚上架、仍在争取进入主商店的游戏：玩家愿意持续游玩后，它会进入主商店。玩一款并为它评分吧。')
            : t('Use categories to narrow down, or press / to search.', '用分类缩小范围，或者直接按 / 搜索。')}</p>
        </section>
      }
    />
  );
}

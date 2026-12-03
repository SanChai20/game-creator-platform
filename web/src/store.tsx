// The store's building blocks, shared by the home page, the browse and category pages and the game page: the store
// bar with its categories menu, instant search, the featured carousel, tabbed lists with a preview, shelves,
// category cartridges, the discovery queue and the pager. Everything here is sized for a catalogue of tens of
// thousands of games: lists are paged, rows scroll sideways, and nothing assumes a fixed number of games.
import { useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { CountUp } from './ui/count';
import { SkHits, SkShelf } from './skeletons';
import { SkT } from './ui/skeleton';
import { ago, api, artStyle, blurb, shown, count, CoverImg, GameTile, genreHue, genreName, lastVisit, Link, navigate, num, PriceTag, RARITY, rarity, rarityHint, recentPlays, SaleTag, seenGames, t, trialLabel, trialOf, MatureTag, useLocation, Verdict, type GameCard } from './lib';
import { creatorPath } from './follow';
import { LiquidHoverSurface, MarqueeRow } from './taste-fx';

export { genreHue, genreName, lastVisit };
export interface Genre { tag: string; n: number; covers?: string[]; group?: string | null }
const still = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
const hue = (tag?: string) => ({ '--h': tag ? genreHue(tag) : 350 } as CSSProperties);

// ---- the categories, fetched once per visit -----------------------------------------------------
let genresCache: Promise<Genre[]> | null = null;
export function useGenres() {
  const [list, setList] = useState<Genre[]>([]);
  useEffect(() => {
    genresCache ||= api<{ genres: Genre[] }>('/categories').then((r) => r.genres, () => { genresCache = null; return []; });
    let on = true; void genresCache.then((g) => { if (on) setList(g); }); return () => { on = false; };
  }, []);
  return list;
}

// ---- section heads ------------------------------------------------------------------------------
/** A section head: the title, a quiet note, and the way to see more. (`n` is accepted and not shown: sections are no longer numbered.) */
export function SectionHead({ title, note, to, more, children, live }: { n?: string; title: ReactNode; note?: ReactNode; to?: string; more?: ReactNode; children?: ReactNode; live?: boolean }) {
  return (
    <header className="sh">
      <div className="grow"><h2>{live && <i className="live-dot" aria-hidden="true" />}{title}</h2>{note && <p>{note}</p>}</div>
      {children}
      {to && <Link to={to} className="sh-all">{more || t('See all', '查看全部')} <em aria-hidden="true">→</em></Link>}
    </header>
  );
}

// ---- search -------------------------------------------------------------------------------------
/**
 * Search with instant results: up to six matching games appear under the box as you type; Enter opens the
 * highlighted game, or the full results on the browse page. "/" focuses it from anywhere.
 */
export function SearchBox({ initial = '', autoFocus, big, hotkey, onSubmit }: { initial?: string; autoFocus?: boolean; big?: boolean; hotkey?: boolean; onSubmit?: (q: string) => void }) {
  const [q, setQ] = useState(initial), [hits, setHits] = useState<GameCard[]>([]), [total, setTotal] = useState(0), [open, setOpen] = useState(false), [sel, setSel] = useState(-1), [wait, setWait] = useState(false);
  const box = useRef<HTMLInputElement>(null), wrap = useRef<HTMLDivElement>(null), id = useId(), seq = useRef(0);
  useEffect(() => { setQ(initial); }, [initial]);
  useEffect(() => {
    const s = q.trim(); if (s.length < 2) { setHits([]); setTotal(0); setWait(false); return; }
    const n = ++seq.current; setWait(true);
    const tm = setTimeout(() => {
      api<{ games: GameCard[]; total: number }>(`/games?q=${encodeURIComponent(s)}&limit=6&facets=0&sort=played`).then((r) => { if (n === seq.current) { setHits(r.games); setTotal(r.total); setSel(-1); setWait(false); } }, () => { if (n === seq.current) setWait(false); });
    }, 160);
    return () => clearTimeout(tm);
  }, [q]);
  useEffect(() => {
    if (!hotkey && !big) return;
    const f = (e: globalThis.KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey || (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)))) return;
      e.preventDefault(); box.current?.focus();
    };
    addEventListener('keydown', f); return () => removeEventListener('keydown', f);
  }, [big, hotkey]);
  useEffect(() => { const f = (e: MouseEvent) => { if (!wrap.current?.contains(e.target as Node)) setOpen(false); }; addEventListener('mousedown', f); return () => removeEventListener('mousedown', f); }, []);
  const go = (s: string) => { setOpen(false); box.current?.blur(); if (onSubmit) onSubmit(s); else navigate('/browse' + (s ? '?q=' + encodeURIComponent(s) : '')); };
  const key = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setSel((v) => Math.min(hits.length - 1, v + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setSel((v) => Math.max(-1, v - 1)); }
    else if (e.key === 'Escape') { setOpen(false); setSel(-1); }
    else if (e.key === 'Enter') { e.preventDefault(); if (sel >= 0 && hits[sel]) { setOpen(false); navigate(`/g/${hits[sel].slug}`); } else go(q.trim()); }
  };
  const show = open && q.trim().length >= 2;
  return (
    <div className={'sbox' + (big ? ' big' : '')} ref={wrap}>
      <svg className="sbox-i" viewBox="0 0 20 20" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5.5" /><path d="M13 13l4.5 4.5" /></svg>
      <input ref={box} type="search" value={q} autoFocus={autoFocus} placeholder={t('Search games, genres, creators', '搜索游戏、类型、创作者')}
        onChange={(e) => { setQ(e.target.value); setOpen(true); }} onFocus={() => setOpen(true)} onKeyDown={key}
        role="combobox" aria-expanded={show} aria-controls={id} aria-autocomplete="list" aria-activedescendant={sel >= 0 ? `${id}-${sel}` : undefined} aria-label={t('Search games', '搜索游戏')} />
      {(big || hotkey) && !q && <kbd className="sbox-k" aria-hidden="true">/</kbd>}
      {show && (
        <div className="sbox-pop surface-float" id={id} role="listbox">
          {hits.map(shown).map((g, i) => (
            <Link key={g.id} to={`/g/${g.slug}`} className={'sbox-row' + (i === sel ? ' on' : '')} onClick={() => setOpen(false)}>
              <span className="thumb" id={`${id}-${i}`} role="option" aria-selected={i === sel} style={g.cover ? undefined : artStyle(g.slug)}>{g.cover && <CoverImg g={g} src={g.cover} />}</span>
              <span className="grow"><b className="clip">{g.title}</b><small className="clip">{g.author} · {g.tags.slice(0, 2).map(genreName).join(' · ')}</small></span>
              <PriceTag g={g} className="sbox-p" />
            </Link>
          ))}
          {!hits.length && wait && <SkHits />}
          {!hits.length && !wait && <div className="sbox-none">{t('No games match yet.', '暂无匹配的游戏。')}</div>}
          <button type="button" className="sbox-all" onClick={() => go(q.trim())}>{total ? t('See all {total} results', '查看全部 {total} 个结果', { total: num(total) }) : t('Search the whole catalogue', '在全部游戏中搜索')} <em aria-hidden="true">↵</em></button>
        </div>
      )}
    </div>
  );
}

// ---- the store bar ------------------------------------------------------------------------------
/** The row of places under the top bar on every store page: the categories menu, the main lists and the queue. */
export function StoreBar() {
  const loc = useLocation(), path = loc.split('?')[0], qs = loc.includes('?') ? loc.slice(loc.indexOf('?')) : '';
  const [open, setOpen] = useState(false), ref = useRef<HTMLDivElement>(null), genres = useGenres();
  useEffect(() => { setOpen(false); }, [loc]);
  useEffect(() => {
    if (!open) return;
    const f = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const k = (e: globalThis.KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    addEventListener('mousedown', f); addEventListener('keydown', k); return () => { removeEventListener('mousedown', f); removeEventListener('keydown', k); };
  }, [open]);
  const on = (p: string, q = '') => (path === p && (q ? qs.includes(q) : !/sort=|price=/.test(qs)) ? ' on' : '');
  const links: [string, string, string][] = [
    ['/browse?sort=new', 'sort=new', t('New', '新上架')], ['/browse?sort=top', 'sort=top', t('Top rated', '好评')],
    ['/browse?price=sale', 'price=sale', t('On sale', '限时特价')], ['/browse?sort=playing', 'sort=playing', t('Playing now', '在玩')], ['/browse?price=free', 'price=free', t('Free', '免费')],
  ];
  return (
    <div className="sbar">
      <div className="wrap">
        <Link to="/browse" className={'sbar-a' + on('/browse')}>{t('All games', '全部游戏')}</Link>
        <div className="sbar-cats" ref={ref}>
          <button type="button" className={'sbar-a sbar-btn' + (open ? ' open' : '') + (path.startsWith('/c/') || path === '/categories' ? ' on' : '')} aria-expanded={open} aria-haspopup="true" onClick={() => setOpen(!open)}>
            {t('Categories', '分类')}<em className="caret" aria-hidden="true" />
          </button>
          {open && (
            <div className="mega surface-float" role="menu">
              <div className="mega-h"><b>{t('Browse by category', '按分类浏览')}</b><Link to="/categories" className="sh-all">{t('All categories', '全部分类')} <em>→</em></Link></div>
              <div className="mega-grid">
                {genres.slice(0, 30).map((g) => <Link key={g.tag} to={`/c/${encodeURIComponent(g.tag)}`} className="mega-i" style={hue(g.tag)}><i aria-hidden="true" /><span className="clip">{genreName(g.tag)}</span><small className="num">{num(g.n)}</small></Link>)}
                {!genres.length && <span className="dim fs-sm">{t('Loading…', '加载中…')}</span>}
              </div>
              <div className="mega-f">
                <Link to="/browse?sort=new">{t('New releases', '新品')}</Link><Link to="/browse?sort=top">{t('Top rated', '好评榜')}</Link><Link to="/browse?price=free">{t('Free to play', '免费游戏')}</Link><Link to="/browse?price=under5">{t('Under $5', '5 美元以下')}</Link><Link to="/browse?price=sale">{t('On sale', '限时特价')}</Link><Link to="/queue">{t('Discovery queue', '探索队列')}</Link>
              </div>
            </div>
          )}
        </div>
        <nav className="sbar-links" aria-label={t('Store', '商店')}>
          {links.map(([to, q, l]) => <Link key={to} to={to} className={'sbar-a' + on('/browse', q)}>{l}</Link>)}
          <Link to="/queue" className={'sbar-a' + (path === '/queue' ? ' on' : '')}>{t('Your queue', '探索队列')}</Link>
        </nav>
      </div>
    </div>
  );
}

// ---- the lead ------------------------------------------------------------------------------------
/**
 * The home page's lead: one game, large. The block is the shade side of the page; the game's picture is the lit side,
 * cut in along a slanted edge. The other picks sit underneath as small covers. It advances by itself every eight
 * seconds, stops while you hover or focus it, and never moves on its own under reduced motion.
 */
/** Why a game is in the lead: today's pick reason, or for the trending fallback its place. */
function pickLabel(g: GameCard, i: number): string {
  switch (g.pick) {
    case 'featured': return t('Featured', '精选');
    case 'rising': return t('Rising fast', '人气飙升');
    case 'new': return t('New', '新上架');
    case 'gem': return t('Hidden gem', '宝藏佳作');
    case 'free': return t('Free', '免费');
    case 'trending': case 'more': return t('Trending', '热门');
  }
  return g.featured ? t('Featured', '精选') : i === 0 ? t('#1 this week', '本周第一') : t('Trending', '热门');
}

export function Spotlight({ games, stats }: { games: GameCard[]; stats?: StoreStats }) {
  const picks = games.slice(0, 6).map(shown), [i, setI] = useState(0), [paused, setPaused] = useState(false), [manualPause, setManualPause] = useState(false);
  const calm = useMemo(still, []);
  useEffect(() => {
    if (calm || paused || manualPause || picks.length < 2) return;
    const tm = setTimeout(() => setI((v) => (v + 1) % picks.length), 8000);
    return () => clearTimeout(tm);
  }, [i, paused, manualPause, calm, picks.length]);
  if (!picks.length) return null;
  const g = picks[Math.min(i, picks.length - 1)], rar = rarity(g), R = RARITY[rar], step = (d: number) => setI((v) => (v + d + picks.length) % picks.length);
  const to = `/g/${g.slug}`, trial = trialOf(g);
  return (
    <section className="spot spot-full" aria-roledescription={t('carousel', '轮播')} aria-label={t('Today\'s picks', '今日推荐')}>
      <div className="hero hero-photo" style={hue(g.tags[0])} onMouseEnter={() => setPaused(true)} onMouseLeave={() => setPaused(false)} onFocus={() => setPaused(true)} onBlur={() => setPaused(false)}>
        <LiquidHoverSurface className="hero-art-surface">
          <Link to={to} className="hero-art" key={'a' + g.id} tabIndex={-1} aria-hidden="true">
            <span className="art" style={g.cover ? undefined : artStyle(g.slug)}>{g.cover && <CoverImg g={g} src={g.cover} />}<MatureTag g={g} /></span>
          </Link>
        </LiquidHoverSurface>
        <div className="wrap hero-stage-wrap">
          <div className="hero-box">
            <div className="hero-body ts-enter" key={'b' + g.id} aria-live={paused || manualPause ? 'polite' : 'off'}>
              <div className="hero-kicker-row">
                <span className="hero-idx num">{String(i + 1).padStart(2, '0')} / {String(picks.length).padStart(2, '0')}</span>
                <span className="stick">{pickLabel(g, i)}</span>
                <span className="hero-spotlight-tag">{t('Today\'s picks', '今日推荐')}</span>
              </div>
              <h2><Link to={to}>{g.title}</Link></h2>
              {blurb(g) && <p className="lede">{blurb(g)}</p>}
              <div className="hero-tags" style={{ '--rc': R.color } as CSSProperties}>
                {rar !== 'common' && <span className="rar" title={rarityHint()}>{R.name()}</span>}
                {g.tags.slice(0, 3).map((x) => <span key={x} className="gtag" style={hue(x)}>{genreName(x)}</span>)}
                <span className="hero-by">{g.author_id ? <Link to={creatorPath(g.author_id)}>{g.author}</Link> : g.author} · <Verdict g={g} /></span>
              </div>
              <div className="hero-buy">
                <Link to={to} className="btn btn-primary btn-lg">{g.price_cents > 0 ? t('View game', '查看游戏') : <><i className="play-tri" aria-hidden="true" />{t('Play free', '免费游玩')}</>}</Link>
                <PriceTag g={g} className="hero-price" /><SaleTag g={g} />
                {!!trial && <span className="trial-tag">{trialLabel(trial)}</span>}
              </div>
            </div>
            {picks.length > 1 && (
              <div className="hero-box-foot">
                <div className="hero-dots" role="tablist" aria-label={t('Today\'s picks', '今日推荐')}>
                  {picks.map((p, idx) => (
                    <button key={p.id} type="button" role="tab" aria-selected={idx === i}
                      className={'hero-dot' + (idx === i ? ' on' : '')}
                      aria-label={t('Pick {n}', '第 {n} 个推荐', { n: idx + 1 })}
                      onClick={() => setI(idx)} />
                  ))}
                </div>
                <div className="hero-step">
                  <button type="button" onClick={() => step(-1)} aria-label={t('Previous', '上一个')}>‹</button>
                  <button type="button" onClick={() => step(1)} aria-label={t('Next', '下一个')}>›</button>
                  <button type="button" className="hero-pause" aria-pressed={manualPause} onClick={() => setManualPause((m) => !m)} aria-label={manualPause ? t('Resume rotation', '继续轮播') : t('Pause rotation', '暂停轮播')}>
                    {manualPause ? t('Play', '继续') : t('Pause', '暂停')}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
      <div className="hero-ribbon">
        <div className="wrap hero-ribbon-in">
          <div className="hero-ribbon-copy">
            <h1>{t('Web games made by creators', '创作者与 AI 智能体')} <span>{t('and their AI agents', '打造的网页游戏')}</span></h1>
            <p>{t('Every one runs in your browser. Nothing to install, nothing to wait for.', '每一款都在浏览器里运行，无需安装，即点即玩。')}</p>
          </div>
          <Stats s={stats} dock />
        </div>
      </div>
    </section>
  );
}

/** Taste Skill `marquee-row` moment: continuous editorial category strip below the Play hero. */
export function CategoryMarquee({ list }: { list: Genre[] }) {
  if (list.length < 3) return null;
  const entries = list.slice(0, 14).map((g) => ({
    key: g.tag,
    label: genreName(g.tag),
    count: num(g.n),
    to: `/c/${encodeURIComponent(g.tag)}`,
  }));
  return (
    <div className="cat-mq-band">
      <MarqueeRow
        items={entries}
        label={t('Browse by category', '按分类浏览')}
        renderItem={(it, dup) => (
          <Link
            key={(dup ? 'd-' : '') + it.key}
            to={it.to!}
            className={'cat-mq-item' + (dup ? ' is-dup' : '')}
            style={hue(it.key)}
            tabIndex={dup ? -1 : undefined}
            aria-hidden={dup || undefined}
          >
            <i aria-hidden="true" />
            <span>{it.label}</span>
            <small className="num">{it.count}</small>
          </Link>
        )}
      />
    </div>
  );
}

// ---- key numbers --------------------------------------------------------------------------------
export interface StoreStats { games: number; new_week: number; playing: number; creators: number }
/** The store's key numbers. Without `s` (still loading) the figures are outlines under their real labels. */
export function Stats({ s, dock }: { s?: StoreStats; dock?: boolean }) {
  const v = (n: number, w: number) => (s ? num(n) : <SkT w={w} />);
  const items: [ReactNode, string, string][] = [
    [v(s?.games ?? 0, 40), t('web games', '款网页游戏'), '/browse'],
    [v(s?.playing ?? 0, 22), t('playing now', '人正在玩'), '/browse?sort=playing'],
    [v(s?.new_week ?? 0, 22), t('new this week', '本周新上架'), '/browse?sort=new'],
    [v(s?.creators ?? 0, 22), t(s?.creators === 1 ? 'creator' : 'creators', '位创作者'), '/create'],
  ];
  const cls = 'kpis' + (dock ? ' kpis-dock' : '');
  if (!s) return <div className={cls} aria-hidden="true">{items.map(([b, l], k) => <span key={k} className="kpi"><b className="num">{b}</b><span>{l}</span></span>)}</div>;
  return (
    <div className={cls}>{items.map(([v, l, to], k) => (
      <Link key={k} to={to} className={'kpi' + (k === 1 && s.playing > 0 ? ' is-live' : '') + (k === 1 && !s.playing ? ' is-zero' : '')}><b className="num"><CountUp value={v} /></b><span>{l}</span></Link>
    ))}</div>
  );
}

// ---- a game as a row ----------------------------------------------------------------------------
/** A game as one line: art, title, genres, the verdict and the price. For long lists and tabbed lists. */
export function GameRow({ g: raw, onFocus, active, rank }: { g: GameCard; onFocus?: () => void; active?: boolean; rank?: number }) {
  const g = shown(raw);
  return (
    <Link to={`/g/${g.slug}`} className={'grow-row' + (active ? ' on' : '') + (rank != null ? ' has-rank' : '')} onMouseEnter={onFocus} onFocus={onFocus}>
      {rank != null && <span className="gr-rank num">{String(rank).padStart(2, '0')}</span>}
      <span className="thumb" style={g.cover ? undefined : artStyle(g.slug)}>{g.cover && <CoverImg g={g} src={g.cover} />}</span>
      <span className="gr-main">
        <b className="clip">{g.title}</b>
        <span className="gr-tags">{g.tags.slice(0, 3).map((x) => <i key={x} style={hue(x)}>{genreName(x)}</i>)}</span>
      </span>
      <span className="gr-meta"><Verdict g={g} />{!!g.playing && <small className="live">{num(g.playing)} {t('playing', '人在玩')}</small>}{!g.playing && g.published_at && <small>{ago(g.published_at)}</small>}</span>
      <span className="gr-buy">{!!trialOf(g) && <small className="gr-trial">{trialLabel(trialOf(g), true)}</small>}<SaleTag g={g} /><PriceTag g={g} className={'gr-price' + (g.price_cents > 0 ? ' paid' : '')} /></span>
    </Link>
  );
}

/** The preview beside a tabbed list: the game under the pointer, large. */
function Preview({ g: raw }: { g: GameCard }) {
  const g = shown(raw), R = RARITY[rarity(g)];
  return (
    <Link to={`/g/${g.slug}`} className="tl-prev surface" key={g.id} style={hue(g.tags[0])}>
      <span className="art" style={g.cover ? undefined : artStyle(g.slug)}>{g.cover && <CoverImg g={g} src={g.cover} />}<MatureTag g={g} /></span>
      <span className="tl-prev-b">
        <b>{g.title}</b>
        {blurb(g) && <span className="mute fs-sm">{blurb(g)}</span>}
        <span className="row s wrapx" style={{ '--rc': R.color } as CSSProperties}>{rarity(g) !== 'common' && <span className="rar">{R.name()}</span>}{g.tags.slice(0, 4).map((x) => <i key={x} className="gtag" style={hue(x)}>{genreName(x)}</i>)}</span>
        <span className="tl-prev-v"><Verdict g={g} full /></span>
        <span className="mute fs-sm">{t('by', '作者')} {g.author} · {count(g.plays, 'play', 'plays', '次游玩')}</span>
      </span>
    </Link>
  );
}

/** Steam-style tabbed lists: several lists under one head, a row per game, and a large preview of the one in focus. */
export function TabbedLists({ n, title, tabs }: { n?: string; title: ReactNode; tabs: { key: string; label: string; to: string; games: GameCard[] }[] }) {
  const usable = tabs.filter((x) => x.games.length), [k, setK] = useState(usable[0]?.key || ''), [focus, setFocus] = useState(0);
  const tab = usable.find((x) => x.key === k) || usable[0];
  useEffect(() => { setFocus(0); }, [k]);
  if (!tab) return null;
  const list = tab.games.slice(0, 10), cur = list[Math.min(focus, list.length - 1)];
  return (
    <section className="tl">
      <SectionHead n={n} title={title} to={tab.to} more={t('See more', '查看更多')}>
        <div className="tl-tabs" role="tablist">
          {usable.map((x) => <button key={x.key} type="button" role="tab" aria-selected={x.key === tab.key} className={x.key === tab.key ? 'on' : ''} onClick={() => setK(x.key)}>{x.label}</button>)}
        </div>
      </SectionHead>
      <div className="tl-body" role="tabpanel">
        <div className="tl-list">{list.map((g, i) => <GameRow key={g.id} g={g} rank={i + 1} active={i === focus} onFocus={() => setFocus(i)} />)}</div>
        {cur && <Preview g={cur} />}
      </div>
    </section>
  );
}

// ---- shelves ------------------------------------------------------------------------------------
/** A row of games that scrolls sideways, with a numbered head, a short note and a way to see the whole list. */
export function Shelf({ n, title, note, to, more, games, live, rank, freshSince, list }: { n?: string; title: ReactNode; note?: ReactNode; to?: string; more?: ReactNode; games: GameCard[]; live?: boolean; rank?: boolean; freshSince?: number | null; list?: boolean }) {
  const row = useRef<HTMLDivElement>(null), [edge, setEdge] = useState({ l: false, r: true });
  const check = useCallback(() => { const el = row.current; if (!el) return; setEdge({ l: el.scrollLeft > 8, r: el.scrollLeft + el.clientWidth < el.scrollWidth - 8 }); }, []);
  useEffect(() => { check(); }, [games, check]);
  if (!games.length) return null;
  // the compact form: a short list in one box, for the paired lists at the foot of the front page
  if (list) return (
    <section className={'shelf mini' + (live ? ' is-live' : '')}>
      <SectionHead n={n} title={title} to={to} more={more} live={live} />
      <div className="mini-list surface">{games.slice(0, 4).map(shown).map((g, k) => (
        <Link key={g.id} to={`/g/${g.slug}`} className="mini-row">
          {rank && <span className="gr-rank num">{String(k + 1).padStart(2, '0')}</span>}
          <span className="thumb" style={g.cover ? undefined : artStyle(g.slug)}>{g.cover && <CoverImg g={g} src={g.cover} />}</span>
          <span className="grow"><b className="clip">{g.title}</b><small className="clip">{g.tags.slice(0, 2).map(genreName).join(' · ')}</small></span>
          <span className="mini-buy"><SaleTag g={g} /><PriceTag g={g} className={'gr-price' + (g.price_cents > 0 ? ' paid' : '')} /></span>
        </Link>
      ))}</div>
    </section>
  );
  const page = (d: number) => { const el = row.current; if (el) el.scrollBy({ left: d * el.clientWidth * 0.85, behavior: still() ? 'auto' : 'smooth' }); };
  return (
    <section className={'shelf' + (live ? ' is-live' : '') + (rank ? ' ranked' : '')}>
      <SectionHead n={n} title={title} note={note} to={to} more={more} live={live}>
        <div className="shelf-nav" hidden={!edge.l && !edge.r}>
          <button type="button" onClick={() => page(-1)} disabled={!edge.l} aria-label={t('Scroll back', '向左滚动')}>‹</button>
          <button type="button" onClick={() => page(1)} disabled={!edge.r} aria-label={t('Scroll on', '向右滚动')}>›</button>
        </div>
      </SectionHead>
      <div className={'shelf-row' + (edge.l ? ' more-l' : '') + (edge.r ? ' more-r' : '')} ref={row} onScroll={check}>
        {games.map((g, k) => <div className="shelf-cell" key={g.id}>{rank && <span className="rank" aria-hidden="true">{k + 1}</span>}<GameTile g={g} fresh={!!freshSince && !!g.published_at && g.published_at > freshSince} /></div>)}
      </div>
    </section>
  );
}

// ---- categories as cartridges -------------------------------------------------------------------
/** A category as a game cartridge: ridged top, the three most played covers fanned out, and a label in its colour. */
export function Cartridge({ g }: { g: Genre }) {
  const covers = g.covers || [];
  return (
    <Link to={`/c/${encodeURIComponent(g.tag)}`} className="cart" style={hue(g.tag)}>
      <span className="cart-art" aria-hidden="true">
        {covers.length ? covers.slice(0, 3).map((c, k) => <img key={k} src={c} alt="" loading="lazy" decoding="async" className={'c' + k} />) : <span className="cart-blank" />}
      </span>
      <span className="cart-label"><b className="clip">{genreName(g.tag)}</b><small className="num">{num(g.n)} {g.n === 1 ? t('game', '款') : t('games', '款')}</small></span>
    </Link>
  );
}
export function Cartridges({ n, list, title, to, max = 12, compact }: { n?: string; list: Genre[]; title?: ReactNode; to?: string; max?: number; compact?: boolean }) {
  if (!list.length) return null;
  return (
    <section className={'carts' + (compact ? ' compact' : '')}>
      <SectionHead n={n} title={title || t('Browse by category', '按分类浏览')} to={to ?? '/categories'} more={t('All categories', '全部分类')} />
      {compact ? (() => {
        const used = new Set<string>();
        return (
          <div className="cat-tiles">
            {list.slice(0, max).map((g) => {
              const cover = g.covers?.find((c) => !used.has(c)) ?? g.covers?.[0];
              if (cover) used.add(cover);
              return (
                <Link key={g.tag} to={`/c/${encodeURIComponent(g.tag)}`} className="cat-tile surface" style={hue(g.tag)}>
                  <span className="cat-tile-art" aria-hidden="true">
                    {cover ? <img src={cover} alt="" loading="lazy" decoding="async" /> : <span className="cat-tile-blank" />}
                  </span>
                  <span className="cat-tile-foot">
                    <span className="cat-pill-dot" aria-hidden="true" />
                    <b className="clip">{genreName(g.tag)}</b>
                    <small className="num">{num(g.n)}</small>
                  </span>
                </Link>
              );
            })}
          </div>
        );
      })() : (
        <div className="cart-grid">{list.slice(0, max).map((g) => <Cartridge key={g.tag} g={g} />)}</div>
      )}
    </section>
  );
}

// ---- reasons to come back -----------------------------------------------------------------------
/** "Jump back in" (games this browser played) and "new since your last visit". Shows nothing on a first visit. */
export function Since({ newCount, since, recent: showRecent = true }: { newCount: number; since: number | null; recent?: boolean }) {
  const [all] = useState(() => recentPlays().slice(0, 4)), recent = showRecent ? all : [];
  if (!recent.length && !newCount) return null;
  return (
    <div className="since">
      {recent.length > 0 && (
        <div className="since-recent surface">
          <span className="since-h">{t('Jump back in', '继续玩')}</span>
          <div className="since-list">{recent.map(shown).map((r) => (
            <Link key={r.slug} to={`/g/${r.slug}`} className="since-item">
              <span className="thumb" style={artStyle(r.slug)}>{r.cover && <img src={r.cover} alt="" loading="lazy" onError={(e) => { e.currentTarget.style.display = 'none'; }} />}</span>
              <span className="grow"><b className="clip">{r.title}</b><small>{ago(r.at)}</small></span>
            </Link>))}</div>
        </div>
      )}
      {newCount > 0 && since && <Link to={`/browse?sort=new&since=${since}`} className="since-new"><b className="num">{num(newCount)}</b><span>{newCount === 1 ? t('new game since your last visit', '款新游戏，自你上次来访后上架') : t('new games since your last visit', '款新游戏，自你上次来访后上架')}</span><em aria-hidden="true">→</em></Link>}
    </div>
  );
}

/** The discovery queue's invitation: how many picks are waiting, with the next three covers fanned out. */
export function QueueBand({ pool }: { pool: GameCard[] }) {
  const [seen] = useState(() => new Set(seenGames()));
  const left = pool.filter((g) => !seen.has(g.slug));
  if (pool.length < 3) return null;
  const fan = (left.length ? left : pool).slice(0, 3).map(shown);
  return (
    <Link to="/queue" className="qband surface">
      <span className="qband-fan" aria-hidden="true">{fan.map((g, k) => <span key={g.id} className={'q' + k} style={g.cover ? undefined : artStyle(g.slug)}>{g.cover && <CoverImg g={g} src={g.cover} />}</span>)}</span>
      <span className="grow">
        <span className="eyebrow sig">{t('Your discovery queue', '你的探索队列')}</span>
        <b>{left.length ? (left.length === 1 ? t('1 game you haven\'t opened yet', '1 款你还没打开过的游戏') : t('{n} games you haven\'t opened yet', '{n} 款你还没打开过的游戏', { n: left.length })) : t('You have seen every pick. New ones arrive daily.', '推荐已全部看完，每天都有新游戏。')}</b>
        <small>{t('One at a time, with the facts that matter. Skip what you do not fancy.', '一次一款，只看重点，不喜欢就跳过。')}</small>
      </span>
      <span className="btn btn-primary">{t('Start the queue', '开始探索')} <em aria-hidden="true">→</em></span>
    </Link>
  );
}

/** "More like this" for a game page: the same genre, most played first, without the game itself. */
export function MoreLike({ tag, slug, n }: { tag?: string; slug: string; n?: string }) {
  const [games, setGames] = useState<GameCard[] | null>(null);
  useEffect(() => {
    if (!tag) { setGames([]); return; }
    api<{ games: GameCard[] }>(`/games?tag=${encodeURIComponent(tag)}&limit=13&facets=0&sort=played`).then((r) => setGames(r.games.filter((g) => g.slug !== slug).slice(0, 12)), () => setGames([]));
  }, [tag, slug]);
  if (!games) return <SkShelf />;
  return <Shelf n={n} title={t('More {tag} games', '更多{tag}游戏', { tag: genreName(tag || '') })} to={`/c/${encodeURIComponent(tag || '')}`} games={games} />;
}
/** "More from this creator" for a game page. */
export function MoreFrom({ owner, author, slug, n }: { owner?: string; author: string; slug: string; n?: string }) {
  const [games, setGames] = useState<GameCard[] | null>(null);
  useEffect(() => {
    if (!owner) { setGames([]); return; }
    api<{ games: GameCard[] }>(`/games?by=${encodeURIComponent(owner)}&limit=13&facets=0&sort=played`).then((r) => setGames(r.games.filter((g) => g.slug !== slug).slice(0, 12)), () => setGames([]));
  }, [owner, slug]);
  if (!games) return <SkShelf />;
  return <Shelf n={n} title={t('More from {author}', '{author} 的更多作品', { author })} to={owner ? creatorPath(owner) : undefined} more={t('View profile', '查看主页')} games={games} />;
}

// ---- paging -------------------------------------------------------------------------------------
export { Pager } from './ui';

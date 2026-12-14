// HearthCade 2027 · Key Colour Play storefront building blocks:
// .pl-stage + .pl-picks colour-shifting hero, .pl-rail horizontal shelves with 56px arrows,
// .pl-poster editor picks, .pl-rank big-numeral rankings, .pl-tiles category plates,
// SearchBox, QueueBand, MoreLike, MoreFrom.
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { SkHits, SkShelf } from './skeletons';
import { ago, api, blurb, shown, count, CoverImg, coverAt, coverProps, GameTile, genreHue, genreName, lastVisit, Link, navigate, num, price, PriceTag, recentPlays, SaleTag, seenGames, t, trialLabel, trialOf, MatureTag, useLang, Verdict, type GameCard } from './lib';
import { Button, Icon, keyColorFor, coverFit, keyStyle, setDocumentKeyColor, wordFit } from './ui';
import { creatorPath } from './follow';
import { useTallFrame } from './portrait';
import { CoverMotion } from './cover-motion';

export { genreHue, genreName, lastVisit };
export interface Genre { tag: string; n: number; covers?: string[]; group?: string | null }
export interface StoreStats { games: number; new_week: number; playing: number; creators: number }
const still = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

// ---- Categories fetched once per session ------------------------------------------------------
let genresCache: Promise<Genre[]> | null = null;
export function useGenres() {
  const [list, setList] = useState<Genre[] | null>(null);
  useEffect(() => {
    genresCache ||= api<{ genres: Genre[] }>('/categories').then((r) => r.genres, () => { genresCache = null; return []; });
    let on = true; void genresCache.then((g) => { if (on) setList(g); }); return () => { on = false; };
  }, []);
  return list;
}

// ---- Section head (.pl-head) ------------------------------------------------------------------
export function SectionHead({ title, note, to, more, children, extra, live }: { n?: string; title: ReactNode; note?: ReactNode; to?: string; more?: ReactNode; children?: ReactNode; extra?: ReactNode; live?: boolean }) {
  return (
    <header className="pl-head">
      <h2 className="hc-display">{live && <i className="live-dot" aria-hidden="true" />}{title}</h2>
      <span className="hc-spacer" />
      {children}
      {extra}
      {to && <Button to={to}>{more || t('See all', '查看全部')}</Button>}
      {note && <p>{note}</p>}
    </header>
  );
}

// ---- SearchBox (used in Browse and inline search) ---------------------------------------------
export function SearchBox({ initial = '', autoFocus, big, hotkey, onSubmit }: { initial?: string; autoFocus?: boolean; big?: boolean; hotkey?: boolean; onSubmit?: (q: string) => void }) {
  const [q, setQ] = useState(initial), [hits, setHits] = useState<GameCard[]>([]), [total, setTotal] = useState(0), [open, setOpen] = useState(false), [sel, setSel] = useState(-1), [wait, setWait] = useState(false);
  const box = useRef<HTMLInputElement>(null), wrap = useRef<HTMLDivElement>(null), id = useId(), seq = useRef(0);
  useEffect(() => { setQ(initial); }, [initial]);
  useEffect(() => {
    const s = q.trim(); if (s.length < 2) { setHits([]); setTotal(0); setWait(false); return; }
    const n = ++seq.current; setWait(true);
    const tm = setTimeout(() => {
      api<{ games: GameCard[]; total: number }>(`/games?q=${encodeURIComponent(s)}&limit=6&facets=0&sort=played`)
        .then((r) => { if (n === seq.current) { setHits(r.games); setTotal(r.total); setSel(-1); setWait(false); } }, () => { if (n === seq.current) setWait(false); });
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
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setSel((v) => Math.min(hits.length - 1, v + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setSel((v) => Math.max(-1, v - 1)); }
    else if (e.key === 'Escape') { setOpen(false); setSel(-1); }
    else if (e.key === 'Enter') { e.preventDefault(); if (sel >= 0 && hits[sel]) { setOpen(false); navigate(`/g/${hits[sel].slug}`); } else go(q.trim()); }
  };
  const show = open && q.trim().length >= 2;
  return (
    <div className="hc-search" ref={wrap} style={{ position: 'relative', flex: 1, minWidth: 0 }}>
      <Icon kind="search" />
      <input
        ref={box}
        className="hc-input"
        type="search"
        value={q}
        autoFocus={autoFocus}
        placeholder={t('Search games, genres, creators', '搜索游戏、类型、创作者')}
        onChange={(e) => { setQ(e.target.value); setOpen(true); }}
        onFocus={() => setOpen(true)}
        onKeyDown={onKey}
        role="combobox"
        aria-expanded={show}
        aria-controls={id}
        aria-autocomplete="list"
        aria-label={t('Search games', '搜索游戏')}
      />
      {show && (
        <div className="hc-surface-float hc-palette-list" id={id} role="listbox" style={{ position: 'absolute', left: 0, right: 0, top: 'calc(100% + 8px)', zIndex: 'var(--z-modal)', padding: 8 }}>
          {hits.map(shown).map((g, i) => (
            <Link key={g.id} to={`/g/${g.slug}`} className={'hc-palette-item' + (i === sel ? ' is-on' : '')} style={keyStyle(g.slug)} onClick={() => setOpen(false)}>
              <span className="hc-thumb" style={keyStyle(g.slug)}>{g.cover && <CoverImg g={g} src={g.cover} sizes="96px" />}</span>
              <span className="grow"><b className="clip" style={{ display: 'block' }}>{g.title}</b><small className="hc-mute">{g.author}</small></span>
              <PriceTag g={g} />
            </Link>
          ))}
          {!hits.length && wait && <SkHits />}
          {!hits.length && !wait && <div className="hc-mute" style={{ padding: '16px 14px' }}>{t('No games match yet.', '暂无匹配的游戏。')}</div>}
          <button type="button" className="hc-palette-item" onClick={() => go(q.trim())}>
            <span className="hc-palette-ic"><Icon kind="search" /></span>
            <b>{total ? t('See all {total} results', '查看全部 {total} 个结果', { total: num(total) }) : t('Search the whole catalogue', '在全部游戏中搜索')}</b>
            <span>↵</span>
          </button>
        </div>
      )}
    </div>
  );
}

/** Legacy StoreBar no-op: the floating bottom `.pl-dock` replaces the old sub-header bar. */
export function StoreBar() { return null; }

// ---- Spotlight: Key Colour Stage + colour-switching Picks row ---------------------------------
function pickLabel(g: GameCard, i: number): string {
  switch (g.pick) {
    case 'featured': return t('Today\'s pick', '今日推荐');
    case 'rising': return t('Rising fast', '人气飙升');
    case 'new': return t('New', '新上架');
    case 'gem': return t('Hidden gem', '宝藏佳作');
    case 'free': return t('Free', '免费');
    case 'trending': case 'more': return t('Trending', '热门');
  }
  return g.featured ? t('Today\'s pick', '今日推荐') : i === 0 ? t('#1 this week', '本周第一') : t('Trending', '热门');
}

// The stage has a fixed height, so a long title can push the kicker or the buttons past its edges (three lines of a
// big CJK title already do on a 1080p screen). The CSS sizes the title to the width; this then lowers it, only as far
// as needed, until the kicker, title, blurb and buttons fit the copy block's height. Past the floor the line clamp ends
// the title in an ellipsis.
const TITLE_FLOOR = 22;
function useFitTitle(box: RefObject<HTMLElement | null>, key: string) {
  useLayoutEffect(() => {
    const copy = box.current?.querySelector<HTMLElement>('.copy');
    const h1 = copy?.querySelector<HTMLElement>('h1');
    if (!copy || !h1) return;
    const fit = () => {
      h1.style.removeProperty('font-size');
      const kids = [...copy.children] as HTMLElement[];
      const gap = parseFloat(getComputedStyle(copy).rowGap) || 0;
      const others = kids.reduce((sum, k) => (k === h1 ? sum : sum + k.offsetHeight), 0) + gap * Math.max(0, kids.length - 1);
      const room = copy.clientHeight + 1;
      if (others + h1.offsetHeight <= room) return;
      let hi = parseFloat(getComputedStyle(h1).fontSize), lo = Math.min(TITLE_FLOOR, hi);
      for (let n = 0; n < 9 && hi - lo > 0.5; n++) {
        const mid = (lo + hi) / 2;
        h1.style.fontSize = `${mid}px`;
        if (others + h1.offsetHeight <= room) lo = mid; else hi = mid;
      }
      h1.style.fontSize = `${Math.floor(lo)}px`;
    };
    fit();
    // the copy block's own size changes with the window, not with the title, so this never feeds itself
    const ro = new ResizeObserver(fit);
    ro.observe(copy);
    let live = true;
    document.fonts?.ready.then(() => { if (live) fit(); });
    return () => { live = false; ro.disconnect(); };
  }, [box, key]);
}

export function Spotlight({ games }: { games: GameCard[]; stats?: StoreStats }) {
  const lang = useLang();
  // shown() picks each game's title, blurb and cover in the reader's language, so a language switch redoes it
  const picks = useMemo(() => games.slice(0, 5).map(shown), [games, lang]);
  const [i, setI] = useState(0);
  const [paused, setPaused] = useState(false);
  const [inView, setInView] = useState(true);
  const [visible, setVisible] = useState(() => typeof document === 'undefined' || !document.hidden);
  const calm = useMemo(still, []);

  const g = picks[Math.min(i, Math.max(0, picks.length - 1))];
  // a tall art frame (desktop) shows the game's portrait cover when it has one, else the 16:9 cover letterboxed
  const stage = useRef<HTMLDivElement>(null), artBox = useRef<HTMLElement | null>(null);
  useEffect(() => { artBox.current = stage.current?.querySelector<HTMLElement>('.art') ?? null; });
  const tall = useTallFrame(artBox, !!g?.portrait);
  const kc = g ? keyColorFor(g.slug) : null;
  useFitTitle(stage, g ? `${lang}\n${g.title}\n${blurb(g)}\n${g.price_cents}\n${i}` : '');

  // Recolour document :root (--key) so the floating dock's search orb matches the stage!
  useEffect(() => {
    if (kc) setDocumentKeyColor(kc);
  }, [kc]);

  useEffect(() => {
    const el = stage.current;
    const onVis = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', onVis);
    if (!el || typeof IntersectionObserver === 'undefined') return () => document.removeEventListener('visibilitychange', onVis);
    const io = new IntersectionObserver((es) => setInView(es.some((e) => e.isIntersecting)), { threshold: 0.05 });
    io.observe(el);
    return () => { io.disconnect(); document.removeEventListener('visibilitychange', onVis); };
  }, []);

  useEffect(() => {
    if (calm || paused || !inView || !visible || picks.length < 2) return;
    const tm = setTimeout(() => setI((v) => (v + 1) % picks.length), 8500);
    return () => clearTimeout(tm);
  }, [i, paused, inView, visible, calm, picks.length]);

  if (!g) return null;
  const to = `/g/${g.slug}`, trial = trialOf(g), genre = g.tags[0];
  // CJK text can break between any two characters, so only runs of other letters count as one word.
  const longestWord = Math.max(4, ...g.title.split(/[\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/u).map((word) => [...word].length));

  return (
    <section aria-label={t('Today\'s picks', '今日推荐')}>
      <div
        ref={stage}
        className="pl-stage"
        style={keyStyle(g.slug)}
        onMouseEnter={() => setPaused(true)}
        onMouseLeave={() => setPaused(false)}
      >
        <div className="copy">
          <div className="kicker">
            <span>{pickLabel(g, i)}</span>
            {genre && <span>{genreName(genre)}</span>}
            <span>{price(g.price_cents)}</span>
            {!!trial && <span>{trialLabel(trial, true)}</span>}
          </div>
          <h1 className="hc-display" style={{ '--title-em': longestWord * 0.98, '--title-len': textEm(g.title, 0.62) } as CSSProperties}>{g.title}</h1>
          {blurb(g) && <p style={{ '--blurb-len': textEm(blurb(g), 0.5) } as CSSProperties}>{blurb(g)}</p>}
          <div className="acts">
            <Button to={g.price_cents > 0 ? to : `${to}?play=1`} variant="onkey" size="lg" icon={<Icon kind="play" />}>
              {g.price_cents > 0 ? t('View game', '查看游戏') : t('Play now', '立即游玩')}
            </Button>
            <Button to={to} variant="tint" size="lg">
              {t('Details', '游戏详情')}
            </Button>
          </div>
        </div>
        <Link to={to} className={'art' + (tall ? ' is-portrait' : '')} aria-label={g.title}>
          {g.cover && !tall && <img className="art-bg" src={coverAt(g.cover, 320)} alt="" aria-hidden="true" decoding="async" />}
          {tall && g.portrait ? <CoverImg g={g} src={g.portrait} first sizes="(max-width: 900px) 100vw, 40vw" /> : g.cover ? <CoverImg g={g} src={g.cover} first sizes="(max-width: 900px) 100vw, 50vw" /> : <span className="hc-cover-fallback" title={g.title} style={coverFit(g.title)}><span>{g.title}</span></span>}
          {g.cover && !(tall && g.portrait) && <CoverMotion key={g.slug} src={g.cover_video} mature={g.mature} />}
          <MatureTag g={g} />
          {(g.playing ?? 0) > 0 ? (
            <span className="live"><i aria-hidden="true" />{t('{n} playing now', '{n} 人正在玩', { n: num(g.playing ?? 0) })}</span>
          ) : g.plays > 0 ? (
            <span className="live">{count(g.plays, 'play', 'plays', '次游玩')}</span>
          ) : null}
        </Link>
      </div>

      {picks.length > 1 && (
        <div className="pl-picks" role="group" aria-label={t('Switch featured game', '切换推荐')}>
          {picks.map((p, idx) => (
            <button
              key={p.id}
              type="button"
              className="pl-pick"
              aria-pressed={idx === i}
              onClick={() => setI(idx)}
            >
              <span className="hc-thumb" style={keyStyle(p.slug)}>
                {p.cover && <CoverImg g={p} src={p.cover} sizes="64px" />}
              </span>
              <span>
                <b>{p.title}</b>
                <small>{[p.tags[0] && genreName(p.tags[0]), price(p.price_cents)].filter(Boolean).join(' · ')}</small>
              </span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

/** Legacy CategoryMarquee alias -> renders null (Key Colour uses clean .pl-tiles below). */
export function CategoryMarquee(_props: { list: Genre[] }) { return null; }

// ---- Horizontal Rail Shelf (.pl-sec + .pl-rail + 56px .pl-arrows) -----------------------------
export function RailArrows({ rail, count }: { rail: RefObject<HTMLDivElement | null>; count: number }) {
  const [edges, setEdges] = useState({ previous: false, next: false });
  useEffect(() => {
    const el = rail.current;
    if (!el) return;
    const check = () => {
      const previous = el.scrollLeft > 1, next = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
      setEdges((old) => old.previous === previous && old.next === next ? old : { previous, next });
    };
    check();
    el.addEventListener('scroll', check, { passive: true });
    const observer = new ResizeObserver(check);
    observer.observe(el);
    return () => { el.removeEventListener('scroll', check); observer.disconnect(); };
  }, [rail, count]);

  const scroll = (direction: number) => {
    const el = rail.current;
    if (el) el.scrollBy({ left: direction * el.clientWidth * 0.82, behavior: still() ? 'auto' : 'smooth' });
  };
  // nothing to scroll to (the rail fits on screen): no arrows, rather than two that do nothing
  if (!edges.previous && !edges.next) return null;
  return (
    <div className="pl-arrows">
      <button type="button" className="hc-btn back" disabled={!edges.previous} onClick={() => scroll(-1)} aria-label={t('Previous', '上一组')}><Icon kind="arrow" /></button>
      <button type="button" className="hc-btn" disabled={!edges.next} onClick={() => scroll(1)} aria-label={t('Next', '下一组')}><Icon kind="arrow" /></button>
    </div>
  );
}

export function Shelf({ title, note, to, more, games, live, freshSince, big }: {
  n?: string; title: ReactNode; note?: ReactNode; to?: string; more?: ReactNode;
  games: GameCard[]; live?: boolean; rank?: boolean; freshSince?: number | null; list?: boolean; big?: boolean;
}) {
  const rail = useRef<HTMLDivElement>(null);
  if (!games.length) return null;
  return (
    <section className="pl-sec">
      <SectionHead title={title} note={note} to={to} more={more} live={live}>
        <RailArrows rail={rail} count={games.length} />
      </SectionHead>
      <div className={'pl-rail' + (big ? ' big' : '')} ref={rail}>
        {games.map((g) => (
          <GameTile key={g.id} g={g} fresh={!!freshSince && !!g.published_at && g.published_at > freshSince} />
        ))}
      </div>
    </section>
  );
}

// ---- Editor Picks Poster Rail (.pl-poster) ----------------------------------------------------
export function PosterRail({ title, games, to }: { title: ReactNode; games: GameCard[]; to?: string }) {
  const rail = useRef<HTMLDivElement>(null);
  if (!games.length) return null;
  const posters = games.slice(0, 8).map(shown);
  return (
    <section className="pl-sec">
      <SectionHead title={title} to={to}>
        <RailArrows rail={rail} count={posters.length} />
      </SectionHead>
      <div className="pl-rail big" ref={rail}>
        {posters.map((g) => (
          <Link key={g.id} to={`/g/${g.slug}`} className="pl-poster" style={keyStyle(g.slug)}>
            {g.cover && <CoverImg g={g} src={g.cover} sizes="(max-width: 560px) 86vw, (max-width: 1120px) 48vw, 34vw" />}
            <span className="row">
              <span className="pill">{g.tags[0] ? genreName(g.tags[0]) : price(g.price_cents)}</span>
            </span>
            <span className="row" style={{ alignItems: 'flex-end' }}>
              <h3 title={g.title} style={{ ...wordFit(g.title), '--title-len': textEm(g.title, 0.6) } as CSSProperties}>{g.title}</h3>
              <span className="round" aria-hidden="true"><Icon kind="play" /></span>
            </span>
          </Link>
        ))}
      </div>
    </section>
  );
}

// ---- Big-numeral Rankings with Segmented toggle (.pl-rank + .hc-seg) --------------------------
export function TabbedLists({ title, tabs }: { n?: string; title: ReactNode; tabs: { key: string; label: string; to: string; games: GameCard[] }[] }) {
  const usable = tabs.filter((x) => x.games.length);
  const [k, setK] = useState(usable[0]?.key || '');
  const tab = usable.find((x) => x.key === k) || usable[0];
  if (!tab) return null;

  return (
    <section className="pl-sec">
      <SectionHead title={title} to={tab.to} more={t('See all', '查看全部')}>
        <div className="hc-seg" role="tablist" aria-label={String(title)}>
          {usable.map((x) => (
            <button key={x.key} type="button" role="tab" aria-selected={x.key === tab.key} aria-pressed={x.key === tab.key} onClick={() => setK(x.key)}>
              {x.label}
            </button>
          ))}
        </div>
      </SectionHead>
      <div className="pl-rank" role="tabpanel">
        {tab.games.slice(0, 6).map(shown).map((g) => (
          <Link key={g.id} to={`/g/${g.slug}`} style={keyStyle(g.slug)}>
            <span className="hc-thumb" style={keyStyle(g.slug)}>
              {g.cover && <CoverImg g={g} src={g.cover} sizes="(max-width: 560px) 64px, 96px" />}
            </span>
            <span style={{ minWidth: 0 }}>
              <b>{g.title}</b>
              <small>{[g.rating != null && g.rating_count > 0 && `★ ${g.rating.toFixed(1)}`, g.tags[0] && genreName(g.tags[0]), count(g.plays, 'play', 'plays', '次游玩')].filter(Boolean).join(' · ')}</small>
            </span>
            {/* one kind of value in one place: the rating goes with the details, the price always sits on the right */}
            <span className="d">{price(g.price_cents)}</span>
          </Link>
        ))}
      </div>
    </section>
  );
}

// ---- Dense game row (for Browse list view) ----------------------------------------------------
export function GameRow({ g: raw, rank }: { g: GameCard; onFocus?: () => void; active?: boolean; rank?: number }) {
  const g = shown(raw);
  return (
    <Link to={`/g/${g.slug}`} className="pl-lrow" style={keyStyle(g.slug)}>
      <span className="hc-thumb" style={keyStyle(g.slug)}>
        {g.cover && <CoverImg g={g} src={g.cover} sizes="(max-width: 860px) 88px, 120px" />}
      </span>
      <div style={{ minWidth: 0 }}>
        <b>{rank != null ? `${rank}. ` : ''}{g.title}</b>
        <small>
          {[g.tags[0] && genreName(g.tags[0]), g.author, count(g.plays, 'play', 'plays', '次游玩')].filter(Boolean).join(' · ')}
        </small>
      </div>
      <div className="hc-row" style={{ gap: 10 }}>
        <Verdict g={g} />
        <SaleTag g={g} />
        <b className="hc-num">{price(g.price_cents)}</b>
      </div>
    </Link>
  );
}

// ---- Category Colour Plates (.pl-tiles + .pl-tile) --------------------------------------------
export function Cartridge({ g, large }: { g: Genre; large?: boolean }) {
  const cover = g.covers?.[0];
  return (
    <Link to={`/c/${encodeURIComponent(g.tag)}`} className={'pl-tile' + (large ? ' lg' : '')} style={keyStyle(g.tag)}>
      <b>{genreName(g.tag)}</b>
      <span>{num(g.n)} {g.n === 1 ? t('game', '款') : t('games', '款')}</span>
      {cover && <img {...coverProps(cover, '(max-width: 560px) 36vw, 240px')} alt="" loading="lazy" decoding="async" />}
    </Link>
  );
}

export function Cartridges({ list, title, to, max = 6 }: { n?: string; list: Genre[]; title?: ReactNode; to?: string; max?: number; compact?: boolean }) {
  if (!list.length) return null;
  // A count that fills whole rows of three (or two on phones) is laid out as an even grid, so no cell is left empty.
  const shown = list.slice(0, max), even = shown.length % 6 === 0;
  return (
    <section className="pl-sec">
      <SectionHead title={title || t('Browse by mood', '按心情找')} to={to ?? '/categories'} more={t('All categories', '全部分类')} />
      <div className={'pl-tiles' + (even ? ' is-even' : '')}>
        {shown.map((g, idx) => <Cartridge key={g.tag} g={g} large={!even && idx === 0} />)}
      </div>
    </section>
  );
}

// ---- Jump back in (signed-out recent plays) & Discovery Queue banner --------------------------
export function Since({ newCount, since, recent: showRecent = true }: { newCount: number; since: number | null; recent?: boolean }) {
  const [all] = useState(() => recentPlays().slice(0, 3)), recent = showRecent ? all : [];
  if (!recent.length && !newCount) return null;
  return (
    <section className="pl-sec">
      {recent.length > 0 && (
        <>
          <SectionHead title={t('Jump back in', '继续玩')} to="/browse" />
          <div className="hc-col" style={{ gap: 12 }}>
            {recent.map(shown).map((r) => (
              <div key={r.slug} className="pl-lrow" style={keyStyle(r.slug)}>
                <span className="hc-thumb" style={keyStyle(r.slug)}>
                  {r.cover && <img {...coverProps(r.cover, '96px')} alt="" loading="lazy" />}
                </span>
                <div style={{ minWidth: 0 }}>
                  <b>{r.title}</b>
                  <small>{ago(r.at)}</small>
                </div>
                <Button to={`/g/${r.slug}?play=1`} variant="key" size="sm" icon={<Icon kind="play" />}>{t('Play', '继续')}</Button>
              </div>
            ))}
          </div>
        </>
      )}
      {newCount > 0 && since && (
        <Link to={`/browse?sort=new&since=${since}`} className="hc-surface hc-pad hc-row wrap" style={{ justifyContent: 'space-between' }}>
          <span><b>{num(newCount)}</b> {newCount === 1 ? t('new game since your last visit', '款新游戏，自你上次来访后上架') : t('new games since your last visit', '款新游戏，自你上次来访后上架')}</span>
          <span className="hc-btn hc-btn--sm">{t('See new', '去看看')}</span>
        </Link>
      )}
    </section>
  );
}

export function QueueBand({ pool }: { pool: GameCard[] }) {
  const [seen] = useState(() => new Set(seenGames()));
  const left = pool.filter((g) => !seen.has(g.slug));
  if (pool.length < 3) return null;
  const pick = shown((left.length ? left : pool)[0]);
  return (
    <section className="pl-jam" style={keyStyle('queue-' + pick.slug)}>
      <div className="copy">
        <span className="hc-badge hc-badge--solid" style={{ width: 'max-content' }}>{t('Discovery queue', '探索队列')}</span>
        <h2 className="hc-display">{t('Find something unexpected', '一次一款，发现新惊喜')}</h2>
        <p style={{ fontSize: 'var(--fs-lg)', maxWidth: '40ch', opacity: 0.88 }}>
          {left.length
            ? t('{n} games you haven\'t opened yet. Skip what you do not fancy.', '还有 {n} 款你没打开过的游戏，不喜欢就跳过。', { n: left.length })
            : t('You have seen every pick. New ones arrive daily.', '推荐已全部看完，每天都有新游戏。')}
        </p>
        <div className="hc-row wrap">
          <Button to="/queue" variant="onkey" size="lg" icon={<Icon kind="spark" />}>{t('Start the queue', '开始探索')}</Button>
          <Button to="/browse" variant="tint" size="lg">{t('Browse all', '浏览全部')}</Button>
        </div>
      </div>
      {pick.cover && <CoverImg g={pick} src={pick.cover} />}
    </section>
  );
}

export function MoreLike({ tag, slug }: { tag?: string; slug: string; n?: string }) {
  const [games, setGames] = useState<GameCard[] | null>(null);
  useEffect(() => {
    if (!tag) { setGames([]); return; }
    api<{ games: GameCard[] }>(`/games?tag=${encodeURIComponent(tag)}&limit=13&facets=0&sort=played`).then((r) => setGames(r.games.filter((g) => g.slug !== slug).slice(0, 12)), () => setGames([]));
  }, [tag, slug]);
  if (!games) return <SkShelf />;
  return <Shelf title={t('Players also played', '玩过的人还玩')} to={`/c/${encodeURIComponent(tag || '')}`} games={games} />;
}

export function MoreFrom({ owner, author, slug }: { owner?: string; author: string; slug: string; n?: string }) {
  const [games, setGames] = useState<GameCard[] | null>(null);
  useEffect(() => {
    if (!owner) { setGames([]); return; }
    api<{ games: GameCard[] }>(`/games?by=${encodeURIComponent(owner)}&limit=13&facets=0&sort=played`).then((r) => setGames(r.games.filter((g) => g.slug !== slug).slice(0, 12)), () => setGames([]));
  }, [owner, slug]);
  if (!games) return <SkShelf />;
  return <Shelf title={t('More from {author}', '{author} 的更多作品', { author })} to={owner ? creatorPath(owner) : undefined} more={t('View profile', '查看主页')} games={games} />;
}

export { Pager } from './ui';

/** Rough width of a line of text in em: CJK characters are about 1em, other characters about `latin` em. */
function textEm(text: string, latin: number) {
  let em = 0;
  for (const ch of String(text || '')) em += /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(ch) ? 1 : latin;
  return Math.max(4, em).toFixed(1);
}

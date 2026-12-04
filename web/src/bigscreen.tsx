// Big-screen mode (/tv): Key Colour TV layout driven by controller, arrow keys, or remote.
import { useEffect, useRef, useState } from 'react';
import { api, CoverImg, genreName, loginUrl, MatureTag, navigate, num, price, shown, t, useApp, type GameCard, type Me } from './lib';
import { moveFocus, onPad } from './gamepad';
import { BrandMark, Button, Icon, keyStyle } from './ui';
import { ThemeSwitch } from './prefs-ui';
import { RailArrows } from './store';
import { SkBtn, SkLines, SkT, Skeleton } from './ui/skeleton';
import './bigscreen.css';

type Row = { key: string; title: string; games: GameCard[] };
type Home = { shelves: Record<string, GameCard[]> };

const ARROWS: Record<string, 'up' | 'down' | 'left' | 'right'> = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };

/** Opens a game from big-screen mode: its page starts it filling the screen and Quit comes back to /tv. */
export const playOnTv = (slug: string) => navigate(`/g/${encodeURIComponent(slug)}?play=1&tv=1`);

function Tile({ g: raw, first, active, onFocus }: { g: GameCard; first: boolean; active: boolean; onFocus: () => void }) {
  const g = shown(raw);
  const ks = keyStyle(g.slug);
  return (
    <button
      type="button"
      className={'pl-tvtile' + (active ? ' is-focus' : '')}
      style={ks}
      data-pad-start={first || undefined}
      onFocus={onFocus}
      onMouseEnter={onFocus}
      onClick={() => playOnTv(g.slug)}
      aria-label={g.title}
    >
      {g.cover ? <CoverImg g={g} src={g.cover} /> : <span className="tv-mono">{g.title}</span>}
      <MatureTag g={g} />
      <span className="tv-cap">{g.title}</span>
    </button>
  );
}

function Hero({ g: raw }: { g: GameCard | null }) {
  if (!raw) return <section className="pl-tvhero" aria-hidden="true" />;
  const g = shown(raw), genre = g.tags[0];
  const ks = keyStyle(g.slug);
  return (
    <section className="pl-tvhero" style={ks} aria-live="polite">
      {g.cover && <CoverImg g={g} src={g.cover} />}
      <div className="copy">
        <h1 className="hc-display">{g.title}</h1>
        {g.tagline && <p>{g.tagline}</p>}
        <p style={{ fontSize: 16, opacity: 0.85 }}>
          {[
            genre ? genreName(genre) : '',
            g.rating != null ? `★ ${g.rating.toFixed(1)}` : t('New', '新上架'),
            price(g.price_cents),
            g.playing ? t('{n} playing now', '{n} 人正在玩', { n: num(g.playing) }) : '',
            t('By {name}', '作者：{name}', { name: g.author }),
          ].filter(Boolean).join(' · ')}
        </p>
        <div className="hc-row">
          <button
            type="button"
            className="hc-btn"
            style={{ ['--b-bg' as string]: '#fff', ['--b-fg' as string]: '#0b0b0e' }}
            onClick={() => playOnTv(g.slug)}
          >
            <Icon kind="play" />
            {t('Play now', '立即游玩')}
          </button>
        </div>
      </div>
    </section>
  );
}

function Clock() {
  const fmt = () => new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const [now, setNow] = useState(fmt);
  useEffect(() => { const id = setInterval(() => setNow(fmt()), 15000); return () => clearInterval(id); }, []);
  return <span className="clock">{now}</span>;
}

type TvFilter = 'all' | 'library';
function TvHeader({ brand, user, filter = 'all', onFilter, onFullscreen }: {
  brand: string; user: Me | null; filter?: TvFilter; onFilter?: (filter: TvFilter) => void; onFullscreen?: () => void;
}) {
  return (
    <header className="pl-tvtop">
      <BrandMark brand={brand} />
      <nav aria-label={t('Big screen', '大屏模式')}>
        <button type="button" aria-current={filter === 'all' ? 'page' : undefined} disabled={!onFilter} onClick={() => onFilter?.('all')}>{t('Home', '首页')}</button>
        {user && <button type="button" aria-current={filter === 'library' ? 'page' : undefined} disabled={!onFilter} onClick={() => onFilter?.('library')}>{t('Library', '游戏库')}</button>}
      </nav>
      <span className="tv-top-r">
        <Clock />
        <ThemeSwitch />
        {user ? <span style={{ fontWeight: 700, fontSize: 16 }}>{user.name || <SkT w={68} />}</span> : <Button size="sm" onClick={() => navigate(loginUrl('/tv'))}>{t('Sign in', '登录')}</Button>}
        <Button size="sm" onClick={onFullscreen} disabled={!onFullscreen}>{t('Full screen', '全屏')}</Button>
        <Button size="sm" variant="ink" onClick={() => navigate('/')}>{t('Exit big screen', '退出大屏模式')}</Button>
      </span>
    </header>
  );
}

function TvHelp({ pad }: { pad?: boolean }) {
  return (
    <footer className="pl-tvhelp" aria-hidden="true">
      {pad ? (
        <>
          <span><span className="hc-kbd">A</span>{t('Play', '开始玩')}</span>
          <span><span className="hc-kbd">B</span>{t('Back', '返回')}</span>
          <span><span className="hc-kbd">⌂</span>{t('Game menu (or Start + Select)', '游戏菜单（或 Start + Select）')}</span>
        </>
      ) : (
        <>
          <span><span className="hc-kbd">←</span><span className="hc-kbd">→</span>{t('Move', '移动')}</span>
          <span><span className="hc-kbd">Enter</span>{t('Play', '开始玩')}</span>
          <span>{t('Connect a controller to play from the couch.', '连接手柄即可坐在沙发上玩。')}</span>
        </>
      )}
    </footer>
  );
}

function TvLoadingRows() {
  return (
    <Skeleton>
      <section className="pl-tvhero" style={{ background: 'var(--surface)' }} aria-hidden="true">
        <div className="copy">
          <h1 className="hc-display"><SkT w="min(400px, 76%)" /></h1>
          <p><SkLines lines={2} /></p>
          <p style={{ fontSize: 16 }}><SkT w="min(240px, 70%)" /></p>
          <div className="hc-row"><SkBtn className="hc-btn" w={148} /></div>
        </div>
      </section>
      {[0, 1].map((row) => <section key={row} className="pl-tvrow" aria-hidden="true">
        <div className="pl-tvrow-head">
          <h2><SkT w={150} /></h2>
          <div className="pl-arrows"><SkBtn className="hc-btn" w={56} /><SkBtn className="hc-btn" w={56} /></div>
        </div>
        <div className="pl-rail">{[0, 1, 2, 3].map((i) => <span className="pl-tvtile sk" style={{ background: 'var(--fill)' }} key={i} />)}</div>
      </section>)}
    </Skeleton>
  );
}

function TvRow({ row, first, active, onFocus }: { row: Row; first: boolean; active?: string; onFocus: (game: GameCard) => void }) {
  const rail = useRef<HTMLDivElement>(null);
  return (
    <section className="pl-tvrow" aria-label={row.title}>
      <div className="pl-tvrow-head">
        <h2>{row.title}</h2>
        <RailArrows rail={rail} count={row.games.length} />
      </div>
      <div className="pl-rail" ref={rail}>
        {row.games.map((g, i) => (
          <Tile key={g.slug} g={g} first={first && i === 0} active={active === g.slug} onFocus={() => onFocus(g)} />
        ))}
      </div>
    </section>
  );
}

export function BigScreenSkeleton({ brand, user }: { brand: string; user: Me | null }) {
  return (
    <div className="pl-tv tv">
      <TvHeader brand={brand} user={user} />
      <main className="pl-tvrows"><TvLoadingRows /></main>
      <TvHelp />
    </div>
  );
}

export function BigScreenPage() {
  const { user, config } = useApp();
  const [rows, setRows] = useState<Row[] | null>(null), [sel, setSel] = useState<GameCard | null>(null), [pad, setPad] = useState(false);
  const [sectionFilter, setSectionFilter] = useState<TvFilter>('all');
  const focused = useRef(false);

  useEffect(() => {
    let live = true;
    (async () => {
      const [home, cont, lib] = await Promise.all([
        api<Home>('/home'),
        user ? api<{ games: GameCard[] }>('/me/continue?per_page=24').catch(() => ({ games: [] })) : Promise.resolve({ games: [] as GameCard[] }),
        user ? api<{ owned: { games: GameCard[] } | null }>('/me/library').catch(() => ({ owned: null })) : Promise.resolve({ owned: null }),
      ]);
      const s = home.shelves, seen = new Set<string>();
      const row = (key: string, title: string, games: GameCard[] | undefined, dedupe = false): Row => ({ key, title, games: (games || []).filter((g) => { if (dedupe && seen.has(g.slug)) return false; seen.add(g.slug); return true; }) });
      const out = [
        row('continue', t('Continue playing', '继续游玩'), cont.games),
        row('owned', t('Your games', '我的游戏'), lib.owned?.games, true),
        row('picks', t("Today's picks", '今日精选'), s.picks),
        row('trending', t('Trending', '热门'), s.trending),
        row('playing', t('Playing now', '正在玩'), s.playing),
        row('new', t('New', '新上架'), s.new),
        row('top', t('Top rated', '好评榜'), s.top),
        row('free', t('Free to play', '免费游戏'), s.free),
      ].filter((r) => r.games.length);
      if (live) { setRows(out); setSel(out[0]?.games[0] || null); }
    })().catch(() => { if (live) setRows([]); });
    return () => { live = false; };
  }, [user?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (rows?.length && !focused.current) {
      focused.current = true;
      setTimeout(() => (document.querySelector<HTMLElement>('.pl-tv [data-pad-start]'))?.focus({ preventScroll: true }), 30);
    }
  }, [rows]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => { const d = ARROWS[e.key]; if (d && !(e.target as HTMLElement)?.matches?.('input, textarea, select')) { e.preventDefault(); document.documentElement.classList.add('pad-nav'); moveFocus(d); } };
    const back = (e: Event) => { if ((e as CustomEvent).detail?.button === 'back') e.preventDefault(); };
    window.addEventListener('keydown', key); window.addEventListener('gcp-pad', back);
    return () => { window.removeEventListener('keydown', key); window.removeEventListener('gcp-pad', back); };
  }, []);
  useEffect(() => onPad(setPad), []);
  useEffect(() => { const prev = document.title; document.title = `${config.settings.brand_name} · ${t('Big screen', '大屏模式')}`; return () => { document.title = prev; }; }, [config.settings.brand_name]);

  const full = () => { const d = document as Document & { webkitFullscreenElement?: Element }; if (d.fullscreenElement || d.webkitFullscreenElement) void document.exitFullscreen?.().catch(() => {}); else void document.documentElement.requestFullscreen?.({ navigationUI: 'hide' }).catch(() => {}); };
  const visibleRows = rows ? (sectionFilter === 'library' ? rows.filter((r) => r.key === 'continue' || r.key === 'owned') : rows) : null;

  return (
    <div className="pl-tv tv">
      <TvHeader brand={config.settings.brand_name as string} user={user} filter={sectionFilter} onFilter={setSectionFilter} onFullscreen={full} />

      <main className="pl-tvrows">
        {visibleRows !== null && <Hero g={sel} />}
        {visibleRows === null ? <TvLoadingRows />
          : !visibleRows.length ? <p style={{ padding: '40px clamp(20px, 4vw, 64px)', color: 'var(--text-2)' }}>{t('No games to show yet.', '暂时没有可显示的游戏。')}</p>
            : visibleRows.map((r, ri) => (
              <TvRow key={r.key} row={r} first={ri === 0} active={sel?.slug} onFocus={setSel} />
            ))}
      </main>

      <TvHelp pad={pad} />
    </div>
  );
}

/** When a controller connects on an ordinary page: offer big-screen mode once per visit. */
export function PadPrompt() {
  const [show, setShow] = useState(false), asked = useRef(false);
  useEffect(() => onPad((on) => {
    if (!on) { setShow(false); return; }
    if (asked.current || location.pathname === '/tv' || new URLSearchParams(location.search).get('tv') === '1') return;
    try { if (sessionStorage.getItem('gcp_pad_prompt')) return; sessionStorage.setItem('gcp_pad_prompt', '1'); } catch { /* storage blocked */ }
    asked.current = true; setShow(true);
  }), []);
  if (!show) return null;
  return (
    <div className="tv-prompt" role="dialog" aria-modal="true" aria-label={t('Controller connected', '已连接手柄')}>
      <b>{t('Controller connected', '已连接手柄')}</b>
      <span className="hc-mute hc-small">{t('Browse and play with it in big-screen mode.', '在大屏模式下用手柄浏览和游玩。')}</span>
      <span className="hc-row">
        <Button size="sm" variant="ink" onClick={() => { setShow(false); navigate('/tv'); }}>{t('Open big screen', '打开大屏模式')}</Button>
        <Button size="sm" variant="ghost" onClick={() => setShow(false)}>{t('Not now', '暂不')}</Button>
      </span>
    </div>
  );
}

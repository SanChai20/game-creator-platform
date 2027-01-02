// The play surface on a game's page. Start plays the game in a window on the page (on a phone or tablet it goes
// straight to fullscreen). The Fullscreen button, Alt+Enter (pressed in the game too) or the game itself (GCP.fullscreen)
// put it in fullscreen, where the platform keeps the player in the game:
//   - Desktop Chrome and Edge: the Escape key is locked to the game (Keyboard Lock API), so a tap of Esc goes to the game
//     and opens the platform menu (Resume, Exit fullscreen, Quit game) when the game does not use it. Holding Esc leaves,
//     which the browser enforces. Firefox and Safari always leave fullscreen on Esc.
//   - Android: real fullscreen on the stage element, orientation locked to the game's. Swipes inside the game cannot
//     pinch, zoom or scroll the page (the SDK guards the game's document too).
//   - iPhone and iPad never get element fullscreen (install.ts): iPhone has none for a page, iPad's shows Safari's own
//     "swipe down to exit" hint every time, and a Home Screen install is already full screen. There the stage fills the
//     visible viewport ("immersive"), page scroll and pinch zoom off; the back gesture leaves it. Safari's own bars only
//     leave when the page scrolls, so while they show the player asks for one swipe up (see tuck.ts). The way to have no
//     bars at all is the Home Screen app, which the game page suggests once (install-tip.tsx).
// Leaving fullscreen, however it happens, puts the game back in its window on the page; it keeps running.
// The game is told what is going on through the SDK (GCP.display, GCP.onDisplay), can toggle fullscreen (GCP.fullscreen),
// open the platform menu (GCP.menu) or quit (GCP.quit), and can keep Esc for itself (GCP.onEscape). Switching the
// platform language on the page does not restart the game: it is told the new language (GCP.lang, GCP.onLang). A watchdog pings it
// every second and offers Wait or Quit game when it stops answering.
import { useCallback, useEffect, useImperativeHandle, useRef, useState, type CSSProperties, type PointerEvent as RPointerEvent, type ReactNode, type Ref } from 'react';
import { artStyle, coverProps, getLang, t, useApp, useLang } from './lib';
import { BrandMark, Button } from './ui';
import { attachFrame, fromGame } from './social';
import { sanitizeControls, type TouchControls } from './touch-controls';
import { elementFullscreen, isIOSDevice, thisDevice } from './install';
import { barsShowing, tuckLook, tuckStart, type TuckState, type ViewportSizes } from './tuck';
import { playWindow } from './play-window';
import { fitInsets, type Insets } from './safe-insets';
import './player.css';
import { CoverMotion } from './cover-motion';

// What a game may do inside the player. Never allow-top-navigation: a game must not be able to replace the platform's page
// (with a lookalike sign-in, say). Games run on their own site (GAME_HOST), so allow-same-origin only gives a game its own
// storage and cookies, never the platform's. Links a game opens go to a new tab, where the address bar shows where they lead.
const GAME_SANDBOX = 'allow-scripts allow-same-origin allow-pointer-lock allow-forms allow-orientation-lock allow-popups allow-storage-access-by-user-activation';

export type Orientation = 'any' | 'landscape' | 'portrait';
type Corner = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right' | 'none';
export interface StageCtl {
  /** Fill the screen: real fullscreen where the browser allows it, otherwise the immersive viewport. */
  enter(): void;
  exit(): void;
  toggle(): void;
  /** Close the game and give the page back (what the menu's Quit does). */
  quit(): void;
  /** enter(), but only on a phone or tablet. Call it from the click that starts the game. */
  enterOnPhone(): void;
  /** A picture of the game as it is now, taken by the SDK inside the game page (preview only, for the game's owner). */
  /** picture false: only the game's state, no picture. */
  capture(picture?: boolean): Promise<GameCapture>;
  /** Whether the stage fills the screen right now. */
  isActive(): boolean;
  /** Start or stop a clip (only where the stage was given onClip), as the game menu's Record a clip does. */
  clipStart(): void;
  clipStop(): void;
}
/** What the SDK answers a capture with: the picture (a JPEG data URL, '' on error) and what it knew about the game. */
export interface GameCapture {
  image: string; error: string; canvases: number; method?: 'game' | 'page'; state: string | null; frames: number; fps: number; ready: boolean; label: string;
  errors: string[]; warnings: string[]; viewport: { width: number; height: number };
  /** The version registers GCP.test.onCapture: the picture is the frame the game handed over (the capture contract). */
  contract?: boolean;
  /** The picture is the game's frame alone, nothing redrawn. redrawn: what was drawn from the page instead (text fields, or 'page'). */
  exact?: boolean; redrawn?: string[]; hookError?: string;
}

const mq = (q: string) => typeof matchMedia === 'function' && matchMedia(q).matches;
/** A phone or tablet: the main pointer is a finger and nothing hovers. */
export const isHandheld = () => mq('(pointer: coarse)') && mq('(hover: none)');
/** Opened from the home screen (an installed web app): the page already has the whole screen and no browser bar. */
const isInstalled = () => mq('(display-mode: fullscreen)') || mq('(display-mode: standalone)') || (navigator as Navigator & { standalone?: boolean }).standalone === true;
/** iPhone, iPad (which reports itself as a Mac with a touch screen) and iPod. */
const isIOS = () => isIOSDevice(thisDevice());

/** Resolves the expected targetOrigin for a game iframe `src` (only http/https origins; null otherwise). */
export function frameTargetOrigin(src: string | null | undefined): string | null {
  if (!src) return null;
  try {
    const base = typeof location !== 'undefined' ? location.href : undefined;
    const u = base ? new URL(src, base) : new URL(src);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null;
  } catch {
    return null;
  }
}

/** The play URL with the platform language on it (GCP.lang from the first frame), the same on the store page and in the preview. */
export function withPlayLang(u: string): string {
  try { const x = new URL(u, location.href); x.searchParams.set('gcp_lang', getLang()); return x.toString(); } catch { return u; }
}

// The play window (play-window.ts): one frame size for a game in its window, on every page.
function usePlayWindow(box: { current: HTMLDivElement | null }) {
  const [win, setWin] = useState(() => playWindow(innerWidth, innerHeight)), [shown, setShown] = useState(0);
  useEffect(() => {
    const f = () => setWin((o) => { const n = playWindow(innerWidth, innerHeight); return n.w === o.w ? o : n; });
    const el = box.current;
    // the stage's layout width, never its drawn one: a dialog that zooms in as it opens must not count
    const ro = typeof ResizeObserver === 'function' && el ? new ResizeObserver((es) => setShown(es[0]?.borderBoxSize?.[0]?.inlineSize ?? el.offsetWidth)) : null;
    if (el) { ro?.observe(el); setShown(el.offsetWidth); }
    addEventListener('resize', f); addEventListener('orientationchange', f);
    return () => { ro?.disconnect(); removeEventListener('resize', f); removeEventListener('orientationchange', f); };
  }, [box]);
  // How much the page shows of it: 1 where the page gives the whole window (the stage is never wider than the window).
  const scale = shown > 0 ? Math.min(1, shown / win.w) : 1;
  return { ...win, scale };
}


type FsDoc = Document & { webkitFullscreenElement?: Element | null; webkitFullscreenEnabled?: boolean; webkitExitFullscreen?: () => void };
type FsEl = HTMLElement & { webkitRequestFullscreen?: () => void };
const doc = () => document as FsDoc;
const fsElement = () => doc().fullscreenElement ?? doc().webkitFullscreenElement ?? null;
const fsAvailable = (el: FsEl) => !!(el.requestFullscreen || el.webkitRequestFullscreen) && !!(doc().fullscreenEnabled ?? doc().webkitFullscreenEnabled);
function requestFs(el: FsEl): Promise<void> {
  if (el.requestFullscreen) return el.requestFullscreen({ navigationUI: 'hide' });
  el.webkitRequestFullscreen?.();   // returns nothing: wait a moment and look
  return new Promise((ok, no) => setTimeout(() => (fsElement() === el ? ok() : no(new Error('refused'))), 350));
}
// The Escape rule. In fullscreen, Esc never leaves by itself: the Keyboard Lock API makes the browser deliver it to the page
// instead (holding Esc still leaves, which the browser enforces). A game that registered GCP.onEscape gets it first and
// closes its own menu; an Esc the game did not use opens the platform menu. Browsers without the API leave fullscreen on
// Esc, and the game carries on in its window.
type KbNav = Navigator & { keyboard?: { lock?: (keys: string[]) => Promise<void>; unlock?: () => void } };
function escLock(on: boolean) {
  const kb = (navigator as KbNav).keyboard; if (!kb) return;
  try { if (on) void kb.lock?.(['Escape'])?.catch(() => {}); else kb.unlock?.(); } catch { /* not allowed here */ }
}
function exitFs() { if (!fsElement()) return; if (document.exitFullscreen) void document.exitFullscreen().catch(() => {}); else doc().webkitExitFullscreen?.(); }
type Orient = ScreenOrientation & { lock?: (o: string) => Promise<void>; unlock?: () => void };
const lockOrientation = (o: Orientation) => { if (o === 'any') return; try { void (screen.orientation as Orient | undefined)?.lock?.(o)?.catch(() => {}); } catch { /* not supported */ } };
const unlockOrientation = () => { try { (screen.orientation as Orient | undefined)?.unlock?.(); } catch { /* not supported */ } };

// While immersive, the page under the game must not scroll or zoom: the viewport is pinned at scale 1. While a game runs
// on a phone or tablet at all, the page is kept from zooming too (maximum-scale): a double tap on the game, or a tap in one
// of its text fields (iOS zooms into fields with small text), would otherwise zoom the whole page around it.
const LOCKED_VIEWPORT = 'width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover';
const vp = { orig: null as string | null, immersive: 0, pinned: 0 };
function applyViewport() {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="viewport"]'); if (!meta) return;
  if (vp.orig == null) vp.orig = meta.content;
  const base = vp.orig;
  meta.content = vp.immersive ? LOCKED_VIEWPORT : vp.pinned ? base.replace(/,?\s*maximum-scale=[^,]*/i, '') + ', maximum-scale=1' : base;
  if (!vp.immersive && !vp.pinned) vp.orig = null;
}
function lockPage(): () => void {
  const y = scrollY;
  vp.immersive++; applyViewport();
  document.documentElement.classList.add('gcp-play');
  return () => {
    document.documentElement.classList.remove('gcp-play');
    vp.immersive = Math.max(0, vp.immersive - 1); applyViewport();
    scrollTo(0, y);
  };
}
// iPhone Safari's bars (tuck.ts). What the page has now against the most it can have: 100lvh, measured on a hidden probe.
let lvhProbe: HTMLDivElement | null = null;
function viewportSizes(): ViewportSizes {
  let large: number | null = null;
  try {
    if (typeof CSS !== 'undefined' && CSS.supports('height', '100lvh')) {
      if (!lvhProbe) { lvhProbe = document.createElement('div'); lvhProbe.setAttribute('aria-hidden', 'true'); lvhProbe.style.cssText = 'position:fixed;top:0;left:0;width:0;height:100lvh;visibility:hidden;pointer-events:none'; }
      if (!lvhProbe.isConnected) document.body.appendChild(lvhProbe);
      large = lvhProbe.getBoundingClientRect().height || null;
    }
  } catch { /* no CSS.supports */ }
  return { inner: innerHeight, large, screenShort: Math.min(screen.width, screen.height), landscape: innerWidth > innerHeight };
}
// "Not now", or a browser whose bars do not move: no more asking in this tab until the player asks from the menu.
const TUCK_OFF_KEY = 'gcp.tuck.off';
function readTuckOff(): boolean { try { return sessionStorage.getItem(TUCK_OFF_KEY) === '1'; } catch { return false; } }
function saveTuckOff(off: boolean) { try { if (off) sessionStorage.setItem(TUCK_OFF_KEY, '1'); else sessionStorage.removeItem(TUCK_OFF_KEY); } catch { /* private mode */ } }
/** The player's own choice about the on-screen controls for one game (null: the platform's default for it). */
const controlsKey = (seed: string) => 'gcp.controls.' + seed;
function readControlsPref(seed: string): boolean | null { try { const v = localStorage.getItem(controlsKey(seed)); return v === '1' ? true : v === '0' ? false : null; } catch { return null; } }
function saveControlsPref(seed: string, on: boolean) { try { localStorage.setItem(controlsKey(seed), on ? '1' : '0'); } catch { /* private mode */ } }
/** The player's interface size for one game (GCP.ui.size): a factor on the game's automatic scale, 1 by default. */
const uiSizeKey = (seed: string) => 'gcp.ui.size.' + seed;
const UI_SIZES = [0.8, 0.9, 1, 1.15, 1.3, 1.5];
const okUiSize = (v: unknown) => { const n = Number(v); return Number.isFinite(n) && n >= 0.5 && n <= 2 ? Math.round(n * 100) / 100 : null; };
function readUiSize(seed: string): number | null { try { return okUiSize(localStorage.getItem(uiSizeKey(seed))); } catch { return null; } }
function saveUiSize(seed: string, v: number) { try { localStorage.setItem(uiSizeKey(seed), String(v)); } catch { /* private mode */ } }

/** The note on how to open the menu: shown at the start of the first few plays on a device. */
const TIP_KEY = 'gcp.menu.tip', TIP_TIMES = 3;
/** Where the player dragged the menu button for one game, per orientation: the share of the free width and height (0 to 1). */
type BtnPos = { x: number; y: number };
const posKey = (seed: string, portrait: boolean) => 'gcp.menu.' + seed + (portrait ? '.p' : '.l');
function readPos(seed: string, portrait: boolean): BtnPos | null {
  try { const o = JSON.parse(localStorage.getItem(posKey(seed, portrait)) || 'null'); return o && Number.isFinite(o.x) && Number.isFinite(o.y) ? { x: Math.min(1, Math.max(0, o.x)), y: Math.min(1, Math.max(0, o.y)) } : null; } catch { return null; }
}
function savePos(seed: string, portrait: boolean, p: BtnPos) { try { localStorage.setItem(posKey(seed, portrait), JSON.stringify({ x: +p.x.toFixed(4), y: +p.y.toFixed(4) })); } catch { /* private mode */ } }
/** The menu button's size and the room kept around it at the screen's edges. */
const BTN = 40, BTN_EDGE = 4;
/** The watchdog: how long a game may go without answering before the player offers Wait or Quit game (ms). */
/** Before the game says it is ready (GCP.ready(): a pong with ready, or { gcp: 'ready' }) it may still be loading: an engine
    compiling tens of megabytes of WebAssembly holds the page for many seconds, so it gets HUNG_BOOT_MS; once it is up, a
    main thread that stops answering for HUNG_MS is stuck (a long garbage-collection or shader pause stays under it). */
const HUNG_MS = 6000, HUNG_BOOT_MS = 45000, HUNG_WAIT_MS = 15000;
const NO_INSETS: Insets = { top: 0, right: 0, bottom: 0, left: 0 };
let filledStages = 0;
/** The screen's safe-area insets (notch, rounded corners, home indicator) in CSS px. A frame cannot see them itself. */
function safeInsets(): Insets {
  const el = document.createElement('div');
  el.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;padding:env(safe-area-inset-top,0px) env(safe-area-inset-right,0px) env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px)';
  document.body.appendChild(el);
  const cs = getComputedStyle(el), px = (v: string) => Math.max(0, Math.round(parseFloat(v) || 0));
  const out = { top: px(cs.paddingTop), right: px(cs.paddingRight), bottom: px(cs.paddingBottom), left: px(cs.paddingLeft) };
  el.remove();
  // Android browsers can report insets that do not apply (safe-insets.ts): the game is kept clear of real ones only.
  return fitInsets(out, { ios: isIOSDevice(thisDevice()), innerW: innerWidth, innerH: innerHeight, screenW: screen.width || 0, screenH: screen.height || 0 });
}
const sameInsets = (a: Insets, b: Insets) => a.top === b.top && a.right === b.right && a.bottom === b.bottom && a.left === b.left;

/** Keeps the screen on while a game is running on a phone (players often watch without touching). */
// The platform's splash: HearthCade's logo over the game frame from the Start click until the game's own loading screen
// is up in its final look (the SDK says so with { gcp: 'shown' }: its fonts are in, it has drawn and its page has stopped
// changing; see splash-handoff in docs/game-runtime.md), then it fades into that screen. It stays up at least
// SPLASH_MIN_MS so the logo reads instead of flickering, and never past SPLASH_LOAD_CAP_MS after the game page has loaded
// (or SPLASH_URL_CAP_MS in all) in case the game's page never says anything. The load cap stays above the SDK's own
// 12 s cap for a game with no loading screen (it waits for GCP.ready() so a stand-in title is never shown).
const SPLASH_MIN_MS = 900, SPLASH_FADE_MS = 360, SPLASH_LOAD_CAP_MS = 13000, SPLASH_URL_CAP_MS = 20000;
type SplashPhase = 'off' | 'on' | 'out';
function useSplash(starting: boolean, url: string | null, frame: { current: HTMLIFrameElement | null }) {
  // The play URL whose page has said its loading screen is up.
  const [shown, setShown] = useState<string | null>(null);
  const covering = url ? shown !== url : starting;
  const [phase, setPhase] = useState<SplashPhase>(covering ? 'on' : 'off');
  const since = useRef(covering ? performance.now() : 0);
  useEffect(() => {
    if (covering) { if (!since.current) since.current = performance.now(); setPhase('on'); return; }
    if (!since.current) return;
    // The game is on screen underneath: let the logo be seen for a moment, then fade. A start that failed, or a game that
    // was closed, takes the splash away at once.
    const wait = url ? Math.max(0, since.current + SPLASH_MIN_MS - performance.now()) : 0;
    const t1 = setTimeout(() => setPhase(url ? 'out' : 'off'), wait);
    const t2 = setTimeout(() => { setPhase('off'); since.current = 0; }, wait + (url ? SPLASH_FADE_MS : 0));
    return () => { clearTimeout(t1); clearTimeout(t2); };
  }, [covering, url]);
  // Never held by a page that does not answer (it failed to load, or runs without the SDK).
  useEffect(() => {
    if (!url) return;
    const el = frame.current; let t2 = 0;
    const onLoad = () => { clearTimeout(t2); t2 = window.setTimeout(() => setShown(url), SPLASH_LOAD_CAP_MS); };
    el?.addEventListener('load', onLoad);
    const t1 = setTimeout(() => setShown(url), SPLASH_URL_CAP_MS);
    return () => { clearTimeout(t1); clearTimeout(t2); el?.removeEventListener('load', onLoad); };
  }, [url, frame]);
  return { phase, onShown: setShown };
}
function Splash({ out, mark }: { out: boolean; mark?: ReactNode }) {
  const app = useApp();
  const brand = String(app?.config?.settings?.brand_name || 'HearthCade');
  return (
    <div className={'stage-splash' + (out ? ' out' : '')} role="status" aria-label={t('Loading', '加载中')}>
      <div className="splash-mark">{mark ?? <BrandMark />}<b>{brand}</b></div>
      <span className="splash-bar" aria-hidden="true"><i /></span>
    </div>
  );
}

function useWakeLock(on: boolean) {
  useEffect(() => {
    const wl = (navigator as Navigator & { wakeLock?: { request(type: 'screen'): Promise<{ release(): Promise<void> }> } }).wakeLock;
    if (!on || !wl) return;
    let lock: { release(): Promise<void> } | null = null, live = true;
    const take = () => { if (document.visibilityState === 'visible' && live) wl.request('screen').then((l) => { if (live) lock = l; else void l.release(); }, () => {}); };
    take(); document.addEventListener('visibilitychange', take);
    return () => { live = false; document.removeEventListener('visibilitychange', take); void lock?.release().catch(() => {}); };
  }, [on]);
}

export interface StageViewport {
  device: 'phone' | 'tablet';
  w: number;
  h: number;
  displayW: number;
  displayH: number;
  scale: number;
  touch?: boolean;
}

/** A recording of the game the player made (Record clip): the video and how long it is. */
export interface ClipTake { blob: Blob; type: string; ms: number }

const SIGN_IN_KINDS = ['friends', 'levels', 'watch', 'game'] as const;
type SignInKind = typeof SIGN_IN_KINDS[number];
const signInTitle = (kind: SignInKind) => kind === 'friends' ? t('Sign in to play with friends', '登录后才能和好友一起玩')
  : kind === 'levels' ? t('Sign in to share and rate levels', '登录后才能分享和评价关卡')
  : kind === 'watch' ? t('Sign in to watch other players', '登录后才能观看其他玩家')
  : t('Sign in to keep your progress on an account', '登录后可把进度保存到账号');

export function Stage({ poster, posterMotion, seed, url, children, onTrialOver, onSessionEnded, onQuit, orientation = 'any', badge, ctl, blur, tools, controls, starting = false, onCaptureHook, social = false, viewport = null, onClip, bar = true, onActive, splashMark, wide = false, onRecording, guest = false, onSignIn }: {
  /** The player is a guest (free games without an account): a game reaching for something that needs an account (friends,
      a private match, sharing levels, GCP.signIn()) gets the sign-in card over the paused game. */
  guest?: boolean;
  /** Sign in from that card: leave for the sign-in page, which brings the player back to this game. */
  onSignIn?: () => void;
  /** Players can record a clip of the game (at most 30 seconds); the recording is handed over here. */
  onClip?: (c: ClipTake) => void;
  /** Friends on the platform: the game's GCP.friends / GCP.presence messages reach the friends panel (the game page sets it). */
  social?: boolean;
  /** The game registered GCP.test.onCapture (true) or has not (false, also whenever a new game page loads). */
  onCaptureHook?: (on: boolean) => void;
  /** The version's on-screen controls for touch screens (from the API); the SDK in the game draws them. */
  controls?: TouchControls | null;
  /** The bar under the game (its note, Quit and Fullscreen). The Workbench's preview has its own toolbar and drives the
      stage through ctl instead. */
  bar?: boolean;
  /** Wide play on the game page: the stage takes the whole column, as tall as the screen allows, and the game's frame
   *  takes the stage's size (as in fullscreen) instead of the play window scaled to fit. Not fullscreen: the page stays. */
  wide?: boolean;
  /** A clip started or stopped recording (the page can show its own record button's state). */
  onRecording?: (on: boolean) => void;
  /** The stage started or stopped filling the screen (real fullscreen or the immersive viewport). */
  onActive?: (on: boolean) => void;
  /** Extra buttons in the bar under the game (the console's preview puts its feedback capture there). */
  tools?: ReactNode;
  poster: string | null; seed: string;
  /** The game's moving cover, played over the poster until the game starts (web/src/cover-motion.tsx). */
  posterMotion?: string | null; url: string | null; children?: ReactNode; onTrialOver?: () => void;
  /** The platform refused the game's session (signed out, switched accounts, signed in after guest play, token ran out). */
  onSessionEnded?: (reason: string) => void;
  /** The player quit the game (the platform menu's Quit, or GCP.quit() from the game): stop it, usually by clearing url. */
  onQuit?: () => void;
  /** Blur the poster: an adults-only game before the player has confirmed its warning. */
  blur?: boolean;
  /** The orientation the game declared (requirements.orientation). */
  orientation?: Orientation;
  /** Shown beside the menu button while the game plays (the free-trial clock). */
  badge?: ReactNode;
  ctl?: Ref<StageCtl>;
  /** The game is being started (the play or preview request is on its way): the splash already covers the stage. */
  starting?: boolean;
  splashMark?: ReactNode;
  /** Optional simulated device viewport used by the console preview (Phone / Tablet). */
  viewport?: StageViewport | null;
}) {
  const box = useRef<HTMLDivElement>(null), frame = useRef<HTMLIFrameElement>(null), menuBtn = useRef<HTMLButtonElement>(null);
  const [fs, setFs] = useState(false), [immersive, setImmersive] = useState(false), [menu, setMenu] = useState(false);
  const gameEsc = useRef(false), menuOpen = useRef(false), hungRef = useRef(false);
  const [prefs, setPrefs] = useState<{ orientation?: Orientation; exit?: Corner; edge?: boolean }>({});
  // The browser left fullscreen by itself on a phone or tablet (Back, iPad's swipe down): the game waits behind a card.
  const [held, setHeld] = useState(false), heldRef = useRef(false), ourExit = useRef(false);
  // The sign-in card for a guest (see `guest`): one per kind of thing in a play session, GCP.signIn() at most once a minute.
  const [signIn, setSignIn] = useState<{ kind: SignInKind; id: string } | null>(null);
  const signInAsked = useRef(new Set<string>()), signInAt = useRef(0), guestRef = useRef(guest); guestRef.current = guest && !!onSignIn;
  heldRef.current = held;
  const [tip, setTip] = useState<string | null>(null);
  const [insets, setInsets] = useState<Insets>(NO_INSETS);
  const [turned, setTurned] = useState(false), [portrait, setPortrait] = useState(() => innerHeight > innerWidth);
  // On-screen controls: whether the game has any to offer here (the SDK says), and the player's choice for this game.
  const [padState, setPadState] = useState<{ available: boolean; shown: boolean }>({ available: false, shown: false });
  const [padPref, setPadPref] = useState<boolean | null>(() => readControlsPref(seed));
  const padCfg = sanitizeControls(controls);
  // Interface size: offered in the menu once the game says it scales its interface with GCP.ui.
  const [uiSize, setUiSize] = useState<number | null>(() => readUiSize(seed)), [uiScalable, setUiScalable] = useState(false);
  // The watchdog: the game is asked every second whether it is alive (the SDK answers from the game's main thread).
  const splash = useSplash(starting, url, frame);
  const playWin = usePlayWindow(box);
  const [hung, setHung] = useState(false), waitBtn = useRef<HTMLButtonElement>(null), waitRef = useRef<() => void>(() => {});
  const handheld = isHandheld(), active = fs || immersive, want = prefs.orientation ?? orientation;
  const sideways = active && handheld && !turned && want !== 'any' && (want === 'landscape' ? portrait : !portrait);
  // iPhone Safari keeps its address and tab bars over an immersive game until the page scrolls (tuck.ts). While they show,
  // a card over the game asks for one swipe up; for that swipe the page under the game may scroll, and is pinned again
  // once the bars are away. The game waits behind the card, as it does behind the menu.
  const tuckable = immersive && !!url && isIOS() && !isInstalled();
  const [tuck, setTuck] = useState<TuckState | null>(null), [tuckOff, setTuckOff] = useState(readTuckOff);
  useEffect(() => {
    if (!tuckable || tuckOff) { setTuck(null); return; }
    let s = tuckStart(scrollY), raf = 0, first = true;
    const look = () => {
      const n = tuckLook(s, barsShowing(viewportSizes()), scrollY, performance.now());
      if (n.gaveUp) { saveTuckOff(true); setTuckOff(true); return; }
      if (first || n.bars !== s.bars || n.keepLoose !== s.keepLoose) setTuck(n);
      s = n; first = false;
    };
    const f = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(look); };
    look(); const iv = setInterval(look, 400);
    addEventListener('resize', f); addEventListener('orientationchange', f); addEventListener('scroll', f, { passive: true });
    window.visualViewport?.addEventListener('resize', f);
    return () => {
      clearInterval(iv); cancelAnimationFrame(raf);
      removeEventListener('resize', f); removeEventListener('orientationchange', f); removeEventListener('scroll', f);
      window.visualViewport?.removeEventListener('resize', f);
    };
  }, [tuckable, tuckOff]);
  const asking = tuckable && !tuckOff && !!tuck?.bars && !menu && !hung && !sideways;
  const loose = tuckable && !tuckOff && (asking || !!tuck?.keepLoose);
  useEffect(() => {
    if (!loose) return;
    document.documentElement.classList.add('gcp-loose');
    return () => document.documentElement.classList.remove('gcp-loose');
  }, [loose]);
  const stopAsking = useCallback(() => { saveTuckOff(true); setTuckOff(true); }, []);
  const askAgain = useCallback(() => { saveTuckOff(false); setTuckOff(false); setMenu(false); }, []);
  // In fullscreen every game gets the whole screen, notch, camera hole and rounded corners included, and is told the insets
  // (GCP.display.safe, --gcp-safe-*); the on-screen controls keep inside them. Black bars around the game read as a broken
  // fullscreen. A game can still ask to be kept inside them with setDisplay({ edgeToEdge: false }).
  const edge = active && prefs.edge !== false;
  const unlock = useRef<(() => void) | null>(null);
  menuOpen.current = menu; hungRef.current = hung;
  const urlRef = useRef(url), toggleRef = useRef<() => void>(() => {}); urlRef.current = url;

  const leaveImmersive = useCallback(() => { unlock.current?.(); unlock.current = null; setImmersive(false); }, []);
  // While the game fills the screen, an entry of its own sits on top of the page's history, so a stray back gesture (a
  // trackpad swipe, Android's overscroll) takes that entry instead of leaving the page and closing the game.
  const pushPlay = useCallback(() => { try { if (!history.state?.gcpPlay) history.pushState({ ...(history.state || {}), gcpPlay: 1 }, ''); } catch { /* sandboxed */ } }, []);
  const goImmersive = useCallback(() => {
    if (unlock.current) return;
    unlock.current = lockPage(); setImmersive(true); pushPlay();
  }, [pushPlay]);
  // Call it from a click or key press: browsers refuse fullscreen otherwise. On iPhone and iPad, in Safari and in the
  // installed app alike, the stage fills the viewport instead (install.ts): iPad's element fullscreen shows Safari's
  // "swipe down to exit" hint and closes on a swipe, iPhone has none, and the installed app already has the whole screen.
  const enter = useCallback(() => {
    const el = box.current as FsEl | null; if (!el || fsElement() === el || unlock.current) return;
    setTurned(false); setMenu(false); setHeld(false);
    if (elementFullscreen(thisDevice(), fsAvailable(el))) requestFs(el).then(() => { lockOrientation(want); pushPlay(); }, goImmersive);
    else goImmersive();
  }, [want, goImmersive, pushPlay]);
  const exit = useCallback(() => {
    setMenu(false); setHeld(false); ourExit.current = true; setTimeout(() => { ourExit.current = false; }, 800); exitFs();
    // Leave at once, then drop the play entry. Leaving first matters: Quit calls exit() twice (here and when the url
    // clears), and a second back while the first is still in flight would take the player off the page.
    if (unlock.current) { const entry = !!history.state?.gcpPlay; leaveImmersive(); if (entry) history.back(); }
  }, [leaveImmersive]);
  const toggle = useCallback(() => (fsElement() === box.current || unlock.current ? exit() : enter()), [enter, exit]);
  toggleRef.current = toggle;
  const quit = useCallback(() => { setMenu(false); onQuit?.(); exit(); }, [onQuit, exit]);
  const resume = useCallback(() => { setMenu(false); frame.current?.focus(); }, []);
  const activeRef = useRef(false); activeRef.current = active;
  const onActiveRef = useRef(onActive); onActiveRef.current = onActive;
  useEffect(() => { onActiveRef.current?.(active); }, [active]);
  useEffect(() => {
    if (!active) return;
    filledStages++;
    document.documentElement.classList.add('gcp-stage-filled');
    return () => {
      filledStages = Math.max(0, filledStages - 1);
      if (!filledStages) document.documentElement.classList.remove('gcp-stage-filled');
    };
  }, [active]);
  // A capture asks the game page and waits for its answer (only that frame's answers count).
  const capture = useCallback((picture = true) => new Promise<GameCapture>((resolve, reject) => {
    const win = frame.current?.contentWindow, expected = frameTargetOrigin(urlRef.current);
    if (!win || !expected) { reject(new Error(t('The game is not running.', '游戏未在运行。'))); return; }
    const id = Math.random().toString(36).slice(2, 12);
    const done = (e: MessageEvent) => {
      if (e.source !== frame.current?.contentWindow || e.origin !== expected || e.data?.gcp !== 'capture_result' || e.data.id !== id) return;
      clearTimeout(timer); removeEventListener('message', done); resolve(e.data as GameCapture);
    };
    const timer = setTimeout(() => { removeEventListener('message', done); reject(new Error(t('The game did not answer. It may be busy; try again.', '游戏没有响应，可能正忙，请重试。'))); }, 12000);
    addEventListener('message', done);
    win.postMessage({ gcp: 'capture', id, picture }, expected);
  }), []);
  useImperativeHandle(ctl, () => ({ enter, exit, toggle, quit, enterOnPhone: () => { if (isHandheld()) enter(); }, capture, isActive: () => activeRef.current, clipStart: () => { if (onClipRef.current) clipFns.current.clipStart(); }, clipStop: () => clipFns.current.clipStop() }), [enter, exit, toggle, quit, capture]);
  // Alt+Enter toggles fullscreen, the shortcut PC games use. Pressed in the game, the SDK passes it on (the key press
  // counts as the player's gesture for this page too).
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Enter' && e.altKey && !e.repeat && urlRef.current) { e.preventDefault(); toggleRef.current(); } };
    addEventListener('keydown', k); return () => removeEventListener('keydown', k);
  }, []);

  const fsRef = useRef(false);
  // Ask the game to pause itself; with no answer within half a second (an older page, a busy one), the platform holds it.
  const askTimer = useRef(0);
  const askPause = useCallback(() => {
    const win = frame.current?.contentWindow, expected = frameTargetOrigin(urlRef.current);
    if (!win || !expected) { setHeld(true); return; }
    clearTimeout(askTimer.current); askTimer.current = window.setTimeout(() => setHeld(true), 500);
    win.postMessage({ gcp: 'pause_request' }, expected);
  }, []);
  // Real fullscreen ends by itself too (holding Esc, the back or swipe gesture): follow it. Esc stays locked while it lasts.
  useEffect(() => {
    const f = () => {
      const on = !!box.current && fsElement() === box.current, was = fsRef.current; fsRef.current = on; setFs(on); escLock(on);
      // Fullscreen ended by the browser, not by the menu: the player's Esc (Firefox and Safari leave on it, Chrome on a held
      // Esc), Back or a swipe. That is a request to stop, never a reason to keep playing unseen in a window: the game is
      // asked to pause. A game with a pause menu of its own opens it; any other is held behind the Paused card (Resume goes
      // back to fullscreen, which needs that tap). One pause owner at a time, as with Esc.
      if (was && !on && !ourExit.current && urlRef.current && !hungRef.current) { setMenu(false); askPause(); }
      // Drop the play entry, once any back that ended fullscreen has landed (it may already have taken the entry).
      if (!on) { unlockOrientation(); setTimeout(() => { if (!fsElement() && !unlock.current && history.state?.gcpPlay) history.back(); }, 250); }
    };
    document.addEventListener('fullscreenchange', f); document.addEventListener('webkitfullscreenchange', f);
    return () => { document.removeEventListener('fullscreenchange', f); document.removeEventListener('webkitfullscreenchange', f); };
  }, [askPause]);
  // The back gesture or button pauses immersive play instead of leaving the page. In real fullscreen it only takes the play
  // entry: the game stays in fullscreen (a back that the browser itself turns into leaving fullscreen is handled above).
  useEffect(() => {
    // Back opens the platform menu instead (iPhone's swipe from the edge, Android's Back): the play entry is put back, so the
    // next Back is caught too. A Back while the menu is open leaves fullscreen; the game keeps running in its window.
    const f = () => {
      if (history.state?.gcpPlay) return;
      const playing = !!unlock.current || (!!box.current && fsElement() === box.current);
      if (!playing || hungRef.current) { if (unlock.current) leaveImmersive(); return; }
      if (menuOpen.current) { exit(); return; }
      pushPlay(); setMenu(true);
    };
    addEventListener('popstate', f); return () => removeEventListener('popstate', f);
  }, [leaveImmersive, pushPlay, exit]);
  useEffect(() => () => { unlock.current?.(); unlock.current = null; exitFs(); escLock(false); }, []);
  useEffect(() => {
    const f = () => setPortrait(innerHeight > innerWidth);
    addEventListener('resize', f); addEventListener('orientationchange', f);
    return () => { removeEventListener('resize', f); removeEventListener('orientationchange', f); };
  }, []);
  // The insets change with rotation, and only show at all once the page is fullscreen or pinned with viewport-fit=cover.
  useEffect(() => {
    if (!active) { setInsets(NO_INSETS); return; }
    const f = () => { const v = safeInsets(); setInsets((o) => (sameInsets(o, v) ? o : v)); };
    f(); const t1 = setTimeout(f, 150), t2 = setTimeout(f, 600);
    addEventListener('resize', f); addEventListener('orientationchange', f);
    return () => { clearTimeout(t1); clearTimeout(t2); removeEventListener('resize', f); removeEventListener('orientationchange', f); };
  }, [active]);
  // The game stopped (trial over, preview closed): give the page back.
  const hadUrl = useRef(false);
  useEffect(() => { if (hadUrl.current && !url) { setMenu(false); exit(); } hadUrl.current = !!url; }, [url, exit]);
  useEffect(() => { if (menu) menuBtn.current?.focus({ preventScroll: true }); else if (active && url) frame.current?.focus(); }, [menu, active, url]);

  // Messages from the game (through the SDK) and what it is told back.
  const simTouch = viewport ? (viewport.touch ?? true) : handheld;
  const frameW = viewport ? viewport.w : playWin.w;
  const frameH = viewport ? viewport.h : playWin.h;
  const fillsBox = active || (wide && !viewport);   // the frame takes the stage's own size
  const frameScale = viewport ? viewport.scale : playWin.scale;
  const post = useCallback(() => {
    const win = frame.current?.contentWindow, expected = frameTargetOrigin(urlRef.current);
    if (!win || !expected) return;
    win.postMessage({ gcp: 'display', fullscreen: active, mode: fs ? 'fullscreen' : immersive ? 'immersive' : 'inline', orientation: want, touch: simTouch, edgeToEdge: edge, safe: edge ? insets : NO_INSETS, paused: menu || hung || held || asking || sideways || !!signIn, menu: menu || held, controls: padCfg, controlsOn: padPref, uiSize, scale: fillsBox ? 1 : frameScale }, expected);
  }, [active, fillsBox, fs, immersive, want, simTouch, edge, insets, menu, hung, held, asking, sideways, !!signIn, JSON.stringify(padCfg), padPref, uiSize, frameW, frameH, frameScale]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setPadPref(readControlsPref(seed)); }, [seed]);
  useEffect(() => { if (!url) { setPadState({ available: false, shown: false }); setHeld(false); } }, [url]);
  useEffect(() => { setSignIn(null); signInAsked.current.clear(); signInAt.current = 0; }, [url]);
  const uiSizeRef = useRef(uiSize), seedRef = useRef(seed); uiSizeRef.current = uiSize; seedRef.current = seed;
  const hookRef = useRef(onCaptureHook); hookRef.current = onCaptureHook;
  useEffect(() => { hookRef.current?.(false); }, [url]);   // a new game page has not registered its capture hook yet
  useEffect(() => { setUiScalable(false); }, [url]);
  const stepUi = useCallback((dir: number) => {
    const cur = uiSize ?? 1; let i = 0; UI_SIZES.forEach((v, j) => { if (Math.abs(v - cur) < Math.abs(UI_SIZES[i] - cur)) i = j; });
    const next = UI_SIZES[Math.max(0, Math.min(UI_SIZES.length - 1, i + dir))]; saveUiSize(seed, next); setUiSize(next);
  }, [uiSize, seed]);
  const togglePad = useCallback(() => { const next = !padState.shown; saveControlsPref(seed, next); setPadPref(next); setMenu(false); frame.current?.focus(); }, [padState.shown, seed]);
  // No page zoom while a game runs on a phone or tablet (see applyViewport).
  useEffect(() => {
    if (!url || !handheld) return;
    vp.pinned++; applyViewport();
    return () => { vp.pinned = Math.max(0, vp.pinned - 1); applyViewport(); };
  }, [url, handheld]);
  useEffect(() => { post(); }, [post]);
  // The platform language, switched on the page while the game runs: the game keeps running and is told (GCP.lang, GCP.onLang).
  const lang = useLang();
  const socialRef = useRef(social); socialRef.current = social;
  // Record clip: the SDK in the game records its own frame and hands the video back (clip_started, clip_result).
  const [rec, setRec] = useState<{ id: string; at: number; on: boolean } | null>(null), [, recTick] = useState(0);
  const recRef = useRef(rec); recRef.current = rec;
  const onClipRef = useRef(onClip); onClipRef.current = onClip;
  useEffect(() => { setRec(null); }, [url]);
  useEffect(() => { if (!rec?.on) return; const i = setInterval(() => recTick((x) => x + 1), 500); return () => clearInterval(i); }, [rec?.on]);
  const toGame = (m: Record<string, unknown>) => { const win = frame.current?.contentWindow, expected = frameTargetOrigin(urlRef.current); if (win && expected) win.postMessage(m, expected); };
  const clipStart = () => { if (recRef.current) return; const id = Math.random().toString(36).slice(2, 12); setRec({ id, at: Date.now(), on: false }); setMenu(false); toGame({ gcp: 'clip_start', id, max: 30000 }); frame.current?.focus(); };
  const clipStop = () => { const r = recRef.current; if (r) toGame({ gcp: 'clip_stop', id: r.id }); };
  const clipFns = useRef({ clipStart, clipStop }); clipFns.current = { clipStart, clipStop };
  useEffect(() => { onRecording?.(!!rec); }, [!!rec]); // eslint-disable-line react-hooks/exhaustive-deps
  // a new game page starts with no join listener; the friends panel talks to this frame while it runs
  useEffect(() => { if (!social) return; attachFrame(url ? frame.current?.contentWindow || null : null, url); return () => attachFrame(null); }, [url, social]);
  const postLang = useCallback(() => { const win = frame.current?.contentWindow, expected = frameTargetOrigin(urlRef.current); if (win && expected) win.postMessage({ gcp: 'lang', lang: getLang() }, expected); }, []);
  useEffect(() => { postLang(); }, [lang, postLang]);
  useEffect(() => {
    const f = (e: MessageEvent) => {
      const expected = frameTargetOrigin(urlRef.current);
      if (e.source !== frame.current?.contentWindow || !expected || e.origin !== expected || !e.data) return;
      const d = e.data;
      // Leaving fullscreen from the game pauses it behind the card; the player can come straight back or quit there.
      if (d.gcp === 'fullscreen') { if (d.on === true) enter(); else if (d.on === false) exit(); else toggle(); }
      if (d.gcp === 'menu') setMenu((m) => d.on === true ? true : d.on === false ? false : !m);
      if (d.gcp === 'quit') quit();
      if (d.gcp === 'display_prefs') setPrefs((p) => ({
        orientation: ['any', 'landscape', 'portrait'].includes(d.orientation) ? d.orientation : p.orientation,
        exit: ['top-left', 'top-right', 'bottom-left', 'bottom-right', 'none'].includes(d.exitButton) ? d.exitButton : p.exit,
        edge: typeof d.edgeToEdge === 'boolean' ? d.edgeToEdge : p.edge,
      }));
      if (d.gcp === 'display_query') { post(); postLang(); }
      if (d.gcp === 'escape') gameEsc.current = d.on === true;
      if (d.gcp === 'pause_answer') { clearTimeout(askTimer.current); if (d.took !== true) setHeld(true); }
      if (d.gcp === 'ui_info') { setUiScalable(d.scalable === true); if (uiSizeRef.current == null) { const v = okUiSize(d.size); if (v != null && v !== 1) { setUiSize(v); saveUiSize(seedRef.current, v); } } }
      if (d.gcp === 'ui_size') { const v = okUiSize(d.size); if (v != null) { setUiSize(v); saveUiSize(seedRef.current, v); } }
      if (d.gcp === 'controls_state') setPadState({ available: d.available === true, shown: d.shown === true });
      if (d.gcp === 'trial_over') { exit(); onTrialOver?.(); }
      if (d.gcp === 'session_ended') onSessionEnded?.(String(d.reason || 'unknown'));
      if (d.gcp === 'sign_in_needed') {
        const kind = SIGN_IN_KINDS.includes(d.kind) ? d.kind as SignInKind : null, id = String(d.id || '').slice(0, 20);
        const answer = (shown: boolean) => { const win = frame.current?.contentWindow, expected = frameTargetOrigin(urlRef.current); if (win && expected) win.postMessage({ gcp: 'sign_in_answer', id, shown }, expected); };
        const now = Date.now(), again = kind === 'game' ? now - signInAt.current < 60_000 : signInAsked.current.has(kind || '');
        if (!kind || !guestRef.current || again || menuOpen.current || hungRef.current || heldRef.current) answer(false);
        else { signInAsked.current.add(kind); if (kind === 'game') signInAt.current = now; setSignIn((cur) => { if (cur) { answer(false); return cur; } return { kind, id }; }); }
      }
      if (d.gcp === 'shown') splash.onShown(urlRef.current);
      if (d.gcp === 'capture_hook') hookRef.current?.(d.on === true);
      if ((d.gcp === 'clip_started' || d.gcp === 'clip_result') && recRef.current && d.id === recRef.current.id) {
        if (d.gcp === 'clip_started') setRec({ ...recRef.current, at: Date.now(), on: true });
        else {
          setRec(null);
          if (d.blob instanceof Blob && d.blob.size) onClipRef.current?.({ blob: d.blob, type: String(d.type || d.blob.type || 'video/webm'), ms: Math.max(0, Number(d.ms) || 0) });
          else setTip(d.error === 'no_canvas' ? t('This game cannot be recorded.', '这款游戏无法录制。') : d.error === 'unsupported' ? t('This browser cannot record clips.', '此浏览器无法录制片段。') : t('The clip could not be recorded.', '片段录制失败。'));
        }
      }
      if (socialRef.current && (d.gcp === 'presence' || d.gcp === 'friends_open' || d.gcp === 'social_hooks')) fromGame(d);
    };
    addEventListener('message', f); return () => removeEventListener('message', f);
  }, [enter, exit, toggle, quit, post, postLang, active, onTrialOver, onSessionEnded]);
  useEffect(() => { if (active && want !== 'any') lockOrientation(want); }, [active, want]);
  useEffect(() => { gameEsc.current = false; }, [url]);
  // Esc pressed while the page, not the game frame, has the keyboard: close the menu if it is open, otherwise hand the key
  // to a game that takes Esc, or open the menu.
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.repeat || !box.current || hungRef.current) return;
      const inPlayer = fsElement() === box.current || !!unlock.current; if (!inPlayer) return;
      e.preventDefault();
      if (menuOpen.current) { setMenu(false); return; }
      if (gameEsc.current) { const win = frame.current?.contentWindow, expected = frameTargetOrigin(urlRef.current); if (win && expected) win.postMessage({ gcp: 'escape_key' }, expected); frame.current?.focus(); }
      else setMenu(true);
    };
    addEventListener('keydown', k); return () => removeEventListener('keydown', k);
  }, []);
  useEffect(() => {
    if (!url) { setHung(false); return; }
    let n = 0, lastPong = 0, loadedAt = 0, quietUntil = 0, dead = false, up = false;
    const onMsg = (e: MessageEvent) => {
      const expected = frameTargetOrigin(urlRef.current);
      if (e.source !== frame.current?.contentWindow || !expected || e.origin !== expected) return;
      if (e.data?.gcp === 'ready') { up = true; lastPong = performance.now(); return; }
      if (e.data?.gcp === 'pong') { lastPong = performance.now(); if (e.data.ready) up = true; if (dead) { dead = false; setHung(false); } }
    };
    const onLoad = () => { loadedAt = performance.now(); up = false; };
    const el = frame.current; el?.addEventListener('load', onLoad); addEventListener('message', onMsg);
    const tick = () => {
      const win = frame.current?.contentWindow, expected = frameTargetOrigin(urlRef.current);
      if (win && expected) win.postMessage({ gcp: 'ping', n: ++n }, expected);
      const now = performance.now();
      if (document.visibilityState !== 'visible') { lastPong = Math.max(lastPong, now - 1000); return; }   // hidden tabs are throttled
      // Until it is ready a game may still be loading: give it longer.
      const late = up ? now - lastPong > HUNG_MS : (lastPong ? now - lastPong : loadedAt > 0 ? now - loadedAt : 0) > HUNG_BOOT_MS;
      if (late && !dead && now > quietUntil) { dead = true; setHung(true); }
    };
    const i = setInterval(tick, 1000);
    waitRef.current = () => { quietUntil = performance.now() + HUNG_WAIT_MS; dead = false; setHung(false); };
    return () => { clearInterval(i); removeEventListener('message', onMsg); el?.removeEventListener('load', onLoad); };
  }, [url]);
  // While the game does not answer, Esc and the keyboard come back to the platform: the browser may leave fullscreen on Esc
  // again, and the card's buttons take the focus away from the stuck frame.
  useEffect(() => {
    if (!hung) { if (fsElement() === box.current) escLock(true); return; }
    escLock(false); setMenu(false);
    const t1 = setTimeout(() => waitBtn.current?.focus({ preventScroll: true }), 30);
    return () => clearTimeout(t1);
  }, [hung]);
  useWakeLock(!!url && handheld);

  // The menu button starts in the corner the game asks for (top-left unless GCP.setDisplay({ exitButton }) says otherwise)
  // and the player can drag it anywhere; the spot is kept per game and orientation. Back, a three-finger tap, Esc and the
  // game itself (GCP.menu) open the menu too. It is the platform's, not the game's: it shows whenever a game is playing,
  // in the window on the page and in fullscreen, in the browser and the installed app alike, above everything the game
  // draws (the game is a frame under it and cannot take fullscreen for itself) and inside the safe area. A game cannot
  // hide it: exitButton 'none' is taken as the top-left corner. Only the platform's own menu and cards replace it.
  const corner: Exclude<Corner, 'none'> = prefs.exit && prefs.exit !== 'none' ? prefs.exit : 'top-left';
  // The screen's insets only apply while the stage fills the screen; in the window on the page it sits inside the page.
  const btnIns = active ? insets : NO_INSETS;
  const [pressing, setPressing] = useState(false), [pos, setPos] = useState<BtnPos | null>(null), [drag, setDrag] = useState<{ x: number; y: number } | null>(null);
  const grab = useRef<{ id: number; sx: number; sy: number; ox: number; oy: number; moved: boolean } | null>(null), dragAt = useRef<{ x: number; y: number } | null>(null), noClick = useRef(0);
  useEffect(() => { setPos(readPos(seed, portrait)); }, [active, seed, portrait]);
  // Where the button may go: the stage less its own size, the edge room and the safe-area insets, so a drag never takes
  // it under the notch, the camera hole or the home indicator, or off the screen.
  const room = () => ({ w: Math.max(0, (!active && viewport ? viewport.displayW : (box.current?.clientWidth ?? 0)) - BTN - 2 * BTN_EDGE - btnIns.left - btnIns.right), h: Math.max(0, (!active && viewport ? viewport.displayH : (box.current?.clientHeight ?? 0)) - BTN - 2 * BTN_EDGE - btnIns.top - btnIns.bottom) });
  const onBtnDown = (e: RPointerEvent<HTMLButtonElement>) => {
    if (e.button > 0) return;
    setPressing(true);
    const r = e.currentTarget.getBoundingClientRect(), b = box.current?.getBoundingClientRect();
    grab.current = { id: e.pointerId, sx: e.clientX, sy: e.clientY, ox: r.left - (b?.left ?? 0), oy: r.top - (b?.top ?? 0), moved: false };
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* old browser */ }
  };
  const onBtnMove = (e: RPointerEvent<HTMLButtonElement>) => {
    const g = grab.current; if (!g || g.id !== e.pointerId) return;
    const dx = e.clientX - g.sx, dy = e.clientY - g.sy;
    if (!g.moved && Math.hypot(dx, dy) < 10) return;
    g.moved = true; setTip(null);
    const { w, h } = room(), at = { x: Math.min(w, Math.max(0, g.ox - BTN_EDGE - btnIns.left + dx)), y: Math.min(h, Math.max(0, g.oy - BTN_EDGE - btnIns.top + dy)) };
    dragAt.current = at; setDrag(at);
  };
  const onBtnUp = (e: RPointerEvent<HTMLButtonElement>) => {
    const g = grab.current; if (!g || g.id !== e.pointerId) return;
    grab.current = null; setPressing(false);
    if (!g.moved) return;   // a tap: the click that follows opens the menu
    noClick.current = performance.now() + 400;
    const { w, h } = room(), at = dragAt.current;
    if (at && e.type === 'pointerup') { const p = { x: w ? at.x / w : 0, y: h ? at.y / h : 0 }; savePos(seed, portrait, p); setPos(p); }
    dragAt.current = null; setDrag(null); frame.current?.focus();
  };
  const btnStyle = (): CSSProperties | undefined => {
    if (drag) return { left: BTN_EDGE + btnIns.left + drag.x, top: BTN_EDGE + btnIns.top + drag.y, right: 'auto', bottom: 'auto' };
    if (!pos) return undefined;
    const { w, h } = room();
    return { left: BTN_EDGE + btnIns.left + Math.round(pos.x * w), top: BTN_EDGE + btnIns.top + Math.round(pos.y * h), right: 'auto', bottom: 'auto' };
  };
  const iosTip = active && handheld && isIOS() && !isInstalled();
  // How to open the menu here, said once at the start of the first few plays on this device (taps go through the note).
  const howTo = handheld ? t('Menu button in the way? Drag it anywhere.', '菜单按钮挡住了画面？可以把它拖到任意位置。') : t('Menu button in the way? Drag it anywhere. Esc opens the menu too.', '菜单按钮挡住了画面？可以把它拖到任意位置。按 Esc 也能打开菜单。');
  useEffect(() => {
    if (!active || !url) return;
    let n = 0; try { n = +(localStorage.getItem(TIP_KEY) || 0) || 0; } catch { /* private mode */ }
    if (n >= TIP_TIMES) return;
    try { localStorage.setItem(TIP_KEY, String(n + 1)); } catch { /* private mode */ }
    const t0 = setTimeout(() => setTip(howTo), 1200), t1 = setTimeout(() => setTip(null), 6200);
    return () => { clearTimeout(t0); clearTimeout(t1); setTip(null); };
  }, [active, !!url]); // eslint-disable-line react-hooks/exhaustive-deps
  const simulated = !active && !!viewport;
  // While it fills the screen the stage's layers keep clear of the insets the player measured (--sa-*, player.css), not of
  // env(safe-area-inset-*) directly, so a band an Android browser reports that does not apply never shows (safe-insets.ts).
  const stageStyle: CSSProperties | undefined = active
    ? { '--sa-t': `${insets.top}px`, '--sa-r': `${insets.right}px`, '--sa-b': `${insets.bottom}px`, '--sa-l': `${insets.left}px` } as CSSProperties
    : viewport
      ? { width: viewport.displayW, height: viewport.displayH, maxWidth: '100%', aspectRatio: 'auto', marginInline: 'auto' }
      // a game in its play window: the stage has the window's shape (16:9), so no black band shows under the frame (the
      // CSS default, 16:10, is for the poster before it starts)
      : wide && url
        // wide play: the whole column, 16:9 until the screen runs out of height, then wider than 16:9 (store.css caps it)
        ? { aspectRatio: '16 / 9' }
        : { maxWidth: playWin.w, marginInline: 'auto', ...(url ? { aspectRatio: `${playWin.w} / ${playWin.h}` } : {}) };
  return (
    <div>
      <div className={simulated ? 'pv-mat' : undefined}>
        <div className={simulated ? 'pv-device-shell' : undefined}>
          <div className={simulated ? `pv-bezel pv-${viewport.device}${viewport.w > viewport.h ? ' is-landscape' : ''}` : undefined}>
            <div className={'stage ink' + (wide && url && !viewport ? ' wide' : '') + (immersive ? ' immersive' : '') + (active ? ' filled' : '') + (edge ? ' edge' : '') + (asking ? ' tuck' : '')} ref={box}
              style={stageStyle}>
            {url ? <iframe ref={frame} src={url} title="Game" style={fillsBox ? undefined : { inset: 'auto', top: 0, left: 0, width: frameW, height: frameH, maxWidth: 'none', maxHeight: 'none', transform: frameScale < 1 ? `scale(${frameScale})` : undefined, transformOrigin: '0 0' }} onLoad={() => { post(); postLang(); }} inert={menu || hung || held || asking || !!signIn} sandbox={GAME_SANDBOX} allow="gamepad; autoplay; clipboard-write; accelerometer; gyroscope; screen-wake-lock; xr-spatial-tracking; cross-origin-isolated" /> : (
              <><div className={'poster' + (blur && poster ? ' mature-blur' : '')} style={poster ? undefined : artStyle(seed)}>
                {poster && <img className="poster-img" {...coverProps(poster, '(max-width: 960px) 100vw, 68vw', false)} alt="" fetchPriority="high" decoding="async" />}
                {poster && !blur && <CoverMotion src={posterMotion} />}
              </div><div className="over">{children}</div></>
            )}
        {splash.phase !== 'off' && <Splash out={splash.phase === 'out'} mark={splashMark} />}
        {url && !menu && !hung && !held && (
          <div className={'stage-exit ' + corner + (pos || drag ? ' moved' : '') + (drag ? ' dragging' : '') + (pressing ? ' pressing' : '')} style={btnStyle()}>
            <button type="button" onClick={() => { if (performance.now() >= noClick.current) setMenu(true); }} onPointerDown={onBtnDown} onPointerMove={onBtnMove} onPointerUp={onBtnUp} onPointerCancel={onBtnUp}
              aria-label={t('Game menu', '游戏菜单')} title={t('Game menu (drag to move)', '游戏菜单（可拖动）')}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14M5 12h14M5 17h14" /></svg></button>
            {badge && <span className="stage-badge">{badge}</span>}
            {rec && <button type="button" className="stage-badge stage-rec" onClick={clipStop} aria-label={t('Stop recording', '停止录制')}><i aria-hidden="true" />{rec.on ? `${Math.floor((Date.now() - rec.at) / 1000)}s / 30s` : t('Starting…', '启动中…')}</button>}
          </div>
        )}
        {tip && active && url && !menu && !hung && !asking && <div className="stage-tip" role="status">{tip}</div>}
        {asking && (
          <div className="stage-tuck" role="dialog" aria-label={t('Swipe up for full screen', '向上滑动，进入全屏')}>
            <i className="tuck-ico" aria-hidden="true" />
            <b>{t('Swipe up for full screen', '向上滑动，进入全屏')}</b>
            <span>{t('Safari puts its bars away when the page scrolls.', '页面滚动后，Safari 会收起地址栏和标签栏。')}</span>
            <button type="button" className="stage-btn ghost" onClick={stopAsking}>{t('Not now', '暂不')}</button>
          </div>
        )}
        {!active && url && held && !hung && (
          <div className="stage-menu" role="dialog" aria-modal="true" aria-label={t('Paused', '已暂停')}>
            <div className="stage-card">
              <b>{t('Paused', '已暂停')}</b>
              <button type="button" className="stage-btn primary" onClick={enter}>{t('Resume', '继续游戏')}</button>
              <button type="button" className="stage-btn" onClick={() => { setHeld(false); frame.current?.focus(); }}>{t('Keep playing here', '在此继续玩')}</button>
              <button type="button" className="stage-btn" onClick={quit}>{t('Quit game', '退出游戏')}</button>
            </div>
          </div>
        )}
        {url && signIn && !menu && !hung && (
          <div className="stage-menu" role="dialog" aria-modal="true" aria-label={signInTitle(signIn.kind)}>
            <div className="stage-card">
              <b>{signInTitle(signIn.kind)}</b>
              <span className="stage-sub">{t('You are playing as a guest. After you sign in, the progress you made here can move to your account.', '你正在以访客身份游玩。登录后，你在这里的进度可以转入你的账号。')}</span>
              <button type="button" className="stage-btn primary" onClick={() => { setSignIn(null); if (fsElement() === box.current || unlock.current) exit(); onSignIn?.(); }}>{t('Sign in', '登录')}</button>
              <button type="button" className="stage-btn" onClick={() => { const win = frame.current?.contentWindow, expected = frameTargetOrigin(urlRef.current); if (win && expected) win.postMessage({ gcp: 'sign_in_answer', id: signIn.id, shown: true }, expected); setSignIn(null); frame.current?.focus(); }}>{t('Not now', '暂不')}</button>
            </div>
          </div>
        )}
        {url && menu && (
          <div className="stage-menu" role="dialog" aria-modal="true" aria-label={t('Game menu', '游戏菜单')} onClick={(e) => { if (e.target === e.currentTarget) setMenu(false); }}>
            <div className="stage-card">
              <b>{t('Paused', '已暂停')}</b>
              {badge && <span className="stage-badge">{badge}</span>}
              <button ref={menuBtn} type="button" className="stage-btn primary" onClick={resume}>{t('Resume', '继续游戏')}</button>
              {padState.available && <button type="button" className="stage-btn" onClick={togglePad}>{padState.shown ? t('Hide on-screen controls', '隐藏屏幕按键') : t('Show on-screen controls', '显示屏幕按键')}</button>}
              {uiScalable && (
                <div className="stage-size" role="group" aria-label={t('Interface size', '界面大小')}>
                  <span>{t('Interface size', '界面大小')}</span>
                  <button type="button" className="stage-btn" aria-label={t('Smaller', '缩小')} disabled={(uiSize ?? 1) <= UI_SIZES[0]} onClick={() => stepUi(-1)}>−</button>
                  <output aria-live="polite">{Math.round((uiSize ?? 1) * 100)}%</output>
                  <button type="button" className="stage-btn" aria-label={t('Larger', '放大')} disabled={(uiSize ?? 1) >= UI_SIZES[UI_SIZES.length - 1]} onClick={() => stepUi(1)}>+</button>
                </div>
              )}
              {tuckable && tuckOff && barsShowing(viewportSizes()) && <button type="button" className="stage-btn" onClick={askAgain}>{t('Hide Safari\'s bars', '隐藏 Safari 的地址栏')}</button>}
              {onClip && !rec && <button type="button" className="stage-btn" onClick={clipStart}>{t('Record a clip', '录制片段')}</button>}
              {active ? <button type="button" className="stage-btn" onClick={exit}>{t('Exit fullscreen', '退出全屏')}</button>
                : <button type="button" className="stage-btn" onClick={enter}>{t('Fullscreen', '全屏')}</button>}
              <button type="button" className="stage-btn" onClick={quit}>{t('Quit game', '退出游戏')}</button>
              {iosTip && <span className="stage-hint">{t('For full screen that swipes cannot close, tap Share, then Add to Home Screen, and play from there.', '想要不会被滑动打断的全屏，请点“分享”，再点“添加到主屏幕”，然后从主屏幕打开游玩。')}</span>}
              <span className="stage-hint">{t('Menu button in the way? Drag it anywhere.', '菜单按钮挡住了画面？可以把它拖到任意位置。')}</span>
              {handheld && <span className="stage-hint">{t('Back, or a three-finger tap, also opens this menu.', '返回手势或三指轻点也能打开此菜单。')}</span>}
              <span className="stage-hint">{handheld ? t('Tap outside this card to go back to the game.', '点击卡片外即可返回游戏。') : t('Press Esc to go back to the game.', '按 Esc 返回游戏。')}</span>
            </div>
          </div>
        )}
        {url && hung && (
          <div className="stage-menu" role="alertdialog" aria-modal="true" aria-label={t('The game is not responding', '游戏没有响应')}>
            <div className="stage-card">
              <b>{t('The game is not responding', '游戏没有响应')}</b>
              <span className="stage-sub">{t('It may be busy and come back by itself. Quitting closes it; progress it has not saved may be lost.', '它可能只是太忙，过一会儿会自己恢复。退出会关闭游戏，未保存的进度可能丢失。')}</span>
              <button ref={waitBtn} type="button" className="stage-btn primary" onClick={() => waitRef.current()}>{t('Wait', '等待')}</button>
              <button type="button" className="stage-btn" onClick={quit}>{t('Quit game', '退出游戏')}</button>
            </div>
          </div>
        )}
        {sideways && (
          <div className="stage-turn" role="dialog" aria-label={t('Turn your device', '旋转设备')}>
            <div className={'turn-ico ' + want} aria-hidden="true"><i /></div>
            <b>{want === 'landscape' ? t('Rotate your device sideways', '请将设备横过来') : t('Rotate your device upright', '请将设备竖过来')}</b>
            <span>{want === 'landscape' ? t('This game is made for landscape. It is paused until you turn the device.', '这款游戏为横屏设计。转过来之前游戏会暂停。') : t('This game is made for portrait. It is paused until you turn the device.', '这款游戏为竖屏设计。转过来之前游戏会暂停。')}</span>
            <Button size="sm" variant="ghost" onClick={() => setTurned(true)}>{t('Play this way', '就这样玩')}</Button>
          </div>
        )}
      </div>
      </div>
      </div>
      </div>
      {url && bar && (
        <div className="row stage-bar">
          <span className="mute fs-sm">{handheld ? t('Fullscreen gives the game the whole screen.', '全屏可让游戏占满整个屏幕。') : t('Click the game to give it keyboard focus. Alt+Enter toggles fullscreen.', '点击游戏画面以获取键盘焦点。Alt+Enter 切换全屏。')}</span>
          <span className="row right" style={{ gap: 8 }}>
            {tools}
            {onClip && (rec ? <Button size="sm" variant="danger" onClick={clipStop}>{t('Stop recording', '停止录制')}</Button>
              : <Button size="sm" variant="ghost" onClick={clipStart} title={t('Record up to 30 seconds to share', '录制最长 30 秒的片段用于分享')}>{t('Record clip', '录制片段')}</Button>)}
            {onQuit && <Button size="sm" variant="ghost" onClick={quit}>{t('Quit game', '退出游戏')}</Button>}
            <Button size="sm" variant="primary" onClick={toggle}>{t('Fullscreen', '全屏')}</Button>
          </span>
        </div>
      )}
    </div>
  );
}

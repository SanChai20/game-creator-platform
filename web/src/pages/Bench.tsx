// The workbench: a hosted bench embedded in the creator console. HearthCade keeps no workbench of its own. The bench
// runs the creator's own agents on their machine and reaches HearthCade only through the MCP server (/mcp), signed in
// for them by token exchange (src/norulo.ts). This page asks the server for a one-time client secret and mounts the
// bench with the embed script; everything inside the frame is the bench's own. Beside it the page plays the game:
// the preview an agent deploys opens there by itself (bench-preview.tsx), and the bench can also open, switch, or
// reload the preview pane via host-app client tools and plugin events.
import { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, Link, t, useLang, type Lang } from '../lib';
import { Button, Notice } from '../ui';
import { useFillWindow } from '../chromeless';
import type { PvProject } from '../bench-games';
import { usePreviewGames } from '../bench-previews';
import type { NoruloBenchInstance, NoruloLocale } from '../norulo-bench';
import './bench.css';

// the player and the feedback editor load when a preview first opens
const PreviewPane = lazy(() => import('../bench-preview').then((m) => ({ default: m.PreviewPane })));

type Session = { client_secret: string; publishable_key?: string; bench_key?: string; sdk?: string; sdk_url?: string };

/** Maps HearthCade's language codes to the exact BCP-47 tags the hosted bench expects. */
export function toBenchLocale(lang: Lang): NoruloLocale {
  if (lang === 'zh') return 'zh-Hans';
  if (lang === 'zh-TW') return 'zh-Hant';
  return lang;
}

const loaded = new Map<string, Promise<void>>();
/** Loads the embed script once per URL per page view. */
function loadScript(src: string) {
  let p = loaded.get(src);
  if (!p) {
    p = new Promise<void>((ok, fail) => {
      const s = document.createElement('script');
      s.src = src; s.async = true;
      s.onload = () => ok();
      s.onerror = () => { loaded.delete(src); s.remove(); fail(new Error('script')); };
      document.head.append(s);
    });
    loaded.set(src, p);
  }
  return p;
}

export function BenchSkeleton() {
  useFillWindow(true);
  return <div className="bench-full"><BenchBar /><div className="bench-host bench-wait" aria-busy="true" /></div>;
}

function BenchBar({ preview }: { preview?: { shown: boolean; fresh: boolean; toggle: () => void } }) {
  const label = preview?.shown ? t('Close the preview', '关闭预览') : t('Game preview', '游戏预览');
  return (
    <nav className="bench-bar" aria-label={t('Workbench', '工作台')}>
      <Link to="/console" className="bench-back" title={t('Back to the console', '返回控制台')} aria-label={t('Back to the console', '返回控制台')}>
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3.5 5.5 8l4.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
        <span>{t('Console', '控制台')}</span>
      </Link>
      <b className="bench-title">{t('Workbench', '工作台')}</b>
      {preview && (
        <button type="button" className={'bench-pv-btn' + (preview.shown ? ' on' : '')} aria-pressed={preview.shown} title={label} aria-label={label} onClick={preview.toggle}>
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5 3.4v9.2L12.4 8z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" /></svg>
          <span>{t('Preview', '预览')}</span>
          {preview.fresh && <i className="bench-pv-new" aria-hidden="true" />}
        </button>
      )}
    </nav>
  );
}

const OPEN_KEY = 'bench.preview', WIDTH_KEY = 'bench.preview.w', MIN_PV = 320, MIN_BENCH = 380;
const stored = (k: string) => { try { return localStorage.getItem(k) || ''; } catch { return ''; } };
const store = (k: string, v: string) => { try { if (v) localStorage.setItem(k, v); else localStorage.removeItem(k); } catch { /* private mode */ } };

export function Bench() {
  useFillWindow(true);
  const host = useRef<HTMLDivElement>(null), split = useRef<HTMLDivElement>(null), inst = useRef<NoruloBenchInstance | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [why, setWhy] = useState('');
  const [attempt, setAttempt] = useState(0);

  // the game beside the conversation: open or not is the creator's, kept on this computer; the first preview an agent
  // deploys opens it unless they closed it
  const [open, setOpen] = useState(() => stored(OPEN_KEY) === '1'), [width, setWidth] = useState(() => Number(stored(WIDTH_KEY)) || 0);
  const [fresh, setFresh] = useState(false), [game, setGame] = useState<PvProject | null>(null);
  const [requestedProject, setRequestedProject] = useState<{ id: string; seq: number } | null>(null);
  const [reloadSeq, setReloadSeq] = useState(0);
  const games = usePreviewGames(open), deployed = games.newest ? `${games.newest.id}:${games.newest.version}` : '';
  const show = useCallback((on: boolean) => { setOpen(on); setFresh(false); store(OPEN_KEY, on ? '1' : '0'); }, []);
  const openRef = useRef(open); openRef.current = open;
  const gameRef = useRef(game); gameRef.current = game;
  const seqRef = useRef(0);

  const openPreview = useCallback((projectId?: string, reload = false) => {
    show(true);
    const pid = typeof projectId === 'string' ? projectId.trim() : '';
    if (pid) setRequestedProject({ id: pid, seq: ++seqRef.current });
    if (reload) setReloadSeq((n) => n + 1);
  }, [show]);

  useEffect(() => {
    if (!deployed || open) return;
    if (stored(OPEN_KEY) === '0') setFresh(true); else show(true);
  }, [deployed]); // eslint-disable-line react-hooks/exhaustive-deps

  // what the bench is told about this page: the console's language and the game shown beside it
  const language = useLang();
  const benchLocale = toBenchLocale(language);
  const localeRef = useRef<NoruloLocale>(benchLocale); localeRef.current = benchLocale;
  const context = useCallback(() => ({
    site: 'hearthcade-creator',
    page: 'workbench',
    language: benchLocale,
    ...(game ? { project_id: game.id, project_title: game.title, preview_version: game.preview_version } : {}),
  }), [game, benchLocale]);
  const latest = useRef(context); latest.current = context;

  useEffect(() => {
    if (state === 'ready') inst.current?.updateContext?.(context());
  }, [context, state]);

  useEffect(() => {
    if (state === 'ready') inst.current?.setLocale?.(benchLocale);
  }, [benchLocale, state]);

  useEffect(() => {
    let gone = false;
    let own: NoruloBenchInstance | undefined;
    const cleanups: (() => void)[] = [];
    const fail = (message?: string) => {
      if (gone) return;
      for (const fn of cleanups.splice(0)) { try { fn(); } catch { /* ignore */ } }
      own?.destroy?.(); own = undefined; inst.current = null;
      setWhy(message || t('The workbench could not load. Check your connection and try again.', '工作台加载失败。请检查网络后重试。'));
      setState('failed');
    };
    setState('loading'); setWhy('');
    (async () => {
      const openSession = () => api<Session>('/norulo/session', { method: 'POST', body: { language: localeRef.current } });
      // the first session tells the page which script and key to use; later secrets (the SDK refreshes) are fetched anew
      const first = await openSession();
      const sdkUrl = first.sdk || first.sdk_url || '';
      const pubKey = first.publishable_key || first.bench_key || '';
      if (!sdkUrl || !pubKey) throw new Error('missing_sdk');
      await loadScript(sdkUrl);
      if (gone || !window.Norulo || !host.current) return;
      let spare: string | null = first.client_secret;
      const bench = await window.Norulo.loadBench(pubKey);
      if (gone || !host.current) return;
      own = bench.create({
        readyTimeoutMs: 45_000,   // slow connections get their time before it counts as failed
        followPage: true,         // tracks <html data-theme="day"|"night"> live
        locale: localeRef.current,
        context: latest.current(),
        title: t('Workbench', '工作台'),
        fetchClientSecret: async () => {
          if (spare) { const s = spare; spare = null; return s; }
          return (await openSession()).client_secret;
        },
      });
      inst.current = own;
      // The frame is in the page long before the bench is: it is ready when the bench says so, and one that never starts
      // (offline, paused, refused) is shown as a failure with a way to try again, not as an empty page. Once it has
      // started, the bench tells the person about its own problems.
      let started = false;
      const offReady = own.on?.('ready', () => { started = true; if (!gone) setState('ready'); });
      if (offReady) cleanups.push(offReady);
      const offError = own.on?.('error', (e) => {
        console.warn('bench', e?.code, e?.status);
        if (!started) fail();
      });
      if (offError) cleanups.push(offError);
      // Plugin Blueprint actions (host.event) from the bench can open, toggle, or reload the side preview pane.
      const offPlugin = own.on?.('plugin', (ev) => {
        if (gone || !ev || typeof ev.event !== 'string') return;
        const data = (ev.data && typeof ev.data === 'object' ? ev.data : {}) as Record<string, unknown>;
        if (ev.event === 'preview.toggle') show(!openRef.current);
        else if (ev.event === 'preview.reload') openPreview(undefined, true);
        else if (ev.event === 'preview.open') openPreview(typeof data.project_id === 'string' ? data.project_id : undefined, true);
      });
      if (offPlugin) cleanups.push(offPlugin);
      // Host-app client tools matching HearthCade's bench hostContract so agents can control the side preview pane.
      const offTools = own.registerClientTools?.([
        {
          name: 'open_game_preview',
          description: 'Open or switch the side game preview pane to a project or reload it.',
          inputSchema: {
            type: 'object',
            properties: {
              project_id: { type: 'string' },
              reload: { type: 'boolean' },
            },
          },
          confirm: false,
          handler: async (input: { project_id?: string; reload?: boolean }) => {
            openPreview(input?.project_id, input?.reload !== false);
            return {
              ok: true,
              open: true,
              project_id: input?.project_id || gameRef.current?.id || null,
              preview_version: gameRef.current?.preview_version ?? null,
            };
          },
        },
        {
          name: 'close_game_preview',
          description: 'Close the side game preview pane.',
          inputSchema: { type: 'object', properties: {} },
          confirm: false,
          handler: async () => {
            show(false);
            return { ok: true, open: false };
          },
        },
      ]);
      if (offTools) cleanups.push(offTools);
      await own.mount(host.current);
      if (gone) {
        for (const fn of cleanups.splice(0)) { try { fn(); } catch { /* ignore */ } }
        own?.destroy?.();
        return;
      }
      if (!own?.on) {
        setState('ready');   // an embed script without events: nothing more will be heard
        own?.updateContext?.(latest.current());
      }
    })().catch((e: unknown) => fail(e instanceof ApiError ? e.message : undefined));
    return () => {
      gone = true;
      for (const fn of cleanups.splice(0)) { try { fn(); } catch { /* ignore */ } }
      own?.destroy?.();
      inst.current = null;
      if (host.current) host.current.textContent = '';
    };
  }, [attempt, openPreview, show]);

  // drag, or the arrow keys on the handle: both sides keep a usable width
  const fit = (w: number) => Math.round(Math.max(MIN_PV, Math.min(w, (split.current?.clientWidth || 0) - MIN_BENCH)));
  const [dragging, setDragging] = useState(false);
  const drag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !split.current) return;
    e.preventDefault();
    const el = e.currentTarget, right = split.current.getBoundingClientRect().right;
    el.setPointerCapture(e.pointerId); setDragging(true);
    let w = 0;
    const move = (ev: PointerEvent) => { w = fit(right - ev.clientX); setWidth(w); };
    const up = () => { el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); el.removeEventListener('pointercancel', up); setDragging(false); if (w) store(WIDTH_KEY, String(w)); };
    el.addEventListener('pointermove', move); el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up);
  };
  const nudge = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const by = e.key === 'ArrowLeft' ? 24 : e.key === 'ArrowRight' ? -24 : 0;
    if (!by || !split.current) return;
    e.preventDefault();
    const w = fit((split.current.querySelector<HTMLElement>(':scope > .wb-pv')?.offsetWidth || 0) + by);
    setWidth(w); store(WIDTH_KEY, String(w));
  };

  return (
    <div className="bench-full">
      <BenchBar preview={state === 'failed' ? undefined : { shown: open, fresh, toggle: () => show(!open) }} />
      {state === 'failed' && (
        <div className="bench-fail">
          <Notice tone="bad" title={t('The workbench did not open', '工作台没有打开')} actions={<Button size="sm" onClick={() => setAttempt((n) => n + 1)}>{t('Try again', '重试')}</Button>}>
            {why}
          </Notice>
        </div>
      )}
      <div ref={split} className={'bench-split' + (open ? ' pv-on' : '') + (dragging ? ' dragging' : '')} hidden={state === 'failed'} style={width ? { ['--pv-w' as string]: `${width}px` } : undefined}>
        <div ref={host} className={'bench-host' + (state === 'loading' ? ' bench-wait' : '')} aria-busy={state === 'loading'} />
        {open && state !== 'failed' && <>
          <div className="bench-drag" role="separator" tabIndex={0} aria-orientation="vertical" aria-label={t('Resize the preview', '调整预览宽度')} onPointerDown={drag} onKeyDown={nudge}
            onDoubleClick={() => { setWidth(0); store(WIDTH_KEY, ''); }} />
          <Suspense fallback={<section className="wb-pv bench-wait" aria-busy="true" />}>
            <PreviewPane games={games} onGame={setGame} onClose={() => show(false)} closeLabel={t('Close the preview', '关闭预览')} requestedProject={requestedProject} reloadSeq={reloadSeq} />
          </Suspense>
        </>}
      </div>
    </div>
  );
}

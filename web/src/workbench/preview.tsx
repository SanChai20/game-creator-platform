// The game preview inside the Workbench: the version the agent deployed with deploy_preview, playing beside the
// conversation. It is the same preview the project page opens (POST /console/projects/:id/preview), in the same Stage,
// with the same tools as the console's preview dialog, reused rather than written again: the screen size switch
// (preview-tools.tsx), Capture feedback and its editor (feedback.tsx) and Test players (test-bots.tsx). The dialog lays
// them out roomily; here they sit in one slim row of icon buttons over the game. It reloads by itself when the agent
// deploys a newer preview.
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, t, useApp } from '../lib';
import { Button } from '../ui';
import { Stage, withPlayLang, type Orientation, type StageCtl } from '../player';
import type { TouchControls } from '../touch-controls';
import { usePlayClock } from '../play-clock';
import { DeviceSwitch, PreviewSize, usePreviewScreen } from '../preview-tools';
import { CaptureButtons, FeedbackEditor, type Shot } from '../feedback';
import { TestPlayers } from '../test-bots';

interface PvProject { id: string; title: string; slug: string; preview_version: number | null; updated_at: number }
interface Play { url: string; session: string; clock: string | null; orientation: Orientation; controls: TouchControls | null; version: number; project: string }
// the device's bezel in the pane (.wb-pv .pv-bezel: 8 px padding and a 1 px edge on each side)
const BEZEL = 18;

const PICK_KEY = 'wb.preview.project';
const POLL_MS = 8000;
const read = (k: string) => { try { return localStorage.getItem(k) || ''; } catch { return ''; } };
const write = (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } };

export function PreviewPane({ onClose, closeLabel, closeIcon }: { onClose: () => void; closeLabel: string; closeIcon: 'x' | 'back' }) {
  const [list, setList] = useState<PvProject[] | null>(null), [failed, setFailed] = useState('');
  const [pick, setPick] = useState(() => read(PICK_KEY));
  const [play, setPlay] = useState<Play | null>(null), [starting, setStarting] = useState(false), [err, setErr] = useState('');
  const [again, setAgain] = useState(0), [fresh, setFresh] = useState<number | null>(null), [threads, setThreads] = useState('');
  const seen = useRef<Record<string, number>>({});
  // With no game picked here, the pane follows one game: the one changed last when it opened, then whichever game gets a
  // newer preview. It never jumps because another game was merely touched (an upload starting, a setting saved), which
  // restarted the preview, splash and all, every few seconds while agents worked on two games.
  const [follow, setFollow] = useState(''), versions = useRef<Record<string, number> | null>(null);

  // the creator's games, checked every few seconds: a new preview version shows as soon as the agent deploys it
  useEffect(() => {
    let live = true;
    const load = () => api<{ projects: PvProject[] }>('/console/projects?per_page=100&sort=updated')
      .then((r) => { if (live) { setList(r.projects); setFailed(''); } })
      .catch((e) => { if (live) setFailed(String(e?.message || e)); });
    void load();
    const i = setInterval(() => { if (document.visibilityState === 'visible') void load(); }, POLL_MS);
    return () => { live = false; clearInterval(i); };
  }, []);

  const games = (list || []).filter((p) => p.preview_version);
  useEffect(() => {
    if (!list) return;
    const now: Record<string, number> = {};
    for (const p of games) now[p.id] = p.preview_version!;
    const before = versions.current;
    versions.current = now;
    const newer = before ? games.find((p) => (before[p.id] ?? 0) < p.preview_version!) : null;
    if (newer) setFollow(newer.id);
    else if (!follow || !now[follow]) setFollow(games[0]?.id || '');
  }, [list]); // eslint-disable-line react-hooks/exhaustive-deps
  // the game picked here before, or else the one followed (most likely the one the agent works on)
  const cur = games.find((p) => p.id === pick) || games.find((p) => p.id === follow) || games[0] || null;
  const version = cur?.preview_version ?? null;
  const { config } = useApp(), feedbackOn = config.settings.feedback_enabled !== false;
  const stage = useRef<StageCtl>(null), fit = useRef<HTMLDivElement>(null);
  const [shot, setShot] = useState<(Shot & { project: string }) | null>(null), [canCapture, setCanCapture] = useState(false), [fs, setFs] = useState(false);
  const [bots, setBots] = useState(false), [botState, setBotState] = useState({ enabled: false, running: 0 });
  const onBotState = useCallback((s: { enabled: boolean; running: number }) => setBotState((o) => (o.enabled === s.enabled && o.running === s.running ? o : s)), []);

  useEffect(() => {
    if (!cur || !version) { setPlay(null); return; }
    let live = true;
    const before = seen.current[cur.id];
    if (before && before < version) { setFresh(version); setTimeout(() => setFresh((v) => (v === version ? null : v)), 4000); }
    seen.current[cur.id] = version;
    setStarting(true); setErr(''); setThreads('');
    setShot(null);
    api<{ url: string; isolated?: boolean; session: string; clock?: string; orientation?: Orientation; controls?: TouchControls | null }>(`/console/projects/${encodeURIComponent(cur.id)}/preview`, { method: 'POST' })
      .then((r) => {
        if (!live) return;
        // a game that needs threads plays only on a cross-origin isolated page; the Workbench stays as it is (reloading it
        // would drop the agents' connection), so such a game opens on its project page in a new tab instead
        if (r.isolated && !(globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated) { setPlay(null); setThreads(cur.id); return; }
        setPlay({ url: withPlayLang(r.url), session: r.session, clock: r.clock || null, orientation: r.orientation ?? 'any', controls: r.controls ?? null, version, project: cur.id });
      })
      .catch((e) => { if (live) { setPlay(null); setErr(String(e?.message || e)); } })
      .finally(() => { if (live) setStarting(false); });
    return () => { live = false; };
  }, [cur?.id, version, again]);

  usePlayClock(play?.session ?? null, play?.clock ?? null);   // a preview counts its play time like the project page's does

  const choose = (id: string) => { setPick(id); write(PICK_KEY, id); setBots(false); };
  const reload = () => setAgain((n) => n + 1);
  // the Stage says when it fills the screen (the fullscreen button's label flips, and there, with the toolbar out of
  // sight, Capture feedback sits beside the game's menu button as in the console)

  const showGame = !!cur && !(threads && threads === cur.id) && !err;
  const screen = usePreviewScreen(showGame, play?.orientation ?? 'any', fit, { height: fit, chrome: BEZEL });
  // a capture belongs to the game that drew it: off while another game's preview is starting, and a picture that comes
  // back after the pane moved to another game is dropped rather than queued for the wrong one
  const playing = play && cur && play.project === cur.id ? play : null;
  const latest = useRef<string | null>(null); latest.current = playing?.project ?? null;
  const capture = (compact: boolean) => feedbackOn && playing ? <CaptureButtons icon={!compact} compact={compact} supported={canCapture} disabled={starting} version={playing.version} capture={(pic) => stage.current!.capture(pic)}
    fullscreen={() => !!stage.current?.isActive()} onShot={(sh) => { if (latest.current !== playing.project) return; if (stage.current?.isActive()) stage.current.exit(); (document.activeElement as HTMLElement | null)?.blur?.(); setShot({ ...sh, project: playing.project }); }} /> : null;
  // the current screen keeps the play window's shape: in a short, wide pane the game is as wide as the pane's height allows
  const fitW = screen.device === 'current' && screen.frame.h > 0 && screen.room.h > 0 ? Math.floor(screen.room.h * screen.frame.w / screen.frame.h) : 0;

  return (
    <section className="wb-pv" aria-label={t('Game preview', '游戏预览')}>
      <header className="wb-pv-h">
        <button type="button" className="wb-tog" onClick={onClose} title={closeLabel} aria-label={closeLabel}>
          {closeIcon === 'back'
            ? <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3.5 5.5 8l4.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
            : <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 4 8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>}
        </button>
        {games.length > 0 ? (
          <label className="wb-pv-pick" title={t('Game to preview', '要预览的游戏')}>
            <span className="clip">{cur?.title}</span>
            <svg viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
            <select value={cur?.id || ''} onChange={(e) => choose(e.target.value)} aria-label={t('Game to preview', '要预览的游戏')}>
              {games.map((p) => <option key={p.id} value={p.id}>{p.title} · v{p.preview_version}</option>)}
            </select>
          </label>
        ) : <b className="grow">{t('Preview', '预览')}</b>}
        {version != null && <span className={`wb-pv-ver${fresh === version ? ' new' : ''}`}>{fresh === version ? t('Updated to v{n}', '已更新到 v{n}', { n: version }) : `v${version}`}</span>}
        <span className="grow" />
        {cur && <button type="button" className="wb-tog" onClick={reload} disabled={starting} title={t('Reload the preview', '重新加载预览')} aria-label={t('Reload the preview', '重新加载预览')}>
          <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M16 10a6 6 0 1 1-1.8-4.3M16 4v3.5h-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
        </button>}
        {/* a new tab: leaving the Workbench here would drop the agents' connection (P-05) */}
        {cur && <a href={`/console/p/${encodeURIComponent(cur.id)}`} target="_blank" rel="noopener" className="wb-tog" title={t('Open the game in the console (new tab)', '在控制台中打开这款游戏（新标签页）')} aria-label={t('Open the game in the console (new tab)', '在控制台中打开这款游戏（新标签页）')}>
          <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M11 4h5v5M16 4l-7 7M14 12v3.5a.5.5 0 0 1-.5.5h-9a.5.5 0 0 1-.5-.5v-9a.5.5 0 0 1 .5-.5H8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
        </a>}
      </header>
      {showGame && (
        <div className="wb-pv-tools" role="toolbar" aria-label={t('Preview tools', '预览工具')}>
          <DeviceSwitch compact screen={screen} />
          <PreviewSize compact frame={screen.frame} />
          <span className="grow" />
          {capture(false)}
          {play && botState.enabled && (
            <button type="button" className={'pv-ico' + (bots ? ' on' : '')} data-testid="preview-bots" aria-pressed={bots} onClick={() => setBots(!bots)}
              title={t('Test players: bot players that connect to this preview like real players, over the real network.', '测试玩家：像真实玩家一样通过真实网络连接到这个预览的机器人玩家。')} aria-label={t('Test players', '测试玩家')}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="8" width="14" height="11" rx="3" /><path d="M12 4.5V8M9.5 13h.01M14.5 13h.01M2.5 13v2M21.5 13v2" /></svg>
              {botState.running > 0 && <b className="pv-ico-n">{botState.running}</b>}
            </button>
          )}
          {play && <>
            <i className="pv-ico-gap" aria-hidden="true" />
            <button type="button" className="pv-ico" data-testid="preview-quit" onClick={() => stage.current?.quit()} title={t('Quit game', '退出游戏')} aria-label={t('Quit game', '退出游戏')}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6.5" y="6.5" width="11" height="11" rx="2" /></svg>
            </button>
            <button type="button" className="pv-ico" data-testid="preview-fullscreen" onClick={() => stage.current?.toggle()}
              title={`${fs ? t('Exit fullscreen', '退出全屏') : t('Fullscreen', '全屏')} (Alt+Enter). ${t('Click the game to give it keyboard focus.', '点击游戏画面以获取键盘焦点。')}`} aria-label={fs ? t('Exit fullscreen', '退出全屏') : t('Fullscreen', '全屏')}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9V5.5A1.5 1.5 0 0 1 5.5 4H9M15 4h3.5A1.5 1.5 0 0 1 20 5.5V9M20 15v3.5a1.5 1.5 0 0 1-1.5 1.5H15M9 20H5.5A1.5 1.5 0 0 1 4 18.5V15" /></svg>
            </button>
          </>}
        </div>
      )}
      <div className="wb-pv-b">
        {list === null && !failed ? <p className="wb-pv-msg dim">{t('Loading your games…', '正在加载你的游戏…')}</p>
          : failed && !list ? <p className="wb-pv-msg dim">{failed}</p>
          : !games.length ? (
            <div className="wb-pv-msg">
              <b>{t('No preview yet', '还没有预览')}</b>
              <p className="dim">{t('When the agent runs deploy_preview, the game plays here, and it reloads by itself each time a new preview is deployed.', '智能体运行 deploy_preview 后，游戏会在这里运行；每次部署新的预览，它都会自动重新加载。')}</p>
            </div>
          ) : threads && threads === cur?.id ? (
            <div className="wb-pv-msg">
              <b>{t('This game plays on its project page', '这款游戏需要在项目页中试玩')}</b>
              <p className="dim">{t('It uses threads (SharedArrayBuffer), which need a page of their own. It opens in a new tab, so your agents keep working here.', '它使用多线程（SharedArrayBuffer），需要单独的页面。它会在新标签页中打开，你的智能体在这里继续工作。')}</p>
              <div><Button variant="primary" size="sm" href={`/console/p/${encodeURIComponent(threads)}`} target="_blank">{t('Open the preview in a new tab', '在新标签页中打开预览')}</Button></div>
            </div>
          ) : err ? (
            <div className="wb-pv-msg">
              <b>{t('The preview did not start', '预览没有启动')}</b>
              <p className="dim">{err}</p>
              <button type="button" className="btn btn-sm" onClick={reload}>{t('Try again', '重试')}</button>
            </div>
          ) : null}
        {/* While a capture is marked up, the editor covers the game rather than replacing it, as in the console's dialog:
            the game keeps its frame and its size. */}
        {showGame && <div className="wb-pv-fit fb-stack" ref={fit}>
          <div className="wb-pv-stage" inert={shot ? true : undefined} style={fitW ? { maxWidth: fitW } : undefined}>
              <Stage key={play ? play.project + '|' + play.version + '|' + play.session : 'none'} ctl={stage} seed={cur?.slug || 'preview'} poster={null} url={play?.url ?? null}
                starting={starting} orientation={play?.orientation ?? 'any'} viewport={screen.viewport} controls={play?.controls ?? null} bar={false}
                onQuit={() => { setPlay(null); setShot(null); }} badge={fs ? capture(true) : undefined} onActive={setFs} onCaptureHook={setCanCapture}>
                {!play && !starting && <button type="button" className="btn btn-primary" onClick={reload}>▶ {t('Play preview', '试玩预览')}</button>}
              </Stage>
          </div>
          {shot && cur && shot.project === cur.id && <div className="fb-over"><FeedbackEditor projectId={shot.project} shot={shot} onCancel={() => setShot(null)} onDone={() => setShot(null)} /></div>}
        </div>}
      </div>
      {showGame && play && (
        <div className="wb-pv-bots" hidden={!bots}>
          <TestPlayers key={cur!.id} projectId={cur!.id} embed={{ shown: bots, hide: () => setBots(false), onState: onBotState }} />
        </div>
      )}
    </section>
  );
}

// The game preview inside the Workbench: the version the agent deployed with deploy_preview, playing beside the
// conversation. It is the same preview the project page opens (POST /console/projects/:id/preview), in the same Stage,
// and it reloads by itself when the agent deploys a newer preview.
import { useEffect, useRef, useState } from 'react';
import { api, t } from '../lib';
import { Button } from '../ui';
import { Stage, withPlayLang, type Orientation } from '../player';
import { usePlayClock } from '../play-clock';

interface PvProject { id: string; title: string; slug: string; preview_version: number | null; updated_at: number }
interface Play { url: string; session: string; clock: string | null; orientation: Orientation; version: number; project: string }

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
  // the game picked here before, or else the one changed last (most likely the one the agent works on)
  const cur = games.find((p) => p.id === pick) || games[0] || null;
  const version = cur?.preview_version ?? null;

  useEffect(() => {
    if (!cur || !version) { setPlay(null); return; }
    let live = true;
    const before = seen.current[cur.id];
    if (before && before < version) { setFresh(version); setTimeout(() => setFresh((v) => (v === version ? null : v)), 4000); }
    seen.current[cur.id] = version;
    setStarting(true); setErr(''); setThreads('');
    api<{ url: string; isolated?: boolean; session: string; clock?: string; orientation?: Orientation }>(`/console/projects/${encodeURIComponent(cur.id)}/preview`, { method: 'POST' })
      .then((r) => {
        if (!live) return;
        // a game that needs threads plays only on a cross-origin isolated page; the Workbench stays as it is (reloading it
        // would drop the agents' connection), so such a game opens on its project page in a new tab instead
        if (r.isolated && !(globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated) { setPlay(null); setThreads(cur.id); return; }
        setPlay({ url: withPlayLang(r.url), session: r.session, clock: r.clock || null, orientation: r.orientation ?? 'any', version, project: cur.id });
      })
      .catch((e) => { if (live) { setPlay(null); setErr(String(e?.message || e)); } })
      .finally(() => { if (live) setStarting(false); });
    return () => { live = false; };
  }, [cur?.id, version, again]);

  usePlayClock(play?.session ?? null, play?.clock ?? null);   // a preview counts its play time like the project page's does

  const choose = (id: string) => { setPick(id); write(PICK_KEY, id); };
  const reload = () => setAgain((n) => n + 1);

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
          ) : (
            <div className="wb-pv-stage">
              <Stage key={play ? play.project + '|' + play.version + '|' + play.session : 'none'} seed={cur?.slug || 'preview'} poster={null} url={play?.url ?? null}
                starting={starting} orientation={play?.orientation ?? 'any'} onQuit={() => setPlay(null)}>
                {!play && !starting && <button type="button" className="btn btn-primary" onClick={reload}>▶ {t('Play preview', '试玩预览')}</button>}
              </Stage>
            </div>
          )}
      </div>
    </section>
  );
}

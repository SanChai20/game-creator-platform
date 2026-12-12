// Clips saved in the background (clip-ui.tsx's save dialog starts them): the upload store and the small cards that show
// their progress. Kept apart from clip-ui so the app shell can show the cards without loading the clip pages.
import { useEffect, useSyncExternalStore, type CSSProperties } from 'react';
import { ApiError, errorMessage, navigate, t, useApp } from './lib';
import { Button, Icon } from './ui';
import type { ClipTake } from './player';
import type { Clip } from './clip-ui';
import './clip-uploads.css';

const clipUrl = (id: string) => `${location.origin}/clip/${encodeURIComponent(id)}`;

/** Sends the video with upload progress (fetch has none). The recording is already encoded by the game's page, so the
 *  time a save takes is the upload itself. */
function upload(slug: string, take: ClipTake, title: string, onProgress: (f: number) => void): Promise<Clip> {
  const q = new URLSearchParams({ ms: String(Math.round(take.ms)) }); if (title.trim()) q.set('title', title.trim());
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('POST', `/api/games/${encodeURIComponent(slug)}/clips?${q}`);
    x.withCredentials = true; x.setRequestHeader('content-type', take.type);
    x.upload.onprogress = (e) => { if (e.lengthComputable && e.total) onProgress(e.loaded / e.total); };
    x.onerror = () => reject(new ApiError(t('The connection dropped. Try again.', '连接中断了，请重试。'), 0));
    x.onload = async () => {
      let j: any = {}; try { j = JSON.parse(x.responseText || '{}'); } catch { /* not JSON */ }
      if (x.status >= 200 && x.status < 300 && j.clip) resolve(j.clip as Clip);
      else reject(new ApiError(await errorMessage(j, x.status), x.status, j.code, j.hint, j.key, j.params));
    };
    x.send(take.blob);
  });
}

// Saves run in the background: Save closes the dialog at once and the upload goes on while the player keeps playing
// or moves to another page. ClipUploads (mounted once in the app) shows each one as a small card with its progress,
// then the link when it is ready. Leaving the site while one is still sending asks first.
export interface ClipUpload { key: number; slug: string; game: string; f: number; clip: Clip | null; error: string | null; retry: () => void }
let uploads: ClipUpload[] = [], nextKey = 1;
const listeners = new Set<() => void>();
const emit = () => { uploads = [...uploads]; listeners.forEach((f) => f()); };
const patch = (key: number, p: Partial<ClipUpload>) => { const u = uploads.find((x) => x.key === key); if (u) { Object.assign(u, p); emit(); } };
export const dismissClipUpload = (key: number) => { uploads = uploads.filter((x) => x.key !== key); listeners.forEach((f) => f()); };
const sending = () => uploads.some((u) => !u.clip && !u.error);
if (typeof window !== 'undefined') addEventListener('beforeunload', (e) => { if (sending()) { e.preventDefault(); e.returnValue = ''; } });

export function saveClipInBackground(slug: string, game: string, take: ClipTake, title: string) {
  const key = nextKey++;
  const run = () => {
    patch(key, { f: 0, error: null });
    upload(slug, take, title, (f) => patch(key, { f }))
      .then((clip) => { patch(key, { clip, f: 1 }); setTimeout(() => dismissClipUpload(key), 12000); })
      .catch((e) => patch(key, { error: (e as Error).message || t('The clip could not be saved.', '片段没能保存。') }));
  };
  uploads = [...uploads, { key, slug, game, f: 0, clip: null, error: null, retry: run }]; emit();
  run();
}

const subscribe = (f: () => void) => { listeners.add(f); return () => { listeners.delete(f); }; };
export const useClipUploads = () => useSyncExternalStore(subscribe, () => uploads, () => uploads);
// The game page's wide play shows its own ring for a game's saves (ClipRing); the cards then leave that game out.
let ringFor: string | null = null;
export function useClipRingFor(slug: string | null) { useEffect(() => { ringFor = slug; emit(); return () => { if (ringFor === slug) { ringFor = null; emit(); } }; }, [slug]); }

/** The clips being saved in the background, bottom left, above the dock. */
const told = new Set<number>();
export function ClipUploads() {
  const all = useClipUploads(), list = all.filter((u) => u.slug !== ringFor);
  const { toast } = useApp();
  // Say once when a save finishes, wherever the player is on the site.
  useEffect(() => { for (const u of all) if (u.clip && !told.has(u.key)) { told.add(u.key); toast(t('Your clip is saved. Its link is ready to share.', '片段已保存，链接可以分享了。')); } }, [all, toast]);
  if (!list.length) return null;
  const copy = async (c: Clip) => { try { await navigator.clipboard.writeText(clipUrl(c.id)); toast(t('Link copied.', '链接已复制。')); } catch { toast(t('Copying is blocked here. Select the text and copy it.', '此处无法复制，请选中文本后手动复制。'), true); } };
  return (
    <div className="clip-ups" role="status" aria-live="polite">
      {list.map((u) => (
        <div key={u.key} className="surface-float clip-up">
          <span className="clip-up-ic" aria-hidden="true">{u.clip ? <Icon kind="check" /> : u.error ? '!' : <Icon kind="film" />}</span>
          <div className="clip-up-body">
            <b>{u.clip ? t('Clip saved', '片段已保存') : u.error ? t('Clip not saved', '片段没有保存') : t('Saving clip · {pct}%', '正在保存片段 · {pct}%', { pct: Math.round(u.f * 100) })}</b>
            {u.clip || u.error ? <small className="hc-mute">{u.error || u.game}</small> : <span className="hc-meter"><i style={{ '--w': `${Math.max(4, Math.round(u.f * 100))}%` } as CSSProperties} /></span>}
          </div>
          {u.clip && <><Button size="sm" variant="ghost" onClick={() => void copy(u.clip!)}>{t('Copy link', '复制链接')}</Button><Button size="sm" to={`/clip/${encodeURIComponent(u.clip.id)}`} onClick={() => dismissClipUpload(u.key)}>{t('Open', '打开')}</Button></>}
          {u.error && <><Button size="sm" onClick={u.retry}>{t('Try again', '重试')}</Button><Button size="sm" variant="ghost" iconOnly aria-label={t('Dismiss', '关闭')} onClick={() => dismissClipUpload(u.key)}><Icon kind="x" /></Button></>}
        </div>
      ))}
    </div>
  );
}


/** Wide play's save ring: one round button per clip of this game being saved, its ring filling as the upload goes.
 *  Done: a tick that opens the clip. Failed: "!" that tries again (the small x beside it is not needed: it clears itself
 *  when tried again or when the page closes). */
export function ClipRings({ slug }: { slug: string }) {
  useClipRingFor(slug);
  const list = useClipUploads().filter((u) => u.slug === slug);
  return (
    <>
      {list.map((u) => {
        const pct = Math.round(u.f * 100), C = 2 * Math.PI * 15;
        const label = u.clip ? t('Clip saved. Open it', '片段已保存，点击打开') : u.error ? `${t('Clip not saved', '片段没有保存')}: ${u.error} ${t('Try again', '重试')}` : t('Saving clip · {pct}%', '正在保存片段 · {pct}%', { pct });
        const onClick = u.clip ? () => { dismissClipUpload(u.key); navigate(`/clip/${encodeURIComponent(u.clip!.id)}`); } : u.error ? u.retry : undefined;
        return (
          <Button key={u.key} iconOnly className={'clip-ring' + (u.clip ? ' done' : u.error ? ' bad' : '')} onClick={onClick} aria-label={label} title={label}>
            {u.clip ? <Icon kind="check" /> : u.error ? <b aria-hidden="true">!</b> : (
              <svg viewBox="0 0 36 36" aria-hidden="true">
                <circle cx="18" cy="18" r="15" fill="none" stroke="currentColor" strokeOpacity=".18" strokeWidth="3" />
                <circle cx="18" cy="18" r="15" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeDasharray={C} strokeDashoffset={C * (1 - Math.max(.03, u.f))} transform="rotate(-90 18 18)" style={{ transition: 'stroke-dashoffset .3s linear' }} />
                <text x="18" y="18" textAnchor="middle" dominantBaseline="central" fontSize="10" fontWeight="700" fill="currentColor">{pct}</text>
              </svg>
            )}
          </Button>
        );
      })}
    </>
  );
}

// The game's cover, uploaded from the console (PUT /api/console/projects/:id/cover): the picture of its store card, its
// game page and its coming soon page. The agent can also set it (update_project's cover); either way it is the same one.
import { useRef, useState } from 'react';
import { errorMessage, t, useApp, useData } from './lib';
import { Button } from './ui';
import { Sk, SkBtn, SkLines } from './ui/skeleton';
import './follow.css';

type CoverState = { cover: string | null; designed?: boolean; video?: string | null; spec: { width: number; height: number; max_bytes: number }; video_spec?: { max_bytes: number; max_seconds: number; min_width: number; min_height: number } };

/** The cover panel while it loads: the picture's frame, the note beside it and the button. */
export const CoverUploadSkeleton = ({ compact }: { compact?: boolean }) => (
  <div className={'cover-up' + (compact ? ' compact' : '')} aria-hidden="true">
    <Sk kind="box" className="cover-up-art" />
    <div className="stack s"><span className="dim fs-sm"><SkLines lines={3} /></span><div className="row wrap-row"><SkBtn size="sm" w={110} /></div></div>
  </div>
);

export function CoverUpload({ id, onChange, compact }: { id: string; onChange?: () => void; compact?: boolean }) {
  const { toast } = useApp(), { data, reload } = useData<CoverState>(`/console/projects/${id}/cover`);
  const input = useRef<HTMLInputElement>(null), [busy, setBusy] = useState(false), [notes, setNotes] = useState<string[]>([]);
  const upload = async (f: File) => {
    if (f.size > 2 * 1024 * 1024) { toast(t('The cover must be under 2 MB.', '封面必须小于 2 MB。'), true); return; }
    setBusy(true);
    try {
      const r = await fetch(`/api/console/projects/${encodeURIComponent(id)}/cover`, { method: 'PUT', credentials: 'same-origin', headers: { 'content-type': f.type || 'application/octet-stream' }, body: f });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error ? await errorMessage(j, r.status) : t('The upload failed. Try again.', '上传失败，请重试。'));
      setNotes(j.notes || []); await reload(); onChange?.();
      toast(t('Cover uploaded.', '封面已上传。'));
    } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); if (input.current) input.current.value = ''; }
  };
  if (!data) return <CoverUploadSkeleton compact={compact} />;
  return (
    <div className={'cover-up' + (compact ? ' compact' : '')}>
      <div className="cover-up-art">{data.cover ? <img src={data.cover} alt={t('Current cover', '当前封面')} /> : <span>{t('No cover yet', '还没有封面')}</span>}</div>
      <div className="stack s">
        <span className="dim fs-sm">{t('A png, jpg or webp under 2 MB, 16:9, ideally {w}×{h}. Keep the title and the main subject near the middle.', 'png、jpg 或 webp 格式，小于 2 MB，16:9，最好是 {w}×{h}。标题和主体尽量放在中间。', { w: data.spec.width, h: data.spec.height })}</span>
        <div className="row wrap-row">
          <Button size="sm" variant={data.cover ? undefined : 'primary'} onClick={() => input.current?.click()} disabled={busy}>{busy ? t('Uploading…', '正在上传…') : data.cover ? t('Change cover', '更换封面') : t('Upload a cover', '上传封面')}</Button>
          <input ref={input} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void upload(f); }} />
        </div>
        {notes.length > 0 && <ul className="fs-sm dim ytx-list">{notes.map((n) => <li key={n}>{n}</li>)}</ul>}
      </div>
      {!compact && data.video_spec && <CoverVideoUpload id={id} data={data} reload={reload} onChange={onChange} />}
    </div>
  );
}

/** How long a video file plays, read by the browser before it is sent (the server checks again), or null if unknown. */
function videoSeconds(f: File): Promise<number | null> {
  return new Promise((done) => {
    const v = document.createElement('video'), url = URL.createObjectURL(f);
    const end = (n: number | null) => { URL.revokeObjectURL(url); done(n); };
    v.preload = 'metadata'; v.muted = true;
    v.onloadedmetadata = () => end(Number.isFinite(v.duration) ? v.duration : null);
    v.onerror = () => end(null);
    setTimeout(() => end(null), 8000);
    v.src = url;
  });
}

/** The moving cover: a short silent MP4, WebM or GIF loop that plays over the still cover on the store. */
function CoverVideoUpload({ id, data, reload, onChange }: { id: string; data: CoverState; reload: () => Promise<unknown>; onChange?: () => void }) {
  const { toast } = useApp(), spec = data.video_spec!, mb = Math.round(spec.max_bytes / 1024 / 1024);
  const input = useRef<HTMLInputElement>(null), [busy, setBusy] = useState<'' | 'up' | 'rm'>('');
  const upload = async (f: File) => {
    if (f.size > spec.max_bytes) { toast(t('A cover video must be under {n} MB.', '封面视频必须小于 {n} MB。', { n: mb }), true); return; }
    if (!/\.gif$/i.test(f.name) && f.type !== 'image/gif') {
      const s = await videoSeconds(f);
      if (s != null && s > spec.max_seconds + 0.5) { toast(t('A cover video is at most {n} seconds long.', '封面视频最长 {n} 秒。', { n: spec.max_seconds }), true); return; }
    }
    setBusy('up');
    try {
      const r = await fetch(`/api/console/projects/${encodeURIComponent(id)}/cover-video`, { method: 'PUT', credentials: 'same-origin', headers: { 'content-type': f.type || 'application/octet-stream' }, body: f });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error ? await errorMessage(j, r.status) : t('The upload failed. Try again.', '上传失败，请重试。'));
      await reload(); onChange?.();
      toast(t('Cover video uploaded.', '封面视频已上传。'));
    } catch (e) { toast((e as Error).message, true); } finally { setBusy(''); if (input.current) input.current.value = ''; }
  };
  const remove = async () => {
    setBusy('rm');
    try {
      const r = await fetch(`/api/console/projects/${encodeURIComponent(id)}/cover-video`, { method: 'DELETE', credentials: 'same-origin' });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error ? await errorMessage(j, r.status) : t('Something went wrong. Try again.', '出了点问题，请重试。'));
      await reload(); onChange?.();
      toast(t('Cover video removed. The cover image stays.', '封面视频已移除，封面图片保留。'));
    } catch (e) { toast((e as Error).message, true); } finally { setBusy(''); }
  };
  const v = data.video, gif = !!v && /\.gif(\?|$)/i.test(v);
  return (
    <>
      <div className="cover-up-art">
        {v ? (gif ? <img src={v} alt={t('Current cover video', '当前封面视频')} /> : <video src={v} poster={data.cover || undefined} muted loop playsInline autoPlay controls aria-label={t('Current cover video', '当前封面视频')} />)
          : <span>{t('No cover video', '没有封面视频')}</span>}
      </div>
      <div className="stack s">
        <b className="fs-sm">{t('Cover video (optional)', '封面视频（可选）')}</b>
        <span className="dim fs-sm">{t('An MP4 or WebM video or an animated GIF, 16:9, up to {s} seconds and under {n} MB. It plays silently on a loop over the cover on the home page and the game page, and on store cards under the pointer. The cover image shows first while it loads, and for players who turn on reduced motion or data saving.', 'MP4 或 WebM 视频，或动态 GIF，16:9，最长 {s} 秒，小于 {n} MB。它会在首页和游戏页的封面上静音循环播放，鼠标移到商店卡片上时也会播放。视频加载完成前先显示封面图片；开启了减少动态效果或省流量的玩家只会看到封面图片。', { s: spec.max_seconds, n: mb })}</span>
        <span className="dim fs-sm">{t('Every cover video is reviewed before it goes up. Sexual content and gambling are not allowed.', '每个封面视频上线前都会经过审核。不允许色情内容和赌博内容。')}</span>
        <div className="row wrap-row">
          <Button size="sm" onClick={() => input.current?.click()} disabled={!!busy || !data.designed}>
            {busy === 'up' ? t('Checking the video…', '正在检查视频…') : v ? t('Change video', '更换视频') : t('Upload a video or GIF', '上传视频或 GIF')}
          </Button>
          {v && <Button size="sm" variant="ghost" onClick={() => void remove()} disabled={!!busy}>{busy === 'rm' ? t('Removing…', '正在移除…') : t('Remove video', '移除视频')}</Button>}
          <input ref={input} type="file" accept="video/mp4,video/webm,image/gif,.mp4,.webm,.gif" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void upload(f); }} />
        </div>
        {!data.designed && <span className="dim fs-sm">{t('Upload a cover image first: it shows while the video loads.', '请先上传封面图片：视频加载时会先显示它。')}</span>}
      </div>
    </>
  );
}

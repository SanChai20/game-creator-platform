// Clips (src/clips.js): short recordings players make while playing, /clip/<id>, /clips, and game page clips rail.
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ago, api, ApiError, errorMessage, Fail, Link, loginUrl, navigate, num, t, useAct, useApp, useData } from './lib';
import { Badge, Button, EmptyState, Icon, Input, Modal, Notice, Select, keyStyle } from './ui';
import { SectionHead } from './store';
import type { ClipTake } from './player';
import './follow.css';
import { Sk, SkBtn, Skeleton, SkT } from './ui/skeleton';

export interface Clip {
  id: string; title: string | null; ms: number; type: string; bytes: number; views: number; created_at: number; video: string;
  by: { id: string; name: string }; game: { id: string; slug: string; title: string };
  hidden: boolean; hidden_by: string | null; mine: boolean; can_hide: boolean; can_delete: boolean;
}
const secs = (ms: number) => {
  const s = Math.max(1, Math.round(ms / 1000));
  return `0:${String(s).padStart(2, '0')}`;
};
const clipUrl = (id: string) => `${location.origin}/clip/${encodeURIComponent(id)}`;

async function upload(slug: string, take: ClipTake, title: string): Promise<Clip> {
  const q = new URLSearchParams({ ms: String(Math.round(take.ms)) }); if (title.trim()) q.set('title', title.trim());
  const r = await fetch(`/api/games/${encodeURIComponent(slug)}/clips?${q}`, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': take.type }, body: take.blob });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiError(await errorMessage(j, r.status), r.status, j.code, j.hint, j.key, j.params);
  return j.clip as Clip;
}

/** After Record clip: watch the recording, name it and save it (or throw it away). */
export function ClipSaveDialog({ slug, take, onClose }: { slug: string; take: ClipTake; onClose: () => void }) {
  const { user } = useApp(), { busy, act } = useAct(), [title, setTitle] = useState(''), [saved, setSaved] = useState<Clip | null>(null);
  const src = useMemo(() => URL.createObjectURL(take.blob), [take.blob]);
  useEffect(() => () => URL.revokeObjectURL(src), [src]);
  const save = () => act('save', async () => { setSaved(await upload(slug, take, title)); });
  const guest = !user;
  return (
    <Modal onClose={onClose} title={saved ? t('Your clip is saved', '片段已保存') : t('Your clip', '你的片段')}
      footer={saved ? <Button variant="ink" onClick={onClose}>{t('Done', '完成')}</Button> : (
        <>
          <Button variant="ghost" onClick={onClose}>{t('Discard', '丢弃')}</Button>
          {!guest && <Button variant="ink" onClick={() => void save()} disabled={busy === 'save'}>{busy === 'save' ? t('Saving…', '保存中…') : t('Save clip', '保存片段')}</Button>}
        </>
      )}
    >
      <div className="hc-col" style={{ gap: 14 }}>
        <video className="clip-video" style={{ width: '100%', borderRadius: 'var(--r-lg)', background: '#000' }} src={src} controls playsInline muted autoPlay loop />
        {saved ? <ClipShare clip={saved} /> : guest ? (
          <p className="hc-small">{t('Sign in to save and share clips.', '登录后即可保存和分享片段。')} <Link className="hc-link" to={loginUrl(location.pathname)}>{t('Sign in', '登录')}</Link></p>
        ) : (
          <>
            <Input value={title} maxLength={80} onChange={(e) => setTitle(e.target.value)} placeholder={t('Name it (optional)', '起个名字（可选）')} aria-label={t('Clip name', '片段名称')} />
            <p className="hc-small">{t('{s} · {mb} MB. Anyone with the link can watch it, and it shows on the game\'s page.', '{s} · {mb} MB。拿到链接的人都能观看，它也会显示在游戏页面上。', { s: secs(take.ms), mb: (take.blob.size / 1048576).toFixed(1) })}</p>
          </>
        )}
      </div>
    </Modal>
  );
}

function ClipShare({ clip }: { clip: Clip }) {
  const { toast } = useApp(), url = clipUrl(clip.id);
  const native = typeof navigator !== 'undefined' && typeof navigator.share === 'function';
  const copy = async () => { try { await navigator.clipboard.writeText(url); toast(t('Link copied.', '链接已复制。')); } catch { toast(t('Copying is blocked here. Select the text and copy it.', '此处无法复制，请选中文本后手动复制。'), true); } };
  return (
    <div className="hc-row wrap">
      {native && <Button variant="ink" onClick={() => void navigator.share({ title: clip.title || clip.game.title, url }).catch(() => undefined)}><Icon kind="share" />{t('Share…', '分享…')}</Button>}
      <Button onClick={() => void copy()}><Icon kind="copy" />{t('Copy link', '复制链接')}</Button>
      <Link className="hc-link hc-small" to={`/clip/${encodeURIComponent(clip.id)}`}>{t('Open clip page', '打开片段页面')}</Link>
    </div>
  );
}

function ClipTile({ c, showGame = false }: { c: Clip; showGame?: boolean }) {
  return (
    <Link className="pl-clip" to={`/clip/${encodeURIComponent(c.id)}`} style={keyStyle(c.game.slug)}>
      <video src={c.video + '#t=0.5'} preload="metadata" muted playsInline aria-hidden="true" tabIndex={-1} />
      <span className="len">{secs(c.ms)}</span>
      <b className="clip">{c.title || (showGame ? c.game.title : t('Clip by {name}', '{name} 的片段', { name: c.by.name }))}</b>
      <small className="clip">{showGame ? `${c.game.title} · ` : `${c.by.name} · `}{ago(c.created_at)}{c.hidden ? ` · ${t('Hidden', '已隐藏')}` : ''}</small>
    </Link>
  );
}

/** The game page's clips section. */
export function ClipsSection({ slug, owner, off: isOff, settings }: { slug: string; owner: boolean; off: boolean; settings?: string }) {
  const { data } = useData<{ clips: Clip[]; open: boolean }>(`/games/${encodeURIComponent(slug)}/clips`);
  if (!data || (!data.clips.length && !owner)) return null;
  return (
    <section className="pl-sec" id="clips">
      <SectionHead
        title={t('Clips', '精彩片段')}
        note={owner ? (isOff ? t('Players cannot record this game. Clips already saved stay until you hide them.', '玩家无法录制这款游戏。已保存的片段会保留，直到你隐藏它们。') : t('Players record up to 30 seconds while playing (Record clip under the game) and share the link.', '玩家在游玩时最多可录制 30 秒（游戏下方的“录制片段”），并分享链接。')) : t('Moments players recorded and shared.', '玩家录制并分享的精彩时刻。')}
        extra={settings ? <Button to={settings} size="sm">{t('Switch it on or off in the console', '在控制台中开启或关闭')}</Button> : undefined}
      />
      {data.clips.length ? <div className="pl-clips">{data.clips.map((c) => <ClipTile key={c.id} c={c} />)}</div> : <p className="hc-mute">{t('No clips yet.', '还没有片段。')}</p>}
    </section>
  );
}

const REASONS: [string, () => string][] = [['spam', () => t('Spam', '垃圾信息')], ['harassment', () => t('Harassment', '骚扰')], ['hate', () => t('Hate', '仇恨言论')], ['sexual', () => t('Sexual content', '色情内容')], ['other', () => t('Something else', '其他')]];

/** /clip/<id>: one clip in Key Colour .pl-watch layout. */
export function ClipPage({ id }: { id: string }) {
  const { user } = useApp(), { busy, act } = useAct(), [reason, setReason] = useState<string | null>(null);
  const [portrait, setPortrait] = useState(false);
  const { data, error, reload } = useData<{ clip: Clip }>(`/clips/${encodeURIComponent(id)}`);
  if (error) return <div className="pl-hero"><Fail error={error} /></div>;
  if (!data) return <ClipSkeleton />;
  const c = data.clip;
  const ks = keyStyle(c.game.slug);
  const remove = () => act('del', async () => { await api(`/clips/${encodeURIComponent(c.id)}`, { method: 'DELETE' }); navigate(c.mine ? '/clips' : `/g/${encodeURIComponent(c.game.slug)}`); }, t('The clip is deleted.', '片段已删除。'));
  const hide = () => act('hide', async () => { await api(`/clips/${encodeURIComponent(c.id)}/hidden`, { method: 'PUT', body: { hidden: !c.hidden } }); await reload(); });
  const report = () => reason && act('rep', async () => { await api(`/clips/${encodeURIComponent(c.id)}/report`, { body: { reason } }); setReason(null); }, t('Thanks. We will take a look.', '谢谢，我们会查看。'));

  return (
    <div className="hc-col" style={{ gap: 'var(--section-gap)' }}>
      {c.hidden && (
        <Notice tone="warn" title={t('Hidden', '已隐藏')}>
          {c.hidden_by === 'reports' ? t('Players reported this clip, so only you and moderators see it for now.', '玩家举报了这个片段，所以目前只有你和管理员能看到。') : t('This clip is hidden from players.', '这个片段对玩家隐藏。')}
        </Notice>
      )}

      <section className={'pl-watch' + (portrait ? ' is-portrait' : '')}>
        <div className="vid" style={ks}>
          <video src={c.video} controls playsInline autoPlay muted loop onLoadedMetadata={(e) => {
            const video = e.currentTarget;
            setPortrait(video.videoHeight > video.videoWidth);
          }} />
        </div>

        <div className="hc-col" style={{ gap: 22 }}>
          <h1 className="hc-display" style={{ fontSize: 'var(--fs-4xl)' }}>
            {c.title || t('Clip of {game}', '{game} 的片段', { game: c.game.title })}
          </h1>

          <div className="hc-row">
            <span className="hc-avatar" style={keyStyle(c.by.id)} aria-hidden="true">{(c.by.name || '?').slice(0, 1).toUpperCase()}</span>
            <span>
              <b>{c.by.name}</b>
              <br />
              <small className="hc-mute">{ago(c.created_at)} · {c.views === 1 ? t('1 view', '1 次观看') : t('{n} views', '{n} 次观看', { n: num(c.views) })}</small>
            </span>
          </div>

          <ClipShare clip={c} />

          <Link className="pl-lrow" to={`/g/${encodeURIComponent(c.game.slug)}`} style={ks}>
            <span className="hc-thumb" style={{ ...ks, display: 'grid', placeItems: 'center', color: 'var(--on-key)' }}>
              <Icon kind="play" />
            </span>
            <div style={{ minWidth: 0 }}>
              <b>{c.game.title}</b>
              <small>{t('Play {game}', '玩 {game}', { game: c.game.title })}</small>
            </div>
            <span className="hc-btn hc-btn--sm hc-btn--key" style={ks}>{t('Play', '玩')}</span>
          </Link>

          <div className="hc-row wrap">
            {c.can_hide && <Button size="sm" variant="ghost" onClick={() => void hide()} disabled={busy === 'hide'}>{c.hidden ? t('Show it again', '重新显示') : t('Hide from the game page', '从游戏页面隐藏')}</Button>}
            {c.can_delete && <Button size="sm" variant="danger" onClick={() => void remove()} disabled={busy === 'del'}>{t('Delete clip', '删除片段')}</Button>}
            {user && !c.mine && (reason === null ? (
              <Button size="sm" variant="ghost" onClick={() => setReason('spam')}><Icon kind="flag" />{t('Report', '举报')}</Button>
            ) : (
              <div className="hc-row wrap">
                <Select value={reason} onChange={(e) => setReason(e.target.value)} aria-label={t('Reason', '原因')}>{REASONS.map(([k, l]) => <option key={k} value={k}>{l()}</option>)}</Select>
                <Button size="sm" variant="ink" onClick={() => void report()} disabled={busy === 'rep'}>{t('Send report', '提交举报')}</Button>
                <Button size="sm" variant="ghost" onClick={() => setReason(null)}>{t('Cancel', '取消')}</Button>
              </div>
            ))}
          </div>
        </div>
      </section>
    </div>
  );
}

/** /clips: the clips you saved. */
export function MyClipsPage() {
  const { user } = useApp(), { data, error } = useData<{ clips: Clip[]; max: number }>(user ? '/me/clips' : null);
  if (!user) { navigate(loginUrl('/clips'), true); return null; }
  return (
    <div className="hc-col" style={{ gap: 'var(--section-gap)' }}>
      <ClipsHero summary={data ? t('{n} of {max} clips. Record one with Record clip while you play.', '已保存 {n}/{max} 个片段。游玩时点“录制片段”即可录制。', { n: data.clips.length, max: data.max }) : error ? undefined : <ClipsSummarySkeleton />} />
      {error && <Fail error={error} />}
      {!data && !error && <Skeleton><ClipGridSkeleton /></Skeleton>}
      {data && (data.clips.length ? (
        <div className="pl-clips">{data.clips.map((c) => <ClipTile key={c.id} c={c} showGame />)}</div>
      ) : (
        <EmptyState icon={<Icon kind="film" />} title={t('No clips yet', '还没有片段')}>
          {t('While you play a game, press Record clip under it (or in its menu) to save up to 30 seconds and share the link.', '游玩时点游戏下方（或菜单里）的“录制片段”，即可保存最长 30 秒并分享链接。')}
        </EmptyState>
      ))}
    </div>
  );
}

function ClipsHero({ summary }: { summary?: ReactNode }) {
  return <section className="pl-hero pl-clips-hero"><h1 className="hc-display">{t('Your clips', '我的片段')}</h1><p>{summary}</p></section>;
}

const ClipsSummarySkeleton = () => (
  <><SkT w="min(360px, 100%)" /><span className="pl-secondary-sk-line"><br /><SkT w={135} /></span></>
);

const ClipGridSkeleton = () => (
  <div className="pl-clips">
    {[0, 1, 2, 3].map((i) => <div key={i} className="pl-clip"><Sk kind="tag" className="len" w={54} /><b><SkT w="70%" /></b><small><SkT w="54%" /></small></div>)}
  </div>
);

export const ClipsSkeleton = () => (
  <Skeleton className="hc-col" style={{ gap: 'var(--section-gap)' }}>
    <ClipsHero summary={<ClipsSummarySkeleton />} />
    <ClipGridSkeleton />
  </Skeleton>
);

export const ClipSkeleton = () => (
  <Skeleton className="pl-watch">
    <div className="vid"><Sk kind="art" className="sk-clip" /></div>
    <div className="hc-col" style={{ gap: 22 }}>
      <h1 className="hc-display" style={{ fontSize: 'var(--fs-4xl)' }}><SkT w="70%" /></h1>
      <div className="hc-row"><span className="hc-avatar sk" /><span><b><SkT w={108} /></b><br /><small className="hc-mute"><SkT w={132} /></small></span></div>
      <div className="hc-row wrap"><SkBtn w={140} /><span className="hc-small"><SkT w={92} /></span></div>
      <div className="pl-lrow"><Sk kind="art" className="hc-thumb" /><div><b><SkT w="75%" /></b><small><SkT w="54%" /></small></div><SkBtn w={80} size="sm" className="hc-btn" /></div>
    </div>
  </Skeleton>
);

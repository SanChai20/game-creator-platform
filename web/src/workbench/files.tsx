// Opening the files an agent names, wherever the agent runs.
//
// An agent may work on another computer than the one the creator is looking from: a picture it made
// ("docs/art/07-battle-frame.png") is in its folder there, out of reach here. A path in what the agent writes (`code`, a
// Markdown link, a tool's file chips, a diff's header, a member's deliverable) opens in a viewer on this page, and the
// agent's bridge reads the file from its folder (acp-bridge/files.mjs, bridge 2.2.0): pictures and sounds as they are,
// text and code as text, a folder as a list to walk through. Only what is inside the agent's folder can be read.
import { createContext, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { t } from '../lib';
import { Modal, Segmented } from '../ui';
import { Markdown } from './render';
import { placeOf, readFile, useFeature, type BridgeState, type FolderFile } from './store';
import { IMG, imagesIn } from './paths';

/** The bridge whose folder the paths on this part of the page belong to: none while the Files plugin is off in its
 *  folder (plugins stage 6), so paths there are plain text and no picture is read. */
const FolderCtx = createContext<BridgeState | null>(null);
export function FolderScope({ b, children }: { b: BridgeState; children: ReactNode }) {
  const on = useFeature(placeOf(b), 'files');
  return <FolderCtx.Provider value={on ? b : null}>{children}</FolderCtx.Provider>;
}

// ----- pictures an agent names show under its message -------------------------------------------------------------
/** What this page read already, by bridge and path: a picture shown twice is read once. The viewer reads afresh. */
const cache = new Map<string, Promise<FolderFile>>();
const cached = (b: string, path: string) => {
  const k = b + '|' + path;
  let p = cache.get(k);
  if (!p) { p = readFile(b, path); cache.set(k, p); p.catch(() => cache.delete(k)); if (cache.size > 60) cache.delete(cache.keys().next().value!); }
  return p;
};

/** Small pictures of the images a message names, read from the agent's folder once they scroll into view. */
export function ImageThumbs({ text }: { text: string }) {
  const b = useContext(FolderCtx);
  const paths = useMemo(() => imagesIn(text), [text]);
  if (!b || !paths.length || older(b.info.version, '2.2.0')) return null;
  return <div className="wb-thumbs">{paths.map((p) => <Thumb key={p} b={b} path={p} />)}</div>;
}
function Thumb({ b, path }: { b: BridgeState; path: string }) {
  const box = useRef<HTMLButtonElement>(null);
  const [url, setUrl] = useState(''), [gone, setGone] = useState(false), [seen, setSeen] = useState(false);
  useEffect(() => {
    const el = box.current;
    if (!el || typeof IntersectionObserver === 'undefined') { setSeen(true); return; }
    const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) { setSeen(true); io.disconnect(); } }, { rootMargin: '200px' });
    io.observe(el);
    return () => io.disconnect();
  }, []);
  useEffect(() => {
    if (!seen) return;
    let live = true;
    cached(b.info.id, path).then((f) => { if (live) f.kind === 'image' ? setUrl(`data:${f.mime};base64,${f.data}`) : setGone(true); }, () => live && setGone(true));
    return () => { live = false; };
  }, [seen, b.info.id, path]);
  if (gone) return null;
  const name = path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path;
  return (
    <button type="button" ref={box} className="wb-thumb" onClick={() => openFile(b, path)} title={t('Open {name}', '打开 {name}', { name: path })}>
      {url ? <img src={url} alt={name} /> : <span className="wb-thumb-wait"><span className="wb-spin s" aria-hidden="true" /></span>}
      <span className="wb-thumb-n mono clip">{name}</span>
    </button>
  );
}

// ----- the viewer: one at a time, opened from anywhere on the page ----------------------------------------------------
type Open = { b: BridgeState; path: string; n: number } | null;
let opened: Open = null, n = 0;
const subs = new Set<() => void>();
const setOpened = (o: Open) => { opened = o; subs.forEach((f) => f()); };
export function openFile(b: BridgeState, path: string) { setOpened({ b, path, n: ++n }); }

/** A path in an agent's text: a button that opens it, where the page knows the folder; plain code elsewhere. */
export function FileCode({ text, path }: { text: string; path: string }) {
  const b = useContext(FolderCtx);
  if (!b) return <code>{text}</code>;
  return <button type="button" className={`wb-file${IMG.test(path) ? ' img' : ''}`} onClick={() => openFile(b, path)} title={t('Open {name}', '打开 {name}', { name: path })}><code>{text}</code></button>;
}
/** Any other thing that names a file (a chip, a diff's header, a deliverable's name): opens it when clicked. */
export function FileOpen({ path, className, children, title }: { path: string; className?: string; children: ReactNode; title?: string }) {
  const b = useContext(FolderCtx);
  if (!b || !path) return <span className={className} title={title}>{children}</span>;
  return <button type="button" className={`wb-file-open ${className || ''}`} onClick={() => openFile(b, path)} title={title || t('Open {name}', '打开 {name}', { name: path })}>{children}</button>;
}

const older = (v: string | undefined, than: string) => { const a = String(v || '0').split('.').map(Number), b = than.split('.').map(Number); for (let i = 0; i < 3; i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) < (b[i] || 0); return false; };
const size = (n: number) => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB` : `${(n / 1048576).toFixed(1)} MB`;
const WHY: Record<string, () => string> = {
  missing: () => t('There is no such file in the agent\'s folder.', '智能体的文件夹里没有这个文件。'),
  outside: () => t('Only files in the agent\'s folder can be opened here.', '这里只能打开智能体文件夹里的文件。'),
  too_big: () => t('This file is too large to preview (more than 8 MB).', '文件太大，无法预览（超过 8 MB）。'),
  gone: () => t('The agent\'s folder is not there any more.', '智能体的文件夹已不存在。'),
  off: () => t('The Files plugin is off in this folder.', '这个文件夹关闭了文件插件。'),
};

/** The viewer, mounted once by the workbench page. */
export function FileViewerHost() {
  const o = useSyncExternalStore((f) => { subs.add(f); return () => { subs.delete(f); }; }, () => opened);
  if (!o) return null;
  return <FileViewer key={o.n} b={o.b} start={o.path} onClose={() => setOpened(null)} />;
}

type Got = { file: FolderFile } | { error: string } | null;
function FileViewer({ b, start, onClose }: { b: BridgeState; start: string; onClose: () => void }) {
  const [path, setPath] = useState(start.replace(/(?::\d+){1,2}$|#L\d+(?:-L?\d+)?$/, ''));
  const [got, setGot] = useState<Got>(null);
  const [source, setSource] = useState(false);
  const old = older(b.info.version, '2.2.0');
  useEffect(() => {
    if (old) return;
    let live = true;
    setGot(null); setSource(false);
    readFile(b.info.id, path).then((file) => { cache.set(b.info.id + '|' + path, Promise.resolve(file)); if (live) setGot({ file }); }, (e: Error & { code?: string }) => live && setGot({ error: WHY[e.code || '']?.() || e.message }));
    return () => { live = false; };
  }, [b.info.id, path, old]);
  const file = got && 'file' in got ? got.file : null;
  const url = useMemo(() => (file && (file.kind === 'image' || file.kind === 'audio') ? `data:${file.mime};base64,${file.data}` : ''), [file]);
  const dl = useMemo(() => (file?.kind === 'text' ? URL.createObjectURL(new Blob([file.text], { type: 'text/plain;charset=utf-8' })) : ''), [file]);
  useEffect(() => () => { if (dl) URL.revokeObjectURL(dl); }, [dl]);

  // where the file is, from the folder down: each part opens that folder
  const shown = file ? file.path : path.replace(/\\/g, '/').replace(/^\.\//, '');
  const parts = file ? (file.path ? file.path.split('/') : []) : [];
  const folder = (b.info.cwd || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || t('Folder', '文件夹');
  const md = file?.kind === 'text' && /\.(md|markdown)$/i.test(file.name);
  return (
    <Modal wide onClose={onClose}>
      <div className="wb-viewer">
        <div className="wb-viewer-h">
          <nav className="wb-crumbs grow" aria-label={t('Where the file is', '文件位置')}>
            <button type="button" onClick={() => setPath('')} title={b.info.cwd}>{folder}</button>
            {file ? parts.map((p, i) => <span key={i}><i aria-hidden="true">/</i>{i < parts.length - 1 ? <button type="button" onClick={() => setPath(parts.slice(0, i + 1).join('/'))}>{p}</button> : <b>{p}</b>}</span>)
              : shown && <span><i aria-hidden="true">/</i><b>{shown}</b></span>}
          </nav>
          {file && file.kind !== 'dir' && <span className="dim wb-viewer-meta">{size(file.size)}</span>}
          {md && <div className="wb-viewer-seg"><Segmented options={[['view', t('Preview', '预览')], ['source', t('Source', '源码')]]} value={source ? 'source' : 'view'} onChange={(v) => setSource(v === 'source')} label={t('Show as', '显示方式')} /></div>}
          {(url || dl) && file && <a className="wb-viewer-act" href={url || dl} download={file.name} title={t('Download', '下载')} aria-label={t('Download', '下载')}><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.5v8M4.5 7 8 10.5 11.5 7M3 13.5h10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg></a>}
          <button type="button" className="wb-viewer-act" onClick={onClose} title={t('Close', '关闭')} aria-label={t('Close', '关闭')}><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 4 8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg></button>
        </div>
        <div className="wb-viewer-b">
          {old ? <p className="wb-viewer-note">{t('Opening files needs a newer bridge on {host}. Run the start command in the folder again to update it.', '打开文件需要 {host} 上更新的桥接程序。请在该文件夹里重新运行启动命令来更新。', { host: b.info.host || t('that computer', '那台电脑') })}</p>
            : !got ? <div className="wb-viewer-wait"><span className="wb-spin" aria-hidden="true" /><span className="dim">{t('Reading from {host}…', '正在从 {host} 读取…', { host: b.info.host || t('that computer', '那台电脑') })}</span></div>
            : 'error' in got ? <p className="wb-viewer-note">{got.error}</p>
            : <Body file={got.file} url={url} md={!!md && !source} open={(p) => setPath(p)} />}
        </div>
      </div>
    </Modal>
  );
}

function Body({ file, url, md, open }: { file: FolderFile; url: string; md: boolean; open: (path: string) => void }) {
  const [full, setFull] = useState(false), [dim, setDim] = useState('');
  switch (file.kind) {
    case 'image': return (
      <div className={`wb-viewer-img${full ? ' full' : ''}`}>
        <img src={url} alt={file.name} onClick={() => setFull(!full)} onLoad={(e) => setDim(`${e.currentTarget.naturalWidth} × ${e.currentTarget.naturalHeight}`)} title={full ? t('Fit to the window', '适应窗口') : t('Actual size', '实际大小')} />
        {dim && <span className="wb-viewer-dim">{dim}</span>}
      </div>
    );
    case 'audio': return <div className="wb-viewer-audio"><audio controls src={url} /></div>;
    case 'text': return (
      <>
        {md ? <div className="wb-viewer-md"><Markdown text={file.text} /></div>
          : <pre className="wb-viewer-code"><code>{file.text.split('\n').map((l, i) => <span key={i}><i aria-hidden="true">{i + 1}</i>{l || ' '}{'\n'}</span>)}</code></pre>}
        {file.truncated && <p className="wb-viewer-note">{t('Only the start of this file is shown ({size} of {total}).', '只显示了文件的开头（{size} / {total}）。', { size: size(file.text.length), total: size(file.size) })}</p>}
      </>
    );
    case 'binary': return <p className="wb-viewer-note">{t('This kind of file cannot be previewed here.', '这种文件无法在这里预览。')}</p>;
    case 'dir': return (
      <>
        {file.entries.length ? <ul className="wb-viewer-dir">{file.entries.map((e) => (
          <li key={e.name}><button type="button" onClick={() => open(file.path ? `${file.path}/${e.name}` : e.name)}>
            <span className={`wb-viewer-k${e.dir ? ' dir' : ''}`} aria-hidden="true">{e.dir ? <svg viewBox="0 0 16 16"><path d="M2 4.5c0-.6.4-1 1-1h3l1.5 1.5H13c.6 0 1 .4 1 1V12c0 .6-.4 1-1 1H3c-.6 0-1-.4-1-1z" fill="currentColor" /></svg> : (e.name.match(/\.([^.]+)$/)?.[1] || '•').slice(0, 4)}</span>
            <span className="clip grow">{e.name}</span>
            {!e.dir && <span className="dim">{size(e.size)}</span>}
          </button></li>
        ))}</ul> : <p className="wb-viewer-note">{t('This folder is empty.', '这个文件夹是空的。')}</p>}
        {file.more > 0 && <p className="wb-viewer-note">{t('{n} more not listed.', '还有 {n} 项未列出。', { n: file.more })}</p>}
      </>
    );
  }
}

// Upload build: the console's way to publish an engine's web export without an agent. The creator picks the export
// folder (or its zip); a lazy Web Worker running archive-guard Wasm streams it in <= 256 KB slices (Pass 1: inspect,
// SHA-256, non-web preflight; Pass 2: slice stored / stream-inflate deflated entries in plan.upload only), and syncs it
// through the same plan / PUT / commit API the MCP tools and the CLI use (src/upload-sync.ts). Then it deploys a
// preview (src/console-deploy.ts), which is checked and verified like any other.
import { useRef, useState } from 'react';
import { api, bytes, errorMessage, Link, t, useApp } from './lib';
import { Button, Notice } from './ui';
import { SkBtn } from './ui/skeleton';
import { ZIP_MAX_BYTES, byPlanPath, rootFiles } from './upload-files';
import type { FolderHashOutput, WorkerPayload, WorkerRequest, WorkerResponse, ZipEntryCompactMeta } from './upload-worker';

type Issue = { file: string | null; message: string; hint: string | null };
type Deployed = { deployed: boolean; version?: number; files?: number; engine?: { id?: string; name?: string; adapter: boolean; isolation: string | null } | null; errors?: Issue[]; warnings?: Issue[] };
type PlanResponse = { upload: string[]; skip: string[]; delete: string[]; rejected: { path: string; reason: string }[]; bytes_to_upload: number; max_concurrency: number };
type CommitResponse = { complete: boolean; missing: string[]; differs: string[] };

const METHOD_STORE = 0;

const unreachable = () => t('Could not reach the upload server. Check your connection, then try again.', '无法连接上传服务器。请检查网络连接后重试。');
const tooLarge = () => new Error(t('This zip is too large to open in the browser. Unzip it and choose the folder instead, or use the hearthcade command line.', '这个 zip 太大，无法在浏览器中打开。请解压后选择文件夹，或使用 hearthcade 命令行工具。'));
const noIndex = () => new Error(t('No index.html in it. Pick the folder the engine exported (the one with index.html), or its zip.', '里面没有 index.html。请选择引擎导出的文件夹（含 index.html 的那个）或它的 zip。'));

interface UploadWorkerSession {
  inspectZip(file: File, maxBytes: number, onProgress?: (done: number, total: number) => void): Promise<{ root: string; entries: ZipEntryCompactMeta[] }>;
  hashFolder(files: { path: string; size: number; file: File }[], onProgress?: (done: number, total: number) => void): Promise<FolderHashOutput[]>;
  extractEntry(file: File, entry: ZipEntryCompactMeta): Promise<Blob>;
  close(): void;
}

function createWorkerClient(): UploadWorkerSession | null {
  if (typeof Worker === 'undefined') return null;
  let w: Worker;
  try {
    w = new Worker(new URL('./upload-worker.ts', import.meta.url), { type: 'module' });
  } catch {
    return null;
  }
  let nextId = 1;
  let closed = false;
  const pending = new Map<number, {
    resolve: (value: unknown) => void;
    reject: (err: Error) => void;
    onProgress?: (done: number, total: number) => void;
  }>();

  const failAll = (err: Error) => {
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  };

  w.onmessage = (ev: MessageEvent<WorkerResponse>) => {
    const msg = ev.data;
    const entry = pending.get(msg.id);
    if (!entry) return;
    if (msg.type === 'progress') {
      entry.onProgress?.(msg.done, msg.total);
      return;
    }
    pending.delete(msg.id);
    if (msg.type === 'result') entry.resolve(msg.data);
    else entry.reject(new Error(msg.message));
  };
  w.onerror = (ev) => {
    const err = new Error(ev.message || t('Upload worker failed to initialize.', '上传工作线程初始化失败。'));
    failAll(err);
  };
  w.onmessageerror = () => {
    failAll(new Error(t('Upload worker received an unreadable response.', '上传工作线程返回了无法读取的数据。')));
  };

  const call = <T,>(
    payload: WorkerPayload,
    onProgress?: (done: number, total: number) => void,
  ): Promise<T> => {
    if (closed) return Promise.reject(new Error('Upload session closed'));
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject, onProgress });
      w.postMessage({ id, ...payload } as WorkerRequest);
    });
  };

  return {
    inspectZip: (file, maxBytes, onProgress) => call({ op: 'inspectZip', file, maxBytes }, onProgress),
    hashFolder: (files, onProgress) => call({ op: 'hashFolder', files, maxHashBytes: ZIP_MAX_BYTES }, onProgress),
    extractEntry: (file, entry) => call({ op: 'extractEntry', file, entry }),
    close: () => {
      if (closed) return;
      closed = true;
      failAll(new Error('Upload session closed'));
      w.terminate();
    },
  };
}

async function openUploadSession(): Promise<UploadWorkerSession> {
  const workerClient = createWorkerClient();
  if (workerClient) return workerClient;
  // Graceful fallback when Web Workers are unavailable (e.g. restricted environments or headless harnesses):
  // still dynamically imported only on upload start, keeping initial FCP/TTI bundle delta at 0 bytes.
  const mod = await import('./upload-worker');
  const wasm = await mod.loadArchiveGuardWasm();
  return {
    inspectZip: (file, maxBytes, onProgress) => mod.inspectAndHashZip(wasm, file, { maxBytes, onProgress }),
    hashFolder: (files, onProgress) => mod.hashFolderFiles(wasm, files, { maxHashBytes: ZIP_MAX_BYTES, onProgress }),
    extractEntry: (file, entry) => mod.materializeZipEntryBlob(wasm, file, entry),
    close: () => {},
  };
}

const mapWorkerError = (e: unknown): Error => {
  const msg = e instanceof Error ? e.message : String(e);
  if (msg === 'too_large') return tooLarge();
  if (msg === 'NO_INDEX_HTML') return noIndex();
  return e instanceof Error ? e : new Error(msg);
};

const UPLOAD_INTRO = () => t('Export the game to Web / HTML5 / WebGL in its engine (Unity, Godot, Cocos Creator, Construct, GameMaker, Defold and others) and pick the export folder or its zip as it is. Only the files that changed are sent, and a new preview version is deployed and verified.', '在引擎（Unity、Godot、Cocos Creator、Construct、GameMaker、Defold 等）中把游戏导出为 Web / HTML5 / WebGL，然后直接选择导出的文件夹或它的 zip。只会发送有改动的文件，并部署一个新的预览版本进行验证。');
const UPLOAD_CLI_NOTE = () => t('From a terminal or a CI job (GitHub Actions and others), the hearthcade command line does the same in one command.', '在终端或 CI 任务（GitHub Actions 等）中，hearthcade 命令行工具一条命令即可完成同样的操作。');

/** Skeleton matching UploadBuildCard 1:1 on ProjectSkeleton (all text is static). */
export const UploadBuildCardSkeleton = () => (
  <div className="stack s" aria-hidden="true">
    <span className="dim fs-sm">{UPLOAD_INTRO()}</span>
    <div className="row wrap-row">
      <SkBtn size="sm" w={152} />
      <SkBtn size="sm" w={104} />
    </div>
    <span className="dim fs-sm">{UPLOAD_CLI_NOTE()} {t('How to use it', '使用方法')}</span>
  </div>
);

export function UploadBuildCard({ id, onDeployed }: { id: string; onDeployed?: () => void }) {
  const { toast } = useApp();
  const folder = useRef<HTMLInputElement>(null), zip = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false), [step, setStep] = useState(''), [result, setResult] = useState<Deployed | null>(null), [refused, setRefused] = useState<{ path: string; reason: string }[]>([]);

  const syncAndDeploy = async (
    manifest: { path: string; size: number; sha: string }[],
    getSize: (path: string) => number,
    getBlob: (path: string) => Promise<Blob | null>,
    getSha: (path: string) => string,
  ) => {
    const u = await api<{ base: string }>(`/console/projects/${encodeURIComponent(id)}/upload-url`, { method: 'POST', body: {} });
    const post = async <T,>(url: string, body: unknown): Promise<T> => {
      // a network failure is TypeError('Failed to fetch'): said in the creator's language, with what to do
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch(() => { throw new Error(unreachable()); });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error ? await errorMessage(j, r.status) : t('The upload failed. Try again.', '上传失败，请重试。'));
      return j as T;
    };
    const plan = await post<PlanResponse>(`${u.base}/plan`, { files: manifest, clean: true });
    setRefused(plan.rejected || []);
    const queue = [...plan.upload]; let done = 0, sent = 0;
    const uploadPool = async () => {
      for (let path; (path = queue.shift());) {
        const sha = getSha(path);
        const size = getSize(path);
        let blob = await getBlob(path);
        if (!blob) continue; // not a file of this folder: the commit names it as missing
        try {
          for (let attempt = 0; ; attempt++) {
            const r = await fetch(`${u.base}?path=${encodeURIComponent(path)}&sha=${sha}`, { method: 'PUT', body: blob }).catch(() => null);
            if (r?.ok) break;
            const j = r ? await r.json().catch(() => ({})) : {};
            if (attempt >= 2 || (r && r.status < 500 && (r.status !== 409 || j.code === 'stale_plan'))) throw new Error(`${path}: ${j.error || (r ? t('the upload failed', '上传失败') : unreachable())}`);
            await new Promise((w) => setTimeout(w, 1500 * 2 ** attempt));
          }
        } finally {
          blob = null;
        }
        done++; sent += size;
        setStep(t('Uploading {n} of {total} files ({sent} of {all})…', '正在上传 {n}/{total} 个文件（{sent}/{all}）…', { n: done, total: plan.upload.length, sent: bytes(sent), all: bytes(plan.bytes_to_upload) }));
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(plan.max_concurrency || 4, 4, queue.length)) }, uploadPool));
    const end = await post<CommitResponse>(`${u.base}/commit`, { files: manifest, clean: true });
    if (!end.complete) throw new Error(t('Some files did not arrive: {list}. Upload again.', '有些文件没有传上去：{list}。请重新上传。', { list: [...end.missing, ...end.differs].slice(0, 5).join(', ') }));
    setStep(t('Checking the build and deploying the preview…', '正在检查构建并部署预览…'));
    const d = await api<Deployed>(`/console/projects/${encodeURIComponent(id)}/deploy`, { method: 'POST', body: {} });
    setResult(d);
    if (d.deployed) { toast(t('Version {n} is deploying. It is verified in a real browser next.', '版本 {n} 正在部署，接下来会在真实浏览器中验证。', { n: d.version! })); onDeployed?.(); }
  };

  const runFolder = async (list: FileList) => {
    setBusy(true); setResult(null); setRefused([]);
    let session: UploadWorkerSession | null = null;
    try {
      setStep(t('Reading the files…', '正在读取文件…'));
      const raw = [...list].map((file) => ({ path: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name, size: file.size, file }));
      const picked = rootFiles(raw);
      if (!picked || !picked.files.length) throw noIndex();
      const files = picked.files;
      session = await openUploadSession();
      const manifest = await session.hashFolder(files, (n, total) => {
        setStep(t('Checking files {n} of {total}…', '正在校验文件 {n}/{total}…', { n, total }));
      });
      const find = byPlanPath(files.map((f, i) => ({ path: f.path, file: f.file, size: f.size, sha: manifest[i].sha })));
      await syncAndDeploy(
        manifest,
        (path) => find(path)?.size ?? 0,
        async (path) => find(path)?.file ?? null,
        (path) => find(path)?.sha ?? '',
      );
    } catch (e) { toast(mapWorkerError(e).message, true); }
    finally { session?.close(); setBusy(false); setStep(''); if (folder.current) folder.current.value = ''; }
  };

  const runZip = async (zipFile: File) => {
    setBusy(true); setResult(null); setRefused([]);
    let session: UploadWorkerSession | null = null;
    try {
      if (zipFile.size > ZIP_MAX_BYTES) throw tooLarge();
      setStep(t('Reading the files…', '正在读取文件…'));
      session = await openUploadSession();
      // Pass 1: inspect CD, stream-inflate each entry in <= 256 KB slices, hash + preflight, discard bytes.
      const { entries } = await session.inspectZip(zipFile, ZIP_MAX_BYTES, (n, total) => {
        setStep(t('Checking files {n} of {total}…', '正在校验文件 {n}/{total}…', { n, total }));
      });
      const manifest = entries.map((e) => ({ path: e.path, size: e.uncompressedSize, sha: e.sha }));
      const find = byPlanPath(entries);
      // Pass 2: materialize ONLY plan.upload entries (zero-copy slice for stored, streamed Wasm inflate for deflated).
      await syncAndDeploy(
        manifest,
        (path) => find(path)?.uncompressedSize ?? 0,
        async (path) => {
          const hit = find(path);
          if (!hit) return null;
          if (hit.method === METHOD_STORE) {
            return zipFile.slice(hit.dataOffset, hit.dataOffset + hit.uncompressedSize);
          }
          return session!.extractEntry(zipFile, hit);
        },
        (path) => find(path)?.sha ?? '',
      );
    } catch (e) { toast(mapWorkerError(e).message, true); }
    finally { session?.close(); setBusy(false); setStep(''); if (zip.current) zip.current.value = ''; }
  };

  return (
    <div className="stack s">
      <span className="dim fs-sm">{UPLOAD_INTRO()}</span>
      <div className="row wrap-row">
        <Button size="sm" variant="primary" disabled={busy} onClick={() => folder.current?.click()}>{t('Choose export folder', '选择导出文件夹')}</Button>
        <Button size="sm" disabled={busy} onClick={() => zip.current?.click()}>{t('Choose a zip', '选择 zip')}</Button>
        {/* @ts-expect-error webkitdirectory is not in React's input attributes */}
        <input ref={folder} type="file" webkitdirectory="" directory="" multiple hidden onChange={(e) => { const l = e.target.files; if (l && l.length) void runFolder(l); }} />
        <input ref={zip} type="file" accept=".zip,application/zip" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void runZip(f); }} />
      </div>
      {step && <span className="fs-sm" aria-live="polite">{step}</span>}
      <span className="dim fs-sm">{UPLOAD_CLI_NOTE()} <Link to="/docs/guide/engines#without-an-agent">{t('How to use it', '使用方法')}</Link></span>
      {refused.length > 0 && <Notice tone="info">{t('Left out:', '未上传：')} {refused.slice(0, 5).map((r) => `${r.path} (${r.reason})`).join('; ')}</Notice>}
      {result && !result.deployed && <Notice tone="bad">
        <div className="stack s"><strong>{t('The build did not pass the checks, so nothing was deployed.', '构建没有通过检查，因此没有部署。')}</strong>
          <ul className="fs-sm">{(result.errors || []).slice(0, 8).map((e, i) => <li key={i}>{e.file ? <code>{e.file}</code> : null} {e.message}{e.hint ? <span className="dim"> {e.hint}</span> : null}</li>)}</ul></div>
      </Notice>}
      {result?.deployed && <Notice tone="good">{t('Version {n} is deploying: {files} files.', '版本 {n} 正在部署：{files} 个文件。', { n: result.version!, files: result.files || 0 })}{result.engine?.name ? ' ' + t('Engine: {name}.', '引擎：{name}。', { name: result.engine.name }) : ''}{result.engine?.adapter ? ' ' + t('The platform starts it (it never calls GCP.ready()).', '由平台启动它（它没有调用 GCP.ready()）。') : ''}{result.engine?.isolation ? ' ' + t('It uses threads, so it is served cross-origin isolated.', '它使用多线程，因此以跨源隔离方式提供。') : ''}</Notice>}
    </div>
  );
}

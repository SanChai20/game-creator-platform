// Upload build: the console's way to publish an engine's web export without an agent. The creator picks the export
// folder (or its zip); the browser finds the folder with index.html in it, hashes every file, and syncs it to the game's
// workspace through the same plan / PUT / commit API the MCP tools and the CLI use (src/upload-sync.ts), sending only
// the files that changed. Then it deploys a preview (src/console-deploy.ts), which is checked and verified like any other.
import { useRef, useState } from 'react';
import { api, bytes, errorMessage, Link, t, useApp } from './lib';
import { Button, Notice } from './ui';
import { SkBtn } from './ui/skeleton';
import { ZIP_MAX_BYTES, byPlanPath, rootFiles, zipFilter } from './upload-files';

type Picked = { path: string; size: number; blob: Blob };
type Issue = { file: string | null; message: string; hint: string | null };
type Deployed = { deployed: boolean; version?: number; files?: number; engine?: { id?: string; name?: string; adapter: boolean; isolation: string | null } | null; errors?: Issue[]; warnings?: Issue[] };

async function shaOf(b: Blob): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', await b.arrayBuffer()));
  return [...d].map((x) => x.toString(16).padStart(2, '0')).join('');
}

// A zip is unpacked in the page's memory, so there is a size it is not opened above, and what it leaves out anyway
// (.git, node_modules, __MACOSX) is never unpacked.
async function fromZip(f: File): Promise<Picked[]> {
  const tooLarge = () => new Error(t('This zip is too large to open in the browser. Unzip it and choose the folder instead, or use the hearthcade command line.', '这个 zip 太大，无法在浏览器中打开。请解压后选择文件夹，或使用 hearthcade 命令行工具。'));
  if (f.size > ZIP_MAX_BYTES) throw tooLarge();
  const { unzipSync } = await import('fflate');
  let out: ReturnType<typeof unzipSync>;
  try { out = unzipSync(new Uint8Array(await f.arrayBuffer()), { filter: zipFilter() }); }
  catch (e) { if ((e as Error).message === 'too_large') throw tooLarge(); throw e; }
  return Object.entries(out).map(([p, data]) => ({ path: p, size: data.byteLength, blob: new Blob([data]) }));
}
const unreachable = () => t('Could not reach the upload server. Check your connection, then try again.', '无法连接上传服务器。请检查网络连接后重试。');
const fromFolder = (list: FileList): Picked[] => [...list].map((f) => ({ path: (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name, size: f.size, blob: f }));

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

  const run = async (get: () => Promise<Picked[]>) => {
    setBusy(true); setResult(null); setRefused([]);
    try {
      setStep(t('Reading the files…', '正在读取文件…'));
      const picked = rootFiles(await get());
      if (!picked || !picked.files.length) throw new Error(t('No index.html in it. Pick the folder the engine exported (the one with index.html), or its zip.', '里面没有 index.html。请选择引擎导出的文件夹（含 index.html 的那个）或它的 zip。'));
      const files = picked.files;
      const manifest: { path: string; size: number; sha: string }[] = [];
      for (let i = 0; i < files.length; i++) {
        if (i % 20 === 0) setStep(t('Checking files {n} of {total}…', '正在校验文件 {n}/{total}…', { n: i + 1, total: files.length }));
        // a file far over anything a game can hold is not read into memory to hash it: the plan refuses it by its size
        manifest.push({ path: files[i].path, size: files[i].size, sha: files[i].size > 1024 ** 3 ? '' : await shaOf(files[i].blob) });
      }
      const u = await api<{ base: string }>(`/console/projects/${encodeURIComponent(id)}/upload-url`, { method: 'POST', body: {} });
      const post = async <T,>(url: string, body: unknown): Promise<T> => {
        // a network failure is TypeError('Failed to fetch'): said in the creator's language, with what to do
        const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch(() => { throw new Error(unreachable()); });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(j.error ? await errorMessage(j, r.status) : t('The upload failed. Try again.', '上传失败，请重试。'));
        return j as T;
      };
      const plan = await post<{ upload: string[]; skip: string[]; delete: string[]; rejected: { path: string; reason: string }[]; bytes_to_upload: number; max_concurrency: number }>(`${u.base}/plan`, { files: manifest, clean: true });
      setRefused(plan.rejected || []);
      const find = byPlanPath(files.map((f, i) => ({ path: f.path, f, sha: manifest[i].sha })));
      const queue = [...plan.upload]; let done = 0, sent = 0;
      const worker = async () => {
        for (let path; (path = queue.shift());) {
          const hit = find(path);
          if (!hit) continue;   // not a file of this folder: the commit names it as missing
          const { f, sha } = hit;
          for (let attempt = 0; ; attempt++) {
            const r = await fetch(`${u.base}?path=${encodeURIComponent(path)}&sha=${sha}`, { method: 'PUT', body: f.blob }).catch(() => null);
            if (r?.ok) break;
            const j = r ? await r.json().catch(() => ({})) : {};
            if (attempt >= 2 || (r && r.status < 500 && (r.status !== 409 || j.code === 'stale_plan'))) throw new Error(`${path}: ${j.error || (r ? t('the upload failed', '上传失败') : unreachable())}`);
            await new Promise((w) => setTimeout(w, 1500 * 2 ** attempt));
          }
          done++; sent += f.size;
          setStep(t('Uploading {n} of {total} files ({sent} of {all})…', '正在上传 {n}/{total} 个文件（{sent}/{all}）…', { n: done, total: plan.upload.length, sent: bytes(sent), all: bytes(plan.bytes_to_upload) }));
        }
      };
      await Promise.all(Array.from({ length: Math.max(1, Math.min(plan.max_concurrency || 4, 4, queue.length)) }, worker));
      const end = await post<{ complete: boolean; missing: string[]; differs: string[] }>(`${u.base}/commit`, { files: manifest, clean: true });
      if (!end.complete) throw new Error(t('Some files did not arrive: {list}. Upload again.', '有些文件没有传上去：{list}。请重新上传。', { list: [...end.missing, ...end.differs].slice(0, 5).join(', ') }));
      setStep(t('Checking the build and deploying the preview…', '正在检查构建并部署预览…'));
      const d = await api<Deployed>(`/console/projects/${encodeURIComponent(id)}/deploy`, { method: 'POST', body: {} });
      setResult(d);
      if (d.deployed) { toast(t('Version {n} is deploying. It is verified in a real browser next.', '版本 {n} 正在部署，接下来会在真实浏览器中验证。', { n: d.version! })); onDeployed?.(); }
    } catch (e) { toast((e as Error).message, true); }
    finally { setBusy(false); setStep(''); if (folder.current) folder.current.value = ''; if (zip.current) zip.current.value = ''; }
  };

  return (
    <div className="stack s">
      <span className="dim fs-sm">{UPLOAD_INTRO()}</span>
      <div className="row wrap-row">
        <Button size="sm" variant="primary" disabled={busy} onClick={() => folder.current?.click()}>{t('Choose export folder', '选择导出文件夹')}</Button>
        <Button size="sm" disabled={busy} onClick={() => zip.current?.click()}>{t('Choose a zip', '选择 zip')}</Button>
        {/* @ts-expect-error webkitdirectory is not in React's input attributes */}
        <input ref={folder} type="file" webkitdirectory="" directory="" multiple hidden onChange={(e) => { const l = e.target.files; if (l && l.length) void run(async () => fromFolder(l)); }} />
        <input ref={zip} type="file" accept=".zip,application/zip" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void run(() => fromZip(f)); }} />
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

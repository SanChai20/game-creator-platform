// Direct uploads from an agent's shell (curl), authorised by a short-lived token from create_upload_url, and downloads
// (pull_version) the same way.
import { Hono } from 'hono';
import { AppError, bad, type Env } from '../env';
import { userById } from '../auth';
import { importZip } from '../mcp/tools';
import { listFiles } from '../projects';
import { ZIP_MAX_BYTES, clearForPlan, commitSync, planSync, putStream, type PlanFile } from '../upload-sync';
import { accessProject, autoResolve, target, withLock } from '../collab';
import { getSettings } from '../settings';
import { cleanPath, now, readCapped, sha256 } from '../util';
import { budgetOf, mb, storageLine } from '../storage';
import { storageHint } from '../storage-rules';
import { readSourceFile, sourceFiles, sourceName, zipStream, type Source } from '../version-store';

export const upload = new Hono<{ Bindings: Env }>();

async function grant(env: Env, token: string) {
  const hash = await sha256(token);
  const g = await env.DB.prepare('SELECT project_id, user_id, expires_at, ws, plan_bytes, plan_files, plan_paths FROM uploads WHERE token_hash = ?').bind(hash).first<{ project_id: string; user_id: string; expires_at: number; ws: string | null; plan_bytes: number | null; plan_files: number | null; plan_paths: string | null }>();
  if (!g || g.expires_at < now()) throw new AppError(401, 'This upload URL has expired. Call create_upload_url again.', 'expired');
  const user = await userById(env, g.user_id);
  if (!user || user.status !== 'active') throw new AppError(403, 'Account not active.');
  // the role is checked again on every upload: a collaborator removed since the URL was made cannot use it
  const { p, role } = await accessProject(env, user, g.project_id, 'read');
  const branchId = g.ws && g.ws.startsWith(p.id + '~') ? g.ws.slice(p.id.length + 1) : null;
  const name = branchId ? (await env.DB.prepare("SELECT name FROM branches WHERE id = ? AND status = 'open'").bind(branchId).first<{ name: string }>())?.name : null;
  if (branchId && !name) throw new AppError(410, 'The branch this upload URL was made for was deleted.', 'branch_gone');
  const t = await target(env, p, role, name || null, 'write');
  // what the last plan's commit will delete: the sync's PUTs may fill that room before the commit frees it
  const pending = { bytes: g.plan_bytes || 0, files: g.plan_files || 0 };
  // only for the files that plan asked for, at the size it named (no list kept: a plan too long to store, any file)
  const planned = (() => { try { return g.plan_paths ? JSON.parse(g.plan_paths) as Record<string, number> : null; } catch { return null; } })();
  const pendingFor = (path: string, size: number) => {
    if (!pending.bytes && !pending.files) return undefined;
    if (!planned) return pending;
    const want = planned[cleanPath(path) || path];
    // the size is checked again once the bytes are in (a PUT without a Content-Length says none here)
    return want !== undefined && (!size || size <= want) ? { ...pending, maxSize: want } : undefined;
  };
  const setPending = (bytes: number, files: number, paths: Record<string, number> | null = null) => {
    const list = paths ? JSON.stringify(paths) : null;
    return env.DB.prepare('UPDATE uploads SET plan_bytes = ?, plan_files = ?, plan_paths = ? WHERE token_hash = ?').bind(bytes, files, list && list.length <= 1_500_000 ? list : null, hash).run();
  };
  return { user, project: p, t, pending, pendingFor, setPending };
}

upload.put('/:token', async (c) => {
  const { project, t, pendingFor } = await grant(c.env, c.req.param('token')), s = await getSettings(c.env);
  const path = c.req.query('path');
  if (!path) throw bad('Add ?path=<file path>, e.g. ?path=index.html');
  const declared = Number(c.req.header('content-length') || 0);   // refuse an oversized file before reading it
  if (declared > s.file_max_bytes) throw new AppError(413, `${path} is ${mb(declared)}; the largest file a game can hold is ${mb(s.file_max_bytes)}.`, 'file_too_large', storageHint(s.storage_requests_open));
  const sha = c.req.query('sha') || undefined;
  if (sha !== undefined && !/^[0-9a-fA-F]{32,64}$/.test(sha)) throw bad('sha must be the SHA-256 of the file in hex.');
  // A sync (a plan came first, ?sha= says what is sent) PUTs several files at once: each is written atomically and
  // needs no lease on the workspace, so they do not wait for one another. A single PUT keeps the lease, as before.
  const write = () => putStream(c.env, project, t.ws, path, c.req.raw, sha, sha ? pendingFor(path, declared) : undefined);
  const row = sha ? await write() : await withLock(c.env, t.ws, write, 30_000);
  const resolved = await autoResolve(c.env, t.branch, [row.path], t.ws);
  return c.json({ ...(t.branch ? { branch: t.branch.name } : {}), written: [{ path: row.path, bytes: row.size, sha: row.sha }], ...(resolved.length ? { conflicts_resolved: resolved } : {}), storage: await storageLine(c.env, project) });
});

// Folder sync (src/upload-sync.ts): plan → PUT each file it asks for (?path=&sha=, up to max_concurrency at once) → commit.
upload.post('/:token/plan', async (c) => {
  const { project, t, setPending } = await grant(c.env, c.req.param('token'));
  const body = await c.req.json<{ files?: PlanFile[]; clean?: boolean }>().catch(() => { throw bad('The body must be JSON: { files: [{ path, size, sha }], clean }.'); });
  const full = await planSync(c.env, project, t.ws, body.files || [], !!body.clean), { pending, over, planned: _planned, ...plan } = full;
  // normally the old files stay until the commit and count as room for the new ones; a workspace already over its
  // storage has no such room, so there they go first
  const cleared = over ? await withLock(c.env, t.ws, () => clearForPlan(c.env, t.ws, full), 30_000) : [];
  await setPending(cleared.length ? 0 : pending.bytes, cleared.length ? 0 : pending.files, cleared.length ? null : full.planned);
  const base = new URL(c.req.url); base.pathname = base.pathname.replace(/\/plan$/, '');
  return c.json({ ...(t.branch ? { branch: t.branch.name } : {}), ...plan, put_url: `${base.origin}${base.pathname}?path=<path>&sha=<sha>`, commit_url: `${base.origin}${base.pathname}/commit`,
    next: plan.upload.length ? `PUT each file in upload to put_url (URL-encode the path), at most ${plan.max_concurrency} at a time, then POST the same { files, clean } to commit_url.` : 'Nothing to upload: POST the same { files, clean } to commit_url.' });
});

upload.post('/:token/commit', async (c) => {
  const { project, t, setPending } = await grant(c.env, c.req.param('token'));
  const body = await c.req.json<{ files?: PlanFile[]; clean?: boolean }>().catch(() => { throw bad('The body must be JSON: { files: [{ path, size, sha }], clean }.'); });
  return c.json(await withLock(c.env, t.ws, async () => {
    const r = await commitSync(c.env, t.ws, body.files || [], !!body.clean);
    await setPending(0, 0);   // the commit deleted what the plan set aside
    const files = await listFiles(c.env, t.ws);
    return { ...(t.branch ? { branch: t.branch.name } : {}), ...r, storage: await storageLine(c.env, project, files),
      next: r.complete ? 'Call deploy_preview (dry_run: true runs only the static checks).' : 'Some files are missing or differ: PUT them again, then commit.' };
  }, 30_000));
});

upload.post('/:token/zip', async (c) => {
  const { project, t } = await grant(c.env, c.req.param('token')), s = await getSettings(c.env);
  const room = budgetOf(project, s).bytes, declared = Number(c.req.header('content-length') || 0);
  const cap = Math.min(room, ZIP_MAX_BYTES), sync = 'For a bigger folder, sync it instead: the sync_command from create_upload_url (plan, then PUT each file, then commit) sends only what changed.';
  // refused before the body is read; unpacking then goes by the sizes in the zip's directory, which importZip checks
  // first (fflate never writes more than an entry's declared size, so a zip that lies about its sizes cannot grow)
  if (declared > room) throw new AppError(413, `The zip is ${mb(declared)}; this game has ${mb(room)} of storage in all.`, 'storage_full', storageHint(s.storage_requests_open));
  if (declared > cap) throw new AppError(413, `The zip is ${mb(declared)}; a zip upload takes at most ${mb(cap)}.`, 'zip_too_large', sync);
  const buf = await readCapped(c.req.raw, cap);
  if (!buf || buf.byteLength > cap) throw new AppError(413, `The zip is ${buf ? mb(buf.byteLength) : `over ${mb(cap)}`}; a zip upload takes at most ${mb(cap)}.`, 'zip_too_large', sync);
  return c.json(await withLock(c.env, t.ws, async () => {
    const r = await importZip(c.env, project, buf, c.req.query('clean') === '1', t.ws);
    const resolved = await autoResolve(c.env, t.branch, r.written, t.ws);
    return { ...(t.branch ? { branch: t.branch.name } : {}), ...r, ...(resolved.length ? { conflicts_resolved: resolved } : {}) };
  }, 30_000));
});

// Downloads to an agent's shell (curl), authorised by a short-lived token from pull_version: the whole version (or the
// workspace) as a zip, or one file with ?path=. This is how another machine signed in to the same account gets a version.
export const download = new Hono<{ Bindings: Env }>();

async function downloadGrant(env: Env, token: string) {
  const g = await env.DB.prepare('SELECT project_id, user_id, version, expires_at, ws FROM downloads WHERE token_hash = ?').bind(await sha256(token)).first<{ project_id: string; user_id: string; version: number | null; expires_at: number; ws: string | null }>();
  if (!g || g.expires_at < now()) throw new AppError(401, 'This download URL has expired. Call pull_version again.', 'expired');
  const user = await userById(env, g.user_id);
  if (!user || user.status !== 'active') throw new AppError(403, 'Account not active.');
  const { p: project } = await accessProject(env, user, g.project_id, 'read');
  const source: Source = g.version ? { version: g.version } : { workspace: true, ...(g.ws && g.ws.startsWith(project.id + '~') ? { ws: g.ws, label: 'the branch' } : {}) };
  return { project, source };
}

download.get('/:token', async (c) => {
  const { project, source } = await downloadGrant(c.env, c.req.param('token'));
  const files = await sourceFiles(c.env, project, source), one = c.req.query('path');
  const label = 'version' in source ? `v${source.version}` : 'workspace';
  if (one) {
    const f = files.find((x) => x.path === one);
    const obj = f && await readSourceFile(c.env, project, source, f.path);
    if (!obj) throw new AppError(404, `No file "${one}" in ${sourceName(source)}.`, 'not_found');
    return new Response(obj.body, { headers: { 'content-type': 'application/octet-stream', 'content-length': String(obj.size), 'x-gcp-sha': f!.sha, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
  }
  return new Response(zipStream(c.env, project, source, files), { headers: {
    'content-type': 'application/zip', 'content-disposition': `attachment; filename="${project.slug}-${label}.zip"`, 'cache-control': 'no-store',
    'x-gcp-files': String(files.length),
  } });
});

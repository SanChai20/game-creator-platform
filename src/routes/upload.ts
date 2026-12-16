// Direct uploads from an agent's shell (curl), authorised by a short-lived token from create_upload_url, and downloads
// (pull_version) the same way.
import { Hono } from 'hono';
import { AppError, bad, type Env } from '../env';
import { dropGrantLinks, isGrantRevoked } from '../grant-links';
import { userById } from '../auth';
import { bumpWorkspaceRev, listFiles, workspaceRev } from '../projects';
import { ZIP_MAX_BYTES, clearForPlan, commitSync, manifestSignature, planSync, putStream, type PlanFile } from '../upload-sync';
import { accessProject, autoResolve, target, withLock } from '../collab';
import { getSettings } from '../settings';
import { cleanPath, now, readCapped, sha256 } from '../util';
import { budgetOf, mb, storageLine } from '../storage';
import { storageHint } from '../storage-rules';
import { readSourceFile, sourceFiles, sourceName, zipStream, type Source } from '../version-store';

export const upload = new Hono<{ Bindings: Env }>();

interface UploadGrantRow {
  project_id: string;
  user_id: string;
  expires_at: number;
  ws: string | null;
  grant_id: string | null;
  plan_bytes: number | null;
  plan_files: number | null;
  plan_paths: string | null;
  plan_rev: number | null;
  committed_rev: number | null;
  committed_sig: string | null;
}

async function grant(env: Env, token: string) {
  const hash = await sha256(token);
  const g = await env.DB.prepare(
    'SELECT project_id, user_id, expires_at, ws, grant_id, plan_bytes, plan_files, plan_paths, plan_rev, committed_rev, committed_sig FROM uploads WHERE token_hash = ?',
  ).bind(hash).first<UploadGrantRow>();
  if (!g || g.expires_at < now()) throw new AppError(401, 'This upload URL has expired. Call create_upload_url again.', 'expired');
  if (g.grant_id && await isGrantRevoked(env, g.grant_id)) {
    await dropGrantLinks(env, g.grant_id).catch(() => {});
    throw new AppError(401, 'This upload URL was revoked.', 'expired');
  }
  const user = await userById(env, g.user_id);
  if (!user || user.status !== 'active') throw new AppError(403, 'Account not active.');
  // access is checked again on every upload: a collaborator removed since the URL was made cannot use it
  const { p, access: role } = await accessProject(env, user, g.project_id, 'dev_read');
  const branchId = g.ws && g.ws.startsWith(p.id + '~') ? g.ws.slice(p.id.length + 1) : null;
  const name = branchId ? (await env.DB.prepare("SELECT name FROM branches WHERE id = ? AND status = 'open'").bind(branchId).first<{ name: string }>())?.name : null;
  if (branchId && !name) throw new AppError(410, 'The branch this upload URL was made for was deleted.', 'branch_gone');
  const t = await target(env, p, role, name || null, 'write', user.id);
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
  const setPending = (bytes: number, files: number, paths: Record<string, number> | null = null, planRev?: number | null) => {
    const list = paths ? JSON.stringify(paths) : null;
    if (planRev !== undefined) {
      return env.DB.prepare('UPDATE uploads SET plan_bytes = ?, plan_files = ?, plan_paths = ?, plan_rev = ?, committed_rev = NULL, committed_sig = NULL WHERE token_hash = ?')
        .bind(bytes, files, list && list.length <= 1_500_000 ? list : null, planRev, hash).run();
    }
    return env.DB.prepare('UPDATE uploads SET plan_bytes = ?, plan_files = ?, plan_paths = ? WHERE token_hash = ?')
      .bind(bytes, files, list && list.length <= 1_500_000 ? list : null, hash).run();
  };
  const markCommitted = (rev: number, sig: string) =>
    env.DB.prepare('UPDATE uploads SET plan_bytes = 0, plan_files = 0, plan_paths = NULL, committed_rev = ?, committed_sig = ? WHERE token_hash = ?')
      .bind(rev, sig, hash).run();
  return { user, project: p, t, pending, pendingFor, setPending, markCommitted, planRev: g.plan_rev, committedRev: g.committed_rev, committedSig: g.committed_sig };
}

upload.put('/:token', async (c) => {
  const { project, t, pendingFor, planRev } = await grant(c.env, c.req.param('token')), s = await getSettings(c.env);
  const path = c.req.query('path');
  if (!path) throw bad('Add ?path=<file path>, e.g. ?path=index.html');
  const declared = Number(c.req.header('content-length') || 0);   // refuse an oversized file before reading it
  if (declared > s.file_max_bytes) throw new AppError(413, `${path} is ${mb(declared)}; the largest file a game can hold is ${mb(s.file_max_bytes)}.`, 'file_too_large', storageHint(s.storage_requests_open));
  const sha = c.req.query('sha') || undefined;
  if (sha !== undefined && !/^[0-9a-fA-F]{32,64}$/.test(sha)) throw bad('sha must be the SHA-256 of the file in hex.');
  // A sync bound to an earlier workspace revision must not overwrite a newer completed upload.
  if (sha && planRev !== null && planRev !== undefined) {
    const curRev = await workspaceRev(c.env, t.ws);
    if (curRev !== planRev) {
      throw new AppError(409, 'Another upload completed while this sync was running. Run plan again so newer files are not overwritten.', 'stale_plan');
    }
  }
  // A sync (a plan came first, ?sha= says what is sent) PUTs several files at once: each is written atomically and
  // needs no lease on the workspace, so they do not wait for one another. A single PUT keeps the lease, as before.
  const write = () => putStream(c.env, project, t.ws, path, c.req.raw, sha, sha ? pendingFor(path, declared) : undefined);
  const row = sha ? await write() : await withLock(c.env, t.ws, write, 30_000);
  if (!sha) await bumpWorkspaceRev(c.env, t.ws);
  const resolved = await autoResolve(c.env, t.branch, [row.path], t.ws);
  return c.json({ ...(t.branch ? { branch: t.branch.name } : {}), written: [{ path: row.path, bytes: row.size, sha: row.sha }], ...(resolved.length ? { conflicts_resolved: resolved } : {}), storage: await storageLine(c.env, project) });
});

// Folder sync (src/upload-sync.ts): plan → PUT each file it asks for (?path=&sha=, up to max_concurrency at once) → commit.
upload.post('/:token/plan', async (c) => {
  const { project, t, setPending } = await grant(c.env, c.req.param('token'));
  const body = await c.req.json<{ files?: PlanFile[]; clean?: boolean }>().catch(() => { throw bad('The body must be JSON: { files: [{ path, size, sha }], clean }.'); });
  const full = await planSync(c.env, project, t.ws, body.files || [], !!body.clean);
  // Normally old files stay until commit and count as room for the new ones. Only when the workspace is already over
  // its storage AND the temporary headroom cannot hold the incoming files do we clear stale leftovers first.
  const cleared = full.over && full.temp_space.preclear_required
    ? await withLock(c.env, t.ws, () => clearForPlan(c.env, t.ws, full, { expectedRev: full.revision }), 30_000)
    : [];
  const { pending, over: _over, planned: _planned, ...plan } = full;
  await setPending(cleared.length ? 0 : pending.bytes, cleared.length ? 0 : pending.files, cleared.length ? null : full.planned, full.revision);
  const base = new URL(c.req.url); base.pathname = base.pathname.replace(/\/plan$/, '');
  return c.json({ ...(t.branch ? { branch: t.branch.name } : {}), ...plan, cleared_before_upload: cleared, put_url: `${base.origin}${base.pathname}?path=<path>&sha=<sha>`, commit_url: `${base.origin}${base.pathname}/commit`,
    next: plan.upload.length ? `PUT each file in upload to put_url (URL-encode the path), at most ${plan.max_concurrency} at a time, then POST the same { files, clean } to commit_url.` : 'Nothing to upload: POST the same { files, clean } to commit_url.' });
});

upload.post('/:token/commit', async (c) => {
  const { project, t, markCommitted, planRev, committedRev, committedSig } = await grant(c.env, c.req.param('token'));
  const body = await c.req.json<{ files?: PlanFile[]; clean?: boolean }>().catch(() => { throw bad('The body must be JSON: { files: [{ path, size, sha }], clean }.'); });
  const sig = await manifestSignature(body.files || [], !!body.clean);
  return c.json(await withLock(c.env, t.ws, async () => {
    const curRev = await workspaceRev(c.env, t.ws);
    // Idempotent retry of the exact commit that just completed (e.g., after a dropped HTTP response).
    if (committedRev !== null && committedRev !== undefined && committedRev === curRev && committedSig === sig) {
      const check = await commitSync(c.env, t.ws, body.files || [], false);
      if (check.complete) {
        const files = await listFiles(c.env, t.ws);
        return {
          ...(t.branch ? { branch: t.branch.name } : {}),
          complete: true, stale: false, revision: curRev, missing: [], differs: [], removed: [], files: check.files,
          storage: await storageLine(c.env, project, files),
          next: 'Call deploy_preview (dry_run: true runs only the static checks).',
        };
      }
    }
    const r = await commitSync(c.env, t.ws, body.files || [], !!body.clean, planRev !== null && planRev !== undefined ? { expectedRev: planRev } : undefined);
    if (r.stale) {
      throw new AppError(409, 'Another upload completed while this sync was running; your plan is out of date and newer files were kept. Run plan again.', 'stale_plan');
    }
    // Only clear the planned quota once the commit is complete; an incomplete commit preserves old files and pending room so missing files can be re-uploaded.
    if (r.complete) await markCommitted(r.revision, sig);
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
  const { importZip } = await import('../mcp/tools');
  return c.json(await withLock(c.env, t.ws, async () => {
    const r = await importZip(c.env, project, buf, c.req.query('clean') === '1', t.ws);
    await bumpWorkspaceRev(c.env, t.ws);
    const resolved = await autoResolve(c.env, t.branch, r.written, t.ws);
    return { ...(t.branch ? { branch: t.branch.name } : {}), ...r, ...(resolved.length ? { conflicts_resolved: resolved } : {}) };
  }, 30_000));
});

// Downloads to an agent's shell (curl), authorised by a short-lived token from pull_version: the whole version (or the
// workspace) as a zip, or one file with ?path=. This is how another machine signed in to the same account gets a version.
export const download = new Hono<{ Bindings: Env }>();

async function downloadGrant(env: Env, token: string) {
  const g = await env.DB.prepare('SELECT project_id, user_id, version, expires_at, ws, grant_id FROM downloads WHERE token_hash = ?').bind(await sha256(token)).first<{ project_id: string; user_id: string; version: number | null; expires_at: number; ws: string | null; grant_id: string | null }>();
  if (!g || g.expires_at < now()) throw new AppError(401, 'This download URL has expired. Call pull_version again.', 'expired');
  if (g.grant_id && await isGrantRevoked(env, g.grant_id)) {
    await dropGrantLinks(env, g.grant_id).catch(() => {});
    throw new AppError(401, 'This download URL was revoked.', 'expired');
  }
  const user = await userById(env, g.user_id);
  if (!user || user.status !== 'active') throw new AppError(403, 'Account not active.');
  const { p: project } = await accessProject(env, user, g.project_id, 'dev_read');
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

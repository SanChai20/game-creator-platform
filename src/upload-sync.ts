// Folder sync for uploads (create_upload_url, the hearthcade CLI, the console's Upload build card): the client sends
// the folder's manifest (path, size, SHA-256 of every file), the platform answers which files it needs, the client PUTs
// only those, a few at a time, and a commit removes what the folder no longer has. Engine exports are tens of
// megabytes and mostly unchanged between builds (the engine's runtime, untouched textures), and a Worker has 128 MB of
// memory, so nothing here holds a whole folder, and a large file goes to the bucket as a stream.
import { AppError, bad, type Env, type Project } from './env';
import { bumpWorkspaceRev, deleteFile, fileObjectKey, listFiles, putFile, storedMetadata, workspaceRev, wsStageKey, type FileRow } from './projects';
import { getSettings } from './settings';
import { assertFits, budgetOf, limitOf, type Pending } from './storage';
import { cleanPath, now, readCapped, sha256 } from './util';
// @ts-ignore plain JS module
import { UPLOAD_HEAD, nonWebUpload } from './upload-check.js';
// @ts-ignore plain JS module
import { nonWebTail } from './web-only.js';
import { MANIFEST } from './contracts/game';

export interface PlanFile { path: string; size: number; sha?: string }
export interface TempSpace {
  used_bytes: number;
  budget_bytes: number;
  temp_limit_bytes: number;
  needed_bytes: number;
  preclear_required: boolean;
}
export interface Plan {
  upload: string[]; skip: string[]; delete: string[];
  rejected: { path: string; reason: string }[];
  bytes_to_upload: number; max_concurrency: number;
  /** What the commit will delete (clean): kept with the upload URL, so the PUTs that come first are not refused for it. */
  pending: Pending;
  /** The workspace already holds more than the game's storage (a sync that never reached its commit): see clearForPlan. */
  over: boolean;
  /** The files to PUT and their sizes: only these may use the pending room (src/routes/upload.ts). */
  planned: Record<string, number>;
  /** Workspace revision when this plan was computed; binds concurrent plans so an older plan cannot delete newer files. */
  revision: number;
  /** Temporary headroom accounting during sync, showing whether pre-clearing over-quota leftovers is required for recovery. */
  temp_space: TempSpace;
}

/** Files at or above this size are streamed to the bucket; smaller ones are read whole (and checked as one piece). */
export const STREAM_FROM = 4 * 1024 * 1024;
export const MAX_CONCURRENCY = 6;
/** The largest zip the zip upload unpacks: it is held whole in the Worker's memory, so a bigger folder uses the sync. */
export const ZIP_MAX_BYTES = 25 * 1024 * 1024;
const SHA = /^[0-9a-f]{32,64}$/;

/** Stable signature of a sync commit request (manifest + clean flag), for idempotent commit retries. */
export async function manifestSignature(files: PlanFile[], clean: boolean): Promise<string> {
  const norm = (Array.isArray(files) ? files : [])
    .map((f) => {
      const path = cleanPath(String(f?.path || ''));
      return path ? `${path}\0${Number(f?.size) || 0}\0${String(f?.sha || '').toLowerCase().slice(0, 32)}` : '';
    })
    .filter(Boolean)
    .sort();
  return sha256(`${clean ? '1' : '0'}\n${norm.join('\n')}`);
}

/**
 * What a sync needs: the files whose sha differs from the workspace's (or that it does not have), the ones already
 * there, and with `clean` the workspace files the folder no longer has (gcp.json is always kept). The whole change is
 * checked against the game's storage and file count first, so a folder that will not fit is refused before any byte.
 * `upload` and `skip` name each file as the manifest spelled it (a Mac sends decomposed accents and Hangul, the
 * workspace stores the composed form), so a client finds its own file under the name it gets back.
 */
export async function planSync(env: Env, p: Project, ws: string, files: PlanFile[], clean: boolean): Promise<Plan> {
  if (!Array.isArray(files) || !files.length) throw bad('files must list the folder: [{ path, size, sha }].', 'sha is the SHA-256 of the file in hex (the first 32 characters are enough).');
  if (files.length > 20000) throw bad('A folder can list at most 20,000 files.');
  const s = await getSettings(env), existing = await listFiles(env, ws), have = new Map(existing.map((f) => [f.path, f]));
  const revision = await workspaceRev(env, ws);
  const want = new Map<string, PlanFile & { sent: string }>(), rejected: Plan['rejected'] = [];
  for (const f of files) {
    const sent = String(f?.path || ''), path = cleanPath(sent);
    const size = Number(f?.size);
    if (!path) { rejected.push({ path: sent, reason: 'path not allowed (a hidden or system file, a character URLs cannot carry, or a file type that is not a web file)' }); continue; }
    if (!Number.isFinite(size) || size < 0) { rejected.push({ path: sent, reason: 'size must be a number of bytes' }); continue; }
    if (size > s.file_max_bytes) { rejected.push({ path: sent, reason: `larger than ${Math.round(s.file_max_bytes / 1048576)} MB, the largest file a game can hold; upload it compressed (.br or .gz)` }); continue; }
    const sha = String(f?.sha || '').toLowerCase();
    if (sha && !SHA.test(sha)) { rejected.push({ path: sent, reason: 'sha must be the SHA-256 in hex' }); continue; }
    want.set(path, { path, size, sha, sent });
  }
  const upload: (PlanFile & { sent: string })[] = [], skip: string[] = [];
  for (const f of want.values()) {
    const cur = have.get(f.path);
    if (cur && f.sha && cur.size === f.size && f.sha.slice(0, 32) === cur.sha) skip.push(f.sent); else upload.push(f);
  }
  const gone = clean ? existing.filter((f) => !want.has(f.path) && f.path !== MANIFEST) : [];
  assertFits(s, p, existing, upload.map((f) => ({ path: f.path, size: f.size })), gone.map((f) => f.path));
  const usedBytes = existing.reduce((n, f) => n + f.size, 0);
  const bytesToUpload = upload.reduce((n, f) => n + f.size, 0);
  const budget = budgetOf(p, s);
  const pending: Pending = { bytes: gone.reduce((n, f) => n + f.size, 0), files: gone.length };
  const over = usedBytes > budget.bytes || existing.length > budget.files;
  const tempLimit = limitOf(s, p, pending);
  const replacedBytes = upload.reduce((n, f) => n + (have.get(f.path)?.size || 0), 0);
  const addedFiles = upload.filter((f) => !have.has(f.path)).length;
  const neededBytes = usedBytes - replacedBytes + bytesToUpload;
  const neededFiles = existing.length + addedFiles;
  const preclearRequired = over && (neededBytes > tempLimit.bytes || neededFiles > tempLimit.files);
  return {
    upload: upload.map((f) => f.sent), skip, delete: gone.map((f) => f.path), rejected,
    bytes_to_upload: bytesToUpload, max_concurrency: MAX_CONCURRENCY,
    pending,
    over,
    planned: Object.fromEntries(upload.map((f) => [f.path, f.size])),
    revision,
    temp_space: {
      used_bytes: usedBytes,
      budget_bytes: budget.bytes,
      temp_limit_bytes: tempLimit.bytes,
      needed_bytes: neededBytes,
      preclear_required: preclearRequired,
    },
  };
}

/**
 * A workspace that is already over its storage holds the leftovers of a sync that never reached its commit (the old
 * build and part of a new one). When the temporary sync headroom (up to 2x storage) cannot hold the incoming build
 * alongside those leftovers, the files this plan's commit would delete are cleared now so recovery can proceed.
 * Respects workspace revision when expectedRev is supplied so a stale plan cannot clear a newer commit's files.
 */
export async function clearForPlan(env: Env, ws: string, plan: Plan, opts?: { expectedRev?: number; force?: boolean }): Promise<string[]> {
  if (!plan.over || !plan.delete.length) return [];
  if (plan.temp_space && !plan.temp_space.preclear_required && !opts?.force) return [];
  if (opts?.expectedRev !== undefined && (await workspaceRev(env, ws)) !== opts.expectedRev) {
    throw new AppError(409, 'Another upload completed while planning. Run plan again.', 'stale_plan');
  }
  for (const path of plan.delete) await deleteFile(env, ws, path);
  plan.revision = await bumpWorkspaceRev(env, ws);
  return plan.delete;
}

/**
 * Writes one file from a request body. Small files (and gcp.json) are read whole and go through putFile, with every
 * check it makes. A large file needs a Content-Length: the storage is checked with it first, then the body streams to
 * a temporary staged key in the bucket through a check of its first bytes (programs and archives are refused whatever
 * their name, also inside .gz and .br) and a running count, so memory stays at one chunk. What can only be known once
 * the last byte is in (the sha the plan named, a disk image's trailer, other files that arrived meanwhile) is checked
 * before the workspace references the new object: on failure the temporary object is deleted and the previous valid
 * workspace file stays intact and readable.
 * `pending`: what the sync's commit will delete (from the plan), counted as room. `expectSha` marks a PUT of a sync,
 * which runs without the workspace's lease.
 */
export async function putStream(env: Env, p: Project, ws: string, rawPath: string, req: Request, expectSha?: string, pending?: Pending & { maxSize?: number }): Promise<FileRow> {
  const s = await getSettings(env);
  const path = cleanPath(rawPath);
  if (!path) throw bad(`Path not allowed: "${rawPath}".`);
  const declared = Number(req.headers.get('content-length') || 0);
  const tooLarge = (n: number) => new AppError(413, n ? `${path} is ${Math.round(n / 1048576)} MB; the largest file a game can hold is ${Math.round(s.file_max_bytes / 1048576)} MB.` : `${path} is larger than ${Math.round(s.file_max_bytes / 1048576)} MB, the largest file a game can hold.`, 'file_too_large', 'Upload it compressed (.br or .gz), or load it at run time from a host you control.');
  if (declared > s.file_max_bytes) throw tooLarge(declared);
  const mismatch = () => bad(`${path}: the bytes received do not match the sha in the plan.`, 'Upload the file again.');
  const Fixed = (globalThis as any).FixedLengthStream, Digest = (crypto as any).DigestStream;
  const whole = path === MANIFEST || !req.body || !declared || declared < STREAM_FROM || !Fixed || !Digest;
  let bytes: Uint8Array | null = null;
  if (whole) {
    // never more than the limit; a body without a Content-Length is held in memory, so it may be a small file only
    const cap = declared ? s.file_max_bytes : Math.min(s.file_max_bytes, STREAM_FROM);
    bytes = await readCapped(req, cap);
    if (!bytes && !declared && cap < s.file_max_bytes) throw new AppError(411, `${path}: a file over ${Math.round(STREAM_FROM / 1048576)} MB needs a Content-Length header.`, 'length_required', 'Send the file with its size (curl -T and most HTTP clients do), not as a chunked stream.');
    if (!bytes) throw tooLarge(0);
    if (expectSha && (await sha256(bytes)).slice(0, expectSha.length) !== expectSha.toLowerCase()) throw mismatch();
  }
  const size = bytes ? bytes.byteLength : declared;
  // the plan's room is for the size it named: a file that came bigger (sent without a Content-Length) gets none of it
  if (pending?.maxSize !== undefined && size > pending.maxSize) pending = undefined;
  const before = await listFiles(env, ws), prevRow = before.find((f) => f.path === path) || null, had = prevRow?.size ?? -1;
  assertFits(s, p, before, [{ path, size }], [], pending);
  // Several PUTs of one sync run at once and each saw the workspace before the others wrote. Once this file is in,
  // the total is looked at again; if the workspace no longer fits, the file that just arrived is the one that goes.
  const settle = async (row: FileRow, stagedKey?: string, prevKey?: string | null) => {
    const cleanupPrev = async () => {
      if (stagedKey && prevKey && prevKey !== stagedKey) await env.FILES.delete(prevKey).catch(() => {});
    };
    if (!expectSha || size <= had) { await cleanupPrev(); return row; }
    const cur = await env.DB.prepare('SELECT COALESCE(SUM(size), 0) AS bytes, COUNT(*) AS files FROM files WHERE project_id = ?').bind(ws).first<{ bytes: number; files: number }>();
    const limit = limitOf(s, p, pending);
    if (!cur || (cur.bytes <= limit.bytes && cur.files <= limit.files)) { await cleanupPrev(); return row; }
    if (prevRow && stagedKey) {
      try { assertFits(s, p, (await listFiles(env, ws)).filter((f) => f.path !== path), [{ path, size }], [], pending); }
      catch (e) {
        await env.DB.prepare('UPDATE files SET size = ?, sha = ?, ctype = ?, updated_at = ?, obj_key = ? WHERE project_id = ? AND path = ?')
          .bind(prevRow.size, prevRow.sha, prevRow.ctype, prevRow.updated_at, prevRow.obj_key ?? null, ws, path).run();
        await env.FILES.delete(stagedKey).catch(() => {});
        throw e;
      }
    } else {
      try { assertFits(s, p, (await listFiles(env, ws)).filter((f) => f.path !== path), [{ path, size }], [], pending); }
      catch (e) { await deleteFile(env, ws, path); throw e; }
    }
    await cleanupPrev();
    return row;
  };
  if (bytes) return settle(await putFile(env, p, path, bytes, true, ws));

  const head = new Uint8Array(UPLOAD_HEAD), tail = new Uint8Array(512); let headLen = 0, seen = 0, checked = false;
  const digest = new Digest('SHA-256'), dw = digest.getWriter();
  const check = new TransformStream<Uint8Array, Uint8Array>({
    async transform(chunk, ctl) {
      seen += chunk.byteLength;
      if (seen > declared) throw new AppError(400, `${path}: more bytes arrived than Content-Length said.`);
      if (!checked) {
        const take = Math.min(chunk.byteLength, head.length - headLen); head.set(chunk.subarray(0, take), headLen); headLen += take;
        if (headLen >= head.length || seen >= declared) {
          checked = true;
          const what = await nonWebUpload(head.subarray(0, headLen), path, seen >= declared && headLen === seen, { compute: env.COMPUTE });
          if (what) throw new AppError(400, `${path} is ${what}, not a web file. This platform hosts web games only.`, 'not_web');
        }
      }
      // the last 512 bytes seen so far, for the check at the end
      if (chunk.byteLength >= tail.length) tail.set(chunk.subarray(chunk.byteLength - tail.length));
      else { tail.copyWithin(0, chunk.byteLength); tail.set(chunk, tail.length - chunk.byteLength); }
      await dw.write(chunk);
      ctl.enqueue(chunk);
    },
  });
  // Stream into a unique temporary key so a mid-stream failure, trailer rejection, or SHA mismatch never clobbers the prior workspace object.
  const stagedKey = wsStageKey(ws, path);
  const fixed = new Fixed(declared);
  const piping = req.body!.pipeThrough(check).pipeTo(fixed.writable);
  const putting = env.FILES.put(stagedKey, fixed.readable, { httpMetadata: storedMetadata(path) });
  const [a, b] = await Promise.allSettled([piping, putting]);
  if (a.status === 'rejected' || b.status === 'rejected') {
    await env.FILES.delete(stagedKey).catch(() => {});
    const e = a.status === 'rejected' ? a.reason : (b as PromiseRejectedResult).reason;
    if (e instanceof AppError) throw e;
    throw bad(`${path}: the upload broke off (${(e as Error)?.message || e}). Nothing was changed.`, 'Upload the file again.');
  }
  await dw.close();
  const sha = [...new Uint8Array(await digest.digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  const disk = nonWebTail(tail);
  if (disk || (expectSha && sha.slice(0, expectSha.length) !== expectSha.toLowerCase())) {
    await env.FILES.delete(stagedKey).catch(() => {});
    throw disk ? new AppError(400, `${path} is ${disk}, not a web file. This platform hosts web games only.`, 'not_web') : mismatch();
  }
  const latestPrev = await env.DB.prepare('SELECT obj_key FROM files WHERE project_id = ? AND path = ?').bind(ws, path).first<{ obj_key: string | null }>();
  const prevKey = latestPrev ? fileObjectKey(ws, { path, obj_key: latestPrev.obj_key }) : null;
  const row: FileRow = { path, size: declared, sha: sha.slice(0, 32), ctype: storedMetadata(path).contentType, updated_at: now(), obj_key: stagedKey };
  await env.DB.batch([
    env.DB.prepare('INSERT INTO files (project_id, path, size, sha, ctype, updated_at, obj_key) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(project_id, path) DO UPDATE SET size = excluded.size, sha = excluded.sha, ctype = excluded.ctype, updated_at = excluded.updated_at, obj_key = excluded.obj_key')
      .bind(ws, path, row.size, row.sha, row.ctype, row.updated_at, stagedKey),
    env.DB.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').bind(row.updated_at, p.id),
  ]);
  return settle(row, stagedKey, prevKey);
}

/**
 * Ends a sync: verifies every file of the manifest is present with the expected sha. Only when complete (and matching
 * expectedRev when bound to a plan) does `clean` remove files not in the manifest (gcp.json is always kept) and bump
 * the workspace revision. An incomplete or stale commit deletes nothing, preserving the previous valid workspace.
 */
export async function commitSync(env: Env, ws: string, files: PlanFile[], clean: boolean, opts?: { expectedRev?: number }) {
  const want = new Map<string, PlanFile>();
  for (const f of Array.isArray(files) ? files : []) { const path = cleanPath(String(f?.path || '')); if (path) want.set(path, f); }
  if (!want.size) throw bad('files must list the folder, as in the plan.');
  const curRev = await workspaceRev(env, ws);
  const existing = await listFiles(env, ws), have = new Map(existing.map((f) => [f.path, f]));
  const missing: string[] = [], differs: string[] = [];
  for (const [path, f] of want) {
    const cur = have.get(path);
    if (!cur) missing.push(path);
    else if (f.sha && String(f.sha).toLowerCase().slice(0, 32) !== cur.sha) differs.push(path);
  }
  if (opts?.expectedRev !== undefined && curRev !== opts.expectedRev) {
    return { complete: false, stale: true, revision: curRev, missing, differs, removed: [] as string[], files: want.size - missing.length };
  }
  const complete = !missing.length && !differs.length;
  const removed: string[] = [];
  if (clean && complete) {
    for (const f of existing) if (!want.has(f.path) && f.path !== MANIFEST) { await deleteFile(env, ws, f.path); removed.push(f.path); }
  }
  const revision = complete ? await bumpWorkspaceRev(env, ws) : curRev;
  return { complete, stale: false, revision, missing, differs, removed, files: want.size - missing.length };
}

// Folder sync for uploads (create_upload_url, the hearthcade CLI, the console's Upload build card): the client sends
// the folder's manifest (path, size, SHA-256 of every file), the platform answers which files it needs, the client PUTs
// only those, a few at a time, and a commit removes what the folder no longer has. Engine exports are tens of
// megabytes and mostly unchanged between builds (the engine's runtime, untouched textures), and a Worker has 128 MB of
// memory, so nothing here holds a whole folder, and a large file goes to the bucket as a stream.
import { AppError, bad, type Env, type Project } from './env';
import { deleteFile, listFiles, putFile, storedMetadata, wsKey, type FileRow } from './projects';
import { getSettings } from './settings';
import { assertFits, budgetOf, limitOf, type Pending } from './storage';
import { cleanPath, now, readCapped, sha256 } from './util';
// @ts-ignore plain JS module
import { UPLOAD_HEAD, nonWebUpload } from './upload-check.js';
// @ts-ignore plain JS module
import { nonWebTail } from './web-only.js';
import { MANIFEST } from '../web/src/gamemeta';

export interface PlanFile { path: string; size: number; sha?: string }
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
}

/** Files at or above this size are streamed to the bucket; smaller ones are read whole (and checked as one piece). */
export const STREAM_FROM = 4 * 1024 * 1024;
export const MAX_CONCURRENCY = 6;
/** The largest zip the zip upload unpacks: it is held whole in the Worker's memory, so a bigger folder uses the sync. */
export const ZIP_MAX_BYTES = 25 * 1024 * 1024;
const SHA = /^[0-9a-f]{32,64}$/;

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
  return {
    upload: upload.map((f) => f.sent), skip, delete: gone.map((f) => f.path), rejected,
    bytes_to_upload: upload.reduce((n, f) => n + f.size, 0), max_concurrency: MAX_CONCURRENCY,
    pending: { bytes: gone.reduce((n, f) => n + f.size, 0), files: gone.length },
    over: existing.reduce((n, f) => n + f.size, 0) > budgetOf(p, s).bytes || existing.length > budgetOf(p, s).files,
    planned: Object.fromEntries(upload.map((f) => [f.path, f.size])),
  };
}

/**
 * A workspace that is already over its storage holds the leftovers of a sync that never reached its commit (the old
 * build and part of a new one). There is no room to keep those beside yet another build, and nothing can be deployed
 * from it as it is, so the files this plan's commit would delete are deleted now. Returns what was removed.
 */
export async function clearForPlan(env: Env, ws: string, plan: Plan): Promise<string[]> {
  if (!plan.over || !plan.delete.length) return [];
  for (const path of plan.delete) await deleteFile(env, ws, path);
  return plan.delete;
}

/**
 * Writes one file from a request body. Small files (and gcp.json) are read whole and go through putFile, with every
 * check it makes. A large file needs a Content-Length: the storage is checked with it first, then the body streams to
 * the bucket through a check of its first bytes (programs and archives are refused whatever their name, also inside
 * .gz and .br) and a running count, so memory stays at one chunk. What can only be known once the last byte is in (the
 * sha the plan named, a disk image's trailer, other files that arrived meanwhile) is checked then, and a file that
 * fails is taken out again: the workspace never keeps bytes it refused.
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
  const before = await listFiles(env, ws), had = before.find((f) => f.path === path)?.size ?? -1;
  assertFits(s, p, before, [{ path, size }], [], pending);
  // Several PUTs of one sync run at once and each saw the workspace before the others wrote. Once this file is in,
  // the total is looked at again; if the workspace no longer fits, the file that just arrived is the one that goes.
  const settle = async (row: FileRow) => {
    if (!expectSha || size <= had) return row;
    const now = await env.DB.prepare('SELECT COALESCE(SUM(size), 0) AS bytes, COUNT(*) AS files FROM files WHERE project_id = ?').bind(ws).first<{ bytes: number; files: number }>();
    const limit = limitOf(s, p, pending);
    if (!now || (now.bytes <= limit.bytes && now.files <= limit.files)) return row;
    try { assertFits(s, p, (await listFiles(env, ws)).filter((f) => f.path !== path), [{ path, size }], [], pending); }
    catch (e) { await deleteFile(env, ws, path); throw e; }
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
          const what = await nonWebUpload(head.subarray(0, headLen), path, seen >= declared && headLen === seen);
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
  const fixed = new Fixed(declared);
  const piping = req.body!.pipeThrough(check).pipeTo(fixed.writable);
  const putting = env.FILES.put(wsKey(ws, path), fixed.readable, { httpMetadata: storedMetadata(path) });
  const [a, b] = await Promise.allSettled([piping, putting]);
  if (a.status === 'rejected' || b.status === 'rejected') {
    const e = a.status === 'rejected' ? a.reason : (b as PromiseRejectedResult).reason;
    if (e instanceof AppError) throw e;
    throw bad(`${path}: the upload broke off (${(e as Error)?.message || e}). Nothing was changed.`, 'Upload the file again.');
  }
  await dw.close();
  const sha = [...new Uint8Array(await digest.digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  // The object is in the bucket by now, in place of the one this path had. When it is not what was promised, it is
  // removed with its row, so the workspace lists the file as missing instead of holding bytes nobody checked.
  const disk = nonWebTail(tail);
  if (disk || (expectSha && sha.slice(0, expectSha.length) !== expectSha.toLowerCase())) {
    await deleteFile(env, ws, path);
    throw disk ? new AppError(400, `${path} is ${disk}, not a web file. This platform hosts web games only.`, 'not_web') : mismatch();
  }
  const row: FileRow = { path, size: declared, sha: sha.slice(0, 32), ctype: storedMetadata(path).contentType, updated_at: now() };
  await env.DB.batch([
    env.DB.prepare('INSERT INTO files (project_id, path, size, sha, ctype, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(project_id, path) DO UPDATE SET size = excluded.size, sha = excluded.sha, ctype = excluded.ctype, updated_at = excluded.updated_at')
      .bind(ws, path, row.size, row.sha, row.ctype, row.updated_at),
    env.DB.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').bind(row.updated_at, p.id),
  ]);
  return settle(row);
}

/**
 * Ends a sync: with `clean`, deletes the workspace files the folder does not have (gcp.json is kept), and reports any
 * file of the manifest the workspace still lacks or holds with another sha, so the client knows the folder is up.
 */
export async function commitSync(env: Env, ws: string, files: PlanFile[], clean: boolean) {
  const want = new Map<string, PlanFile>();
  for (const f of Array.isArray(files) ? files : []) { const path = cleanPath(String(f?.path || '')); if (path) want.set(path, f); }
  if (!want.size) throw bad('files must list the folder, as in the plan.');
  const existing = await listFiles(env, ws), have = new Map(existing.map((f) => [f.path, f]));
  const missing: string[] = [], differs: string[] = [];
  for (const [path, f] of want) {
    const cur = have.get(path);
    if (!cur) missing.push(path);
    else if (f.sha && String(f.sha).toLowerCase().slice(0, 32) !== cur.sha) differs.push(path);
  }
  const removed: string[] = [];
  if (clean) for (const f of existing) if (!want.has(f.path) && f.path !== MANIFEST) { await deleteFile(env, ws, f.path); removed.push(f.path); }
  return { complete: !missing.length && !differs.length, missing, differs, removed, files: want.size - missing.length };
}

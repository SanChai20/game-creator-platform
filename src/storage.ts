// Per-game storage on the Worker: the budget each game has, refusing changes that do not fit, creators' requests for
// more, and an admin's decisions. The rules themselves are pure (./storage-rules) so tests can run them.
import { AppError, bad, forbidden, notFound, type Env, type Project, type User } from './env';
import { getSettings, type Settings } from './settings';
import { logEvent, listFiles, type FileRow } from './projects';
import { KEEP_SMALL, MB, RUNTIME_LOADING, breakdown, budgetOf, checkChange, mb, storageHint, storageStatus, totalOf, type FileSize } from './storage-rules';
import { now, rid } from './util';
import { triageStorageRequestById } from './ai-triage';

export { budgetOf, mb, MB } from './storage-rules';
export function triageStorageRequest(env: Env, requestId: string) {
  return triageStorageRequestById(env, requestId);
}

/** The storage line for tool answers: used, storage, free, and a warning from 80% used. */
export async function storageLine(env: Env, p: Project, files?: FileSize[]) {
  const s = await getSettings(env);
  return storageStatus(totalOf(files ?? await listFiles(env, p.id)), budgetOf(p, s), s.storage_requests_open);
}

export interface StorageRequest {
  id: string; project_id: string; user_id: string; bytes: number; quota_bytes: number; used_bytes: number; reason: string;
  status: 'pending' | 'approved' | 'denied' | 'withdrawn'; granted_bytes: number | null; note: string | null; decided_by: string | null; decided_at: number | null; created_at: number;
}

/** What a folder sync's commit will delete: those files are still in the workspace while the new ones arrive. */
export interface Pending { bytes: number; files: number }

/** What the workspace may hold right now: the game's storage, plus what a sync under way is about to delete, at most twice the storage. */
export function limitOf(s: Settings, p: Project, pending?: Pending) {
  const b = budgetOf(p, s);
  if (!pending || !(pending.bytes > 0 || pending.files > 0)) return b;
  return { ...b, bytes: Math.min(b.bytes + Math.max(0, pending.bytes), b.bytes * 2), files: Math.min(b.files + Math.max(0, pending.files), b.files * 2) };
}

/**
 * Throws a clear, actionable refusal when writing `writes` and deleting `deletes` would not fit the game's storage.
 * `pending`: a folder sync is under way and its commit deletes that much, so the workspace may hold the old and the
 * new files until then, never more than twice the game's storage.
 */
export function assertFits(s: Settings, p: Project, files: FileSize[], writes: FileSize[], deletes: string[] = [], pending?: Pending) {
  const b = budgetOf(p, s), room = pending && (pending.bytes > 0 || pending.files > 0), limit = limitOf(s, p, pending);
  const r = checkChange(files, writes, deletes, limit);
  if (!r) return;
  const hint = storageHint(s.storage_requests_open);
  if (r.kind === 'file') throw new AppError(413, r.message, 'file_too_large', `Split it, compress it, generate it from code, or load it at run time from a host you control. ${hint}`);
  const commit = 'Another sync of this game is still under way, or one never reached its commit. Run the sync again from its start (plan, PUT, commit): a plan first clears what an unfinished sync left behind.';
  if (r.kind === 'files') throw new AppError(413, room ? `This would bring the game to ${r.after} files before the sync's commit removes the old ones; a game that can hold ${b.files} takes at most ${limit.files} during a sync.` : r.message, 'too_many_files', room ? commit : 'Merge small files (an atlas for sprites, one module bundle for code) or delete unused ones with upload_files {delete}.');
  throw new AppError(413, room ? `This would bring the game's files to ${mb(r.after)} before the sync's commit removes the old ones; a game with ${mb(b.bytes)} of storage takes at most ${mb(limit.bytes)} during a sync.` : r.message, 'storage_full', room ? `${commit} ${hint}` : hint);
}

/** The refusal for a version or workspace that is already over (deploy_preview, publish). Null when it fits. */
export function overBudget(s: Settings, p: Project, bytes: number, files: number): { message: string; hint: string } | null {
  const b = budgetOf(p, s);
  if (bytes > b.bytes) return { message: `The game's files add up to ${mb(bytes)}; this game has ${mb(b.bytes)} of storage.`, hint: storageHint(s.storage_requests_open) };
  if (files > b.files) return { message: `The game has ${files} files; a game can hold ${b.files}.`, hint: 'Merge small files (an atlas for sprites, one module bundle for code) or delete unused ones with upload_files {delete}.' };
  return null;
}

export async function latestRequest(env: Env, pid: string): Promise<StorageRequest | null> {
  return env.DB.prepare('SELECT * FROM storage_requests WHERE project_id = ? ORDER BY created_at DESC LIMIT 1').bind(pid).first<StorageRequest>();
}

const requestView = (r: StorageRequest | null) => r ? {
  status: r.status, asked_for: mb(r.bytes), asked_at: new Date(r.created_at).toISOString(), reason: r.reason,
  ...(r.status === 'approved' ? { granted: mb(r.granted_bytes ?? r.bytes) } : {}), ...(r.note ? { answer: r.note } : {}), ...(r.decided_at ? { decided_at: new Date(r.decided_at).toISOString() } : {}),
} : null;

/** Everything an agent or the console needs about one game's storage. */
export async function storageReport(env: Env, p: Project, files?: FileRow[]) {
  const s = await getSettings(env), rows = files ?? await listFiles(env, p.id), b = budgetOf(p, s), used = totalOf(rows);
  const req = await latestRequest(env, p.id);
  return {
    storage: mb(b.bytes), storage_bytes: b.bytes, used: mb(used), used_bytes: used, free: mb(Math.max(0, b.bytes - used)), free_bytes: Math.max(0, b.bytes - used),
    percent_used: b.bytes ? Math.round((used / b.bytes) * 100) : 100, over: used > b.bytes,
    source: b.source === 'game' ? 'set for this game by the platform' : `the platform default for every game (${mb(s.bundle_max_bytes)})`,
    limits: { largest_file: mb(b.file), files: `${rows.length} of ${b.files}` },
    ...breakdown(rows),
    request: requestView(req),
    can_request: s.storage_requests_open ? { up_to: mb(Math.max(s.storage_max_bytes, b.bytes)), automatic_up_to: s.storage_auto_approve_bytes > 0 ? mb(s.storage_auto_approve_bytes) : 'none: an admin reviews every request' } : 'closed: storage requests are turned off on this platform',
  };
}

export const STORAGE_GUIDE = { keep_small: KEEP_SMALL, runtime_loading: RUNTIME_LOADING };

/** A creator asks for more storage for one game. Approved at once under the automatic limit; otherwise an admin decides. */
export async function requestStorage(env: Env, user: User, p: Project, megabytes: unknown, reason: unknown, actor: string) {
  if (p.status === 'removed') throw forbidden('This project is already deleted or was removed by the platform.');
  const s = await getSettings(env), b = budgetOf(p, s);
  if (!s.storage_requests_open) throw forbidden('Storage requests are turned off on this platform.', storageHint(false));
  const want = Math.round(Number(megabytes) * MB), why = String(reason ?? '').trim();
  if (!Number.isFinite(want) || want <= 0) throw bad('megabytes must be the total storage wanted for the game, in MB (e.g. 80).');
  if (want <= b.bytes) throw bad(`The game already has ${mb(b.bytes)}. megabytes is the new total, not an amount to add.`);
  const max = Math.max(s.storage_max_bytes, b.bytes);
  if (want > max) throw forbidden(`Creators can ask for at most ${mb(max)} for one game.`, storageHint(false));
  if (why.length < 40) throw bad('Explain in reason (at least 40 characters) what needs the space and why generating it from code or loading it at run time does not work for it.', 'game_storage {project} shows where the storage goes now.');
  const used = totalOf(await listFiles(env, p.id)), t = now();
  // one open request per game: a new one replaces it
  await env.DB.prepare("UPDATE storage_requests SET status = 'withdrawn', decided_at = ? WHERE project_id = ? AND status = 'pending'").bind(t, p.id).run();
  const id = rid(12), auto = s.storage_auto_approve_bytes > 0 && want <= s.storage_auto_approve_bytes;
  await env.DB.prepare('INSERT INTO storage_requests (id, project_id, user_id, bytes, quota_bytes, used_bytes, reason, status, granted_bytes, note, decided_by, decided_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(id, p.id, user.id, want, b.bytes, used, why.slice(0, 1000), auto ? 'approved' : 'pending', auto ? want : null, auto ? 'Approved automatically.' : null, auto ? 'auto' : null, auto ? t : null, t).run();
  if (auto) await env.DB.prepare('UPDATE projects SET storage_bytes = ? WHERE id = ?').bind(want, p.id).run();
  else { try { await triageStorageRequestById(env, id).catch(() => null); } catch { /* best-effort */ } }
  await logEvent(env, p.id, 'storage', auto ? `Storage raised to ${mb(want)} (automatic)` : `Asked for ${mb(want)} of storage`, null, actor);
  return auto
    ? { status: 'approved', storage: mb(want), next: 'The game can hold the new amount now. Upload the files, then deploy_preview.' }
    : { status: 'pending', asked_for: mb(want), next: 'An admin reviews the request. game_storage {project} shows its status and the answer. Meanwhile keep building inside the current storage.' };
}

/** An admin sets one game's storage. null returns it to the platform default. */
export async function setGameStorage(env: Env, p: Project, bytes: number | null, actor: string) {
  if (bytes !== null && (!Number.isFinite(bytes) || bytes < 0)) throw bad('Storage must be a positive number of MB, or empty for the platform default.');
  await env.DB.prepare('UPDATE projects SET storage_bytes = ? WHERE id = ?').bind(bytes === null ? null : Math.round(bytes), p.id).run();
  await logEvent(env, p.id, 'storage', bytes === null ? 'Storage set back to the platform default' : `Storage set to ${mb(bytes)} by the platform`, null, actor);
}

/** An admin approves (optionally with a different amount) or denies a request. */
export async function decideRequest(env: Env, admin: User, id: string, approve: boolean, megabytes?: unknown, note?: unknown) {
  const r = await env.DB.prepare('SELECT * FROM storage_requests WHERE id = ?').bind(id).first<StorageRequest>();
  if (!r) throw notFound();
  if (r.status !== 'pending') throw bad('Only a pending request can be decided.');
  const p = await env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(r.project_id).first<Project>();
  if (!p) throw notFound();
  const text = String(note ?? '').trim().slice(0, 500) || null, t = now();
  if (approve) {
    const grant = megabytes !== undefined && megabytes !== null && megabytes !== '' ? Math.round(Number(megabytes) * MB) : r.bytes;
    if (!Number.isFinite(grant) || grant <= 0) throw bad('Enter the storage to grant in MB.');
    await env.DB.batch([
      env.DB.prepare("UPDATE storage_requests SET status = 'approved', granted_bytes = ?, note = ?, decided_by = ?, decided_at = ? WHERE id = ?").bind(grant, text, admin.id, t, id),
      env.DB.prepare('UPDATE projects SET storage_bytes = ? WHERE id = ?').bind(grant, p.id),
    ]);
    await logEvent(env, p.id, 'storage', `Storage request approved: ${mb(grant)}`, null, 'admin');
  } else {
    await env.DB.prepare("UPDATE storage_requests SET status = 'denied', note = ?, decided_by = ?, decided_at = ? WHERE id = ?").bind(text, admin.id, t, id).run();
    await logEvent(env, p.id, 'storage', `Storage request denied${text ? `: ${text}` : ''}`, null, 'admin');
  }
}

/** Withdraws pending storage requests and removes staged R2 uploads left behind when a project is deleted.
 *  `ws/<project>/.obj/` is not only a staging area: a streamed upload (4 MB and over, src/upload-sync.ts) stays there for
 *  good, with files.obj_key pointing at it. Those objects are the project's files, and a deleted project can still be
 *  restored by a platform admin, so only objects no file row points at are removed here (review 2026-12-19 D3). */
export async function cleanupProjectStorage(env: Env, projectId: string): Promise<void> {
  const t = now();
  await env.DB.prepare("UPDATE storage_requests SET status = 'withdrawn', decided_at = ? WHERE project_id = ? AND status = 'pending'")
    .bind(t, projectId).run().catch(() => {});
  if (!env.FILES) return;
  const prefix = `ws/${projectId}/.obj/`;
  const kept = new Set((await env.DB.prepare('SELECT obj_key FROM files WHERE obj_key IS NOT NULL AND substr(obj_key, 1, ?) = ?')
    .bind(prefix.length, prefix).all<{ obj_key: string }>()).results.map((r) => r.obj_key));
  let cursor: string | undefined;
  do {
    const page = await env.FILES.list({ prefix, cursor, limit: 1000 });
    const staged = page.objects.map((o) => o.key).filter((k) => !kept.has(k));
    if (staged.length) await env.FILES.delete(staged);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

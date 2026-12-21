// Checks the games bucket for objects the platform did not write the way it writes them. Until game Workers stopped
// getting a bucket binding, a game's server code could reach the whole bucket; this finds what such code could have
// changed: version files rewritten after their version was frozen, workspace files that differ from their record,
// pictures stored as something other than a picture, and objects under prefixes the platform never writes. The
// platform's own folders that are not a game's files (plugin bundles, assistant texts and conversations, clips,
// feedback pictures) pass when their name has the shape the platform writes there.
// Runs one page of the bucket per call (admin: POST /api/admin/audit/files), so a large bucket is checked in steps.
import type { Env } from './env';
import { parseJson } from './util';

export interface AuditFlag { key: string; problem: string; uploaded?: string; size?: number; type?: string }
const SLACK_MS = 10 * 60 * 1000;   // objects are written just before their record; anything this much later was rewritten
const PICTURE = /^image\/(png|jpeg|webp)$/;
const MOTION: Record<string, string> = { mp4: 'video/mp4', webm: 'video/webm', gif: 'image/gif' };   // src/cover-motion-core.js
const OWN: [RegExp, RegExp, string][] = [
  // a creator's ACP plugin bundle, in chunks (src/acp.ts bundleKey): acp-bundles/<user>/<sha-256>/<chunk>
  [/^acp-bundles\/[a-z0-9_]{3,40}\/[0-9a-f]{64}\/\d{1,4}$/, /^(application\/octet-stream|text\/plain)/, 'plugin bundle chunk'],
  // the assistant's text of the site's public pages, one folder per site build (assistant/src/docs.ts cacheKey, latestKey)
  [/^assistant\/docs\/([0-9a-f]{8,64}|latest)\/[a-z0-9-]{1,60}\.txt$/, /^text\/plain/, 'assistant page text'],
  // a conversation with an assistant (assistant/src/store.ts entriesKey)
  [/^assistant\/sessions\/[a-z0-9_]{3,40}\/as_[0-9a-f]{8,40}\.json$/, /^application\/json/, 'assistant conversation'],
  // a player's clip (src/clips.js)
  [/^clips\/clp_[a-z0-9]{8,30}\.(webm|mp4)$/, /^video\/(webm|mp4)$/, 'clip'],
  // a player's feedback picture and its attachments (src/feedback.ts keyOf)
  [/^feedback\/[a-z0-9]{6,16}\/fb_[a-z0-9]{8,30}(-\d{1,2})?\.(png|jpg)$/, /^image\/(png|jpeg)$/, 'feedback picture'],
];
const OWN_ROOTS = /^(acp-bundles|assistant|clips|feedback)\//;

/** Pure: what is wrong with one object, given what the database says about it. Exported for tests. */
export function auditObject(o: { key: string; size: number; uploaded: number; type?: string },
  version: { created_at: number; files: { path: string; size: number }[]; min?: { at: number; files: { path: string; size: number }[] } | null } | null | undefined,
  workspace: { size: number; updated_at: number } | null | undefined): string | null {
  const k = o.key;
  let m = /^v\/([a-z0-9]{6,16})\/(\d+)\/(.+)$/.exec(k);
  if (m) {
    if (!version) return 'version file with no version record';
    const f = version.files.find((x) => x.path === m![3]);
    if (!f) return 'file is not part of its version';
    if (f.size !== o.size) return `size differs from the version record (${f.size} recorded)`;
    if (o.uploaded > version.created_at + SLACK_MS) return 'written after its version was frozen';
    return null;
  }
  // a player copy (minified, or without inline source maps; src/player-build.js): one the pipeline recorded in its version's manifest
  m = /^pv\/([a-z0-9]{6,16})\/(\d+)\/(.+)$/.exec(k);
  if (m) {
    if (!version) return 'player copy with no version record';
    const f = version.min?.files.find((x) => x.path === m![3]);
    if (!f) return 'player copy its version does not list';
    if (f.size !== o.size) return `size differs from the player copy record (${f.size} recorded)`;
    if (o.uploaded > (version.min?.at || 0) + SLACK_MS) return 'written after its player copies were recorded';
    return null;
  }
  m = /^ws\/([a-z0-9]{6,16})\/(.+)$/.exec(k);
  if (m) {
    if (!workspace) return 'workspace file with no file record';
    if (workspace.size !== o.size) return `size differs from the file record (${workspace.size} recorded)`;
    if (o.uploaded > workspace.updated_at + SLACK_MS) return 'written after its file record';
    return null;
  }
  // a moving cover (src/cover-motion.ts): covers/<game>-v<time>.mp4|webm|gif, stored as that kind of video
  m = /^covers\/[a-z0-9]{6,16}-v[a-z0-9]+\.(mp4|webm|gif)$/.exec(k);
  if (m) return o.type && o.type !== MOTION[m[1]] ? `moving cover stored as ${o.type}` : null;
  if (/^(covers|shots)\//.test(k)) {
    if (!/\.(png|jpe?g|webp)$/.test(k)) return 'picture with a name that is not png, jpg or webp';
    if (o.type && !PICTURE.test(o.type)) return `picture stored as ${o.type}`;
    return null;
  }
  // the platform's own folders that are not a game's files; each is written in one place, in one shape
  for (const [re, types, what] of OWN) if (re.test(k)) return o.type && !types.test(o.type) ? `${what} stored as ${o.type}` : null;
  if (OWN_ROOTS.test(k)) return 'name does not match what the platform writes in this folder';
  return 'object under a prefix the platform never writes';
}

export async function auditFiles(env: Env, cursor?: string, limit = 500): Promise<{ checked: number; flags: AuditFlag[]; cursor: string | null }> {
  const page = await env.FILES.list({ cursor, limit: Math.min(Math.max(limit, 1), 1000), include: ['httpMetadata'] } as R2ListOptions);
  const versions = new Map<string, { created_at: number; files: { path: string; size: number }[]; min?: { at: number; files: { path: string; size: number }[] } | null } | null>();
  const flags: AuditFlag[] = [];
  for (const o of page.objects) {
    let version, workspace;
    const v = /^p?v\/([a-z0-9]{6,16})\/(\d+)\//.exec(o.key);
    if (v) {
      const id = `${v[1]}/${v[2]}`;
      if (!versions.has(id)) {
        const r = await env.DB.prepare('SELECT created_at, files, manifest FROM versions WHERE project_id = ? AND n = ?').bind(v[1], Number(v[2])).first<{ created_at: number; files: string; manifest: string }>();
        versions.set(id, r ? { created_at: r.created_at, files: parseJson(r.files, []), min: parseJson<{ min?: { at: number; files: { path: string; size: number }[] } }>(r.manifest, {}).min || null } : null);
      }
      version = versions.get(id);
    }
    const w = /^ws\/([a-z0-9]{6,16})\/(.+)$/.exec(o.key);
    if (w) workspace = await env.DB.prepare('SELECT size, updated_at FROM files WHERE (project_id = ? AND path = ?) OR obj_key = ?').bind(w[1], w[2], o.key).first<{ size: number; updated_at: number }>();
    const type = o.httpMetadata?.contentType, uploaded = o.uploaded.getTime();
    const problem = auditObject({ key: o.key, size: o.size, uploaded, type }, version, workspace);
    if (problem) flags.push({ key: o.key, problem, uploaded: o.uploaded.toISOString(), size: o.size, type });
  }
  return { checked: page.objects.length, flags, cursor: page.truncated ? page.cursor : null };
}

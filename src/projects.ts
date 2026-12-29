// Projects, workspace files, static checks and version snapshots. Used by the MCP tools and the console API.
import { guardListing, reindexTitle, shouldModerateListing } from './originality-check';
import { AppError, bad, forbidden, notFound, type Env, type Project, type User, type Version } from './env';
import { requireSeller } from './earnings';
import { requireMonetizationLicense } from './license';
import { getSettings } from './settings';
import { saleOf } from './sales';
import { assertFits, overBudget } from './storage';
import { THREE_VERSION } from './generated/runtime-source';
import { hasConflictMarkers } from './collab-core';
import { cleanPath, encodingOf, isText, kindOfText, now, parseJson, rid, sha256, slugify, typeOf } from './util';

import { WEB_ONLY_HINT, nonWebPage, nonWebTail } from './web-only.js';
// @ts-ignore plain JS module
import { UPLOAD_HEAD, inflateStart, inflateText, nonWebUpload } from './upload-check.js';
// @ts-ignore plain JS module
import { detectEngine, engineRecord } from './engine-detect.js';
import { regionBlockedRefs, regionWarning } from './region-hosts.js';
// @ts-ignore plain JS module
import { botContract, botIssues } from './bot-contract.js';
import { checkStandards, findingLine } from './standards.js';
import { deviceProblems } from './platform-requirements.js';
// @ts-ignore plain JS module
import { parseAchievements } from './achievements.js';
// @ts-ignore plain JS module
import { parseLeaderboards, parseServices } from './server-services.js';
// @ts-ignore plain JS module
import { parseFunnel } from './events.js';
// @ts-ignore plain JS module shared with the tests
import { deviceIssues } from './device-checks.js';
import { resolveRef, scanHtml, scriptKind } from './html-scan.js';
import { bytesOf, isDebugMap, isSourceMapText, MAX_SCAN_FILE, OTHER_MAP, planPlayerCopies, textKind, wantsMinify } from './player-build.js';
// @ts-ignore plain JS module
import { computeCheckBundle, computeScanHtml } from './compute-client.js';
import {
  buildCompat,
  buildControls,
  buildMeta,
  genreTags,
  genresOf,
  normGenre,
  GENRES,
  listingLangCode,
  parseListings,
  MAX_TAGS,
  normalizeStoredTags,
  parseTags,
  TAG_GROUPS,
  tagsOnly,
  type Compat,
  type CompatIssue,
  type TouchControls,
  type Genre,
  type MetaIssue,
  type MetaRecord,
  type TagIssue,
} from './contracts/game';
import { hasDesignedCover, mergeListingText } from './listing';

export const wsKey = (pid: string, path: string) => `ws/${pid}/${path}`;
export const wsStageKey = (pid: string, path: string, token = rid(12)) => `ws/${pid}/.obj/${token}/${path}`;
export const fileObjectKey = (ws: string, row: { path: string; obj_key?: string | null }) => row.obj_key || wsKey(ws, row.path);
export const verKey = (pid: string, n: number, path: string) => `v/${pid}/${n}/${path}`;

export async function workspaceRev(env: Env, ws: string): Promise<number> {
  const row = await env.DB.prepare('SELECT rev FROM workspace_revs WHERE ws = ?').bind(ws).first<{ rev: number }>();
  return row?.rev ?? 0;
}

export async function bumpWorkspaceRev(env: Env, ws: string): Promise<number> {
  const t = now();
  await env.DB.prepare('INSERT INTO workspace_revs (ws, rev, updated_at) VALUES (?, 1, ?) ON CONFLICT(ws) DO UPDATE SET rev = rev + 1, updated_at = excluded.updated_at')
    .bind(ws, t).run();
  return workspaceRev(env, ws);
}

export async function logEvent(env: Env, pid: string, kind: string, detail = '', version: number | null = null, actor = 'system') {
  await env.DB.prepare('INSERT INTO events (project_id, kind, detail, version, actor, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(pid, kind, detail.slice(0, 500), version, actor.slice(0, 80), now()).run();
}

export async function getProject(env: Env, idOrSlug: string): Promise<Project | null> {
  // an id always wins over a slug, so a game whose address happens to spell another game's id can never shadow it
  return (await env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(idOrSlug).first<Project>())
    || env.DB.prepare('SELECT * FROM projects WHERE slug = ?').bind(idOrSlug).first<Project>();
}
export async function ownedProject(env: Env, user: User, idOrSlug: string): Promise<Project> {
  const p = await getProject(env, idOrSlug);
  if (!p || p.status === 'removed') throw notFound(`No project "${idOrSlug}". Call list_projects to see yours.`);
  // a platform admin is not the owner of other people's projects (audit R02): they act from the admin site
  if (p.owner_id !== user.id) throw forbidden('That project belongs to someone else.');
  return p;
}

/** Active non-disqualified official jam entry whose results are not yet frozen (null if none). */
export async function activeOfficialJamEntry(env: Env, projectId: string): Promise<{ jam_id: string; slug: string; title: string; ends_at: number; voting_ends_at: number | null; results_status: string } | null> {
  return env.DB.prepare(
    `SELECT j.id AS jam_id, j.slug, j.title, j.ends_at, j.voting_ends_at, j.results_status
     FROM jam_entries e
     JOIN jams j ON j.id = e.jam_id
     WHERE e.project_id = ?1
       AND e.disqualified_at IS NULL
       AND j.status = 'active'
       AND j.kind = 'jam'
       AND j.featured = 1
       AND j.results_status != 'frozen'
     ORDER BY j.ends_at DESC
     LIMIT 1`
  ).bind(projectId).first();
}

/** SQL (?1 = now): an entry of projects.id that keeps the game free: an active game jam before voting ends, or an official
 *  one before its results are frozen (AGENTS.md "Game Jam free-only rule"). Used as a guard on the price write itself, so
 *  an entry and a price change that race each other can never both succeed (review 2026-12-20). */
export const JAM_FREE_LOCK = `EXISTS (SELECT 1 FROM jam_entries je JOIN jams jj ON jj.id = je.jam_id
  WHERE je.project_id = projects.id AND je.disqualified_at IS NULL AND jj.kind = 'jam' AND jj.status = 'active' AND jj.results_status != 'frozen'
    AND (jj.featured = 1 OR jj.voting_ends_at > ?1))`;

/** Whether the account may create a new project now: always, unless the admin setting creator_fee_for_projects asks for
 *  a creator license (or an official jam's free entry pass). The one rule create_project and get_started both read. */
export async function canCreateProject(env: Env, user: Pick<User, 'id' | 'creator'>, s?: Awaited<ReturnType<typeof getSettings>>): Promise<boolean> {
  const st = s || await getSettings(env);
  if (!st.creator_fee_for_projects || user.creator) return true;
  return !!(await env.DB.prepare(
    `SELECT 1 FROM jam_publish_passes jp JOIN jams j ON j.id = jp.jam_id
     WHERE jp.user_id = ?1 AND jp.status = 'issued' AND jp.project_id IS NULL AND jp.expires_at > ?2
       AND j.featured = 1 AND j.allow_free_entry = 1 AND j.status = 'active' AND j.ends_at > ?2
     LIMIT 1`
  ).bind(user.id, now()).first());
}

export async function createProject(env: Env, user: User, input: { title: string; slug?: string; tagline?: string; description?: string; tags?: string[] }, actor = 'console'): Promise<Project> {
  const s = await getSettings(env);
  if (!(await canCreateProject(env, user, s))) throw forbidden('A valid creator license is required before creating projects.', 'Call get_started to see the account status and where the user gets a license.');
  const title = String(input.title || '').replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 80);
  if (title.length < 2) throw bad('title must be at least 2 characters.');
  const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM projects WHERE owner_id = ? AND status != 'removed'").bind(user.id).first<{ n: number }>();
  if ((count?.n || 0) >= s.projects_per_user) throw forbidden(`Project limit reached (${s.projects_per_user}).`);
  let slug = slugify(input.slug || title) || 'game';
  if (slug.length < 3) slug = `${slug}-game`;
  if (await env.DB.prepare('SELECT 1 FROM projects WHERE slug = ?1 OR id = ?1').bind(slug).first()) slug = `${slug.slice(0, 40)}-${rid(4)}`;
  const id = rid(10), t = now();
  await env.DB.prepare('INSERT INTO projects (id, owner_id, slug, title, tagline, description, tags, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(id, user.id, slug, title, String(input.tagline || '').slice(0, 140), String(input.description || '').slice(0, 4000), JSON.stringify(chooseTags(input.tags)), t, t).run();
  await logEvent(env, id, 'created', title, null, actor);
  return (await getProject(env, id))!;
}
/** The platform tag list, grouped, for refusals and tool descriptions. */
export const TAG_LIST_TEXT = Object.entries(TAG_GROUPS).map(([g, l]) => `${g}: ${l.join(', ')}`).join('; ');
const tagRefusal = (unknown: TagIssue[]) => bad(
  `Tags come from the platform list. ${unknown.map((u) => `"${u.word}" is not on it${u.suggestions.length ? ` (closest: ${u.suggestions.join(', ')})` : ''}`).join('; ')}.`,
  `Pick up to ${MAX_TAGS} that describe the game. ${TAG_LIST_TEXT}. Genres (${GENRES.join(', ')}) go in genre and genres.`);
/** Tags an agent chose: on the platform list or refused. Genres named among them lead, the first as the primary genre. */
export function chooseTags(raw: unknown): string[] {
  const r = parseTags(raw);
  if (r.unknown.length) throw tagRefusal(r.unknown);
  if (r.tags.length > MAX_TAGS) throw bad(`At most ${MAX_TAGS} tags besides the genres (got ${r.tags.length}).`, 'Keep the ones a player would filter by.');
  return r.genres.length ? genreTags(r.genres[0], r.genres.slice(1, 3), r.tags) : r.tags;
}

/**
 * Appended to the write of a listing change (text or a cover) made without review because the game was not yet released or
 * announced when it was read: the write lands only while that is still so (moderation review 2026-12-21).
 */
export const STILL_UNRELEASED = ' AND live_version IS NULL AND published_at IS NULL AND coming_soon_at IS NULL';
/** The answer when a game went live while an unreviewed listing change was being saved: saving again reviews it. */
export const wentLiveMeanwhile = () => new AppError(409, 'The game went live while this change was being saved, so it was not saved. Save it again: a released game\'s listing is reviewed before it is stored.', 'went_live_meanwhile');

/**
 * Changes a project's listing_i18n (the listing in other languages, with each language's covers) by reading it, applying
 * `change` and writing it back only while nobody else changed it in between; on a clash it reads again and applies the
 * change again. Two editors saving different languages at once both keep their language.
 */
export async function editListingI18n(env: Env, pid: string, change: (cur: Record<string, Record<string, string>>) => void, unreviewed = false): Promise<Record<string, Record<string, string>>> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const row = await env.DB.prepare('SELECT listing_i18n, live_version, published_at, coming_soon_at FROM projects WHERE id = ?').bind(pid).first<{ listing_i18n: string | null; live_version: number | null; published_at: number | null; coming_soon_at: number | null }>();
    // `unreviewed`: the change was not reviewed because the game was unreleased when it was read (covers per language)
    if (unreviewed && row && shouldModerateListing(row)) throw wentLiveMeanwhile();
    const was = row?.listing_i18n ?? null, cur = parseJson<Record<string, Record<string, string>>>(was || '{}', {});
    change(cur);
    const r = await env.DB.prepare(`UPDATE projects SET listing_i18n = ? WHERE id = ? AND listing_i18n IS ?${unreviewed ? STILL_UNRELEASED : ''}`).bind(JSON.stringify(cur), pid, was).run();
    if (r.meta?.changes) return cur;
  }
  throw new AppError(409, 'The listing was changed by someone else at the same time. Try again.', 'conflict');
}

export async function updateProjectMeta(env: Env, p: Project, input: Record<string, unknown>): Promise<void> {
  for (let attempt = 0; attempt < 8; attempt++) {
    if (await updateProjectMetaOnce(env, p, input)) return;
    // listing_i18n changed since p was read (another editor saved a language): merge into what is stored now
    p = (await getProject(env, p.id)) || p;
  }
  throw new AppError(409, 'The listing was changed by someone else at the same time. Try again.', 'conflict');
}

/** One attempt; false when listing_i18n changed since `p` was read, so nothing was written. */
async function updateProjectMetaOnce(env: Env, p: Project, input: Record<string, unknown>): Promise<boolean> {
  const sets: string[] = [], vals: unknown[] = [];
  const put = (col: string, v: unknown) => { sets.push(`${col} = ?`); vals.push(v); };
  const cleanTitle = typeof input.title === 'string' ? input.title.replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 80) : undefined;
  if (cleanTitle !== undefined && cleanTitle.length >= 2) put('title', cleanTitle);
  if (typeof input.tagline === 'string') put('tagline', input.tagline.slice(0, 140));
  if (typeof input.description === 'string') put('description', input.description.slice(0, 5000));
  if (typeof input.controls === 'string') put('controls', input.controls.slice(0, 1000));
  // Genres: the primary genre is the first tag (the store groups games by it), then up to two secondary genres, then
  // tags from the platform list. Tags a game carried before the list existed are mapped or dropped when it next changes.
  let tags: string[] | null = null, tagGenres: Genre[] = [];
  const stored = normalizeStoredTags(JSON.parse(p.tags || '[]'));
  if (input.tags !== undefined) {
    const r = parseTags(input.tags);
    if (r.unknown.length) throw tagRefusal(r.unknown);
    if (r.tags.length > MAX_TAGS) throw bad(`At most ${MAX_TAGS} tags besides the genres (got ${r.tags.length}).`, 'Keep the ones a player would filter by.');
    tags = r.tags; tagGenres = r.genres;
    const cur = genresOf(stored), primary = cur.primary ?? tagGenres[0];
    if (primary && input.genre === undefined && input.genres === undefined) tags = genreTags(primary, tagGenres.length ? tagGenres.filter((g) => g !== primary) : cur.secondary, r.tags);
  }
  if (input.genre !== undefined || input.genres !== undefined) {
    const cur = genresOf(stored);
    const primary = input.genre !== undefined ? normGenre(input.genre) : cur.primary ?? tagGenres[0] ?? null;
    if (input.genre !== undefined && !primary) throw bad(`genre "${input.genre}" is not one of the platform genres.`, `Genres: ${GENRES.join(', ')}. Put anything more specific in tags.`);
    const secondary: Genre[] = [];
    for (const g of Array.isArray(input.genres) ? input.genres : input.genres === undefined ? (tagGenres.length ? tagGenres.filter((x) => x !== primary) : cur.secondary) : []) { const n = normGenre(g); if (!n) throw bad(`"${g}" in genres is not one of the platform genres.`, `Genres: ${GENRES.join(', ')}.`); if (!secondary.includes(n)) secondary.push(n); }
    if (secondary.length > 2) throw bad('At most two secondary genres.');
    if (!primary) throw bad('Set genre (the primary genre) before secondary genres.');
    const free = tagsOnly(tags ?? stored);
    tags = genreTags(primary, secondary, free);
  }
  if (tags) put('tags', JSON.stringify(tags));
  if (input.listing_translations !== undefined) {
    const parsed = parseListings(input.listing_translations);
    const errs = parsed.issues.filter((i) => i.level === 'error');
    if (errs.length) throw bad(errs.map((i) => i.message + (i.hint ? ` ${i.hint}` : '')).join(' · '));
    put('listing_i18n', JSON.stringify(mergeListingText(JSON.parse(p.listing_i18n || '{}'), parsed.value)));
  }
  // the language the project's own listing (title, tagline, description, controls, cover) is written in
  if (input.listing_language !== undefined) {
    if (input.listing_language === null || input.listing_language === '') put('listing_lang', null);
    else {
      const l = listingLangCode(input.listing_language);
      if (!l) throw bad(`listing_language "${input.listing_language}" is not a language code.`, 'Use the language the title, tagline and description are written in: en, zh, zh-TW, ja, ko, es (or another BCP 47 code).');
      put('listing_lang', l);
    }
  }
  if (input.price_cents !== undefined) {
    const s = await getSettings(env), price = Math.round(Number(input.price_cents));
    if (!Number.isFinite(price) || price < 0) throw bad('price_cents must be 0 (free) or a positive number of pence (GBP, e.g. 499 = £4.99).');
    if (price > 0) {
      if (!s.paid_games_enabled) throw forbidden('Paid games are turned off on this platform. Set price_cents to 0.');
      if (price < s.game_price_min_cents || price > s.game_price_max_cents) throw bad(`A paid game must cost between ${s.game_price_min_cents} and ${s.game_price_max_cents} pence (GBP). Use 0 for a free game.`);
      const jam = await activeOfficialJamEntry(env, p.id);
      if (jam) {
        throw new AppError(409, `This game is entered in the official jam "${jam.title}" and must stay free until the jam results are frozen.`, 'jam_free_entry');
      }
      const activeJam = await env.DB.prepare(
        "SELECT j.title FROM jam_entries e JOIN jams j ON j.id = e.jam_id WHERE e.project_id = ? AND e.disqualified_at IS NULL AND j.kind = 'jam' AND j.status = 'active' AND j.results_status != 'frozen' AND j.voting_ends_at > ? LIMIT 1",
      ).bind(p.id, now()).first<{ title: string }>();
      if (activeJam) throw new AppError(409, 'This game is entered in an active game jam and must stay free until voting ends.', 'jam_free_only');
      // active creators with a valid creator license and not barred by sanctions or a serious risk finding can price immediately; payout details are only needed to withdraw
      if (price !== p.price_cents) {
        await requireMonetizationLicense(env, p.owner_id, 'A valid creator license is required to sell paid games.');
        await requireSeller(env, p.owner_id);
      }
    }
    if (price !== p.price_cents) {
      // The regular price is the struck-through "was" price of a running sale, so it stays put until the sale ends;
      // a price that goes up starts the wait before the next sale (src/sales.ts). That includes going from free to paid
      // (audit H4): a price nobody was ever charged cannot be struck through as the "was" price the same day.
      if (saleOf(p)) throw bad('This game is on sale. End the sale before changing its regular price.');
      if (price > p.price_cents) put('price_raised_at', now());
    }
    put('price_cents', price);
  }
  if (input.trial_minutes !== undefined && input.trial_minutes !== null) {
    const s = await getSettings(env), mins = Math.round(Number(input.trial_minutes));
    if (!Number.isFinite(mins) || mins < 0) throw bad('trial_minutes must be 0 (no free trial) or a whole number of minutes.');
    if (mins > 0) {
      if (!s.trials_enabled) throw forbidden('Free trials are turned off on this platform. Set trial_minutes to 0.');
      if (mins > s.trial_max_minutes) throw bad(`A free trial can be at most ${s.trial_max_minutes} minutes.`);
      const price = input.price_cents !== undefined ? Math.round(Number(input.price_cents)) : p.price_cents;
      if (!(price > 0)) throw bad('Only a paid game can have a free trial. Set a price first (price_cents), then the trial.');
      if (mins !== (p.trial_minutes || 0)) {
        await requireMonetizationLicense(env, p.owner_id, 'A valid creator license is required to sell paid games.');
      }
    }
    put('trial_minutes', mins);
  }
  if (!sets.length) return true;
  // a released game's listing is checked before it changes, as a release checks it (audit H5)
  const title = cleanTitle !== undefined && cleanTitle.length >= 2 ? cleanTitle : undefined;
  const tagline = typeof input.tagline === 'string' ? input.tagline.slice(0, 140) : undefined;
  const description = typeof input.description === 'string' ? input.description.slice(0, 5000) : undefined;
  const controls = typeof input.controls === 'string' ? input.controls.slice(0, 1000) : undefined;
  const translations = input.listing_translations && typeof input.listing_translations === 'object'
    ? Object.values(input.listing_translations as Record<string, Record<string, unknown> | null>).flatMap((v) => (v ? Object.values(v).filter((x) => typeof x === 'string') : [])).join(' · ') : undefined;
  await guardListing(env, p, { title, tagline, description, controls, translations });
  put('updated_at', now());
  // listing_i18n is merged per language from what p held: written only while it still holds that
  const i18n = input.listing_translations !== undefined;
  // a price above zero is written only while no jam entry keeps the game free (an entry made since the check above loses
  // the race to nothing: the jam's own write checks the price the same way)
  const paidWrite = input.price_cents !== undefined && Math.round(Number(input.price_cents)) > 0 && Math.round(Number(input.price_cents)) !== p.price_cents;
  const jamGuard = paidWrite ? ` AND NOT ${JAM_FREE_LOCK.replace(/\?1/g, String(now()))}` : '';
  // A listing change to a game not yet released or announced is saved without review (the release gate reviews it), so it
  // is written only while the game is still that: one that went live since `p` was read is read again and reviewed like
  // any released game's listing (moderation review 2026-12-21: a stale draft write landed after the first release)
  const listingWrite = title !== undefined || tagline !== undefined || description !== undefined || controls !== undefined || i18n;
  const draftGuard = listingWrite && !shouldModerateListing(p) ? STILL_UNRELEASED : '';
  const w = await env.DB.prepare(`UPDATE projects SET ${sets.join(', ')} WHERE id = ?${i18n ? ' AND listing_i18n IS ?' : ''}${draftGuard}${jamGuard}`).bind(...vals, p.id, ...(i18n ? [p.listing_i18n ?? null] : [])).run();
  if (paidWrite && !w.meta?.changes) {
    const locked = await env.DB.prepare(`SELECT 1 AS x FROM projects WHERE id = ?2 AND ${JAM_FREE_LOCK}`).bind(now(), p.id).first();
    if (locked) throw new AppError(409, 'This game is entered in an active game jam and must stay free until voting ends.', 'jam_free_only');
  }
  if ((i18n || draftGuard) && !w.meta?.changes) return false;
  if ((title !== undefined && title !== p.title) || (tagline !== undefined && tagline !== p.tagline)) await reindexTitle(env, p, { title: title ?? p.title, tagline: tagline ?? p.tagline });
  // A released free game that starts to cost money keeps everyone who already had it (audit M12): each signed-in player
  // who played it or added it to their library gets it at no charge, as a $0 purchase on record (provider 'kept').
  const price = input.price_cents !== undefined ? Math.round(Number(input.price_cents)) : p.price_cents;
  if (price > 0 && !(p.price_cents > 0) && (p.live_version || p.published_at)) await keepFreePlayers(env, p);
  return true;
}

/** The $0 purchases that keep a free game with the players who had it, when it becomes paid. */
export async function keepFreePlayers(env: Env, p: Pick<Project, 'id' | 'owner_id'>, t = now()) {
  const who = `SELECT user_id FROM player_games WHERE project_id = ?1 UNION SELECT user_id FROM library_games WHERE project_id = ?1`;
  await env.DB.prepare(`INSERT OR IGNORE INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, status, created_at)
      SELECT 'pur_k' || lower(hex(randomblob(9))), w.user_id, ?1, ?2, 0, 0, 0, 'kept', 'kept:' || ?1 || ':' || w.user_id, 'paid', ?3
      FROM (${who}) w JOIN users u ON u.id = w.user_id
      WHERE w.user_id != ?2 AND u.status = 'active' AND NOT EXISTS (SELECT 1 FROM purchases x WHERE x.user_id = w.user_id AND x.project_id = ?1 AND x.status = 'paid')`).bind(p.id, p.owner_id, t).run();
}

// ---------------------------------------------------------------------------------------------
// Workspace files
// ---------------------------------------------------------------------------------------------
export interface FileRow { path: string; size: number; sha: string; ctype: string; updated_at: number; obj_key?: string | null }

export async function listFiles(env: Env, pid: string): Promise<FileRow[]> {
  return (await env.DB.prepare('SELECT path, size, sha, ctype, updated_at, obj_key FROM files WHERE project_id = ? ORDER BY path').bind(pid).all<FileRow>()).results;
}

/**
 * Writes one workspace file. `budgetChecked`: the caller already checked the whole change against the game's storage.
 * `ws`: the workspace, the project id for main or "<project>~<branch id>" for a branch (src/collab.ts).
 */
export async function putFile(env: Env, p: Project, rawPath: string, bytes: Uint8Array, budgetChecked = false, ws: string = p.id): Promise<FileRow> {
  const s = await getSettings(env);
  const path = cleanPath(rawPath);
  if (!path) throw bad(`Path not allowed: "${rawPath}".`, `Use relative paths like "index.html" or "src/game.js" with a web file extension (html, js, css, json, png, jpg, webp, svg, mp3, ogg, wav, glb, wasm, woff2, data, pck, …). ${WEB_ONLY_HINT}`);
  // the start of the file says what it is (also inside .gz and .br); a disk image is known by how it ends
  const what = await nonWebUpload(bytes.subarray(0, UPLOAD_HEAD), path, bytes.byteLength <= UPLOAD_HEAD, { compute: env.COMPUTE }) || (bytes.byteLength > UPLOAD_HEAD ? nonWebTail(bytes.subarray(-512)) : null);
  if (what) throw bad(`${path} is ${what}, not a web file. This platform hosts web games only.`, WEB_ONLY_HINT);
  if (!budgetChecked) assertFits(s, p, await listFiles(env, ws), [{ path, size: bytes.byteLength }]);
  const prev = await env.DB.prepare('SELECT obj_key FROM files WHERE project_id = ? AND path = ?').bind(ws, path).first<{ obj_key: string | null }>();
  const key = wsKey(ws, path);
  const row: FileRow = { path, size: bytes.byteLength, sha: (await sha256(bytes)).slice(0, 32), ctype: typeOf(path) || 'application/octet-stream', updated_at: now(), obj_key: null };
  await env.FILES.put(key, bytes, { httpMetadata: storedMetadata(path) });
  await env.DB.batch([
    env.DB.prepare('INSERT INTO files (project_id, path, size, sha, ctype, updated_at, obj_key) VALUES (?, ?, ?, ?, ?, ?, NULL) ON CONFLICT(project_id, path) DO UPDATE SET size = excluded.size, sha = excluded.sha, ctype = excluded.ctype, updated_at = excluded.updated_at, obj_key = NULL')
      .bind(ws, path, row.size, row.sha, row.ctype, row.updated_at),
    env.DB.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').bind(row.updated_at, p.id),
  ]);
  if (prev?.obj_key && prev.obj_key !== key) await env.FILES.delete(prev.obj_key).catch(() => {});
  return row;
}

/** How a workspace file is stored: its logical Content-Type, and the Content-Encoding of a precompressed file (served as
    is; the runtime takes both from the path, this keeps the bucket self-describing). */
export function storedMetadata(path: string): { contentType: string; contentEncoding?: string } {
  const enc = encodingOf(path);
  return { contentType: typeOf(path) || 'application/octet-stream', ...(enc ? { contentEncoding: enc } : {}) };
}

export async function readFile(env: Env, pid: string, path: string): Promise<{ row: FileRow; bytes: Uint8Array }> {
  const row = await env.DB.prepare('SELECT path, size, sha, ctype, updated_at, obj_key FROM files WHERE project_id = ? AND path = ?').bind(pid, path).first<FileRow>();
  const obj = row && await env.FILES.get(fileObjectKey(pid, row));
  if (!row || !obj) throw notFound(`No file "${path}" in this project. Call list_files.`);
  return { row, bytes: new Uint8Array(await obj.arrayBuffer()) };
}

export async function deleteFile(env: Env, pid: string, path: string): Promise<boolean> {
  const existing = await env.DB.prepare('SELECT obj_key FROM files WHERE project_id = ? AND path = ?').bind(pid, path).first<{ obj_key: string | null }>();
  const r = await env.DB.prepare('DELETE FROM files WHERE project_id = ? AND path = ?').bind(pid, path).run();
  await env.FILES.delete(existing?.obj_key || wsKey(pid, path));
  return (r.meta.changes || 0) > 0;
}

export async function assetJson<T>(env: Env, path: string): Promise<T> {
  const r = await env.ASSETS.fetch(new Request('https://assets.local' + path));
  if (!r.ok) throw new AppError(500, `Missing platform asset ${path}`);
  return r.json<T>();
}
export async function assetText(env: Env, path: string): Promise<string | null> {
  const r = await env.ASSETS.fetch(new Request('https://assets.local' + path));
  if (!r.ok || (r.headers.get('content-type') || '').includes('text/html') && !path.endsWith('.html')) return null;
  return r.text();
}

// ---------------------------------------------------------------------------------------------
// Manifest + import map
// ---------------------------------------------------------------------------------------------
export interface Manifest {
  imports: Record<string, string>;
  three: string;
  orientation?: string;
  usesWebGPU?: boolean;
  minSafari?: number;            // the oldest Safari (iPhone, iPad) that can load all of the code, when newer than the baseline (src/device-checks.js)
  hasServer?: boolean;
  hasMatch?: boolean;            // server/match.js: server-run matches
  bots?: { online: boolean; match: boolean; room: boolean; invites: boolean; file: boolean; hooks: { think: boolean; actions: boolean; room: boolean; invite: boolean } };   // the test-bot contract (bot-contract.js)
  /** What this version needs from the player's browser: declared in gcp.json "requirements", merged with what the code shows. */
  compat?: Compat;
  /** The build layer of the game metadata: languages, players, session, progress, accessibility, content and the age rating. */
  meta?: MetaRecord;
  /** On-screen controls for touch screens: gcp.json "controls" laid over the keys found in the code. */
  controls?: TouchControls;
  /** Achievements this version declares (gcp.json "achievements", src/achievements.js). */
  /** Custom event names in funnel order (gcp.json "funnel", src/events.js), for the console's analytics. */
  funnel?: string[];
  /** Player-made levels (src/levels.js): gcp.json "levels": true, or code that calls GCP.levels.publish. */
  levels?: boolean;
  /** The engine that exported the build (src/engine-detect.js): autoAdapt when the runtime adapter hooks GCP.ready() for it. */
  engine?: { id: string; name: string; majorVersion?: string; autoAdapt: boolean; isolation: 'none' | 'require-corp'; usesWasm: boolean; compression: string[]; usesServiceWorker?: boolean; wasmBytes?: number };
  /** "require-corp": the game needs threads, so it and its play page are served cross-origin isolated (COOP/COEP). */
  isolation?: 'none' | 'require-corp';
  /** gcp.json "services": the boards, stats and achievements only server code writes (src/server-services.js). */
  serverOnly?: { all?: true; boards?: string[]; stats?: string[]; achievements?: string[] };
  /** gcp.json "leaderboards": the boards the page writes and their order (src/server-services.js parseLeaderboards). */
  boards?: { name: string; prefix: boolean; asc: boolean }[];
  achievements?: { id: string; name: string | Record<string, string>; description?: string | Record<string, string>; hidden?: boolean; stat?: string; goal?: number }[];
  /** Players get minified copies of the game's own scripts (src/player-build.js): true for every version deployed since
      minifying became the default, unless gcp.json "publish": { "minify": false }; absent in older versions (not minified). */
  minify?: boolean;
  /** Source maps under a name other than *.js.map / *.css.map, found by their content: never served to players. */
  debugMaps?: string[];
  /** gcp.json "publish": { "keep": [...] }: files players get byte for byte (patterns with * and **). */
  keep?: string[];
  /** The player copies made for this version by the pipeline: their paths and sizes, and when they were written. */
  min?: { at: number; files: { path: string; size: number }[]; saved: number; skipped: number; kept?: { why: string; paths: string[] }[] };
  /** Declared external HTTPS/WSS origins the game page is permitted to connect to (gcp.json "network": { "connect": [...] }). */
  network?: { connect: string[] };
}

const MAX_NETWORK_ORIGINS = 16;

function isPrivateOrLocalHost(rawHost: string): boolean {
  const h = rawHost.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.home.arpa')) return true;
  // IPv6 literals (contains ':')
  if (h.includes(':')) {
    if (h === '::1' || h === '::' || h === '0:0:0:0:0:0:0:1' || h === '0:0:0:0:0:0:0:0') return true;
    // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
    const v4m = h.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
    if (v4m) return isPrivateOrLocalHost(v4m[1]);
    const v4hex = h.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
    if (v4hex) {
      const hi = parseInt(v4hex[1], 16), lo = parseInt(v4hex[2], 16);
      return isPrivateOrLocalHost(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`);
    }
    const first = h.split(':')[0];
    const n = parseInt(first || '0', 16);
    if (first && Number.isFinite(n)) {
      if ((n & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
      if ((n & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
      if ((n & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    }
    return true; // reject raw IPv6 literals for external game origins
  }
  // IPv4 literals
  const ipv4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (!h.includes('.')) return true; // single-label internal hostname
  return false;
}

function hostMatchesDomain(host: string, domain: string): boolean {
  const h = host.toLowerCase().replace(/\.+$/, '');
  const d = domain.toLowerCase().replace(/^\*\./, '').replace(/\.+$/, '');
  return !!d && (h === d || h.endsWith('.' + d));
}

function extractDomainHost(val: string | undefined | null): string {
  const s = String(val || '').trim().toLowerCase();
  if (!s) return '';
  try { if (s.includes('://')) return new URL(s).hostname.toLowerCase().replace(/\.+$/, ''); } catch {}
  return s.replace(/^\*\./, '').replace(/\/.*$/, '').replace(/:\d+$/, '').replace(/\.+$/, '');
}

interface NetworkCheckOpts {
  platformHosts?: string[];
  blockedHosts?: string[];
}

export function parseNetworkOrigins(raw: unknown, origin: string, opts: NetworkCheckOpts = {}): { connect: string[]; issues: { message: string; hint?: string }[] } {
  const m = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const net = m.network && typeof m.network === 'object' && !Array.isArray(m.network) ? m.network as Record<string, unknown> : null;
  const issues: { message: string; hint?: string }[] = [];
  if (m.network !== undefined && !net) {
    issues.push({ message: 'gcp.json "network" must be an object like { "connect": ["https://assets.example.com"] }.', hint: 'Declare external HTTPS/WSS origins under "network": { "connect": ["https://..."] }.' });
    return { connect: [], issues };
  }
  const rawList: unknown[] = [];
  let sawField = false;
  for (const candidate of [net?.connect, net?.origins, m.connectOrigins, m.externalOrigins]) {
    if (candidate === undefined) continue;
    sawField = true;
    if (!Array.isArray(candidate)) {
      issues.push({ message: 'gcp.json declared external origins must be an array of HTTPS/WSS origin strings.', hint: 'Use "network": { "connect": ["https://assets.example.com"] }.' });
      continue;
    }
    rawList.push(...candidate);
  }
  if (!sawField) return { connect: [], issues };

  const platRoots = new Set<string>();
  const addPlat = (v?: string | null) => {
    const h = extractDomainHost(v);
    if (!h) return;
    platRoots.add(h);
    const bare = h.replace(/^(?:www|creator|admin|sandbox|creator-sandbox|admin-sandbox)\./, '');
    if (bare.includes('.')) platRoots.add(bare);
    if (bare === 'hearthcade.com') platRoots.add('hearthcade.app');
  };
  addPlat(origin);
  for (const h of opts.platformHosts || []) addPlat(h);
  const blocked = (opts.blockedHosts || []).map(extractDomainHost).filter(Boolean);

  const connect: string[] = [];
  const seen = new Set<string>();
  for (const entry of rawList) {
    if (typeof entry !== 'string' || !entry.trim()) {
      issues.push({ message: 'Each entry in gcp.json "network.connect" must be a non-empty HTTPS or WSS origin string.', hint: 'Example: "https://assets.example.com".' });
      continue;
    }
    const trimmed = entry.trim();
    let u: URL;
    try { u = new URL(trimmed); } catch {
      issues.push({ message: `Invalid external origin in gcp.json "network.connect": "${trimmed}".`, hint: 'Use a valid origin like "https://assets.example.com" or "wss://rt.example.com".' });
      continue;
    }
    if (u.protocol !== 'https:' && u.protocol !== 'wss:') {
      issues.push({ message: `External origin "${trimmed}" must use https:// or wss://.`, hint: 'Plain http:// and ws:// origins are not allowed.' });
      continue;
    }
    if (u.username || u.password || (u.pathname && u.pathname !== '/') || u.search || u.hash) {
      issues.push({ message: `External origin "${trimmed}" must be an origin only (no path, query, fragment or credentials).`, hint: `Use "${u.origin}" instead.` });
      continue;
    }
    const host = u.hostname.toLowerCase().replace(/\.+$/, '');
    if (isPrivateOrLocalHost(host)) {
      issues.push({ message: `External origin "${trimmed}" points to a private, loopback or local address and is not allowed.`, hint: 'Declare only public HTTPS/WSS hosts.' });
      continue;
    }
    if ([...platRoots].some((ph) => hostMatchesDomain(host, ph))) {
      issues.push({ message: `External origin "${trimmed}" cannot target a platform domain.`, hint: 'Platform origins are already allowed automatically for platform APIs; declare only your own external hosts.' });
      continue;
    }
    if (blocked.some((bh) => hostMatchesDomain(host, bh))) {
      issues.push({ message: `External origin "${trimmed}" is on the platform blocked-hosts list.` });
      continue;
    }
    if (!seen.has(u.origin)) {
      if (connect.length >= MAX_NETWORK_ORIGINS) {
        issues.push({ message: `gcp.json "network.connect" lists more than ${MAX_NETWORK_ORIGINS} external origins.`, hint: `Declare at most ${MAX_NETWORK_ORIGINS} origins.` });
        break;
      }
      seen.add(u.origin);
      connect.push(u.origin);
    }
  }
  return { connect, issues };
}

export function defaultImports(origin: string): Record<string, string> {
  const v = `${origin}/vendor/three-${THREE_VERSION}`;
  return {
    three: `${v}/build/three.module.js`,
    'three/webgpu': `${v}/build/three.webgpu.js`,
    'three/tsl': `${v}/build/three.tsl.js`,
    'three/addons/': `${v}/examples/jsm/`,
    '@gcp/': `${origin}/kits/v1/`,
  };
}

function resolveManifest(raw: unknown, origin: string, netOpts?: NetworkCheckOpts): Manifest {
  const m = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const imports = defaultImports(origin);
  if (m.imports && typeof m.imports === 'object') {
    for (const [k, v] of Object.entries(m.imports as Record<string, unknown>)) if (typeof v === 'string' && k.length < 100 && v.length < 500) imports[k] = v;
  }
  const { connect } = parseNetworkOrigins(m, origin, netOpts);
  return {
    imports,
    three: THREE_VERSION,
    orientation: typeof m.orientation === 'string' ? m.orientation : undefined,
    ...(connect.length ? { network: { connect } } : {}),
  };
}

// ---------------------------------------------------------------------------------------------
// Static checks: catch what would fail in the browser before deploying anything.
// ---------------------------------------------------------------------------------------------
export interface Issue { level: 'error' | 'warning'; file?: string; line?: number; col?: number; message: string; hint?: string; frame?: string }
/** A finding against the platform's standards (src/standards.js). */
export interface StandardFinding { standard: string; level: 'warning' | 'note'; message: string; fix: string; check?: string; lang?: string; files?: string[] }
export interface CheckResult { ok: boolean; errors: Issue[]; warnings: Issue[]; files: number; bytes: number; manifest: Manifest; compatIssues: CompatIssue[]; metaIssues: MetaIssue[]; standards: StandardFinding[] }

function resolveRel(from: string, spec: string): string {
  const parts = from.split('/').slice(0, -1);
  for (const seg of spec.split(/[?#]/)[0].split('/')) {
    if (seg === '.' || seg === '') continue;
    if (seg === '..') parts.pop(); else parts.push(seg);
  }
  return parts.join('/');
}

/** The project's store listing in the shape checkStandards reads: its own fields plus each translation. */
export function listingForStandards(p: Project) {
  return { title: p.title, tagline: p.tagline, description: p.description, controls: p.controls, has_cover: hasDesignedCover(p), lang: p.listing_lang || undefined, translations: parseJson<Record<string, Record<string, string>>>(p.listing_i18n || '{}', {}) };
}
export { findingLine };

export async function checkProject(env: Env, p: Project, origin: string, ws: string = p.id): Promise<CheckResult> {
  const s = await getSettings(env);
  const files = await listFiles(env, ws);
  const errors: Issue[] = [], warnings: Issue[] = [];
  const err = (i: Omit<Issue, 'level'>) => { if (errors.length < 40) errors.push({ level: 'error', ...i }); };
  const warn = (i: Omit<Issue, 'level'>) => { if (warnings.length < 40) warnings.push({ level: 'warning', ...i }); };
  const paths = new Set(files.map((f) => f.path));
  const bytes = files.reduce((a, f) => a + f.size, 0);
  let manifest = resolveManifest(null, origin), declared: unknown = undefined, gcpRaw: Record<string, unknown> = {};

  if (!files.length) err({ message: 'The project has no files yet.', hint: 'Upload at least index.html (upload_files or create_upload_url).' });
  const over = overBudget(s, p, bytes, files.length);
  if (over) err({ message: over.message, hint: over.hint });
  if (files.length && !paths.has('index.html')) err({ message: 'index.html is missing.', hint: 'The game document must be index.html at the bundle root.' });

  // The engine that exported the build, first from the file names and index.html: its own runtime files (Unity's
  // framework, Cocos's cc.js, Construct's c3runtime.js…) are not the game's code, so they are not read or checked.
  const texts = new Map<string, string>();
  // each page read once by the HTML parser (src/html-scan.js), for every check that needs its elements
  const parsedPages = new Map<string, ReturnType<typeof scanHtml>>();
  const pageOf = (file: string, src: string) => { let pg = parsedPages.get(file); if (!pg) { pg = scanHtml(src); parsedPages.set(file, pg); } return pg; };
  // Code and markup uploaded precompressed (game.js.br, game.js.gz) reaches the browser as the script it holds, so it
  // is read and checked like any other: compressing a file is not a way around the checks.
  const byPath = new Map(files.map((f) => [f.path, f]));
  const readText = async (path: string, into = texts) => {
    const f = byPath.get(path);
    const obj = await env.FILES.get(f ? fileObjectKey(ws, f) : wsKey(ws, path)); if (!obj) return;
    const enc = encodingOf(path);
    if (!enc) { into.set(path, await obj.text()); return; }
    const text = await inflateText(new Uint8Array(await obj.arrayBuffer()), enc, 6 * 1024 * 1024, { compute: env.COMPUTE }) as string | null;
    if (text !== null) into.set(path, text);
  };
  const ZIPPED_CODE = new Set(['html', 'htm', 'js', 'mjs', 'cjs', 'css']);
  const readable = (f: FileRow) => isText(f.path) ? f.size <= 6 * 1024 * 1024 : !!encodingOf(f.path) && ZIPPED_CODE.has(kindOfText(f.path)) && f.size <= 2 * 1024 * 1024;
  const indexRow = files.find((f) => f.path === 'index.html');
  if (indexRow && indexRow.size <= 6 * 1024 * 1024) await readText('index.html');
  const early = detectEngine(files, texts) as { vendorPaths: Set<string> };
  // Engine exports can have thousands of text files (Cocos's import/*.json, RPG Maker's data/): the game's own code
  // comes first, and at most TEXTS_MAX are read.
  const TEXTS_MAX = 800;
  const order = (f: FileRow) => (/\.(html?|m?js|cjs)(\.(br|gz))?$/.test(f.path) ? 0 : f.path === 'gcp.json' ? -1 : 1);
  for (const f of [...files].sort((a, b) => order(a) - order(b))) {
    if (texts.has(f.path) || !readable(f) || early.vendorPaths.has(f.path) && f.path !== 'gcp.json') continue;
    if (texts.size >= TEXTS_MAX) break;
    await readText(f.path);
  }
  // a merge from main leaves both sides of a conflicting change in the file between git's markers (src/collab.ts)
  for (const [path, text] of texts) if (hasConflictMarkers(text)) err({ file: path, message: `${path} still has merge conflict markers (<<<<<<<, =======, >>>>>>>).`, hint: 'Keep the right lines from each side, delete the markers, upload the file, then deploy again. branches {action: "status"} lists the conflicts.' });

  const netOpts: NetworkCheckOpts = {
    platformHosts: [origin, env.PUBLIC_ORIGIN, env.CREATOR_ORIGIN, env.ADMIN_ORIGIN, env.GAME_HOST].filter((x): x is string => typeof x === 'string' && !!x),
    blockedHosts: Array.isArray((s as Record<string, unknown>).game_blocked_hosts) ? ((s as Record<string, unknown>).game_blocked_hosts as string[]) : [],
  };
  if (texts.has('gcp.json')) {
    try {
      const raw = JSON.parse(texts.get('gcp.json')!);
      manifest = resolveManifest(raw, origin, netOpts);
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        gcpRaw = raw;
        declared = gcpRaw.requirements;
        for (const ni of parseNetworkOrigins(gcpRaw, origin, netOpts).issues) err({ file: 'gcp.json', message: ni.message, hint: ni.hint });
      }
    }
    catch (e) { err({ file: 'gcp.json', message: `gcp.json is not valid JSON: ${(e as Error).message}` }); }
  }
  const engineDeclared = gcpRaw.engine && typeof gcpRaw.engine === 'object' ? gcpRaw.engine as Record<string, unknown> : {};
  // Unity's framework.js is the engine's own code, so the checks skip it, but it says whether the build uses threads
  // (PThread): read for the engine profile only, precompressed (.br, .gz) or not
  const unityFw = files.find((f) => /\.framework\.js(\.(br|gz))?$/.test(f.path) && f.size <= 4 * 1024 * 1024);
  const engineTexts = unityFw && !texts.has(unityFw.path) ? new Map(texts) : texts;
  if (unityFw && engineTexts !== texts) await readText(unityFw.path, engineTexts).catch(() => {});
  const engine = detectEngine(files, engineTexts, engineDeclared) as { id: string; name: string; majorVersion?: string; vendorPaths: Set<string>; adapterEligible: boolean; needsThreads: boolean; usesWasm: boolean; diagnostics: { level: string; code: string; message: string; hint?: string }[] };
  const vendor = (path: string) => engine.vendorPaths.has(path);
  // A file is the engine's by its name, and a name is easy to give any file: the engine's files skip the code checks
  // (they are large, and their Node branches and old syntax are the engine's), but never the web-only rule, so a game
  // cannot leave its download link or redirect in a file named like the engine's
  // A budget of bytes, not of files, smallest first: empty or tiny files named like the engine's cannot use it up (each
  // counts as at least 8 KB, and a game holds at most a few thousand files, so every small one is read), and a large
  // padding file cannot push the small ones out
  let engineBudget = 48 * 1024 * 1024;
  for (const f of files.filter((x) => vendor(x.path) && !texts.has(x.path) && /\.(m?js|html?)(\.(br|gz))?$/i.test(x.path) && readable(x)).sort((a, b) => a.size - b.size)) {
    const cost = Math.max(f.size, 8 * 1024);
    if (cost > engineBudget) break;
    engineBudget -= cost;
    const one = new Map<string, string>();
    await readText(f.path, one).catch(() => {});
    const src = one.get(f.path);
    if (src) for (const i of nonWebPage(src)) err({ file: f.path, line: src.slice(0, i.index).split('\n').length, message: i.message, hint: i.hint });
  }
  // Cocos Creator 3 loads its modules with SystemJS and an import map of its own (src/import-map.json)
  const systemMap: string[] = [];
  for (const [file, src] of texts) {
    if (kindOfText(file) !== 'html') continue;
    for (const m of src.matchAll(/<script\b([^>]*type=["']systemjs-importmap["'][^>]*)>([\s\S]*?)<\/script>/gi)) {
      const srcAttr = m[1].match(/src=["']([^"']+)["']/i)?.[1];
      const json = srcAttr ? texts.get(srcAttr.startsWith('/') ? srcAttr.slice(1) : resolveRel(file, srcAttr)) : m[2];
      try { systemMap.push(...Object.keys(JSON.parse(json || '{}').imports || {})); } catch { /* checked as JSON below */ }
    }
  }
  const importKeys = Object.keys(manifest.imports);
  const mapped = (spec: string, extra: string[]) => [...importKeys, ...extra].some((k) => (k.endsWith('/') ? spec.startsWith(k) : spec === k));
  let sawReady = false, usesGPU = false, bareImports = false;
  const pauseSeen = { esc: '', menu: false, contract: false };   // a pause menu of the game's own on Esc, and whether it uses the pause contract
  const deviceFiles: { file: string; syntax: unknown[]; apis: unknown[]; lineOffset: number }[] = [];   // what the game's code uses, for the iPhone and iPad checks (findings only: syntax trees are not kept)

  // Pre-scan HTML pages via env.COMPUTE when bound so pageOf() stays synchronous without local Wasm in Workers.
  if (env.COMPUTE) {
    const htmlEntries = [...texts].filter(([file]) => kindOfText(file) === 'html');
    if (htmlEntries.length) {
      const scanned = await Promise.all(htmlEntries.map(([, src]) => computeScanHtml(env.COMPUTE, src)));
      for (let i = 0; i < htmlEntries.length; i++) {
        parsedPages.set(htmlEntries[i][0], scanned[i]);
      }
    }
  }

  // Files the page loads with <script type="module" src>, and every file those import, are modules whatever they look like.
  const moduleFiles = new Set<string>();
  {
    const queue: string[] = [];
    for (const [file, src] of texts) {
      if (kindOfText(file) === 'mjs') queue.push(file);
      if (kindOfText(file) !== 'html') continue;
      for (const e of pageOf(file, src)) {
        const srcAttr = e.tag === 'script' && e.html && scriptKind(e.attrs) === 'module' ? e.attrs.src?.trim() : undefined;
        const target = srcAttr ? resolveRef(file, pageOf(file, src), srcAttr) : null;
        if (target) queue.push(target);
      }
    }
    while (queue.length) {
      const f = queue.pop()!;
      if (moduleFiles.has(f) || !texts.has(f)) continue;
      moduleFiles.add(f);
      for (const m of texts.get(f)!.matchAll(/(?:\bimport\s*(?:[\w$*{}\s,]+?\s*from\s*)?|\bexport\s*(?:\*(?:\s*as\s+[\w$]+)?|\{[^}]*\})\s*from\s*|\bimport\s*\(\s*)["'`](\.{1,2}\/[^"'`]+|\/[^"'`]+)["'`]/g))
        queue.push(m[1].startsWith('/') ? m[1].slice(1).split(/[?#]/)[0] : resolveRel(f, m[1]));
    }
  }

  type JsTask = {
    role: 'client' | 'srv-entry' | 'srv-mod';
    file: string;
    src: string;
    kind: 'module' | 'script';
    lineOffset: number;
    extraMap: string[];
    page?: ReturnType<typeof scanHtml>;
    needs?: string;
  };
  const jsTasks: JsTask[] = [];
  const queueClientJs = (file: string, src: string, kind: 'module' | 'script', lineOffset: number, extraMap: string[], page?: ReturnType<typeof scanHtml>): void => {
    if (/\bGCP\s*\.\s*ready\s*\(/.test(src) || /\bGCP\b/.test(src) && /\.\s*ready\s*\(\s*[^)]{0,80}\)/.test(src)) sawReady = true; // also matches an alias: const G = window.GCP; G.ready()
    if (/@gcp\/craft(2d)?(\.js|\/stage\.js)/.test(src) && /\.\s*run\s*\(/.test(src) && !/ready\s*:\s*false/.test(src)) sawReady = true;   // stage.run() from the craft blocks calls GCP.ready() after the first frames
    if (/navigator\s*\.\s*gpu\b|three\/webgpu|WebGPURenderer/.test(src)) usesGPU = true;
    if (!/(^|\/)(vendor|libs?|node_modules)\/|\.min\.m?js$/.test(file)) {
      if (!pauseSeen.esc && /["'`]Esc(ape)?["'`]|keyCode\s*===?\s*27\b/.test(src)) pauseSeen.esc = file;
      if (/\b(open|show|toggle)_?Pause\w*\s*\(|\bpause_?(Menu|Screen|Overlay|Panel|Modal)\b/i.test(src)) pauseSeen.menu = true;
      if (/\.\s*(pauseMenu|setPaused)\s*\(|@gcp\/play(\.js)?['"`]/.test(src)) pauseSeen.contract = true;
    }
    jsTasks.push({ role: 'client', file, src, kind, lineOffset, extraMap, page });
  };

  for (const [file, src] of texts) {
    const ext = kindOfText(file);   // what the browser gets: "js" for game.js and for game.js.br
    if (file.startsWith('server/')) continue;
    if (vendor(file)) continue;   // the engine's own runtime: not parsed (it is large and its Node branches and old syntax are the engine's)
    // web games only: the page is the game, not a way to a native download, an app store or another site
    if (ext === 'html' || ext === 'js' || ext === 'mjs') for (const i of nonWebPage(src)) err({ file, line: src.slice(0, i.index).split('\n').length, message: i.message, hint: i.hint });
    // hosts some regions block (Google Fonts, YouTube, analytics…): the game would fail there, so say what to bundle instead
    if (ext === 'html' || ext === 'js' || ext === 'mjs' || ext === 'css') for (const r of regionBlockedRefs(src)) warn(regionWarning(file, r));
    // HOST-1: remind creators when client code calls an external origin that is not declared in gcp.json "network.connect"
    if (ext === 'html' || ext === 'js' || ext === 'mjs') {
      const declaredNet = new Set(manifest.network?.connect || []);
      const platOrigin = (() => { try { return new URL(origin).origin; } catch { return ''; } })();
      const warnedNet = new Set<string>();
      for (const m of src.matchAll(/(?:\bfetch\s*\(|\bnew\s+WebSocket\s*\(|\.\s*open\s*\(\s*["'`][A-Z]+["'`]\s*,\s*)\s*["'`]((?:https?|wss?):\/\/[^"'`\s)]+)["'`]/gi)) {
        try {
          const u = new URL(m[1]);
          if (u.origin === platOrigin || warnedNet.has(u.origin) || declaredNet.has(u.origin)) continue;
          warnedNet.add(u.origin);
          warn({
            file,
            line: src.slice(0, m.index || 0).split('\n').length,
            message: `Calls external origin ${u.origin}, which is not declared in gcp.json "network.connect" (the game page CSP will block it).`,
            hint: `Add "network": { "connect": ["${u.origin}"] } to gcp.json if this host is yours (HTTPS/WSS only), or ship the asset inside the bundle.`,
          });
        } catch { /* ignore template/non-URL literal */ }
      }
    }
    if (ext === 'js' || ext === 'mjs') {
      // A file is a module if anything imports it or it uses import/export; parse as module first.
      const isModule = moduleFiles.has(file) || /^\s*(import|export)\b/m.test(src);
      queueClientJs(file, src, isModule ? 'module' : 'script', 0, systemMap);
    } else if (ext === 'json' && file !== 'gcp.json') {
      try { JSON.parse(src); } catch (e) { err({ file, message: `Invalid JSON: ${(e as Error).message}` }); }
    } else if (ext === 'html') {
      // read as the browser reads it (src/html-scan.js): whole attribute names in any order, quoted values, <textarea>
      const page = pageOf(file, src);
      const inlineMap: string[] = [];
      const mapEl = page.find((e) => e.html && e.tag === 'script' && scriptKind(e.attrs) === 'importmap');
      if (mapEl) {
        try { inlineMap.push(...Object.keys(JSON.parse(mapEl.body?.text ?? mapEl.open ?? '').imports || {})); warn({ file, message: 'The page declares its own import map, so the platform will not inject the default one.', hint: 'Simpler: delete the inline import map and put extra entries under "imports" in gcp.json. "three", "three/addons/" and "@gcp/" are provided by default.' }); }
        catch (e) { err({ file, message: `The inline import map is not valid JSON: ${(e as Error).message}` }); }
      }
      for (const e of page) {
        if (!e.html || e.tag !== 'script') continue;
        const kind = scriptKind(e.attrs), line = e.line - 1;
        if (Object.prototype.hasOwnProperty.call(e.attrs, 'src')) {
          const srcAttr = e.attrs.src.trim();
          if (!srcAttr) continue;
          if (/^(https?:)?\/\//.test(srcAttr)) warn({ file, line: line + 1, message: `Loads a script from an external host: ${srcAttr}`, hint: 'Ship the file in the bundle or use the platform-hosted modules so the game keeps working.' });
          else { const target = resolveRef(file, page, srcAttr); if (target != null && !paths.has(target)) err({ file, line: line + 1, message: `Script not found: "${srcAttr}" (looked for ${target}).`, hint: 'Upload the file or fix the src. Relative addresses count from the page\'s <base href> when it has one.' }); }
          continue;
        }
        if (kind !== 'classic' && kind !== 'module') continue;
        const body = e.body?.text ?? e.open ?? '';
        if (!body.trim()) continue;
        // the line the script's text starts on, so a syntax error points into the page
        const bodyLine = e.body ? src.slice(0, e.body.start).split('\n').length - 1 : line;
        queueClientJs(file, body, kind === 'module' ? 'module' : 'script', bodyLine, [...inlineMap, ...systemMap], page);
      }
      for (const e of page) {
        if (!e.html) continue;
        const attr = e.tag === 'link' ? 'href' : ['img', 'audio', 'video', 'source'].includes(e.tag) ? 'src' : '';
        const raw = attr && Object.prototype.hasOwnProperty.call(e.attrs, attr) ? e.attrs[attr].trim() : '';
        if (!raw || /^mailto:/i.test(raw)) continue;
        // resolved as the browser and the build resolve it: the page's <base href>, then the page (src/html-scan.js)
        const target = resolveRef(file, page, raw);
        if (target && !paths.has(target)) err({ file, message: `Referenced file not found: "${raw}" (looked for ${target}).`, hint: 'Upload it or remove the reference. Relative addresses count from the page\'s <base href> when it has one.' });
      }
      if (file === 'index.html') {
        if (!pageOf(file, src).some((e) => e.html && e.tag === 'script')) err({ file, message: 'index.html has no <script>, so nothing can run.' });
        if (!/<meta[^>]+viewport/i.test(src)) warn({ file, message: 'No viewport meta tag; the game will look zoomed out on phones.', hint: 'Add <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">.' });
        if (/\b(alert|prompt|confirm)\s*\(/.test(src)) warn({ file, message: 'alert/prompt/confirm block the page and stall automated verification.', hint: 'Use an in-game overlay instead.' });
      }
    }
  }

  const server = files.filter((f) => f.path.startsWith('server/'));
  // server/bot.js (and what it imports) is not server code: it runs only in the test bots' sandbox (src/bots.ts), so a
  // room game with no server of its own ships one too, whatever the server-code setting
  const botOnly = !paths.has('server/index.js') && !paths.has('server/match.js') && paths.has('server/bot.js');
  const serverChecksEnabled = server.length > 0 && (s.allow_server_code || botOnly) && (paths.has('server/index.js') || paths.has('server/match.js') || paths.has('server/bot.js'));
  const serverBlockedByMatches = serverChecksEnabled && paths.has('server/match.js') && !s.allow_matches;

  if (serverChecksEnabled) {
    for (const [entry, needs] of [['server/index.js', 'a fetch(request, env, ctx) method'], ['server/match.js', 'init(ctx), tick(state, ctx) and usually input(state, player, input, ctx) (get_started {topic: "matches"})'], ['server/bot.js', 'the test-bot hooks: think, actions, room or invite (get_started {topic: "bots"})']] as const) {
      if (!paths.has(entry)) continue;
      jsTasks.push({ role: 'srv-entry', file: entry, src: texts.get(entry) || '', kind: 'module', lineOffset: 0, extraMap: [], needs });
    }
    for (const f of files) {
      if (!/^(server|shared)\//.test(f.path) || !/\.m?js$/.test(f.path) || f.path.startsWith('shared/') && !server.length) continue;
      const src = texts.get(f.path); if (src == null) continue;
      jsTasks.push({ role: 'srv-mod', file: f.path, src, kind: 'module', lineOffset: 0, extraMap: [] });
    }
  }

  // Run all JS parsing, AST syntax/device checks, and import extraction in batched Rust/Wasm call(s).
  const jsResults: any[] = [];
  if (jsTasks.length) {
    const BATCH_MAX_BYTES = 6 * 1024 * 1024;
    let cur: JsTask[] = [];
    let curBytes = 0;
    const flushBundle = async () => {
      if (!cur.length) return;
      const res = await computeCheckBundle(env.COMPUTE, {
        origin,
        files: cur.map((t, idx) => ({
          path: `${t.role}:${idx}:${t.file}`,
          text: t.src,
          kind: t.kind === 'module' ? 'mjs' : 'js',
          sourceType: t.kind,
        })),
        allPaths: [],
      });
      jsResults.push(...((res && res.jsResults) || []));
      cur = [];
      curBytes = 0;
    };
    for (const t of jsTasks) {
      const sz = t.src.length;
      if (cur.length && curBytes + sz > BATCH_MAX_BYTES) await flushBundle();
      cur.push(t);
      curBytes += sz;
    }
    await flushBundle();
  }

  // Apply client JS task results (before pauseSeen / engine / server errors, preserving error ordering).
  for (let i = 0; i < jsTasks.length; i++) {
    const t = jsTasks[i];
    if (t.role !== 'client') continue;
    const r = jsResults[i];
    if (!r || !r.parsed) {
      const se = r?.syntaxError;
      err({
        file: t.file,
        line: se ? se.line + t.lineOffset : undefined,
        col: se?.col,
        message: `JavaScript syntax error: ${se ? se.message : 'Syntax error'}`,
        frame: se?.frame,
        hint: t.kind === 'script' && se?.hasImportExport ? 'This file uses import/export. Load it with <script type="module">.' : 'Fix the syntax at the marked position, upload the file again, then deploy again.',
      });
      continue;
    }
    deviceFiles.push({ file: t.file, syntax: r.syntaxFindings || [], apis: r.apiFindings || [], lineOffset: t.lineOffset });
    for (const im of (r.imports || [])) {
      if (im.isNodeBuiltin) continue;
      if (/^(https?:)?\/\//.test(im.spec)) { if (!im.spec.startsWith(origin)) warn({ file: t.file, line: im.line + t.lineOffset, message: `Imports from an external URL: ${im.spec}`, hint: 'External hosts can go down or block players. Prefer the platform-hosted modules ("three", "three/addons/…", "@gcp/…") or ship the file in the bundle.' }); continue; }
      if (im.spec.startsWith('data:') || im.spec.startsWith('blob:')) continue;
      if (im.spec.startsWith('.') || im.spec.startsWith('/')) {
        // a page's own module resolves from the document's address, its <base href> included (src/html-scan.js)
        const target = t.page ? resolveRef(t.file, t.page, im.spec) : im.spec.startsWith('/') ? im.spec.slice(1).split(/[?#]/)[0] : resolveRel(t.file, im.spec);
        if (target != null && !paths.has(target)) err({ file: t.file, line: im.line + t.lineOffset, message: `Import not found: "${im.spec}" resolves to "${target}", which is not in the bundle.`, hint: 'Upload that file, or fix the path. Imports need the full file name including ".js".' });
      } else if (!mapped(im.spec, t.extraMap)) {
        err({ file: t.file, line: im.line + t.lineOffset, message: `Bare import "${im.spec}" is not in the import map.`, hint: `Browsers cannot resolve bare names without an import map. Available by default: ${importKeys.join(', ')}. Add others under "imports" in gcp.json, or import a relative file.` });
      } else bareImports = true;
    }
  }

  if (pauseSeen.esc && pauseSeen.menu && !pauseSeen.contract) warn({ file: pauseSeen.esc, message: 'The game seems to open a pause menu of its own on Esc, but never tells the platform (GCP.pauseMenu, GCP.setPaused). In fullscreen, players can then get two menus at once, and the platform\'s Resume can run the game under its own menu.', hint: 'At boot call GCP.pauseMenu(() => openPause()); call GCP.setPaused(true) when your pause menu opens and GCP.setPaused(false) when it closes; freeze the game on GCP.onPause / GCP.paused, never open your menu from it. See the input guide, "One pause owner".' });
  // An engine export (or any WebGL/WASM page) that does not call GCP.ready() is started by the runtime's adapter for
  // its engine (/sdk/adapters/<engine>.js), which calls GCP.ready() once the first frames are drawn.
  const autoAdapt = files.length > 0 && !sawReady && engine.adapterEligible;
  if (engine.id !== 'custom' || engine.usesWasm || autoAdapt) manifest.engine = engineRecord(engine, autoAdapt) as Manifest['engine'];
  if (engine.needsThreads) manifest.isolation = 'require-corp';
  if (autoAdapt) warn({ message: `NOTE: The game never calls GCP.ready(), so the platform's ${engine.id === 'custom' ? 'generic WebGL' : engine.name} adapter starts it: it calls GCP.ready() once the first frames are drawn (and GCP.progress() while the engine loads).`, hint: `Nothing to do for the game to run and pass verification. For cloud saves, leaderboards and multiplayer, and the exact moment the game is playable, call the platform from the engine: get_started {topic: "engines"}. gcp.json "engine": {"auto_adapt": false} turns the adapter off.` });
  for (const d of engine.diagnostics) warn({ message: `${d.level === 'info' ? 'NOTE: ' : ''}${engine.name}: ${d.message}`, hint: d.hint });
  if (files.length && !sawReady && !autoAdapt) err({ message: 'The game never calls GCP.ready().', hint: 'Call GCP.ready() once, right after the first playable frame is drawn (stage.run() from @gcp/craft.js or @gcp/craft2d.js does it for you, unless you pass { ready: false }). An engine export can call it from its index.html or a small JS plugin once the first scene is running. The platform uses it to know the game booted. See get_started {topic: "contract"}.' });

  if (server.length) {
    if (!s.allow_server_code && !botOnly) err({ message: 'Server code is disabled on this platform.', hint: 'Remove the server/ folder (server/bot.js, for test bots, may stay). Use GCP.save, GCP.leaderboard and GCP.room for data and multiplayer.' });
    else if (!paths.has('server/index.js') && !paths.has('server/match.js') && !paths.has('server/bot.js')) err({ message: 'server/ exists but has none of server/index.js, server/match.js or server/bot.js.', hint: 'server/index.js must `export default { async fetch(request, env, ctx) { … } }` (server code); server/match.js must `export default { init, input, tick }` (server-run matches); server/bot.js is what test bots do (get_started {topic: "bots"}).' });
    else {
      for (let i = 0; i < jsTasks.length; i++) {
        const t = jsTasks[i];
        if (t.role !== 'srv-entry') continue;
        const r = jsResults[i];
        if (!r || !r.parsed) err({ file: t.file, message: `JavaScript syntax error: ${r?.syntaxError?.message || 'Syntax error'}` });
        else if (!r.hasDefaultExport) err({ file: t.file, message: `${t.file} must have a default export with ${t.needs}.` });
      }
      if (serverBlockedByMatches) err({ file: 'server/match.js', message: 'Server-run matches are switched off on this platform.', hint: 'Remove server/match.js and use GCP.room (host-authoritative rooms) instead.' });
      // Server modules run in the game's Worker, where only server/ and shared/ modules are uploaded and there is no import map.
      for (let i = 0; i < jsTasks.length; i++) {
        const t = jsTasks[i];
        if (t.role !== 'srv-mod') continue;
        const r = jsResults[i];
        if (!r || !r.parsed) { if (t.file.startsWith('server/')) err({ file: t.file, message: `JavaScript syntax error: ${r?.syntaxError?.message || 'Syntax error'}` }); continue; }
        for (const im of (r.imports || [])) {
          if (im.isNodeBuiltin) continue;
          if (im.spec.startsWith('cloudflare:')) continue;
          const target = im.spec.startsWith('.') ? resolveRel(t.file, im.spec) : null;
          if (!target || !/^(server|shared)\/.+\.m?js$/.test(target) || !paths.has(target)) err({ file: t.file, line: im.line, message: `Server modules can only import other .js files under server/ or shared/ by relative path ("${im.spec}").`, hint: 'Put the rules the client and the server share (movement, hit rules) in shared/ and import them as "../shared/rules.js". Bundle any library you need into those folders.' });
        }
      }
      if (!botOnly) manifest.hasServer = true;
      if (paths.has('server/match.js')) manifest.hasMatch = true;
    }
  }
  // Online games: what their test bots need from server/bot.js (the platform does the rest; see bot-contract.js)
  const bc = botContract(texts, paths);
  if (bc.online) { manifest.bots = bc; for (const i of botIssues(bc)) warn(i); }
  // iPhone and iPad: what in the code the game runtime cannot fill in for Safari (newer syntax, missing features, Ogg-only sound).
  const dev = deviceIssues(deviceFiles, [...paths]);
  for (const i of dev.issues) warn(i);
  if (dev.minSafari) manifest.minSafari = dev.minSafari;
  // Compatibility: the creator's declared requirements, merged with what the code shows it uses.
  const c = buildCompat(declared, { texts, paths: [...paths], bareImports, orientation: manifest.orientation }, bytes);
  for (const i of c.issues) (i.level === 'error' ? err : warn)({ file: 'gcp.json', message: `requirements${i.field === 'requirements' ? '' : '.' + i.field}: ${i.message}`, hint: i.hint });
  // An engine export reads its input inside the engine's runtime, which is not read here, so nothing shows: every engine
  // with a web export takes the keyboard and the mouse on a computer (and turns a finger into the mouse on a touch
  // screen). Said only when the creator declared no input of their own.
  if (engine.id !== 'custom' && engine.id !== 'phaser' && engine.id !== 'three' && engine.id !== 'pixi' && engine.id !== 'babylon' && !c.compat.requirements.input?.length) {
    c.compat.requirements.input = ['keyboard', 'mouse'];
    c.compat.evidence = { ...(c.compat.evidence || {}), input: `${engine.name} export: the engine takes the keyboard and the mouse` } as typeof c.compat.evidence;
  }
  manifest.compat = c.compat;
  manifest.usesWebGPU = usesGPU || c.compat.requirements.graphics === 'webgpu';
  // a game that declares it needs threads is served isolated even when the build does not show it (unless gcp.json says no)
  if (c.compat.requirements.features?.includes('wasm-threads') && engineDeclared.isolation !== false && engineDeclared.isolation !== 'none') manifest.isolation = 'require-corp';
  // The rest of the game metadata that is true of this build: languages, players, session, progress, accessibility, content.
  const gm = buildMeta(gcpRaw, texts, [...paths]);
  for (const i of gm.issues) (i.level === 'error' ? err : warn)({ file: 'gcp.json', message: `${i.field}: ${i.message}`, hint: i.hint });
  manifest.meta = gm.record;
  // On-screen controls for phones and tablets: the keys the game's code checks, or the creator's own layout.
  const tc = buildControls({ texts, declared: (gcpRaw as Record<string, unknown> | null)?.controls, declaredInput: c.compat.declared ? c.compat.requirements.input : null });
  for (const i of tc.issues) (i.level === 'error' ? err : warn)({ file: 'gcp.json', message: `${i.field}: ${i.message}`, hint: i.hint });
  manifest.controls = tc.controls;
  // Achievements: milestones the game unlocks with GCP.achievements.unlock, or the platform when a stat reaches a goal.
  const ach = parseAchievements(gcpRaw.achievements);
  for (const i of ach.issues) (i.level === 'error' ? err : warn)({ file: 'gcp.json', message: `${i.field}: ${i.message}`, hint: 'gcp.json "achievements": [{ "id": "first_win", "name": "First win", "description": "Win a match", "hidden": false, "stat": "wins", "goal": 1 }]. platform_services {service: "achievements"} has the details.' });
  if (ach.list.length) manifest.achievements = ach.list;
  // Boards, stats and achievements only the game's server code writes (audit 2026-12-06 H-02): a page cannot change them.
  const svc = parseServices(gcpRaw.services, !!manifest.hasServer && paths.has('server/index.js'));
  for (const i of svc.issues) (i.level === 'error' ? err : warn)({ file: 'gcp.json', message: `${i.field}: ${i.message}`, hint: i.hint || 'gcp.json "services": { "trusted": true } (every board, stat and achievement) or { "server_only": { "boards": ["default"] } }. platform_services {service: "server"} has the details.' });
  if (svc.record) {
    manifest.serverOnly = svc.record;
    const unknown = (((svc.record as { achievements?: string[] }).achievements) || []).filter((id: string) => !ach.list.some((a: { id: string }) => a.id === id));
    if (unknown.length) err({ file: 'gcp.json', message: `services.server_only.achievements names ${unknown.map((x: string) => `"${x}"`).join(', ')}, which gcp.json "achievements" does not declare.` });
  }
  // Leaderboards the page writes and which way each sorts (audit 2026-12-06 F-01): declared, no player can fix a board's
  // order first or fill the game's board slots with names of their own.
  const lbs = parseLeaderboards(gcpRaw.leaderboards);
  for (const i of lbs.issues) (i.level === 'error' ? err : warn)({ file: 'gcp.json', message: `${i.field}: ${i.message}`, hint: 'gcp.json "leaderboards": { "default": "desc", "speedrun": "asc", "daily-*": "desc" }. platform_services {service: "leaderboards"} has the details.' });
  if (lbs.record) manifest.boards = lbs.record;
  else if (!svc.record && !lbs.issues.length && [...texts.values()].some((t) => /\bleaderboard\s*\.\s*submit\s*\(/.test(t))) {
    warn({ file: 'gcp.json', message: 'The game submits leaderboard scores from its page but gcp.json does not declare its "leaderboards", so the first player to submit to a board fixes which way it sorts, and each player may start a few boards of their own.', hint: 'Declare every board and its order: "leaderboards": { "default": "desc", "speedrun": "asc", "daily-*": "desc" }. The page can then write only to those boards, always sorted the declared way.' });
  }
  // Funnel: the order of the game's own GCP.track events, charted in the console's analytics.
  const fun = parseFunnel(gcpRaw.funnel);
  for (const i of fun.issues) (i.level === 'error' ? err : warn)({ file: 'gcp.json', message: `${i.field}: ${i.message}`, hint: 'gcp.json "funnel": ["tutorial_start", "tutorial_done", "level_3"], the names the game sends with GCP.track(name).' });
  if (fun.steps.length) manifest.funnel = fun.steps;
  // What players download: debug source maps are never served to them (the game host answers 404; src/player-build.js),
  // and the game's own scripts are minified for players unless gcp.json says "publish": { "minify": false }.
  const maps = files.filter((f) => isDebugMap(f.path)).map((f) => f.path);
  // a source map under another name (game.wasm.map, main.ts.map, app.bundle.map, main.map): found by what it holds and
  // listed in the manifest, so the game host holds it back the same way (audit 2026-12-06 F-05)
  const otherMaps: string[] = [];
  for (const f of files.filter((x) => OTHER_MAP.test(x.path) && !isDebugMap(x.path) && !x.path.startsWith('server/')).slice(0, 2000)) {
    const packed = /\.(?:gz|br)$/i.test(f.path);
    const obj = await env.FILES.get(fileObjectKey(ws, f), packed ? undefined : { range: { offset: 0, length: 65536 } });
    if (!obj) continue;
    const raw = new Uint8Array(await obj.arrayBuffer());
    const head = packed ? await inflateStart(raw, /\.br$/i.test(f.path) ? 'br' : 'gzip', { want: 65536, step: 16384, compute: env.COMPUTE }).then((r: { bytes: Uint8Array; full: boolean; error: unknown }) => (r.error && !r.full ? null : r.bytes), () => null) : raw;
    if (head && isSourceMapText(new TextDecoder().decode(head))) otherMaps.push(f.path);
  }
  if (otherMaps.length) { manifest.debugMaps = otherMaps; maps.push(...otherMaps); }
  if (maps.length) warn({ message: `${maps.length === 1 ? 'This debug source map is' : `These ${maps.length} debug source maps are`} kept in the version but never served to players: ${maps.slice(0, 5).join(', ')}${maps.length > 5 ? ' …' : ''}.`, hint: 'Players cannot download them, so the original source in them stays yours; in the preview the game\'s owner still gets them for the browser\'s developer tools. Nothing to do. To keep them out of the version too, delete them from the workspace.' });
  const pub = gcpRaw.publish && typeof gcpRaw.publish === 'object' && !Array.isArray(gcpRaw.publish) ? gcpRaw.publish as Record<string, unknown> : null;
  const keepOk = pub?.keep === undefined || (Array.isArray(pub.keep) && pub.keep.length <= 200 && pub.keep.every((g) => typeof g === 'string' && g.trim() && g.length <= 200));
  if (gcpRaw.publish !== undefined && (!pub || (pub.minify !== undefined && typeof pub.minify !== 'boolean') || !keepOk)) err({ file: 'gcp.json', message: 'publish must be an object like { "minify": true, "keep": ["levels/*.js"] }.', hint: '"minify" (on unless set to false) has the platform minify the game\'s own scripts for players; "keep" lists files (with * and ** patterns) players must get byte for byte, such as scripts a loader checks with an integrity hash it sets at run time.' });
  else if (Array.isArray(pub?.keep) && pub.keep.length) manifest.keep = (pub.keep as string[]).map((g) => g.trim());
  // Minifying is on unless gcp.json says "minify": false (audit 2026-12-06 F-04): recorded in each new version's manifest,
  // so versions deployed before this keep what they had (wantsMinify reads only the recorded true). Engine exports are
  // left alone either way: the engine already ships its build minified.
  if (keepOk && pub?.minify !== false && (pub?.minify === true || typeof pub?.minify !== 'boolean')) {
    manifest.minify = true;
    if (pub?.minify === true && !wantsMinify(manifest)) warn({ file: 'gcp.json', message: `publish.minify is on, but this is a ${manifest.engine?.name || 'engine'} export: the engine already ships its build minified, so nothing is minified.`, hint: 'Leave it out for engine exports, or minify in the engine\'s own build settings.' });
  } else if (pub?.minify === false) manifest.minify = false;
  // What players get, decided by the same plan the build follows (src/player-build.js planPlayerCopies): which files
  // must reach them byte for byte, which get a copy without inline source maps (//# sourceMappingURL=data:…, the
  // original source inside the file), and which keep one
  // the stored bytes, as the build reads them (never the decoded texts above: a byte-order mark or a byte that is not
  // UTF-8 would give another digest)
  const plan = await planPlayerCopies(files, async (path: string, cap?: number) => {
    const f = byPath.get(path);
    const obj = f ? await env.FILES.get(fileObjectKey(ws, f)) : null;
    return obj ? bytesOf(path, new Uint8Array(await obj.arrayBuffer()), cap, { compute: env.COMPUTE }) : null;
  }, { minify: wantsMinify(manifest), keep: manifest.keep || null, compute: env.COMPUTE });
  const firstFive = (xs: string[]) => `${xs.slice(0, 5).join(', ')}${xs.length > 5 ? ` … (${xs.length} in all)` : ''}`;
  if (plan.keepUnmatched.length) err({ file: 'gcp.json', message: `publish.keep ${plan.keepUnmatched.length === 1 ? 'pattern' : 'patterns'} ${plan.keepUnmatched.map((g: string) => JSON.stringify(g)).join(', ')} ${plan.keepUnmatched.length === 1 ? 'matches' : 'match'} no file in the bundle, so keep cannot be trusted to name the files a loader pins.`, hint: 'Fix the pattern or remove it. Patterns go from the bundle root: "*" is any part of one name, "**" any number of folders, none included ("levels/**/*.js" matches levels/1.js and levels/a/1.js).' });
  if (plan.unread.length) warn({ file: plan.unread[0], message: `${firstFive(plan.unread)} ${plan.unreadWhy} for the integrity hashes ${plan.unread.length === 1 ? 'it declares' : 'they declare'}, so players get every script, stylesheet and page exactly as uploaded: none is minified and inline source maps stay in.`, hint: 'Move large level data out of the page into its own file (fetch it at boot), keep iframe srcdoc pages shallow, or build without inline source maps.' });
  else if (plan.runtime) warn({ file: plan.runtime, message: `${plan.runtimeWhy}, so which files must keep their bytes cannot be known: players get every file exactly as uploaded${plan.kept.length ? `, inline source maps included (${firstFive(plan.kept.map((x: { path: string }) => x.path))})` : ''}${manifest.minify ? ', and nothing is minified' : ''}. The platform only changes files when every "integrity" the code sets is a constant number or flag.`, hint: 'If it is a loader that checks files with integrity hashes, list them in gcp.json "publish": { "keep": ["levels/*.js"] } and the rest get copies without inline maps. If it is the game\'s own state (a field like hull.integrity = "intact" or = stats.hp), give it another name (hull.condition) or a constant number. Either way, build without inline source maps (esbuild --sourcemap=external, Vite build.sourcemap true or false) so nothing depends on this.' });
  else {
    // one line per file: what players still get from it, all of it (as uploaded) or a part (a partly cleaned page)
    const stuck = plan.kept as { path: string; why: string; partial?: boolean }[];
    if (stuck.length) warn({ file: stuck[0].path, message: `${stuck.length === 1 ? 'This file still reaches' : `These ${stuck.length} files still reach`} players WITH an inline source map (your original source), or could not be checked: ${stuck.slice(0, 5).map((x) => `${x.path} (${x.partial ? '' : 'as uploaded, byte for byte: '}${x.why})`).join(', ')}${stuck.length > 5 ? ' …' : ''}.`, hint: 'Rebuild without inline source maps (esbuild --sourcemap=external or none, Vite build.sourcemap false or true, tsc without inlineSourceMap), and update any integrity hash.' });
    const partly = new Set(stuck.filter((x) => x.partial).map((x) => x.path));
    const cleaned = (plan.work as { path: string; cleaned: string | null }[]).filter((w) => w.cleaned != null && !partly.has(w.path)).map((w) => w.path);
    if (cleaned.length) warn({ message: `${cleaned.length === 1 ? 'This file carries' : `These ${cleaned.length} files carry`} an inline source map (your original source): ${firstFive(cleaned)}. Players get ${cleaned.length === 1 ? 'it' : 'them'} without it.`, hint: 'Nothing to do: the version keeps the file as uploaded and players get a copy without the map. To keep the map out of the version too, build without inline source maps.' });
  }
  // player-made levels: the game shares levels players make (src/levels.js); gcp.json "levels": false keeps the shelf off
  if (gcpRaw.levels === true || (gcpRaw.levels !== false && [...texts.values()].some((src) => /\blevels\s*\.\s*publish\s*\(/.test(src)))) manifest.levels = true;
  // Platform requirement: playable on computers, and by touch on the tablets and phones it lists. publish refuses a version that is not
  // (src/release-gate.ts, rule every_device); said here first so the agent fixes it before it deploys.
  for (const d of deviceProblems(manifest)) warn({ file: 'gcp.json', message: `REQUIRED to publish [every_device]: ${d.message}`, hint: d.fix });
  // The platform's standards (src/standards.js): the listing and the code against what the store and the player show.
  // Design recommendations: advice that never blocks; game_standards {action: "check"} lists the notes too.
  const standards = checkStandards({ listing: listingForStandards(p), texts, paths: files.map((f) => f.path), gcp: gcpRaw, brand: s.brand_name }) as StandardFinding[];
  for (const f of standards) if (f.level === 'warning') warn({ message: `RECOMMENDATION [${f.standard}] (design choice, does not block publishing): ${f.message}`, hint: `${f.fix} game_standards {action: "get", id: "${f.standard}"} has the full standard.` });
  return { ok: errors.length === 0, errors, warnings, files: files.length, bytes, manifest, compatIssues: c.issues, metaIssues: gm.issues, standards };
}

// ---------------------------------------------------------------------------------------------
// Versions
// ---------------------------------------------------------------------------------------------
export async function getVersion(env: Env, pid: string, n: number): Promise<Version | null> {
  return env.DB.prepare('SELECT * FROM versions WHERE project_id = ? AND n = ?').bind(pid, n).first<Version>();
}

/**
 * Freezes a workspace as a new numbered version.
 *   ws / branch: the workspace (the project id for main, "<project>~<branch id>" for a branch) and the branch id the
 *     version belongs to (null: main). Merges freeze a scratch workspace into main (src/collab.ts).
 *   expectNewest: the deploy said which version its changes start from (base_version), so the number is taken only while
 *     that is still main's newest version (for main) or the branch's newest (for a branch); two agents deploying at once
 *     cannot both pass, and the one that loses gets null (src/version-sync.ts).
 * The number and the version's row are written in one transaction, so a check of "the newest version" made by another
 * deploy at the same moment always sees this one; the files are copied after, while the version is still queued.
 */
export async function snapshot(env: Env, p: Project, manifest: Manifest, note: string, opts: { base?: number | null; actor?: string; expectNewest?: number; ws?: string; branch?: string | null; change?: number | null; keepWsBase?: boolean } = {}): Promise<Version | null> {
  const ws = opts.ws ?? p.id, branch = opts.branch ?? null;
  const files = await listFiles(env, ws), tok = rid(16), t = now();
  const cond = opts.expectNewest === undefined ? ''
    : branch ? ' AND COALESCE((SELECT head_version FROM branches WHERE id = ?4), 0) = ?5'
      : ' AND COALESCE((SELECT MAX(n) FROM versions WHERE project_id = ?1 AND branch IS NULL), 0) = ?5';
  const sigs = JSON.stringify(files.map((f) => ({ path: f.path, size: f.size, sha: f.sha })));
  const stmts = [
    env.DB.prepare(`UPDATE projects SET next_version = next_version + 1, alloc_token = ?2, updated_at = ?3 WHERE id = ?1${cond}`).bind(...(cond ? [p.id, tok, t, branch, opts.expectNewest ?? 0] : [p.id, tok, t])),
    env.DB.prepare(`INSERT INTO versions (project_id, n, note, manifest, file_count, bytes, files, status, stage, created_at, base, actor, branch, change_number)
      SELECT id, next_version - 1, ?3, ?4, ?5, ?6, ?7, 'queued', 'Copying files', ?8, ?9, ?10, ?11, ?12 FROM projects WHERE id = ?1 AND alloc_token = ?2`)
      .bind(p.id, tok, note.slice(0, 300), JSON.stringify(manifest), files.length, files.reduce((a, f) => a + f.size, 0), sigs, t, opts.base ?? null, (opts.actor || '').slice(0, 120), branch, opts.change ?? null),
    // the workspace now matches this version: checkout_version and list_files say what changed since
    ...(opts.keepWsBase ? [] : branch
      ? [env.DB.prepare('UPDATE branches SET head_version = (SELECT next_version - 1 FROM projects WHERE id = ?1 AND alloc_token = ?2), ws_base = (SELECT next_version - 1 FROM projects WHERE id = ?1 AND alloc_token = ?2), updated_at = ?3 WHERE id = ?4 AND EXISTS (SELECT 1 FROM projects WHERE id = ?1 AND alloc_token = ?2)').bind(p.id, tok, t, branch)]
      : [env.DB.prepare('UPDATE projects SET ws_base = next_version - 1 WHERE id = ?1 AND alloc_token = ?2').bind(p.id, tok)]),
    env.DB.prepare('SELECT next_version - 1 AS n FROM projects WHERE id = ?1 AND alloc_token = ?2').bind(p.id, tok),
  ];
  const res = await env.DB.batch(stmts);
  const n = (res[res.length - 1].results?.[0] as { n?: number } | undefined)?.n;
  if (!n) return null;
  try {
    // An engine export has thousands of files (Cocos's import/, RPG Maker's img/ and audio/), so they are copied three
    // at a time: each copy holds a read and a write open, and a Worker has six connections.
    let next = 0;
    const copy = async () => {
      for (let f = files[next++]; f; f = files[next++]) {
        const obj = await env.FILES.get(fileObjectKey(ws, f));
        if (!obj) { next = files.length; throw new AppError(500, `Workspace file vanished: ${f.path}`); }
        await env.FILES.put(verKey(p.id, n, f.path), obj.body, { httpMetadata: { contentType: f.ctype } }).catch((e) => { next = files.length; throw e; });
      }
    };
    const done = await Promise.allSettled([copy(), copy(), copy()]);
    const failed = done.find((d) => d.status === 'rejected') as PromiseRejectedResult | undefined;
    if (failed) throw failed.reason;
  } catch (e) {
    await env.DB.prepare("UPDATE versions SET status = 'failed', stage = ? WHERE project_id = ? AND n = ?").bind(`Failed: ${String((e as Error).message || e).slice(0, 200)}`, p.id, n).run();
    throw e;
  }
  await env.DB.prepare("UPDATE versions SET stage = 'Queued' WHERE project_id = ? AND n = ? AND stage = 'Copying files'").bind(p.id, n).run();
  return (await getVersion(env, p.id, n))!;
}

/**
 * What the verification established is wrong with a version, as opposed to what it could not check (review 2026-12-20 H1):
 * the content review refused it (not "could not run"), the conduct check caught it, or the originality check found a copy
 * (not the manual hold when the judge could not finish). A person's approval never outweighs these: only a new version
 * that passes them can go live.
 */
export function confirmedFindings(report: unknown): { id: string; label: string; detail: string }[] {
  const checks = (report && typeof report === 'object' && Array.isArray((report as { checks?: unknown }).checks) ? (report as { checks: any[] }).checks : []);
  return checks.filter((c) => c && c.ok === false && (
    c.id === 'conduct'
    || (c.id === 'content' && c.label !== 'Content review')
    || (c.id === 'original' && c.label !== 'Original work review')
  )).map((c) => ({ id: String(c.id), label: String(c.label || c.id), detail: String(c.detail || '').slice(0, 300) }));
}

export function versionEligible(v: Version, browserRequired: boolean): { ok: boolean; reason: string; review?: 'needed' | 'pending' | 'denied'; findings?: { id: string; label: string; detail: string }[] } {
  const report = parseJson<{ ok?: boolean; gpuLimited?: boolean; browser?: string }>(v.report, {});
  if (v.status === 'verified' && report.ok) return { ok: true, reason: 'Automated browser check passed.' };
  // a finding about the game itself is not something the browser failed to check: no review can let it through
  const findings = confirmedFindings(report);
  if (findings.length && v.status !== 'queued' && v.status !== 'deploying' && v.status !== 'verifying') {
    return { ok: false, findings, reason: `Version ${v.n} failed a check that a review cannot override: ${findings.map((f) => `${f.label}${f.detail ? ` (${f.detail})` : ''}`).join('; ')}. Fix it and deploy a new version.` };
  }
  // The verification browser could not pass this version. The creator's own preview session proves little on its own
  // (its heartbeats are plain requests anyone can script, and the content review saw no frames), so a version qualified
  // only by it always needs an admin's approval too (audit L8: the owner can no longer self-grant the check).
  void browserRequired;
  // the originality judge could not finish during verification, and nothing else failed: the manual originality review
  // decides (its own columns, so an approval for another reason never answers it; moderation review 2026-12-21)
  const failedChecks = Array.isArray((report as { checks?: unknown }).checks) ? (report as { checks: any[] }).checks.filter((c) => c && c.ok === false) : [];
  if (v.status === 'failed' && v.orig_review && failedChecks.length && failedChecks.every((c) => c.id === 'original' && c.label === 'Original work review')) {
    if (v.orig_review === 'approved') return { ok: true, reason: 'Passed verification; the platform reviewed it next to a similar game and approved it as original work.' };
    if (v.orig_review === 'denied') return { ok: false, review: 'denied', reason: `The platform reviewed version ${v.n} next to another creator's game and did not approve it as original work${v.orig_review_note ? `: ${v.orig_review_note}` : '.'}` };
    return { ok: false, review: 'pending', reason: `Version ${v.n} is like another creator's game, so a platform admin compares them before it can go live.` };
  }
  if (v.human_ok && v.status !== 'queued' && v.status !== 'deploying' && v.status !== 'verifying') {
    if (v.review === 'approved') return { ok: true, reason: 'Qualified by a clean preview session and approved by the platform.' };
    if (v.review === 'denied') return { ok: false, review: 'denied', reason: `The platform did not approve version ${v.n}${v.review_note ? `: ${v.review_note}` : '.'}` };
    if (v.review === 'pending') return { ok: false, review: 'pending', reason: `Version ${v.n} is waiting for the platform to review it. The verification browser could not run it, so a person checks it before it goes live; it is published as soon as it is approved.` };
    return { ok: false, review: 'needed', reason: `Version ${v.n} needs a review by the platform: the verification browser could not run it. Call publish to ask for the review; it goes live as soon as it is approved.` };
  }
  if (v.status === 'queued' || v.status === 'deploying' || v.status === 'verifying') return { ok: false, reason: `Version ${v.n} is still ${v.status}. Call list_versions {project, version} again in a few seconds.` };
  return { ok: false, reason: `Version ${v.n} has not passed verification.` };
}

/**
 * Default candidate version for `publish` when `version` is omitted (Item 17): scans main-line versions (`branch IS NULL`)
 * in reverse version order in batches until the newest eligible version (passing automated verification or approved after
 * human review) is found, without stopping at 20 versions. If none is eligible, returns the newest main version so the
 * release gate reports its real failure reason.
 */
export async function selectDefaultPublishVersion(db: D1Database, projectId: string, browserRequired: boolean): Promise<Version | null> {
  let cursor: number | null = null;
  let newest: Version | null = null;
  for (;;) {
    const stmt: D1PreparedStatement = cursor === null
      ? db.prepare('SELECT * FROM versions WHERE project_id = ? AND branch IS NULL ORDER BY n DESC LIMIT 20').bind(projectId)
      : db.prepare('SELECT * FROM versions WHERE project_id = ? AND branch IS NULL AND n < ? ORDER BY n DESC LIMIT 20').bind(projectId, cursor);
    const rows = await stmt.all<Version>();
    if (!rows.results.length) break;
    if (!newest) newest = rows.results[0];
    const hit = rows.results.find((x) => versionEligible(x, browserRequired).ok);
    if (hit) return hit;
    if (rows.results.length < 20) break;
    cursor = rows.results[rows.results.length - 1].n;
  }
  return newest;
}

export function publicVersion(v: Version, origin: string) {
  return {
    version: v.n, note: v.note, status: v.status, stage: v.stage, files: v.file_count, bytes: v.bytes, created_at: v.created_at, verified_at: v.verified_at,
    published_at: v.published_at, human_ok: !!v.human_ok, screenshot: v.screenshot_key ? `${origin}/api/media/${v.screenshot_key}` : null, report: parseJson(v.report, null),
    compat: parseJson<Manifest>(v.manifest, {} as Manifest).compat ?? null,
    meta: parseJson<Manifest>(v.manifest, {} as Manifest).meta ?? null,
    controls: parseJson<Manifest>(v.manifest, {} as Manifest).controls ?? null,
    network: parseJson<Manifest>(v.manifest, {} as Manifest).network ?? null,
    // the scripts players get minified (the default; gcp.json "publish": { "minify": false } turns it off; src/player-build.js)
    // and every version: the files players get without inline source maps, and those that still carry one (to rebuild)
    player_copies: ((m) => (m ? { files: m.files.map((f) => f.path), bytes_saved: m.saved, not_minified: m.skipped, inline_maps_left: (m.kept || []).flatMap((g) => g.paths.map((path) => ({ path, why: g.why }))), inline_maps_left_total: (m.kept || []).reduce((n, g) => n + g.paths.length, 0) } : null))(parseJson<Manifest>(v.manifest, {} as Manifest).min),
  };
}

/**
 * A version's compatibility record. Versions deployed before requirements existed get theirs detected from their frozen
 * files the first time anyone asks, and stored, so every live game has a Compatibility section.
 */
export async function ensureCompat(env: Env, v: Version, opts: { persist?: boolean } = {}): Promise<Compat> { return (await ensureVersionMeta(env, v, opts)).compat; }

/** A version's compatibility and metadata records, detected from its frozen files and stored the first time anyone asks. */
export async function ensureVersionMeta(env: Env, v: Version, opts: { persist?: boolean } = {}): Promise<{ compat: Compat; meta: MetaRecord; controls: TouchControls }> {
  const m = parseJson<Manifest>(v.manifest, {} as Manifest);
  if (m.compat?.v === 1 && m.meta?.v === 1 && m.controls?.v === 1) return { compat: m.compat, meta: m.meta, controls: m.controls };
  const files = parseJson<{ path: string; size: number }[]>(v.files, []), texts = new Map<string, string>();
  for (const f of files) {
    if (!isText(f.path) || f.path.startsWith('server/') || f.size > 6 * 1024 * 1024 || texts.size >= 200) continue;   // server code is not what the browser runs
    const obj = await env.FILES.get(verKey(v.project_id, v.n, f.path));
    if (obj) texts.set(f.path, await obj.text());
  }
  let raw: Record<string, unknown> = {};
  try { const j = texts.has('gcp.json') ? JSON.parse(texts.get('gcp.json')!) : null; if (j && typeof j === 'object' && !Array.isArray(j)) raw = j; } catch { /* checked at deploy */ }
  const paths = files.map((f) => f.path);
  const bareImports = [...texts.values()].some((s) => /\b(?:from|import)\s*\(?\s*["'](?![./]|https?:|data:|blob:)[^"'\s]+["']/.test(s));
  const compat = m.compat?.v === 1 ? m.compat : buildCompat(raw.requirements, { texts, paths, bareImports, orientation: typeof m.orientation === 'string' ? m.orientation : undefined }, v.bytes).compat;
  const meta = m.meta?.v === 1 ? m.meta : buildMeta(raw, texts, paths).record;
  const controls = m.controls?.v === 1 ? m.controls : buildControls({ texts, declared: raw.controls, declaredInput: compat.declared ? compat.requirements.input : null }).controls;
  if (opts.persist !== false) {
    await env.DB.prepare('UPDATE versions SET manifest = ? WHERE project_id = ? AND n = ?').bind(JSON.stringify({ ...m, compat, meta, controls }), v.project_id, v.n).run();
  }
  return { compat, meta, controls };
}

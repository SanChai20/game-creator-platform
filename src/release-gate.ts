// The release gate: the platform's requirements for a version to go live, in one place, checked on the server.
//
// Every way a version reaches players passes through here: the publish and rollback tools, an admin approving a review,
// an admin publishing, and a creator putting a game back online from the console. The pipeline runs the gate again right
// before the switch (src/pipeline.ts), so what an agent, a client or a queued job says never matters: a version that
// fails a rule does not go live. Each rule says what failed, why, and what to do about it, and the outcome is stored on
// the version with the ruleset it was judged by.
//
// Admins can waive a waivable rule for one version (with a reason and an end date). Rules that protect players or other
// creators (content, conduct, originality, the files themselves, account standing) can never be waived.
import { AppError, type Env, type Project, type User, type Version } from './env';
import { getSettings, type Settings } from './settings';
import { licenseOf } from './license';
import { sellerBlock } from './earnings';
import { ensureVersionMeta, logEvent, versionEligible } from './projects';
import { overBudget } from './storage';
import { skillGate } from './skills';
import { publishGate, type OriginalityRefusal } from './originality-check';
import { missingToPublish } from './contracts/game';
import { now, parseJson } from './util';
import { hasDesignedCover, LANG_NAMES_EN, listingCoverage, missingBaseListing } from './listing';
import { deviceProblems } from './platform-requirements.js';
// @ts-ignore plain JS module
import { DEVICE_PROFILES } from './verify-core.js';
import { capGate } from './store-quality';
import { holdReason } from './copyright-core';
import { checkCover, coverRules } from './cover-spec.js';

/** The ruleset's version. Bump it whenever a rule is added or tightened; each stored outcome names the one it used. */
export const RULESET = '2026-12-20.1';

export type GateMode = 'publish' | 'rollback' | 'restore';
export type RuleStatus = 'pass' | 'fail' | 'waived' | 'skipped';
export interface RuleOutcome {
  id: string; title: string; status: RuleStatus; waivable: boolean;
  reason?: string; fix?: string; code?: string; http?: number;
  review?: 'needed' | 'pending' | 'denied';
  missing?: string[];
  waiver?: { reason: string; by: string; until: number };
}
export interface GateResult { ok: boolean; ruleset: string; mode: GateMode; project: string; version: number; checked_at: number; rules: RuleOutcome[]; failures: RuleOutcome[]; waived: string[] }

/**
 * The platform requirements as a list players, creators and admins can read: the same text the console, docs and tools
 * show. These are mandatory. Game design (orientation, layout, cover, loading screen, sound) is never one of them: those
 * are recommendations (src/standards.js, src/platform-requirements.js).
 */
export const RULES: { id: string; title: string; modes: GateMode[]; waivable: boolean; what: string }[] = [
  { id: 'game_status', title: 'The game is allowed on the platform', modes: ['publish', 'rollback', 'restore'], waivable: false, what: 'A game the platform removed cannot go live again until an admin restores it.' },
  { id: 'copyright', title: 'No copyright notice holds it offline', modes: ['publish', 'rollback', 'restore'], waivable: false, what: 'A game whose access was disabled after a valid copyright notice (/legal/copyright) stays offline, by any path, until the notice is withdrawn or the creator\'s counter-notice runs its course.' },
  { id: 'allowed_content', title: 'Its content is allowed on the platform', modes: ['publish', 'rollback', 'restore'], waivable: false, what: 'Explicit sexual content is never sold or hosted, declared or not (the Content and Acceptable Use Policy, and the rules of the platform\'s payment providers). A version that declares content.sexual "explicit" cannot go live.' },
  { id: 'account', title: 'The creator\'s account is in good standing', modes: ['publish', 'rollback', 'restore'], waivable: false, what: 'A suspended account cannot put games live.' },
  { id: 'violation_fixed', title: 'A problem the platform found is fixed', modes: ['publish', 'rollback', 'restore'], waivable: false, what: 'A game the platform took offline for a fixable problem goes live again only with a newer version that fixes it; the version that had the problem, and older ones, stay offline. Its buyers keep playing meanwhile.' },
  { id: 'seller', title: 'A paid game\'s creator can sell', modes: ['publish', 'rollback', 'restore'], waivable: false, what: 'A game with a price goes live only when its creator is allowed to sell (an active account not barred by a serious risk finding or paused for a review) and has a selling account that takes payments: buyers pay the creator there. Free games need none of this.' },
  { id: 'license', title: 'A paid game\'s creator has a valid creator license', modes: ['publish', 'rollback', 'restore'], waivable: false, what: 'Publishing a paid game needs a valid creator license while the platform requires one. Free games need no creator license.' },
  { id: 'jam_lock', title: 'Not locked for official jam judging', modes: ['publish', 'rollback'], waivable: false, what: 'An active entry in an official game jam cannot switch to a different version after submissions close until the jam\'s results are frozen.' },
  { id: 'release_kind', title: 'The release is what it says it is', modes: ['publish', 'rollback', 'restore'], waivable: false, what: 'A rollback only goes back to a version that was live before, and putting a game back online only brings back its last live version. Anything else is a new release and meets every rule.' },
  { id: 'main_line', title: 'It is a version of the game, not of a branch', modes: ['publish', 'rollback', 'restore'], waivable: false, what: 'A version deployed from a collaborator\'s branch never goes live by any path: the change is merged into the game first, and the merged version is what goes live.' },
  { id: 'files_kept', title: 'The version\'s files are still kept', modes: ['publish', 'rollback', 'restore'], waivable: false, what: 'Versions older than the platform keeps files for cannot go live.' },
  { id: 'files_intact', title: 'The files are the ones that were verified', modes: ['publish', 'rollback', 'restore'], waivable: false, what: 'Every file of the version is present, the size it was frozen at, and unchanged since; its pages, gcp.json, server code and the player copies are compared byte for byte with the digests recorded when they were made.' },
  { id: 'verified', title: 'It passed verification', modes: ['publish', 'rollback', 'restore'], waivable: true, what: 'The automated browser check passed (boots with GCP.ready(), keeps answering, a real picture, survives input, serves every file, no uncaught errors, stays on the page, keeps running on an emulated iPhone and iPad through taps and a drag, and is playable: it reacts to the player\'s input, keeps running through bot play (random keys, clicks, drags and taps); a score or an ending is optional and only lifts its ranking), or a person approved a version the browser could not run. An admin can waive only checks a verifier can get wrong; boot, conduct, originality and content failures stand.' },
  { id: 'game_review', title: 'A person confirmed it is a game', modes: ['publish'], waivable: false, what: 'When the verification finds no game in a version (nothing answers the player, or an interactive page with no game loop, such as an article, a calculator or a promotional page), a platform admin looks at it before it goes live. Publishing asks for that review and the version goes live as soon as it is approved. Creative tools, toys and sandbox games are approved like any other game; the review keeps pages that are not games out of the store.' },
  { id: 'content_review', title: 'A person looked at content the review was unsure of', modes: ['publish'], waivable: false, what: 'When the content review is not sure a version is fine to show players and refuses nothing (it found the game fine with less likelihood than the content_ai_review_below setting), a platform admin looks at it before it goes live. Publishing asks for that review and the version goes live as soon as it is approved.' },
  { id: 'current_checks', title: 'It was verified against today\'s requirements', modes: ['publish'], waivable: true, what: 'A new release must have been checked by every verification check the platform runs today: the frame hand-over (capture, advice only), the phone and tablet pass, and the rest. A version verified before a check existed is deployed again first.' },
  { id: 'every_device', title: 'It is playable on computers, and by touch on the tablets and phones it lists', modes: ['publish'], waivable: false, what: 'Every game on the platform must be playable on computers: requirements.devices lists desktop, and a computer player can play with a keyboard or a mouse. Tablets and phones are the game\'s choice; when it lists them, a phone or tablet player can play by touch (touch controls of the game\'s own, or the platform\'s on-screen controls standing in for its keys). The store shows a game only to players on a device it lists. Which way up the game is played (landscape, portrait or both) is the game\'s own design choice and is not part of this.' },
  { id: 'metadata', title: 'Its store metadata is complete', modes: ['publish'], waivable: true, what: 'Genre, 2 to 8 tags, listing_language, non-empty plain-text tagline, description and controls, requirements, languages, players and content descriptors are on record.' },
  { id: 'store_cover', title: 'It has a designed 16:9 store cover', modes: ['publish'], waivable: true, what: 'A designed 16:9 cover image (1920x1080 recommended, at least 1280x720, png/jpg/webp under 2 MB, safe area x 30%–80%, y 12%–86%) is set with update_project {cover}. The automatic verification screenshot cannot be used as the store cover. Localized covers per language (update_project {covers}) are recommended whenever the cover includes title text.' },
  { id: 'listing_languages', title: 'Its store listing is in all 6 platform languages', modes: ['publish'], waivable: true, what: 'Everything about the game outside the game follows the player\'s platform language. All 6 platform languages (English, Simplified and Traditional Chinese, Japanese, Korean, Spanish) must have non-empty plain-text title, tagline, description and controls in game_metadata {listing_translations} (with tagline not repeating title, and no Markdown or HTML). Per-language covers (update_project {covers}) are recommended whenever the cover shows text.' },
  { id: 'publish_cap', title: 'It fits the creator\'s weekly cap on new games', modes: ['publish'], waivable: true, what: 'A creator can put a few new games live in any 7 days (3 by default), one more for each of their live games that players rate well (5 or more ratings averaging 4 stars), up to 10. Updates to games that are already live are never limited.' },
  { id: 'storage', title: 'It fits the game\'s storage', modes: ['publish'], waivable: false, what: 'All of its files fit the game\'s storage and file count. An admin can give the game more storage instead.' },
  { id: 'build_skill', title: 'Its build skill is up to date', modes: ['publish'], waivable: true, what: 'A game that shares its build skill in the Creator Store has one written for this exact version: canonical base in English only, plus translations for every other platform language (zh, zh-TW, ja, ko, es).' },
  { id: 'original', title: 'It is original work and safe for players', modes: ['publish', 'rollback', 'restore'], waivable: false, what: 'Compared again with every other creator\'s live game right before it goes live, and reviewed for content when it never was. Copies and content that is never allowed are refused.' },
];
const RULE = new Map(RULES.map((r) => [r.id, r]));

/** Verification checks a verifier can get wrong (a slow software GPU, a flaky input pass): an admin may waive these. */
const WAIVABLE_CHECKS = /^(renders|picture|input|responds|files|clean|server|playthrough|capture|pause|two_players|bot_play|input_handled|device_.+)$/;
/** Checks every browser-verified version must carry today. Older reports that lack one are not current. */
export const REQUIRED_CHECKS = ['deployed', 'boots', 'picture', 'files', 'conduct', 'clean', 'capture'];
/** The playability checks (src/verify-core.js), required while verify_playability_required is on. */
export const PLAYABILITY_CHECKS = ['bot_play', 'input_handled'];

interface Check { id: string; ok: boolean; label?: string; detail?: string; hint?: string; soft?: boolean }
interface Report { ok?: boolean; checks?: Check[]; gpuLimited?: boolean; browser?: string; devices?: unknown[]; originality?: unknown }

export interface GateInput {
  mode: GateMode;
  /** When true, evaluate the gate without writing lazy manifest backfills to D1. */
  readOnly?: boolean;
  /** Open Implementation as it will be once this release goes live (the publish tool may change it in the same call). */
  openImplementation?: boolean;
  /** When true, checks eligibility without mutating/binding an issued jam publish pass. */
  dryRun?: boolean;
  /** Optional wall-clock override (unix ms) for deterministic tests. */
  at?: number;
  /** Stand-ins for tests; production uses the real checks. */
  deps?: { originality?: (env: Env, p: Project, v: Version, opts?: { dryRun?: boolean }) => Promise<OriginalityRefusal | null>; settings?: Settings; cap?: typeof capGate };
}

/** Whether a version's verification report is current: every check that exists today ran on it, and none only warned. */
export function currentChecks(v: Version, s: Pick<Settings, 'verify_capture_required' | 'verify_devices'> & Partial<Pick<Settings, 'verify_playability_required' | 'content_check'>>): { ok: boolean; problems: string[] } {
  const r = parseJson<Report>(v.report, {});
  // A version the verification browser could not run went through a person instead; the review is its check.
  // So does one an admin let qualify by a clean preview session alone (verify_browser_required off).
  if (!(v.status === 'verified' && r.ok)) return { ok: true, problems: [] };
  const checks = Array.isArray(r.checks) ? r.checks : [];
  const ids = new Set(checks.map((c) => c.id)), problems: string[] = [];
  const missing = [...REQUIRED_CHECKS, ...(s.verify_playability_required === false ? [] : PLAYABILITY_CHECKS)].filter((id) => !ids.has(id));
  if (missing.length) problems.push(`its report has no ${missing.join(', ')} check${missing.length > 1 ? 's' : ''} (it was verified before ${missing.length > 1 ? 'they' : 'it'} existed)`);
  // the capture check is advice (the frame hand-over serves the creator's feedback screenshots; how the game draws its
  // interface is the game's choice), so a capture finding never holds a release back: only a report without the check is old
  // the phone and tablet pass: every game must play on phones and tablets, so it is required while the platform runs it
  const profiles = String(s.verify_devices || '').split(',').map((x) => x.trim()).filter(Boolean);
  // an empty list is no pass either (audit R19 re-review): a report has a result for each phone or tablet it ran on
  if (profiles.length && !(Array.isArray(r.devices) && r.devices.length)) problems.push('the phone and tablet pass did not run on it');
  else if (profiles.length) {
    // every device the platform plays games on today, each with a result that passed (moderation review 2026-12-21: a
    // report from an iPhone-only pass counted while the platform also asked for the iPad)
    const ran = (r.devices as { id?: unknown; ok?: unknown }[]).filter((d) => d && typeof d.id === 'string');
    // a result counts only with an explicit ok: true (recheck 2026-12-21: a report naming the iPad without ok passed)
    const missing = profiles.filter((id) => (DEVICE_PROFILES as Record<string, unknown>)[id] && !ran.some((d) => (d.id === id || String(d.id).startsWith(`${id}-`)) && d.ok === true));
    const failed = ran.filter((d) => d.ok === false).map((d) => String(d.id));
    if (missing.length) problems.push(`the phone and tablet pass did not run on ${missing.join(', ')}`);
    if (failed.length) problems.push(`it did not pass on ${failed.join(', ')}`);
  }
  // the content review is part of verification while it is on: a report without it was made before it, or without it
  if (s.content_check && !ids.has('content')) problems.push('its report has no content review');
  return { ok: !problems.length, problems };
}

/** Files are written just before their version's record; anything this much later was rewritten (as in src/audit.ts). */
const FROZEN_SLACK_MS = 10 * 60 * 1000;

/** The files whose bytes are compared with their recorded digest, not only their size and time (audit 2026-12-06 L-04):
    what decides what runs (pages, gcp.json, server code and the modules it shares). Player copies are all compared. */
const KEY_FILE = /^(?:[^/]*\.html?|gcp\.json|server\/.+|shared\/.+)$/i;
const HASH_BUDGET = 64 * 1024 * 1024;   // bytes read for digests in one check; past it, the rest are checked by size and time
async function digestOf(env: Env, key: string): Promise<string | null> {
  const o = await env.FILES.get(key);
  if (!o) return null;
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', await o.arrayBuffer()));
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
}

async function filesIntact(env: Env, v: Version): Promise<string | null> {
  const files = parseJson<{ path: string; size: number; sha?: string }[]>(v.files, []), want = new Map(files.map((f) => [f.path, f]));
  const prefix = `v/${v.project_id}/${v.n}/`, seen = new Set<string>(), problems: string[] = [];
  const toHash: { key: string; path: string; sha: string; size: number; copy: boolean }[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const l = await env.FILES.list({ prefix, cursor, limit: 1000 } as R2ListOptions);
    for (const o of l.objects) {
      const path = o.key.slice(prefix.length);
      seen.add(path);
      // the same rules as the bucket audit (src/audit.ts): part of the version, its recorded size, not written after it froze
      const f = want.get(path);
      const why = !f ? 'not part of its version' : f.size !== o.size ? `size differs from the version record (${f.size} recorded)` : o.uploaded.getTime() > v.created_at + FROZEN_SLACK_MS ? 'written after its version was frozen' : null;
      if (why && problems.length < 5) problems.push(`${path}: ${why}`);
      if (!why && f && f.sha && KEY_FILE.test(path)) toHash.push({ key: o.key, path, sha: f.sha, size: o.size, copy: false });
    }
    if (!l.truncated) break;
    cursor = (l as { cursor?: string }).cursor;
  }
  for (const p of want.keys()) if (!seen.has(p) && problems.length < 5) problems.push(`${p}: missing`);
  // the player copies served instead (minified, or without inline source maps; src/player-build.js): exactly the ones the pipeline recorded
  const min = parseJson<{ min?: { at: number; files: { path: string; size: number; sha?: string }[] } }>(v.manifest, {}).min;
  if (min?.files?.length) {
    const copies = new Map(min.files.map((f) => [f.path, f])), cprefix = `pv/${v.project_id}/${v.n}/`, cseen = new Set<string>();
    let cur: string | undefined;
    for (let page = 0; page < 20; page++) {
      const l = await env.FILES.list({ prefix: cprefix, cursor: cur, limit: 1000 } as R2ListOptions);
      for (const o of l.objects) {
        const path = o.key.slice(cprefix.length), f = copies.get(path);
        cseen.add(path);
        const why = !f ? 'player copy not recorded' : f.size !== o.size ? `player copy size differs (${f.size} recorded)` : o.uploaded.getTime() > min.at + FROZEN_SLACK_MS ? 'player copy written after it was recorded' : null;
        if (why && problems.length < 5) problems.push(`${path}: ${why}`);
        if (!why && f && f.sha) toHash.push({ key: o.key, path, sha: f.sha, size: o.size, copy: true });
      }
      if (!l.truncated) break;
      cur = (l as { cursor?: string }).cursor;
    }
    for (const p of copies.keys()) if (!cseen.has(p) && problems.length < 5) problems.push(`${p}: player copy missing`);
  }
  // the bytes of what decides what runs, against the digests recorded when they were frozen (player copies first: every
  // one of them is served in place of a verified file)
  let budget = HASH_BUDGET;
  for (const h of toHash.sort((a, b) => Number(b.copy) - Number(a.copy))) {
    if (problems.length >= 5 || h.size > budget) continue;
    budget -= h.size;
    if ((await digestOf(env, h.key)) !== h.sha) problems.push(`${h.path}: ${h.copy ? 'player copy ' : ''}content differs from the ${h.copy ? 'one recorded' : 'version record'}`);
  }
  return problems.length ? problems.join('; ') : null;
}

export interface Waiver { project_id: string; version: number; rule: string; reason: string; created_by: string; created_at: number; expires_at: number; revoked_at: number | null }
export async function activeWaivers(env: Env, pid: string, n: number): Promise<Map<string, Waiver>> {
  const rows = await env.DB.prepare('SELECT * FROM release_waivers WHERE project_id = ? AND version = ? AND revoked_at IS NULL AND expires_at > ?').bind(pid, n, now()).all<Waiver>();
  return new Map(rows.results.map((w) => [w.rule, w]));
}

export interface JamPublishPass {
  id: string;
  jam_id: string;
  status: string;
  project_id: string | null;
  expires_at: number;
}

/**
 * Finds an active official-jam free entry pass (`jam_publish_passes`) for `userId`.
 * When `projectId` is given, prefers a pass already bound/consumed for that project, then falls back to an
 * unbound `issued` pass for an official jam with `allow_free_entry = 1` whose entries are still open.
 */
export async function activeJamPass(env: Env, userId: string, projectId?: string | null, at = now()): Promise<JamPublishPass | null> {
  if (projectId) {
    const bound = await env.DB.prepare(
      `SELECT jp.id, jp.jam_id, jp.status, jp.project_id, jp.expires_at
       FROM jam_publish_passes jp
       JOIN jams j ON j.id = jp.jam_id
       WHERE jp.user_id = ?1
         AND jp.project_id = ?2
         AND jp.status IN ('bound', 'consumed')
         AND jp.expires_at > ?3
         AND j.featured = 1
         AND j.allow_free_entry = 1
         AND j.status = 'active'
       ORDER BY jp.expires_at DESC
       LIMIT 1`
    ).bind(userId, projectId, at).first<JamPublishPass>();
    if (bound) return bound;
  }
  return env.DB.prepare(
    `SELECT jp.id, jp.jam_id, jp.status, jp.project_id, jp.expires_at
     FROM jam_publish_passes jp
     JOIN jams j ON j.id = jp.jam_id
     WHERE jp.user_id = ?1
       AND jp.project_id IS NULL
       AND jp.status = 'issued'
       AND jp.expires_at > ?2
       AND j.featured = 1
       AND j.allow_free_entry = 1
       AND j.status = 'active'
       AND j.ends_at > ?2
     ORDER BY jp.issued_at ASC
     LIMIT 1`
  ).bind(userId, at).first<JamPublishPass>();
}

/**
 * Atomically binds an issued free official jam entry pass to a single `projectId` (`issued` -> `bound`),
 * or confirms it is already bound/consumed for the exact same `projectId`.
 */
export async function bindJamPass(env: Env, passId: string, userId: string, projectId: string, at = now()): Promise<boolean> {
  try {
    const r = await env.DB.prepare(
      `UPDATE jam_publish_passes
       SET project_id = ?2, status = 'bound'
       WHERE id = ?1
         AND user_id = ?3
         AND status IN ('issued', 'bound')
         AND (project_id IS NULL OR project_id = ?2)
         AND expires_at > ?4`
    ).bind(passId, projectId, userId, at).run();
    if (r.meta?.changes) return true;
  } catch (e) {
    if (!/UNIQUE/i.test(String((e as Error).message))) throw e;
  }
  const same = await env.DB.prepare(
    `SELECT 1 FROM jam_publish_passes
     WHERE id = ?1 AND user_id = ?2 AND project_id = ?3 AND status IN ('bound', 'consumed') AND expires_at > ?4`
  ).bind(passId, userId, projectId, at).first();
  return !!same;
}

/**
 * Returns the active official jam locking new releases for `projectId` (non-disqualified entry in an official jam
 * past `ends_at` and before `results_status = 'frozen'`, or explicitly in `auditing`/`jury_review`), or null.
 */
export async function jamUploadLock(env: Env, projectId: string, at = now()): Promise<{ jam_id: string; slug: string; title: string; results_status: string } | null> {
  return env.DB.prepare(
    `SELECT j.id AS jam_id, j.slug, j.title, j.results_status
     FROM jam_entries e
     JOIN jams j ON j.id = e.jam_id
     WHERE e.project_id = ?1
       AND e.disqualified_at IS NULL
       AND j.status = 'active'
       AND j.kind = 'jam'
       AND j.featured = 1
       AND ((j.ends_at <= ?2 AND j.results_status != 'frozen') OR j.results_status IN ('auditing', 'jury_review'))
     ORDER BY j.ends_at DESC
     LIMIT 1`
  ).bind(projectId, at).first<{ jam_id: string; slug: string; title: string; results_status: string }>();
}

/** Why a version's verification judged it not a game (src/originality.js gameness), or null when it is one or was not judged. */
/** Why a version waits for a person to look at its content: the content review was unsure and refused nothing. */
export function contentReviewWhy(v: Pick<Version, 'report'>): string | null {
  const c = parseJson<{ content?: { review?: string; reason?: string } }>(v.report, {}).content;
  return c && c.review === 'needed' ? String(c.reason || 'the content review was unsure') : null;
}

/** The content review's "is it a game?" answer from which a version the rules call a game still waits for a person
 * (owner decision 2026-12-21: review, never refuse). */
export const AI_NOT_GAME = 0.5;
export function gameKindReview(v: Pick<Version, 'report'>): string | null {
  const r = parseJson<{ originality?: { game?: string }; content?: { not_game?: number }; botPlay?: { doubt?: boolean } }>(v.report, {});
  const g = r.originality?.game, ng = r.content?.not_game;
  if (g === 'not_game') return 'nothing in it answers the player';
  if (g === 'unsure') return 'an interactive page with no game loop';
  if (g && typeof ng === 'number' && ng >= AI_NOT_GAME) return `the content review saw no game being played in it (${Math.round(ng * 100)}% likely not a game)`;
  if (g && r.botPlay?.doubt) return 'its screen moves by itself and looked exactly the same with and without input';
  return null;
}

const statusOfRule = (out: RuleOutcome[], id: string) => out.find((r) => r.id === id)?.status;

/**
 * Where a version stands with the reviews a person gives beyond verification: confirming it is a game (game_review) and
 * the manual originality review. Read-only, for answers that list versions (list_versions): the same reasons the gate
 * holds a version for (moderation review 2026-12-21: a denied version was listed as can_publish). null: no review holds it.
 */
export function reviewHold(v: Pick<Version, 'report' | 'review' | 'orig_review'>): 'needed' | 'pending' | 'denied' | null {
  if (v.orig_review === 'denied') return 'denied';
  if ((gameKindReview(v) || contentReviewWhy(v)) && v.review !== 'approved') return v.review === 'denied' ? 'denied' : v.review === 'pending' ? 'pending' : 'needed';
  if (v.orig_review === 'pending') return 'pending';
  return null;
}

/** Runs every rule for this release and returns each outcome. Never throws for a failed rule; see assertReleasable. */
export async function releaseGate(env: Env, p: Project, v: Version, input: GateInput): Promise<GateResult> {
  const s = input.deps?.settings || await getSettings(env), mode = input.mode, at = input.at ?? now(), out: RuleOutcome[] = [];
  const waivers = await activeWaivers(env, p.id, v.n);
  const rule = (id: string, fail: Omit<RuleOutcome, 'id' | 'title' | 'status' | 'waivable'> | null, waivable = RULE.get(id)!.waivable) => {
    const def = RULE.get(id)!;
    if (!def.modes.includes(mode)) { out.push({ id, title: def.title, status: 'skipped', waivable: def.waivable, reason: `Not checked for a ${mode}.` }); return; }
    if (!fail) { out.push({ id, title: def.title, status: 'pass', waivable: def.waivable }); return; }
    const w = waivable ? waivers.get(id) : undefined;
    out.push({ id, title: def.title, waivable, ...fail, status: w ? 'waived' : 'fail', ...(w ? { waiver: { reason: w.reason, by: w.created_by, until: w.expires_at } } : {}) });
  };
  const has = (id: string) => RULE.get(id)!.modes.includes(mode);

  rule('game_status', p.status === 'removed' ? { code: 'removed', http: 403, reason: `This game was removed by the platform${p.removed_reason ? `: ${p.removed_reason}` : '.'}`, fix: 'Contact the platform. Only an admin can restore a removed game.' } : null);

  const hold = holdReason(p);
  rule('copyright', hold ? { code: 'copyright_hold', http: 403, reason: hold, fix: 'Answer the notice with a counter-notice at /legal/copyright if you believe it is a mistake, or remove the material and write to the platform\'s copyright agent.' } : null);

  // explicit sexual content is never allowed (/legal/content): this also stops a rollback to a version verified before the rule
  const declared = await ensureVersionMeta(env, v, { persist: !input.readOnly }).then((m) => m.meta.meta.content).catch(() => null);
  rule('allowed_content', declared?.sexual === 'explicit' ? { code: 'content_not_allowed', http: 409, reason: `Version ${v.n} declares explicit sexual content, which is never allowed on the platform: pornography and explicit sexual activity are not hosted or sold, declared or not.`, fix: 'Remove the explicit content from the game, declare content.sexual as what remains ("none", "suggestive", or "nudity" for non-sexual nudity), deploy_preview again and publish the new version.' } : null);

  const owner = await env.DB.prepare('SELECT id, role, status, creator, creator_plan, creator_until, creator_since FROM users WHERE id = ?').bind(p.owner_id).first<Pick<User, 'id' | 'role' | 'status' | 'creator' | 'creator_plan' | 'creator_until' | 'creator_since'>>();
  rule('account', !owner || owner.status !== 'active' ? { code: 'account_suspended', http: 403, reason: 'The creator\'s account is suspended, so its games cannot go live.', fix: 'Contact the platform.' } : null);
  // a game taken offline until fixed (owner decision 2026-12-13): only a newer version comes back
  rule('violation_fixed', p.violation_version != null && v.n <= p.violation_version ? { code: 'violation_not_fixed', http: 409, reason: `The platform took this game offline for a problem in version ${p.violation_version}, so that version and older ones cannot go live again.`, fix: 'Fix the problem, deploy_preview a new version and publish it.' } : null);
  // a paid game needs a creator who may sell, with a selling account that takes payments (src/earnings.ts sellerBlock)
  const sb = p.price_cents > 0 ? await sellerBlock(env, p.owner_id) : null;
  rule('seller', sb ? { code: sb.code, http: sb.status, reason: sb.message, fix: sb.code === 'seller_setup_required' ? 'Set up the selling account on the Sales page, or make the game free, then publish again.' : 'Contact the platform, or make the game free, then publish again.' } : null);
  rule('license', p.price_cents > 0 && s.creator_fee_required && !(owner && licenseOf(owner, at).active) ? {
    code: 'license_required', http: 403,
    reason: 'Publishing a paid game needs a valid creator license, and this account has none.',
    fix: 'Get a creator license at /license, or set the game price to 0 (free), then publish again.',
  } : null);

  if (has('jam_lock')) {
    const locked = await jamUploadLock(env, p.id, at);
    rule('jam_lock', locked ? {
      code: 'jam_upload_locked', http: 409,
      reason: `This game is an active entry in the official jam "${locked.title}" and cannot publish a different version while judging is underway.`,
      fix: 'Wait until the jam results are frozen before publishing a new release.',
    } : null);
  } else rule('jam_lock', null);

  const kind = mode === 'rollback' && !v.published_at ? `Version ${v.n} was never live, so it cannot be rolled back to.`
    : mode === 'restore' && !(p.status === 'offline' && p.live_version === v.n) ? `Only the version that was live when the game went offline can be brought back this way (version ${p.live_version ?? 'none'}${p.status === 'offline' ? '' : `; the game is ${p.status}`}).`
    : null;
  // a version that never passed verification cannot be published either, so the fix says what will work
  const el = versionEligible(v, s.verify_browser_required);
  rule('release_kind', kind ? { code: 'bad_request', http: 400, reason: kind, fix: el.ok ? `Publish version ${v.n} as a new release instead (publish {project, version: ${v.n}}).`
    : `Publishing version ${v.n} as a new release is refused too, because it has not passed verification (see the next item). Fix what list_versions {project, version: ${v.n}} reports, deploy_preview, and publish the new version.` } : null);

  // a branch's version: never live, whichever way it is asked for (audit 2026-12-06 L-04)
  const branch = (v as { branch?: string | null }).branch;
  rule('main_line', branch ? { code: 'branch_version', http: 409, reason: `Version ${v.n} was deployed from the branch "${branch}", so it cannot go live.`, fix: 'Merge the branch into the game (collab {action: "merge"}), then publish the merged version.' } : null);

  const purged = (v as { purged_at?: number | null }).purged_at;
  rule('files_kept', purged ? { code: 'files_purged', http: 400, reason: `Version ${v.n} is older than the platform keeps files for.`, fix: 'Call deploy_preview to make a new version from the workspace, then publish that.' } : null);
  const broken = purged ? null : await filesIntact(env, v);
  rule('files_intact', broken ? { code: 'files_changed', http: 409, reason: `Version ${v.n}'s files are not the ones that were verified: ${broken}.`, fix: 'Call deploy_preview to make a new version from the workspace, then publish that. If this keeps happening, contact the platform.' } : null);

  // verification, including the review path for versions the browser could not run
  if (el.ok) rule('verified', null);
  else {
    const report = parseJson<Report>(v.report, {}), failed = (report.checks || []).filter((c) => !c.ok);
    const running = v.status === 'queued' || v.status === 'deploying' || v.status === 'verifying';
    // a waiver can only cover a finished check that a verifier can get wrong; boot, conduct, originality and content stand
    const waivable = !el.review && !running && failed.length > 0 && failed.every((c) => WAIVABLE_CHECKS.test(c.id));
    const code = el.review === 'pending' ? 'awaiting_review' : el.review === 'denied' ? 'review_denied' : el.review === 'needed' ? 'review_needed' : 'not_verified';
    const fix = el.review === 'pending' ? 'Nothing to do once publish was called for it: it goes live by itself when a platform admin approves it. If publish was not called yet, call it to ask for that.'
      : el.review === 'denied' ? 'Fix what the review note says, deploy_preview again, and publish the new version.'
      : el.review === 'needed' ? 'Call publish to ask for the review; it goes live as soon as it is approved.'
      : running ? `Call list_versions {project, version: ${v.n}} again in a few seconds.`
      : `Call list_versions {project, version: ${v.n}} to read the failed checks, fix them, and deploy_preview again.`;
    rule('verified', { code, http: 409, review: el.review, reason: failed.length && !el.review ? `${el.reason} Failed: ${failed.map((c) => `${c.label || c.id}${c.detail ? ` (${String(c.detail).slice(0, 200)})` : ''}${c.hint ? `. To fix: ${String(c.hint).slice(0, 300)}` : ''}`).join('; ')}.` : el.reason, fix }, waivable);
  }

  // a version the verification found no game in waits for a person (owner decision 2026-12-20: review, never refuse)
  if (has('game_review')) {
    const kind = gameKindReview(v);
    rule('game_review', !kind ? null : v.review === 'approved' ? null
      : v.review === 'denied' ? { code: 'review_denied', http: 409, review: 'denied', reason: `The platform did not approve version ${v.n} as a game${v.review_note ? `: ${v.review_note}` : '.'}`, fix: 'Fix what the review note says, deploy_preview again, and publish the new version.' }
      : v.review === 'pending' ? { code: 'awaiting_review', http: 409, review: 'pending', reason: `Version ${v.n} is waiting for a platform admin to confirm it is a game (${kind}).`, fix: 'Nothing to do: the game goes live by itself once a platform admin approves it.' }
      : { code: 'review_needed', http: 409, review: 'needed', reason: `The verification found no game in version ${v.n} (${kind}), so a platform admin looks at it before it goes live.`, fix: 'Call publish to ask for the review; it goes live as soon as it is approved. If it is a game, make sure it answers the player (keyboard, mouse, touch or gamepad) and draws or updates as it is played.' });
  } else rule('game_review', null);

  // a version whose content the review was unsure of waits for a person (owner decision 2026-12-21); it shares the version's
  // review with game_review, so one admin decision covers both
  if (has('content_review')) {
    const why = contentReviewWhy(v);
    rule('content_review', !why ? null : v.review === 'approved' ? null
      : v.review === 'denied' ? { code: 'review_denied', http: 409, review: 'denied', reason: `The platform did not approve version ${v.n}'s content${v.review_note ? `: ${v.review_note}` : '.'}`, fix: 'Fix what the review note says, deploy_preview again, and publish the new version.' }
      : v.review === 'pending' ? { code: 'awaiting_review', http: 409, review: 'pending', reason: `Version ${v.n} is waiting for a platform admin to look at its content. ${why}`, fix: 'Nothing to do: the game goes live by itself once a platform admin approves it.' }
      : { code: 'review_needed', http: 409, review: 'needed', reason: `${why}`, fix: 'Call publish to ask for the review; it goes live as soon as it is approved.' });
  } else rule('content_review', null);

  if (has('current_checks')) {
    const cur = el.ok ? currentChecks(v, s) : { ok: true, problems: [] };
    rule('current_checks', cur.ok ? null : { code: 'verification_outdated', http: 409, reason: `Version ${v.n} was not verified against today's requirements: ${cur.problems.join('; ')}.`, fix: `Call deploy_preview again (retry_version: ${v.n} checks the same files again when it is the newest version), then publish the version it makes.` });
  } else rule('current_checks', null);

  if (has('every_device')) {
    const dp = deviceProblems(parseJson<Record<string, unknown>>(v.manifest, {}));
    rule('every_device', dp.length ? { code: 'devices_unsupported', http: 409, missing: dp.map((x) => x.id), reason: `Version ${v.n} is not playable on the devices it must play on: ${dp.map((x, i) => `(${i + 1}) ${x.message}`).join(' ')}`, fix: `${dp.map((x, i) => `(${i + 1}) ${x.fix}`).join(' ')} Then publish the new version. Orientation and layout stay your choice.` } : null);
  } else rule('every_device', null);

  if (has('metadata') && s.metadata_required) {
    const { compat, meta } = await ensureVersionMeta(env, v, { persist: !input.readOnly });
    const missing = [...missingToPublish(meta, compat.declared, JSON.parse(p.tags || '[]')), ...missingBaseListing(p)];
    rule('metadata', missing.length ? { code: 'metadata_incomplete', http: 409, missing, reason: `Version ${v.n} cannot be published until its store metadata is complete. Missing or invalid: ${missing.join('; ')}.`, fix: 'game_metadata {project} shows the checklist; declare each field with game_metadata {action: "declare", …}. Build fields (requirements, languages, players, content) are frozen with a version, so deploy_preview again after declaring them; base listing fields (title, tagline, description, controls, listing_language, genre, tags) apply immediately without redeploying.' } : null);
  } else rule('metadata', null);

  if (has('store_cover') && s.metadata_required) {
    let fail: Omit<RuleOutcome, 'id' | 'title' | 'status' | 'waivable'> | null = null;
    if (!hasDesignedCover(p, v)) {
      fail = {
        code: 'cover_missing', http: 409,
        reason: `Version ${v.n} cannot be published without a designed 16:9 store cover (the automatic verification screenshot cannot be used as the store cover).`,
        fix: `Design a 1920x1080 (at least 1280x720) 16:9 cover image (png/jpg/webp under 2 MB), upload it to the workspace, and call update_project ${JSON.stringify({ project: p.id, cover: 'cover.png' })}. If the cover contains text, also set covers per language. ${coverRules()}`,
      };
    } else {
      const obj = await env.FILES.get(p.cover_key!, { range: { offset: 0, length: 65536 } });
      if (!obj) {
        fail = {
          code: 'cover_missing', http: 409,
          reason: `Version ${v.n}'s store cover file (${p.cover_key}) is missing from storage.`,
          fix: `Upload a 1920x1080 (at least 1280x720) 16:9 cover image and call update_project ${JSON.stringify({ project: p.id, cover: 'cover.png' })}. ${coverRules()}`,
        };
      } else {
        const bytes = typeof (obj as { arrayBuffer?: () => Promise<ArrayBuffer> }).arrayBuffer === 'function'
          ? new Uint8Array(await (obj as { arrayBuffer: () => Promise<ArrayBuffer> }).arrayBuffer())
          : (obj as unknown as { body?: unknown }).body instanceof Uint8Array ? (obj as unknown as { body: Uint8Array }).body : null;
        if (bytes) {
          const chk = checkCover(bytes);
          if (!chk.ok) {
            fail = {
              code: 'cover_invalid', http: 409,
              reason: `Version ${v.n}'s store cover failed size/aspect checks: ${chk.notes.join(' ')}`,
              fix: `Replace it with a valid 16:9 cover (>= 1280x720, 1920x1080 recommended, png/jpg/webp under 2 MB) via update_project ${JSON.stringify({ project: p.id, cover: 'cover.png' })}. ${coverRules()}`,
            };
          }
        }
      }
    }
    rule('store_cover', fail);
  } else rule('store_cover', null);

  if (has('listing_languages') && s.metadata_required) {
    const cov = listingCoverage(p);
    const items = [
      ...cov.missing.map((m) => `${LANG_NAMES_EN[m.lang]} (${m.lang}): missing ${m.fields.join(', ')}`),
      ...cov.problems.map((x) => `${LANG_NAMES_EN[x.lang]} (${x.lang}): ${x.message}`),
    ];
    const exampleMap: Record<string, Record<string, string>> = {};
    for (const m of cov.missing) {
      exampleMap[m.lang] = Object.fromEntries(m.fields.map((f) => [f, '…']));
    }
    for (const x of cov.problems) {
      exampleMap[x.lang] = { ...(exampleMap[x.lang] || {}), [x.field]: '…' };
    }
    rule('listing_languages', items.length ? {
      code: 'listing_untranslated', http: 409, missing: items,
      reason: `Version ${v.n} requires complete plain-text store listings (title, tagline, description, controls) in all 6 platform languages (${cov.supported.map((l) => LANG_NAMES_EN[l]).join(', ')}). Base listing language is ${cov.lang}. Gaps: ${items.join('; ')}.`,
      fix: `Translate and provide plain text for all missing/invalid fields and call game_metadata ${JSON.stringify({ project: p.id, action: 'declare', listing_translations: exampleMap })}. Also set localized covers via update_project {covers} if your cover contains title text. No redeploy is needed; call publish again afterwards.`,
    } : null);
  } else rule('listing_languages', null);

  const over = has('storage') ? overBudget(s, p, v.bytes, v.file_count) : null;
  if (has('publish_cap')) {
    const cap = await (input.deps?.cap || capGate)(env, s, p, owner?.role);
    rule('publish_cap', cap ? { code: 'publish_cap_reached', http: 429, ...cap } : null);
  } else rule('publish_cap', null);

  rule('storage', over ? { code: 'storage_full', http: 413, reason: `Version ${v.n} does not fit: ${over.message}`, fix: over.hint } : null);

  if (has('build_skill')) {
    const shared = typeof input.openImplementation === 'boolean' ? input.openImplementation : !!p.open_implementation;
    const gate = await skillGate(env, s, { ...p, open_implementation: shared ? 1 : 0 }, v.n);
    rule('build_skill', gate ? { code: 'skill_missing', http: 409, reason: gate, fix: `build_skill {project, action: "get"} returns the current skill, missing languages and the outline; write the canonical English skill first (build_skill {project, action: "write", version: ${v.n}, description, content}) and translate it into every other platform language (zh, zh-TW, ja, ko, es) using build_skill {project, action: "write", version: ${v.n}, language: "<lang>", description, content}. Then publish again.` } : null);
  } else rule('build_skill', null);

  // the comparison with other creators' live games is the expensive one: it runs once everything else holds
  // (a version waiting to be asked for review still gets it, so the review only ever sees a version that is otherwise ready)
  const blocked = out.some((r) => r.status === 'fail' && !((r.id === 'verified' || r.id === 'game_review' || r.id === 'content_review') && r.review === 'needed'));
  if (blocked) out.push({ id: 'original', title: RULE.get('original')!.title, status: 'skipped', waivable: false, reason: 'Runs once the rules above pass.' });
  else if (input.readOnly && !input.deps?.originality) {
    const prev = storedGate(v)?.rules.find((r) => r.id === 'original');
    if (prev && prev.status === 'fail') {
      rule('original', { code: prev.code || 'not_original', http: prev.http || 409, reason: prev.reason, fix: prev.fix });
    } else if (prev && prev.status === 'pass') {
      rule('original', null);
    } else {
      out.push({ id: 'original', title: RULE.get('original')!.title, status: 'skipped', waivable: false, reason: 'Runs on publish or explicit check (read-only preview).' });
    }
  } else {
    const copy = await (input.deps?.originality || publishGate)(env, p, v, { dryRun: !!input.dryRun });
    if (copy && typeof copy === 'object' && 'code' in copy && copy.code) {
      rule('original', { code: copy.code, http: copy.http, reason: copy.reason, fix: copy.fix });
    } else if (copy && typeof copy === 'object') {
      // the manual originality review: asked for by publishing, waiting for an admin, or denied (stays until a new version)
      rule('original', copy.review === 'denied'
        ? { code: 'review_denied', http: 409, review: 'denied', reason: copy.reason, fix: 'Make the game your own (your own code, rules and look; platform templates and kits are fine to start from), deploy_preview again, and publish the new version.' }
        : copy.review === 'pending'
        ? { code: 'awaiting_review', http: 409, review: 'pending', reason: copy.reason, fix: 'Nothing to do: once a platform admin approves it, it goes live by itself if publish was called for it.' }
        : { code: 'review_needed', http: 409, review: 'needed', reason: copy.reason, fix: 'Call publish to ask for the review; it goes live as soon as it is approved.' });
    } else {
      rule('original', copy ? { code: 'not_original', http: 409, reason: copy, fix: 'Make the game your own (your own code, rules and look; platform templates and kits are fine to start from), then deploy_preview again.' } : null);
    }
  }

  const failures = out.filter((r) => r.status === 'fail');
  return { ok: !failures.length, ruleset: RULESET, mode, project: p.id, version: v.n, checked_at: at, rules: out, failures, waived: out.filter((r) => r.status === 'waived').map((r) => r.id) };
}

/** Keeps the latest outcome on the version, so the console, admins and agents see why it can or cannot go live. */
export async function recordGate(env: Env, g: GateResult): Promise<void> {
  await env.DB.prepare('UPDATE versions SET gate = ? WHERE project_id = ? AND n = ?').bind(JSON.stringify(g), g.project, g.version).run();
}
/** The outcome recorded on a version by the last check, if any. */
export function storedGate(v: { gate?: string | null }): GateResult | null {
  const g = parseJson<GateResult | null>(v.gate ?? null, null);
  return g && Array.isArray(g.rules) ? { ...g, failures: g.rules.filter((r) => r.status === 'fail') } : null;
}

/** One readable paragraph for the creator: every rule that fails, with what to do. */
export function gateText(g: GateResult): string {
  if (g.ok) return `Version ${g.version} meets every platform requirement (ruleset ${g.ruleset})${g.waived.length ? `; waived by the platform: ${g.waived.join(', ')}` : ''}.`;
  return `Version ${g.version} cannot go live: ${g.failures.length} platform requirement${g.failures.length > 1 ? 's are' : ' is'} not met (ruleset ${g.ruleset}).\n`
    + g.failures.map((f, i) => `${i + 1}. ${f.title} [${f.id}]: ${f.reason}${f.fix ? ` What to do: ${f.fix}` : ''}`).join('\n');
}

/** The error a tool or route answers with: the first failure's code (agents already know them), every failure listed. */
export function gateError(g: GateResult): AppError {
  const first = g.failures[0];
  // one failure already says what to do in the text; repeating it as the hint printed it twice
  return new AppError(first?.http || 409, gateText(g), first?.code || 'requirements_unmet', g.failures.length > 1 ? 'Fix every numbered item above, then publish again. publish {project, version, dry_run: true} checks without publishing.' : undefined);
}

/**
 * A version's build fields (requirements, languages, players, content) are the ones it was deployed with. When the
 * metadata rule fails on fields the workspace gcp.json now declares, say so: otherwise the refusal reads as if the
 * declare had not saved. workspaceMissing is missingToPublish for the workspace. Changes the outcome in place.
 */
export function explainFrozenMeta(f: RuleOutcome | undefined, n: number, workspaceMissing: string[]): string[] {
  if (!f || f.id !== 'metadata' || !f.missing?.length) return [];
  const key = (m: string) => m.split(/[\s:(]/)[0];
  const still = new Set(workspaceMissing.map(key));
  const declared = f.missing.map(key).filter((k) => !still.has(k));
  if (!declared.length) return [];
  const left = f.missing.filter((m) => still.has(key(m)));
  f.reason = `${f.reason} ${declared.join(', ')} ${declared.length > 1 ? 'are' : 'is'} declared now, but after version ${n} was deployed: build fields are frozen with the version they were deployed in, so they apply from the next deploy_preview. Version ${n} keeps what it went out with.`;
  f.fix = `${left.length ? `Declare the rest first (${left.join('; ')}) with game_metadata {action: "declare", …}. Then call` : 'Call'} deploy_preview {project} (no file changes needed), wait for its verification with list_versions {project, version, wait_seconds}, and publish the version it makes.`;
  return declared;
}

/** The view an agent or the console reads: compact, with only what it needs to act. */
export function gateView(g: GateResult) {
  return {
    ok: g.ok, ruleset: g.ruleset, mode: g.mode, version: g.version, checked_at: new Date(g.checked_at).toISOString(),
    rules: g.rules.map((r) => ({ id: r.id, title: r.title, status: r.status, ...(r.reason && r.status !== 'pass' ? { reason: r.reason } : {}), ...(r.fix && r.status === 'fail' ? { fix: r.fix } : {}), ...(r.waiver ? { waived_until: new Date(r.waiver.until).toISOString(), waiver_reason: r.waiver.reason } : {}) })),
  };
}

/** Logged when a release is let through on an admin's waiver, so every exception is on record. */
export async function noteWaivers(env: Env, g: GateResult, actor: string): Promise<void> {
  if (g.ok && g.waived.length) await logEvent(env, g.project, 'release_waived', `Went live with waived rules: ${g.waived.join(', ')} (ruleset ${g.ruleset})`, g.version, actor);
}

export const WAIVER_MAX_DAYS = 30;
/** An admin's waiver: one rule of one version, with a reason a person can read later. */
export async function waive(env: Env, admin: Pick<User, 'id'>, p: Project, n: number, ruleId: string, reason: unknown, days: unknown): Promise<Waiver> {
  const def = RULE.get(ruleId);
  if (!def) throw new AppError(400, `No rule "${ruleId}". Rules: ${RULES.map((r) => r.id).join(', ')}.`, 'bad_request');
  if (!def.waivable) throw new AppError(400, `"${def.title}" cannot be waived: it protects players, other creators or the platform.`, 'not_waivable');
  const why = String(reason ?? '').trim();
  if (why.length < 10) throw new AppError(400, 'Give a reason of at least 10 characters: it stays on record with the release.', 'bad_request');
  const d = days === undefined || days === null || days === '' ? 7 : Math.round(Number(days));
  if (!Number.isFinite(d) || d < 1 || d > WAIVER_MAX_DAYS) throw new AppError(400, `days must be from 1 to ${WAIVER_MAX_DAYS}.`, 'bad_request');
  const v = await env.DB.prepare('SELECT n FROM versions WHERE project_id = ? AND n = ?').bind(p.id, n).first();
  if (!v) throw new AppError(404, `Version ${n} does not exist.`, 'not_found');
  const t = now(), w: Waiver = { project_id: p.id, version: n, rule: ruleId, reason: why.slice(0, 500), created_by: admin.id, created_at: t, expires_at: t + d * 86400000, revoked_at: null };
  await env.DB.prepare('INSERT INTO release_waivers (project_id, version, rule, reason, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(project_id, version, rule) DO UPDATE SET reason = excluded.reason, created_by = excluded.created_by, created_at = excluded.created_at, expires_at = excluded.expires_at, revoked_at = NULL, revoked_by = NULL')
    .bind(w.project_id, w.version, w.rule, w.reason, w.created_by, w.created_at, w.expires_at).run();
  await logEvent(env, p.id, 'waiver_granted', `${ruleId} waived for ${d} day${d > 1 ? 's' : ''}: ${w.reason}`, n, 'admin:' + admin.id);
  return w;
}
export async function unwaive(env: Env, admin: Pick<User, 'id'>, p: Project, n: number, ruleId: string): Promise<boolean> {
  const r = await env.DB.prepare('UPDATE release_waivers SET revoked_at = ?, revoked_by = ? WHERE project_id = ? AND version = ? AND rule = ? AND revoked_at IS NULL').bind(now(), admin.id, p.id, n, ruleId).run();
  if (r.meta.changes) await logEvent(env, p.id, 'waiver_revoked', `${ruleId} no longer waived`, n, 'admin:' + admin.id);
  return !!r.meta.changes;
}

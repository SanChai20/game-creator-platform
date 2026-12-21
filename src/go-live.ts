// Switching a game's live version. Kept apart from the pipeline Durable Object so it can be tested on its own.
import type { Env, Project, Version } from './env';
import { now, parseJson, rid } from './util';
import { reviveStmts, outcomeOf } from './store-quality';

export type Health = { ok: boolean; detail: string; superseded?: boolean; refused?: boolean };
export type WaitHealthy = (env: Env, url: string, version: number) => Promise<Health>;
export type MaturePatch = { age: number | null; mature: string; langs: string };

/** Snapshot of the live-facing project fields before a switch, kept so conditional rollback and crash recovery restore the exact prior state. */
export interface LiveSnapshot {
  status: Project['status'];
  live_version: number | null;
  live_isolation: string | null;
  live_devices: string | null;
  published_at: number | null;
  cover_key: string | null;
  eng_outcome: number;
  age: number | null;
  mature: string;
  langs: string | null;
  live_attempt: string | null;
  version_published_at: number | null;
}

export interface SwitchOptions {
  attemptId?: string;
  prevSnapshot?: LiveSnapshot;
  /** projects.disposition_gen as it was when the release gate passed (src/disposition.ts). When given, the switch only
   *  happens while no platform decision (takedown, removal, taking it offline, a copyright hold) was made since, and while
   *  the version is not one the platform holds offline (review 2026-12-20 H2). */
  fence?: number;
}

/** What a refused first release tells the creator: its store listing changed after the release gate reviewed it. */
export const LISTING_CHANGED = 'The store listing (title, tagline, description, controls, translations or a cover) changed while this release was being made, after it was reviewed, so the game did not go live. Publish again: the listing as it is now is reviewed first.';
/** The listing fields a release gate reviews (src/originality-check.ts listingDigest). */
const LISTING_COLS = ['title', 'tagline', 'description', 'controls', 'listing_i18n', 'cover_key', 'portrait_key', 'cover_video_key'] as const;
/** A game never released nor announced: its listing is reviewed by the release gate, not when it is saved (guardListing). */
const unreleased = (p: Pick<Project, 'live_version' | 'published_at'> & { coming_soon_at?: number | null }) => !p.live_version && !p.published_at && !p.coming_soon_at;

/** What a refused switch tells the creator: a platform decision came in while the release was being made. */
export const FENCE_REFUSED = 'The platform made a decision about this game (a takedown, a removal, taking it offline or a copyright hold) while this release was being made, so it did not go live. Check the game\'s status and publish again if it is still allowed.';

/** Reads the exact pre-switch fields of a project and target version for rollback / recovery. */
export async function captureLiveSnapshot(env: Env, p: Project, v: Version): Promise<LiveSnapshot> {
  const cur = await env.DB.prepare(
    'SELECT status, live_version, live_isolation, live_devices, published_at, cover_key, eng_outcome, age, mature, langs, live_attempt FROM projects WHERE id = ?',
  ).bind(p.id).first<Record<string, any>>();
  const src: Record<string, any> = cur ? { ...p, ...cur } : p;
  return {
    status: src.status,
    live_version: src.live_version ?? null,
    live_isolation: src.live_isolation ?? null,
    live_devices: src.live_devices ?? null,
    published_at: src.published_at ?? null,
    cover_key: src.cover_key ?? null,
    eng_outcome: Number(src.eng_outcome ?? 0),
    age: src.age ?? null,
    mature: src.mature ?? '',
    langs: src.langs ?? null,
    live_attempt: src.live_attempt ?? null,
    version_published_at: v.published_at ?? null,
  };
}

const isMaturePatch = (m: unknown): m is MaturePatch =>
  !!m && typeof m === 'object' && 'mature' in m && 'langs' in m && 'age' in m;

/** Makes version v the live one and confirms the game answers with it.

    A game with its own Worker already serves v once it is deployed, so its health check comes first and the switch
    only happens after it passes. A game on the shared host serves whatever projects.live_version names, so it could
    never answer with v before the switch: there the switch (version pointer, rating, languages and runtime fields)
    runs in one database batch before the health check, report revival waits until health passes, and a game that
    does not answer is put back conditionally for this attempt alone so newer publishes or admin report decisions are
    never overwritten. beforeSwitch runs right before the switch in both cases and may return { age, mature, langs }
    to be applied atomically in the same batch. */
export async function switchLive(
  env: Env,
  p: Project,
  v: Version,
  url: string,
  shared: boolean,
  wait: WaitHealthy,
  beforeSwitch: () => Promise<MaturePatch | void> = async () => {},
  opts?: SwitchOptions,
): Promise<Health> {
  const t = now();
  const attemptId = opts?.attemptId || rid(16);
  const prev = opts?.prevSnapshot ?? (await captureLiveSnapshot(env, p, v));
  const iso = isolationOf(v.manifest) || null;
  const devs = devicesOf(v.manifest);
  const outcome = outcomeOf(v.report);

  // the switch happens only while nothing the platform decided since the gate passed stands in its way (fence)
  const fenced0 = opts?.fence !== undefined;
  // A first release goes live with the listing the release gate reviewed, or not at all: an unreleased game's listing is
  // saved without review (guardListing reviews it only once the game is released), so a change saved after the gate read
  // `p` would otherwise go live unreviewed (moderation review 2026-12-21). An edit that read the draft and writes after
  // the switch is held back on its side (src/projects.ts updateProjectMetaOnce).
  const listingGuard = unreleased(p);
  const fenced = fenced0 || listingGuard;
  const fenceSql = (fenced0 ? ' AND COALESCE(disposition_gen, 0) = ? AND copyright_hold IS NULL AND (violation_version IS NULL OR violation_version < ?)' : '')
    + (listingGuard ? LISTING_COLS.map((c) => ` AND ${c} IS ?`).join('') : '');
  const fenceArgs = [...(fenced0 ? [opts!.fence!, v.n] : []), ...(listingGuard ? LISTING_COLS.map((c) => (p as any)[c] ?? null) : [])];
  const switchStmts = (meta: MaturePatch | void) => {
    const upd = isMaturePatch(meta)
      ? env.DB.prepare(
          `UPDATE projects SET status = 'live', live_version = ?, live_isolation = ?, live_devices = ?, published_at = COALESCE(published_at, ?), cover_key = COALESCE(cover_key, ?), eng_outcome = ?, age = ?, mature = ?, langs = ?, live_attempt = ?, updated_at = ? WHERE id = ? AND status != 'removed'${fenceSql}`,
        ).bind(v.n, iso, devs, t, v.screenshot_key, outcome, meta.age ?? 0, meta.mature, meta.langs, attemptId, t, p.id, ...fenceArgs)
      : env.DB.prepare(
          `UPDATE projects SET status = 'live', live_version = ?, live_isolation = ?, live_devices = ?, published_at = COALESCE(published_at, ?), cover_key = COALESCE(cover_key, ?), eng_outcome = ?, live_attempt = ?, updated_at = ? WHERE id = ? AND status != 'removed'${fenceSql}`,
        ).bind(v.n, iso, devs, t, v.screenshot_key, outcome, attemptId, t, p.id, ...fenceArgs);
    return [
      upd,
      // the version counts as published only when this attempt's switch took effect
      env.DB.prepare('UPDATE versions SET published_at = ? WHERE project_id = ? AND n = ? AND EXISTS (SELECT 1 FROM projects WHERE id = ? AND live_attempt = ? AND live_version = ?)').bind(t, p.id, v.n, p.id, attemptId, v.n),
    ];
  };
  // whether this attempt's switch took effect (read back: a fenced switch changes nothing when a decision came in)
  const switchedHere = async () => !!(await env.DB.prepare('SELECT 1 AS ok FROM projects WHERE id = ? AND live_attempt = ? AND live_version = ?').bind(p.id, attemptId, v.n).first());
  const refusedHealth = async (): Promise<Health> => {
    const cur = await env.DB.prepare(`SELECT status, ${LISTING_COLS.join(', ')} FROM projects WHERE id = ?`).bind(p.id).first<Record<string, unknown>>();
    const listingMoved = listingGuard && !!cur && LISTING_COLS.some((c) => (cur[c] ?? null) !== ((p as any)[c] ?? null));
    return { ok: false, superseded: true, refused: true, detail: cur?.status === 'removed' ? 'The project was removed while publishing.' : listingMoved ? LISTING_CHANGED : FENCE_REFUSED };
  };

  if (!shared) {
    const health = await wait(env, url, v.n);
    if (health.ok) {
      const meta = await beforeSwitch();
      await env.DB.batch([
        ...switchStmts(meta),
        ...(v.n !== prev.live_version ? reviveStmts(env.DB, p.id, v.n, t, attemptId) : []),
      ]);
      if (fenced && !(await switchedHere())) return refusedHealth();
    }
    return health;
  }

  const meta = await beforeSwitch();
  await env.DB.batch(switchStmts(meta));
  if (fenced && !(await switchedHere())) return refusedHealth();
  const health = await wait(env, url, v.n);
  if (!health.ok) {
    // Only roll back if this exact attempt still owns the live pointer (a newer publish, rollback or take-offline wins).
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE projects SET status = ?, live_version = ?, live_isolation = ?, live_devices = ?, published_at = ?, cover_key = ?, eng_outcome = ?, age = ?, mature = ?, langs = ?, live_attempt = ?, updated_at = ? WHERE id = ? AND live_attempt = ? AND status = 'live'",
      ).bind(
        prev.status,
        prev.live_version,
        prev.live_isolation,
        prev.live_devices,
        prev.published_at,
        prev.cover_key,
        prev.eng_outcome,
        prev.age,
        prev.mature,
        prev.langs,
        prev.live_attempt,
        now(),
        p.id,
        attemptId,
      ),
      env.DB.prepare(
        "UPDATE versions SET published_at = ? WHERE project_id = ? AND n = ? AND published_at = ? AND NOT EXISTS (SELECT 1 FROM projects WHERE id = ? AND status = 'live' AND live_version = ? AND live_attempt != ?)",
      ).bind(prev.version_published_at, p.id, v.n, t, p.id, v.n, attemptId),
    ]);
    return health;
  }

  // Confirm this attempt still owns the live pointer before superseding reports or declaring success.
  const after = await env.DB.prepare('SELECT status, live_version, live_attempt FROM projects WHERE id = ?')
    .bind(p.id)
    .first<{ status: string; live_version: number | null; live_attempt: string | null }>();
  if (!after || after.status !== 'live' || after.live_version !== v.n || after.live_attempt !== attemptId) {
    return {
      ok: false,
      superseded: true,
      detail: after?.status === 'removed'
        ? 'The project was removed while publishing.'
        : 'Another publish or status change took effect while checking health.',
    };
  }
  if (v.n !== prev.live_version) {
    await env.DB.batch(reviveStmts(env.DB, p.id, v.n, now(), attemptId));
  }
  return health;
}

/** The devices a version supports, as stored in projects.live_devices (JSON array), or null when it does not say. */
export function devicesOf(manifest: string | null | undefined): string | null {
  const d = parseJson<{ compat?: { requirements?: { devices?: unknown } } }>(manifest || '', {}).compat?.requirements?.devices;
  return Array.isArray(d) && d.length ? JSON.stringify(d.filter((x) => typeof x === 'string')) : null;
}

/** "require-corp" when the version's build needs cross-origin isolation (detected, or gcp.json engine.isolation), else "". */
export function isolationOf(manifest: string | null | undefined): string {
  try { return JSON.parse(manifest || '{}')?.isolation === 'require-corp' ? 'require-corp' : ''; } catch { return ''; }
}

/** Live games that list a phone or a tablet (projects.live_devices, migration 0072), for a visitor on one. A game with
 *  nothing on record (live before the column) is shown everywhere, as it was. */
export function deviceFilter(device: string | undefined): { sql: string; arg: string } | null {
  if (device !== 'mobile' && device !== 'tablet') return null;
  return { sql: "(p.live_devices IS NULL OR p.live_devices LIKE ? ESCAPE '\\')", arg: `%"${device}"%` };
}

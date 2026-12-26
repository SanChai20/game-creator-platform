// Layer 2 Games, Storefront, Play Sessions, Analytics & Console Projects Domain Service.
import { AppError, notFound, type Env, type Project, type User } from '../env';
import type { Ctx } from '../auth';
import { clientNet, isGuestId, loginIdOf } from '../auth';
import { getSettings } from '../settings';
import { normalizeStoredTags, tagGroup } from '../contracts/game';
import {
  canReviewPaidGame,
  effectiveTrialMinutes,
  isSaleActive,
} from '../contracts/commerce';
import { freeTrendingArgs, freeTrendingOrder, freeTrendingQuery } from '../catalog';
import { ONLINE_WINDOW_MS, onlineNow } from '../analytics';
import { currentPicks } from '../rankings';
import { CLOCK_ONLINE_FRESH_MS, playClock } from '../clock-do';
import { clockTicket } from '../clock-ticket';
import { gameUrl, playKey } from '../deploy';
import { deviceFilter } from '../go-live';
import { listingLangs, listingCoverage, hasDesignedCover, missingBaseListing } from '../listing';
import { matureList } from '../mature';
import { matureOf, missingToPublish } from '../contracts/game';
import { freeSkillShared, owns, splitSale, splitSkillSale } from '../earnings';
import { currentLicense } from '../license';
import { currentChecks, gateView, storedGate } from '../release-gate';
import { saleOf, saleView, PRICE_NOW_SQL } from '../sales';
import { liveSkill, skillCoverage, skillLangCodes, skillSalesOf } from '../skills';
import { budgetOf, latestRequest } from '../storage';
import { REPORT_REASONS, shelfWhere, storeStatus } from '../store-quality';
import { takeOffline } from '../takedown';
import { trialMinutes } from '../trials';
import { accessView } from '../collab';
import { can, type Access } from '../collab-core';
import { confirmedFindings, ensureVersionMeta, getVersion, listFiles, logEvent as logProjectEvent, versionEligible } from '../projects';
export { logProjectEvent };
import { normalizeProjectIds } from '../mcp/scope';
import { sessionStartStmt } from '../play-clock';
// @ts-ignore plain JS module
import { signPlayToken } from '../runtime/game-worker.js';
// @ts-ignore plain JS module
import { publicIds } from '../profiles.js';
// @ts-ignore plain JS module
import { badgesForProjects as _badgesForProjects } from '../jams.js';
import { isLang } from '../contracts/langs';
import { detectTextLang } from '../text-lang';
import { isComingSoon } from '../wishlist.js';
import { supportsLevels } from '../levels.js';
import { parsePage } from '../paging';
import { addDays, dayOf, now, parseJson, rid } from '../util';
import { PLAY_SESSION_S } from '../routes/rt';
import { pubUser } from './users';

const badgesForProjects = _badgesForProjects as (
  db: D1Database,
  projectIds: string[],
  lang?: string | null,
) => Promise<Map<string, any[]>>;

export { REPORT_REASONS, takeOffline };

export const media = (origin: string, key: string | null) => (key ? `${origin}/api/media/${key}` : null);

export function card(origin: string, r: Record<string, any>, at = now()) {
  const sale = saleOf(r as Project, at);
  return {
    id: r.id,
    slug: r.slug,
    title: r.title,
    tagline: r.tagline,
    tags: normalizeStoredTags(parseJson<string[]>(r.tags, [])),
    cover: media(origin, r.cover_key),
    portrait: media(origin, r.portrait_key ?? null),
    cover_video: matureList(r).length ? null : media(origin, r.cover_video_key ?? null),
    price_cents: sale ? sale.price_cents : r.price_cents,
    sale: sale && { regular_cents: sale.regular_cents, percent_off: sale.percent_off, ends_at: sale.ends_at },
    trial_minutes: r.price_cents > 0 ? Number(r.trial_minutes) || 0 : 0,
    plays: r.plays,
    minutes: Math.round(r.seconds / 60),
    rating: r.rating_count ? Math.round((r.rating_sum / r.rating_count) * 10) / 10 : null,
    rating_count: r.rating_count,
    author: r.author,
    author_id: r.owner_id,
    featured: !!r.featured,
    published_at: r.published_at,
    status: r.status,
    open_implementation: !!r.open_implementation,
    skill_price_cents: Number(r.skill_price_cents) || 0,
    playing: Number(r.playing) || 0,
    age: r.age || null,
    mature: matureList(r),
    key_color: r.key_color || null,
    ...(r.pick ? { pick: r.pick } : {}),
    ...listingLangs(r, ['title', 'tagline'], (k) => media(origin, k)),
  };
}

export type ListOpts = {
  sort?: string;
  q?: string;
  tag?: string;
  price?: string;
  limit?: number;
  offset?: number;
  newSince?: number;
  by?: string;
  minRating?: number;
  shelf?: string;
  device?: string;
};

const ORDER: Record<string, string> = {
  new: 'p.published_at DESC',
  top: '(p.rating_sum + 3.5 * 3) * 1.0 / (p.rating_count + 3) DESC, p.rating_count DESC',
  played: 'p.plays DESC',
  playing: 'p.playing DESC, p.recent DESC, p.plays DESC',
  trending: 'p.recent DESC, p.plays DESC, p.published_at DESC',
};

async function pageOf(c: Ctx, sort: string, w: string, order: string, args: unknown[], limit: number, offset: number) {
  const q = (hint: string) =>
    c.env.DB.prepare(`SELECT p.*, u.name AS author FROM projects p${hint} JOIN users u ON u.id = p.owner_id WHERE ${w} ORDER BY ${order} LIMIT ? OFFSET ?`)
      .bind(...args, limit, offset)
      .all();
  if (sort !== 'top') return q('');
  try {
    return await q(' INDEXED BY projects_top');
  } catch (e) {
    if (/no such index|no query solution/i.test(String((e as Error).message))) return q('');
    throw e;
  }
}

const UTF8_ENC = new TextEncoder();
/** Escapes a LIKE substring and caps it to at most `maxBytes` UTF-8 bytes without splitting code points or escape sequences (OPS-4: D1 50-byte LIKE limit). */
function escapeLikeBytes(raw: string, maxBytes = 48): string {
  let out = '', bytes = 0;
  for (const ch of raw) {
    const esc = ch === '\\' || ch === '%' || ch === '_' ? '\\' + ch : ch;
    const len = UTF8_ENC.encode(esc).byteLength;
    if (bytes + len > maxBytes) break;
    out += esc;
    bytes += len;
  }
  return out;
}

export async function listGames(c: Ctx, o: ListOpts) {
  const sort = ORDER[o.sort || ''] ? o.sort! : 'trending';
  const q = (o.q || '').trim().slice(0, 60);
  const tag = (o.tag || '').trim().toLowerCase().slice(0, 130);
  const limit = Math.max(1, Math.min(60, o.limit || 24));
  const offset = Math.max(0, Math.min(100000, o.offset || 0));
  const where = ["p.status = 'live'"];
  const args: unknown[] = [];
  const shelf = o.shelf === 'new' || o.shelf === 'all' || o.shelf === 'main' ? o.shelf : q || o.by ? 'all' : 'main';
  where.push(shelfWhere(shelf, (await getSettings(c.env)).new_shelf !== false));
  if (q) {
    where.push(
      "(p.title LIKE ? ESCAPE '\\' OR p.tagline LIKE ? ESCAPE '\\' OR p.tags LIKE ? ESCAPE '\\' OR (p.listing_i18n != '{}' AND EXISTS (SELECT 1 FROM json_each(p.listing_i18n) j WHERE json_extract(j.value, '$.title') LIKE ? ESCAPE '\\' OR json_extract(j.value, '$.tagline') LIKE ? ESCAPE '\\')))",
    );
    const like = '%' + escapeLikeBytes(q, 48) + '%';
    const likeLower = '%' + escapeLikeBytes(q.toLowerCase(), 48) + '%';
    args.push(like, like, likeLower, like, like);
  }
  for (const one of tag.split(',').map((x) => x.trim()).filter(Boolean).slice(0, 5)) {
    where.push("p.tags LIKE ? ESCAPE '\\'");
    args.push('%"' + escapeLikeBytes(one, 46) + '"%');
  }
  if (o.price === 'free') where.push('p.price_cents = 0');
  else if (o.price === 'paid') where.push('p.price_cents > 0');
  else if (o.price === 'under5') {
    where.push(`p.price_cents > 0 AND ${PRICE_NOW_SQL} < 500`);
    args.push(now());
  } else if (o.price === 'sale') {
    where.push('p.sale_price_cents > 0 AND p.sale_ends_at > ? AND p.sale_starts_at <= ? AND p.sale_price_cents < p.price_cents');
    const t = now();
    args.push(t, t);
  } else if (o.price === 'trial') where.push('p.price_cents > 0 AND p.trial_minutes > 0');
  if (o.minRating) {
    where.push('p.rating_count > 0 AND p.rating_sum >= ? * p.rating_count');
    args.push(Math.max(1, Math.min(5, o.minRating)));
  }
  if (o.newSince) {
    where.push('p.published_at > ?');
    args.push(o.newSince);
  }
  if (o.by) {
    where.push('p.owner_id = ?');
    args.push(String(o.by).slice(0, 64));
  }
  const dev = deviceFilter(o.device);
  if (dev) {
    where.push(dev.sql);
    args.push(dev.arg);
  }
  const w = where.join(' AND ');
  const freeTrending = sort === 'trending' && o.price === 'free';
  const boost = freeTrending ? (await getSettings(c.env)).open_impl_free_boost_percent : 0;
  const order = freeTrending ? freeTrendingOrder(boost) : ORDER[sort];
  const merged = freeTrending ? freeTrendingQuery(boost, 'p.*, u.name AS author', 'projects p JOIN users u ON u.id = p.owner_id', w) : null;
  const [rows, total] = await Promise.all([
    merged
      ? c.env.DB.prepare(merged).bind(...freeTrendingArgs(args, limit, offset)).all()
      : pageOf(c, sort, w, order, args, limit, offset),
    c.env.DB.prepare(`SELECT COUNT(*) AS n FROM projects p WHERE ${w}`).bind(...args).first<{ n: number }>(),
  ]);
  const lang = c.req.query('lang');
  const badgeLang = lang && isLang(lang) ? lang : null;
  const badgeMap = await badgesForProjects(
    c.env.DB,
    rows.results.map((r: any) => r.id),
    badgeLang,
  );
  const games = rows.results.map((r: any) => ({ ...card(c.get('origin'), r), jam_badges: badgeMap.get(r.id) || [] }));
  const n = total?.n || 0;
  return { games, total: n, next_offset: offset + games.length < n ? offset + games.length : null };
}

const GENRE_TTL_MS = 60_000;
const genreMemo = new Map<string, { at: number; value: ReturnType<typeof readGenreCounts> }>();

export function genreCounts(c: Ctx, top = 16, within = '') {
  const key = `${c.get('origin')}|${top}|${within}`;
  const hit = genreMemo.get(key);
  const t = now();
  if (hit && t - hit.at < GENRE_TTL_MS) return hit.value;
  if (genreMemo.size > 500) genreMemo.clear();
  const value = readGenreCounts(c, top, within);
  genreMemo.set(key, { at: t, value });
  value.catch(() => genreMemo.delete(key));
  return value;
}

async function readGenreCounts(c: Ctx, top: number, within: string) {
  const w = within ? " AND tags LIKE ? ESCAPE '\\'" : '';
  const a = within ? ['%"' + escapeLikeBytes(within, 46) + '"%'] : [];
  const rows = await c.env.DB.prepare(
    `SELECT tags, cover_key, mature FROM projects WHERE status = 'live' AND hidden_at IS NULL${w} ORDER BY plays DESC LIMIT 5000`,
  )
    .bind(...a)
    .all<{ tags: string; cover_key: string | null; mature: string }>();
  const counts = new Map<string, { n: number; covers: string[] }>();
  const origin = c.get('origin');
  for (const r of rows.results) {
    for (const t of normalizeStoredTags(parseJson<string[]>(r.tags, []))) {
      if (t === within) continue;
      const e = counts.get(t) || { n: 0, covers: [] };
      e.n++;
      if (r.cover_key && !r.mature && e.covers.length < 3) e.covers.push(media(origin, r.cover_key)!);
      counts.set(t, e);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1].n - a[1].n)
    .slice(0, top)
    .map(([tag, e]) => ({ tag, group: tagGroup(tag), n: e.n, covers: e.covers }));
}

export async function homeData(c: Ctx): Promise<Response> {
  const t = now();
  const weekAgo = t - 7 * 86400000;
  const device = c.req.query('device');
  const [picks, trending, playing, fresh, newShelf, top, free, sale, genres, stats] = await Promise.all([
    currentPicks(c.env.DB, t),
    listGames(c, { sort: 'trending', limit: 16, device }),
    listGames(c, { sort: 'playing', limit: 12, device }),
    listGames(c, { sort: 'new', limit: 12, device }),
    listGames(c, { sort: 'trending', shelf: 'new', limit: 12, device }),
    listGames(c, { sort: 'top', limit: 12, device }),
    listGames(c, { sort: 'trending', price: 'free', limit: 12, device }),
    listGames(c, { sort: 'trending', price: 'sale', limit: 12, device }),
    genreCounts(c, 18),
    c.env.DB.prepare(
      `SELECT
        (SELECT COUNT(*) FROM projects WHERE status = 'live') AS games,
        (SELECT COUNT(*) FROM projects WHERE status = 'live' AND published_at > ?) AS new_week,
        ${(await getSettings(c.env)).play_clock_do ? `(SELECT COALESCE(SUM(live_players), 0) FROM game_online WHERE updated_at > ${t - CLOCK_ONLINE_FRESH_MS} AND ? > 0)` : "(SELECT COUNT(DISTINCT user_id) FROM plays WHERE env = 'live' AND seen_at > ? AND kind != 'verify')"} AS playing,
        (SELECT COUNT(DISTINCT owner_id) FROM projects WHERE status = 'live') AS creators`,
    )
      .bind(weekAgo, t - ONLINE_WINDOW_MS)
      .first<{ games: number; new_week: number; playing: number; creators: number }>(),
  ]);
  const pickLang = c.req.query('lang');
  const pickBadges = await badgesForProjects(
    c.env.DB,
    picks.map((r: any) => r.id),
    pickLang && isLang(pickLang) ? pickLang : null,
  );
  c.header('cache-control', 'public, max-age=20');
  return c.json({
    stats: {
      games: stats?.games || 0,
      new_week: stats?.new_week || 0,
      playing: stats?.playing || 0,
      creators: stats?.creators || 0,
    },
    shelves: {
      picks: picks.map((r: any) => ({ ...card(c.get('origin'), r), jam_badges: pickBadges.get(r.id) || [] })),
      trending: trending.games,
      playing: playing.games.filter((g) => g.playing > 0),
      new: fresh.games,
      new_shelf: newShelf.games,
      top: top.games.filter((g) => g.rating_count > 0),
      free: free.games,
      sale: sale.games,
    },
    genres,
  });
}

export async function ownersOnly(env: Env, p: Project, u: User | null | undefined): Promise<boolean> {
  return p.status === 'offline' && !!p.owners_only && !!p.live_version && !p.copyright_hold && !!u && (u.id === p.owner_id || u.role === 'admin' || await owns(env, u.id, p.id));
}

export type GamePageProject = Project & { author: string; hidden_at: number | null };

export async function liveGame(c: Ctx, slug: string): Promise<GamePageProject> {
  const p = await c.env.DB.prepare('SELECT p.*, u.name AS author FROM projects p JOIN users u ON u.id = p.owner_id WHERE p.slug = ?')
    .bind(slug)
    .first<GamePageProject>();
  const u = c.get('user');
  if (!p || (p.status !== 'live' && !(u && (u.id === p.owner_id || u.role === 'admin')) && !(await ownersOnly(c.env, p, u)))) {
    throw notFound('That game is not available.');
  }
  return p;
}

export async function pageGame(c: Ctx, slug: string): Promise<GamePageProject> {
  const p = await c.env.DB.prepare('SELECT p.*, u.name AS author FROM projects p JOIN users u ON u.id = p.owner_id WHERE p.slug = ?')
    .bind(slug)
    .first<GamePageProject>();
  if (p && isComingSoon(p)) return p;
  return liveGame(c, slug);
}

export async function withProfiles(db: D1Database, rows: Record<string, any>[], me?: string, mod = false) {
  const open = (await publicIds(db, rows.map((r) => r.user_id))) as Set<string>;
  return rows.map((r) => ({
    rating: r.rating,
    body: r.body,
    at: r.updated_at,
    name: r.name,
    mine: !!me && r.user_id === me,
    profile: open.has(r.user_id) || r.user_id === me ? r.user_id : null,
    ref: r.ref ?? null,
    lang: detectTextLang(r.body || ''),
    reply: r.reply ? { ...r.reply, lang: detectTextLang(r.reply.body || '') } : null,
    ...(mod ? { rid: r.user_id } : {}),
  }));
}

/** Explicit idempotent store page view tracking (moved out of GET /games/:slug per [ARCH-P2-6]). */
export async function recordGameView(
  env: Env,
  p: Pick<Project, 'id' | 'owner_id' | 'status'>,
  u: User | null | undefined,
  req: Request,
  ref: string | null | undefined,
): Promise<{ ok: true; counted: boolean }> {
  if (p.status !== 'live') return { ok: true, counted: false };
  if (u && u.id === p.owner_id) return { ok: true, counted: false };
  if (/bot|crawl|spider|preview|headless/i.test(req.headers.get('user-agent') || '')) {
    return { ok: true, counted: false };
  }
  const shared = ['share', 'embed'].includes(ref || '') ? 1 : 0;
  const who = u?.id || clientNet(req);
  const t = now();
  const fresh = await env.DB.prepare(
    'INSERT INTO rate_limits (k, n, reset_at) VALUES (?1, 0, ?2) ON CONFLICT(k) DO UPDATE SET reset_at = ?2 WHERE reset_at < ?3',
  )
    .bind(`view:${p.id}:${who}`, t + 6 * 3600_000, t)
    .run();
  if (!fresh.meta.changes) return { ok: true, counted: false };
  await env.DB.prepare(
    'INSERT INTO game_daily (project_id, day, views, shared_views) VALUES (?, ?, 1, ?) ON CONFLICT(project_id, day) DO UPDATE SET views = views + 1, shared_views = shared_views + excluded.shared_views',
  )
    .bind(p.id, dayOf(t), shared)
    .run();
  return { ok: true, counted: true };
}

export const GUEST_COUNTED_PER_DAY = 10;
/** New guest ids one network may make (src/routes/api/games.ts play): a burst an hour, and a day's total. Each id may keep
    saves (src/player-data.js MAX_GUEST_TOTAL_BYTES), so this bounds what one network can make the platform store. A visitor past it is asked to sign in, not refused. */
export const GUEST_NEW_PER_HOUR = 60, GUEST_NEW_PER_DAY = 300;

export async function startPlay(
  c: Ctx,
  p: Project,
  envName: 'live' | 'preview',
  version: number,
  u: User,
  trialSeconds?: number,
  lifeS = PLAY_SESSION_S,
  rowKind?: 'guest_extra',
  trialBind?: { playId?: string; startedAt?: number; trialUntil?: number },
) {
  const tokKind = u.id === p.owner_id || u.role === 'admin' ? 'owner' : 'player';
  const kind = rowKind || tokKind;
  const sid = trialBind?.playId || 'ps_' + rid(16);
  const t = trialBind?.startedAt ?? now();
  const trial = trialSeconds !== undefined;
  const trialUntil = trial ? trialBind?.trialUntil ?? t + trialSeconds * 1000 : null;
  const login = isGuestId(u.id) ? null : await loginIdOf(c.req.raw);
  const ua = (c.req.header('user-agent') || '').slice(0, 200) || null;
  const insertSql = trialBind?.playId
    ? 'INSERT OR IGNORE INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at, trial, trial_until, login_id, ua) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    : 'INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at, trial, trial_until, login_id, ua) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
  const insert = c.env.DB.prepare(insertSql).bind(
    sid,
    p.id,
    version,
    envName,
    u.id,
    kind,
    t,
    t,
    trial ? 1 : 0,
    trialUntil,
    login,
    ua,
  );
  const s = await getSettings(c.env);
  const clocked = s.play_clock_do && !!c.env.PLAY_CLOCK && !trial;
  const counts = kind === 'player' && envName === 'live';
  if (trialBind?.playId) {
    const ins = await insert.run();
    if (counts && ins.meta.changes > 0) await sessionStartStmt(c.env.DB, p.id, t).run();
  } else if (!clocked) {
    if (counts) await c.env.DB.batch([insert, sessionStartStmt(c.env.DB, p.id, t)]);
    else await insert.run();
  } else {
    await insert.run();
    const row = {
      id: sid,
      project_id: p.id,
      version,
      env: envName,
      user_id: u.id,
      kind,
      started_at: t,
      seen_at: null,
      seconds: 0,
      counted: 0,
      trial: 0,
      trial_seconds: 0,
      trial_until: null,
    };
    const opened = await playClock(c.env, u.id)
      .open(row, t)
      .then(
        () => true,
        (e: unknown) => {
          console.error('clock open failed', String((e as Error)?.message || e));
          return false;
        },
      );
    if (counts && !opened) await sessionStartStmt(c.env.DB, p.id, t).run();
  }
  const exp = trial && trialUntil !== null ? Math.floor(trialUntil / 1000) + 20 : Math.floor(now() / 1000) + lifeS;
  const token = await signPlayToken(
    { g: p.id, e: envName, u: u.id, n: u.name, k: tokKind, s: sid, x: exp, ...(trial ? { tr: 1 } : {}) },
    await playKey(c.env, p.id, envName),
  );
  return {
    url: `${await gameUrl(c.env, c.get('origin'), p.id, envName)}?gcp_t=${token}`,
    isolated: (envName === 'live' ? p.live_isolation : p.preview_isolation) === 'require-corp',
    session: sid,
    clock: await clockTicket(c.env.SESSION_SECRET, sid, u.id, login),
    version,
    player: { id: u.id, name: u.name, guest: isGuestId(u.id) },
    ...(trial ? { trial: { remaining_seconds: trialSeconds } } : {}),
  };
}

export async function trialStats(env: Env, pid: string): Promise<{ players: number; bought: number }> {
  const r = await env.DB.prepare(
    "SELECT COUNT(*) AS players, COALESCE(SUM(EXISTS (SELECT 1 FROM purchases x WHERE x.project_id = t.project_id AND x.user_id = t.user_id AND x.status = 'paid')), 0) AS bought FROM trials t WHERE t.project_id = ?",
  )
    .bind(pid)
    .first<{ players: number; bought: number }>();
  return { players: r?.players || 0, bought: r?.bought || 0 };
}

export function reviewEligibility(input: {
  signedIn: boolean;
  isOwner: boolean;
  isMember: boolean;
  priceCents: number;
  purchased: boolean;
  played: boolean;
  reviewRequiresPlay: boolean;
}): boolean {
  if (input.isMember) return false;
  return canReviewPaidGame(input);
}

export function effectiveGameRules(
  p: { price_cents: number; trial_minutes?: number | null; sale?: { regular_cents: number; percent_off: number; ends_at: number } | null },
  s: { trials_enabled?: boolean; trial_max_minutes?: number },
) {
  return {
    sale_active: isSaleActive(p),
    effective_trial_minutes: effectiveTrialMinutes(p, {
      enabled: s.trials_enabled,
      max_minutes: s.trial_max_minutes,
    }),
  };
}

export async function dropOldCover(env: Env, oldKey: string | null | undefined, newKey: string) {
  if (!oldKey || oldKey === newKey || !oldKey.startsWith('covers/')) return;
  const used = await env.DB.prepare(
    'SELECT 1 FROM projects WHERE cover_key = ? OR portrait_key = ? OR instr(listing_i18n, ?) > 0 LIMIT 1',
  )
    .bind(oldKey, oldKey, oldKey)
    .first();
  if (!used) await env.FILES.delete(oldKey).catch(() => {});
}

export const PREVIEW_JOIN = 'LEFT JOIN versions pv ON pv.project_id = p.id AND pv.n = p.preview_version';
export const PREVIEW_COLS =
  'pv.status AS preview_status, pv.stage AS preview_stage, pv.report AS preview_report, pv.human_ok AS preview_human_ok, pv.review AS preview_review, pv.review_note AS preview_review_note, pv.verified_at AS preview_verified_at';

export function previewCheckOf(p: Record<string, any>) {
  if (!p.preview_version || !p.preview_status) return null;
  const report = parseJson<{ ok?: boolean; summary?: string; failures?: string[]; errors?: string[]; note?: string }>(
    p.preview_report,
    {},
  );
  const st = String(p.preview_status);
  const ok =
    (st === 'verified' && report.ok === true) ||
    (!!p.preview_human_ok && p.preview_review === 'approved' && !['queued', 'deploying', 'verifying'].includes(st) && !confirmedFindings(report).length);
  const pending = st === 'queued' || st === 'deploying' || st === 'verifying';
  let summary: string | null = null;
  if (ok) summary = null;
  else if (pending) summary = typeof p.preview_stage === 'string' && p.preview_stage ? p.preview_stage : st;
  else if (p.preview_review === 'denied') summary = p.preview_review_note || 'Review denied.';
  else if (Array.isArray(report.failures) && report.failures.length) summary = String(report.failures[0]).slice(0, 200);
  else if (Array.isArray(report.errors) && report.errors.length) summary = String(report.errors[0]).slice(0, 200);
  else if (typeof report.summary === 'string' && report.summary) summary = report.summary.slice(0, 200);
  else if (typeof p.preview_stage === 'string' && p.preview_stage) summary = p.preview_stage.slice(0, 200);
  else summary = `Version v${p.preview_version} failed verification.`;
  return {
    version: Number(p.preview_version),
    status: st,
    stage: p.preview_stage || null,
    ok,
    pending,
    summary,
    review: p.preview_review || null,
    verified_at: p.preview_verified_at || null,
  };
}

export const consoleProjectCard = (origin: string, p: Record<string, any>) => ({
  ...card(origin, p),
  live_version: p.live_version,
  preview_version: p.preview_version,
  preview_check: previewCheckOf(p),
  sales: p.sales,
  skill_price_cents: p.skill_price_cents,
  skill_sales: p.skill_sales,
  updated_at: p.updated_at,
});

export function memberView(full: Record<string, any>, access: Access, owner: string) {
  const dev = can(access, 'dev_read');
  const store = can(access, 'store_read');
  const data = can(access, 'data_read');
  const pricing = can(access, 'pricing_read');
  const fin = can(access, 'finance_read');
  const { regular_price_cents, price_cents, sale: cardSale, player_features, description, controls, open_implementation_at, ...rest } =
    full.project;
  return {
    member_view: true,
    access: accessView(access),
    owner,
    owner_licensed: full.owner_licensed,
    ...(pricing ? { owner_ready: full.owner_ready } : {}),
    active_jam: full.active_jam,
    project: {
      ...rest,
      ...(store ? { player_features, description, controls } : {}),
      ...(pricing ? { regular_price_cents, price_cents, sale: cardSale } : {}),
    },
    ...(store ? { store: full.store, metadata: full.metadata } : {}),
    ...(dev
      ? {
          versions: full.versions,
          versions_total: full.versions_total,
          files: full.files,
          events: full.events,
          events_total: full.events_total,
        }
      : {}),
    ...(data ? { daily: full.daily, online: full.online } : {}),
    ...(data || dev ? { errors: full.errors, errors_total: full.errors_total } : {}),
    ...(fin ? { sales: full.sales } : {}),
    ...(pricing
      ? {
          split: full.split,
          sale: full.sale,
          trial: full.trial,
          skill: fin ? full.skill : { ...full.skill, sales: undefined },
        }
      : {}),
  };
}

export async function getConsoleOverviewData(env: Env, u: User, origin: string, includeProjects: boolean) {
  const [agg, projects, sales, skillSales] = await Promise.all([
    env.DB.prepare(
      `SELECT COUNT(*) AS total_games,
        COALESCE(SUM(CASE WHEN status = 'live' THEN 1 ELSE 0 END), 0) AS live_games,
        COALESCE(SUM(plays), 0) AS total_plays,
        COALESCE(SUM(seconds), 0) AS total_seconds,
        COALESCE(SUM(CASE WHEN open_implementation = 1 AND status = 'live' THEN 1 ELSE 0 END), 0) AS skills_shared
      FROM projects WHERE owner_id = ? AND status != 'removed'`,
    )
      .bind(u.id)
      .first<{
        total_games: number;
        live_games: number;
        total_plays: number;
        total_seconds: number;
        skills_shared: number;
      }>(),
    includeProjects
      ? env.DB.prepare(`SELECT p.*, ? AS author, ${PREVIEW_COLS} FROM projects p ${PREVIEW_JOIN} WHERE p.owner_id = ? AND p.status != 'removed' ORDER BY p.updated_at DESC`)
          .bind(u.name, u.id)
          .all<Record<string, any>>()
      : Promise.resolve({ results: [] as Record<string, any>[] }),
    env.DB.prepare(
      "SELECT COUNT(*) AS n, COALESCE(SUM(net_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)), 0) AS net FROM purchases WHERE owner_id = ? AND status = 'paid' AND currency = 'usd' AND provider != 'kept'",
    )
      .bind(u.id)
      .first<{ n: number; net: number }>(),
    env.DB.prepare(
      "SELECT COUNT(*) AS n, COALESCE(SUM(net_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)), 0) AS net FROM skill_purchases WHERE owner_id = ? AND status = 'paid' AND currency = 'usd'",
    )
      .bind(u.id)
      .first<{ n: number; net: number }>(),
  ]);
  const stats = {
    total_games: agg?.total_games || 0,
    live_games: agg?.live_games || 0,
    total_plays: agg?.total_plays || 0,
    total_minutes: Math.round((agg?.total_seconds || 0) / 60),
    skills_shared: agg?.skills_shared || 0,
  };
  return {
    user: pubUser(u),
    sales: sales || { n: 0, net: 0 },
    skill_sales: skillSales || { n: 0, net: 0 },
    skills_shared: stats.skills_shared,
    stats,
    projects: projects.results.map((p) => consoleProjectCard(origin, p)),
  };
}

export async function getConsoleProjectDetailData(env: Env, u: User, p: Project, access: Access, origin: string) {
  const db = env.DB;
  const author =
    access.kind === 'owner'
      ? u.name
      : (await db.prepare('SELECT name FROM users WHERE id = ?').bind(p.owner_id).first<{ name: string }>())?.name || '';
  const [versions, events, daily, errors, files, sales, vTot, evTot, erTot] = await Promise.all([
    db.prepare('SELECT * FROM versions WHERE project_id = ? ORDER BY n DESC LIMIT 30').bind(p.id).all<any>(),
    db.prepare('SELECT kind, detail, version, actor, created_at FROM events WHERE project_id = ? ORDER BY id DESC LIMIT 40').bind(p.id).all(),
    db.prepare('SELECT day, sessions, plays, seconds FROM game_daily WHERE project_id = ? AND day >= ? ORDER BY day')
      .bind(p.id, addDays(dayOf(now()), -29))
      .all(),
    db.prepare('SELECT version, env, message, count, last_at FROM client_errors WHERE project_id = ? ORDER BY last_at DESC LIMIT 20')
      .bind(p.id)
      .all(),
    listFiles(env, p.id),
    db
      .prepare(
        "SELECT COUNT(*) AS n, COALESCE(SUM(price_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)), 0) AS gross, COALESCE(SUM(net_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)), 0) AS net FROM purchases WHERE project_id = ? AND status = 'paid' AND currency = 'usd' AND provider != 'kept'",
      )
      .bind(p.id)
      .first(),
    db.prepare('SELECT COUNT(*) AS n FROM versions WHERE project_id = ?').bind(p.id).first<{ n: number }>(),
    db.prepare('SELECT COUNT(*) AS n FROM events WHERE project_id = ?').bind(p.id).first<{ n: number }>(),
    db.prepare('SELECT COUNT(*) AS n FROM client_errors WHERE project_id = ?').bind(p.id).first<{ n: number }>(),
  ]);
  const [skillSales, skillRows, skillTrLangs, ownerLic, activeJam, ownerSell] = await Promise.all([
    db
      .prepare(
        "SELECT COUNT(*) AS n, COALESCE(SUM(price_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)), 0) AS gross, COALESCE(SUM(net_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)), 0) AS net FROM skill_purchases WHERE project_id = ? AND status = 'paid' AND currency = 'usd'",
      )
      .bind(p.id)
      .first(),
    db
      .prepare(
        'SELECT version, description, content, i18n, written_by, updated_at, LENGTH(content) AS characters FROM game_skills WHERE project_id = ? ORDER BY version DESC LIMIT 10',
      )
      .bind(p.id)
      .all<any>(),
    db.prepare('SELECT version, lang FROM game_skill_i18n WHERE project_id = ?').bind(p.id).all<{ version: number; lang: string }>(),
    currentLicense(env, p.owner_id),
    db
      .prepare(
        "SELECT j.slug, j.title, j.voting_ends_at FROM jam_entries e JOIN jams j ON j.id = e.jam_id WHERE e.project_id = ? AND j.kind = 'jam' AND j.status = 'active' AND j.voting_ends_at > ? LIMIT 1",
      )
      .bind(p.id, now())
      .first<{ slug: string; title: string; voting_ends_at: number }>(),
    db.prepare('SELECT stripe_account IS NOT NULL AND stripe_charges_enabled = 1 AS ready FROM users WHERE id = ?').bind(p.owner_id).first<{ ready: number }>(),
  ]);
  const s = await getSettings(env);
  const trials = await trialStats(env, p.id);
  const newest = versions.results[0];
  const vm = newest ? await ensureVersionMeta(env, newest, { persist: false }).catch(() => null) : null;
  const cov = listingCoverage(p);
  const rawMissing = [
    ...missingToPublish(vm?.meta, !!vm?.compat?.declared, JSON.parse(p.tags || '[]')).map((m) => m.split(' ')[0]),
    ...missingBaseListing(p).map((m) => m.split(' ')[0]),
    ...(!hasDesignedCover(p, newest) ? ['cover'] : []),
    ...(cov.missing.length || cov.problems.length ? ['listing_translations'] : []),
  ];
  const metadata = newest
    ? {
        version: newest.n,
        required: s.metadata_required,
        missing: [...new Set(rawMissing)],
        age: vm?.meta?.rating?.age ?? null,
        declared: vm?.meta?.declared ?? [],
      }
    : null;
  const langsByVer = new Map<number, string[]>();
  for (const r of skillTrLangs.results) {
    const arr = langsByVer.get(r.version) || [];
    arr.push(r.lang);
    langsByVer.set(r.version, arr);
  }
  const skillVersions = skillRows.results.map((r) => {
    const cov2 = skillCoverage(r, langsByVer.get(r.version) || []);
    return {
      version: r.version,
      description: r.description,
      written_by: r.written_by,
      updated_at: r.updated_at,
      characters: r.characters,
      languages: cov2.available,
      missing_languages: cov2.missing,
    };
  });
  const liveSk = await liveSkill(env, p).catch(() => null);
  const liveCov =
    liveSk && !liveSk.generated
      ? skillCoverage(liveSk.row, await skillLangCodes(env, p.id, liveSk.row.version, liveSk.row.i18n))
      : null;

  const full = {
    owner_licensed: ownerLic.active,
    // buyers pay on the owner's own selling account: without one there is nothing to price (src/earnings.ts sellerBlock)
    owner_ready: !!ownerSell?.ready,
    active_jam: activeJam ?? null,
    metadata,
    store: await storeStatus(env, s, p),
    project: {
      ...card(origin, { ...p, author }),
      regular_price_cents: p.price_cents,
      open_implementation_at: p.open_implementation_at,
      description: p.description,
      controls: p.controls,
      live_version: p.live_version,
      preview_version: p.preview_version,
      removed_reason: p.removed_reason,
      created_at: p.created_at,
      updated_at: p.updated_at,
      player_features: {
        board: !(p as any).board_off,
        clips: !(p as any).clips_off,
        levels: !(p as any).levels_off,
        levels_supported: supportsLevels((versions.results as any[]).find((v) => v.n === p.live_version)?.manifest || null),
      },
    },
    versions: versions.results.map((v) => {
      const g = storedGate(v);
      return {
        ...({
          n: v.n,
          status: v.status,
          stage: v.stage,
          note: v.note,
          branch: v.branch ?? null,
          bytes: v.bytes,
          created_at: v.created_at,
          verified_at: v.verified_at,
          published_at: v.published_at,
          screenshot: v.screenshot_key ? `${origin}/api/media/${v.screenshot_key}` : null,
          report: parseJson(v.report, null),
        }),
        eligible: versionEligible(v, s.verify_browser_required),
        current: currentChecks(v, s),
        release: g ? gateView(g) : null,
      };
    }),
    versions_total: vTot?.n || 0,
    events: events.results,
    events_total: evTot?.n || 0,
    daily: daily.results,
    errors: errors.results,
    errors_total: erTot?.n || 0,
    sales,
    files: {
      count: files.length,
      bytes: files.reduce((a, f) => a + f.size, 0),
      storage_bytes: budgetOf(p, s).bytes,
      storage_set: budgetOf(p, s).source === 'game',
      request: await latestRequest(env, p.id).then(
        (r) =>
          r && {
            status: r.status,
            bytes: r.bytes,
            granted_bytes: r.granted_bytes,
            note: r.note,
            created_at: r.created_at,
          },
      ),
    },
    split: p.price_cents > 0 ? splitSale(p.price_cents, s, freeSkillShared(p)) : null,
    sale: (() => {
      const v = saleView(p, s);
      return { ...v, split: v.running ? splitSale(v.running.price_cents, s, freeSkillShared(p)) : null };
    })(),
    skill: {
      shared: !!p.open_implementation,
      price_cents: p.skill_price_cents || 0,
      sales: skillSales,
      copies: p.skill_copies,
      views: p.skill_views,
      split: p.skill_price_cents > 0 ? splitSkillSale(p.skill_price_cents, s) : null,
      versions: skillVersions,
      live: liveSk && {
        version: liveSk.row.version,
        in_sync: liveSk.current,
        written_by_platform: liveSk.generated,
        languages: liveCov ? liveCov.available : ['en'],
        missing_languages: liveCov ? liveCov.missing : [],
      },
      newest_version: p.preview_version,
      required_to_publish: !!s.skill_required_to_publish,
    },
    trial: { minutes: p.trial_minutes, active: trialMinutes(p, s) > 0, ...trials },
    online: await onlineNow(env, p.id),
    implementation: p.open_implementation
      ? await db
          .prepare('SELECT version, summary_source, reads, created_at FROM implementations WHERE project_id = ?')
          .bind(p.id)
          .first()
      : null,
  };
  return access.kind === 'owner' ? full : memberView(full, access, author);
}

/** Optimized console/agents listing: deduplicates client IDs and batches lookups in parallel. */
export async function listConsoleAgents(
  env: Env,
  userId: string,
  qFn: (k: string) => string | undefined,
): Promise<{ agents: any[]; total: number; page: number; per_page: number; pages: number }> {
  const paged = ['page', 'per_page', 'limit', 'offset'].some((k) => qFn(k) != null && qFn(k) !== '');
  const pg = parsePage(qFn, paged ? 8 : 50, 50);
  const allGrants: any[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 20; i++) {
    const res = await env.OAUTH_PROVIDER.listUserGrants(userId, cursor ? { cursor } : undefined);
    allGrants.push(...res.items);
    if (!res.cursor) break;
    cursor = res.cursor;
  }
  for (let i = allGrants.length - 1; i >= 0; i--) {
    if ((allGrants[i] as any).metadata?.via === 'workbench') allGrants.splice(i, 1);
  }
  allGrants.sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
  const slice = allGrants.slice(pg.offset, pg.offset + pg.limit);

  const allPids = new Set<string>();
  const grantPids = slice.map((g) => {
    const pids = normalizeProjectIds((g as any).metadata?.projectIds);
    if (pids) for (const pid of pids) allPids.add(pid);
    return pids;
  });
  const byId = new Map<string, { id: string; slug: string; title: string; status: string }>();
  const uniqueClientIds = [...new Set(slice.map((g) => String(g.clientId)))];
  const [projRows, clientEntries] = await Promise.all([
    allPids.size
      ? env.DB.prepare(
          'SELECT id, slug, title, status FROM projects WHERE owner_id = ? AND id IN (SELECT value FROM json_each(?))',
        )
          .bind(userId, JSON.stringify([...allPids]))
          .all<{ id: string; slug: string; title: string; status: string }>()
      : Promise.resolve({ results: [] as { id: string; slug: string; title: string; status: string }[] }),
    Promise.all(
      uniqueClientIds.map(async (cid) => [cid, await env.OAUTH_PROVIDER.lookupClient(cid).catch(() => null)] as const),
    ),
  ]);
  for (const r of projRows.results) byId.set(r.id, r);
  const clientsById = new Map(clientEntries);

  const agents = slice.map((g, i) => {
    const pids = grantPids[i];
    const client = clientsById.get(String(g.clientId));
    return {
      id: g.id,
      client: client?.clientName || g.clientId,
      scope: g.scope,
      project_scope: pids ? 'selected' : 'all',
      projects: pids
        ? pids.map((pid) => {
            const p = byId.get(pid);
            return p ? { id: p.id, slug: p.slug, title: p.title, status: p.status } : { id: pid, slug: null, title: null, status: 'removed' };
          })
        : null,
      created_at: (g as any).createdAt * 1000,
      expires_at: (g as any).expiresAt ? (g as any).expiresAt * 1000 : null,
    };
  });
  return {
    agents,
    total: allGrants.length,
    page: pg.page,
    per_page: pg.per_page,
    pages: Math.max(1, Math.ceil(allGrants.length / pg.per_page)),
  };
}

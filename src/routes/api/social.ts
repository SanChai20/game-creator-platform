// Layer 3 HTTP Adapter: Profiles, Jams, Review Replies, Board, Clips, Levels, Collections & Copyright.
import { AppError, notFound, type Env, type Project, type User } from '../../env';
import { clientNet, ipHash, isGuestId, loginIdOf, rateLimit, requireUser, type Ctx } from '../../auth';
import { CONFIRM_WINDOW_MS } from '../../email-auth';
import { hasStrongFactor, requireMfa } from '../../mfa';
import type {} from '../../sandbox/stage';
import { actingJudge, assertJamJudge, findJamJudge, getJudgeView, saveJuryRanking, saveJuryScore } from '../../jam-jury';
import { uaHashOf } from '../../risk';
import { accessFor } from '../../collab';
import { can } from '../../collab-core';
import { undeployGame } from '../../deploy';
import { getProject } from '../../projects';
import { isLang } from '../../contracts/langs';
import { listingLangs } from '../../listing';
import { pageLang } from '../../consent-text';
import { writeChecked } from '../../ai';
import { counterInfo, receiveCounter, receiveNotice, type NoticeInput } from '../../copyright';
import type {} from '../../sandbox/stage';
import { parsePage } from '../../paging';
import { now } from '../../util';
import {
  consumePassForSubmission,
  evaluatePlayerPlayClockBadges,
  issueFreeEntryPass,
} from '../../jam-prizes';
// @ts-ignore plain JS module
import { CouponError, checkDeletedAbuse } from '../../coupons.js';
// @ts-ignore plain JS module
import { ProfileError, access, profileOf, setSettings, settingsOf, showcaseChoices } from '../../profiles.js';
// @ts-ignore plain JS module
import { relation } from '../../social-rules.js';
// @ts-ignore plain JS module
import {
  I18nError,
  hostView as jamI18nView,
  localize as jamLocalize,
  queueTranslations as jamQueue,
  resetTranslation as jamResetTranslation,
  saveTranslation as jamSaveTranslation,
  translateJam,
  translateOne as jamTranslateOne,
  translationsOf as jamTranslations,
} from '../../jam-i18n.js';
// @ts-ignore plain JS module
import {
  JamError,
  LIMITS as JAM_LIMITS,
  badgesForJam as _badgesForJam,
  badgesForProjects as _badgesForProjects,
  badgesForUser as _badgesForUser,
  bySlug as jamBySlug,
  cancelJam,
  entriesOf,
  entryOptions,
  featuredNow,
  frozenSnapshotOf,
  hostJam,
  isOfficialPrizeEvent,
  listJams,
  prizesOf as _prizesOf,
  publicView,
  reportJam,
  submit,
  updateJam,
  vote,
  warmUpQueue,
  withdraw,
} from '../../jams.js';
const prizesOf = _prizesOf as (db: D1Database, jamId: string, lang?: string | null) => Promise<any[]>;
const badgesForJam = _badgesForJam as (db: D1Database, jamId: string, lang?: string | null) => Promise<any[]>;
const badgesForProjects = _badgesForProjects as (db: D1Database, projectIds: string[], lang?: string | null) => Promise<Map<string, any[]>>;
const badgesForUser = _badgesForUser as (db: D1Database, userId: string, lang?: string | null) => Promise<any[]>;
// @ts-ignore plain JS module
import {
  CommunityError,
  editPost,
  moderatePost,
  removePost,
  removeReviewReply,
  reply as boardReply,
  replyToReview,
  reportPost,
  setBoard,
  startThread,
  thread as boardThread,
  threads as boardThreads,
} from '../../community.js';
// @ts-ignore plain JS module
import {
  ClipError,
  LIMITS as CLIP_LIMITS,
  addClip,
  clipsOf,
  clipsOpen,
  countView,
  deleteClip,
  getClip,
  myClips,
  prepareClip,
  reportClip,
  setClipsOff,
  setHidden as setClipHidden,
} from '../../clips.js';
// @ts-ignore plain JS module
import {
  LevelError,
  get as getLevel,
  levelsOpen,
  list as listLevels,
  rate as rateLevel,
  remove as removeLevel,
  report as reportLevel,
  setHidden as setLevelHidden,
  setLevelsOff,
  supportsLevels,
} from '../../levels.js';
// @ts-ignore plain JS module
import {
  CollectionError,
  addGame as addToList,
  browse as browseLists,
  createCollection,
  deleteCollection,
  follow as followList,
  listsFor,
  removeGame as removeFromList,
  reorder as reorderList,
  staffPicks,
  updateCollection,
  view as listView,
} from '../../collections.js';
import { card, logProjectEvent, media } from '../../services/games';
import { canModerateCommunity } from '../../services/team';
import { screenUploadedClip, triageReportedClipById, triageReportedLevelById } from '../../ai-triage';
import { bodyCapped, createRouter, edgeCached } from './shared';

const api = createRouter();

// Player profiles (src/profiles.js)
const profileErr = (e: unknown): never => {
  if (e instanceof ProfileError) throw new AppError((e as any).status, e.message, (e as any).code);
  throw e;
};

const jamLang = (c: Ctx) => {
  const q = c.req.query('lang');
  return q && isLang(q) ? q : pageLang(c.req.raw);
};

api.get('/players/:id', async (c) => {
  const u = c.get('user');
  const id = c.req.param('id');
  const origin = c.get('origin');
  const a = (await access(c.env.DB, u?.id || null, id)) as { state: string; user?: { id: string; name: string; created_at: number } };
  if (a.state === 'hidden' || !a.user) throw notFound('No such player.');
  const head = { id: a.user.id, name: a.user.name, joined_at: a.user.created_at, self: a.state === 'self' };
  const rel = u && a.state !== 'self' ? await relation(c.env.DB, u.id, id) : null;
  if (a.state === 'private') return c.json({ ...head, private: true, relation: rel });
  const lang = jamLang(c);
  const [pr, jamBadges] = await Promise.all([
    profileOf(c.env.DB, id, { self: a.state === 'self', lang }) as Promise<any>,
    badgesForUser(c.env.DB, id, lang),
  ]);
  return c.json({
    ...head,
    private: false,
    relation: rel,
    ...pr,
    jam_badges: jamBadges,
    showcase: pr.showcase.map((g: any) => ({
      ...listingLangs(g, ['title', 'tagline'], (k) => media(origin, k)),
      id: g.id,
      slug: g.slug,
      title: g.title,
      tagline: g.tagline,
      cover: media(origin, g.cover_key),
      minutes: g.minutes,
      achievements: g.achievements,
      last_played: g.last_at || null,
      age: g.age || null,
    })),
    reviews: pr.reviews.map((r: any) => ({ ...r, game: { slug: r.game.slug, title: r.game.title, cover: media(origin, r.game.cover_key) } })),
  });
});

api.get('/creators/:id/badges', async (c) => {
  const id = c.req.param('id');
  const exists = await c.env.DB.prepare("SELECT 1 FROM users WHERE id = ? AND status != 'deleted' LIMIT 1").bind(id).first();
  if (!exists) throw notFound('No such creator.');
  return c.json({ badges: await badgesForUser(c.env.DB, id, jamLang(c)) });
});

api.get('/me/profile', async (c) => {
  const u = requireUser(c);
  return c.json({ id: u.id, ...(await settingsOf(c.env.DB, u.id)), choices: await showcaseChoices(c.env.DB, u.id) });
});

api.put('/me/profile', async (c) => {
  const u = requireUser(c);
  await rateLimit(c.env, 'profile:' + u.id, 60, 3600);
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  return c.json({
    id: u.id,
    ...(await setSettings(c.env.DB, u.id, { visibility: b.visibility, bio: b.bio, showcase: b.showcase }).catch(profileErr)),
  });
});

// Game jams and festivals (src/jams.js)
const jamErr = (e: unknown): never => {
  if (e instanceof JamError) throw new AppError((e as any).status, e.message, (e as any).code);
  throw e;
};
async function jamOf(c: Ctx) {
  const j = (await jamBySlug(c.env.DB, c.req.param('slug'))) as any;
  if (!j || (j.status === 'cancelled' && !(c.get('user') && ((c.get('user') as User).id === j.host_id || (c.get('user') as User).role === 'admin')))) {
    throw notFound('No such jam.');
  }
  return j;
}
const jamTranslator = (env: Env) => (system: string, data: string, check: (text: string) => unknown) =>
  writeChecked(env, 'event_translate', system, data, check);
async function localJams<T extends { id: string }>(c: Ctx, views: T[], lang: string | null): Promise<T[]> {
  if (!lang || !views.length) return views;
  const tr = await jamTranslations(c.env.DB, views.map((v) => v.id));
  return views.map((v) => jamLocalize(v, tr.get(v.id), lang) as T);
}

api.get('/jams', async (c) => {
  const u = c.get('user') as User | undefined;
  const lang = jamLang(c);
  const l = (await listJams(c.env.DB, undefined, { lang, id: u?.id, role: u?.role })) as { current: any[]; past: any[] };
  return c.json({ current: await localJams(c, l.current, lang), past: await localJams(c, l.past, lang) });
});

api.get('/jams/featured', (c) =>
  edgeCached(c, 60, async () => {
    const lang = c.req.query('lang') || null;
    const validLang = lang && isLang(lang) ? lang : null;
    const f = (await featuredNow(c.env.DB, undefined, undefined, lang)) as any;
    if (!f) return c.json({ jam: null, games: [], prizes: [] });
    const [jamArr, prizes, badgeMap] = await Promise.all([
      localJams(c, [f.jam], validLang),
      prizesOf(c.env.DB, f.jam.id, validLang),
      badgesForProjects(
        c.env.DB,
        f.games.map((r: any) => r.id),
        validLang,
      ),
    ]);
    return c.json({
      jam: jamArr[0],
      games: f.games.map((r: any) => ({ ...card(c.get('origin'), r), jam_badges: badgeMap.get(r.id) || [] })),
      prizes,
    });
  }),
);

api.post('/jams', async (c) => {
  const u = requireUser(c);
  await rateLimit(c.env, 'jamhost:' + u.id, 10, 86400);
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const j = await hostJam(c.env.DB, u.id, b).catch(jamErr);
  if (await jamQueue(c.env.DB, j)) {
    const work = translateJam(c.env.DB, j, jamTranslator(c.env)).catch(() => {});
    try {
      c.executionCtx.waitUntil(work);
    } catch {
      await work;
    }
  }
  return c.json({ ok: true, id: j.id, slug: j.slug, url: `${c.get('origin')}/jams/${j.slug}` });
});

api.patch('/jams/:slug', async (c) => {
  const u = requireUser(c);
  const j = await jamOf(c);
  await rateLimit(c.env, 'jamupdate:' + u.id, 60, 3600);
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const updated = await updateJam(c.env.DB, j, u, b).catch(jamErr);
  return c.json({ ok: true, jam: (await localJams(c, [publicView(updated, u.id)], jamLang(c)))[0] });
});

api.get('/jams/:slug', async (c) => {
  const j = await jamOf(c);
  const u = c.get('user') as User | undefined;
  const origin = c.get('origin');
  const lang = jamLang(c);
  if (u && j.featured && j.kind === 'festival') {
    await evaluatePlayerPlayClockBadges(c.env, j.id, u.id).catch(() => null);
  }
  const view = (await localJams(c, [publicView(j, u?.id)], lang))[0] as any;
  const [list, prizes, badges, frozenSnapshot, myPass, opts, rawWarmUp, myJudge] = await Promise.all([
    entriesOf(c.env.DB, j, u?.id, undefined, { lang }) as Promise<any[]>,
    prizesOf(c.env.DB, j.id, lang),
    badgesForJam(c.env.DB, j.id, lang),
    frozenSnapshotOf(c.env.DB, j),
    u
      ? c.env.DB.prepare('SELECT id, jam_id, user_id, project_id, status, issued_at, expires_at FROM jam_publish_passes WHERE jam_id = ? AND user_id = ? LIMIT 1')
          .bind(j.id, u.id)
          .first()
      : Promise.resolve(null),
    u ? entryOptions(c.env.DB, j, u.id) : Promise.resolve(null),
    u && view.phase === 'voting' ? warmUpQueue(c.env.DB, j, u.id) : Promise.resolve(null),
    u ? findJamJudge(c.env.DB, j.id, u.id) : Promise.resolve(null),
  ]);
  const entryBadgeMap = await badgesForProjects(
    c.env.DB,
    list.map((e: any) => e.game.id),
    lang,
  );
  let warmUp: any = null;
  if (rawWarmUp) {
    const playedSet = new Set(list.filter((e: any) => e.played).map((e: any) => e.game.id));
    const votedSet = new Set(list.filter((e: any) => e.my_scores).map((e: any) => e.game.id));
    warmUp = {
      ...(rawWarmUp as any),
      queue: ((rawWarmUp as any).queue || []).map((q: any) => ({
        ...q,
        cover: media(origin, q.cover_key ?? null),
        played: playedSet.has(q.project_id),
        voted: votedSet.has(q.project_id),
      })),
    };
  }
  return c.json({
    jam: view,
    entries: list.map((e: any) => ({
      ...e,
      game: { ...card(origin, e.game), jam_badges: e.badges || entryBadgeMap.get(e.game.id) || [] },
    })),
    prizes,
    badges,
    frozen_snapshot: frozenSnapshot,
    warm_up: warmUp,
    my_pass: myPass || null,
    is_judge: !!myJudge,
    ...(opts
      ? {
          eligible: opts.eligible,
          blocked: opts.blocked,
          my_entries: opts.entered,
          owner_only: opts.owner_only,
          free_entry_only: opts.free_entry_only,
        }
      : {}),
    limits: { min_votes: JAM_LIMITS.min_votes, entries_per_creator: JAM_LIMITS.entries_per_creator },
  });
});

api.post('/jams/:slug/pass', async (c) => {
  const u = requireUser(c);
  const j = await jamOf(c);
  await rateLimit(c.env, 'jampass:' + u.id, 10, 86400);
  await rateLimit(c.env, 'jampassnet:' + clientNet(c.req.raw), 30, 86400);
  const b = await c.req.json<{ age_18_confirmed?: unknown }>().catch(() => ({} as { age_18_confirmed?: unknown }));
  await checkDeletedAbuse(c.env.DB, u.id, now(), { secret: c.env.SESSION_SECRET }).catch((e: unknown) => {
    if (e instanceof CouponError) {
      const code = (e as any).code;
      const msg =
        code === 'abuse_blocked'
          ? 'This account is not eligible for a free event entry pass.'
          : 'A free event pass cannot be issued because an earlier account with your details was recently closed.';
      throw new AppError((e as any).status, msg, code);
    }
    throw e;
  });
  const pass = await issueFreeEntryPass(c.env, j.id, u.id, { age18Confirmed: b.age_18_confirmed === true });
  return c.json({ ok: true, pass });
});

api.post('/jams/:slug/report', async (c) => {
  const u = requireUser(c);
  const j = await jamOf(c);
  await rateLimit(c.env, 'jamreport:' + u.id, 20, 86400);
  const b = await c.req.json<{ reason?: unknown; detail?: unknown }>().catch(() => ({} as { reason?: unknown; detail?: unknown }));
  return c.json(await reportJam(c.env.DB, j, u.id, String(b.reason || ''), String(b.detail || '')).catch(jamErr));
});

async function jamHostOf(c: Ctx) {
  const u = requireUser(c);
  const j = await jamOf(c);
  if (u.id !== j.host_id && u.role !== 'admin') throw new AppError(403, 'Only the host can change the translations.', 'forbidden');
  if (j.status === 'cancelled') throw new AppError(409, 'This event is cancelled.', 'cancelled');
  return { u, j };
}
const i18nErr = (e: unknown): never => {
  if (e instanceof I18nError) throw new AppError((e as any).status, e.message, (e as any).code);
  throw e;
};
api.get('/jams/:slug/i18n', async (c) => {
  const { j } = await jamHostOf(c);
  return c.json(await jamI18nView(c.env.DB, j));
});
api.put('/jams/:slug/i18n/:lang', async (c) => {
  const { u, j } = await jamHostOf(c);
  await rateLimit(c.env, 'jami18n:' + u.id, 120, 3600);
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  return c.json(await jamSaveTranslation(c.env.DB, j, c.req.param('lang'), b).catch(i18nErr));
});
api.post('/jams/:slug/i18n/:lang/retranslate', async (c) => {
  const { j } = await jamHostOf(c);
  await rateLimit(c.env, 'jamretranslate:' + j.id, 5, 86400);
  const lang = c.req.param('lang');
  await jamResetTranslation(c.env.DB, j, lang).catch(i18nErr);
  const work = jamTranslateOne(c.env.DB, j, lang, jamTranslator(c.env)).catch(() => {});
  try {
    c.executionCtx.waitUntil(work);
  } catch {
    await work;
  }
  return c.json({ ok: true, status: 'pending' });
});
api.delete('/jams/:slug', async (c) => {
  const u = requireUser(c);
  const j = await jamOf(c);
  return c.json(await cancelJam(c.env.DB, j, u).catch(jamErr));
});
api.post('/jams/:slug/entries', async (c) => {
  const u = requireUser(c);
  const j = await jamOf(c);
  const b = await c.req.json<{ project?: string }>().catch(() => ({} as { project?: string }));
  const p = b.project ? await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(String(b.project)).first<Project>() : null;
  if (p && p.owner_id !== u.id) {
    // Align collaboration permissions with jams.js entryOptions/submit: official prize events are strictly owner-only;
    // community/non-prize events allow collaborators with the publish switch (src/collab-core.ts).
    const acc = await accessFor(c.env, u, p);
    if (!acc) throw new AppError(404, 'Enter one of your own games.', 'not_found');
    if (await isOfficialPrizeEvent(c.env.DB, j)) {
      throw new AppError(403, 'Only the project owner can enter an official prize event.', 'owner_only');
    }
    if (!can(acc, 'publish')) throw new AppError(403, 'Entering this game needs the publish permission on the project.', 'forbidden');
  }
  const r = await submit(c.env.DB, j, u.id, p, undefined).catch(jamErr);
  if (p && j.featured && j.allow_free_entry) {
    await consumePassForSubmission(c.env, j.id, p.owner_id, p.id).catch(() => false);
  }
  if (p) {
    await logProjectEvent(
      c.env,
      p.id,
      'jam',
      `Entered ${j.kind === 'festival' ? 'festival' : 'jam'}: ${j.title}`,
      null,
      u.id === p.owner_id ? 'console' : u.name || u.id,
    );
  }
  return c.json({ ok: true, ...r });
});
api.delete('/jams/:slug/entries/:pid', async (c) => {
  const u = requireUser(c);
  const j = await jamOf(c);
  const pid = c.req.param('pid');
  const r = (await withdraw(c.env.DB, j, u.id, pid).catch(jamErr)) as {
    entered: boolean;
    unpublished?: boolean;
    pass_revoked?: string;
  };
  if (r.unpublished) await undeployGame(c.env, pid, 'live').catch(() => 0);
  return c.json(r);
});
api.put('/jams/:slug/votes/:pid', async (c) => {
  const u = requireUser(c);
  const j = await jamOf(c);
  const pid = c.req.param('pid');
  await rateLimit(c.env, 'jamvote:' + u.id, 300, 3600);
  const b = await c.req.json<{ scores?: Record<string, number> }>().catch(() => ({} as { scores?: Record<string, number> }));
  // hashed as the sign-in records are, so the freeze audit can compare them (review 2026-12-20 F9)
  const ip_hash = await ipHash(c.env, c.req.raw), ua_hash = await uaHashOf(c.req.header('user-agent'));
  const r = await vote(c.env.DB, j, u.id, pid, b.scores, undefined, { ip_hash, ua_hash, enforceWarmUp: !!j.featured }).catch(jamErr);
  const br = j.featured
    ? await evaluatePlayerPlayClockBadges(c.env, j.id, u.id).catch(() => ({ awarded: [] as string[] }))
    : { awarded: [] as string[] };
  return c.json({ ...r, ...(br.awarded.length ? { badges_awarded: br.awarded } : {}) });
});

async function judgeJamOf(c: Ctx) {
  const key = c.req.param('slug');
  const u = c.get('user') as User | undefined;
  const j =
    ((await jamBySlug(c.env.DB, key)) as any) ||
    (await c.env.DB.prepare('SELECT j.*, u.name AS host_name FROM jams j LEFT JOIN users u ON u.id = j.host_id WHERE j.id = ?')
      .bind(key)
      .first<any>());
  if (!j || (j.status === 'cancelled' && !(u && (u.id === j.host_id || u.role === 'admin')))) {
    throw notFound('No such jam.');
  }
  return j;
}

api.get('/jams/:slug/judge', async (c) => {
  const me = requireUser(c);
  const j = await judgeJamOf(c);
  const lang = jamLang(c);
  const [view, localized, mfaSetup, sid] = await Promise.all([
    getJudgeView(c.env.DB, j, me.id, c.get('origin')),
    localJams(c, [publicView(j, me.id)], lang),
    hasStrongFactor(c.env, me),
    loginIdOf(c.req.raw, c.get('site')),
  ]);
  const sessionSite = c.get('site') === 'admin' ? 'admin' : 'app';
  const sbxSso = (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox')
    ? await (await import('../../sandbox/access')).isSandboxAccessSso(c.env, c.req.raw, me, c.get('site'))
    : false;
  const sess = !sbxSso && sid
    ? await c.env.DB.prepare('SELECT mfa_at FROM sessions WHERE id = ? AND site = ?').bind(sid, sessionSite).first<{ mfa_at: number | null }>()
    : null;
  const mfaVerified = sbxSso || !!(mfaSetup && sess?.mfa_at && sess.mfa_at + CONFIRM_WINDOW_MS >= now());
  c.header('cache-control', 'private, no-store');
  return c.json({
    jam: localized[0],
    ...view,
    mfa_setup: sbxSso || mfaSetup,
    mfa_verified: mfaVerified,
  });
});

api.post('/jams/:slug/judge/scores', async (c) => {
  const me = requireUser(c);
  await rateLimit(c.env, 'jamjudge:' + me.id, 120, 3600);
  const j = await judgeJamOf(c);
  const b = await c.req.json<{ judge_id?: unknown; project_id?: unknown; scores?: unknown; note?: unknown; comment?: unknown }>().catch(() => ({} as Record<string, unknown>));
  actingJudge(me.id, b.judge_id);
  await assertJamJudge(c.env.DB, j.id, me.id);
  if (j.results_status === 'frozen') {
    throw new AppError(409, 'Cannot submit jury scores after results are frozen.', 'results_frozen');
  }
  await requireMfa(c);
  await saveJuryScore(c.env.DB, j, me.id, b);
  return c.json({ ok: true });
});

api.post('/jams/:slug/judge/rankings', async (c) => {
  const me = requireUser(c);
  await rateLimit(c.env, 'jamjudge:' + me.id, 120, 3600);
  const j = await judgeJamOf(c);
  const b = await c.req.json<{ judge_id?: unknown; batch_id?: unknown; round?: unknown; order?: unknown; note?: unknown; comment?: unknown }>().catch(() => ({} as Record<string, unknown>));
  actingJudge(me.id, b.judge_id);
  await assertJamJudge(c.env.DB, j.id, me.id);
  if (j.results_status === 'frozen') {
    throw new AppError(409, 'Cannot submit jury rankings after results are frozen.', 'results_frozen');
  }
  await requireMfa(c);
  const r = await saveJuryRanking(c.env.DB, j, me.id, b);
  return c.json({ ok: true, ...r });
});

// Creator replies to reviews and game community board ([ARCH-P2-1]: NEEDS.community)
const communityErr = (e: unknown): never => {
  if (e instanceof CommunityError) throw new AppError((e as any).status, e.message, (e as any).code);
  throw e;
};
const viewerOf = (c: Ctx) => {
  const u = c.get('user');
  return u && !isGuestId(u.id) ? { id: u.id, role: u.role } : null;
};
const boardGame = async (c: Ctx) => {
  const p = await c.env.DB.prepare('SELECT * FROM projects WHERE slug = ?').bind(c.req.param('slug')).first<any>();
  const v0 = viewerOf(c);
  const mod = !!v0 && !!p && v0.id !== p.owner_id && v0.role !== 'admin' && (await canModerateCommunity(c.env, v0, p));
  const v = v0 && mod ? { ...v0, mod: true } : v0;
  if (!p || p.status === 'removed' || (p.status !== 'live' && !(v && (v.id === p.owner_id || v.role === 'admin' || mod)))) {
    throw notFound('No such game.');
  }
  return { p, v };
};

api.put('/games/:slug/reviews/:uid/reply', async (c) => {
  requireUser(c);
  const { p, v } = await boardGame(c);
  const b = await c.req.json<{ body?: string }>().catch(() => ({} as { body?: string }));
  return c.json(await replyToReview(c.env.DB, p, v, c.req.param('uid'), b.body).catch(communityErr));
});
api.delete('/games/:slug/reviews/:uid/reply', async (c) => {
  requireUser(c);
  const { p, v } = await boardGame(c);
  return c.json(await removeReviewReply(c.env.DB, p, v, c.req.param('uid')).catch(communityErr));
});
api.get('/games/:slug/board', async (c) => {
  c.header('cache-control', 'private, no-store');
  const { p, v } = await boardGame(c);
  const pg = parsePage((k) => c.req.query(k), 20, 50);
  return c.json(await boardThreads(c.env.DB, p, v, { offset: pg.offset, limit: pg.limit }));
});
api.post('/games/:slug/board', async (c) => {
  requireUser(c);
  const { p, v } = await boardGame(c);
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  return c.json(await startThread(c.env.DB, p, v, b).catch(communityErr));
});
api.put('/games/:slug/board', async (c) => {
  requireUser(c);
  const { p, v } = await boardGame(c);
  const b = await c.req.json<{ on?: boolean }>().catch(() => ({} as { on?: boolean }));
  return c.json(await setBoard(c.env.DB, p, v, b.on !== false).catch(communityErr));
});
api.get('/games/:slug/board/:id', async (c) => {
  c.header('cache-control', 'private, no-store');
  const { p, v } = await boardGame(c);
  return c.json(await boardThread(c.env.DB, p, v, c.req.param('id')).catch(communityErr));
});
api.post('/games/:slug/board/:id', async (c) => {
  requireUser(c);
  const { p, v } = await boardGame(c);
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  return c.json(await boardReply(c.env.DB, p, v, c.req.param('id'), b).catch(communityErr));
});
api.patch('/games/:slug/board/posts/:id', async (c) => {
  requireUser(c);
  const { p, v } = await boardGame(c);
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  return c.json(await editPost(c.env.DB, p, v, c.req.param('id'), b).catch(communityErr));
});
api.delete('/games/:slug/board/posts/:id', async (c) => {
  requireUser(c);
  const { p, v } = await boardGame(c);
  return c.json(await removePost(c.env.DB, p, v, c.req.param('id')).catch(communityErr));
});
api.put('/games/:slug/board/posts/:id/moderate', async (c) => {
  requireUser(c);
  const { p, v } = await boardGame(c);
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  return c.json(await moderatePost(c.env.DB, p, v, c.req.param('id'), b).catch(communityErr));
});
api.post('/games/:slug/board/posts/:id/report', async (c) => {
  requireUser(c);
  const { p, v } = await boardGame(c);
  const b = await c.req.json<{ reason?: string }>().catch(() => ({} as { reason?: string }));
  await rateLimit(c.env, 'boardreport:' + v!.id, 30, 3600);
  return c.json(await reportPost(c.env.DB, p, v, c.req.param('id'), String(b.reason || '')).catch(communityErr));
});

// Clips (src/clips.js): GET /clips/:id is strictly read-only; view counts use POST /clips/:id/view ([ARCH-P2-6])
const clipErr = (e: unknown): never => {
  if (e instanceof ClipError) throw new AppError((e as any).status, e.message, (e as any).code);
  throw e;
};
const clipView = (origin: string, x: any) => ({ ...x, video: `${origin}/api/clips/${x.id}/video` });

api.get('/games/:slug/clips', async (c) => {
  const { p, v } = await boardGame(c);
  return c.json({ clips: (await clipsOf(c.env.DB, p.id, v?.id || null, 12)).map((x) => clipView(c.get('origin'), x)), open: clipsOpen(p) });
});

api.post('/games/:slug/clips', async (c) => {
  requireUser(c);
  const { p, v } = await boardGame(c);
  if (!v) throw new AppError(401, 'Sign in to save clips.', 'unauthenticated');
  await rateLimit(c.env, 'clip:' + v.id, 10, 600);
  const body = await bodyCapped(c.req.raw, CLIP_LIMITS.bytes, 'A clip can be at most 25 MB.');
  const row = await prepareClip(c.env.DB, v.id, p, {
    type: c.req.header('content-type'),
    head: body.subarray(0, 16),
    bytes: body.byteLength,
    ms: c.req.query('ms'),
    title: c.req.query('title'),
  }).catch(clipErr);
  // Queue #9: Clef AI moderation directly on newly uploaded player clips (never expose unscreened/flagged clips)
  const screen = await screenUploadedClip(c.env, p, row, body);
  if (screen.verdict === 'refused') {
    throw new AppError(409, `This clip was not saved: ${screen.reason}`, 'clip_refused');
  }
  await c.env.FILES.put(row.r2_key, body, { httpMetadata: { contentType: row.type } });
  await addClip(c.env.DB, {
    ...row,
    ai_verdict: screen.verdict,
    ai_moderated_at: Date.now(),
    ...(screen.holdHidden ? { hidden_at: Date.now(), hidden_by: 'moderation_pending' } : {}),
  });
  return c.json({ clip: clipView(c.get('origin'), (await getClip(c.env.DB, row.id, v.id))!) });
});

api.put('/games/:slug/clips', async (c) => {
  requireUser(c);
  const { p, v } = await boardGame(c);
  const b = await c.req.json<{ on?: boolean }>().catch(() => ({} as { on?: boolean }));
  if (!v || (v.id !== p.owner_id && v.role !== 'admin' && !('mod' in v))) {
    throw new AppError(403, "Only the game's creator can turn clips off.", 'forbidden');
  }
  await setClipsOff(c.env.DB, p.id, b.on === false);
  return c.json({ clips_off: b.on === false });
});

api.get('/me/clips', async (c) => {
  const u = requireUser(c);
  c.header('cache-control', 'private, no-store');
  return c.json({ clips: (await myClips(c.env.DB, u.id)).map((x) => clipView(c.get('origin'), x)), max: CLIP_LIMITS.per_user });
});

api.get('/clips/:id', async (c) => {
  c.header('cache-control', 'private, no-store');
  const v = viewerOf(c);
  const x = await getClip(c.env.DB, c.req.param('id'), v?.id || null, v?.role === 'admin');
  if (!x) throw notFound('No such clip.');
  return c.json({ clip: clipView(c.get('origin'), x) });
});

api.post('/clips/:id/view', async (c) => {
  const v = viewerOf(c);
  const x = await getClip(c.env.DB, c.req.param('id'), v?.id || null, v?.role === 'admin');
  if (!x) throw notFound('No such clip.');
  if (x.mine) return c.json({ ok: true, counted: false });
  const who = v?.id || clientNet(c.req.raw) || 'anon';
  const fresh = await rateLimit(c.env, `clipview:${x.id}:${who}`, 1, 3600).then(
    () => true,
    () => false,
  );
  if (fresh) await countView(c.env.DB, x.id);
  return c.json({ ok: true, counted: fresh });
});

api.get('/clips/:id/video', async (c) => {
  const v = viewerOf(c);
  const x = await getClip(c.env.DB, c.req.param('id'), v?.id || null, v?.role === 'admin');
  if (!x) throw notFound('No such clip.');
  const key = `clips/${x.id}.${x.type === 'video/mp4' ? 'mp4' : 'webm'}`;
  const range = c.req.header('range');
  const obj = await c.env.FILES.get(key, range ? { range: c.req.raw.headers } : {});
  if (!obj) throw notFound('No such clip.');
  const h: Record<string, string> = {
    'content-type': x.type,
    'accept-ranges': 'bytes',
    'cache-control': x.hidden ? 'private, no-store' : 'private, no-cache',
    etag: obj.httpEtag,
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
  };
  const r = (obj as R2ObjectBody & { range?: { offset?: number; length?: number } }).range;
  if (range && r && typeof r.offset === 'number') {
    const len = r.length ?? obj.size - r.offset;
    h['content-range'] = `bytes ${r.offset}-${r.offset + len - 1}/${obj.size}`;
    h['content-length'] = String(len);
    return new Response(obj.body, { status: 206, headers: h });
  }
  h['content-length'] = String(obj.size);
  return new Response(obj.body, { headers: h });
});

api.delete('/clips/:id', async (c) => {
  const u = requireUser(c);
  const key = await deleteClip(c.env.DB, c.req.param('id'), u.id, u.role === 'admin').catch(clipErr);
  await c.env.FILES.delete(key).catch(() => {});
  return c.json({ ok: true });
});

api.put('/clips/:id/hidden', async (c) => {
  const u = requireUser(c);
  const clipId = c.req.param('id');
  const b = await c.req.json<{ hidden?: boolean }>().catch(() => ({} as { hidden?: boolean }));
  const row = await c.env.DB.prepare('SELECT c.project_id, p.owner_id FROM clips c JOIN projects p ON p.id = c.project_id WHERE c.id = ?')
    .bind(clipId)
    .first<{ project_id: string; owner_id: string }>();
  const mod = row && u.role !== 'admin' && (await canModerateCommunity(c.env, u, { id: row.project_id, owner_id: row.owner_id }));
  const actorId = mod ? row!.owner_id : u.id;
  await setClipHidden(c.env.DB, clipId, actorId, b.hidden !== false, u.role === 'admin').catch(clipErr);
  return c.json({ ok: true });
});

api.post('/clips/:id/report', async (c) => {
  const u = requireUser(c);
  if (isGuestId(u.id)) throw new AppError(401, 'Sign in to report.', 'unauthenticated');
  const b = await c.req.json<{ reason?: string }>().catch(() => ({} as { reason?: string }));
  await rateLimit(c.env, 'clipreport:' + u.id, 30, 3600);
  const clipId = c.req.param('id');
  const out = await reportClip(c.env.DB, clipId, u.id, String(b.reason || '')).catch(clipErr);
  // only a new report is triaged: a repeat by the same player adds nothing (review 2026-12-19 E8)
  if (out.added) {
    const work = triageReportedClipById(c.env, clipId).catch(() => {});
    try { c.executionCtx.waitUntil(work); } catch { /* best-effort background pre-triage */ }
  }
  return c.json({ reported: out.reported });
});

// Player-made levels (src/levels.js)
const levelErr = (e: unknown): never => {
  if (e instanceof LevelError) throw new AppError((e as any).status, e.message, (e as any).code);
  throw e;
};
const liveManifest = async (c: Ctx, p: any) =>
  p.live_version
    ? (await c.env.DB.prepare('SELECT manifest FROM versions WHERE project_id = ? AND n = ?').bind(p.id, p.live_version).first<{ manifest: string | null }>())
        ?.manifest ?? null
    : null;

api.get('/games/:slug/levels', async (c) => {
  const { p, v } = await boardGame(c);
  const m = await liveManifest(c, p);
  c.header('cache-control', 'private, no-store');
  const r = await listLevels(c.env.DB, p.id, 'live', {
    sort: c.req.query('sort'),
    offset: Number(c.req.query('offset') || 0),
    me: v?.id || null,
  });
  return c.json({ ...r, supported: supportsLevels(m), open: levelsOpen(p, m), off: !!p.levels_off });
});

api.put('/games/:slug/levels', async (c) => {
  requireUser(c);
  const { p, v } = await boardGame(c);
  const b = await c.req.json<{ on?: boolean }>().catch(() => ({} as { on?: boolean }));
  if (!v || (v.id !== p.owner_id && v.role !== 'admin' && !('mod' in v))) {
    throw new AppError(403, "Only the game's creator can turn level sharing off.", 'forbidden');
  }
  await setLevelsOff(c.env.DB, p.id, b.on === false);
  return c.json({ off: b.on === false });
});

api.get('/levels/:id', async (c) => {
  c.header('cache-control', 'private, no-store');
  const v = viewerOf(c);
  const l = await getLevel(c.env.DB, c.req.param('id'), { env: 'live', me: v?.id || null, admin: v?.role === 'admin' });
  if (!l) throw notFound('No such level.');
  return c.json({ level: l });
});

api.post('/levels/:id/rate', async (c) => {
  const u = requireUser(c);
  const b = await c.req.json<{ stars?: number }>().catch(() => ({} as { stars?: number }));
  return c.json(await rateLevel(c.env.DB, c.req.param('id'), u.id, b.stars).catch(levelErr));
});

api.post('/levels/:id/report', async (c) => {
  const u = requireUser(c);
  if (isGuestId(u.id)) throw new AppError(401, 'Sign in to report.', 'unauthenticated');
  const b = await c.req.json<{ reason?: string }>().catch(() => ({} as { reason?: string }));
  await rateLimit(c.env, 'levelreport:' + u.id, 30, 3600);
  const levelId = c.req.param('id');
  const out = await reportLevel(c.env.DB, levelId, u.id, String(b.reason || '')).catch(levelErr);
  // only a new report is triaged: a repeat by the same player adds nothing (review 2026-12-19 E8)
  if (out.added) {
    const work = triageReportedLevelById(c.env, levelId).catch(() => {});
    try { c.executionCtx.waitUntil(work); } catch { /* best-effort background pre-triage */ }
  }
  return c.json({ reported: out.reported });
});

api.put('/levels/:id/hidden', async (c) => {
  const u = requireUser(c);
  const levelId = c.req.param('id');
  const b = await c.req.json<{ hidden?: boolean }>().catch(() => ({} as { hidden?: boolean }));
  const row = await c.env.DB.prepare('SELECT l.project_id, p.owner_id FROM levels l JOIN projects p ON p.id = l.project_id WHERE l.id = ?')
    .bind(levelId)
    .first<{ project_id: string; owner_id: string }>();
  const mod = row && u.role !== 'admin' && (await canModerateCommunity(c.env, u, { id: row.project_id, owner_id: row.owner_id }));
  const actorId = mod ? row!.owner_id : u.id;
  await setLevelHidden(c.env.DB, levelId, actorId, b.hidden !== false, u.role === 'admin').catch(levelErr);
  return c.json({ ok: true });
});

api.delete('/levels/:id', async (c) => {
  const u = requireUser(c);
  await removeLevel(c.env.DB, c.req.param('id'), u.id, u.role === 'admin').catch(levelErr);
  return c.json({ ok: true });
});

// Curated collections (src/collections.js)
const listErr = (e: unknown): never => {
  if (e instanceof CollectionError) throw new AppError((e as any).status, e.message, (e as any).code);
  throw e;
};
const listCard = (origin: string, l: any) => ({
  ...l,
  covers: l.covers.map((x: any) => ({ slug: x.slug, title: x.title, cover: media(origin, x.cover_key) })),
});

api.get('/collections', async (c) => {
  c.header('cache-control', 'private, no-store');
  const u = c.get('user');
  const b = await browseLists(c.env.DB, u && !isGuestId(u.id) ? u.id : null);
  const o = c.get('origin');
  return c.json(Object.fromEntries(Object.entries(b).map(([k, v]) => [k, (v as any[]).map((l) => listCard(o, l))])));
});

api.get('/collections/featured', async (c) =>
  c.json({ lists: (await staffPicks(c.env.DB, 6)).map((l: any) => listCard(c.get('origin'), l)) }),
);

api.post('/collections', async (c) => {
  const u = requireUser(c);
  await rateLimit(c.env, 'list:' + u.id, 30, 3600);
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  const r = await createCollection(c.env.DB, u.id, b).catch(listErr);
  if (b.game) await addToList(c.env.DB, u.id, r.id, String(b.game)).catch(listErr);
  return c.json({ ok: true, ...r });
});

api.get('/collections/:slug', async (c) => {
  c.header('cache-control', 'private, no-store');
  const u = c.get('user');
  const o = c.get('origin');
  const v = await listView(c.env.DB, c.req.param('slug'), u?.id || null, u?.role === 'admin').catch(listErr);
  return c.json({ ...v, collection: listCard(o, v.collection), games: v.games.map((g: any) => ({ ...card(o, g), note: g.note })) });
});

api.put('/collections/:slug', async (c) => {
  const u = requireUser(c);
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  return c.json(await updateCollection(c.env.DB, u.id, c.req.param('slug'), b).catch(listErr));
});

api.delete('/collections/:slug', async (c) =>
  c.json(await deleteCollection(c.env.DB, requireUser(c).id, c.req.param('slug')).catch(listErr)),
);

api.post('/collections/:slug/games', async (c) => {
  const u = requireUser(c);
  const b = await c.req.json<{ game?: string; note?: string }>().catch(() => ({} as { game?: string; note?: string }));
  await rateLimit(c.env, 'listadd:' + u.id, 300, 3600);
  return c.json(await addToList(c.env.DB, u.id, c.req.param('slug'), String(b.game || ''), b.note).catch(listErr));
});

api.delete('/collections/:slug/games/:game', async (c) =>
  c.json(await removeFromList(c.env.DB, requireUser(c).id, c.req.param('slug'), c.req.param('game')).catch(listErr)),
);

api.put('/collections/:slug/order', async (c) => {
  const u = requireUser(c);
  const b = await c.req.json<{ ids?: string[] }>().catch(() => ({} as { ids?: string[] }));
  return c.json(await reorderList(c.env.DB, u.id, c.req.param('slug'), b.ids || []).catch(listErr));
});

api.post('/collections/:slug/follow', async (c) => {
  const u = requireUser(c);
  const b = await c.req.json<{ on?: boolean }>().catch(() => ({} as { on?: boolean }));
  return c.json(await followList(c.env.DB, u.id, c.req.param('slug'), b.on !== false).catch(listErr));
});

api.get('/me/lists', async (c) => {
  const u = requireUser(c);
  const p = await getProject(c.env, String(c.req.query('game') || ''));
  c.header('cache-control', 'private, no-store');
  return c.json({ lists: p ? await listsFor(c.env.DB, u.id, p.id) : [] });
});

// Copyright notices and counter-notices (src/copyright.ts)
api.post('/copyright/notices', async (c) => {
  const net = clientNet(c.req.raw);
  await rateLimit(c.env, 'copyright:' + net, 5, 3600);
  const b = await c.req
    .json<NoticeInput & { turnstile_token?: unknown; 'cf-turnstile-response'?: unknown }>()
    .catch(() => ({} as NoticeInput & { turnstile_token?: unknown; 'cf-turnstile-response'?: unknown }));
  const turnstileSecret = (c.env as any).TURNSTILE_SECRET_KEY;
  if (turnstileSecret) {
    const token = String(b.turnstile_token || b['cf-turnstile-response'] || c.req.header('cf-turnstile-response') || '').trim();
    if (!token) throw new AppError(400, 'Please complete the human verification challenge.', 'turnstile_required');
    const form = new URLSearchParams({ secret: String(turnstileSecret), response: token });
    const ip = c.req.header('cf-connecting-ip');
    if (ip) form.set('remoteip', ip);
    const verifyRes = (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox')
      ? await (await import('../../sandbox/mocks')).mockSandboxTurnstileFetch(c.env, token).catch(() => null)
      : await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
          method: 'POST',
          body: form,
        }).catch(() => null);
    const verify = verifyRes ? await verifyRes.json<{ success?: boolean }>().catch(() => null) : null;
    if (!verify?.success) throw new AppError(403, 'Verification challenge failed. Please try again.', 'turnstile_failed');
  }
  return c.json(await receiveNotice(c.env, b, { userId: c.get('user')?.id ?? null, net }));
});

api.get('/copyright/notices/:id', async (c) => c.json(await counterInfo(c.env, requireUser(c).id, c.req.param('id'))));

api.post('/copyright/counter', async (c) => {
  const u = requireUser(c);
  const net = clientNet(c.req.raw);
  await rateLimit(c.env, 'copyrightcounter:' + u.id, 5, 86400);
  const b = await c.req.json<NoticeInput>().catch(() => ({} as NoticeInput));
  return c.json(await receiveCounter(c.env, b, { userId: u.id, net }));
});

export { api as socialRoutes };

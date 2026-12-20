// Layer 3 HTTP Adapter: Storefront, Games, Reviews, Library, Bundles, Coupons, Playtests, Creator Store & Console Projects.
import { AppError, bad, forbidden, notFound, type Env, type Project, type User } from '../../env';
import {
  clientNet,
  existingGuestId,
  guestCookieId,
  guestIdentity,
  isGuestId,
  loginIdOf,
  rateLimit,
  requireUser,
  underLimit,
  userFromRequest,
  type Ctx,
} from '../../auth';
import { GUEST_SESSION_S, PLAY_SESSION_S } from '../rt';
// @ts-ignore plain JS module
import { clipsOpen } from '../../clips.js';
import { getSettings } from '../../settings';
import { currentLicense, requireMonetizationLicense } from '../../license';
import { isLang } from '../../contracts/langs';
import { can, type Action } from '../../collab-core';
import { accessProject } from '../../collab';
import { getProject, getVersion, logEvent, ownedProject, updateProjectMeta } from '../../projects';
import { ensurePreview } from '../../cleanup';
import { gameAnalytics, ONLINE_WINDOW_MS, onlineNow } from '../../analytics';
import { CLOCK_HEADER, readClockTicket } from '../../clock-ticket';
import { CLOCK_ONLINE_FRESH_MS, playClock } from '../../clock-do';
import { checkIn } from '../../play-clock';
import { freeSkillShared, owns, ownsSkill, revokeIfUnowned } from '../../earnings';
import { gameRefundState } from '../../refunds';
import { gameGiftState } from '../../gifts';
import { beginTrial, emailConfirmed, trialState } from '../../trials';
import { applySale, atPaidFloor, saleOf } from '../../sales';
import { setOpenImplementation, implementationCard } from '../../implementations';
import { setSkillPrice, liveSkill, skillCopied, storeItem, storeList } from '../../skills';
import { askShelf } from '../../shelf-requests';
import { gateError, recordGate, releaseGate } from '../../release-gate';
import { enqueue } from '../../pipeline';
import { deleteFacts, deleteProject, deleteVerdict } from '../../project-delete';
import { addFeedback, feedbackImage, feedbackProject, listFeedback, removeFeedback } from '../../feedback';
// @ts-ignore plain JS module
import { FEEDBACK_LIMITS } from '../../feedback-rules.js';
import { actBots, botOptions, botStatus, inviteBotFor, startBots, stopBots } from '../../bots';
import { dropGrantLinks } from '../../grant-links';
import { fileReport, REPORT_REASONS, type ReportReason } from '../../store-quality';
import { triageGameReport } from '../../ai-tasks';
import { translateReview } from '../../review-translate';
import { hasBudget } from '../../ai';
import { pageLang } from '../../consent-text';
import { liveMature, matureList } from '../../mature';
import { matureOf } from '../../contracts/game';
import { ensureVersionMeta } from '../../projects';
import { listingLangs } from '../../listing';
import { writingProblem } from '../../text-rules.js';
import { trustedVoter, VOTER_WAIT } from '../../voter-trust.js';
import { moderateListingBeforeComingSoon } from '../../originality-check';
import { pageMeta, parsePage } from '../../paging';
import { now, parseJson, readCapped } from '../../util';
// @ts-ignore plain JS module
import { continueList, hideContinue, playerSummary, resetPlayer, scopeOf } from '../../player-data.js';
import { publishDevlog } from '../../devlog-news';
// @ts-ignore plain JS module
import { DevlogError, deleteDevlog, editDevlog, listDevlogs } from '../../devlogs.js';
// @ts-ignore plain JS module
import { dismiss, forYou } from '../../recommend.js';
// @ts-ignore plain JS module
import { challengesView, recordPlay as recordDailyPlay } from '../../challenges.js';
// @ts-ignore plain JS module
import { withReplies } from '../../community.js';
// @ts-ignore plain JS module
import { BundleError, LIMITS as BUNDLE_LIMITS, bundleable, bundleDiscount, bundlesOf, bundleView, createBundle, myBundles, removeBundle, updateBundle } from '../../bundles.js';
// @ts-ignore plain JS module
import { CouponError, LIMITS as COUPON_LIMITS, batchKeys, checkDiscount, createDiscount, createKeys, disable as disableCoupon, discounted, listCoupons, redeemKey } from '../../coupons.js';
// @ts-ignore plain JS module
import { LIMITS as PLAYTEST_LIMITS, PlaytestError, answer, byCode, canPlay, closeExpired, closePlaytest, inviteView, join, listPlaytests, openPlaytest, results } from '../../playtests.js';
// @ts-ignore plain JS module
import { WishError, addWish, announceIssues, canWish, comingSoonGames, isComingSoon, isWished, removeWish, setComingSoon, wishCount, wishlistOf } from '../../wishlist.js';
// @ts-ignore plain JS module
import { declaredFor, rarityOf, unlocksOf, viewOf } from '../../achievements.js';
// @ts-ignore plain JS module
import { LibraryError, addToLibrary, libraryCounts, libraryList, libraryState, removeFromLibrary } from '../../library.js';
// @ts-ignore plain JS module
import { badgesForProject as _badgesForProject } from '../../jams.js';
const badgesForProject = _badgesForProject as (db: D1Database, projectId: string, lang?: string | null) => Promise<any[]>;
import {
  GUEST_COUNTED_PER_DAY,
  GUEST_NEW_PER_DAY,
  GUEST_NEW_PER_HOUR,
  PREVIEW_COLS,
  PREVIEW_JOIN,
  card,
  consoleProjectCard,
  effectiveGameRules,
  genreCounts,
  getConsoleOverviewData,
  getConsoleProjectDetailData,
  homeData,
  listConsoleAgents,
  listGames,
  liveGame,
  media,
  ownersOnly,
  pageGame,
  recordGameView,
  reviewEligibility,
  startPlay,
  takeOffline,
  trialStats,
  withProfiles,
} from '../../services/games';
import { authorizeAndMintWatchTicket, checkout, sellerOf } from '../../services/orders';
import { canModerateCommunity } from '../../services/team';
import { createRouter, edgeCached } from './shared';

export { REPORT_REASONS, takeOffline, trialStats };

const api = createRouter();
const num = (v: string | undefined) => (v && /^\d+$/.test(v) ? Number(v) : undefined);

// ----- storefront catalogue ----------------------------------------------------------------------
api.get('/games', (c) => edgeCached(c, 30, async () => {
  const qy = (k: string) => c.req.query(k);
  const [list, genres] = await Promise.all([
    listGames(c, {
      sort: qy('sort'),
      q: qy('q'),
      tag: qy('tag'),
      price: qy('price'),
      limit: num(qy('limit')) || 60,
      offset: num(qy('offset')),
      newSince: num(qy('since')),
      by: qy('by'),
      minRating: Number(qy('rating')) || undefined,
      shelf: qy('shelf'),
      device: qy('device'),
    }),
    num(qy('offset')) || qy('facets') === '0' ? Promise.resolve(null) : genreCounts(c),
  ]);
  return c.json({ ...list, ...(genres && { tags: genres.map((g) => g.tag), genres }) });
}));

api.get('/categories', (c) => edgeCached(c, 60, async () => {
  c.header('cache-control', 'public, max-age=60');
  return c.json({ genres: await genreCounts(c, 200) });
}));

api.get('/categories/:tag', (c) => edgeCached(c, 30, async () => {
  const tag = c.req.param('tag').trim().toLowerCase().slice(0, 24);
  const like = '%"' + tag.replace(/[\\%_]/g, '\\$&') + '"%';
  const t = now();
  const [related, nums] = await Promise.all([
    genreCounts(c, 14, tag),
    c.env.DB.prepare(
      `SELECT COUNT(*) AS games, COALESCE(SUM(price_cents = 0), 0) AS free, COALESCE(SUM(published_at > ?), 0) AS new_week,
        COALESCE(SUM(playing), 0) AS playing
      FROM projects WHERE status = 'live' AND hidden_at IS NULL AND tags LIKE ? ESCAPE '\\'`,
    )
      .bind(t - 7 * 86400000, like)
      .first<{ games: number; free: number; new_week: number; playing: number }>(),
  ]);
  c.header('cache-control', 'public, max-age=30');
  return c.json({ tag, games: nums?.games || 0, free: nums?.free || 0, new_week: nums?.new_week || 0, playing: nums?.playing || 0, related });
}));

api.get('/home', (c) => edgeCached(c, 20, () => homeData(c)));

// ----- game page, view tracking & reviews --------------------------------------------------------
// Strictly read-only ([ARCH-P2-6]): zero DB writes on GET /games/:slug.
api.get('/games/:slug', async (c) => {
  const p = await pageGame(c, c.req.param('slug'));
  const u = c.get('user');
  const origin = c.get('origin');
  const [reviews, revTot, dist] = await Promise.all([
    c.env.DB.prepare(
      'SELECT r.rating, r.body, r.created_at, r.updated_at, r.ref, u.name, r.user_id FROM reviews r JOIN users u ON u.id = r.user_id WHERE r.project_id = ? AND r.hidden = 0 ORDER BY r.updated_at DESC LIMIT 10',
    )
      .bind(p.id)
      .all<Record<string, any>>(),
    c.env.DB.prepare('SELECT COUNT(*) AS n FROM reviews r JOIN users u ON u.id = r.user_id WHERE r.project_id = ? AND r.hidden = 0')
      .bind(p.id)
      .first<{ n: number }>(),
    c.env.DB.prepare('SELECT rating, COUNT(*) AS n FROM reviews WHERE project_id = ? AND hidden = 0 GROUP BY rating')
      .bind(p.id)
      .all<{ rating: number; n: number }>(),
  ]);

  let mine = null;
  let played = false;
  let owned = p.price_cents === 0;
  let purchased = p.price_cents === 0;
  let isMember = false;
  let library: string | null = null;
  let resume: { last_played: number; saved_at: number | null; resume: unknown } | null = null;
  if (u) {
    mine = await c.env.DB.prepare('SELECT rating, body FROM reviews WHERE project_id = ? AND user_id = ?').bind(p.id, u.id).first();
    played = !!(await c.env.DB.prepare(
      "SELECT 1 FROM plays WHERE project_id = ? AND user_id = ? AND env = 'live' AND counted = 1 LIMIT 1",
    )
      .bind(p.id, u.id)
      .first());
    owned = owned || u.id === p.owner_id || u.role === 'admin' || (await owns(c.env, u.id, p.id));
    isMember = !!(await c.env.DB.prepare('SELECT 1 FROM project_members WHERE project_id = ? AND user_id = ?')
      .bind(p.id, u.id)
      .first());
    const bought =
      p.price_cents === 0
        ? true
        : !!(await c.env.DB.prepare(
            "SELECT 1 FROM purchases WHERE project_id = ? AND user_id = ? AND status IN ('paid', 'refunded', 'dispute_won', 'won_duplicate') LIMIT 1",
          )
            .bind(p.id, u.id)
            .first());
    purchased = p.price_cents === 0 || bought;
    library = await libraryState(c.env.DB, u.id, p.id);
    const pg = await c.env.DB.prepare(
      'SELECT last_at, resume, (SELECT MAX(updated_at) FROM saves s WHERE s.project_id = ?1 AND s.user_id = ?2) AS saved_at FROM player_games WHERE project_id = ?1 AND user_id = ?2',
    )
      .bind(p.id, u.id)
      .first<{ last_at: number; resume: string | null; saved_at: number | null }>();
    if (pg && (pg.saved_at || pg.resume)) {
      resume = { last_played: pg.last_at, saved_at: pg.saved_at, resume: parseJson(pg.resume, null) };
    }
  }

  const s = await getSettings(c.env);
  const st = owned ? null : await trialState(c.env, p, s, u?.id || null);
  const trial = st && u ? { ...st, email_confirmed: await emailConfirmed(c.env, u.id) } : st;
  const refund = u && p.price_cents > 0 && u.id !== p.owner_id ? await gameRefundState(c.env, s, u.id, p.id) : null;
  const gift = u && !isGuestId(u.id) ? await gameGiftState(c.env, s, u.id, p) : null;
  const qLang = c.req.query('lang');
  const badgeLang = qLang && isLang(qLang) ? qLang : pageLang(c.req.raw);
  const [v, on, canMod, jamBadges] = await Promise.all([
    p.live_version ? getVersion(c.env, p.id, p.live_version) : null,
    s.play_clock_do
      ? c.env.DB.prepare('SELECT live_players AS n FROM game_online WHERE project_id = ? AND updated_at > ?')
          .bind(p.id, now() - CLOCK_ONLINE_FRESH_MS)
          .first<{ n: number }>()
      : c.env.DB.prepare("SELECT COUNT(DISTINCT user_id) AS n FROM plays WHERE project_id = ? AND env = 'live' AND seen_at > ? AND kind != 'verify'")
          .bind(p.id, now() - ONLINE_WINDOW_MS)
          .first<{ n: number }>(),
    canModerateCommunity(c.env, u, p),
    badgesForProject(c.env.DB, p.id, badgeLang),
  ]);

  const gameCard = card(origin, { ...p, playing: on?.n || 0 });
  const rules = effectiveGameRules(gameCard, s);
  const canReview = reviewEligibility({
    signedIn: !!u,
    isOwner: !!u && u.id === p.owner_id,
    isMember,
    priceCents: p.price_cents,
    purchased,
    played,
    reviewRequiresPlay: !!s.review_requires_play,
  });

  return c.json({
    game: {
      ...gameCard,
      jam_badges: jamBadges,
      description: p.description,
      controls: p.controls,
      listing_i18n: listingLangs(p, ['title', 'tagline', 'description', 'controls'], (k) => media(origin, k)).i18n || {},
      version: p.live_version,
      updated_at: v?.published_at || p.updated_at,
      screenshot: media(origin, v?.screenshot_key || null),
      owner_id: p.owner_id,
    },
    jam_badges: jamBadges,
    reviews: await withProfiles(c.env.DB, await withReplies(c.env.DB, p.id, reviews.results), u?.id, canMod),
    can_collect: p.status === 'live' && !p.hidden_at,
    board_off: !!(p as any).board_off,
    clips_open: clipsOpen(p),
    clips_off: !!(p as any).clips_off,
    reviews_total: revTot?.n || 0,
    rating_dist: [1, 2, 3, 4, 5].map((n) => dist.results.find((d) => d.rating === n)?.n || 0),
    my_review: mine,
    played,
    owned,
    purchased,
    can_review: canReview,
    is_owner: !!u && u.id === p.owner_id,
    can_moderate: canMod,
    playable: (p.status === 'live' || (p.status === 'offline' && !!p.owners_only && !p.copyright_hold && owned)) && !!p.live_version,
    for_sale: p.price_cents > 0 && p.status === 'live' ? (await sellerOfFlag(c.env, p.id)) : false,
    isolated: p.live_isolation === 'require-corp',
    coming_soon: isComingSoon(p) ? { release_note: p.release_note || null, announced_at: p.coming_soon_at } : null,
    wished: u ? await isWished(c.env.DB, u.id, p.id) : false,
    can_wish: u ? await canWish(c.env.DB, u.id, p) : isComingSoon(p) || (p.status === 'live' && p.price_cents > 0),
    library,
    continue: resume,
    refund,
    gift,
    bundles: p.price_cents > 0 && p.status === 'live' ? await bundlesOf(c.env.DB, p.id, u?.id || null, await bundleSettled(c.env)) : [],
    bundle_offer:
      u && !owned && p.price_cents > 0
        ? await bundleOffer(c.env.DB, p, u.id, await bundleSettled(c.env), s.min_paid_price_cents)
        : null,
    trial,
    rules,
    ...(v
      ? await ensureVersionMeta(c.env, v, { persist: false })
          .then(({ compat, meta, controls }) => ({
            controls,
            compat: { requirements: compat.requirements, declared: compat.declared, download_bytes: compat.download_bytes },
            meta: {
              ...meta.meta,
              rating: meta.rating,
              languages: meta.languages.languages,
              languages_declared: meta.languages.declared,
              declared: meta.declared,
              multiplayer: meta.detected.multiplayer,
            },
            mature: matureOf(meta.meta.content).categories,
          }))
          .catch(() => ({ controls: null, compat: null, meta: null, mature: matureList(p) }))
      : { controls: null, compat: null, meta: null, mature: matureList(p) }),
  });
});

async function sellerOfFlag(env: Env, projectId: string): Promise<boolean> {
  return (await sellerOf(env, projectId)).ready;
}

// Explicit idempotent view beacon ([ARCH-P2-6])
api.post('/games/:slug/view', async (c) => {
  const p = await pageGame(c, c.req.param('slug'));
  const b = await c.req.json<{ ref?: string }>().catch(() => ({} as { ref?: string }));
  const ref = b.ref ?? c.req.query('ref') ?? null;
  return c.json(await recordGameView(c.env, p, c.get('user'), c.req.raw, ref));
});

api.get('/games/:slug/reviews', async (c) => {
  const p = await liveGame(c, c.req.param('slug'));
  const u = c.get('user');
  const pg = parsePage((k) => c.req.query(k), 10, 50);
  const [rows, tot, canMod] = await Promise.all([
    c.env.DB.prepare(
      'SELECT r.rating, r.body, r.created_at, r.updated_at, r.ref, u.name, r.user_id FROM reviews r JOIN users u ON u.id = r.user_id WHERE r.project_id = ? AND r.hidden = 0 ORDER BY r.updated_at DESC LIMIT ? OFFSET ?',
    )
      .bind(p.id, pg.limit, pg.offset)
      .all<Record<string, any>>(),
    c.env.DB.prepare('SELECT COUNT(*) AS n FROM reviews r JOIN users u ON u.id = r.user_id WHERE r.project_id = ? AND r.hidden = 0')
      .bind(p.id)
      .first<{ n: number }>(),
    canModerateCommunity(c.env, u, p),
  ]);
  return c.json({
    reviews: await withProfiles(c.env.DB, await withReplies(c.env.DB, p.id, rows.results), u?.id, canMod),
    ...pageMeta(tot?.n || 0, pg.page, pg.per_page),
  });
});

api.post('/games/:slug/reviews/:ref/translate', async (c) => {
  const p = await liveGame(c, c.req.param('slug'));
  const u = c.get('user');
  const b = await c.req.json<{ part?: string; to?: string }>().catch(() => ({} as { part?: string; to?: string }));
  const part = b.part === 'reply' ? 'reply' : 'review';
  const to = isLang(b.to) ? b.to : 'en';
  const row =
    part === 'review'
      ? await c.env.DB.prepare('SELECT user_id, body, updated_at FROM reviews WHERE ref = ? AND project_id = ? AND hidden = 0')
          .bind(c.req.param('ref'), p.id)
          .first<{ user_id: string; body: string; updated_at: number }>()
      : await c.env.DB.prepare(
          'SELECT rr.user_id, rr.body, rr.updated_at FROM reviews r JOIN review_replies rr ON rr.project_id = r.project_id AND rr.user_id = r.user_id WHERE r.ref = ? AND r.project_id = ? AND r.hidden = 0',
        )
          .bind(c.req.param('ref'), p.id)
          .first<{ user_id: string; body: string; updated_at: number }>();
  if (!row || !String(row.body || '').trim()) throw notFound('No such review.');
  const who = u?.id || clientNet(c.req.raw);
  const out = await translateReview(
    c.env,
    { projectId: p.id, userId: row.user_id, part, body: row.body, srcAt: row.updated_at },
    to,
    async () => {
      if (!c.env.AI || c.env.DEPLOY_DRIVER === 'local' || !(await hasBudget(c.env, 'review_translate'))) {
        throw new AppError(503, 'Translation is not available right now. Try again later.', 'unavailable');
      }
      await rateLimit(c.env, 'reviewtr:' + who, 60, 3600);
      await rateLimit(c.env, 'reviewtr:game:' + p.id, 600, 3600);
    },
  );
  return c.json({ text: out.text, from: out.from, to: out.to, same: !!out.same });
});

api.post('/games/:slug/reviews', async (c) => {
  const u = requireUser(c);
  const p = await liveGame(c, c.req.param('slug'));
  const s = await getSettings(c.env);
  const b = await c.req.json<{ rating?: number; body?: string }>().catch(() => ({} as any));
  const rating = Math.round(Number(b.rating));
  const text = String(b.body || '').trim().slice(0, 2000);
  if (!(rating >= 1 && rating <= 5)) throw bad('Rating must be 1 to 5.');
  if (u.id === p.owner_id) throw forbidden('You cannot review your own game.');
  if (await c.env.DB.prepare('SELECT 1 FROM project_members WHERE project_id = ? AND user_id = ?').bind(p.id, u.id).first()) {
    throw forbidden('You cannot review a game you work on.');
  }
  if (p.price_cents > 0) {
    if (
      !(await c.env.DB.prepare(
        "SELECT 1 FROM purchases WHERE project_id = ? AND user_id = ? AND status IN ('paid', 'refunded', 'dispute_won', 'won_duplicate') LIMIT 1",
      )
        .bind(p.id, u.id)
        .first())
    ) {
      throw new AppError(403, 'Buy this game before reviewing it.', 'reviews_purchase_required');
    }
    if (
      !(await c.env.DB.prepare(
        "SELECT 1 FROM plays WHERE project_id = ? AND user_id = ? AND env = 'live' AND counted = 1 LIMIT 1",
      )
        .bind(p.id, u.id)
        .first())
    ) {
      throw forbidden(`Play the game for at least ${s.play_min_seconds} seconds before reviewing it.`);
    }
  } else if (
    s.review_requires_play &&
    !(await c.env.DB.prepare(
      "SELECT 1 FROM plays WHERE project_id = ? AND user_id = ? AND env = 'live' AND counted = 1 LIMIT 1",
    )
      .bind(p.id, u.id)
      .first())
  ) {
    throw forbidden(`Play the game for at least ${s.play_min_seconds} seconds before reviewing it.`);
  }
  if (!(await trustedVoter(c.env.DB, u.id))) throw forbidden(VOTER_WAIT);
  await rateLimit(c.env, 'review:' + u.id, 30, 3600);
  const problem = writingProblem(text, { adult: ((p as any).age || 0) >= 18 });
  if (problem) throw bad(problem);
  const t = now();
  const old = 'SELECT rating, hidden FROM reviews WHERE project_id = ?1 AND user_id = ?2';
  await c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE projects SET rating_sum = rating_sum + COALESCE((SELECT CASE WHEN hidden THEN 0 ELSE ?3 - rating END FROM reviews WHERE project_id = ?1 AND user_id = ?2), ?3),
        rating_count = rating_count + CASE WHEN EXISTS (${old}) THEN 0 ELSE 1 END WHERE id = ?1`,
    ).bind(p.id, u.id, rating),
    c.env.DB.prepare(
      'INSERT INTO reviews (project_id, user_id, rating, body, created_at, updated_at, ref) VALUES (?, ?, ?, ?, ?, ?, lower(hex(randomblob(8)))) ON CONFLICT(project_id, user_id) DO UPDATE SET ref = COALESCE(reviews.ref, excluded.ref), rating = excluded.rating, body = excluded.body, updated_at = excluded.updated_at',
    ).bind(p.id, u.id, rating, text, t, t),
  ]);
  return c.json({ ok: true });
});

// ----- play + watch tickets + progress -----------------------------------------------------------
api.post('/games/:slug/watch-ticket', async (c) => {
  const u = requireUser(c);
  const p = await liveGame(c, c.req.param('slug'));
  if (!p.live_version || (p.status !== 'live' && !(await ownersOnly(c.env, p, u)))) {
    throw new AppError(409, 'This game is offline.', 'offline');
  }
  await rateLimit(c.env, 'watchticket:' + u.id, 60, 600);
  const b = await c.req.json<{ friend_id?: string; room?: string }>().catch(() => ({} as { friend_id?: string; room?: string }));
  const minted = await authorizeAndMintWatchTicket(c.env, u, p, { friendId: b.friend_id, room: b.room });
  return c.json({ ok: true, ...minted });
});

api.post('/games/:slug/play', async (c) => {
  const p = await liveGame(c, c.req.param('slug'));
  if (!p.live_version || (p.status !== 'live' && !(await ownersOnly(c.env, p, c.get('user'))))) {
    throw new AppError(409, 'This game is offline.', 'offline');
  }
  const body = await c.req.json<{ confirm_mature?: boolean; launch_key?: string }>().catch(
    () => ({} as { confirm_mature?: boolean; launch_key?: string }),
  );
  const adult = (await liveMature(c.env, p)).length > 0;
  // An adults-only game is never played as a guest: the platform needs an account to stand behind the 18+ confirmation.
  if (adult && !c.get('user')) throw new AppError(401, 'Sign in to play this game: it is for adults only.', 'unauthenticated');
  if (adult) {
    if (body.confirm_mature !== true) {
      throw new AppError(428, 'This game is for adults only. Confirm that you are 18 or older and want to see its content.', 'mature_confirm');
    }
  }
  if (!c.get('user')) {
    const s = await getSettings(c.env);
    if (s.require_login_to_play) throw new AppError(401, 'Sign in to play.', 'unauthenticated');
    if (p.price_cents > 0) throw new AppError(401, 'Sign in to buy or try this game.', 'unauthenticated');
    const g = await guestIdentity(c.env, c.req.raw);
    // a new guest id costs nothing to make, so one network makes only so many: an hour's burst and a day's total
    // (many people can share one address, so a visitor past it is asked to sign in rather than refused outright)
    if (g.cookie) {
      const net = clientNet(c.req.raw);
      if (!(await underLimit(c.env, 'guestnew:' + net, GUEST_NEW_PER_HOUR, 3600)) || !(await underLimit(c.env, 'guestnewday:' + net, GUEST_NEW_PER_DAY, 86400))) {
        throw new AppError(401, 'Sign in to play: too many new guests have started from this network today.', 'unauthenticated');
      }
    }
    else await rateLimit(c.env, 'guestplay:' + g.id, 240, 3600);
    if (g.cookie) c.header('set-cookie', g.cookie, { append: true });
    const counted = !g.cookie || (await underLimit(c.env, `guestcount:${clientNet(c.req.raw)}:${p.id}`, GUEST_COUNTED_PER_DAY, 86400));
    return c.json(
      await startPlay(
        c,
        p,
        'live',
        p.live_version,
        { id: g.id, name: g.name, role: 'player' } as unknown as User,
        undefined,
        GUEST_SESSION_S,
        counted ? undefined : 'guest_extra',
      ),
    );
  }
  const u = requireUser(c);
  await rateLimit(c.env, 'play:' + u.id, 240, 3600);
  if (p.price_cents > 0 && u.id !== p.owner_id && u.role !== 'admin' && !(await owns(c.env, u.id, p.id))) {
    const login = await loginIdOf(c.req.raw);
    const ua = (c.req.header('user-agent') || '').slice(0, 200) || null;
    const tr = await beginTrial(c.env, p, await getSettings(c.env), u.id, {
      launchKey: body.launch_key,
      version: p.live_version,
      loginId: login,
      ua,
    });
    return c.json(
      await startPlay(
        c,
        p,
        'live',
        p.live_version,
        u,
        tr.remaining_seconds,
        PLAY_SESSION_S,
        undefined,
        tr.play_id ? { playId: tr.play_id, startedAt: tr.started_at, trialUntil: tr.trial_until } : undefined,
      ),
    );
  }
  const started = await startPlay(c, p, 'live', p.live_version, u);
  if (p.price_cents > 0 && u.id !== p.owner_id && u.role !== 'admin' && (await revokeIfUnowned(c.env, u.id, p.id, started.session))) {
    throw new AppError(402, 'Buy this game to play it.', 'purchase_required');
  }
  const streak = await recordDailyPlay(c.env.DB, p.id, u.id).catch(() => null);
  return c.json({ ...started, ...(streak ? { daily_streak: streak.streak } : {}) });
});

api.post('/plays/:sid/seen', async (c) => {
  const s = await getSettings(c.env);
  const sid = c.req.param('sid');
  const b = await c.req.json<{ visible_ms?: number; final?: boolean }>().catch(() => ({} as { visible_ms?: number; final?: boolean }));
  const final = b.final === true;
  if (s.play_clock_do && c.env.PLAY_CLOCK) {
    const ticketed = await readClockTicket(c.env.SESSION_SECRET, c.req.header(CLOCK_HEADER), sid, await loginIdOf(c.req.raw));
    const player =
      ticketed && (!isGuestId(ticketed) || ticketed === (await guestCookieId(c.env, c.req.raw)))
        ? ticketed
        : (c.get('user') ?? (await userFromRequest(c.env, c.req.raw)))?.id || (await existingGuestId(c.env, c.req.raw));
    if (!player) throw new AppError(401, 'Sign in first.', 'unauthenticated');
    const r = await playClock(c.env, player).checkIn(sid, player, b.visible_ms, now(), s.play_min_seconds, final);
    if (r.ok || r.reason !== 'unknown') return c.json(JSON.parse(JSON.stringify(r)));
    return c.json(await checkIn(c.env, s, sid, player, b.visible_ms, now(), final));
  }
  const u = c.get('user');
  const player = u?.id || (await existingGuestId(c.env, c.req.raw));
  if (!player) throw new AppError(401, 'Sign in first.', 'unauthenticated');
  return c.json(await checkIn(c.env, s, sid, player, b.visible_ms, now(), final));
});

api.get('/games/:slug/progress', async (c) => {
  const u = requireUser(c);
  const p = await liveGame(c, c.req.param('slug'));
  return c.json(await playerSummary(c.env.DB, scopeOf(p.id, 'live'), u.id));
});

api.delete('/games/:slug/progress', async (c) => {
  const u = requireUser(c);
  const p = await liveGame(c, c.req.param('slug'));
  await rateLimit(c.env, 'reset:' + u.id, 20, 3600);
  return c.json(await resetPlayer(c.env.DB, scopeOf(p.id, 'live'), u.id));
});

const devlogErr = (e: unknown): never => {
  if (e instanceof DevlogError) throw new AppError((e as any).status, e.message, (e as any).code);
  throw e;
};
api.get('/games/:slug/devlogs', async (c) => {
  const p = await pageGame(c, c.req.param('slug'));
  return c.json(await listDevlogs(c.env.DB, p.id, { before: c.req.query('before') || null, limit: Number(c.req.query('limit')) || undefined }));
});

api.get('/games/:slug/achievements', async (c) => {
  const p = await liveGame(c, c.req.param('slug'));
  const u = c.get('user');
  const db = c.env.DB;
  const scope = scopeOf(p.id, 'live');
  c.header('cache-control', 'private, no-store');
  const [defs, mine, rarity] = await Promise.all([
    declaredFor(db, p.id, 'live'),
    u ? unlocksOf(db, scope, u.id) : {},
    rarityOf(db, scope),
  ]);
  return c.json(viewOf(defs, mine, rarity, c.req.query('lang') || pageLang(c.req.raw)));
});

api.post('/games/:slug/report', async (c) => {
  const u = requireUser(c);
  const p = await liveGame(c, c.req.param('slug'));
  const b = await c.req.json<{ reason?: string; detail?: string }>().catch(() => ({} as { reason?: string; detail?: string }));
  const reason = String(b.reason || '');
  if (!(REPORT_REASONS as readonly string[]).includes(reason)) throw bad(`reason must be one of: ${REPORT_REASONS.join(', ')}.`);
  if (u.id === p.owner_id) throw forbidden('You cannot report your own game.');
  if (!(await c.env.DB.prepare("SELECT 1 FROM plays WHERE project_id = ? AND user_id = ? AND env = 'live' LIMIT 1").bind(p.id, u.id).first())) {
    throw forbidden('Play the game before reporting it. If it does not start at all, open it once and then report it as broken.');
  }
  await rateLimit(c.env, 'report:' + u.id, 10, 86400);
  const detail = String(b.detail || '').replace(/\s+/g, ' ').trim().slice(0, 1000);
  await logEvent(c.env, p.id, 'player_report', detail ? `${reason}: ${detail}` : reason, p.live_version, 'user:' + u.id);
  await fileReport(c.env, await getSettings(c.env), p, u.id, reason as ReportReason, detail);
  const work = triageGameReport(c.env, p.id, u.id).catch(() => {});
  try {
    c.executionCtx.waitUntil(work);
  } catch {
    await work;
  }
  return c.json({ ok: true });
});

api.get('/challenges', async (c) => {
  const u = c.get('user') as User | undefined;
  const origin = c.get('origin');
  const v = (await challengesView(c.env.DB, u?.id)) as any;
  const live = (g: any) => g && g.status === 'live' && !g.hidden_at;
  return c.json({
    daily: v.daily && live(v.daily.game) ? { ...v.daily, game: card(origin, v.daily.game) } : null,
    weekly: v.weekly && live(v.weekly.game) ? { ...v.weekly, game: card(origin, v.weekly.game) } : null,
    streak: v.streak,
  });
});

// ----- player library, continue, recommendations, wishlist --------------------------------------
api.get('/me/for-you', async (c) => {
  const u = requireUser(c);
  const origin = c.get('origin');
  const picks = (await forYou(c.env.DB, u.id, Math.min(24, Number(c.req.query('limit')) || 12))) as {
    id: string;
    score: number;
    reason: { kind: string; game?: string; tag?: string };
  }[];
  if (!picks.length) return c.json({ games: [] });
  const ids = [...new Set([...picks.map((x) => x.id), ...picks.map((x) => x.reason.game).filter(Boolean) as string[]])];
  const rows = (
    await c.env.DB.prepare(
      `SELECT p.*, u.name AS author FROM projects p JOIN users u ON u.id = p.owner_id WHERE p.id IN (${ids.map(() => '?').join(',')})`,
    )
      .bind(...ids)
      .all<Record<string, any>>()
  ).results;
  const by = new Map(rows.map((r) => [r.id, r]));
  c.header('cache-control', 'private, max-age=60');
  return c.json({
    games: picks
      .filter((x) => by.has(x.id))
      .map((x) => {
        const src = x.reason.game ? by.get(x.reason.game) : null;
        return {
          ...card(origin, by.get(x.id)!),
          reason: {
            kind: x.reason.kind,
            ...(x.reason.tag ? { tag: x.reason.tag } : {}),
            ...(src
              ? { game: { slug: src.slug, title: src.title, ...listingLangs(src, ['title'], (k) => media(origin, k)) } }
              : {}),
          },
        };
      }),
  });
});

api.post('/me/for-you/:slug/dismiss', async (c) => {
  const u = requireUser(c);
  const p = await c.env.DB.prepare('SELECT id FROM projects WHERE slug = ?').bind(c.req.param('slug')).first<{ id: string }>();
  if (!p) throw notFound('That game is not available.');
  return c.json(await dismiss(c.env.DB, u.id, p.id));
});

const wishErr = (e: unknown): never => {
  if (e instanceof WishError) throw new AppError((e as any).status, e.message, (e as any).code);
  throw e;
};
api.post('/games/:slug/wishlist', async (c) => {
  const u = requireUser(c);
  const p = await pageGame(c, c.req.param('slug'));
  await rateLimit(c.env, 'wish:' + u.id, 120, 3600);
  return c.json({ ok: true, ...(await addWish(c.env.DB, u.id, p).catch(wishErr)) });
});
api.delete('/games/:slug/wishlist', async (c) => {
  const u = requireUser(c);
  const p = await c.env.DB.prepare('SELECT id FROM projects WHERE slug = ?').bind(c.req.param('slug')).first<{ id: string }>();
  if (!p) throw notFound('That game is not available.');
  return c.json({ ok: true, ...(await removeWish(c.env.DB, u.id, p.id)) });
});
api.get('/me/wishlist', async (c) => {
  const u = requireUser(c);
  const origin = c.get('origin');
  const rows = (await wishlistOf(c.env.DB, u.id)) as Record<string, any>[];
  return c.json({
    games: rows.map((r) => ({
      ...card(origin, r),
      wished_at: r.wished_at,
      coming_soon: isComingSoon(r) ? { release_note: r.release_note || null } : null,
    })),
  });
});
api.get('/coming-soon', (c) => edgeCached(c, 60, async () => {
  const origin = c.get('origin');
  const rows = (await comingSoonGames(c.env.DB, Math.min(48, Number(c.req.query('limit')) || 12))) as Record<string, any>[];
  return c.json({
    games: rows.map((r) => ({
      ...card(origin, r),
      coming_soon: { release_note: r.release_note || null, wishlists: r.wishes },
    })),
  });
}));

async function continueCards(c: Ctx, userId: string, limit: number, offset = 0, q = '') {
  const { list, more, total } = await continueList(c.env.DB, userId, { limit, offset, q });
  if (!list.length) return { games: [], more: false, total: total || 0 };
  const ids = list.map((x: { game_id: string }) => x.game_id);
  const origin = c.get('origin');
  const rows = await c.env.DB.prepare(
    `SELECT p.*, u.name AS author FROM projects p JOIN users u ON u.id = p.owner_id WHERE p.id IN (${ids.map(() => '?').join(',')})`,
  )
    .bind(...ids)
    .all<Record<string, any>>();
  const byId = new Map(rows.results.map((r) => [r.id, r]));
  const games = list
    .filter((x: { game_id: string }) => byId.has(x.game_id))
    .map(({ game_id, ...x }: Record<string, any>) => ({ ...card(origin, byId.get(game_id)!), progress: x }));
  return { games, more, total: total ?? games.length };
}

api.get('/me/continue', async (c) => {
  const u = requireUser(c);
  c.header('cache-control', 'private, no-store');
  const pg = parsePage((k) => c.req.query(k), 12, 60);
  const q = (c.req.query('q') || '').trim().slice(0, 80);
  const res = await continueCards(c, u.id, pg.limit, pg.offset, q);
  return c.json({ ...res, ...pageMeta(res.total, pg.page, pg.per_page) });
});
api.delete('/me/continue/:slug', async (c) => {
  const u = requireUser(c);
  const p = await c.env.DB.prepare('SELECT id FROM projects WHERE slug = ?').bind(c.req.param('slug')).first<{ id: string }>();
  if (!p) throw notFound('No such game.');
  return c.json(await hideContinue(c.env.DB, scopeOf(p.id, 'live'), u.id, now()));
});

const libraryErr = (e: unknown): never => {
  if (e instanceof LibraryError) throw new AppError((e as any).status, e.message, (e as any).code);
  throw e;
};
async function libraryCards(c: Ctx, userId: string, offset: number, filter: string, limit = 24, q = '') {
  const { list, more, total } = await libraryList(c.env.DB, userId, { limit, offset, filter, q });
  if (!list.length) return { games: [], more: false, total: total || 0 };
  const ids = list.map((x: { game_id: string }) => x.game_id);
  const origin = c.get('origin');
  const rows = await c.env.DB.prepare(
    `SELECT p.*, u.name AS author FROM projects p JOIN users u ON u.id = p.owner_id WHERE p.id IN (${ids.map(() => '?').join(',')})`,
  )
    .bind(...ids)
    .all<Record<string, any>>();
  const byId = new Map(rows.results.map((r) => [r.id, r]));
  return {
    games: list
      .filter((x: { game_id: string }) => byId.has(x.game_id))
      .map(({ game_id, ...x }: Record<string, any>) => ({ ...card(origin, byId.get(game_id)!), library: x })),
    more,
    total,
  };
}

api.get('/me/library', async (c) => {
  const u = requireUser(c);
  const pg = parsePage((k) => c.req.query(k), 24, 60);
  c.header('cache-control', 'private, no-store');
  const first = pg.offset === 0;
  const [played, owned, counts] = await Promise.all([
    continueCards(c, u.id, pg.limit, pg.offset),
    first ? libraryCards(c, u.id, 0, 'all', 24) : null,
    first ? libraryCounts(c.env.DB, u.id) : null,
  ]);
  return c.json({
    ...played,
    ...pageMeta(played.total, pg.page, pg.per_page),
    owned: owned && counts ? { ...owned, ...pageMeta(counts.all, 1, 24) } : owned,
    counts,
  });
});

api.get('/me/library/games', async (c) => {
  const u = requireUser(c);
  const filter = String(c.req.query('filter') || 'all');
  const q = (c.req.query('q') || '').trim().slice(0, 80);
  const pg = parsePage((k) => c.req.query(k), 24, 60);
  c.header('cache-control', 'private, no-store');
  const [res, counts] = await Promise.all([libraryCards(c, u.id, pg.offset, filter, pg.limit, q), libraryCounts(c.env.DB, u.id)]);
  const total = q ? res.total : filter === 'bought' ? counts.bought : filter === 'added' ? counts.added : counts.all;
  return c.json({ ...res, ...pageMeta(total, pg.page, pg.per_page), counts });
});

api.post('/me/library/:slug', async (c) => {
  const u = requireUser(c);
  const p = await c.env.DB.prepare('SELECT id, status, price_cents FROM projects WHERE slug = ?')
    .bind(c.req.param('slug'))
    .first<{ id: string; status: string; price_cents: number }>();
  await rateLimit(c.env, 'library:' + u.id, 120, 3600);
  return c.json(await addToLibrary(c.env.DB, u.id, p, now()).catch(libraryErr));
});

api.delete('/me/library/:slug', async (c) => {
  const u = requireUser(c);
  const p = await c.env.DB.prepare('SELECT id FROM projects WHERE slug = ?').bind(c.req.param('slug')).first<{ id: string }>();
  if (!p) throw notFound('No such game.');
  return c.json(await removeFromLibrary(c.env.DB, u.id, p.id));
});

// ----- bundles, coupons, playtests, creator store ------------------------------------------------
const bundleErr = (e: unknown): never => {
  if (e instanceof BundleError) throw new AppError((e as any).status, e.message, (e as any).code);
  throw e;
};
const bundlePrice = (p: any, pct: number | null, floor = 0) => {
  const sale = saleOf(p);
  return atPaidFloor(
    pct ? discounted(p.price_cents, pct, sale ? sale.price_cents : null) : sale ? sale.price_cents : p.price_cents,
    p.price_cents,
    floor,
  );
};
async function bundleSettled(env: Env) {
  return now() - Math.max(0, (await getSettings(env)).refund_window_hours) * 3600_000;
}
async function bundleOffer(db: D1Database, p: any, uid: string, settledBefore = Infinity, floor = 0) {
  const d = await bundleDiscount(db, p.id, uid, settledBefore);
  if (!d) return null;
  const price_cents = bundlePrice(p, d.percent_off, floor);
  const now_cents = bundlePrice(p, null, floor);
  return price_cents < now_cents ? { ...d, price_cents } : null;
}

api.get('/bundles/:slug', async (c) => {
  c.header('cache-control', 'private, no-store');
  const floor = (await getSettings(c.env)).min_paid_price_cents;
  const u = c.get('user');
  const v = await bundleView(
    c.env.DB,
    c.req.param('slug'),
    u?.id || null,
    (p: any, pct: number | null) => bundlePrice(p, pct, floor),
    await bundleSettled(c.env),
  ).catch(bundleErr);
  return c.json({ ...v, games: v.games.map((x: any) => ({ ...x, game: card(c.get('origin'), x.game) })) });
});
api.get('/console/bundles', async (c) => {
  const u = requireUser(c);
  c.header('cache-control', 'private, no-store');
  return c.json({ limits: BUNDLE_LIMITS, bundles: await myBundles(c.env.DB, u.id), games: await bundleable(c.env.DB, u.id) });
});
api.post('/console/bundles', async (c) => {
  const u = requireUser(c);
  await requireMonetizationLicense(c.env, u.id, 'A valid creator license is required to create or edit bundles.');
  await rateLimit(c.env, 'bundle:' + u.id, 30, 3600);
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  return c.json({ ok: true, ...(await createBundle(c.env.DB, u.id, b).catch(bundleErr)) });
});
api.put('/console/bundles/:id', async (c) => {
  const u = requireUser(c);
  await requireMonetizationLicense(c.env, u.id, 'A valid creator license is required to create or edit bundles.');
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  return c.json(await updateBundle(c.env.DB, u.id, c.req.param('id'), b).catch(bundleErr));
});
api.delete('/console/bundles/:id', async (c) => {
  const u = requireUser(c);
  return c.json(await removeBundle(c.env.DB, u.id, c.req.param('id')).catch(bundleErr));
});

const couponErr = (e: unknown): never => {
  if (e instanceof CouponError) throw new AppError((e as any).status, e.message, (e as any).code);
  throw e;
};
api.get('/console/projects/:id/coupons', async (c) => {
  const u = requireUser(c);
  const { p } = await accessProject(c.env, u, c.req.param('id'), 'pricing_read');
  c.header('cache-control', 'private, no-store');
  return c.json({ price_cents: p.price_cents, limits: COUPON_LIMITS, ...(await listCoupons(c.env.DB, p.id)) });
});
api.post('/console/projects/:id/coupons', async (c) => {
  const u = requireUser(c);
  const { p } = await accessProject(c.env, u, c.req.param('id'), 'pricing');
  await requireMonetizationLicense(c.env, p.owner_id, 'A valid creator license is required to create discount codes or keys.');
  await rateLimit(c.env, 'coupon:' + u.id, 60, 3600);
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  if (b.kind === 'keys') {
    const r = await createKeys(c.env.DB, p, b).catch(couponErr);
    await logEvent(c.env, p.id, 'coupon', `${r.codes.length} keys made${r.note ? `: ${r.note}` : ''}`, null, 'console');
    return c.json({ ok: true, ...r });
  }
  const row = await createDiscount(c.env.DB, p, b).catch(couponErr);
  await logEvent(c.env, p.id, 'coupon', `Discount code ${row.code}: ${row.percent_off}% off, ${row.max_uses} uses`, null, 'console');
  return c.json({ ok: true, coupon: row });
});
api.post('/console/projects/:id/coupons/off', async (c) => {
  const u = requireUser(c);
  const { p } = await accessProject(c.env, u, c.req.param('id'), 'pricing');
  const b = await c.req.json<{ id?: string; batch?: string }>().catch(() => ({} as { id?: string; batch?: string }));
  return c.json(await disableCoupon(c.env.DB, p.id, b).catch(couponErr));
});
api.get('/console/projects/:id/coupons/keys/:batch', async (c) => {
  const u = requireUser(c);
  const { p } = await accessProject(c.env, u, c.req.param('id'), 'pricing');
  c.header('cache-control', 'private, no-store');
  return c.json({ keys: await batchKeys(c.env.DB, p.id, c.req.param('batch')) });
});
api.get('/games/:slug/coupon', async (c) => {
  const u = requireUser(c);
  const p = await liveGame(c, c.req.param('slug'));
  await rateLimit(c.env, 'couponpeek:' + u.id, 30, 600);
  const cp = await checkDiscount(c.env.DB, c.req.query('code'), p, u.id, now(), false, { secret: c.env.SESSION_SECRET }).catch(couponErr);
  const sale = saleOf(p);
  return c.json({
    code: cp.code,
    percent_off: cp.percent_off,
    regular_cents: p.price_cents,
    price_cents: atPaidFloor(
      discounted(p.price_cents, cp.percent_off, sale ? sale.price_cents : null),
      p.price_cents,
      (await getSettings(c.env)).min_paid_price_cents,
    ),
  });
});
api.post('/redeem', async (c) => {
  const u = requireUser(c);
  await rateLimit(c.env, 'redeem:' + u.id, 20, 3600);
  const b = await c.req.json<{ key?: string }>().catch(() => ({} as { key?: string }));
  const r = await redeemKey(c.env.DB, b.key, u.id, now(), { secret: c.env.SESSION_SECRET }).catch(couponErr);
  await logEvent(c.env, r.project_id, 'coupon', 'A key was redeemed', null, 'player');
  return c.json({ ok: true, slug: r.slug, title: r.title });
});

const playtestErr = (e: unknown): never => {
  if (e instanceof PlaytestError) {
    const code = (e as any).code === 'already_open' ? 'playtest_open_exists' : (e as any).code;
    throw new AppError((e as any).status, e.message, code);
  }
  if (/UNIQUE.*playtests_one_open|playtests_one_open/i.test(String((e as Error)?.message || ''))) {
    throw new AppError(409, 'This game already has an open playtest. Close it first.', 'playtest_open_exists');
  }
  throw e;
};
const inviteLink = (c: Ctx, code: string) => `${c.get('origin')}/playtest/${code}`;
api.get('/console/projects/:id/playtests', async (c) => {
  const u = requireUser(c);
  const { p } = await accessProject(c.env, u, c.req.param('id'), 'store_read');
  const v = p.preview_version
    ? await c.env.DB.prepare('SELECT status FROM versions WHERE project_id = ? AND n = ?').bind(p.id, p.preview_version).first<{ status: string }>()
    : null;
  const list = (await listPlaytests(c.env.DB, p.id)) as any[];
  return c.json({
    preview_version: p.preview_version || null,
    preview_ready: v?.status === 'verified',
    limits: PLAYTEST_LIMITS,
    playtests: list.map((x) => ({ ...x, link: inviteLink(c, x.code) })),
  });
});
api.post('/console/projects/:id/playtests', async (c) => {
  const u = requireUser(c);
  const { p } = await accessProject(c.env, u, c.req.param('id'), 'playtest');
  await rateLimit(c.env, 'playtest:' + u.id, 20, 3600);
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const row = await openPlaytest(c.env.DB, p, b).catch(playtestErr);
  await logEvent(c.env, p.id, 'playtest', `Playtest opened: ${row.title} (preview v${row.version})`, null, 'console');
  return c.json({ ok: true, id: row.id, code: row.code, link: inviteLink(c, row.code), closes_at: row.closes_at });
});
api.post('/console/projects/:id/playtests/:pt/close', async (c) => {
  const u = requireUser(c);
  const { p } = await accessProject(c.env, u, c.req.param('id'), 'playtest');
  return c.json(await closePlaytest(c.env.DB, p.id, c.req.param('pt')).catch(playtestErr));
});
api.get('/console/projects/:id/playtests/:pt', async (c) => {
  const u = requireUser(c);
  const { p } = await accessProject(c.env, u, c.req.param('id'), 'store_read');
  await closeExpired(c.env.DB, p.id);
  const pt = await c.env.DB.prepare('SELECT * FROM playtests WHERE id = ? AND project_id = ?').bind(c.req.param('pt'), p.id).first<any>();
  if (!pt) throw new AppError(404, 'No such playtest.', 'not_found');
  return c.json({ ...(await results(c.env.DB, pt)), link: inviteLink(c, pt.code) });
});
async function playtestOf(c: Ctx) {
  const pt = (await byCode(c.env.DB, c.req.param('code'))) as any;
  if (!pt) throw new AppError(404, 'This playtest link does not work. Ask the creator for a new one.', 'not_found');
  return pt;
}
api.get('/playtests/:code', async (c) => {
  const pt = await playtestOf(c);
  const u = c.get('user') as User | undefined;
  const view = (await inviteView(c.env.DB, pt, u?.id)) as any;
  const v = pt.preview_version ? await getVersion(c.env, pt.project_id, pt.preview_version) : null;
  const vm = v
    ? await ensureVersionMeta(c.env, v, { persist: false }).then(({ meta }) => ({ age: meta.rating?.age ?? null, mature: matureOf(meta.meta.content).categories }), () => null)
    : null;
  const rawMature: string[] = vm?.mature?.length ? vm.mature : Array.isArray(view?.game?.mature) ? view.game.mature : matureList(pt);
  const age: number | null = vm?.age ?? view?.game?.age ?? pt.age ?? null;
  const mature = rawMature.length ? rawMature : (age ?? 0) >= 18 ? ['other'] : [];
  return c.json({ ...view, game: { ...view.game, age, mature }, cover: media(c.get('origin'), pt.cover_key) });
});
api.post('/playtests/:code/join', async (c) => {
  const u = requireUser(c);
  const pt = await playtestOf(c);
  return c.json({ ok: true, ...(await join(c.env.DB, pt, u.id).catch(playtestErr)) });
});
api.post('/playtests/:code/play', async (c) => {
  const u = requireUser(c);
  const pt = await playtestOf(c);
  await rateLimit(c.env, 'play:' + u.id, 240, 3600);
  if (!(await canPlay(c.env.DB, pt, u.id))) throw new AppError(403, 'Join the playtest first. It may also have closed.', 'not_joined');
  const p = await getProject(c.env, pt.project_id);
  if (!p || !p.preview_version) throw new AppError(409, 'The creator has no preview deployed right now.', 'no_preview');
  const body = await c.req.json<{ confirm_mature?: boolean; confirm_adult?: boolean }>().catch(
    () => ({} as { confirm_mature?: boolean; confirm_adult?: boolean }),
  );
  await ensurePreview(c.env, c.get('origin'), p);
  const v = await getVersion(c.env, p.id, p.preview_version);
  const vm = v
    ? await ensureVersionMeta(c.env, v).then(
        ({ compat, controls, meta }) => ({
          orientation: compat.requirements?.orientation ?? 'any',
          controls,
          age: meta.rating?.age ?? null,
          mature: matureOf(meta.meta.content).categories,
        }),
        () => ({ orientation: 'any', controls: null, age: null, mature: [] as string[] }),
      )
    : { orientation: 'any', controls: null, age: null, mature: [] as string[] };
  const isAdult =
    vm.mature.length > 0 ||
    (vm.age ?? 0) >= 18 ||
    ((p as any).age ?? 0) >= 18 ||
    matureList(p).length > 0 ||
    (Array.isArray(pt.mature) && pt.mature.length > 0) ||
    (pt.age ?? 0) >= 18;
  if (isAdult && body.confirm_mature !== true && body.confirm_adult !== true) {
    throw new AppError(428, 'This game is for adults only. Confirm that you are 18 or older and want to see its content.', 'mature_confirm');
  }
  return c.json({ ...(await startPlay(c, p, 'preview', p.preview_version, u)), orientation: vm.orientation, controls: vm.controls });
});
api.put('/playtests/:code/answers', async (c) => {
  const u = requireUser(c);
  const pt = await playtestOf(c);
  const b = await c.req.json<{ fun?: number; answers?: string[] }>().catch(() => ({}));
  return c.json(await answer(c.env.DB, pt, u.id, b).catch(playtestErr));
});

// ----- Creator Store -----------------------------------------------------------------------------
api.get('/creator-store', async (c) => {
  c.header('cache-control', 'private, no-store');
  const pg = parsePage((k) => c.req.query(k), 24, 100);
  return c.json(
    await storeList(c.env, c.get('reqOrigin') || c.get('origin'), c.get('user'), {
      query: c.req.query('q'),
      price: c.req.query('price'),
      sort: c.req.query('sort'),
      limit: pg.limit,
      offset: pg.offset,
    }),
  );
});
api.get('/creator-store/:slug', async (c) => {
  c.header('cache-control', 'private, no-store');
  const lang = c.req.query('lang') || pageLang(c.req.raw);
  const count = c.req.query('count') !== '0';
  return c.json(await storeItem(c.env, c.get('reqOrigin') || c.get('origin'), c.get('user'), c.req.param('slug'), count, lang));
});
api.post('/creator-store/:slug/copied', async (c) => {
  const u = c.get('user');
  return c.json(await skillCopied(c.env, u, c.req.param('slug'), u?.id || 'net:' + clientNet(c.req.raw)));
});
api.post('/creator-store/:slug/buy', async (c) => {
  const u = requireUser(c);
  const s = await getSettings(c.env);
  const p = await getProject(c.env, c.req.param('slug'));
  if (!p || p.status !== 'live' || !p.open_implementation) throw notFound('That build skill is not in the Creator Store.');
  if (!(p.skill_price_cents > 0)) throw bad('This build skill is free.');
  if (!s.paid_skills_enabled) throw forbidden('Build skill sales are turned off on this platform.');
  if (u.id === p.owner_id) throw bad("This is your own game's skill.");
  if (await ownsSkill(c.env, u.id, p.id)) throw new AppError(409, 'You already own this build skill.', 'already');
  const live = await liveSkill(c.env, p);
  if (!live || live.generated) throw new AppError(409, 'This build skill is not written yet.', 'not_ready');
  return checkout(
    c,
    u,
    `Build skill: ${p.title}`,
    p.skill_price_cents,
    { kind: 'skill', user_id: u.id, project_id: p.id },
    `/creator-store/${p.slug}`,
    { listPence: p.skill_price_cents, owner: p.owner_id, digitalGoods: true, returnOrigin: c.get('sites')?.creator },
  );
});

// ----- Creator Console: projects, coming soon, shelf, devlogs, bots, analytics, feedback ---------
const comingSoonView = async (c: Ctx, p: Project) => {
  const fresh = (await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(p.id).first<Project>()) || p;
  return {
    coming_soon: isComingSoon(fresh),
    release_note: fresh.release_note || null,
    coming_soon_at: fresh.coming_soon_at || null,
    released: !!fresh.published_at,
    issues: fresh.published_at ? [] : announceIssues(fresh),
    ...(await wishCount(c.env.DB, p.id, now() - 7 * 86400_000)),
    page: `${c.get('origin')}/g/${encodeURIComponent(fresh.slug)}`,
  };
};

api.post('/console/projects/:id/shelf-request', async (c) => {
  const u = requireUser(c);
  const { p } = await accessProject(c.env, u, c.req.param('id'), 'edit_listing');
  await rateLimit(c.env, 'shelfreq:' + u.id, 10, 86400);
  const b = await c.req.json<{ note?: string }>().catch(() => ({} as { note?: string }));
  return c.json(await askShelf(c.env, u, p, b.note, c.get('origin')));
});

api.get('/console/projects/:id/coming-soon', async (c) => {
  const u = requireUser(c);
  const { p } = await accessProject(c.env, u, c.req.param('id'), 'store_read');
  return c.json(await comingSoonView(c, p));
});
api.put('/console/projects/:id/coming-soon', async (c) => {
  const u = requireUser(c);
  const { p } = await accessProject(c.env, u, c.req.param('id'), 'edit_listing');
  const b = await c.req.json<{ on?: boolean; release_note?: string | null }>().catch(
    () => ({} as { on?: boolean; release_note?: string | null }),
  );
  const before = isComingSoon(p);
  if (b.on === true && !p.coming_soon_at && !announceIssues(p).length) await moderateListingBeforeComingSoon(c.env, p);
  await setComingSoon(c.env.DB, p, { on: typeof b.on === 'boolean' ? b.on : undefined, release_note: b.release_note }).catch(wishErr);
  const v = await comingSoonView(c, p);
  if (v.coming_soon !== before) {
    await logEvent(
      c.env,
      p.id,
      v.coming_soon ? 'coming_soon' : 'coming_soon_off',
      v.coming_soon ? `Coming soon page is up${v.release_note ? ` (${v.release_note})` : ''}` : 'Coming soon page taken down',
      null,
      'console',
    );
  }
  return c.json(v);
});

api.post('/console/projects/:id/devlogs', async (c) => {
  const u = requireUser(c);
  const { p } = await accessProject(c.env, u, c.req.param('id'), 'devlog');
  if (p.status !== 'live' && !isComingSoon(p)) {
    throw new AppError(409, 'Publish the game, or put up its coming soon page, first: a post is for its players.', 'not_live');
  }
  await rateLimit(c.env, 'devlog:' + u.id, 20, 3600);
  const b = await c.req.json<{ title?: string; body?: string }>().catch(() => ({} as { title?: string; body?: string }));
  const r = await publishDevlog(c.env, p, u.id, { title: b.title, body: b.body }).catch(devlogErr);
  await logEvent(c.env, p.id, 'devlog', String(b.title || '').slice(0, 120), null, 'console');
  return c.json({ ok: true, ...r });
});
api.patch('/console/projects/:id/devlogs/:did', async (c) => {
  const u = requireUser(c);
  const { p } = await accessProject(c.env, u, c.req.param('id'), 'devlog');
  const b = await c.req.json<{ title?: string; body?: string }>().catch(() => ({} as { title?: string; body?: string }));
  return c.json(await editDevlog(c.env.DB, p.id, c.req.param('did'), b).catch(devlogErr));
});
api.delete('/console/projects/:id/devlogs/:did', async (c) => {
  const u = requireUser(c);
  const { p } = await accessProject(c.env, u, c.req.param('id'), 'devlog');
  return c.json(await deleteDevlog(c.env.DB, p.id, c.req.param('did')).catch(devlogErr));
});

api.get('/console/overview', async (c) => {
  const u = requireUser(c);
  const origin = c.get('reqOrigin') || c.get('origin');
  return c.json(await getConsoleOverviewData(c.env, u, origin, c.req.query('projects') !== '0'));
});

api.get('/console/projects', async (c) => {
  const u = requireUser(c);
  const origin = c.get('reqOrigin') || c.get('origin');
  const pg = parsePage((k) => c.req.query(k), 20, 100);
  const q = (c.req.query('q') || '').trim().slice(0, 80);
  const status = String(c.req.query('status') || 'all');
  const sort = String(c.req.query('sort') || 'updated');
  const where = ['p.owner_id = ?', "p.status != 'removed'"];
  const args: unknown[] = [u.id];
  if (status === 'live' || status === 'draft' || status === 'offline') {
    where.push('p.status = ?');
    args.push(status);
  }
  if (q) {
    const like = '%' + q.replace(/[\\%_]/g, '\\$&') + '%';
    where.push("(p.title LIKE ? ESCAPE '\\' OR p.slug LIKE ? ESCAPE '\\' OR p.tagline LIKE ? ESCAPE '\\')");
    args.push(like, like, like);
  }
  const order =
    sort === 'plays' ? 'p.plays DESC, p.updated_at DESC' : sort === 'title' ? 'LOWER(p.title) ASC, p.updated_at DESC' : 'p.updated_at DESC';
  const w = where.join(' AND ');
  const [rows, tot, counts] = await Promise.all([
    c.env.DB.prepare(`SELECT p.*, ? AS author, ${PREVIEW_COLS} FROM projects p ${PREVIEW_JOIN} WHERE ${w} ORDER BY ${order} LIMIT ? OFFSET ?`)
      .bind(u.name, ...args, pg.limit, pg.offset)
      .all<Record<string, any>>(),
    c.env.DB.prepare(`SELECT COUNT(*) AS n FROM projects p WHERE ${w}`).bind(...args).first<{ n: number }>(),
    c.env.DB.prepare(
      `SELECT COUNT(*) AS all_n,
        COALESCE(SUM(CASE WHEN status = 'live' THEN 1 ELSE 0 END), 0) AS live,
        COALESCE(SUM(CASE WHEN status = 'draft' THEN 1 ELSE 0 END), 0) AS draft,
        COALESCE(SUM(CASE WHEN status = 'offline' THEN 1 ELSE 0 END), 0) AS offline
      FROM projects WHERE owner_id = ? AND status != 'removed'`,
    )
      .bind(u.id)
      .first<{ all_n: number; live: number; draft: number; offline: number }>(),
  ]);
  return c.json({
    projects: rows.results.map((p) => consoleProjectCard(origin, p)),
    counts: { all: counts?.all_n || 0, live: counts?.live || 0, draft: counts?.draft || 0, offline: counts?.offline || 0 },
    ...pageMeta(tot?.n || 0, pg.page, pg.per_page),
  });
});

api.get('/console/projects/:id', async (c) => {
  const u = requireUser(c);
  const { p, access } = await accessProject(c.env, u, c.req.param('id'), 'view');
  const origin = c.get('reqOrigin') || c.get('origin');
  return c.json(await getConsoleProjectDetailData(c.env, u, p, access, origin));
});

api.get('/console/projects/:id/errors', async (c) => {
  const u = requireUser(c);
  const { p, access } = await accessProject(c.env, u, c.req.param('id'), 'view');
  if (!can(access, 'dev_read') && !can(access, 'data_read')) await accessProject(c.env, u, p.id, 'data_read');
  const pg = parsePage((k) => c.req.query(k), 10, 100);
  const envName = c.req.query('env');
  const days = Number(c.req.query('days') || 0);
  const sort = c.req.query('sort') || (envName === 'live' && days > 0 ? 'count' : 'recent');
  const where = ['project_id = ?'];
  const args: unknown[] = [p.id];
  if (envName === 'live' || envName === 'preview') {
    where.push('env = ?');
    args.push(envName);
  }
  if (Number.isFinite(days) && days > 0) {
    where.push('last_at >= ?');
    args.push(now() - Math.min(365, Math.round(days)) * 86400000);
  }
  const w = where.join(' AND ');
  const order = sort === 'count' ? 'count DESC, last_at DESC' : 'last_at DESC, count DESC';
  const [rows, tot] = await Promise.all([
    c.env.DB.prepare(`SELECT version, env, message, count, last_at FROM client_errors WHERE ${w} ORDER BY ${order} LIMIT ? OFFSET ?`)
      .bind(...args, pg.limit, pg.offset)
      .all(),
    c.env.DB.prepare(`SELECT COUNT(*) AS n FROM client_errors WHERE ${w}`).bind(...args).first<{ n: number }>(),
  ]);
  return c.json({ errors: rows.results, ...pageMeta(tot?.n || 0, pg.page, pg.per_page) });
});

api.get('/console/projects/:id/events', async (c) => {
  const u = requireUser(c);
  const { p } = await accessProject(c.env, u, c.req.param('id'), 'dev_read');
  const pg = parsePage((k) => c.req.query(k), 15, 100);
  const [rows, tot] = await Promise.all([
    c.env.DB.prepare('SELECT kind, detail, version, actor, created_at FROM events WHERE project_id = ? ORDER BY id DESC LIMIT ? OFFSET ?')
      .bind(p.id, pg.limit, pg.offset)
      .all(),
    c.env.DB.prepare('SELECT COUNT(*) AS n FROM events WHERE project_id = ?').bind(p.id).first<{ n: number }>(),
  ]);
  return c.json({ events: rows.results, ...pageMeta(tot?.n || 0, pg.page, pg.per_page) });
});

api.get('/console/projects/:id/bots', async (c) => {
  const u = requireUser(c);
  const p = await ownedProject(c.env, u, c.req.param('id'));
  const [options, status] = await Promise.all([botOptions(c.env, p, u), botStatus(c.env, u, p.id)]);
  return c.json({ options, status });
});
api.post('/console/projects/:id/bots', async (c) => {
  const u = requireUser(c);
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  await rateLimit(c.env, 'bots:' + u.id, 30, 3600);
  return c.json(await startBots(c.env, c.get('origin'), u, c.req.param('id'), b));
});
api.post('/console/projects/:id/bots/act', async (c) => {
  const u = requireUser(c);
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  return c.json(await actBots(c.env, u, c.req.param('id'), b));
});
api.post('/console/projects/:id/bots/invite', async (c) => {
  const u = requireUser(c);
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  await rateLimit(c.env, 'botinvite:' + u.id, 120, 600);
  return c.json(await inviteBotFor(c.env, u, c.req.param('id'), b));
});
api.delete('/console/projects/:id/bots', async (c) => {
  const u = requireUser(c);
  return c.json(await stopBots(c.env, u, c.req.param('id')));
});

api.get('/console/projects/:id/analytics', async (c) => {
  const u = requireUser(c);
  const { p } = await accessProject(c.env, u, c.req.param('id'), 'data_read');
  return c.json({
    mine: p.owner_id === u.id,
    project: {
      id: p.id,
      title: p.title,
      slug: p.slug,
      status: p.status,
      live_version: p.live_version,
      cover: media(c.get('reqOrigin') || c.get('origin'), p.cover_key),
    },
    ...(await gameAnalytics(
      c.env,
      p.id,
      Number(c.req.query('days')) || 30,
      c.req.query('funnel') ? String(c.req.query('funnel')).split(',').slice(0, 10) : undefined,
    )),
  });
});
api.get('/console/projects/:id/online', async (c) => {
  const u = requireUser(c);
  const { p } = await accessProject(c.env, u, c.req.param('id'), 'data_read');
  return c.json(await onlineNow(c.env, p.id));
});

const FEEDBACK_BODY_MAX = Math.ceil(FEEDBACK_LIMITS.item_bytes / 3) * 4 + 300_000;
api.get('/console/projects/:id/feedback', async (c) => {
  const u = requireUser(c);
  const p = await feedbackProject(c.env, u, c.req.param('id'));
  const q = (k: string) => c.req.query(k);
  const paged = ['page', 'per_page', 'limit', 'offset'].some((k) => q(k) != null && q(k) !== '');
  const pg = parsePage(q, paged ? 10 : 100, 100);
  const res = await listFeedback(c.env, p, { limit: pg.limit, offset: pg.offset });
  return c.json({ ...res, ...pageMeta(res.total, pg.page, pg.per_page) });
});
api.post('/console/projects/:id/feedback', async (c) => {
  const u = requireUser(c);
  const p = await feedbackProject(c.env, u, c.req.param('id'));
  const raw = await readCapped(c.req.raw, FEEDBACK_BODY_MAX);
  if (!raw) throw new AppError(413, 'The pictures are too large together.', 'too_large');
  const text = new TextDecoder().decode(raw);
  const b = parseJson<Record<string, unknown> | null>(text, null);
  if (!b || typeof b !== 'object') throw bad('Send the feedback as JSON.');
  return c.json(await addFeedback(c.env, u, p, b));
});
api.get('/console/projects/:id/feedback/:fid/image', async (c) => {
  const u = requireUser(c);
  const p = await feedbackProject(c.env, u, c.req.param('id'));
  const n = Math.round(Number(c.req.query('n') || 0));
  return feedbackImage(c.env, p, c.req.param('fid'), Number.isFinite(n) && n > 0 && n <= 10 ? n : 0);
});
api.delete('/console/projects/:id/feedback/:fid', async (c) => {
  const u = requireUser(c);
  const p = await feedbackProject(c.env, u, c.req.param('id'));
  return c.json(await removeFeedback(c.env, p, c.req.param('fid')));
});

api.post('/console/projects/:id/offline', async (c) => {
  const u = requireUser(c);
  const { p } = await accessProject(c.env, u, c.req.param('id'), 'publish');
  if (p.status !== 'live') throw bad('This game is not live.');
  await takeOffline(c.env, p, 'console');
  return c.json({ ok: true });
});

api.post('/console/projects/:id/delete', async (c) => {
  const u = requireUser(c);
  const p = await ownedProject(c.env, u, c.req.param('id'));
  const b = await c.req.json<{ confirm?: string }>().catch(() => ({} as { confirm?: string }));
  if (!b.confirm) throw bad("Type the game's address to confirm.", `Its address is ${p.slug}.`);
  return c.json(await deleteProject(c.env, u, p, b.confirm, 'console'));
});
api.get('/console/projects/:id/delete', async (c) => {
  const u = requireUser(c);
  const p = await ownedProject(c.env, u, c.req.param('id'));
  return c.json(deleteVerdict(await deleteFacts(c.env, p), undefined));
});

api.post('/console/projects/:id/online', async (c) => {
  const u = requireUser(c);
  const { p } = await accessProject(c.env, u, c.req.param('id'), 'publish');
  const s = await getSettings(c.env);
  if (p.status !== 'offline' || !p.live_version) throw bad('Only a game that was taken offline can be put back online.');
  if (p.price_cents > 0 && s.creator_fee_required && !(await currentLicense(c.env, p.owner_id)).active) {
    throw new AppError(403, 'A valid creator license is required to publish a paid game.', 'license_required');
  }
  const v = await getVersion(c.env, p.id, p.live_version);
  if (!v) throw bad('The version that was live no longer exists.');
  const g = await releaseGate(c.env, p, v, { mode: 'restore' });
  await recordGate(c.env, g);
  if (!g.ok) throw gateError(g);
  await enqueue(c.env, { kind: 'publish', pid: p.id, n: p.live_version, origin: c.get('origin'), actor: 'console', mode: 'restore' });
  return c.json({ ok: true });
});

api.patch('/console/projects/:id', async (c) => {
  const u = requireUser(c);
  const { p, access } = await accessProject(c.env, u, c.req.param('id'), 'view');
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, any>));
  const needs: Action[] = [];
  if (['price_cents', 'trial_minutes', 'skill_price_cents', 'sale'].some((k) => b[k] !== undefined)) needs.push('pricing');
  if (b.key_color !== undefined) needs.push('edit_listing');
  if (typeof b.open_implementation === 'boolean') needs.push('open_implementation');
  for (const n of needs) if (!can(access, n)) await accessProject(c.env, u, p.id, n);
  if (b.price_cents !== undefined || b.trial_minutes !== undefined) {
    await updateProjectMeta(c.env, p, { price_cents: b.price_cents, trial_minutes: b.trial_minutes });
  }
  if (b.trial_minutes !== undefined) {
    await logEvent(
      c.env,
      p.id,
      'trial',
      Number(b.trial_minutes) > 0 ? `Free trial set to ${Math.round(Number(b.trial_minutes))} min` : 'Free trial turned off',
      null,
      'console',
    );
  }
  if (b.skill_price_cents !== undefined) await setSkillPrice(c.env, await getSettings(c.env), p, b.skill_price_cents, 'console');
  if (b.sale !== undefined) await applySale(c.env, p, b.sale, 'console');
  if (typeof b.open_implementation === 'boolean') await setOpenImplementation(c.env, p, b.open_implementation, 'console');
  if (b.key_color !== undefined) {
    const hex = b.key_color === null || b.key_color === '' ? null : String(b.key_color).toLowerCase();
    if (hex !== null && !/^#[0-9a-f]{6}$/.test(hex)) throw new AppError(400, 'Pick a colour from the palette.', 'bad_key_color');
    await c.env.DB.prepare('UPDATE projects SET key_color = ? WHERE id = ?').bind(hex, p.id).run();
  }
  return c.json({ ok: true });
});

api.get('/console/projects/:id/implementation', async (c) => {
  const u = requireUser(c);
  const p = await ownedProject(c.env, u, c.req.param('id'));
  if (!p.live_version) return c.json({ card: null });
  return c.json({ card: await implementationCard(c.env, c.get('origin'), u, p.id) });
});

api.get('/console/agents', async (c) => {
  const u = requireUser(c);
  return c.json(await listConsoleAgents(c.env, u.id, (k) => c.req.query(k)));
});

api.delete('/console/agents/:id', async (c) => {
  const u = requireUser(c);
  await c.env.OAUTH_PROVIDER.revokeGrant(c.req.param('id'), u.id);
  await dropGrantLinks(c.env, c.req.param('id'), u.id);   // only this account's links, like the revoke above
  return c.json({ ok: true });
});

export { api as gameRoutes };

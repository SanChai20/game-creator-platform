// The web app's API: accounts, marketplace, play sessions, purchases, the creator console and billing.
import { decideChange, memberPayoutView, ownerChanges, prepareAccountChange, prepareProfileChange } from '../payout-delegation';
import { ownerLedger, projectEntries, projectFigures } from '../project-ledger';
import { prohibitedAddress, prohibitedPlace, requestPlace } from '../regions';
import { disputeFees, stripePayoutFailed, stripePayoutPaid, wiseBalanceUpdate } from '../cash';
import { dropGrantLinks } from '../grant-links';
import { deviceFilter } from '../go-live';
import { consoleDeploy, consoleUploadUrl } from '../console-deploy';
import { actBots, botOptions, botStatus, inviteBotFor, startBots, stopBots } from '../bots';
import { Hono } from 'hono';
import { AppError, bad, forbidden, notFound, type Env, type Project, type User } from '../env';
import { accessFor, accessProject, accessView } from '../collab';
import { can, type Access, type Action } from '../collab-core';
import { takeOffline } from '../takedown';
import { guardCover, moderateListingBeforeComingSoon } from '../originality-check';
import { writingProblem } from '../text-rules.js';
import { isLang } from '../../web/src/i18n/langs';
import { trustedVoter, VOTER_WAIT } from '../voter-trust.js';
import { clearGuestCookie, clientNet, createSessionCookies, ipHash, endPreviousLogin, existingGuestId, guestCookieId, guestIdentity, userById, userFromRequest, isGuestId, loginIdOf, newUserId, rateLimit, setMark, hasMark, underLimit, requireUser, sessionCookies, sessionToken, type AppVariables, type Ctx } from '../auth';
import { CODE_TTL_MS, CONFIRM_WINDOW_MS, canonicalEmailKey, checkCode, confirmWindowFor, cleanName, confirmedUntil, markConfirmed, newSignupLink, normEmail, peekSignupLink, publicDisplayName, safeNext, startCode, takeSignupLink, validEmail } from '../email-auth';
import { ALGS, PASSKEY_CHALLENGE_TTL_MS, passkeyName, verifyAssertion, verifyRegistration, type AssertionJSON, type RegistrationJSON } from '../passkey';
import { sendAuthMail } from '../auth-mail';
import { handoffSite, issueHandoff, redeemHandoff, dropHandoff } from '../handoff';
import { mfaRequiredError, requireConfirmed, requireMfa, requireMfaIfStrong, stepUpByFactor } from '../mfa';
export { requireConfirmed, stepUpByFactor };
import { authFeature } from '../auth-feature';
import { pageLang } from '../consent-text';
import { CHECKOUT_LOCALE, sellerNote } from '../checkout-text';
import { GUEST_SESSION_S, PLAY_SESSION_S } from './rt';
import { gameUrl, playKey, undeployGame } from '../deploy';
import { ensurePreview } from '../cleanup';
import { deleteAccount, deleteBlocker } from '../account';
import { devMailOn, devOutbox, moneyAlertMail, payoutActionMail, testMailbox } from '../mail';
import { retryInbox } from '../stripe-inbox';
import { answerChallenge, beginSetup, checkFactorCode, confirmSetup, countCodeTry, disableTwoFactor, replaceRecoveryCodes, startChallenge, twoFactorOn, twoFactorState } from '../two-factor';
import { applyDispute, journal, earlyFraudWarning, type StripeDispute, freeSkillShared, owns, ownsSkill, partialRefund, recordPaymentFailure, revokeIfUnowned, recordPurchase, refundPurchase, sellerBlock, splitSale, splitSkillSale } from '../earnings';
import { linkAuthorize, linkQuote, linkView } from '../settlement';
import { checkView, creatorCheck, identityReady, refreshCheck, startCheck, webhookSession } from '../identity';
import { payoutRecordHtml } from '../payout-record';
import { recordEvent, taxbanditsMode, webhookValid } from '../taxbandits';
import { authorizePayout, bindRecipient, cancelPayout, cancelUnfunded, confirmReceipt, PRIZE_MIN_PENCE, payoutRequirements, payoutView, requestPayout, setProfile, processWiseEvent, storeWiseEvent } from '../payouts';
import { verifyWiseSignature } from '../wise';
import { CURRENCY, FEE_POLICY, MIN_CHARGE_PENCE, commissionBps, gbp, parsePounds, split } from '../money';
import { autoRefundSmall, gameRefundState, purchaseHistory, recordStripeRefund, refundFailedAlert, requestRefund, settleStripeRefunds, stripePay, syncRefund, syncStripeRefunds, type StripeRefund } from '../refunds';
import { buyerCase, buyerResolve, buyerWrite, caseById, casesOfPurchases, caseView, CASE_FILTERS, creatorCases, creatorRefund, teamRefundRequest, type CaseFilter, creatorWrite, escalate, saveDraft } from '../purchase-help';
import { liveSkill, setSkillPrice, skillCopied, skillCoverage, skillLangCodes, skillSalesOf, storeItem, storeList } from '../skills';
import { enqueue } from '../pipeline';
import { matureOf } from '../../web/src/gamemeta';
import { liveMature, matureList } from '../mature';
import { missingToPublish, normalizeStoredTags, tagGroup } from '../../web/src/tags';
import { hasDesignedCover, listingCoverage, listingLangs, missingBaseListing } from '../listing';
import { OPERATOR, DEFAULT_BRAND } from '../../web/src/operator';
import { activeJamPass, currentChecks, gateError, gateView, recordGate, releaseGate, storedGate } from '../release-gate';
import { PRICE_NOW_SQL, applySale, atPaidFloor, checkoutExpiry, saleOf, saleView } from '../sales';
import { exportZip, planExport } from '../youtube-export';
import { checkCover, COVER, imageSize } from '../cover-spec.js';
import { MOTION, removeCoverVideo, reviewPassOk, storeCoverVideo } from '../cover-motion';
import { ensureCompat, ensureVersionMeta, getProject, getVersion, listFiles, logEvent, ownedProject, publicVersion, updateProjectMeta, versionEligible } from '../projects';
import { budgetOf, latestRequest } from '../storage';
import { getSettings, SETTING_DEFS } from '../settings';
import { followGiveBack, recordGiveBack } from '../give-back';
import { orderMismatch } from '../checkout-checks';
import { bookLicenseChange, bookLicenseRefunds, currentLicense, followLicenseRefunds, grantLicense, isPlan, licenseOf, licenseSaleLines, licenseView, offerOf, planName, syncLicense, syncLicenseStmt } from '../license';
import { freeTrendingArgs, freeTrendingOrder, freeTrendingQuery } from '../catalog';
import { gameAnalytics, ONLINE_WINDOW_MS, onlineNow } from '../analytics';
import { currentPicks } from '../rankings';
import { triageGameReport } from '../ai-tasks';
import { translateReview } from '../review-translate';
import { detectTextLang } from '../text-lang';
import { hasBudget, writeChecked } from '../ai';
import { REPORT_REASONS, fileReport, shelfWhere, storeStatus, type ReportReason } from '../store-quality';
import { askShelf } from '../shelf-requests';
import { checkIn, sessionStartStmt } from '../play-clock';
import { CLOCK_ONLINE_FRESH_MS, playClock } from '../clock-do';
import { CLOCK_HEADER, clockTicket, readClockTicket } from '../clock-ticket';
import { implementationCard, setOpenImplementation } from '../implementations';
import { addFeedback, feedbackImage, feedbackProject, listFeedback, removeFeedback } from '../feedback';
// @ts-ignore plain JS module
import { FEEDBACK_LIMITS } from '../feedback-rules.js';
import { stripe, stripeReady, verifyWebhook } from '../stripe';
import { eventMatchesKey } from '../stripe-sandbox';
import { beginTrial, emailConfirmed, trialMinutes, trialState } from '../trials';
import { addDays, b64u, dayOf, esc, now, parseJson, readCapped, rid, safeEqual, sha256, token, unb64 } from '../util';
// @ts-ignore plain JS module
import { signPlayToken } from '../runtime/game-worker.js';
// @ts-ignore plain JS module
import { continueList, hideContinue, playerSummary, resetPlayer, scopeOf } from '../player-data.js';
import { publishDevlog } from '../devlog-news';
// @ts-ignore plain JS module
import { DevlogError, deleteDevlog, editDevlog, listDevlogs } from '../devlogs.js';
// @ts-ignore plain JS module
import { ProfileError, access, profileOf, publicIds, setSettings, settingsOf, showcaseChoices } from '../profiles.js';
// @ts-ignore plain JS module
import { dismiss, forYou } from '../recommend.js';
// @ts-ignore plain JS module
import { challengesView, recordPlay as recordDailyPlay } from '../challenges.js';
import { I18nError, hostView as jamI18nView, localize as jamLocalize, queueTranslations as jamQueue, resetTranslation as jamResetTranslation, translateOne as jamTranslateOne, saveTranslation as jamSaveTranslation, translateJam, translationsOf as jamTranslations } from '../jam-i18n.js';
import { JamError, LIMITS as JAM_LIMITS, badgesForJam as _badgesForJam, badgesForProject as _badgesForProject, badgesForProjects as _badgesForProjects, badgesForUser as _badgesForUser, bySlug as jamBySlug, cancelJam, entryOptions, entriesOf, featuredNow, frozenSnapshotOf, hostJam, isOfficialPrizeEvent, listJams, prizesOf as _prizesOf, publicView, reportJam, submit, updateJam, vote, warmUpQueue, withdraw } from '../jams.js';
import { activateProjectPromo, claimCashAward, consumePassForSubmission, evaluatePlayerPlayClockBadges, issueFreeEntryPass, maxCashbackImmuneSubsidyPercent, MIN_COMMISSION_BPS, switchAwardToFallback } from '../jam-prizes';
const prizesOf = _prizesOf as (db: D1Database, jamId: string, lang?: string | null) => Promise<any[]>;
const badgesForJam = _badgesForJam as (db: D1Database, jamId: string, lang?: string | null) => Promise<any[]>;
const badgesForProject = _badgesForProject as (db: D1Database, projectId: string, lang?: string | null) => Promise<any[]>;
const badgesForProjects = _badgesForProjects as (db: D1Database, projectIds: string[], lang?: string | null) => Promise<Map<string, any[]>>;
const badgesForUser = _badgesForUser as (db: D1Database, userId: string, lang?: string | null) => Promise<any[]>;
import { get as getLevel, LevelError, levelsOpen, list as listLevels, rate as rateLevel, remove as removeLevel, report as reportLevel, setHidden as setLevelHidden, setLevelsOff, supportsLevels } from '../levels.js';
import { addClip, ClipError, clipsOf, clipsOpen, countView, deleteClip, getClip, LIMITS as CLIP_LIMITS, myClips, prepareClip, reportClip, setClipsOff, setHidden as setClipHidden } from '../clips.js';
import { CommunityError, editPost, moderatePost, removePost, removeReviewReply, reply as boardReply, replyToReview, reportPost, setBoard, startThread, thread as boardThread, threads as boardThreads, withReplies } from '../community.js';
import { CollectionError, addGame as addToList, browse as browseLists, createCollection, deleteCollection, follow as followList, listsFor, removeGame as removeFromList, reorder as reorderList, staffPicks, updateCollection, view as listView } from '../collections.js';
import { BundleError, LIMITS as BUNDLE_LIMITS, bundleable, bundleDiscount, bundlesOf, bundleView, createBundle, myBundles, removeBundle, updateBundle } from '../bundles.js';
import { CouponError, LIMITS as COUPON_LIMITS, HOLD_MS as COUPON_HOLD_MS, SLOW_PAY_HOLD_MS, batchKeys, checkDeletedAbuse, checkDiscount, countDiscountUse, createDiscount, holdForSlowPayment, holdFor, releaseHold, createKeys, disable as disableCoupon, discounted, listCoupons, redeemKey } from '../coupons.js';
import { LIMITS as PLAYTEST_LIMITS, PlaytestError, answer, byCode, canPlay, closeExpired, closePlaytest, inviteView, join, listPlaytests, openPlaytest, results } from '../playtests.js';
import { WishError, addWish, announceIssues, canWish, comingSoonGames, isComingSoon, isWished, removeWish, setComingSoon, wishCount, wishlistOf } from '../wishlist.js';
// @ts-ignore plain JS module
import { declaredFor, rarityOf, unlocksOf, viewOf } from '../achievements.js';
import { acquire, release } from '../locks';
// @ts-ignore plain JS module
import { claimGuest, guestProgress } from '../session-binding.js';
import { pushTo, socialHub } from '../social';
import { acpControl, revokeAccountAccess, revokeLicensedAccess } from '../acp-control';
import { askForGift, cancelGiftRequest, checkGift, declineGift, gameGiftState, giftBlocker, giftDelivered, giftableFriends, giftOverview, giftsOn } from '../gifts';
// @ts-ignore plain JS module
import { ensureProfile, relation, renameStmt } from '../social-rules.js';
import { LibraryError, addToLibrary, libraryCounts, libraryList, libraryState, removeFromLibrary } from '../library.js';
import { deleteFacts, deleteProject, deleteVerdict } from '../project-delete';
import { pageMeta, parsePage } from '../paging';
import { normalizeProjectIds } from '../mcp/scope';
import { addSeen, clearSeen, seenList, setPrefs } from '../account-prefs';
import { counterInfo, receiveCounter, receiveNotice, type NoticeInput } from '../copyright';
import { creatorRiskStatus, fileAppeal, saleStopped } from '../risk';
import { answerSafety, emergencyStopSafety, openSafetyCheck, recordSecurity, verifySafetyEmergency } from '../safety';

type App = { Bindings: Env; Variables: AppVariables };
export const api = new Hono<App>();

const media = (origin: string, key: string | null) => (key ? `${origin}/api/media/${key}` : null);
const pubUser = (u: User) => ({ id: u.id, email: u.email, name: u.name, role: u.role, creator: !!u.creator, creator_since: u.creator_since,
  license: licenseOf({ ...u, creator: u.creator_licensed ?? u.creator }), seller_ready: !!u.payout_ready, two_factor: !!u.totp_enabled_at,
  prefs: { lang: u.lang ?? null, theme: u.theme ?? null } });

function card(origin: string, r: Record<string, any>, at = now()) {
  // price_cents is what a buyer pays now; during a limited-time sale (src/sales.ts) that is the sale price, and `sale`
  // carries the regular price (struck through in the store), the percent off and when the sale ends
  const sale = saleOf(r as Project, at);
  return {
    id: r.id, slug: r.slug, title: r.title, tagline: r.tagline, tags: normalizeStoredTags(parseJson<string[]>(r.tags, [])), /* only genres and tags on the platform list */ cover: media(origin, r.cover_key), portrait: media(origin, r.portrait_key ?? null),
    // the moving cover (src/cover-motion.ts), never for an adults-only game, whose cover the store blurs
    cover_video: matureList(r).length ? null : media(origin, r.cover_video_key ?? null), price_cents: sale ? sale.price_cents : r.price_cents,
    sale: sale && { regular_cents: sale.regular_cents, percent_off: sale.percent_off, ends_at: sale.ends_at },
    trial_minutes: r.price_cents > 0 ? Number(r.trial_minutes) || 0 : 0,   // the web app also applies the platform's trial settings
    plays: r.plays, minutes: Math.round(r.seconds / 60), rating: r.rating_count ? Math.round((r.rating_sum / r.rating_count) * 10) / 10 : null, rating_count: r.rating_count,
    author: r.author, author_id: r.owner_id, featured: !!r.featured, published_at: r.published_at, status: r.status, open_implementation: !!r.open_implementation, skill_price_cents: Number(r.skill_price_cents) || 0, playing: Number(r.playing) || 0,
    // adults-only games: the store blurs the cover and labels it 18+ (sexual, violence, other)
    age: r.age || null, mature: matureList(r),
    // the creator's chosen store Key Colour (null: the store derives one from the slug)
    key_color: r.key_color || null,
    // on today's picks: why the game was picked (featured, trending, rising, new, gem, free, more)
    ...(r.pick ? { pick: r.pick } : {}),
    // the listing's own language and the title, tagline and cover in every other platform language the game is
    // played in: the web app shows the viewer's language, else English, else the game's own (web/src/languages.ts)
    ...listingLangs(r, ['title', 'tagline'], (k) => media(origin, k)),
  };
}


// ----- config + auth ---------------------------------------------------------------------------
api.get('/auth-feature', async (c) => {
  const origin = c.get('origin');
  c.header('cache-control', 'no-store');
  return c.json(await authFeature(c.env.DB, (key) => media(origin, key)));
});

api.get('/config', async (c) => {
  const s = await getSettings(c.env), out: Record<string, unknown> = {}, sites = c.get('sites'), site = c.get('site');
  for (const [k, d] of Object.entries(SETTING_DEFS)) if ((d as { public?: boolean }).public) out[k] = (s as Record<string, unknown>)[k];
  return c.json({
    settings: out, payments: stripeReady(c.env), mcp_url: `${c.get('origin')}/mcp`, origin: c.get('origin'),
    site,
    sites: sites ? (site === 'admin' ? { play: sites.play, creator: sites.creator, admin: sites.admin, split: sites.split } : { play: sites.play, creator: sites.creator, split: sites.split }) : undefined,
  });
});

// makes_games: this account is also a creator (a creator license, or games of its own on the platform). Everyone is a
// player; only then does the web app show the creator console in its main navigation.
api.get('/me', async (c) => {
  const u = c.get('user');
  if (!u) return c.json({ user: null });
  // team: a member of someone else's project, or invited to one. Such an account opens the console for those projects
  // only, with or without a licence of its own (docs/collaboration.md "Who may do what").
  // has_earnings: true when the account has ledger/payout history or a cash_gbp jam award, so expired-license creators
  // and contest prize winners (and identity-check callbacks to /console/earnings?identity=1) are never redirected away.
  const t = now();
  const [own, team, hasEarn, hasPass] = await Promise.all([
    u.creator || u.creator_licensed ? null : c.env.DB.prepare("SELECT 1 FROM projects WHERE owner_id = ? AND status != 'removed' LIMIT 1").bind(u.id).first(),
    c.env.DB.prepare(`SELECT 1 FROM project_members m JOIN projects p ON p.id = m.project_id WHERE m.user_id = ? AND p.status != 'removed'
      UNION ALL SELECT 1 FROM project_invites WHERE email = ? AND status = 'pending' AND expires_at > ? LIMIT 1`).bind(u.id, normEmail(u.email), t).first(),
    c.env.DB.prepare(`SELECT 1 FROM creator_ledger WHERE user_id = ?1
      UNION ALL SELECT 1 FROM payouts WHERE user_id = ?1
      UNION ALL SELECT 1 FROM jam_awards WHERE user_id = ?1 AND kind = 'cash_gbp'
      LIMIT 1`).bind(u.id).first(),
    u.creator ? null : c.env.DB.prepare(
      `SELECT 1 FROM jam_publish_passes p
       WHERE p.user_id = ?1 AND (
         (p.status IN ('issued', 'bound') AND p.expires_at > ?2)
         OR (p.status = 'consumed' AND EXISTS (
           SELECT 1 FROM jams j WHERE j.id = p.jam_id AND j.featured = 1 AND j.status = 'active' AND j.results_status != 'frozen'
         ))
       )
       LIMIT 1`,
    ).bind(u.id, t).first(),
  ]);
  const makes = !!u.creator || !!u.creator_licensed || !!own || !!hasPass;
  return c.json({ user: { ...pubUser(u), makes_games: makes, team: !!team, has_earnings: !!hasEarn, has_jam_pass: !!hasPass } });
});

// Preferences that follow the account across devices (src/account-prefs.ts): language, day/night, and the games the
// discovery queue has already shown.
api.put('/me/prefs', async (c) => {
  const u = requireUser(c);
  return c.json({ prefs: await setPrefs(c.env.DB, u.id, await c.req.json().catch(() => ({}))) });
});
api.get('/me/queue-seen', async (c) => c.json({ slugs: await seenList(c.env.DB, requireUser(c).id) }));
api.post('/me/queue-seen', async (c) => {
  const u = requireUser(c), b = await c.req.json<{ slugs?: unknown }>().catch(() => ({} as { slugs?: unknown }));
  return c.json({ slugs: await addSeen(c.env.DB, u.id, b.slugs) });
});
api.delete('/me/queue-seen', async (c) => { await clearSeen(c.env.DB, requireUser(c).id); return c.json({ slugs: [] }); });

// ----- signing up and signing in: no passwords (src/email-auth.ts, src/passkey.ts) ---------------------------------
// Sign-up is an emailed link, and the account exists only once it is opened; sign-in is a code emailed to the account,
// or a passkey. With two-factor on, the authenticator code follows the email code. The answers never tell whether an
// email has an account: every request sends an email, saying what applies to that address.
const emailFailed = () => new AppError(503, 'We could not send the email right now. Try again in a few minutes.', 'email_failed');
const authLinks = (origin: string, email: string, next: string | null) => {
  const q = (p: string) => `${origin}${p}?email=${encodeURIComponent(email)}${next ? `&next=${encodeURIComponent(next)}` : ''}`;
  return { login: q('/login'), signup: q('/signup') };
};

async function adminSiteGate(c: Ctx): Promise<boolean> {
  if (c.get('site') !== 'admin') return false;
  // Allow initial bootstrap sign-in only when no admin exists yet (/claim-admin).
  const anyAdmin = await c.env.DB.prepare("SELECT 1 FROM users WHERE role = 'admin' AND status != 'deleted' LIMIT 1").first();
  return !!anyAdmin;
}
const adminOnlyError = () => new AppError(403, 'Only administrator accounts can sign in here.', 'admin_only');

api.post('/auth/signup', async (c) => {
  if (c.get('site') === 'admin' || await adminSiteGate(c)) throw adminOnlyError();
  const b = await c.req.json<{ email?: string; name?: string; next?: string; age_confirmed?: unknown }>().catch(() => ({} as any)), s = await getSettings(c.env);
  if (!s.signups_open) throw forbidden('Sign-ups are closed right now.');
  // Per network, not per person: carriers in much of Asia, Africa and South America put thousands of phones behind one
  // IPv4 address (carrier-grade NAT), so the bar is set for a busy shared address, not one household.
  await rateLimit(c.env, 'signup:' + clientNet(c.req.raw), 30, 3600);
  if (b.age_confirmed !== true) throw new AppError(400, 'Confirm you are at least 13 years old and agree to the Terms and Privacy Policy.', 'age_confirmed_required');
  const email = normEmail(b.email), next = safeNext(b.next);
  if (!validEmail(email)) throw bad('Enter a valid email address.');
  const name = publicDisplayName(b.name);
  const canon = canonicalEmailKey(email), ageConfirmedAt = now();
  const lang = pageLang(c.req.raw), reqOrigin = c.get('reqOrigin') || c.get('origin'), links = authLinks(reqOrigin, email, next);
  const taken = await c.env.DB.prepare("SELECT 1 FROM users WHERE email = ? AND status != 'deleted'").bind(email).first();
  if (testMailbox(c.env, c.req.raw, email)) return c.json({ ok: true, sent: true, test_token: taken ? null : await newSignupLink(c.env, email, name, next, ageConfirmedAt, ageConfirmedAt) });
  await rateLimit(c.env, 'signupcool:' + canon, 1, 45);
  await rateLimit(c.env, 'signupmail:' + canon, 3, 3600);
  await rateLimit(c.env, 'signupmail24:' + canon, 6, 86400);
  if (taken) {
    if (!(await underLimit(c.env, 'signupexists:' + canon, 1, 86400))) return c.json({ ok: true, sent: true });
    if (!(await sendAuthMail(c.env, email, lang, { kind: 'signup_exists', link: links.login }))) throw emailFailed();
    return c.json({ ok: true, sent: true });
  }
  const sent = await sendAuthMail(c.env, email, lang, { kind: 'signup_link', name, link: `${reqOrigin}/verify?token=${await newSignupLink(c.env, email, name, next, ageConfirmedAt, ageConfirmedAt)}` });
  if (!sent) throw emailFailed();
  return c.json({ ok: true, sent: true });
});

// The page the sign-up link opens shows who the account is for; nothing is created until the person confirms there.
api.get('/auth/signup/link', async (c) => {
  if (c.get('site') === 'admin') throw adminOnlyError();
  await rateLimit(c.env, 'signuppeek:' + clientNet(c.req.raw), 60, 3600);
  const l = await peekSignupLink(c.env, String(c.req.query('token') || ''));
  if (!l) throw new AppError(400, 'This link has expired or was already used. Create your account again to get a new link.', 'bad_token');
  const exists = !!(await c.env.DB.prepare("SELECT 1 FROM users WHERE email = ? AND status != 'deleted'").bind(l.email).first());
  return c.json({ email: l.email, name: l.name, exists });
});

api.post('/auth/signup/confirm', async (c) => {
  if (c.get('site') === 'admin' || await adminSiteGate(c)) throw adminOnlyError();
  const b = await c.req.json<{ token?: string }>().catch(() => ({} as any));
  await rateLimit(c.env, 'signupconfirm:' + clientNet(c.req.raw), 30, 3600);
  // Closed sign-ups are checked before the link is used up, so it still works once they open again (audit L12).
  const peek = await peekSignupLink(c.env, String(b.token || ''));
  if (peek && !(await getSettings(c.env)).signups_open && !(await c.env.DB.prepare("SELECT 1 FROM users WHERE email = ? AND status != 'deleted'").bind(peek.email).first())) throw forbidden('Sign-ups are closed right now. Your link keeps working until it expires, so try it again later.');
  const l = await takeSignupLink(c.env, String(b.token || ''));
  if (!l) throw new AppError(400, 'This link has expired or was already used. Create your account again to get a new link.', 'bad_token');
  const t = now(), ageConfirmedAt = (l as { age_confirmed_at?: number | null }).age_confirmed_at ?? null;
  let u = await c.env.DB.prepare("SELECT id, status FROM users WHERE email = ? AND status != 'deleted'").bind(l.email).first<{ id: string; status: string }>();
  const created = !u;
  if (!u) {
    if (!(await getSettings(c.env)).signups_open) throw forbidden('Sign-ups are closed right now.');
    const id = newUserId();
    // pw_hash is a leftover NOT NULL column: no account has a password any more
    await c.env.DB.prepare("INSERT INTO users (id, email, name, pw_hash, created_at, last_seen_at, email_verified_at, age_confirmed_at) VALUES (?, ?, ?, '', ?, ?, ?, ?)").bind(id, l.email, l.name, t, t, t, ageConfirmedAt).run();
    await ensureProfile(c.env.DB, { id, name: l.name }).catch(() => {});   // findable by friends from the start (src/social-rules.js)
    u = { id, status: 'active' };
  } else {
    // the link proves the email, so it signs in to the account that has it (two-factor still applies)
    if (u.status !== 'active') throw forbidden('This account is suspended.');
    await c.env.DB.prepare('UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?), age_confirmed_at = COALESCE(age_confirmed_at, ?) WHERE id = ?').bind(t, ageConfirmedAt, u.id).run();
    if (await twoFactorOn(c.env, u.id)) return c.json({ ok: true, two_factor: true, challenge: await startChallenge(c.env, u.id), next: l.next });
  }
  await signIn(c, u.id, 'link');
  return c.json({ ok: true, created, next: l.next });
});

/** Sign-in codes one canonical email gets per hour (and per day) from networks it has never signed in from. */
export const LOGIN_MAIL_PER_H = 6;
/** How long a network that signed in to an email stays known to it. */
const KNOWN_NET_S = 90 * 86400;
// Signing in, step 1: a 6-digit code to the email. Every email gets a handle back; only an account's email gets a code
// (others get an email saying no account uses them), so neither the answer nor its timing tells who has an account.
api.post('/auth/login', async (c) => {
  const b = await c.req.json<{ email?: string; next?: string }>().catch(() => ({} as any));
  const email = normEmail(b.email), net = clientNet(c.req.raw);
  if (!validEmail(email)) throw bad('Enter a valid email address.');
  const canon = canonicalEmailKey(email);
  // Per network (many emails from one place), and per canonical email from this network: a few codes per quarter hour.
  if (c.get('site') === 'admin') {
    await rateLimit(c.env, 'adminloginnet:' + net, 15, 900);
    await rateLimit(c.env, 'adminlogincode:' + canon + '|' + net, 3, 900);
  }
  await rateLimit(c.env, 'loginnet:' + net, 60, 900);
  await rateLimit(c.env, 'logincode:' + canon + '|' + net, 5, 900);
  await rateLimit(c.env, 'loginall:' + canon + '|' + net, 20, 86400 / 4);
  const isTest = c.get('site') !== 'admin' && testMailbox(c.env, c.req.raw, email);
  if (!isTest) {
    await rateLimit(c.env, 'logincool:' + canon + '|' + net, 1, 45);
    if (!(await hasMark(c.env, 'loginok:' + email + '|' + net))) {
      await rateLimit(c.env, 'loginmail:' + canon, LOGIN_MAIL_PER_H, 3600);
      await rateLimit(c.env, 'loginmail24:' + canon, 15, 86400);
    }
  }
  const u = await c.env.DB.prepare("SELECT id, name, status, role FROM users WHERE email = ? AND status != 'deleted'").bind(email).first<{ id: string; name: string; status: string; role: string }>();
  if (await adminSiteGate(c) && (!u || u.role !== 'admin' || u.status !== 'active')) {
    // the address is masked in the log (audit R22): enough to spot a pattern, not a list of who tried
    console.warn(JSON.stringify({ event: 'admin_login_refused', email: email.replace(/^(.)[^@]*/, '$1***'), net }));
    throw adminOnlyError();
  }
  const lang = pageLang(c.req.raw), { handle, code } = await startCode(c.env, 'login', email, u?.id || null);
  if (isTest) return c.json({ ok: true, challenge: handle, expires_in: Math.round(CODE_TTL_MS / 1000), test_code: u ? code : null });
  let sent: boolean;
  if (u && code) {
    sent = await sendAuthMail(c.env, email, lang, { kind: 'login_code', name: u.name, code });
  } else {
    if (!(await underLimit(c.env, 'loginunknown:' + canon, 1, 86400))) {
      return c.json({ ok: true, challenge: handle, expires_in: Math.round(CODE_TTL_MS / 1000) });
    }
    sent = await sendAuthMail(c.env, email, lang, { kind: 'login_unknown', link: authLinks(c.get('reqOrigin') || c.get('origin'), email, safeNext(b.next)).signup });
  }
  if (!sent) throw emailFailed();
  return c.json({ ok: true, challenge: handle, expires_in: Math.round(CODE_TTL_MS / 1000) });
});

// Signing in, step 2: the code from the email. With two-factor on, it opens the authenticator step (/auth/login/code).
api.post('/auth/login/verify', async (c) => {
  const b = await c.req.json<{ challenge?: string; challenges?: unknown; code?: string }>().catch(() => ({} as any));
  await rateLimit(c.env, 'loginverify:' + clientNet(c.req.raw), 60, 900);
  // challenges: the earlier handles of this sign-in, so a code from an email that arrived late still works after a resend
  const earlier = Array.isArray(b.challenges) ? b.challenges.map((h: unknown) => String(h || '')) : [];
  const r = await checkCode(c.env, 'login', [String(b.challenge || ''), ...earlier], String(b.code || ''));
  if (!r.ok) throw r.reason === 'expired'
    ? new AppError(401, 'This code has expired or had too many wrong tries. Ask for a new code.', 'code_expired')
    : new AppError(401, 'That code is not right. Use the code in the latest email from us.', 'bad_email_code');
  const u = await c.env.DB.prepare('SELECT status, role FROM users WHERE id = ?').bind(r.userId).first<{ status: string; role: string }>();
  if (u?.status !== 'active') throw forbidden('This account is suspended.');
  if (await adminSiteGate(c) && u.role !== 'admin') throw adminOnlyError();
  await setMark(c.env, 'loginok:' + r.email + '|' + clientNet(c.req.raw), KNOWN_NET_S);
  await c.env.DB.prepare('UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?').bind(now(), r.userId).run();
  if (await twoFactorOn(c.env, r.userId)) return c.json({ ok: true, two_factor: true, challenge: await startChallenge(c.env, r.userId) });
  return c.json(await signIn(c, r.userId, 'email'));
});

/** Signs this browser in as the account (its email code or link, and the authenticator code when two-factor is on, were checked; or a passkey). */
async function signIn(c: Ctx, userId: string, method: 'email' | 'link' | 'passkey') {
  const site = c.get('site'), t = now();
  await c.env.DB.prepare('UPDATE users SET last_seen_at = ? WHERE id = ?').bind(t, userId).run();
  // Signing in replaces this browser's earlier sign-in, whoever it was: games still open on it (another tab, a reload)
  // stop at their next call instead of carrying on as the previous account.
  await endPreviousLogin(c.env, c.req.raw, site);
  for (const sc of await createSessionCookies(c.env, c.req.raw, userId, method, site)) c.header('set-cookie', sc, { append: true });
  if (site === 'admin') {
    await c.env.DB.prepare('INSERT INTO admin_log (admin_id, method, path, body, status, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(userId, 'LOGIN', `/auth/${method}`, '', 200, t).run().catch(() => {});
  }
  return { ok: true as const };
}

// The authenticator step of a sign-in with two-factor on: the challenge from the email step and a code from the
// authenticator app, or one of the recovery codes (src/two-factor.ts). Five wrong codes and the sign-in starts again.
api.post('/auth/login/code', async (c) => {
  const b = await c.req.json<{ challenge?: string; code?: string }>().catch(() => ({} as any));
  await rateLimit(c.env, 'login2fa:' + clientNet(c.req.raw), 30, 900);
  const r = await answerChallenge(c.env, String(b.challenge || ''), String(b.code || ''), now(), (userId) => countCodeTry(c.env, userId));
  if (!r.ok) throw r.reason === 'expired'
    ? new AppError(401, 'This sign-in timed out or had too many wrong codes. Start again with your email.', 'challenge_expired')
    : new AppError(401, 'That code is not right. Check the time on your phone, or use a recovery code.', 'bad_code');
  const u = await c.env.DB.prepare('SELECT status, role FROM users WHERE id = ?').bind(r.userId).first<{ status: string; role: string }>();
  if (u?.status !== 'active') throw forbidden('This account is suspended.');
  if (await adminSiteGate(c) && u.role !== 'admin') throw adminOnlyError();
  await signIn(c, r.userId, 'email');
  return c.json({ ok: true, used_recovery: r.kind === 'recovery', recovery_left: r.kind === 'recovery' ? (await twoFactorState(c.env, r.userId)).recovery_left : undefined });
});

// ----- passkeys (src/passkey.ts) -------------------------------------------------------------------------------------
const rpOf = (c: Ctx) => {
  const sites = c.get('sites'), reqOrigin = c.get('reqOrigin') || c.get('origin');
  const rpId = new URL(sites?.play || c.get('origin')).hostname;
  return { origin: reqOrigin, rpId };
};
async function newPasskeyChallenge(c: Ctx, kind: 'register' | 'login' | 'confirm', userId: string | null) {
  const ch = token(32), t = now();
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM passkey_challenges WHERE expires_at < ?').bind(t),
    c.env.DB.prepare('INSERT INTO passkey_challenges (id, kind, user_id, expires_at) VALUES (?, ?, ?, ?)').bind(ch, kind, userId, t + PASSKEY_CHALLENGE_TTL_MS),
  ]);
  return ch;
}
/** Uses up the challenge a ceremony's clientDataJSON names, if it is this kind (and this account's), unexpired and unused. */
async function takePasskeyChallenge(c: Ctx, cred: { response?: { clientDataJSON?: string } }, kind: string, userId: string | null): Promise<string> {
  let ch = '';
  try { ch = String(JSON.parse(new TextDecoder().decode(unb64(String(cred?.response?.clientDataJSON || '')))).challenge || ''); } catch { /* refused below */ }
  const row = ch && ch.length < 100 ? await c.env.DB.prepare('DELETE FROM passkey_challenges WHERE id = ?1 AND kind = ?2 AND expires_at > ?3 RETURNING user_id').bind(ch, kind, now()).first<{ user_id: string | null }>() : null;
  if (!row || (userId && row.user_id !== userId)) throw new AppError(400, 'This passkey request expired. Try again.', 'passkey_expired');
  return ch;
}
type PasskeyRow = { id: string; user_id: string; public_key: string; alg: number; sign_count: number; transports: string | null; name: string; created_at: number; last_used_at: number | null };
const passkeyFailed = (e: unknown) => { console.warn('passkey refused', (e as Error).message); return new AppError(400, 'That passkey could not be verified. Try again, or sign in with an email code.', 'passkey_failed'); };
/** Checks a sign-in assertion: the account it belongs to (and, with userId, only that account's passkeys). */
async function checkPasskey(c: Ctx, cred: AssertionJSON, kind: 'login' | 'confirm', userId: string | null): Promise<string> {
  const challenge = await takePasskeyChallenge(c, cred, kind, userId);
  const row = typeof cred?.id === 'string' && cred.id.length < 1400 ? await c.env.DB.prepare('SELECT * FROM passkeys WHERE id = ?').bind(cred.id).first<PasskeyRow>() : null;
  if (!row || (userId && row.user_id !== userId)) throw new AppError(400, 'This passkey is not on any account here. Sign in with an email code, then add it on your account page.', 'passkey_unknown');
  let counter: number;
  try { counter = await verifyAssertion(cred, { jwk: JSON.parse(row.public_key), alg: row.alg, counter: row.sign_count }, { challenge, ...rpOf(c) }); }
  catch (e) { throw passkeyFailed(e); }
  await c.env.DB.prepare('UPDATE passkeys SET sign_count = ?, last_used_at = ? WHERE id = ?').bind(counter, now(), row.id).run();
  return row.user_id;
}

// The options for navigator.credentials.get(): a sign-in (any passkey of the site; the browser offers the ones it has)
// or, signed in, a confirmation with one of this account's own passkeys.
api.post('/auth/passkey/options', async (c) => {
  const b = await c.req.json<{ purpose?: string }>().catch(() => ({} as any));
  await rateLimit(c.env, 'pkopts:' + clientNet(c.req.raw), 120, 900);
  const confirm = b.purpose === 'confirm', u = confirm ? requireUser(c) : null;
  const allow = u ? (await c.env.DB.prepare('SELECT id, transports FROM passkeys WHERE user_id = ?').bind(u.id).all<{ id: string; transports: string | null }>()).results : [];
  if (u && !allow.length) throw new AppError(409, 'This account has no passkey yet.', 'no_passkey');
  return c.json({
    challenge: await newPasskeyChallenge(c, confirm ? 'confirm' : 'login', u?.id || null), rpId: rpOf(c).rpId, timeout: PASSKEY_CHALLENGE_TTL_MS, userVerification: 'required',
    allowCredentials: allow.map((p) => ({ type: 'public-key', id: p.id, transports: parseJson<string[]>(p.transports, []) })),
  });
});
// A passkey signs in on its own: it is the device plus its fingerprint, face or PIN, so the authenticator code is not asked.
api.post('/auth/passkey/login', async (c) => {
  const b = await c.req.json<{ credential?: AssertionJSON }>().catch(() => ({} as any));
  await rateLimit(c.env, 'pklogin:' + clientNet(c.req.raw), 60, 900);
  const userId = await checkPasskey(c, b.credential as AssertionJSON, 'login', null);
  const u = await c.env.DB.prepare('SELECT status, role FROM users WHERE id = ?').bind(userId).first<{ status: string; role: string }>();
  if (u?.status !== 'active') throw forbidden('This account is suspended.');
  if (await adminSiteGate(c) && u.role !== 'admin') throw adminOnlyError();
  return c.json(await signIn(c, userId, 'passkey'));
});

api.post('/auth/logout', async (c) => {
  const site = c.get('site'), sessionSite = site === 'admin' ? 'admin' : 'app', t = sessionToken(c.req.raw, site), u = c.get('user');
  if (t) await c.env.DB.prepare('DELETE FROM sessions WHERE id = ? AND site = ?').bind(await sha256(t), sessionSite).run();
  // the friends connection of this sign-in closes now, so this browser goes offline at once (src/social.ts)
  if (t && u && c.env.SOCIAL) await socialHub(c.env, u.id).closeLogin(await sha256(t)).catch(() => {});
  // and so do its workbench pages (src/acp.ts)
  if (t && u) await acpControl(c.env, u.id)?.closeLogin(await sha256(t)).catch(() => {});
  for (const sc of sessionCookies(c.env, c.req.raw, '', 0, site)) c.header('set-cookie', sc, { append: true });
  return c.json({ ok: true });
});
// Carrying this sign-in to the other site (play <-> creator), whose browser may not hold this site's cookie (the
// installed iPhone app, the desktop app): a one-time code for the link, traded there for a sign-in (src/handoff.ts).
api.post('/auth/handoff', async (c) => {
  const u = requireUser(c), site = c.get('site'), b = await c.req.json<{ to?: unknown }>().catch(() => ({} as { to?: unknown }));
  const to = handoffSite(b.to), loginId = await loginIdOf(c.req.raw, site);
  if (!to || site === 'admin' || to === site || !loginId) throw bad('This sign-in cannot be carried there.');
  // far more than anyone clicks between the two sites, and the codes cost nothing to refuse
  await rateLimit(c.env, 'handoff:' + u.id, 60, 600);
  return c.json({ code: await issueHandoff(c.env, u.id, loginId, to) });
});
api.post('/auth/handoff/redeem', async (c) => {
  const site = c.get('site'), b = await c.req.json<{ code?: unknown }>().catch(() => ({} as { code?: unknown }));
  await rateLimit(c.env, 'handoffredeem:' + clientNet(c.req.raw), 60, 600);
  const code = typeof b.code === 'string' ? b.code : '';
  // already signed in here: keep that sign-in (whoever it is), and just use the code up
  if (c.get('user')) { if (code) await dropHandoff(c.env, code); return c.json({ ok: true, signed_in: true, carried: false }); }
  const r = await redeemHandoff(c.env, c.req.raw, site, code);
  if (!r.ok) return c.json({ ok: true, signed_in: false, carried: false });
  await c.env.DB.prepare('UPDATE users SET last_seen_at = ? WHERE id = ?').bind(now(), r.userId).run();
  for (const sc of r.cookies) c.header('set-cookie', sc, { append: true });
  return c.json({ ok: true, signed_in: true, carried: true });
});
// Passwords are gone: a page still open from before gets told what to do instead.
for (const p of ['/auth/forgot', '/auth/reset', '/auth/password']) api.post(p, () => { throw new AppError(410, 'Passwords are gone. Sign in with a code we email you, or with a passkey.', 'no_passwords'); });

// Local development only: the emails the Worker would have sent, for tests/e2e.mjs and other local runs.
api.get('/dev/mail', (c) => {
  if (!devMailOn(c.env)) throw notFound('Not found.');
  const to = normEmail(c.req.query('to'));
  return c.json({ mail: devOutbox.filter((m) => !to || m.to === to).slice(-20) });
});

// Progress this browser made as a guest, offered to the signed-in account. Nothing moves until the player says so
// (POST below): on a shared computer the guest progress may be someone else's. A game where the account already has
// progress is listed as kept: the account's own progress stays and the guest's is not mixed into it.
api.get('/guest-progress', async (c) => {
  const u = requireUser(c), g = await existingGuestId(c.env, c.req.raw);
  return c.json({ games: g ? await guestProgress(c.env.DB, g, u.id) : [] });
});
api.post('/guest-progress', async (c) => {
  const u = requireUser(c), b = await c.req.json<{ move?: boolean }>().catch(() => ({} as { move?: boolean }));
  const g = await existingGuestId(c.env, c.req.raw);
  // Either way the guest id is claimed once and its cookie removed, so it can never reach a second account.
  c.header('set-cookie', clearGuestCookie(c.req.raw), { append: true });
  if (!g) return c.json({ ok: true, moved: 0, kept: 0, games: [] });
  const r = await claimGuest(c.env.DB, g, u.id, u.name, { move: b.move === true, t: now() });
  return c.json({ ok: true, ...(r || { moved: 0, kept: 0, games: [] }) });
});

// ----- account: sign-ins, passkeys, two-factor, deletion (security review, finding 8) ------------------------------
// Sensitive changes need a fresh proof that the person at this sign-in is its owner: signing in counts for ten minutes
// (four hours on the admin site, confirmWindowFor),
// and after that a code we email or one of the account's passkeys (src/email-auth.ts, confirmedUntil).
// An account with a second factor (authenticator app or passkey) confirms with it instead of an emailed code, unless its
// owner chose the emailed code on the account page (users.step_up = 'email'; sanchai, 2026-12-14): its sign-in counts only
// if it passed two-factor or used a passkey (sessions.mfa_at), and the web app answers mfa_required with the second-factor
// dialog. The admin site keeps its own rules (src/routes/admin.ts).
/** Ends every sign-in of this account except the one making the request. */
async function endOtherSessions(c: Ctx, userId: string) {
  const site = c.get('site'), sessionSite = site === 'admin' ? 'admin' : 'app';
  const mine = await loginIdOf(c.req.raw, site);
  const ended = (await c.env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND site = ? AND id != ?').bind(userId, sessionSite, mine || '').run()).meta.changes || 0;
  // the workbench pages of those sign-ins close now too (src/acp.ts)
  await acpControl(c.env, userId)?.endOtherLogins(mine).catch(() => {});
  return ended;
}

api.get('/account', async (c) => {
  const u = requireUser(c), site = c.get('site'), sessionSite = site === 'admin' ? 'admin' : 'app', mine = await loginIdOf(c.req.raw, site), t = now();
  const [rows, sessTot, keys, v] = await Promise.all([
    c.env.DB.prepare('SELECT id, created_at, ua, method FROM sessions WHERE user_id = ? AND site = ? AND expires_at > ? ORDER BY created_at DESC LIMIT 50').bind(u.id, sessionSite, t).all<{ id: string; created_at: number; ua: string; method: string | null }>(),
    c.env.DB.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND site = ? AND expires_at > ?').bind(u.id, sessionSite, t).first<{ n: number }>(),
    c.env.DB.prepare('SELECT id, name, created_at, last_used_at FROM passkeys WHERE user_id = ? ORDER BY created_at').bind(u.id).all<{ id: string; name: string; created_at: number; last_used_at: number | null }>(),
    c.env.DB.prepare('SELECT email_verified_at FROM users WHERE id = ?').bind(u.id).first<{ email_verified_at: number | null }>(),
  ]);
  return c.json({
    user: pubUser(u), created_at: u.created_at, email_verified_at: v?.email_verified_at || null,
    sessions: rows.results.map((r) => ({ created_at: r.created_at, ua: r.ua || '', method: r.method || null, current: r.id === mine })),
    sessions_total: sessTot?.n || 0,
    passkeys: keys.results,
    confirmed_until: await confirmedUntil(c.env, mine, t, confirmWindowFor(site)),
    delete_blocker: await deleteBlocker(c.env, u),
    two_factor: await twoFactorState(c.env, u.id),
    step_up: u.step_up === 'email' ? 'email' : 'factor',
  });
});

// How important changes are confirmed when the account has a second factor: with it (the default), or with an emailed
// code. Moving to the emailed code weakens the account, so it takes the second factor itself; moving back needs nothing.
// Payout, withdrawal, email and factor changes need the second factor either way (requireMfa).
api.put('/account/step-up', async (c) => {
  const u = requireUser(c), b = await c.req.json<{ method?: string }>().catch(() => ({} as { method?: string }));
  const method = b.method === 'email' ? 'email' : b.method === 'factor' ? 'factor' : null;
  if (!method) throw bad('method must be "factor" or "email".');
  if (method === 'email' && u.step_up !== 'email') await requireMfa(c);
  await c.env.DB.prepare('UPDATE users SET step_up = ? WHERE id = ?').bind(method === 'email' ? 'email' : null, u.id).run();
  return c.json({ ok: true, step_up: method });
});

api.get('/account/sessions', async (c) => {
  const u = requireUser(c), site = c.get('site'), sessionSite = site === 'admin' ? 'admin' : 'app', mine = await loginIdOf(c.req.raw, site), t = now();
  const pg = parsePage((k) => c.req.query(k), 10, 50);
  const [rows, tot] = await Promise.all([
    c.env.DB.prepare('SELECT id, created_at, ua, method FROM sessions WHERE user_id = ? AND site = ? AND expires_at > ? ORDER BY created_at DESC LIMIT ? OFFSET ?')
      .bind(u.id, sessionSite, t, pg.limit, pg.offset).all<{ id: string; created_at: number; ua: string; method: string | null }>(),
    c.env.DB.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND site = ? AND expires_at > ?').bind(u.id, sessionSite, t).first<{ n: number }>(),
  ]);
  return c.json({
    sessions: rows.results.map((r) => ({ created_at: r.created_at, ua: r.ua || '', method: r.method || null, current: r.id === mine })),
    ...pageMeta(tot?.n || 0, pg.page, pg.per_page),
  });
});

// Confirming it is you: a code to the account's email, or one of its passkeys. Either keeps this sign-in confirmed for ten minutes.
api.post('/account/confirm/send', async (c) => {
  const u = requireUser(c);
  if (await stepUpByFactor(c)) throw mfaRequiredError(u);
  await rateLimit(c.env, 'confirmmail:' + u.id, 5, 900);
  const { handle, code } = await startCode(c.env, 'confirm', u.email, u.id);
  if (!(await sendAuthMail(c.env, u.email, pageLang(c.req.raw), { kind: 'confirm_code', name: u.name, code: code! }))) throw emailFailed();
  return c.json({ ok: true, challenge: handle });
});
api.post('/account/confirm', async (c) => {
  const u = requireUser(c), b = await c.req.json<{ challenge?: string; code?: string }>().catch(() => ({} as any));
  if (await stepUpByFactor(c)) throw mfaRequiredError(u);
  await rateLimit(c.env, 'confirmcheck:' + u.id, 20, 900);
  const r = await checkCode(c.env, 'confirm', String(b.challenge || ''), String(b.code || ''));
  if (!r.ok || r.userId !== u.id) throw r.ok || r.reason === 'bad_code'
    ? new AppError(401, 'That code is not right. Use the code in the latest email from us.', 'bad_email_code')
    : new AppError(401, 'This code has expired or had too many wrong tries. Ask for a new code.', 'code_expired');
  const id = await loginIdOf(c.req.raw, c.get('site'));
  if (id) await markConfirmed(c.env, id);
  // the code went to the account's email, so it proves the address too (a free trial needs that, src/trials.ts)
  await c.env.DB.prepare('UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ? AND email = ?').bind(now(), u.id, r.email).run();
  return c.json({ ok: true, confirmed_until: await confirmedUntil(c.env, id, now(), confirmWindowFor(c.get('site'))) });
});
api.post('/account/confirm/passkey', async (c) => {
  const u = requireUser(c), b = await c.req.json<{ credential?: AssertionJSON }>().catch(() => ({} as any));
  await rateLimit(c.env, 'confirmpk:' + u.id, 20, 900);
  await checkPasskey(c, b.credential as AssertionJSON, 'confirm', u.id);
  const id = await loginIdOf(c.req.raw, c.get('site'));
  if (id) await markConfirmed(c.env, id, now(), true);
  return c.json({ ok: true, confirmed_until: await confirmedUntil(c.env, id, now(), confirmWindowFor(c.get('site'))) });
});
// Confirming with the authenticator app (or a recovery code): a second factor, so it also counts for requireMfa.
api.post('/account/confirm/two-factor', async (c) => {
  const u = requireUser(c), b = await c.req.json<{ code?: string }>().catch(() => ({} as { code?: string }));
  if (!(await checkFactorCode(c.env, u.id, String(b.code || '')))) throw new AppError(401, 'That code is not right. Use the code your authenticator app shows now.', 'bad_totp');
  const id = await loginIdOf(c.req.raw, c.get('site'));
  if (id) await markConfirmed(c.env, id, now(), true);
  return c.json({ ok: true, confirmed_until: await confirmedUntil(c.env, id, now(), confirmWindowFor(c.get('site'))) });
});

// Changing the display name and the email address (audit D1). The name is checked like any public text. A new email is
// proved with a code sent to it, from a sign-in that confirmed it is the owner; the old address is told about the change.
api.post('/account/name', async (c) => {
  const u = requireUser(c), b = await c.req.json<{ name?: string }>().catch(() => ({} as any));
  const name = publicDisplayName(b.name);
  const why = writingProblem(name, { links: false });
  if (why) throw new AppError(400, why, 'name_refused');
  if (name === u.name) return c.json({ ok: true, name });
  await rateLimit(c.env, 'rename:' + u.id, 5, 86400);
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE users SET name = ? WHERE id = ?').bind(name, u.id),
    renameStmt(c.env.DB, u.id, name),
  ]);
  return c.json({ ok: true, name });
});
api.post('/account/email/send', async (c) => {
  const u = requireUser(c), b = await c.req.json<{ email?: string }>().catch(() => ({} as any));
  await requireConfirmed(c);
  const email = normEmail(b.email);
  if (!validEmail(email)) throw new AppError(400, 'Enter a valid email address.', 'bad_email');
  if (email === u.email) throw new AppError(409, 'Your account already uses this email.', 'same_email');
  await requireMfa(c);
  await rateLimit(c.env, 'emailchange:' + u.id, 5, 3600);
  if (await c.env.DB.prepare("SELECT 1 FROM users WHERE email = ? AND status != 'deleted'").bind(email).first()) throw new AppError(409, 'Another account uses this email.', 'email_taken');
  const canon = canonicalEmailKey(email);
  await rateLimit(c.env, 'emailchangecool:' + canon, 1, 45);
  await rateLimit(c.env, 'emailchangeto:' + canon, 3, 3600);
  await rateLimit(c.env, 'emailchangeto24:' + canon, 6, 86400);
  const { handle, code } = await startCode(c.env, 'email', email, u.id);
  if (!(await sendAuthMail(c.env, email, pageLang(c.req.raw), { kind: 'email_change_code', name: u.name, code: code! }))) throw emailFailed();
  return c.json({ ok: true, challenge: handle });
});
api.post('/account/email', async (c) => {
  const u = requireUser(c), b = await c.req.json<{ challenge?: string; code?: string }>().catch(() => ({} as any));
  await requireConfirmed(c);
  await requireMfa(c);
  await rateLimit(c.env, 'emailcheck:' + u.id, 20, 900);
  const r = await checkCode(c.env, 'email', String(b.challenge || ''), String(b.code || ''));
  if (!r.ok || r.userId !== u.id) throw r.ok || r.reason === 'bad_code'
    ? new AppError(401, 'That code is not right. Use the code in the latest email from us.', 'bad_email_code')
    : new AppError(401, 'This code has expired or had too many wrong tries. Ask for a new code.', 'code_expired');
  const t = now();
  const upd = await c.env.DB.prepare("UPDATE users SET email = ?, email_verified_at = ?, email_changed_at = ? WHERE id = ? AND NOT EXISTS (SELECT 1 FROM users WHERE email = ? AND id != ?)").bind(r.email, t, t, u.id, r.email, u.id).run().catch(() => null);
  if (!upd?.meta.changes) throw new AppError(409, 'Another account uses this email.', 'email_taken');
  await recordSecurity(c.env, u.id, 'email_changed', u.email).catch(() => 0);
  // codes and links still on their way to the old address stop working
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM email_codes WHERE email = ?').bind(u.email),
    c.env.DB.prepare('DELETE FROM signup_links WHERE email = ?').bind(u.email),
  ]);
  await sendAuthMail(c.env, u.email, pageLang(c.req.raw), { kind: 'email_changed', name: u.name, email: r.email }).catch(() => false);
  // a creator's withdrawals wait after the change (v7.5 §3.2), and both the old and the new address are told
  if (await c.env.DB.prepare('SELECT 1 FROM payout_profiles WHERE user_id = ?').bind(u.id).first()) {
    const until = t + Math.max(0, (await getSettings(c.env)).email_change_hold_hours) * 3600000;
    await Promise.all([payoutActionMail(c.env, u.id, 'email_changed', { until, to: u.email }), payoutActionMail(c.env, u.id, 'email_changed', { until })].map((x) => x.catch(() => false)));
  }
  return c.json({ ok: true, email: r.email });
});

// Adding a passkey: the options for navigator.credentials.create(), then the browser's answer.
const MAX_PASSKEYS = 20;
api.post('/account/passkeys/options', async (c) => {
  const u = requireUser(c);
  await requireConfirmed(c);
  await requireMfaIfStrong(c);   // A-02: an emailed code alone never adds a factor beside an existing one
  const have = (await c.env.DB.prepare('SELECT id, transports FROM passkeys WHERE user_id = ?').bind(u.id).all<{ id: string; transports: string | null }>()).results;
  if (have.length >= MAX_PASSKEYS) throw new AppError(409, `An account can have up to ${MAX_PASSKEYS} passkeys. Remove one first.`, 'too_many');
  const s = await getSettings(c.env);
  return c.json({
    challenge: await newPasskeyChallenge(c, 'register', u.id), timeout: PASSKEY_CHALLENGE_TTL_MS, attestation: 'none',
    rp: { id: rpOf(c).rpId, name: s.brand_name || DEFAULT_BRAND },
    user: { id: b64u(new TextEncoder().encode(u.id)), name: u.email, displayName: u.name },
    pubKeyCredParams: ALGS.map((alg) => ({ type: 'public-key', alg })),
    excludeCredentials: have.map((p) => ({ type: 'public-key', id: p.id, transports: parseJson<string[]>(p.transports, []) })),
    authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
  });
});
api.post('/account/passkeys', async (c) => {
  const u = requireUser(c), b = await c.req.json<{ credential?: RegistrationJSON; name?: string }>().catch(() => ({} as any));
  await requireConfirmed(c);
  await requireMfaIfStrong(c);
  const challenge = await takePasskeyChallenge(c, b.credential as RegistrationJSON, 'register', u.id);
  let pk;
  try { pk = await verifyRegistration(b.credential as RegistrationJSON, { challenge, ...rpOf(c) }); } catch (e) { throw passkeyFailed(e); }
  if (await c.env.DB.prepare('SELECT 1 FROM passkeys WHERE id = ?').bind(pk.id).first()) throw new AppError(409, 'This passkey is already on an account.', 'exists');
  const name = cleanName(b.name) || passkeyName(c.req.header('user-agent') || '');
  await c.env.DB.prepare('INSERT INTO passkeys (id, user_id, public_key, alg, sign_count, transports, name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(pk.id, u.id, JSON.stringify(pk.jwk), pk.alg, pk.counter, JSON.stringify(pk.transports), name, now()).run();
  await recordSecurity(c.env, u.id, 'passkey_added').catch(() => 0);
  return c.json({ ok: true, id: pk.id, name });
});
api.post('/account/passkeys/:id/rename', async (c) => {
  const u = requireUser(c), b = await c.req.json<{ name?: string }>().catch(() => ({} as any)), name = cleanName(b.name);
  if (!name) throw bad('Give the passkey a name.');
  await c.env.DB.prepare('UPDATE passkeys SET name = ? WHERE id = ? AND user_id = ?').bind(name, c.req.param('id'), u.id).run();
  return c.json({ ok: true });
});
api.post('/account/passkeys/:id/delete', async (c) => {
  const u = requireUser(c);
  await requireConfirmed(c);
  await requireMfa(c);   // A-02: removing a factor needs a factor (this one or another), never an emailed code alone
  const del = await c.env.DB.prepare('DELETE FROM passkeys WHERE id = ? AND user_id = ?').bind(c.req.param('id'), u.id).run();
  if (del.meta.changes) await recordSecurity(c.env, u.id, 'passkey_removed').catch(() => 0);
  return c.json({ ok: true });
});

// ----- two-factor sign-in (src/two-factor.ts): the same for every account, players and creators alike ---------------
/** A code from the authenticator or a recovery code, for changing two-factor itself. Used up when it is good. */
async function requireCode(c: Ctx, u: User, code: unknown) {
  if (!(await checkFactorCode(c.env, u.id, String(code || '')))) throw new AppError(401, 'That code is not right. Check the time on your phone, or use a recovery code.', 'bad_code');
}
// 1. a fresh confirmation, then a new secret to put in the authenticator app (a QR code of `uri`, or `secret` typed in)
api.post('/account/2fa/setup', async (c) => {
  const u = requireUser(c);
  if (u.totp_enabled_at) throw new AppError(409, 'Two-factor sign-in is already on.', 'already_on');
  await requireConfirmed(c);
  await requireMfaIfStrong(c);   // A-02: an account with a passkey adds an authenticator app only after using the passkey
  return c.json(await beginSetup(c.env, u, (await getSettings(c.env)).brand_name || DEFAULT_BRAND));
});
// 2. a code from the app proves it has the secret: two-factor is on, the recovery codes are shown once, and every other
//    sign-in (which never gave a code) ends
api.post('/account/2fa/enable', async (c) => {
  const u = requireUser(c), b = await c.req.json<{ code?: string }>().catch(() => ({} as any));
  if (u.totp_enabled_at) throw new AppError(409, 'Two-factor sign-in is already on.', 'already_on');
  await requireConfirmed(c);
  await requireMfaIfStrong(c);
  let codes: string[] | null = null;
  await checkFactorCode(c.env, u.id, String(b.code || '').replace(/\s/g, ''), now(), async (env, id, code, at) => (codes = await confirmSetup(env, id, code, at)));
  if (!codes) throw new AppError(400, 'That code is not right, or the setup expired. Check the time on your phone, or start again.', 'bad_code');
  // a change to how the account signs in, for the takeover pattern (src/safety.ts)
  await recordSecurity(c.env, u.id, 'two_factor_on').catch(() => 0);
  return c.json({ ok: true, recovery_codes: codes, ended: await endOtherSessions(c, u.id) });
});
api.post('/account/2fa/disable', async (c) => {
  const u = requireUser(c), b = await c.req.json<{ code?: string }>().catch(() => ({} as any));
  if (!u.totp_enabled_at) return c.json({ ok: true });
  await requireConfirmed(c);
  await requireCode(c, u, b.code);
  await disableTwoFactor(c.env, u.id);
  await recordSecurity(c.env, u.id, 'two_factor_off').catch(() => 0);
  return c.json({ ok: true });
});
api.post('/account/2fa/recovery-codes', async (c) => {
  const u = requireUser(c), b = await c.req.json<{ code?: string }>().catch(() => ({} as any));
  if (!u.totp_enabled_at) throw new AppError(409, 'Turn on two-factor sign-in first.', 'not_on');
  await requireConfirmed(c);
  await requireCode(c, u, b.code);
  return c.json({ ok: true, recovery_codes: await replaceRecoveryCodes(c.env, u.id) });
});

api.post('/auth/sessions/end-others', async (c) => {
  const u = requireUser(c);
  return c.json({ ok: true, ended: await endOtherSessions(c, u.id) });
});

api.post('/account/delete', async (c) => {
  const u = requireUser(c);
  await requireConfirmed(c);
  const blocker = await deleteBlocker(c.env, u);
  if (blocker) throw new AppError(409, blocker, 'cannot_delete');
  await deleteAccount(c.env, u.id);
  for (const sc of sessionCookies(c.env, c.req.raw, '', 0, c.get('site'))) c.header('set-cookie', sc, { append: true });
  return c.json({ ok: true });
});

// ----- marketplace -----------------------------------------------------------------------------
// ---- the catalogue -------------------------------------------------------------------------------
// Built for tens of thousands of games: every list is paged (limit and offset, with the total), and the home
// page gets all of its shelves in one request. "Playing now" counts players whose game page checked in during the last minute (src/play-clock.ts).
type ListOpts = { sort?: string; q?: string; tag?: string; price?: string; limit?: number; offset?: number; newSince?: number; by?: string; minRating?: number; shelf?: string; device?: string };
const ORDER: Record<string, string> = {
  new: 'p.published_at DESC',
  top: '(p.rating_sum + 3.5 * 3) * 1.0 / (p.rating_count + 3) DESC, p.rating_count DESC',
  played: 'p.plays DESC',
  playing: 'p.playing DESC, p.recent DESC, p.plays DESC',
  // the trending score (src/rankings.ts); admin-featured games go into today's picks instead of being pinned here
  trending: 'p.recent DESC, p.plays DESC, p.published_at DESC',
};
/** One page of live games. recent and playing are columns kept fresh by cron (src/catalog.ts), so the sort can use an
 *  index; the Top sort is read in order from its own index (migration 0030), which the planner would not choose by
 *  itself. Before that migration has run, the Top sort simply sorts. */
async function pageOf(c: Ctx, sort: string, w: string, order: string, args: unknown[], limit: number, offset: number) {
  const q = (hint: string) => c.env.DB.prepare(`SELECT p.*, u.name AS author FROM projects p${hint} JOIN users u ON u.id = p.owner_id WHERE ${w} ORDER BY ${order} LIMIT ? OFFSET ?`).bind(...args, limit, offset).all();
  if (sort !== 'top') return q('');
  try { return await q(' INDEXED BY projects_top'); }
  catch (e) { if (/no such index|no query solution/i.test(String((e as Error).message))) return q(''); throw e; }
}
async function listGames(c: Ctx, o: ListOpts) {
  const sort = ORDER[o.sort || ''] ? o.sort! : 'trending', q = (o.q || '').trim().slice(0, 60), tag = (o.tag || '').trim().toLowerCase().slice(0, 130);
  const limit = Math.max(1, Math.min(60, o.limit || 24)), offset = Math.max(0, Math.min(100000, o.offset || 0));
  const where = ["p.status = 'live'"], args: unknown[] = [];
  // which shelf (src/store-quality.ts): the main store by default; search and a creator's page show both shelves; the New
  // shelf on request. Games hidden by player reports are never listed.
  const shelf = o.shelf === 'new' || o.shelf === 'all' || o.shelf === 'main' ? o.shelf : q || o.by ? 'all' : 'main';
  where.push(shelfWhere(shelf, (await getSettings(c.env)).new_shelf !== false));
  // the title and tagline in every language the listing is in, so a game is found by its name in any of them
  if (q) { where.push("(p.title LIKE ? ESCAPE '\\' OR p.tagline LIKE ? ESCAPE '\\' OR p.tags LIKE ? ESCAPE '\\' OR (p.listing_i18n != '{}' AND EXISTS (SELECT 1 FROM json_each(p.listing_i18n) j WHERE json_extract(j.value, '$.title') LIKE ? ESCAPE '\\' OR json_extract(j.value, '$.tagline') LIKE ? ESCAPE '\\')))"); const like = '%' + q.replace(/[\\%_]/g, '\\$&') + '%'; args.push(like, like, like.toLowerCase(), like, like); }
  // tag can name several genres, comma separated: a game must carry all of them
  for (const one of tag.split(',').map((x) => x.trim()).filter(Boolean).slice(0, 5)) { where.push("p.tags LIKE ? ESCAPE '\\'"); args.push('%"' + one.replace(/[\\%_]/g, '\\$&') + '"%'); }
  if (o.price === 'free') where.push('p.price_cents = 0'); else if (o.price === 'paid') where.push('p.price_cents > 0'); else if (o.price === 'under5') { where.push(`p.price_cents > 0 AND ${PRICE_NOW_SQL} < 500`); args.push(now()); } else if (o.price === 'sale') { where.push('p.sale_price_cents > 0 AND p.sale_ends_at > ? AND p.sale_starts_at <= ? AND p.sale_price_cents < p.price_cents'); const t = now(); args.push(t, t); } else if (o.price === 'trial') where.push('p.price_cents > 0 AND p.trial_minutes > 0');
  if (o.minRating) { where.push('p.rating_count > 0 AND p.rating_sum >= ? * p.rating_count'); args.push(Math.max(1, Math.min(5, o.minRating))); }
  if (o.newSince) { where.push('p.published_at > ?'); args.push(o.newSince); }
  if (o.by) { where.push('p.owner_id = ?'); args.push(String(o.by).slice(0, 64)); }   // one creator's games
  // the games made for the visitor's kind of device (every game plays on computers; tablets and phones are its choice)
  const dev = deviceFilter(o.device);
  if (dev) { where.push(dev.sql); args.push(dev.arg); }
  const w = where.join(' AND ');
  // among free games, those that share their Open Implementation get a moderate lift (src/catalog.ts)
  const freeTrending = sort === 'trending' && o.price === 'free', boost = freeTrending ? (await getSettings(c.env)).open_impl_free_boost_percent : 0;
  const order = freeTrending ? freeTrendingOrder(boost) : ORDER[sort];
  // the Free shelf's boosted order, merged from two index-ordered lists instead of sorting every free game (src/catalog.ts)
  const merged = freeTrending ? freeTrendingQuery(boost, 'p.*, u.name AS author', 'projects p JOIN users u ON u.id = p.owner_id', w) : null;
  const [rows, total] = await Promise.all([
    merged ? c.env.DB.prepare(merged).bind(...freeTrendingArgs(args, limit, offset)).all() : pageOf(c, sort, w, order, args, limit, offset),
    c.env.DB.prepare(`SELECT COUNT(*) AS n FROM projects p WHERE ${w}`).bind(...args).first<{ n: number }>(),
  ]);
  const lang = c.req.query('lang');
  const badgeLang = lang && isLang(lang) ? lang : null;
  const badgeMap = await badgesForProjects(c.env.DB, rows.results.map((r: any) => r.id), badgeLang) as Map<string, any[]>;
  const games = rows.results.map((r: any) => ({ ...card(c.get('origin'), r), jam_badges: badgeMap.get(r.id) || [] })), n = total?.n || 0;
  return { games, total: n, next_offset: offset + games.length < n ? offset + games.length : null };
}
/**
 * Genres: the most used tags with how many live games carry each, and the covers of the three most played games
 * in each (for the category tiles). With `within`, only games carrying that tag count: its related genres.
 * Reads the 5,000 most played games, which is plenty to rank genres however big the catalogue grows.
 */
// Genre counts move slowly and are the same for everyone, so each isolate keeps them for a minute: the facets of every
// store request (and each data centre's cache refills) then read the 5,000 rows once a minute, not once a request.
const GENRE_TTL_MS = 60_000, genreMemo = new Map<string, { at: number; value: ReturnType<typeof readGenreCounts> }>();
function genreCounts(c: Ctx, top = 16, within = '') {
  const key = `${c.get('origin')}|${top}|${within}`, hit = genreMemo.get(key), t = now();
  if (hit && t - hit.at < GENRE_TTL_MS) return hit.value;
  if (genreMemo.size > 500) genreMemo.clear();
  const value = readGenreCounts(c, top, within);
  genreMemo.set(key, { at: t, value });
  value.catch(() => genreMemo.delete(key));
  return value;
}
async function readGenreCounts(c: Ctx, top: number, within: string) {
  const w = within ? " AND tags LIKE ? ESCAPE '\\'" : '', a = within ? ['%"' + within.replace(/[\\%_]/g, '\\$&') + '"%'] : [];
  const rows = await c.env.DB.prepare(`SELECT tags, cover_key, mature FROM projects WHERE status = 'live' AND hidden_at IS NULL${w} ORDER BY plays DESC LIMIT 5000`).bind(...a).all<{ tags: string; cover_key: string | null; mature: string }>();
  const counts = new Map<string, { n: number; covers: string[] }>(), origin = c.get('origin');
  for (const r of rows.results) for (const t of normalizeStoredTags(parseJson<string[]>(r.tags, []))) {
    if (t === within) continue;
    const e = counts.get(t) || { n: 0, covers: [] }; e.n++;
    if (r.cover_key && !r.mature && e.covers.length < 3) e.covers.push(media(origin, r.cover_key)!);   // category tiles never show an adults-only cover
    counts.set(t, e);
  }
  return [...counts.entries()].sort((a, b) => b[1].n - a[1].n).slice(0, top).map(([tag, e]) => ({ tag, group: tagGroup(tag), n: e.n, covers: e.covers }));
}
const num = (v: string | undefined) => (v && /^\d+$/.test(v) ? Number(v) : undefined);

// The same for everyone (nothing in it depends on who asks), so each data centre answers it from its cache for half a
// minute: browsing, search and the category pages then cost the database one read per address per half minute, not one
// per visitor. The genre facets alone read the 5,000 most played games.
api.get('/games', (c) => edgeCached(c, 30, async () => {
  const qy = (k: string) => c.req.query(k);
  const [list, genres] = await Promise.all([
    listGames(c, { sort: qy('sort'), q: qy('q'), tag: qy('tag'), price: qy('price'), limit: num(qy('limit')) || 60, offset: num(qy('offset')), newSince: num(qy('since')), by: qy('by'), minRating: Number(qy('rating')) || undefined, shelf: qy('shelf'), device: qy('device') }),
    num(qy('offset')) || qy('facets') === '0' ? Promise.resolve(null) : genreCounts(c),   // facets=0: just the games (instant search, shelves)
  ]);
  return c.json({ ...list, ...(genres && { tags: genres.map((g) => g.tag), genres }) });
}));

/** Every genre with its count and covers (the categories index), or one genre's numbers and related genres. */
api.get('/categories', (c) => edgeCached(c, 60, async () => { c.header('cache-control', 'public, max-age=60'); return c.json({ genres: await genreCounts(c, 200) }); }));
api.get('/categories/:tag', (c) => edgeCached(c, 30, async () => {
  const tag = c.req.param('tag').trim().toLowerCase().slice(0, 24), like = '%"' + tag.replace(/[\\%_]/g, '\\$&') + '"%', t = now();
  const [related, nums] = await Promise.all([
    genreCounts(c, 14, tag),
    c.env.DB.prepare(`SELECT COUNT(*) AS games, COALESCE(SUM(price_cents = 0), 0) AS free, COALESCE(SUM(published_at > ?), 0) AS new_week,
        COALESCE(SUM(playing), 0) AS playing
      FROM projects WHERE status = 'live' AND hidden_at IS NULL AND tags LIKE ? ESCAPE '\\'`).bind(t - 7 * 86400000, like).first<{ games: number; free: number; new_week: number; playing: number }>(),   // the games its list can show (audit L1)
  ]);
  c.header('cache-control', 'public, max-age=30');
  return c.json({ tag, games: nums?.games || 0, free: nums?.free || 0, new_week: nums?.new_week || 0, playing: nums?.playing || 0, related });
}));

/** Everything the home page shows, in one request: the spotlight, the shelves, the genres and the key numbers. */
/** Public, same for everyone: answered from this data centre's cache for a few seconds, so a rush does not reach D1. */
async function edgeCached(c: Ctx, seconds: number, make: () => Promise<Response>): Promise<Response> {
  const cache = (globalThis as any).caches?.default as Cache | undefined, key = new Request(new URL(c.req.url).toString(), { method: 'GET' });
  const hit = cache && await cache.match(key).catch(() => undefined);
  if (hit) return hit;
  const res = await make();
  if (cache && res.ok) {
    const copy = new Response(res.clone().body, res); copy.headers.set('cache-control', `public, max-age=${seconds}`); copy.headers.delete('set-cookie');
    c.executionCtx.waitUntil(cache.put(key, copy).catch(() => {}));
  }
  return res;
}

api.get('/home', (c) => edgeCached(c, 20, () => homeData(c)));
async function homeData(c: Ctx): Promise<Response> {
  const t = now(), weekAgo = t - 7 * 86400000, device = c.req.query('device');
  const [picks, trending, playing, fresh, newShelf, top, free, sale, genres, stats] = await Promise.all([
    currentPicks(c.env.DB, t),
    listGames(c, { sort: 'trending', limit: 16, device }),
    listGames(c, { sort: 'playing', limit: 12, device }),
    listGames(c, { sort: 'new', limit: 12, device }),
    // the New shelf: games still earning their place on the main store, the most played first
    listGames(c, { sort: 'trending', shelf: 'new', limit: 12, device }),
    listGames(c, { sort: 'top', limit: 12, device }),
    listGames(c, { sort: 'trending', price: 'free', limit: 12, device }),
    listGames(c, { sort: 'trending', price: 'sale', limit: 12, device }),
    genreCounts(c, 18),
    c.env.DB.prepare(`SELECT
        (SELECT COUNT(*) FROM projects WHERE status = 'live') AS games,
        (SELECT COUNT(*) FROM projects WHERE status = 'live' AND published_at > ?) AS new_week,
        ${(await getSettings(c.env)).play_clock_do ? `(SELECT COALESCE(SUM(live_players), 0) FROM game_online WHERE updated_at > ${t - CLOCK_ONLINE_FRESH_MS} AND ? > 0)` : "(SELECT COUNT(DISTINCT user_id) FROM plays WHERE env = 'live' AND seen_at > ? AND kind != 'verify')"} AS playing,
        (SELECT COUNT(DISTINCT owner_id) FROM projects WHERE status = 'live') AS creators`).bind(weekAgo, t - ONLINE_WINDOW_MS).first<{ games: number; new_week: number; playing: number; creators: number }>(),
  ]);
  const pickLang = c.req.query('lang');
  const pickBadges = await badgesForProjects(c.env.DB, picks.map((r: any) => r.id), pickLang && isLang(pickLang) ? pickLang : null) as Map<string, any[]>;
  c.header('cache-control', 'public, max-age=20');
  return c.json({
    stats: { games: stats?.games || 0, new_week: stats?.new_week || 0, playing: stats?.playing || 0, creators: stats?.creators || 0 },
    shelves: {
      // today's picks lead the page (chosen each day by the schedule, src/rankings.ts)
      picks: picks.map((r: any) => ({ ...card(c.get('origin'), r), jam_badges: pickBadges.get(r.id) || [] })),
      trending: trending.games, playing: playing.games.filter((g) => g.playing > 0), new: fresh.games, new_shelf: newShelf.games, top: top.games.filter((g) => g.rating_count > 0), free: free.games,
      // games on a limited-time sale right now (src/sales.ts)
      sale: sale.games,
    },
    genres,
  });
}

type GamePageProject = Project & { author: string; hidden_at: number | null };
async function liveGame(c: Ctx, slug: string): Promise<GamePageProject> {
  const p = await c.env.DB.prepare('SELECT p.*, u.name AS author FROM projects p JOIN users u ON u.id = p.owner_id WHERE p.slug = ?').bind(slug).first<GamePageProject>();
  const u = c.get('user');
  if (!p || (p.status !== 'live' && !(u && (u.id === p.owner_id || u.role === 'admin')) && !(await ownersOnly(c.env, p, u)))) throw notFound('That game is not available.');
  return p;
}

/** Reviews as the game page shows them: a reviewer whose profile is public gets a link to it (src/profiles.js). */
// reply: the creator's public reply (src/community.js); rid: the reviewer's id, only for the creator, who replies by it.
// ref and lang: what the page needs for Translate (src/review-translate.ts): the review's public handle, and the language
// the review and the reply are written in, read from their words ('' when there is nothing to translate).
async function withProfiles(db: D1Database, rows: Record<string, any>[], me?: string, mod = false) {
  const open = await publicIds(db, rows.map((r) => r.user_id)) as Set<string>;
  return rows.map((r) => ({
    rating: r.rating, body: r.body, at: r.updated_at, name: r.name, mine: !!me && r.user_id === me, profile: open.has(r.user_id) || r.user_id === me ? r.user_id : null,
    ref: r.ref ?? null, lang: detectTextLang(r.body || ''),
    reply: r.reply ? { ...r.reply, lang: detectTextLang(r.reply.body || '') } : null, ...(mod ? { rid: r.user_id } : {}),
  }));
}

/** A game whose page anyone may open: live, or announced on a coming soon page (src/wishlist.js). */
async function pageGame(c: Ctx, slug: string): Promise<GamePageProject> {
  const p = await c.env.DB.prepare('SELECT p.*, u.name AS author FROM projects p JOIN users u ON u.id = p.owner_id WHERE p.slug = ?').bind(slug).first<GamePageProject>();
  if (p && isComingSoon(p)) return p;
  return liveGame(c, slug);
}

api.get('/games/:slug', async (c) => {
  const p = await pageGame(c, c.req.param('slug')), u = c.get('user'), origin = c.get('origin');
  const [reviews, revTot, dist] = await Promise.all([
    c.env.DB.prepare('SELECT r.rating, r.body, r.created_at, r.updated_at, r.ref, u.name, r.user_id FROM reviews r JOIN users u ON u.id = r.user_id WHERE r.project_id = ? AND r.hidden = 0 ORDER BY r.updated_at DESC LIMIT 10').bind(p.id).all<Record<string, any>>(),
    c.env.DB.prepare('SELECT COUNT(*) AS n FROM reviews r JOIN users u ON u.id = r.user_id WHERE r.project_id = ? AND r.hidden = 0').bind(p.id).first<{ n: number }>(),
    c.env.DB.prepare('SELECT rating, COUNT(*) AS n FROM reviews WHERE project_id = ? AND hidden = 0 GROUP BY rating').bind(p.id).all<{ rating: number; n: number }>(),
  ]);
  let mine = null, played = false, owned = p.price_cents === 0, purchased = p.price_cents === 0, isMember = false, library: string | null = null, resume: { last_played: number; saved_at: number | null; resume: unknown } | null = null;
  if (u) {
    mine = await c.env.DB.prepare('SELECT rating, body FROM reviews WHERE project_id = ? AND user_id = ?').bind(p.id, u.id).first();
    played = !!(await c.env.DB.prepare("SELECT 1 FROM plays WHERE project_id = ? AND user_id = ? AND env = 'live' AND counted = 1 LIMIT 1").bind(p.id, u.id).first());
    owned = owned || u.id === p.owner_id || u.role === 'admin' || await owns(c.env, u.id, p.id);
    isMember = !!(await c.env.DB.prepare('SELECT 1 FROM project_members WHERE project_id = ? AND user_id = ?').bind(p.id, u.id).first());
    const bought = p.price_cents === 0 ? true : !!(await c.env.DB.prepare("SELECT 1 FROM purchases WHERE project_id = ? AND user_id = ? AND status IN ('paid', 'refunded', 'dispute_won', 'won_duplicate') LIMIT 1").bind(p.id, u.id).first());
    purchased = p.price_cents === 0 || bought;
    library = await libraryState(c.env.DB, u.id, p.id);
    // Played before: the page offers Continue (with where the game says the player is) instead of Play.
    const pg = await c.env.DB.prepare('SELECT last_at, resume, (SELECT MAX(updated_at) FROM saves s WHERE s.project_id = ?1 AND s.user_id = ?2) AS saved_at FROM player_games WHERE project_id = ?1 AND user_id = ?2').bind(p.id, u.id).first<{ last_at: number; resume: string | null; saved_at: number | null }>();
    if (pg && (pg.saved_at || pg.resume)) resume = { last_played: pg.last_at, saved_at: pg.saved_at, resume: parseJson(pg.resume, null) };
  }
  // a store page load for the creator's store funnel (src/analytics.ts); the creator's own and crawlers' are not counted
  if (p.status === 'live' && (!u || u.id !== p.owner_id) && !/bot|crawl|spider|preview|headless/i.test(c.req.header('user-agent') || '')) {
    {
      // a visit from a shared link or another site's embed card (src/share.ts) is counted apart as well
      const shared = ['share', 'embed'].includes(c.req.query('ref') || '') ? 1 : 0;
      // one view per visitor (the account, else the network) and game every 6 hours: refreshes do not count (audit L2)
      const who = u?.id || clientNet(c.req.raw), t = now();
      c.executionCtx.waitUntil((async () => {
        const fresh = await c.env.DB.prepare('INSERT INTO rate_limits (k, n, reset_at) VALUES (?1, 0, ?2) ON CONFLICT(k) DO UPDATE SET reset_at = ?2 WHERE reset_at < ?3').bind(`view:${p.id}:${who}`, t + 6 * 3600_000, t).run();
        if (!fresh.meta.changes) return;
        await c.env.DB.prepare('INSERT INTO game_daily (project_id, day, views, shared_views) VALUES (?, ?, 1, ?) ON CONFLICT(project_id, day) DO UPDATE SET views = views + 1, shared_views = shared_views + excluded.shared_views').bind(p.id, dayOf(t), shared).run();
      })().catch(() => {}));
    }
  }
  const s = await getSettings(c.env), st = owned ? null : await trialState(c.env, p, s, u?.id || null);
  // a free trial needs a confirmed email (src/trials.ts): the page asks for it before the player presses Try
  const trial = st && u ? { ...st, email_confirmed: await emailConfirmed(c.env, u.id) } : st;
  // the buyer's refund: whether the Refund button is enabled, and every reason it is not (src/refunds.ts)
  const refund = u && p.price_cents > 0 && u.id !== p.owner_id ? await gameRefundState(c.env, s, u.id, p.id) : null;
  // gifts (src/gifts.ts): the friends this player asked for this game, and the friends who asked this player for it
  const gift = u && !isGuestId(u.id) ? await gameGiftState(c.env, s, u.id, p) : null;
  const [v, on, jamBadges] = await Promise.all([
    p.live_version ? getVersion(c.env, p.id, p.live_version) : null,
    s.play_clock_do ? c.env.DB.prepare('SELECT live_players AS n FROM game_online WHERE project_id = ? AND updated_at > ?').bind(p.id, now() - CLOCK_ONLINE_FRESH_MS).first<{ n: number }>()
      : c.env.DB.prepare("SELECT COUNT(DISTINCT user_id) AS n FROM plays WHERE project_id = ? AND env = 'live' AND seen_at > ? AND kind != 'verify'").bind(p.id, now() - ONLINE_WINDOW_MS).first<{ n: number }>(),
    badgesForProject(c.env.DB, p.id, jamLang(c)),
  ]);
  return c.json({
    game: { ...card(origin, { ...p, playing: on?.n || 0 }), jam_badges: jamBadges, description: p.description, controls: p.controls, listing_i18n: listingLangs(p, ['title', 'tagline', 'description', 'controls'], (k) => media(origin, k)).i18n || {}, version: p.live_version, updated_at: v?.published_at || p.updated_at, screenshot: media(origin, v?.screenshot_key || null), owner_id: p.owner_id },
    jam_badges: jamBadges,
    reviews: await withProfiles(c.env.DB, await withReplies(c.env.DB, p.id, reviews.results), u?.id, !!u && (u.id === p.owner_id || u.role === 'admin')),
    can_collect: p.status === 'live' && !p.hidden_at,
    // the game's discussion board (src/community.js): off when the creator switched it off
    board_off: !!(p as any).board_off,
    // clips (src/clips.js): whether players can record this game, and its newest ones
    clips_open: clipsOpen(p), clips_off: !!(p as any).clips_off,
    reviews_total: revTot?.n || 0,
    rating_dist: [1, 2, 3, 4, 5].map((n) => dist.results.find((d) => d.rating === n)?.n || 0),
    my_review: mine, played, owned, purchased,
    can_review: !!u && u.id !== p.owner_id && !isMember && purchased && (p.price_cents > 0 ? played : (played || !s.review_requires_play)),
    is_owner: !!u && u.id === p.owner_id,
    playable: (p.status === 'live' || (p.status === 'offline' && !!p.owners_only && !p.copyright_hold && owned)) && !!p.live_version,
    // a paid game can be bought only while its creator is active and has given their payout details
    for_sale: p.price_cents > 0 && p.status === 'live' ? (await sellerOf(c.env, p.id)).ready : false,
    // the live version needs threads: the page must be cross-origin isolated to play it (web/src/lib.tsx useIsolation)
    isolated: p.live_isolation === 'require-corp',
    // a game announced before release (src/wishlist.js): its page has no Play button, and players wishlist it
    coming_soon: isComingSoon(p) ? { release_note: p.release_note || null, announced_at: p.coming_soon_at } : null,
    wished: u ? await isWished(c.env.DB, u.id, p.id) : false,
    can_wish: u ? await canWish(c.env.DB, u.id, p) : isComingSoon(p) || (p.status === 'live' && p.price_cents > 0),
    // whether the game is in this player's library: 'bought' (a paid game, from its purchase), 'added' (a free game they added) or null
    library,
    // where this player left off (null when they have nothing saved here): the page's Continue button
    continue: resume,
    // This buyer's purchase of it: the Refund button, enabled or greyed out with every reason (null without a paid purchase).
    refund,
    // Gifts between friends: null when gifts are off or the game is free; otherwise the open requests either way.
    gift,
    // Bundles the game is in (src/bundles.js), and the complete-the-set price this player gets when they own another game of one.
    bundles: p.price_cents > 0 && p.status === 'live' ? await bundlesOf(c.env.DB, p.id, u?.id || null, await bundleSettled(c.env)) : [],
    bundle_offer: u && !owned && p.price_cents > 0 ? await bundleOffer(c.env.DB, p, u.id, await bundleSettled(c.env), (await getSettings(c.env)).min_paid_price_cents) : null,
    // A paid game's free trial, for a player who has not bought it: minutes offered and the time this account has left.
    trial,
    // What the game needs from the player's browser; the page compares it with what this browser has before launch.
    // ...and the rest of what the build declares: languages, players, session, progress, accessibility, the age rating.
    // ...and the on-screen controls the player hands the game on touch screens.
    ...(v ? await ensureVersionMeta(c.env, v).then(({ compat, meta, controls }) => ({
      controls,
      compat: { requirements: compat.requirements, declared: compat.declared, download_bytes: compat.download_bytes },
      meta: { ...meta.meta, rating: meta.rating, languages: meta.languages.languages, languages_declared: meta.languages.declared, declared: meta.declared, multiplayer: meta.detected.multiplayer },
      // adults only: the page blurs the cover and asks the player to confirm before the game starts (POST /play enforces it)
      mature: matureOf(meta.meta.content).categories,
    })).catch(() => ({ controls: null, compat: null, meta: null, mature: matureList(p) })) : { controls: null, compat: null, meta: null, mature: matureList(p) }),
  });
});

api.get('/games/:slug/reviews', async (c) => {
  const p = await liveGame(c, c.req.param('slug')), u = c.get('user');
  const pg = parsePage((k) => c.req.query(k), 10, 50);
  const [rows, tot] = await Promise.all([
    c.env.DB.prepare('SELECT r.rating, r.body, r.created_at, r.updated_at, r.ref, u.name, r.user_id FROM reviews r JOIN users u ON u.id = r.user_id WHERE r.project_id = ? AND r.hidden = 0 ORDER BY r.updated_at DESC LIMIT ? OFFSET ?')
      .bind(p.id, pg.limit, pg.offset).all<Record<string, any>>(),
    c.env.DB.prepare('SELECT COUNT(*) AS n FROM reviews r JOIN users u ON u.id = r.user_id WHERE r.project_id = ? AND r.hidden = 0').bind(p.id).first<{ n: number }>(),
  ]);
  return c.json({
    reviews: await withProfiles(c.env.DB, await withReplies(c.env.DB, p.id, rows.results), u?.id, !!u && (u.id === p.owner_id || u.role === 'admin')),
    ...pageMeta(tot?.n || 0, pg.page, pg.per_page),
  });
});

// Translate under a review or the creator's reply (src/review-translate.ts): into the reader's site language, kept per
// language. Signed-out readers may translate too. Only a call that reaches a model counts against the reader's limit.
api.post('/games/:slug/reviews/:ref/translate', async (c) => {
  const p = await liveGame(c, c.req.param('slug')), u = c.get('user');
  const b = await c.req.json<{ part?: string; to?: string }>().catch(() => ({} as { part?: string; to?: string }));
  const part = b.part === 'reply' ? 'reply' : 'review', to = isLang(b.to) ? b.to : 'en';
  const row = part === 'review'
    ? await c.env.DB.prepare('SELECT user_id, body, updated_at FROM reviews WHERE ref = ? AND project_id = ? AND hidden = 0').bind(c.req.param('ref'), p.id).first<{ user_id: string; body: string; updated_at: number }>()
    : await c.env.DB.prepare('SELECT rr.user_id, rr.body, rr.updated_at FROM reviews r JOIN review_replies rr ON rr.project_id = r.project_id AND rr.user_id = r.user_id WHERE r.ref = ? AND r.project_id = ? AND r.hidden = 0').bind(c.req.param('ref'), p.id).first<{ user_id: string; body: string; updated_at: number }>();
  if (!row || !String(row.body || '').trim()) throw notFound('No such review.');
  const who = u?.id || clientNet(c.req.raw);
  const out = await translateReview(c.env, { projectId: p.id, userId: row.user_id, part, body: row.body, srcAt: row.updated_at }, to, async () => {
    if (!c.env.AI || c.env.DEPLOY_DRIVER === 'local' || !(await hasBudget(c.env, 'review_translate'))) {
      throw new AppError(503, 'Translation is not available right now. Try again later.', 'unavailable');
    }
    await rateLimit(c.env, 'reviewtr:' + who, 60, 3600);
    await rateLimit(c.env, 'reviewtr:game:' + p.id, 600, 3600);   // one game's page cannot spend the whole day's budget
  });
  return c.json({ text: out.text, from: out.from, to: out.to, same: !!out.same });
});

/** New guests from one network whose sessions count toward one game's plays in a day (audit D6). */
const GUEST_COUNTED_PER_DAY = 10;
async function startPlay(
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
  const tokKind = u.id === p.owner_id || u.role === 'admin' ? 'owner' : 'player', kind = rowKind || tokKind;
  const sid = trialBind?.playId || ('ps_' + rid(16)), t = trialBind?.startedAt ?? now(), trial = trialSeconds !== undefined;
  const trialUntil = trial ? (trialBind?.trialUntil ?? (t + trialSeconds * 1000)) : null;
  // An account's session is bound to the sign-in that started it (session-binding.js): it ends when that sign-in does.
  const login = isGuestId(u.id) ? null : await loginIdOf(c.req.raw);
  const ua = (c.req.header('user-agent') || '').slice(0, 200) || null;
  // The session, its start time, its device (this request's User-Agent) and a trial's end are all the platform's own record.
  const insertSql = trialBind?.playId
    ? 'INSERT OR IGNORE INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at, trial, trial_until, login_id, ua) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    : 'INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at, trial, trial_until, login_id, ua) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
  const insert = c.env.DB.prepare(insertSql)
    .bind(sid, p.id, version, envName, u.id, kind, t, t, trial ? 1 : 0, trialUntil, login, ua);
  // At scale (play_clock_do) the player's clock takes the new session at once: it never reads it back, and the game's
  // tally counts the day's sessions, so a start is one database write. Should the clock not answer, the start is
  // counted here and the clock reads the session when it first sees it.
  const s = await getSettings(c.env), clocked = s.play_clock_do && !!c.env.PLAY_CLOCK && !trial;
  const counts = kind === 'player' && envName === 'live';
  if (trialBind?.playId) {
    const ins = await insert.run();
    if (counts && ins.meta.changes > 0) await sessionStartStmt(c.env.DB, p.id, t).run();
  } else if (!clocked) {
    if (counts) await c.env.DB.batch([insert, sessionStartStmt(c.env.DB, p.id, t)]);
    else await insert.run();
  } else {
    await insert.run();
    const row = { id: sid, project_id: p.id, version, env: envName, user_id: u.id, kind, started_at: t, seen_at: null, seconds: 0, counted: 0, trial: 0, trial_seconds: 0, trial_until: null };
    const opened = await playClock(c.env, u.id).open(row, t).then(() => true, (e: unknown) => { console.error('clock open failed', String((e as Error)?.message || e)); return false; });
    if (counts && !opened) await sessionStartStmt(c.env.DB, p.id, t).run();
  }
  // A trial token lasts only as long as the trial time left (plus a little slack for the last heartbeat); a full one 30 minutes, renewed by the SDK (rt.ts).
  const exp = trial && trialUntil !== null ? Math.floor(trialUntil / 1000) + 20 : Math.floor(now() / 1000) + lifeS;
  const token = await signPlayToken({ g: p.id, e: envName, u: u.id, n: u.name, k: tokKind, s: sid, x: exp, ...(trial ? { tr: 1 } : {}) }, await playKey(c.env, p.id, envName));
  return { url: `${await gameUrl(c.env, c.get('origin'), p.id, envName)}?gcp_t=${token}`, isolated: (envName === 'live' ? p.live_isolation : p.preview_isolation) === 'require-corp', session: sid, clock: await clockTicket(c.env.SESSION_SECRET, sid, u.id, login), version, player: { id: u.id, name: u.name, guest: isGuestId(u.id) }, ...(trial ? { trial: { remaining_seconds: trialSeconds } } : {}) };
}

api.post('/games/:slug/play', async (c) => {
  const p = await liveGame(c, c.req.param('slug'));
  if (!p.live_version || (p.status !== 'live' && !(await ownersOnly(c.env, p, c.get('user'))))) throw new AppError(409, 'This game is offline.', 'offline');
  const body = await c.req.json<{ confirm_mature?: boolean; launch_key?: string }>().catch(() => ({} as { confirm_mature?: boolean; launch_key?: string }));
  // An adults-only game starts only after the player has seen the warning and confirmed (the game page sends confirm_mature).
  if ((await liveMature(c.env, p)).length) {
    if (body.confirm_mature !== true) throw new AppError(428, 'This game is for adults only. Confirm that you are 18 or older and want to see its content.', 'mature_confirm');
  }
  // "Require login to play" is enforced here, where play sessions are signed: with it on (the default) only accounts get
  // one, free games included. With it off, a visitor without an account plays a free game as a guest; paid games always need an account
  // (buying and free trials belong to one). Every service the game then calls checks the setting again (routes/rt.ts).
  if (!c.get('user')) {
    const s = await getSettings(c.env);
    if (s.require_login_to_play) throw new AppError(401, 'Sign in to play.', 'unauthenticated');
    if (p.price_cents > 0) throw new AppError(401, 'Sign in to buy or try this game.', 'unauthenticated');
    // Every visitor without a cookie becomes a new guest with its own save quota, so new guests are limited per network:
    // plenty for a carrier address shared by thousands of phones (carrier-grade NAT, common in much of Asia, Africa and
    // South America), too few to fill the database with throwaway guests. A returning guest is limited by its own id,
    // like an account, so busy neighbours on the same address never use up its play starts.
    const g = await guestIdentity(c.env, c.req.raw);
    if (g.cookie) await rateLimit(c.env, 'guestnew:' + clientNet(c.req.raw), 60, 3600);
    else await rateLimit(c.env, 'guestplay:' + g.id, 240, 3600);
    if (g.cookie) c.header('set-cookie', g.cookie, { append: true });
    // New guests from one network count toward a game's plays and rankings only up to GUEST_COUNTED_PER_DAY a day
    // (audit D6): past that they still play, but their sessions are not counted ('guest_extra').
    const counted = !g.cookie || await underLimit(c.env, `guestcount:${clientNet(c.req.raw)}:${p.id}`, GUEST_COUNTED_PER_DAY, 86400);
    return c.json(await startPlay(c, p, 'live', p.live_version, { id: g.id, name: g.name, role: 'player' } as unknown as User, undefined, GUEST_SESSION_S, counted ? undefined : 'guest_extra'));
  }
  const u = requireUser(c);
  await rateLimit(c.env, 'play:' + u.id, 240, 3600);
  if (p.price_cents > 0 && u.id !== p.owner_id && u.role !== 'admin' && !(await owns(c.env, u.id, p.id))) {
    // Not bought: a free trial if the game offers one and this account has time left, otherwise the purchase prompt.
    const login = await loginIdOf(c.req.raw);
    const ua = (c.req.header('user-agent') || '').slice(0, 200) || null;
    const tr = await beginTrial(c.env, p, await getSettings(c.env), u.id, { launchKey: body.launch_key, version: p.live_version, loginId: login, ua });
    return c.json(await startPlay(c, p, 'live', p.live_version, u, tr.remaining_seconds, PLAY_SESSION_S, undefined, tr.play_id ? { playId: tr.play_id, startedAt: tr.started_at, trialUntil: tr.trial_until } : undefined));
  }
  const started = await startPlay(c, p, 'live', p.live_version, u);
  // a refund or chargeback that landed while this session was being started did not see it: closed and refused here
  if (p.price_cents > 0 && u.id !== p.owner_id && u.role !== 'admin' && await revokeIfUnowned(c.env, u.id, p.id, started.session))
    throw new AppError(402, 'Buy this game to play it.', 'purchase_required');
  // today's daily challenge: starting it keeps the player's streak going (src/challenges.js)
  const streak = await recordDailyPlay(c.env.DB, p.id, u.id).catch(() => null);
  return c.json({ ...started, ...(streak ? { daily_streak: streak.streak } : {}) });
});

// The signed-in player's own progress in one game (live). Only ever their own: the player comes from the session, not the request.
api.get('/games/:slug/progress', async (c) => {
  const u = requireUser(c), p = await liveGame(c, c.req.param('slug'));
  return c.json(await playerSummary(c.env.DB, scopeOf(p.id, 'live'), u.id));
});
// A game's devlog: news posts and patch notes, newest first (src/devlogs.js). Everyone can read a live game's.
const devlogErr = (e: unknown): never => { if (e instanceof DevlogError) throw new AppError((e as any).status, e.message, (e as any).code); throw e; };
api.get('/games/:slug/devlogs', async (c) => {
  const p = await pageGame(c, c.req.param('slug'));
  return c.json(await listDevlogs(c.env.DB, p.id, { before: c.req.query('before') || null, limit: Number(c.req.query('limit')) || undefined }));
});
// The owner writes, edits and deletes posts from the console; posting to a live game tells its players.
// Player profiles (src/profiles.js): shown to whom their owner chose; the owner edits theirs on the Account page.
const profileErr = (e: unknown): never => { if (e instanceof ProfileError) throw new AppError((e as any).status, e.message, (e as any).code); throw e; };
api.get('/players/:id', async (c) => {
  const u = c.get('user'), id = c.req.param('id'), origin = c.get('origin');
  const a = await access(c.env.DB, u?.id || null, id) as { state: string; user?: { id: string; name: string; created_at: number } };
  if (a.state === 'hidden' || !a.user) throw notFound('No such player.');
  const head = { id: a.user.id, name: a.user.name, joined_at: a.user.created_at, self: a.state === 'self' };
  // a private profile shows the name, and whether a friend request can be sent (src/social-rules.js relation)
  const rel = u && a.state !== 'self' ? await relation(c.env.DB, u.id, id) : null;
  if (a.state === 'private') return c.json({ ...head, private: true, relation: rel });
  const lang = jamLang(c);
  const [pr, jamBadges] = await Promise.all([
    profileOf(c.env.DB, id, { self: a.state === 'self', lang }) as Promise<any>,
    badgesForUser(c.env.DB, id, lang),
  ]);
  return c.json({ ...head, private: false, relation: rel, ...pr, jam_badges: jamBadges,
    showcase: pr.showcase.map((g: any) => ({ ...listingLangs(g, ['title', 'tagline'], (k) => media(origin, k)), id: g.id, slug: g.slug, title: g.title, tagline: g.tagline, cover: media(origin, g.cover_key), minutes: g.minutes, achievements: g.achievements, last_played: g.last_at || null, age: g.age || null })),
    reviews: pr.reviews.map((r: any) => ({ ...r, game: { slug: r.game.slug, title: r.game.title, cover: media(origin, r.game.cover_key) } })) });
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
  return c.json({ id: u.id, ...(await setSettings(c.env.DB, u.id, { visibility: b.visibility, bio: b.bio, showcase: b.showcase }).catch(profileErr)) });
});

// For you (src/recommend.js): picked from the player's own history; each card says why it is there.
api.get('/me/for-you', async (c) => {
  const u = requireUser(c), origin = c.get('origin');
  const picks = await forYou(c.env.DB, u.id, Math.min(24, Number(c.req.query('limit')) || 12)) as { id: string; score: number; reason: { kind: string; game?: string; tag?: string } }[];
  if (!picks.length) return c.json({ games: [] });
  const ids = [...new Set([...picks.map((x) => x.id), ...picks.map((x) => x.reason.game).filter(Boolean) as string[]])];
  const rows = (await c.env.DB.prepare(`SELECT p.*, u.name AS author FROM projects p JOIN users u ON u.id = p.owner_id WHERE p.id IN (${ids.map(() => '?').join(',')})`).bind(...ids).all<Record<string, any>>()).results;
  const by = new Map(rows.map((r) => [r.id, r]));
  c.header('cache-control', 'private, max-age=60');
  return c.json({ games: picks.filter((x) => by.has(x.id)).map((x) => {
    const src = x.reason.game ? by.get(x.reason.game) : null;
    return { ...card(origin, by.get(x.id)!), reason: { kind: x.reason.kind, ...(x.reason.tag ? { tag: x.reason.tag } : {}), ...(src ? { game: { slug: src.slug, title: src.title, ...listingLangs(src, ['title'], (k) => media(origin, k)) } } : {}) } };
  }) });
});
api.post('/me/for-you/:slug/dismiss', async (c) => {
  const u = requireUser(c), p = await c.env.DB.prepare('SELECT id FROM projects WHERE slug = ?').bind(c.req.param('slug')).first<{ id: string }>();
  if (!p) throw notFound('That game is not available.');
  return c.json(await dismiss(c.env.DB, u.id, p.id));
});

// Wishlists and coming soon pages (src/wishlist.js)
const wishErr = (e: unknown): never => { if (e instanceof WishError) throw new AppError((e as any).status, e.message, (e as any).code); throw e; };
api.post('/games/:slug/wishlist', async (c) => {
  const u = requireUser(c), p = await pageGame(c, c.req.param('slug'));
  await rateLimit(c.env, 'wish:' + u.id, 120, 3600);
  return c.json({ ok: true, ...(await addWish(c.env.DB, u.id, p).catch(wishErr)) });
});
api.delete('/games/:slug/wishlist', async (c) => {
  const u = requireUser(c), p = await c.env.DB.prepare('SELECT id FROM projects WHERE slug = ?').bind(c.req.param('slug')).first<{ id: string }>();
  if (!p) throw notFound('That game is not available.');
  return c.json({ ok: true, ...(await removeWish(c.env.DB, u.id, p.id)) });
});
api.get('/me/wishlist', async (c) => {
  const u = requireUser(c), origin = c.get('origin');
  const rows = await wishlistOf(c.env.DB, u.id) as Record<string, any>[];
  return c.json({ games: rows.map((r) => ({ ...card(origin, r), wished_at: r.wished_at, coming_soon: isComingSoon(r) ? { release_note: r.release_note || null } : null })) });
});
api.get('/coming-soon', (c) => edgeCached(c, 60, async () => {
  const origin = c.get('origin'), rows = await comingSoonGames(c.env.DB, Math.min(48, Number(c.req.query('limit')) || 12)) as Record<string, any>[];
  return c.json({ games: rows.map((r) => ({ ...card(origin, r), coming_soon: { release_note: r.release_note || null, wishlists: r.wishes } })) });
}));
const comingSoonView = async (c: Ctx, p: Project) => {
  const fresh = await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(p.id).first<Project>() || p;
  return { coming_soon: isComingSoon(fresh), release_note: fresh.release_note || null, coming_soon_at: fresh.coming_soon_at || null, released: !!fresh.published_at,
    issues: fresh.published_at ? [] : announceIssues(fresh), ...(await wishCount(c.env.DB, p.id, now() - 7 * 86400_000)), page: `${c.get('origin')}/g/${encodeURIComponent(fresh.slug)}` };
};
// Ask the platform to move a game from the New shelf to the main store (src/shelf-requests.ts).
api.post('/console/projects/:id/shelf-request', async (c) => {
  const u = requireUser(c), { p } = await accessProject(c.env, u, c.req.param('id'), 'edit_listing');
  await rateLimit(c.env, 'shelfreq:' + u.id, 10, 86400);
  const b = await c.req.json<{ note?: string }>().catch(() => ({} as { note?: string }));
  return c.json(await askShelf(c.env, u, p, b.note, c.get('origin')));
});

api.get('/console/projects/:id/coming-soon', async (c) => {
  const u = requireUser(c), { p } = await accessProject(c.env, u, c.req.param('id'), 'store_read');
  return c.json(await comingSoonView(c, p));
});
api.put('/console/projects/:id/coming-soon', async (c) => {
  const u = requireUser(c), { p } = await accessProject(c.env, u, c.req.param('id'), 'edit_listing');
  const b = await c.req.json<{ on?: boolean; release_note?: string | null }>().catch(() => ({} as { on?: boolean; release_note?: string | null }));
  const before = isComingSoon(p);
  if (b.on === true && !p.coming_soon_at && !announceIssues(p).length) await moderateListingBeforeComingSoon(c.env, p);
  await setComingSoon(c.env.DB, p, { on: typeof b.on === 'boolean' ? b.on : undefined, release_note: b.release_note }).catch(wishErr);
  const v = await comingSoonView(c, p);
  if (v.coming_soon !== before) await logEvent(c.env, p.id, v.coming_soon ? 'coming_soon' : 'coming_soon_off', v.coming_soon ? `Coming soon page is up${v.release_note ? ` (${v.release_note})` : ''}` : 'Coming soon page taken down', null, 'console');
  return c.json(v);
});

/** A request body of at most `max` bytes, read no further than that (audit L5), or a 413 with `tooBig`. */
async function bodyCapped(req: Request, max: number, tooBig: string): Promise<Uint8Array> {
  const b = await readCapped(req, max);
  if (!b) throw new AppError(413, tooBig, 'too_big');
  return b;
}
/** Removes a cover that was replaced, unless something else still uses the same file (a screenshot, another language). */
async function dropOldCover(env: Env, oldKey: string | null | undefined, newKey: string) {
  if (!oldKey || oldKey === newKey || !oldKey.startsWith('covers/')) return;
  const used = await env.DB.prepare('SELECT 1 FROM projects WHERE cover_key = ? OR portrait_key = ? OR instr(listing_i18n, ?) > 0 LIMIT 1').bind(oldKey, oldKey, oldKey).first();
  if (!used) await env.FILES.delete(oldKey).catch(() => {});
}

// The game's cover from the console (the agent sets it with update_project's cover): a png, jpg or webp under 2 MB,
// 16:9 at 1920x1080 ideally. It is the picture of the store card, the game page and a coming soon page.
api.get('/console/projects/:id/cover', async (c) => {
  const u = requireUser(c), { p } = await accessProject(c.env, u, c.req.param('id'), 'store_read');
  c.header('cache-control', 'private, no-store');
  const o = c.get('reqOrigin') || c.get('origin');
  return c.json({ cover: p.cover_key ? `${o}/api/media/${p.cover_key}` : null, designed: hasDesignedCover(p), video: p.cover_video_key ? `${o}/api/media/${p.cover_video_key}` : null,
    spec: { width: COVER.width, height: COVER.height, max_bytes: COVER.max_bytes }, video_spec: { max_bytes: MOTION.max_bytes, max_seconds: MOTION.max_seconds, min_width: MOTION.min_width, min_height: MOTION.min_height } });
});
// The moving cover (src/cover-motion.ts): an MP4, WebM or animated GIF that plays over the still cover. Played in the
// platform's browser and reviewed before it is kept; the agent sets it with update_project {cover_video}.
api.put('/console/projects/:id/cover-video', async (c) => {
  const u = requireUser(c), { p } = await accessProject(c.env, u, c.req.param('id'), 'edit_listing');
  await rateLimit(c.env, 'cover-video:' + u.id, 12, 3600);
  const bytes = await bodyCapped(c.req.raw, MOTION.max_bytes, `A cover video must be under ${MOTION.max_bytes / 1024 / 1024} MB.`);
  const r = await storeCoverVideo(c.env, p, bytes, c.get('origin'), u.name || u.id);
  return c.json({ video: `${c.get('reqOrigin') || c.get('origin')}/api/media/${r.key}`, kind: r.kind, width: r.width, height: r.height, seconds: r.seconds });
});
api.delete('/console/projects/:id/cover-video', async (c) => {
  const u = requireUser(c), { p } = await accessProject(c.env, u, c.req.param('id'), 'edit_listing');
  await removeCoverVideo(c.env, p, u.name || u.id);
  return c.json({ video: null });
});
api.put('/console/projects/:id/cover', async (c) => {
  const u = requireUser(c), { p } = await accessProject(c.env, u, c.req.param('id'), 'edit_listing');
  await rateLimit(c.env, 'cover:' + u.id, 30, 3600);
  const bytes = await bodyCapped(c.req.raw, COVER.max_bytes, 'The cover must be under 2 MB.');
  if (!bytes.length) throw bad('Choose an image to upload.');
  const size = imageSize(bytes);
  if (!size) throw bad('The cover must be a png, jpg or webp image.');
  const chk = checkCover(bytes);
  if (!chk.ok) throw bad(`The cover failed validation: ${chk.notes.join(' ')}`);
  await guardCover(c.env, p, bytes);   // a released game's new cover is reviewed as a release is (audit H5)
  const ext = size.type === 'jpeg' ? 'jpg' : size.type, ctype = size.type === 'jpeg' ? 'image/jpeg' : `image/${size.type}`;
  const key = `covers/${p.id}-${now().toString(36)}.${ext}`;
  await c.env.FILES.put(key, bytes, { httpMetadata: { contentType: ctype } });
  await c.env.DB.prepare('UPDATE projects SET cover_key = ?, updated_at = ? WHERE id = ?').bind(key, now(), p.id).run();
  await dropOldCover(c.env, p.cover_key, key);   // the replaced cover is not kept (audit L5)
  await logEvent(c.env, p.id, 'cover', 'Cover uploaded from the console', null, u.name || u.id).catch(() => {});
  return c.json({ cover: `${c.get('reqOrigin') || c.get('origin')}/api/media/${key}`, size: chk.size, notes: chk.notes });
});

// Daily and weekly challenges (src/challenges.js): today's game with the day's board and the viewer's streak, and the
// week's shared goal.
api.get('/challenges', async (c) => {
  const u = c.get('user') as User | undefined, origin = c.get('origin');
  const v = await challengesView(c.env.DB, u?.id) as any;
  const live = (g: any) => g && g.status === 'live' && !g.hidden_at;
  return c.json({
    daily: v.daily && live(v.daily.game) ? { ...v.daily, game: card(origin, v.daily.game) } : null,
    weekly: v.weekly && live(v.weekly.game) ? { ...v.weekly, game: card(origin, v.weekly.game) } : null,
    streak: v.streak,
  });
});

// Game jams and festivals (src/jams.js): anyone reads them; licensed creators host and enter; players of an entry vote.
const jamErr = (e: unknown): never => { if (e instanceof JamError) throw new AppError((e as any).status, e.message, (e as any).code); throw e; };
async function jamOf(c: Ctx) {
  const j = await jamBySlug(c.env.DB, c.req.param('slug')) as any;
  if (!j || (j.status === 'cancelled' && !(c.get('user') && ((c.get('user') as User).id === j.host_id || (c.get('user') as User).role === 'admin')))) throw notFound('No such jam.');
  return j;
}
// The visitor's interface language, for language regions: ?lang= (the web app sends it), else the gcp_lang cookie, else
// the browser's Accept-Language.
const jamLang = (c: Ctx) => { const q = c.req.query('lang'); return q && isLang(q) ? q : pageLang(c.req.raw); };
// events in the visitor's language (src/jam-i18n.js): the translation when there is one, else the original
const jamTranslator = (env: Env) => (system: string, data: string, check: (text: string) => unknown) => writeChecked(env, 'event_translate', system, data, check);
async function localJams<T extends { id: string }>(c: Ctx, views: T[], lang: string | null): Promise<T[]> {
  if (!lang || !views.length) return views;
  const tr = await jamTranslations(c.env.DB, views.map((v) => v.id));
  return views.map((v) => jamLocalize(v, tr.get(v.id), lang) as T);
}
api.get('/jams', async (c) => {
  const u = c.get('user') as User | undefined, lang = jamLang(c);
  const l = await listJams(c.env.DB, undefined, { lang, id: u?.id, role: u?.role }) as { current: any[]; past: any[] };
  return c.json({ current: await localJams(c, l.current, lang), past: await localJams(c, l.past, lang) });
});
// edge-cached per address, so it reads only ?lang= (a cookie would hand one language's copy to everyone)
api.get('/jams/featured', (c) => edgeCached(c, 60, async () => {
  const lang = c.req.query('lang') || null, validLang = lang && isLang(lang) ? lang : null;
  const f = await featuredNow(c.env.DB, undefined, undefined, lang) as any;
  if (!f) return c.json({ jam: null, games: [], prizes: [] });
  const [jamArr, prizes, badgeMap] = await Promise.all([
    localJams(c, [f.jam], validLang),
    prizesOf(c.env.DB, f.jam.id, validLang),
    badgesForProjects(c.env.DB, f.games.map((r: any) => r.id), validLang) as Promise<Map<string, any[]>>,
  ]);
  return c.json({
    jam: jamArr[0],
    games: f.games.map((r: any) => ({ ...card(c.get('origin'), r), jam_badges: badgeMap.get(r.id) || [] })),
    prizes,
  });
}));
api.post('/jams', async (c) => {
  const u = requireUser(c);
  await rateLimit(c.env, 'jamhost:' + u.id, 10, 86400);
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const j = await hostJam(c.env.DB, u.id, b).catch(jamErr);
  // translated in the background; a language that fails is retried by the scheduled job, and shows the original meanwhile
  if (await jamQueue(c.env.DB, j)) { const work = translateJam(c.env.DB, j, jamTranslator(c.env)).catch(() => {}); try { c.executionCtx.waitUntil(work); } catch { await work; } }
  return c.json({ ok: true, id: j.id, slug: j.slug, url: `${c.get('origin')}/jams/${j.slug}` });
});
api.patch('/jams/:slug', async (c) => {
  const u = requireUser(c), j = await jamOf(c);
  await rateLimit(c.env, 'jamupdate:' + u.id, 60, 3600);
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const updated = await updateJam(c.env.DB, j, u, b).catch(jamErr);
  return c.json({ ok: true, jam: (await localJams(c, [publicView(updated, u.id)], jamLang(c)))[0] });
});
api.get('/jams/:slug', async (c) => {
  const j = await jamOf(c), u = c.get('user') as User | undefined, origin = c.get('origin'), lang = jamLang(c);
  if (u && j.featured && j.kind === 'festival') {
    await evaluatePlayerPlayClockBadges(c.env, j.id, u.id).catch(() => null);
  }
  const view = (await localJams(c, [publicView(j, u?.id)], lang))[0] as any;
  const [list, prizes, badges, frozenSnapshot, myPass, opts, rawWarmUp] = await Promise.all([
    entriesOf(c.env.DB, j, u?.id, undefined, { lang }) as Promise<any[]>,
    prizesOf(c.env.DB, j.id, lang),
    badgesForJam(c.env.DB, j.id, lang),
    frozenSnapshotOf(c.env.DB, j),
    u
      ? c.env.DB.prepare('SELECT id, jam_id, user_id, project_id, status, issued_at, expires_at FROM jam_publish_passes WHERE jam_id = ? AND user_id = ? LIMIT 1')
          .bind(j.id, u.id).first()
      : Promise.resolve(null),
    u ? entryOptions(c.env.DB, j, u.id) : Promise.resolve(null),
    u && view.phase === 'voting' ? warmUpQueue(c.env.DB, j, u.id) : Promise.resolve(null),
  ]);
  const entryBadgeMap = await badgesForProjects(c.env.DB, list.map((e: any) => e.game.id), lang) as Map<string, any[]>;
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
    entries: list.map((e: any) => ({ ...e, game: { ...card(origin, e.game), jam_badges: e.badges || entryBadgeMap.get(e.game.id) || [] } })),
    prizes,
    badges,
    frozen_snapshot: frozenSnapshot,
    warm_up: warmUp,
    my_pass: myPass || null,
    ...(opts ? { eligible: opts.eligible, blocked: opts.blocked, my_entries: opts.entered, owner_only: opts.owner_only, free_entry_only: opts.free_entry_only } : {}),
    limits: { min_votes: JAM_LIMITS.min_votes, entries_per_creator: JAM_LIMITS.entries_per_creator },
  });
});
api.post('/jams/:slug/pass', async (c) => {
  const u = requireUser(c), j = await jamOf(c);
  await rateLimit(c.env, 'jampass:' + u.id, 10, 86400);
  await rateLimit(c.env, 'jampassnet:' + clientNet(c.req.raw), 30, 86400);
  const b = await c.req.json<{ age_18_confirmed?: unknown }>().catch(() => ({} as { age_18_confirmed?: unknown }));
  await checkDeletedAbuse(c.env.DB, u.id, now(), { secret: c.env.SESSION_SECRET }).catch((e: unknown) => {
    if (e instanceof CouponError) {
      const code = (e as any).code;
      const msg = code === 'abuse_blocked'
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
  const u = requireUser(c), j = await jamOf(c);
  await rateLimit(c.env, 'jamreport:' + u.id, 20, 86400);
  const b = await c.req.json<{ reason?: unknown; detail?: unknown }>().catch(() => ({} as { reason?: unknown; detail?: unknown }));
  return c.json(await reportJam(c.env.DB, j, u.id, String(b.reason || ''), String(b.detail || '')).catch(jamErr));
});
// the host's review of the translations (src/jam-i18n.js): the host or an admin reads, rewrites or retranslates
async function jamHostOf(c: Ctx) {
  const u = requireUser(c), j = await jamOf(c);
  if (u.id !== j.host_id && u.role !== 'admin') throw new AppError(403, 'Only the host can change the translations.', 'forbidden');
  if (j.status === 'cancelled') throw new AppError(409, 'This event is cancelled.', 'cancelled');
  return { u, j };
}
const i18nErr = (e: unknown): never => { if (e instanceof I18nError) throw new AppError((e as any).status, e.message, (e as any).code); throw e; };
api.get('/jams/:slug/i18n', async (c) => { const { j } = await jamHostOf(c); return c.json(await jamI18nView(c.env.DB, j)); });
api.put('/jams/:slug/i18n/:lang', async (c) => {
  const { u, j } = await jamHostOf(c);
  await rateLimit(c.env, 'jami18n:' + u.id, 120, 3600);
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  return c.json(await jamSaveTranslation(c.env.DB, j, c.req.param('lang'), b).catch(i18nErr));
});
api.post('/jams/:slug/i18n/:lang/retranslate', async (c) => {
  const { j } = await jamHostOf(c);
  await rateLimit(c.env, 'jamretranslate:' + j.id, 5, 86400);   // each event: 5 fresh translations a day
  const lang = c.req.param('lang');
  await jamResetTranslation(c.env.DB, j, lang).catch(i18nErr);
  const work = jamTranslateOne(c.env.DB, j, lang, jamTranslator(c.env)).catch(() => {});
  try { c.executionCtx.waitUntil(work); } catch { await work; }
  return c.json({ ok: true, status: 'pending' });
});
api.delete('/jams/:slug', async (c) => {
  const u = requireUser(c), j = await jamOf(c);
  return c.json(await cancelJam(c.env.DB, j, u).catch(jamErr));
});
api.post('/jams/:slug/entries', async (c) => {
  const u = requireUser(c), j = await jamOf(c);
  const b = await c.req.json<{ project?: string }>().catch(() => ({} as { project?: string }));
  const p = b.project ? await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(String(b.project)).first<Project>() : null;
  if (p && p.owner_id !== u.id) {
    // Align collaboration permissions with jams.js entryOptions/submit: official prize events are strictly owner-only;
    // community/non-prize events allow collaborators with the publish switch (src/collab-core.ts).
    const acc = await accessFor(c.env, u, p);
    if (!acc) throw new AppError(404, 'Enter one of your own games.', 'not_found');
    if (await isOfficialPrizeEvent(c.env.DB, j)) throw new AppError(403, 'Only the project owner can enter an official prize event.', 'owner_only');
    if (!can(acc, 'publish')) throw new AppError(403, 'Entering this game needs the publish permission on the project.', 'forbidden');
  }
  const r = await submit(c.env.DB, j, u.id, p, undefined).catch(jamErr);
  if (p && j.featured && j.allow_free_entry) {
    await consumePassForSubmission(c.env, j.id, p.owner_id, p.id).catch(() => false);
  }
  if (p) await logEvent(c.env, p.id, 'jam', `Entered ${j.kind === 'festival' ? 'festival' : 'jam'}: ${j.title}`, null, u.id === p.owner_id ? 'console' : (u.name || u.id));
  return c.json({ ok: true, ...r });
});
api.delete('/jams/:slug/entries/:pid', async (c) => {
  const u = requireUser(c), j = await jamOf(c), pid = c.req.param('pid');
  const r = await withdraw(c.env.DB, j, u.id, pid).catch(jamErr) as { entered: boolean; unpublished?: boolean; pass_revoked?: string };
  if (r.unpublished) await undeployGame(c.env, pid, 'live').catch(() => 0);
  return c.json(r);
});
api.put('/jams/:slug/votes/:pid', async (c) => {
  const u = requireUser(c), j = await jamOf(c), pid = c.req.param('pid');
  await rateLimit(c.env, 'jamvote:' + u.id, 300, 3600);
  const b = await c.req.json<{ scores?: Record<string, number> }>().catch(() => ({} as { scores?: Record<string, number> }));
  const ip = c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for')?.split(',')[0]?.trim() || '';
  const ua = c.req.header('user-agent') || '';
  const r = await vote(c.env.DB, j, u.id, pid, b.scores, undefined, { ip, ua, enforceWarmUp: !!j.featured }).catch(jamErr);
  const br = j.featured ? await evaluatePlayerPlayClockBadges(c.env, j.id, u.id).catch(() => ({ awarded: [] as string[] })) : { awarded: [] as string[] };
  return c.json({ ...r, ...(br.awarded.length ? { badges_awarded: br.awarded } : {}) });
});

// Creator replies to reviews and each game's community board (src/community.js).
const communityErr = (e: unknown): never => { if (e instanceof CommunityError) throw new AppError((e as any).status, e.message, (e as any).code); throw e; };
const viewerOf = (c: Ctx) => { const u = c.get('user'); return u && !isGuestId(u.id) ? { id: u.id, role: u.role } : null; };
const boardGame = async (c: Ctx) => {
  const p = await c.env.DB.prepare('SELECT * FROM projects WHERE slug = ?').bind(c.req.param('slug')).first<any>(), v0 = viewerOf(c);
  // a member with store and community edit moderates the game's board, review replies, clips and levels as its creator
  // does (src/community.js isMod); other members and players do not
  const mod = !!v0 && !!p && v0.id !== p.owner_id && v0.role !== 'admin' && can(await accessFor(c.env, v0, p), 'community');
  const v = v0 && mod ? { ...v0, mod: true } : v0;
  if (!p || p.status === 'removed' || (p.status !== 'live' && !(v && (v.id === p.owner_id || v.role === 'admin' || mod)))) throw notFound('No such game.');
  return { p, v };
};
api.put('/games/:slug/reviews/:uid/reply', async (c) => {
  requireUser(c); const { p, v } = await boardGame(c), b = await c.req.json<{ body?: string }>().catch(() => ({} as { body?: string }));
  return c.json(await replyToReview(c.env.DB, p, v, c.req.param('uid'), b.body).catch(communityErr));
});
api.delete('/games/:slug/reviews/:uid/reply', async (c) => { requireUser(c); const { p, v } = await boardGame(c); return c.json(await removeReviewReply(c.env.DB, p, v, c.req.param('uid')).catch(communityErr)); });
api.get('/games/:slug/board', async (c) => {
  c.header('cache-control', 'private, no-store');
  const { p, v } = await boardGame(c), pg = parsePage((k) => c.req.query(k), 20, 50);
  return c.json(await boardThreads(c.env.DB, p, v, { offset: pg.offset, limit: pg.limit }));
});
api.post('/games/:slug/board', async (c) => {
  requireUser(c); const { p, v } = await boardGame(c), b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  return c.json(await startThread(c.env.DB, p, v, b).catch(communityErr));
});
api.put('/games/:slug/board', async (c) => {
  requireUser(c); const { p, v } = await boardGame(c), b = await c.req.json<{ on?: boolean }>().catch(() => ({} as { on?: boolean }));
  return c.json(await setBoard(c.env.DB, p, v, b.on !== false).catch(communityErr));
});
api.get('/games/:slug/board/:id', async (c) => {
  c.header('cache-control', 'private, no-store');
  const { p, v } = await boardGame(c);
  return c.json(await boardThread(c.env.DB, p, v, c.req.param('id')).catch(communityErr));
});
api.post('/games/:slug/board/:id', async (c) => {
  requireUser(c); const { p, v } = await boardGame(c), b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  return c.json(await boardReply(c.env.DB, p, v, c.req.param('id'), b).catch(communityErr));
});
api.patch('/games/:slug/board/posts/:id', async (c) => {
  requireUser(c); const { p, v } = await boardGame(c), b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  return c.json(await editPost(c.env.DB, p, v, c.req.param('id'), b).catch(communityErr));
});
api.delete('/games/:slug/board/posts/:id', async (c) => { requireUser(c); const { p, v } = await boardGame(c); return c.json(await removePost(c.env.DB, p, v, c.req.param('id')).catch(communityErr)); });
api.put('/games/:slug/board/posts/:id/moderate', async (c) => {
  requireUser(c); const { p, v } = await boardGame(c), b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  return c.json(await moderatePost(c.env.DB, p, v, c.req.param('id'), b).catch(communityErr));
});
api.post('/games/:slug/board/posts/:id/report', async (c) => {
  requireUser(c); const { p, v } = await boardGame(c), b = await c.req.json<{ reason?: string }>().catch(() => ({} as { reason?: string }));
  await rateLimit(c.env, 'boardreport:' + v!.id, 30, 3600);
  return c.json(await reportPost(c.env.DB, p, v, c.req.param('id'), String(b.reason || '')).catch(communityErr));
});

// Exporting a verified version as a YouTube Playables package (src/youtube-export.ts, src/youtube-check.js).
api.get('/console/projects/:id/export/youtube', async (c) => {
  const u = requireUser(c), p = await ownedProject(c.env, u, c.req.param('id'));
  c.header('cache-control', 'private, no-store');
  const n = Number(c.req.query('version')) || null, plan = await planExport(c.env, p, c.get('origin'), n);
  return c.json({ version: plan.v.n, live: plan.v.n === p.live_version, status: plan.v.status, ...plan.result, platform_files: plan.platform.size });
});
api.get('/console/projects/:id/export/youtube/download', async (c) => {
  const u = requireUser(c), p = await ownedProject(c.env, u, c.req.param('id'));
  await rateLimit(c.env, 'ytexport:' + u.id, 30, 3600);
  const n = Number(c.req.query('version')) || null, plan = await planExport(c.env, p, c.get('origin'), n);
  if (plan.result.blockers.length) throw new AppError(409, plan.result.blockers[0].message, plan.result.blockers[0].code);
  await logEvent(c.env, p.id, 'export', 'Exported as a YouTube Playables package', plan.v.n, u.name || u.id).catch(() => {});
  return new Response(exportZip(c.env, p, c.get('origin'), plan), { headers: {
    'content-type': 'application/zip', 'content-disposition': `attachment; filename="${p.slug}-v${plan.v.n}-youtube-playables.zip"`, 'cache-control': 'no-store',
  } });
});

// Clips (src/clips.js): short recordings players make while playing, stored in R2 and shared by link.
const clipErr = (e: unknown): never => { if (e instanceof ClipError) throw new AppError((e as any).status, e.message, (e as any).code); throw e; };
const clipView = (origin: string, x: any) => ({ ...x, video: `${origin}/api/clips/${x.id}/video` });
api.get('/games/:slug/clips', async (c) => {
  const { p, v } = await boardGame(c);
  return c.json({ clips: (await clipsOf(c.env.DB, p.id, v?.id || null, 12)).map((x) => clipView(c.get('origin'), x)), open: clipsOpen(p) });
});
// the video itself, as the body (content-type video/webm or video/mp4); ?ms= its length, ?title= optional
api.post('/games/:slug/clips', async (c) => {
  requireUser(c); const { p, v } = await boardGame(c);
  if (!v) throw new AppError(401, 'Sign in to save clips.', 'unauthenticated');
  await rateLimit(c.env, 'clip:' + v.id, 10, 600);
  const body = await bodyCapped(c.req.raw, CLIP_LIMITS.bytes, 'A clip can be at most 25 MB.');
  const row = await prepareClip(c.env.DB, v.id, p, { type: c.req.header('content-type'), head: body.subarray(0, 16), bytes: body.byteLength, ms: c.req.query('ms'), title: c.req.query('title') }).catch(clipErr);
  await c.env.FILES.put(row.r2_key, body, { httpMetadata: { contentType: row.type } });
  await addClip(c.env.DB, row);
  return c.json({ clip: clipView(c.get('origin'), (await getClip(c.env.DB, row.id, v.id))!) });
});
api.put('/games/:slug/clips', async (c) => {
  requireUser(c); const { p, v } = await boardGame(c), b = await c.req.json<{ on?: boolean }>().catch(() => ({} as { on?: boolean }));
  if (!v || (v.id !== p.owner_id && v.role !== 'admin' && !('mod' in v))) throw new AppError(403, 'Only the game\'s creator can turn clips off.', 'forbidden');
  await setClipsOff(c.env.DB, p.id, b.on === false);
  return c.json({ clips_off: b.on === false });
});
api.get('/me/clips', async (c) => { const u = requireUser(c); c.header('cache-control', 'private, no-store'); return c.json({ clips: (await myClips(c.env.DB, u.id)).map((x) => clipView(c.get('origin'), x)), max: CLIP_LIMITS.per_user }); });
api.get('/clips/:id', async (c) => {
  c.header('cache-control', 'private, no-store');
  const v = viewerOf(c), x = await getClip(c.env.DB, c.req.param('id'), v?.id || null, v?.role === 'admin');
  if (!x) throw notFound('No such clip.');
  const who = v?.id || clientNet(c.req.raw) || 'anon';
  if (!x.mine && await rateLimit(c.env, `clipview:${x.id}:${who}`, 1, 3600).then(() => true, () => false)) await countView(c.env.DB, x.id);
  return c.json({ clip: clipView(c.get('origin'), x) });
});
api.get('/clips/:id/video', async (c) => {
  const v = viewerOf(c), x = await getClip(c.env.DB, c.req.param('id'), v?.id || null, v?.role === 'admin');
  if (!x) throw notFound('No such clip.');
  const key = `clips/${x.id}.${x.type === 'video/mp4' ? 'mp4' : 'webm'}`, range = c.req.header('range');
  const obj = await c.env.FILES.get(key, range ? { range: c.req.raw.headers } : {});
  if (!obj) throw notFound('No such clip.');
  // revalidated on every play (a 304 is cheap), so a clip that was hidden or deleted stops at once (audit L4)
  const h: Record<string, string> = { 'content-type': x.type, 'accept-ranges': 'bytes', 'cache-control': x.hidden ? 'private, no-store' : 'private, no-cache', etag: obj.httpEtag,
    'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox" };
  const r = (obj as R2ObjectBody & { range?: { offset?: number; length?: number } }).range;
  if (range && r && typeof r.offset === 'number') {
    const len = r.length ?? obj.size - r.offset;
    h['content-range'] = `bytes ${r.offset}-${r.offset + len - 1}/${obj.size}`; h['content-length'] = String(len);
    return new Response(obj.body, { status: 206, headers: h });
  }
  h['content-length'] = String(obj.size);
  return new Response(obj.body, { headers: h });
});
api.delete('/clips/:id', async (c) => {
  const u = requireUser(c), key = await deleteClip(c.env.DB, c.req.param('id'), u.id, u.role === 'admin').catch(clipErr);
  await c.env.FILES.delete(key).catch(() => {});
  return c.json({ ok: true });
});
api.put('/clips/:id/hidden', async (c) => {
  const u = requireUser(c), b = await c.req.json<{ hidden?: boolean }>().catch(() => ({} as { hidden?: boolean }));
  await setClipHidden(c.env.DB, c.req.param('id'), u.id, b.hidden !== false, u.role === 'admin').catch(clipErr);
  return c.json({ ok: true });
});
api.post('/clips/:id/report', async (c) => {
  const u = requireUser(c); if (isGuestId(u.id)) throw new AppError(401, 'Sign in to report.', 'unauthenticated');
  const b = await c.req.json<{ reason?: string }>().catch(() => ({} as { reason?: string }));
  await rateLimit(c.env, 'clipreport:' + u.id, 30, 3600);
  return c.json(await reportClip(c.env.DB, c.req.param('id'), u.id, String(b.reason || '')).catch(clipErr));
});

// Player-made levels (src/levels.js): the shelf on the game page. Games publish them through GCP.levels (src/routes/rt.ts).
const levelErr = (e: unknown): never => { if (e instanceof LevelError) throw new AppError((e as any).status, e.message, (e as any).code); throw e; };
const liveManifest = async (c: Ctx, p: any) => p.live_version ? (await c.env.DB.prepare('SELECT manifest FROM versions WHERE project_id = ? AND n = ?').bind(p.id, p.live_version).first<{ manifest: string | null }>())?.manifest ?? null : null;
api.get('/games/:slug/levels', async (c) => {
  const { p, v } = await boardGame(c), m = await liveManifest(c, p);
  c.header('cache-control', 'private, no-store');
  const r = await listLevels(c.env.DB, p.id, 'live', { sort: c.req.query('sort'), offset: Number(c.req.query('offset') || 0), me: v?.id || null });
  return c.json({ ...r, supported: supportsLevels(m), open: levelsOpen(p, m), off: !!p.levels_off });
});
api.put('/games/:slug/levels', async (c) => {
  requireUser(c); const { p, v } = await boardGame(c), b = await c.req.json<{ on?: boolean }>().catch(() => ({} as { on?: boolean }));
  if (!v || (v.id !== p.owner_id && v.role !== 'admin' && !('mod' in v))) throw new AppError(403, 'Only the game\'s creator can turn level sharing off.', 'forbidden');
  await setLevelsOff(c.env.DB, p.id, b.on === false);
  return c.json({ off: b.on === false });
});
api.get('/levels/:id', async (c) => {
  c.header('cache-control', 'private, no-store');
  const v = viewerOf(c), l = await getLevel(c.env.DB, c.req.param('id'), { env: 'live', me: v?.id || null, admin: v?.role === 'admin' });
  if (!l) throw notFound('No such level.');
  return c.json({ level: l });
});
api.post('/levels/:id/rate', async (c) => {
  const u = requireUser(c), b = await c.req.json<{ stars?: number }>().catch(() => ({} as { stars?: number }));
  return c.json(await rateLevel(c.env.DB, c.req.param('id'), u.id, b.stars).catch(levelErr));
});
api.post('/levels/:id/report', async (c) => {
  const u = requireUser(c); if (isGuestId(u.id)) throw new AppError(401, 'Sign in to report.', 'unauthenticated');
  const b = await c.req.json<{ reason?: string }>().catch(() => ({} as { reason?: string }));
  await rateLimit(c.env, 'levelreport:' + u.id, 30, 3600);
  return c.json(await reportLevel(c.env.DB, c.req.param('id'), u.id, String(b.reason || '')).catch(levelErr));
});
api.put('/levels/:id/hidden', async (c) => {
  const u = requireUser(c), b = await c.req.json<{ hidden?: boolean }>().catch(() => ({} as { hidden?: boolean }));
  await setLevelHidden(c.env.DB, c.req.param('id'), u.id, b.hidden !== false, u.role === 'admin').catch(levelErr);
  return c.json({ ok: true });
});
api.delete('/levels/:id', async (c) => {
  const u = requireUser(c);
  await removeLevel(c.env.DB, c.req.param('id'), u.id, u.role === 'admin').catch(levelErr);
  return c.json({ ok: true });
});
// Curated collections (src/collections.js): lists of games that players and staff put together, followed and shared.
const listErr = (e: unknown): never => { if (e instanceof CollectionError) throw new AppError((e as any).status, e.message, (e as any).code); throw e; };
const listCard = (origin: string, l: any) => ({ ...l, covers: l.covers.map((x: any) => ({ slug: x.slug, title: x.title, cover: media(origin, x.cover_key) })) });
api.get('/collections', async (c) => {
  c.header('cache-control', 'private, no-store');
  const u = c.get('user'), b = await browseLists(c.env.DB, u && !isGuestId(u.id) ? u.id : null), o = c.get('origin');
  return c.json(Object.fromEntries(Object.entries(b).map(([k, v]) => [k, (v as any[]).map((l) => listCard(o, l))])));
});
api.get('/collections/featured', async (c) => c.json({ lists: (await staffPicks(c.env.DB, 6)).map((l: any) => listCard(c.get('origin'), l)) }));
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
  const u = c.get('user'), o = c.get('origin');
  const v = await listView(c.env.DB, c.req.param('slug'), u?.id || null, u?.role === 'admin').catch(listErr);
  return c.json({ ...v, collection: listCard(o, v.collection), games: v.games.map((g: any) => ({ ...card(o, g), note: g.note })) });
});
api.put('/collections/:slug', async (c) => {
  const u = requireUser(c), b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  return c.json(await updateCollection(c.env.DB, u.id, c.req.param('slug'), b).catch(listErr));
});
api.delete('/collections/:slug', async (c) => c.json(await deleteCollection(c.env.DB, requireUser(c).id, c.req.param('slug')).catch(listErr)));
api.post('/collections/:slug/games', async (c) => {
  const u = requireUser(c), b = await c.req.json<{ game?: string; note?: string }>().catch(() => ({} as { game?: string; note?: string }));
  await rateLimit(c.env, 'listadd:' + u.id, 300, 3600);
  return c.json(await addToList(c.env.DB, u.id, c.req.param('slug'), String(b.game || ''), b.note).catch(listErr));
});
api.delete('/collections/:slug/games/:game', async (c) => c.json(await removeFromList(c.env.DB, requireUser(c).id, c.req.param('slug'), c.req.param('game')).catch(listErr)));
api.put('/collections/:slug/order', async (c) => {
  const u = requireUser(c), b = await c.req.json<{ ids?: string[] }>().catch(() => ({} as { ids?: string[] }));
  return c.json(await reorderList(c.env.DB, u.id, c.req.param('slug'), b.ids || []).catch(listErr));
});
api.post('/collections/:slug/follow', async (c) => {
  const u = requireUser(c), b = await c.req.json<{ on?: boolean }>().catch(() => ({} as { on?: boolean }));
  return c.json(await followList(c.env.DB, u.id, c.req.param('slug'), b.on !== false).catch(listErr));
});
// the game page's "Add to list": the viewer's lists, each saying whether this game is on it
api.get('/me/lists', async (c) => {
  const u = requireUser(c), p = await getProject(c.env, String(c.req.query('game') || ''));
  c.header('cache-control', 'private, no-store');
  return c.json({ lists: p ? await listsFor(c.env.DB, u.id, p.id) : [] });
});

// Bundles (src/bundles.js): a creator groups their paid games; owning one lowers the price of the rest.
const bundleErr = (e: unknown): never => { if (e instanceof BundleError) throw new AppError((e as any).status, e.message, (e as any).code); throw e; };
/** What a game costs with a percentage off its regular price: the lower of that and any sale, at least 30p. */
const bundlePrice = (p: any, pct: number | null, floor = 0) => { const sale = saleOf(p); return atPaidFloor(pct ? discounted(p.price_cents, pct, sale ? sale.price_cents : null) : sale ? sale.price_cents : p.price_cents, p.price_cents, floor); };
/** Purchases made before this can no longer be refunded by their buyer, so they earn a bundle's discount (audit M13). */
async function bundleSettled(env: Env) { return now() - Math.max(0, (await getSettings(env)).refund_window_hours) * 3600_000; }
async function bundleOffer(db: D1Database, p: any, uid: string, settledBefore = Infinity, floor = 0) {
  const d = await bundleDiscount(db, p.id, uid, settledBefore);
  if (!d) return null;
  const price_cents = bundlePrice(p, d.percent_off, floor), now_cents = bundlePrice(p, null, floor);
  return price_cents < now_cents ? { ...d, price_cents } : null;
}
api.get('/bundles/:slug', async (c) => {
  c.header('cache-control', 'private, no-store');
  const floor = (await getSettings(c.env)).min_paid_price_cents;
  const u = c.get('user'), v = await bundleView(c.env.DB, c.req.param('slug'), u?.id || null, (p: any, pct: number | null) => bundlePrice(p, pct, floor), await bundleSettled(c.env)).catch(bundleErr);
  return c.json({ ...v, games: v.games.map((x: any) => ({ ...x, game: card(c.get('origin'), x.game) })) });
});
api.get('/console/bundles', async (c) => {
  const u = requireUser(c);
  c.header('cache-control', 'private, no-store');
  return c.json({ limits: BUNDLE_LIMITS, bundles: await myBundles(c.env.DB, u.id), games: await bundleable(c.env.DB, u.id) });
});
api.post('/console/bundles', async (c) => {
  const u = requireUser(c);
  await rateLimit(c.env, 'bundle:' + u.id, 30, 3600);
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  return c.json({ ok: true, ...(await createBundle(c.env.DB, u.id, b).catch(bundleErr)) });
});
api.put('/console/bundles/:id', async (c) => {
  const u = requireUser(c), b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  return c.json(await updateBundle(c.env.DB, u.id, c.req.param('id'), b).catch(bundleErr));
});
api.delete('/console/bundles/:id', async (c) => {
  const u = requireUser(c);
  return c.json(await removeBundle(c.env.DB, u.id, c.req.param('id')).catch(bundleErr));
});

// Coupons and keys (src/coupons.js): the creator's discount codes and batches of free keys for a paid game; a buyer
// enters a code at checkout, a key holder redeems it on /redeem.
const couponErr = (e: unknown): never => { if (e instanceof CouponError) throw new AppError((e as any).status, e.message, (e as any).code); throw e; };
api.get('/console/projects/:id/coupons', async (c) => {
  const u = requireUser(c), { p } = await accessProject(c.env, u, c.req.param('id'), 'pricing_read');
  c.header('cache-control', 'private, no-store');
  return c.json({ price_cents: p.price_cents, limits: COUPON_LIMITS, ...(await listCoupons(c.env.DB, p.id)) });
});
api.post('/console/projects/:id/coupons', async (c) => {
  const u = requireUser(c), { p } = await accessProject(c.env, u, c.req.param('id'), 'pricing');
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
  const u = requireUser(c), { p } = await accessProject(c.env, u, c.req.param('id'), 'pricing');
  const b = await c.req.json<{ id?: string; batch?: string }>().catch(() => ({} as { id?: string; batch?: string }));
  return c.json(await disableCoupon(c.env.DB, p.id, b).catch(couponErr));
});
api.get('/console/projects/:id/coupons/keys/:batch', async (c) => {
  const u = requireUser(c), { p } = await accessProject(c.env, u, c.req.param('id'), 'pricing');
  c.header('cache-control', 'private, no-store');
  return c.json({ keys: await batchKeys(c.env.DB, p.id, c.req.param('batch')) });
});
// What a discount code makes the game cost for this buyer, before checkout.
api.get('/games/:slug/coupon', async (c) => {
  const u = requireUser(c), p = await liveGame(c, c.req.param('slug'));
  await rateLimit(c.env, 'couponpeek:' + u.id, 30, 600);
  const cp = await checkDiscount(c.env.DB, c.req.query('code'), p, u.id, now(), false, { secret: c.env.SESSION_SECRET }).catch(couponErr);
  const sale = saleOf(p);
  return c.json({ code: cp.code, percent_off: cp.percent_off, regular_cents: p.price_cents, price_cents: atPaidFloor(discounted(p.price_cents, cp.percent_off, sale ? sale.price_cents : null), p.price_cents, (await getSettings(c.env)).min_paid_price_cents) });
});
api.post('/redeem', async (c) => {
  const u = requireUser(c);
  await rateLimit(c.env, 'redeem:' + u.id, 20, 3600);
  const b = await c.req.json<{ key?: string }>().catch(() => ({} as { key?: string }));
  const r = await redeemKey(c.env.DB, b.key, u.id, now(), { secret: c.env.SESSION_SECRET }).catch(couponErr);
  await logEvent(c.env, r.project_id, 'coupon', 'A key was redeemed', null, 'player');
  return c.json({ ok: true, slug: r.slug, title: r.title });
});

// Playtests (src/playtests.js): the creator opens the preview to real players through an invite link and reads how
// each tester played and what they answered. The console side is the owner's; the tester side is anyone with the link.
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
  const u = requireUser(c), { p } = await accessProject(c.env, u, c.req.param('id'), 'store_read');
  const v = p.preview_version ? await c.env.DB.prepare('SELECT status FROM versions WHERE project_id = ? AND n = ?').bind(p.id, p.preview_version).first<{ status: string }>() : null;
  const list = (await listPlaytests(c.env.DB, p.id)) as any[];
  return c.json({ preview_version: p.preview_version || null, preview_ready: v?.status === 'verified', limits: PLAYTEST_LIMITS, playtests: list.map((x) => ({ ...x, link: inviteLink(c, x.code) })) });
});
api.post('/console/projects/:id/playtests', async (c) => {
  const u = requireUser(c), { p } = await accessProject(c.env, u, c.req.param('id'), 'playtest');
  await rateLimit(c.env, 'playtest:' + u.id, 20, 3600);
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const row = await openPlaytest(c.env.DB, p, b).catch(playtestErr);
  await logEvent(c.env, p.id, 'playtest', `Playtest opened: ${row.title} (preview v${row.version})`, null, 'console');
  return c.json({ ok: true, id: row.id, code: row.code, link: inviteLink(c, row.code), closes_at: row.closes_at });
});
api.post('/console/projects/:id/playtests/:pt/close', async (c) => {
  const u = requireUser(c), { p } = await accessProject(c.env, u, c.req.param('id'), 'playtest');
  return c.json(await closePlaytest(c.env.DB, p.id, c.req.param('pt')).catch(playtestErr));
});
api.get('/console/projects/:id/playtests/:pt', async (c) => {
  const u = requireUser(c), { p } = await accessProject(c.env, u, c.req.param('id'), 'store_read');
  await closeExpired(c.env.DB, p.id);
  const pt = await c.env.DB.prepare('SELECT * FROM playtests WHERE id = ? AND project_id = ?').bind(c.req.param('pt'), p.id).first<any>();
  if (!pt) throw new AppError(404, 'No such playtest.', 'not_found');
  return c.json({ ...(await results(c.env.DB, pt)), link: inviteLink(c, pt.code) });
});
async function playtestOf(c: Ctx) {
  const pt = await byCode(c.env.DB, c.req.param('code')) as any;
  if (!pt) throw new AppError(404, 'This playtest link does not work. Ask the creator for a new one.', 'not_found');
  return pt;
}
api.get('/playtests/:code', async (c) => {
  const pt = await playtestOf(c), u = c.get('user') as User | undefined;
  const view = await inviteView(c.env.DB, pt, u?.id) as any;
  const v = pt.preview_version ? await getVersion(c.env, pt.project_id, pt.preview_version) : null;
  const vm = v ? await ensureVersionMeta(c.env, v).then(({ meta }) => ({ age: meta.rating?.age ?? null, mature: matureOf(meta.meta.content).categories }), () => null) : null;
  const rawMature: string[] = vm?.mature?.length ? vm.mature : Array.isArray(view?.game?.mature) ? view.game.mature : matureList(pt);
  const age: number | null = vm?.age ?? view?.game?.age ?? pt.age ?? null;
  const mature = rawMature.length ? rawMature : ((age ?? 0) >= 18 ? ['other'] : []);
  return c.json({ ...view, game: { ...view.game, age, mature }, cover: media(c.get('origin'), pt.cover_key) });
});
api.post('/playtests/:code/join', async (c) => {
  const u = requireUser(c), pt = await playtestOf(c);
  return c.json({ ok: true, ...(await join(c.env.DB, pt, u.id).catch(playtestErr)) });
});
api.post('/playtests/:code/play', async (c) => {
  const u = requireUser(c), pt = await playtestOf(c);
  await rateLimit(c.env, 'play:' + u.id, 240, 3600);
  if (!(await canPlay(c.env.DB, pt, u.id))) throw new AppError(403, 'Join the playtest first. It may also have closed.', 'not_joined');
  const p = await getProject(c.env, pt.project_id);
  if (!p || !p.preview_version) throw new AppError(409, 'The creator has no preview deployed right now.', 'no_preview');
  const body = await c.req.json<{ confirm_mature?: boolean; confirm_adult?: boolean }>().catch(() => ({} as { confirm_mature?: boolean; confirm_adult?: boolean }));
  await ensurePreview(c.env, c.get('origin'), p);
  const v = await getVersion(c.env, p.id, p.preview_version);
  const vm = v ? await ensureVersionMeta(c.env, v).then(({ compat, controls, meta }) => ({ orientation: compat.requirements?.orientation ?? 'any', controls, age: meta.rating?.age ?? null, mature: matureOf(meta.meta.content).categories }), () => ({ orientation: 'any', controls: null, age: null, mature: [] as string[] })) : { orientation: 'any', controls: null, age: null, mature: [] as string[] };
  const isAdult = vm.mature.length > 0 || (vm.age ?? 0) >= 18 || ((p as any).age ?? 0) >= 18 || matureList(p).length > 0 || (Array.isArray(pt.mature) && pt.mature.length > 0) || ((pt.age ?? 0) >= 18);
  if (isAdult && body.confirm_mature !== true && body.confirm_adult !== true) {
    throw new AppError(428, 'This game is for adults only. Confirm that you are 18 or older and want to see its content.', 'mature_confirm');
  }
  return c.json({ ...(await startPlay(c, p, 'preview', p.preview_version, u)), orientation: vm.orientation, controls: vm.controls });
});
api.put('/playtests/:code/answers', async (c) => {
  const u = requireUser(c), pt = await playtestOf(c);
  const b = await c.req.json<{ fun?: number; answers?: string[] }>().catch(() => ({}));
  return c.json(await answer(c.env.DB, pt, u.id, b).catch(playtestErr));
});

api.post('/console/projects/:id/devlogs', async (c) => {
  const u = requireUser(c), { p } = await accessProject(c.env, u, c.req.param('id'), 'devlog');
  if (p.status !== 'live' && !isComingSoon(p)) throw new AppError(409, 'Publish the game, or put up its coming soon page, first: a post is for its players.', 'not_live');
  await rateLimit(c.env, 'devlog:' + u.id, 20, 3600);
  const b = await c.req.json<{ title?: string; body?: string }>().catch(() => ({} as { title?: string; body?: string }));
  const r = await publishDevlog(c.env, p, u.id, { title: b.title, body: b.body }).catch(devlogErr);
  await logEvent(c.env, p.id, 'devlog', String(b.title || '').slice(0, 120), null, 'console');
  return c.json({ ok: true, ...r });
});
api.patch('/console/projects/:id/devlogs/:did', async (c) => {
  const u = requireUser(c), { p } = await accessProject(c.env, u, c.req.param('id'), 'devlog');
  const b = await c.req.json<{ title?: string; body?: string }>().catch(() => ({} as { title?: string; body?: string }));
  return c.json(await editDevlog(c.env.DB, p.id, c.req.param('did'), b).catch(devlogErr));
});
api.delete('/console/projects/:id/devlogs/:did', async (c) => {
  const u = requireUser(c), { p } = await accessProject(c.env, u, c.req.param('id'), 'devlog');
  return c.json(await deleteDevlog(c.env.DB, p.id, c.req.param('did')).catch(devlogErr));
});

// A live game's achievements: everyone sees the list and how rare each one is; a signed-in player also sees their own unlocks.
api.get('/games/:slug/achievements', async (c) => {
  const p = await liveGame(c, c.req.param('slug')), u = c.get('user'), db = c.env.DB, scope = scopeOf(p.id, 'live');
  c.header('cache-control', 'private, no-store');
  const [defs, mine, rarity] = await Promise.all([declaredFor(db, p.id, 'live'), u ? unlocksOf(db, scope, u.id) : {}, rarityOf(db, scope)]);
  return c.json(viewOf(defs, mine, rarity, c.req.query('lang') || pageLang(c.req.raw)));
});
api.delete('/games/:slug/progress', async (c) => {
  const u = requireUser(c), p = await liveGame(c, c.req.param('slug'));
  await rateLimit(c.env, 'reset:' + u.id, 20, 3600);
  return c.json(await resetPlayer(c.env.DB, scopeOf(p.id, 'live'), u.id));
});

// ---- continue playing ---------------------------------------------------------------------------
// The signed-in player's own games, most recently played first: the store's Continue row and the library. Only their own.
async function continueCards(c: Ctx, userId: string, limit: number, offset = 0, q = '') {
  const { list, more, total } = await continueList(c.env.DB, userId, { limit, offset, q });
  if (!list.length) return { games: [], more: false, total: total || 0 };
  const ids = list.map((x: { game_id: string }) => x.game_id), origin = c.get('origin');
  const rows = await c.env.DB.prepare(`SELECT p.*, u.name AS author FROM projects p JOIN users u ON u.id = p.owner_id WHERE p.id IN (${ids.map(() => '?').join(',')})`).bind(...ids).all<Record<string, any>>();
  const byId = new Map(rows.results.map((r) => [r.id, r]));
  const games = list.filter((x: { game_id: string }) => byId.has(x.game_id)).map(({ game_id, ...x }: Record<string, any>) => ({ ...card(origin, byId.get(game_id)!), progress: x }));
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
// Takes a game off the Continue row until it is played again. Progress stays.
api.delete('/me/continue/:slug', async (c) => {
  const u = requireUser(c), p = await c.env.DB.prepare('SELECT id FROM projects WHERE slug = ?').bind(c.req.param('slug')).first<{ id: string }>();
  if (!p) throw notFound('No such game.');
  return c.json(await hideContinue(c.env.DB, scopeOf(p.id, 'live'), u.id, now()));
});
// ---- the game library (players' side; the creator console never lists games a person bought or added) ---------------
// What the library shows: the games played (the Continue row, paged), and the games the player owns or keeps: every paid
// game they bought (in it from the moment the payment succeeds, out again on a refund) and the free games they added.
const libraryErr = (e: unknown): never => { if (e instanceof LibraryError) throw new AppError((e as any).status, e.message, (e as any).code); throw e; };
async function libraryCards(c: Ctx, userId: string, offset: number, filter: string, limit = 24, q = '') {
  const { list, more, total } = await libraryList(c.env.DB, userId, { limit, offset, filter, q });
  if (!list.length) return { games: [], more: false, total: total || 0 };
  const ids = list.map((x: { game_id: string }) => x.game_id), origin = c.get('origin');
  const rows = await c.env.DB.prepare(`SELECT p.*, u.name AS author FROM projects p JOIN users u ON u.id = p.owner_id WHERE p.id IN (${ids.map(() => '?').join(',')})`).bind(...ids).all<Record<string, any>>();
  const byId = new Map(rows.results.map((r) => [r.id, r]));
  return { games: list.filter((x: { game_id: string }) => byId.has(x.game_id)).map(({ game_id, ...x }: Record<string, any>) => ({ ...card(origin, byId.get(game_id)!), library: x })), more, total };
}
api.get('/me/library', async (c) => {
  const u = requireUser(c);
  const pg = parsePage((k) => c.req.query(k), 24, 60);
  c.header('cache-control', 'private, no-store');
  const first = pg.offset === 0;
  const [played, owned, counts] = await Promise.all([continueCards(c, u.id, pg.limit, pg.offset), first ? libraryCards(c, u.id, 0, 'all', 24) : null, first ? libraryCounts(c.env.DB, u.id) : null]);
  return c.json({ ...played, ...pageMeta(played.total, pg.page, pg.per_page), owned: owned && counts ? { ...owned, ...pageMeta(counts.all, 1, 24) } : owned, counts });
});
// More of the owned part, or one filter of it: all, bought or added (with optional server-side keyword search `q`).
api.get('/me/library/games', async (c) => {
  const u = requireUser(c);
  const filter = String(c.req.query('filter') || 'all');
  const q = (c.req.query('q') || '').trim().slice(0, 80);
  const pg = parsePage((k) => c.req.query(k), 24, 60);
  c.header('cache-control', 'private, no-store');
  const [res, counts] = await Promise.all([libraryCards(c, u.id, pg.offset, filter, pg.limit, q), libraryCounts(c.env.DB, u.id)]);
  const total = q ? res.total : (filter === 'bought' ? counts.bought : filter === 'added' ? counts.added : counts.all);
  return c.json({ ...res, ...pageMeta(total, pg.page, pg.per_page), counts });
});
api.post('/me/library/:slug', async (c) => {
  const u = requireUser(c), p = await c.env.DB.prepare('SELECT id, status, price_cents FROM projects WHERE slug = ?').bind(c.req.param('slug')).first<{ id: string; status: string; price_cents: number }>();
  await rateLimit(c.env, 'library:' + u.id, 120, 3600);
  return c.json(await addToLibrary(c.env.DB, u.id, p, now()).catch(libraryErr));
});
api.delete('/me/library/:slug', async (c) => {
  const u = requireUser(c), p = await c.env.DB.prepare('SELECT id FROM projects WHERE slug = ?').bind(c.req.param('slug')).first<{ id: string }>();
  if (!p) throw notFound('No such game.');
  return c.json(await removeFromLibrary(c.env.DB, u.id, p.id));
});

// A player tells the platform something is wrong with a live game: it does not work, it is low effort, it asks for
// passwords or payment, it uses someone else's work. Each report goes to the admin's report queue (Admin, Reports) and the
// game's flags. Only players who opened the game can report it; enough reports from different players hide it from the
// store until an admin reviews them (src/store-quality.ts).
export { REPORT_REASONS };
api.post('/games/:slug/report', async (c) => {
  const u = requireUser(c), p = await liveGame(c, c.req.param('slug'));
  const b = await c.req.json<{ reason?: string; detail?: string }>().catch(() => ({} as { reason?: string; detail?: string }));
  const reason = String(b.reason || '');
  if (!(REPORT_REASONS as readonly string[]).includes(reason)) throw bad(`reason must be one of: ${REPORT_REASONS.join(', ')}.`);
  if (u.id === p.owner_id) throw forbidden('You cannot report your own game.');
  if (!(await c.env.DB.prepare("SELECT 1 FROM plays WHERE project_id = ? AND user_id = ? AND env = 'live' LIMIT 1").bind(p.id, u.id).first())) throw forbidden('Play the game before reporting it. If it does not start at all, open it once and then report it as broken.');
  await rateLimit(c.env, 'report:' + u.id, 10, 86400);
  const detail = String(b.detail || '').replace(/\s+/g, ' ').trim().slice(0, 1000);
  await logEvent(c.env, p.id, 'player_report', detail ? `${reason}: ${detail}` : reason, p.live_version, 'user:' + u.id);
  await fileReport(c.env, await getSettings(c.env), p, u.id, reason as ReportReason, detail);
  const work = triageGameReport(c.env, p.id, u.id).catch(() => {});   // a hint for the admin queue, after the answer
  try { c.executionCtx.waitUntil(work); } catch { await work; }
  return c.json({ ok: true });
});

// Copyright notices and counter-notices (src/copyright.ts, /legal/copyright). A notice needs no account: rights holders
// are often not players. A counter-notice comes from the signed-in creator of the game the notice disabled.
api.post('/copyright/notices', async (c) => {
  const net = clientNet(c.req.raw);
  await rateLimit(c.env, 'copyright:' + net, 5, 3600);
  const b = await c.req.json<NoticeInput & { turnstile_token?: unknown; 'cf-turnstile-response'?: unknown }>().catch(() => ({} as NoticeInput & { turnstile_token?: unknown; 'cf-turnstile-response'?: unknown }));
  const turnstileSecret = (c.env as any).TURNSTILE_SECRET_KEY;
  if (turnstileSecret) {
    const token = String(b.turnstile_token || b['cf-turnstile-response'] || c.req.header('cf-turnstile-response') || '').trim();
    if (!token) throw new AppError(400, 'Please complete the human verification challenge.', 'turnstile_required');
    const form = new URLSearchParams({ secret: String(turnstileSecret), response: token });
    const ip = c.req.header('cf-connecting-ip');
    if (ip) form.set('remoteip', ip);
    const verify = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body: form,
    }).then((r) => r.json<{ success?: boolean }>()).catch(() => null);
    if (!verify?.success) throw new AppError(403, 'Verification challenge failed. Please try again.', 'turnstile_failed');
  }
  return c.json(await receiveNotice(c.env, b, { userId: c.get('user')?.id ?? null, net }));
});
api.get('/copyright/notices/:id', async (c) => c.json(await counterInfo(c.env, requireUser(c).id, c.req.param('id'))));
api.post('/copyright/counter', async (c) => {
  const u = requireUser(c), net = clientNet(c.req.raw);
  await rateLimit(c.env, 'copyrightcounter:' + u.id, 5, 86400);
  const b = await c.req.json<NoticeInput>().catch(() => ({} as NoticeInput));
  return c.json(await receiveCounter(c.env, b, { userId: u.id, net }));
});

api.post('/games/:slug/reviews', async (c) => {
  const u = requireUser(c), p = await liveGame(c, c.req.param('slug')), s = await getSettings(c.env);
  const b = await c.req.json<{ rating?: number; body?: string }>().catch(() => ({} as any));
  const rating = Math.round(Number(b.rating)), text = String(b.body || '').trim().slice(0, 2000);
  if (!(rating >= 1 && rating <= 5)) throw bad('Rating must be 1 to 5.');
  if (u.id === p.owner_id) throw forbidden('You cannot review your own game.');
  if (await c.env.DB.prepare('SELECT 1 FROM project_members WHERE project_id = ? AND user_id = ?').bind(p.id, u.id).first()) throw forbidden('You cannot review a game you work on.');
  if (p.price_cents > 0) {
    if (!(await c.env.DB.prepare("SELECT 1 FROM purchases WHERE project_id = ? AND user_id = ? AND status IN ('paid', 'refunded', 'dispute_won', 'won_duplicate') LIMIT 1").bind(p.id, u.id).first())) {
      throw new AppError(403, 'Buy this game before reviewing it.', 'reviews_purchase_required');
    }
    if (!(await c.env.DB.prepare("SELECT 1 FROM plays WHERE project_id = ? AND user_id = ? AND env = 'live' AND counted = 1 LIMIT 1").bind(p.id, u.id).first())) {
      throw forbidden(`Play the game for at least ${s.play_min_seconds} seconds before reviewing it.`);
    }
  } else if (s.review_requires_play && !(await c.env.DB.prepare("SELECT 1 FROM plays WHERE project_id = ? AND user_id = ? AND env = 'live' AND counted = 1 LIMIT 1").bind(p.id, u.id).first())) {
    throw forbidden(`Play the game for at least ${s.play_min_seconds} seconds before reviewing it.`);
  }
  if (!(await trustedVoter(c.env.DB, u.id))) throw forbidden(VOTER_WAIT);   // audit D8
  await rateLimit(c.env, 'review:' + u.id, 30, 3600);
  const problem = writingProblem(text, { adult: ((p as any).age || 0) >= 18 });   // audit D9
  if (problem) throw bad(problem);
  const t = now();
  // The game's totals move by the review as it is stored inside the same transaction, never by what was read before
  // it, so parallel first reviews from one account count once (audit M2). A hidden review's rating is not in the totals.
  const old = 'SELECT rating, hidden FROM reviews WHERE project_id = ?1 AND user_id = ?2';
  await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE projects SET rating_sum = rating_sum + COALESCE((SELECT CASE WHEN hidden THEN 0 ELSE ?3 - rating END FROM reviews WHERE project_id = ?1 AND user_id = ?2), ?3),
        rating_count = rating_count + CASE WHEN EXISTS (${old}) THEN 0 ELSE 1 END WHERE id = ?1`).bind(p.id, u.id, rating),
    c.env.DB.prepare('INSERT INTO reviews (project_id, user_id, rating, body, created_at, updated_at, ref) VALUES (?, ?, ?, ?, ?, ?, lower(hex(randomblob(8)))) ON CONFLICT(project_id, user_id) DO UPDATE SET ref = COALESCE(reviews.ref, excluded.ref), rating = excluded.rating, body = excluded.body, updated_at = excluded.updated_at').bind(p.id, u.id, rating, text, t, t),
  ]);
  return c.json({ ok: true });
});

const MEDIA_TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', ...MOTION.types };
api.get('/media/*', async (c) => {
  // a malformed escape is a file that does not exist (404), never a server error (audit R23)
  let key: string;
  try { key = decodeURIComponent(new URL(c.req.url).pathname.replace(/^\/api\/media\//, '')); } catch { throw notFound(); }
  // shots/<project>/<version>[-play-i].ext, covers/<project>-<time>.ext and a language's cover covers/<project>-<lang>-<time>.ext
  // (portrait covers: covers/<project>-p<time>.ext and covers/<project>-<lang>-p<time>.ext)
  const m = key.match(/^(shots)\/([A-Za-z0-9_\-]+)\/([A-Za-z0-9_.\-]+)$/) || key.match(/^(covers)\/([A-Za-z0-9_]+)-((?:[A-Za-z]{2}(?:-[A-Za-z]{2})?-)?[A-Za-z0-9]+\.[a-z0-9]+)$/);
  if (!m || key.includes('..')) throw notFound();
  // Public only for a live game's cover and the pictures of versions that went live. A draft's, a removed game's or the
  // verifier's frames of an unpublished version are for the creator and admins.
  const p = await c.env.DB.prepare('SELECT owner_id, status, cover_key, portrait_key, cover_video_key, listing_i18n, coming_soon_at, published_at, hidden_at, owners_only, copyright_hold, live_version FROM projects WHERE id = ?').bind(m[2]).first<Project>();
  if (!p) throw notFound();
  const motion = m[1] === 'covers' && /\.(mp4|webm|gif)$/.test(key);
  // the moving cover is public with the cover; the review browser reads a new one with a short-lived pass first
  const reviewing = motion && await reviewPassOk(c.env, key, c.req.query('review'));
  const n = m[1] === 'shots' ? Number((m[3].match(/^(\d+)/) || [])[1]) : NaN;
  // a live game's covers: the main one and each listing language's (update_project covers)
  const langCover = m[1] === 'covers' && (key === p.portrait_key || (!!p.cover_video_key && key === p.cover_video_key) || Object.values(parseJson<Record<string, { cover_key?: string; portrait_key?: string }>>(p.listing_i18n || '{}', {})).some((x) => x?.cover_key === key || x?.portrait_key === key));
  const publishedShot = Number.isInteger(n) && !!(await c.env.DB.prepare('SELECT 1 FROM versions WHERE project_id = ? AND n = ? AND published_at IS NOT NULL').bind(m[2], n).first());
  // ...and the covers of a game announced on a coming soon page (src/wishlist.js); its frames stay private until release
  const published = (p.status === 'live' && (key === p.cover_key || langCover || publishedShot)) || ((isComingSoon(p) || (key === p.cover_key && !!(await c.env.DB.prepare("SELECT 1 FROM playtests WHERE project_id = ? AND status = 'open' AND closes_at > ?").bind(m[2], now()).first()))) && (key === p.cover_key || langCover));
  const u = c.get('user');
  const ownerMedia = p.status === 'offline' && !!p.owners_only && !!p.live_version && !p.copyright_hold && !!u && (key === p.cover_key || langCover || publishedShot) && await owns(c.env, u.id, m[2]);
  if (!published && !reviewing && !(u && (u.id === p.owner_id || u.role === 'admin')) && !ownerMedia) throw notFound();
  if (motion && !reviewing && key !== p.cover_video_key) throw notFound();   // a refused or replaced one is never served
  // Only pictures, typed by their name, never by what was stored with them: this is the platform's own origin, so an
  // object stored as HTML or SVG must never render here as a page.
  const type = MEDIA_TYPES[(key.match(/\.([a-z0-9]+)$/) || [])[1] || ''];
  if (!type) throw notFound();
  // videos are read in ranges (Safari plays nothing without them, and every browser seeks with them)
  const ranged = motion && !!c.req.header('range');
  const obj = await c.env.FILES.get(key, ranged ? { range: c.req.raw.headers } : undefined);
  if (!obj) throw notFound();
  const part = ranged && obj.range && 'offset' in obj.range ? { offset: obj.range.offset ?? 0, length: obj.range.length ?? obj.size - (obj.range.offset ?? 0) } : null;
  return new Response(obj.body, { status: part ? 206 : 200, headers: {
    ...(motion ? { 'accept-ranges': 'bytes' } : {}),
    ...(part ? { 'content-range': `bytes ${part.offset}-${part.offset + part.length - 1}/${obj.size}`, 'content-length': String(part.length) } : {}),
    // A cover's or picture's name changes whenever it is replaced, so a copy stays right: browsers keep it a day and
    // refresh it behind that for a week. Not longer, so a picture taken down stops showing within days.
    'content-type': type, 'cache-control': published ? (motion ? 'public, max-age=3600' : 'public, max-age=86400, stale-while-revalidate=604800') : 'private, no-store', etag: obj.httpEtag,
    'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox",
    // loadable by a cross-origin isolated page (a game that needs threads, src/index.ts withIsolation) and its frame
    'cross-origin-resource-policy': published ? 'cross-origin' : 'same-origin',
  } });
});

// ----- purchases + billing ---------------------------------------------------------------------
/** Who sells a project, and whether it can be sold now: an active creator who has given their payout details. */
async function sellerOf(env: Env, projectId: string): Promise<{ name: string; ready: boolean }> {
  // Payments v5: the platform sells every game on its own account; a creator's game is for sale once the creator is active
  // and has given their payout details (/legal/creators §1), unless the payee review turned them down (audit E07) or a sanctions match was confirmed (external review 2026-12-13).
  const o = await env.DB.prepare(`SELECT u.status, u.name, p.owner_id, p.hidden_reason, EXISTS (SELECT 1 FROM payout_profiles pp WHERE pp.user_id = u.id AND COALESCE(pp.eligibility, '') != 'rejected' AND COALESCE(pp.sanctions_status, '') != 'blocked') AS payout_ready,
      (SELECT finding_level FROM risk_cases rc WHERE rc.creator_id = u.id) AS finding_level FROM projects p JOIN users u ON u.id = p.owner_id WHERE p.id = ?`).bind(projectId)
    .first<{ status: string; name: string; owner_id: string; hidden_reason: string | null; payout_ready: number; finding_level: number | null }>();
  // nothing of a suspended creator is sold (audit H6): their games stay with the players who own them, unlisted
  // Audit R04: hiding a game from the store's lists (reports, an admin) leaves its own page and sale alone, but a hiding
  // that stops the sale does stop it, also through a direct link: a confirmed sanctions or off-platform finding. A
  // creator with an L4 finding (sanctions, minors) is paid nothing in any form, so nothing of theirs is sold either.
  // a tax form on record and the identity check when asked for (sanchai, 2026-12-13); a payout account is not needed
  const ready = !!o && o.status === 'active' && !!o.payout_ready && !saleStopped(o.hidden_reason, o.finding_level) && !(await sellerBlock(env, o.owner_id));
  return { name: o?.name || '', ready };
}


type CheckoutOpts = {
  /** the game qualifies for the Open Implementation commission when the order is placed */
  open?: boolean;
  /** the regular GBP price before any sale, coupon or bundle discount */
  listPence?: number;
  /** the creator owed a share, and who receives the purchase (a gift's friend) */
  owner?: string; beneficiary?: string;
  /** digital content delivered at once (a game, a gift, a build skill): the buyer must have asked for it right away */
  digitalGoods?: boolean; closeBy?: number; giftFor?: string; returnOrigin?: string;
  /** runs only after acquiring the per-buyer checkout slot (e.g. placing a coupon hold) */
  onSlot?: () => Promise<void>;
};

/**
 * Opens Stripe Checkout on the platform's own account (payments v5): Horylo LLC sells creator licenses, games, gifts and
 * build skills alike, and owes the creator their share of a sale (src/earnings.ts). checkout_sessions keeps each session,
 * which is how the return from Checkout finds it again.
 */
const PROMO_HOLD_MS = COUPON_HOLD_MS;

async function holdPromoForSlowPayment(db: D1Database, orderId: string | null | undefined, sessionId: string | null | undefined, t = now()): Promise<void> {
  if (orderId) {
    await db.prepare('UPDATE promo_holds SET expires_at = MAX(expires_at, ?1), session_id = COALESCE(?2, session_id) WHERE order_id = ?3')
      .bind(t + SLOW_PAY_HOLD_MS, sessionId || null, orderId).run();
  } else if (sessionId) {
    await db.prepare('UPDATE promo_holds SET expires_at = MAX(expires_at, ?1) WHERE session_id = ?2')
      .bind(t + SLOW_PAY_HOLD_MS, sessionId).run();
  }
}

async function releasePromoHold(db: D1Database, orderId: string | null | undefined, sessionId: string | null | undefined): Promise<void> {
  if (orderId) {
    await db.prepare('DELETE FROM promo_holds WHERE order_id = ?').bind(orderId).run();
  } else if (sessionId) {
    await db.prepare('DELETE FROM promo_holds WHERE session_id = ?').bind(sessionId).run();
  }
}

async function checkout(c: Ctx, u: User, name: string, amount: number, metadata: Record<string, string>, back: string, o: CheckoutOpts = {}) {
  const kind = metadata.kind, skill = kind === 'skill', gift = kind === 'gift', platformSale = kind === 'creator_fee';
  const settings = await getSettings(c.env);
  // GBP only (payments v7.3): nothing is sold until an admin has confirmed the GBP prices, so a number set in another
  // currency can never be charged as pence.
  if (!settings.gbp_prices_confirmed) throw new AppError(409, 'Purchases open again shortly: prices are being set in pounds.', 'prices_unconfirmed');
  if (!Number.isInteger(amount) || amount < MIN_CHARGE_PENCE) throw new AppError(409, 'This price is below the smallest card payment.', 'price_too_low');
  // risk model D2: the creator never pays for their own game or skill, for themselves or as a gift (they already have
  // full access; such a payment is otherwise held as buyer_is_creator)
  if (o.owner && o.owner === u.id) throw new AppError(409, 'You made this game. Paying for a copy of your own game is not possible.', 'own_game');
  // Stripe prohibits any dealings with people in these places (src/regions.ts, terms §8). A local run is not checked.
  const place = requestPlace(c.req.raw);
  if (place && prohibitedPlace(place.country, place.region)) throw new AppError(451, 'Paid purchases are not available in your country or region.', 'sale_prohibited');
  if (!platformSale) {
    const seller = await sellerOf(c.env, metadata.project_id);
    if (!seller.ready) throw new AppError(409, 'This game is not for sale right now.', 'not_for_sale');
    // the owner-set minimum paid price, after every discount (v7.5 §4): unset keeps paid checkout closed
    if (!(settings.min_paid_price_cents > 0)) throw new AppError(409, 'Paid games open soon: the store is not taking payments for games yet.', 'paid_checkout_closed');
    // a discount never takes a card payment below the floor: it is charged at the floor (sanchai, 2026-12-14)
    amount = atPaidFloor(amount, o.listPence ?? amount, settings.min_paid_price_cents);
    if (amount < settings.min_paid_price_cents) throw new AppError(409, `This price is below the lowest price the store accepts (${gbp(settings.min_paid_price_cents)}).`, 'price_below_minimum', gbp(settings.min_paid_price_cents));
  }
  // EU and UK law gives buyers 14 days to cancel a purchase of digital content unless they ask for it right away and
  // accept losing that right. The buyer ticks that on the site before Checkout opens (web/src/buy-consent.tsx): Stripe's
  // own consent checkbox is not used, so the wording and the record stay ours.
  let consentAt: number | null = null;
  if (o.digitalGoods) {
    const b = await c.req.json<{ consent?: unknown }>().catch(() => ({} as { consent?: unknown }));   // Hono keeps the parsed body, so the handler may have read it already
    if (b.consent !== true) throw new AppError(400, 'Confirm that you want access right away and give up the 14-day right to cancel.', 'consent_required');
    consentAt = now();
  }
  const origin = c.get('origin'), backOrigin = o.returnOrigin || origin, brand = settings.brand_name || DEFAULT_BRAND;
  const lang = pageLang(c.req.raw);
  // The order is written before Stripe is called, with everything its books depend on: the GBP amounts, the discount, the
  // beneficiary, and the commission and policy in force now. Fulfilment and every refund use these, never later settings.
  const saleKind = platformSale ? 'license' as const : skill ? 'skill' as const : gift ? 'gift' as const : 'game' as const;
  const baseBps = commissionBps(settings, saleKind, !!o.open), orderId = 'ord_' + rid(20), t0 = now();
  // Creator-funded discounts (a sale, a coupon, a bundle) lower the split base. Platform-funded commercial jam promos
  // (commission_bps >= 500 or subsidy_pool) keep the creator's share whole and reserve budget via promo_holds until paid.
  const baseDiscount = metadata.coupon_id ? { coupon: metadata.coupon_id } : metadata.bundle_id ? { bundle: metadata.bundle_id } : metadata.sale_regular_cents ? { sale: true } : null;
  const creatorDiscount = baseDiscount ? Math.max(0, (o.listPence ?? amount) - amount) : 0;
  // One active Checkout per order (v7.3 §4): the same buyer asking again for the same thing at the same terms is sent back
  // to their open session instead of a second one. A session that has expired closes its order. Two requests at once
  // (a double click, two tabs) both found no session yet and each opened one (external review 2026-12-13): the look-up and
  // the opening now hold a short lease per buyer and item, and the second request is told to try again a moment later,
  // when it is sent back to the first one's session.
  const slot = await acquire(c.env, `checkout:${u.id}:${saleKind}:${metadata.project_id || ''}:${o.beneficiary || u.id}`, 60_000);
  if (!slot) throw new AppError(409, 'Your checkout is already opening. Try again in a moment.', 'checkout_opening');
  try {
    if (o.onSlot) await o.onSlot();
    return await openCheckout();
  }
  finally { await release(c.env, slot).catch(() => {}); }
  async function openCheckout() {
  type ActivePromoRow = { id: string; kind: 'commission_bps' | 'subsidy_pool'; value_int: number; cap_pence: number; spent_pence: number; starts_at: number; ends_at: number };
  let activePromo: ActivePromoRow | null = null;
  let promoId: string | null = null;
  let effAmount = amount;
  let effBps = baseBps;
  let subsidy = 0;
  let promoHoldPence = 0;
  let discountObj: Record<string, unknown> | null = baseDiscount ? { ...baseDiscount, funded_by: 'creator' } : null;

  // Phase 1B commercial promos apply ONLY to direct paid game purchases (never gifts, skills, or licenses) when enabled.
  if (saleKind === 'game' && settings.jam_commercial_promos_enabled && settings.gbp_prices_confirmed && metadata.project_id) {
    activePromo = await c.env.DB.prepare(
      `SELECT id, kind, value_int, cap_pence, spent_pence, starts_at, ends_at
       FROM project_promos
       WHERE project_id = ?1 AND kind IN ('commission_bps', 'subsidy_pool')
         AND status = 'active' AND revoked_at IS NULL AND starts_at <= ?2 AND ends_at > ?2
       LIMIT 1`,
    ).bind(metadata.project_id, t0).first<ActivePromoRow>();
    if (activePromo) {
      const otherHeldRow = await c.env.DB.prepare(
        `SELECT COALESCE(SUM(h.held_pence), 0) AS n
         FROM promo_holds h LEFT JOIN orders o ON o.id = h.order_id
         WHERE h.promo_id = ?1 AND h.expires_at > ?2
           AND NOT (h.user_id = ?3 AND o.status = 'open' AND o.project_id = ?4 AND o.kind = 'game')`,
      ).bind(activePromo.id, t0, u.id, metadata.project_id).first<{ n: number }>();
      const otherHeld = Number(otherHeldRow?.n || 0);
      if (activePromo.kind === 'commission_bps') {
        const candBps = Math.max(MIN_COMMISSION_BPS, Math.min(baseBps, Math.round(activePromo.value_int)));
        if (candBps >= MIN_COMMISSION_BPS && candBps < baseBps) {
          const saved = Math.max(0, split(amount, baseBps).platform - split(amount, candBps).platform);
          const fits = activePromo.cap_pence === 0 || (activePromo.spent_pence + otherHeld + saved <= activePromo.cap_pence);
          if (fits) {
            promoId = activePromo.id;
            effBps = candBps;
            promoHoldPence = saved;
            discountObj = { ...(baseDiscount || {}), promo: activePromo.id, promo_kind: 'commission_bps', base_bps: baseBps, funded_by: 'platform' };
          }
        }
      } else if (activePromo.kind === 'subsidy_pool' && activePromo.cap_pence > 0) {
        const alreadyPaidSub = await c.env.DB.prepare(
          "SELECT 1 FROM orders WHERE user_id = ?1 AND promo_id = ?2 AND status = 'paid' AND platform_subsidy_pence > 0 LIMIT 1",
        ).bind(u.id, activePromo.id).first();
        if (!alreadyPaidSub) {
          const maxPct = maxCashbackImmuneSubsidyPercent(baseBps);
          const pct = Math.min(Math.max(0, Math.round(activePromo.value_int)), maxPct);
          const floorPence = Math.max(MIN_CHARGE_PENCE, settings.min_paid_price_cents || 0);
          const candSub = pct > 0 && amount > floorPence ? Math.min(Math.floor(amount * pct / 100), amount - floorPence) : 0;
          if (candSub > 0 && activePromo.spent_pence + otherHeld + candSub <= activePromo.cap_pence) {
            promoId = activePromo.id;
            subsidy = candSub;
            effAmount = amount - candSub;
            promoHoldPence = candSub;
            discountObj = { ...(baseDiscount || {}), promo: activePromo.id, promo_kind: 'subsidy_pool', funded_by: 'platform' };
          }
        }
      }
    }
  }

  const prevDiscount = discountObj ? JSON.stringify(discountObj) : '';
  const openOrders = (await c.env.DB.prepare(`SELECT id, session_id, amount_pence, commission_bps, discount, promo_id, platform_subsidy_pence, created_at FROM orders
      WHERE user_id = ? AND kind = ? AND COALESCE(project_id, '') = ? AND COALESCE(beneficiary_id, '') = ? AND status = 'open' AND session_id IS NOT NULL AND created_at > ?
      ORDER BY created_at DESC LIMIT 5`)
    .bind(u.id, saleKind, metadata.project_id || '', o.beneficiary || u.id, t0 - SLOW_PAY_HOLD_MS)
    .all<{ id: string; session_id: string; amount_pence: number; commission_bps: number; discount: string | null; promo_id: string | null; platform_subsidy_pence: number | null; created_at: number }>()).results;
  const prev = openOrders.find((r) => r.amount_pence === effAmount && r.commission_bps === effBps && (r.discount || '') === prevDiscount && (r.promo_id || '') === (promoId || '') && (r.platform_subsidy_pence || 0) === subsidy && r.created_at > t0 - 23 * 3600000) || null;
  if (prev && (!o.digitalGoods || consentAt)) {
    const old = await stripe<{ status: string; payment_status?: string; url: string | null }>(c.env, 'GET', `/checkout/sessions/${encodeURIComponent(prev.session_id)}`, {}).catch(() => null);
    if (old?.status === 'open' && old.url) {
      if (metadata.coupon_id) await holdFor(c.env.DB, metadata.coupon_id, u.id, prev.session_id).run();
      if (prev.promo_id) await c.env.DB.prepare('UPDATE promo_holds SET session_id = ? WHERE order_id = ?').bind(prev.session_id, prev.id).run();
      return c.json({ url: old.url, reused: true });
    }
    if (old?.status === 'complete' && old.payment_status === 'unpaid') {
      const prevCoupon = parseJson<{ coupon?: string }>(prev.discount, {}).coupon;
      if (prevCoupon) await holdForSlowPayment(c.env.DB, prevCoupon, u.id, t0, prev.session_id as any);
      if (prev.promo_id) await holdPromoForSlowPayment(c.env.DB, prev.id, prev.session_id, t0);
      throw new AppError(409, 'Your earlier payment is still being processed. Wait for it to finish before trying again.', 'checkout_unpaid');
    }
    if (old?.status === 'expired') {
      await c.env.DB.prepare("UPDATE orders SET status = 'expired' WHERE id = ? AND status = 'open'").bind(prev.id).run();
      const prevCoupon = parseJson<{ coupon?: string }>(prev.discount, {}).coupon;
      if (prevCoupon && prevCoupon !== metadata.coupon_id) await releaseHold(c.env.DB, prevCoupon, u.id, prev.session_id);
      else if (prevCoupon && prevCoupon === metadata.coupon_id) await c.env.DB.prepare('UPDATE coupon_holds SET session_id = NULL WHERE coupon_id = ? AND user_id = ? AND session_id = ?').bind(prevCoupon, u.id, prev.session_id).run();
      if (prev.promo_id) await releasePromoHold(c.env.DB, prev.id, prev.session_id);
    }
    // The previous session could not be read (a timeout, Stripe down): it may still be open in another tab, so a second
    // order and session would let the buyer pay twice (review v1 P1-01). The buyer tries again once it can be read.
    if (!old) throw new AppError(503, 'Your earlier checkout could not be checked just now. Try again in a moment.', 'checkout_unknown');
    // complete (paid): it follows its own order; a new order is made for this request unless an async unpaid session is in flight
  }
  for (const ord of openOrders) {
    if (ord.id === prev?.id) continue;
    const sOld = await stripe<{ status: string; payment_status?: string }>(c.env, 'GET', `/checkout/sessions/${encodeURIComponent(ord.session_id)}`, {}).catch(() => null);
    if (sOld?.status === 'complete' && sOld.payment_status === 'unpaid') {
      const ordCoupon = parseJson<{ coupon?: string }>(ord.discount, {}).coupon;
      if (ordCoupon) await holdForSlowPayment(c.env.DB, ordCoupon, u.id, t0, ord.session_id as any);
      if (ord.promo_id) await holdPromoForSlowPayment(c.env.DB, ord.id, ord.session_id, t0);
      throw new AppError(409, 'Your earlier payment is still being processed. Wait for it to finish before trying again.', 'checkout_unpaid');
    }
    if (sOld?.status === 'expired') {
      await c.env.DB.prepare("UPDATE orders SET status = 'expired' WHERE id = ? AND status = 'open'").bind(ord.id).run();
      const ordCoupon = parseJson<{ coupon?: string }>(ord.discount, {}).coupon;
      if (ordCoupon && ordCoupon !== metadata.coupon_id) await releaseHold(c.env.DB, ordCoupon, u.id, ord.session_id);
      else if (ordCoupon && ordCoupon === metadata.coupon_id) await c.env.DB.prepare('UPDATE coupon_holds SET session_id = NULL WHERE coupon_id = ? AND user_id = ? AND session_id = ?').bind(ordCoupon, u.id, ord.session_id).run();
      if (ord.promo_id) await releasePromoHold(c.env.DB, ord.id, ord.session_id);
    }
  }

  let sp = split(effAmount + subsidy, effBps);
  await c.env.DB.prepare(`INSERT INTO orders (id, user_id, kind, project_id, beneficiary_id, owner_id, currency, list_pence, amount_pence, discount, creator_discount_pence, platform_subsidy_pence, commission_bps, open_implementation, fee_policy, platform_pence, creator_pence, consent_at, created_at, buyer_ip_hash, promo_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(orderId, u.id, saleKind, metadata.project_id || null, o.beneficiary || u.id, platformSale ? null : o.owner || null, CURRENCY, o.listPence ?? amount, effAmount, discountObj ? JSON.stringify(discountObj) : null, creatorDiscount, subsidy, effBps, o.open ? 1 : 0, FEE_POLICY, sp.platform, sp.creator, consentAt, t0, await ipHash(c.env, c.req.raw), promoId).run();

  let stripeExpSec: number | undefined = o.closeBy ? checkoutExpiry(o.closeBy, t0) : undefined;
  if (promoId && activePromo) {
    const rawCloseBy = Math.min(o.closeBy ?? Infinity, t0 + PROMO_HOLD_MS, activePromo.ends_at);
    const promoStripeExpSec = checkoutExpiry(rawCloseBy, t0);
    const promoHoldExp = promoStripeExpSec * 1000 + 5 * 60_000;
    const holdId = 'ph_' + rid(16);
    const held = await c.env.DB.prepare(
      `INSERT INTO promo_holds (id, promo_id, order_id, user_id, held_pence, expires_at, session_id, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, NULL, ?7
       WHERE EXISTS (
         SELECT 1 FROM project_promos pr
         WHERE pr.id = ?2 AND pr.status = 'active' AND pr.revoked_at IS NULL AND pr.starts_at <= ?7 AND pr.ends_at > ?7
           AND (
             (pr.kind = 'commission_bps' AND pr.cap_pence = 0)
             OR (pr.cap_pence > 0 AND pr.spent_pence + COALESCE((SELECT SUM(h.held_pence) FROM promo_holds h WHERE h.promo_id = ?2 AND h.expires_at > ?7), 0) + ?5 <= pr.cap_pence)
           )
       )
       AND (?8 != 'subsidy_pool' OR (
         NOT EXISTS (SELECT 1 FROM promo_holds uh WHERE uh.promo_id = ?2 AND uh.user_id = ?4 AND uh.expires_at > ?7)
         AND NOT EXISTS (SELECT 1 FROM orders uo WHERE uo.user_id = ?4 AND uo.promo_id = ?2 AND uo.status = 'paid' AND uo.platform_subsidy_pence > 0)
       ))`,
    ).bind(holdId, promoId, orderId, u.id, promoHoldPence, promoHoldExp, t0, activePromo.kind).run();
    if (!held.meta.changes) {
      // Budget exhausted or buyer already holds a subsidized order: fall back cleanly to standard terms on this order
      promoId = null;
      effAmount = amount;
      effBps = baseBps;
      subsidy = 0;
      discountObj = baseDiscount ? { ...baseDiscount, funded_by: 'creator' } : null;
      sp = split(effAmount, effBps);
      await c.env.DB.prepare('UPDATE orders SET amount_pence = ?, discount = ?, platform_subsidy_pence = 0, commission_bps = ?, platform_pence = ?, creator_pence = ?, promo_id = NULL WHERE id = ?')
        .bind(effAmount, discountObj ? JSON.stringify(discountObj) : null, effBps, sp.platform, sp.creator, orderId).run();
    } else {
      stripeExpSec = promoStripeExpSec;
    }
  }

  const taxOn = !!settings.stripe_tax_enabled;
  const taxCode = String((saleKind === 'license' ? settings.tax_code_license : saleKind === 'skill' ? settings.tax_code_skill : settings.tax_code_game) || '').trim();
  const meta = { ...metadata, order_id: orderId, ...(promoId ? { promo_id: promoId } : {}), ...(consentAt ? { immediate_access_consent_at: new Date(consentAt).toISOString() } : {}) };
  let session: { id: string; url: string };
  try {
    session = await stripe<{ id: string; url: string }>(c.env, 'POST', '/checkout/sessions', {
      // Horylo LLC is the merchant of record itself, so Stripe's Managed Payments (Stripe as merchant of record), which new
      // Stripe accounts turn on by default, is turned off per session.
      managed_payments: { enabled: false },
      // the page in the same language as the note under its Pay button
      locale: CHECKOUT_LOCALE[lang],
      mode: 'payment', integration_identifier: 'hearthcade_checkout_kqzvmrtd', client_reference_id: u.id, customer_email: u.email, metadata: meta,
      payment_intent_data: { metadata: meta },
      line_items: { 0: { quantity: 1, price_data: { currency: CURRENCY, unit_amount: effAmount, ...(taxOn ? { tax_behavior: 'inclusive' } : {}), product_data: { name, description: `Sold by ${OPERATOR.name} on ${brand}`, ...(taxOn && taxCode ? { tax_code: taxCode } : {}) } } } },
      // The billing address is always asked for: Stripe Tax uses it, and a payment billed to a place Stripe prohibits is
      // refunded (blockedRefund). Stripe Tax (setting stripe_tax_enabled): the listed price includes any tax.
      billing_address_collection: 'required',
      ...(taxOn ? { automatic_tax: { enabled: true } } : {}),
      // GBP is the integration currency; Adaptive Pricing may show an eligible buyer their own currency (kept as evidence
      // on the sale), and buyer Alipay is outside the launch payment methods.
      adaptive_pricing: { enabled: true },
      excluded_payment_method_types: { 0: 'alipay' },
      // The seller, next to the Pay button, with the terms the purchase falls under, in the buyer's language (src/checkout-text.ts).
      custom_text: { submit: { message: sellerNote(lang, { brand, operator: OPERATOR.name, origin, waiver: !!consentAt, skill, giftFor: gift ? o.giftFor : undefined }) } },
      success_url: `${backOrigin}${back}${back.includes('?') ? '&' : '?'}paid={CHECKOUT_SESSION_ID}`, cancel_url: `${backOrigin}${back}`,
      ...(stripeExpSec ? { expires_at: stripeExpSec } : {}),
    }, { idempotencyKey: orderId });
  } catch (err) {
    if (promoId) await releasePromoHold(c.env.DB, orderId, null).catch(() => {});
    await c.env.DB.prepare("UPDATE orders SET status = 'failed' WHERE id = ? AND status = 'open'").bind(orderId).run().catch(() => {});
    throw err;
  }
  await c.env.DB.batch([
    c.env.DB.prepare('INSERT OR IGNORE INTO checkout_sessions (id, user_id, kind, consent_at, created_at, order_id, currency) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(session.id, u.id, kind, consentAt, now(), orderId, CURRENCY),
    c.env.DB.prepare('UPDATE orders SET session_id = ? WHERE id = ?').bind(session.id, orderId),
    ...(metadata.coupon_id ? [holdFor(c.env.DB, metadata.coupon_id, u.id, session.id)] : []),
    ...(promoId ? [c.env.DB.prepare('UPDATE promo_holds SET session_id = ? WHERE order_id = ?').bind(session.id, orderId)] : []),
  ]);
  return c.json({ url: session.url });
  }
}

// Creator licenses (src/license.ts). The web app's license page lists what can be bought; choosing one opens Stripe
// Checkout, or grants it at once when that license is free. Active term holders may upgrade to lifetime.
api.get('/license', async (c) => {
  const u = requireUser(c), s = await getSettings(c.env);
  c.header('cache-control', 'private, no-store');
  return c.json(licenseView(u, s, stripeReady(c.env)));
});

api.post('/billing/license', async (c) => {
  const u = requireUser(c), s = await getSettings(c.env), b = await c.req.json<{ plan?: string }>().catch(() => ({} as { plan?: string }));
  if (!isPlan(b.plan)) throw bad('Choose a license: "term" or "lifetime".');
  const lic = await currentLicense(c.env, u.id);
  if (lic.active && !(lic.plan === 'term' && b.plan === 'lifetime')) {
    throw new AppError(409, 'You already have a valid creator license.', 'already');
  }
  const o = offerOf(s, b.plan);
  if (o.cents === 0) { await grantLicense(c.env, s, u.id, o.plan, 'admin', `free:${o.plan}:${u.id}:${now()}`, 0); return c.json({ ok: true, granted: o.plan }); }
  return checkout(c, u, `${s.brand_name} ${planName(o.plan, o.days)}`, o.cents, { kind: 'creator_fee', user_id: u.id, plan: o.plan }, '/license', { returnOrigin: c.get('sites')?.creator });
});

// ----- the Creator Store: build skills, free or sold, each under its game (src/skills.ts) -------------------------------
api.get('/creator-store', async (c) => {
  c.header('cache-control', 'private, no-store');
  const pg = parsePage((k) => c.req.query(k), 24, 100);
  return c.json(await storeList(c.env, c.get('reqOrigin') || c.get('origin'), c.get('user'), { query: c.req.query('q'), price: c.req.query('price'), sort: c.req.query('sort'), limit: pg.limit, offset: pg.offset }));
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
  const u = requireUser(c), s = await getSettings(c.env), p = await getProject(c.env, c.req.param('slug'));
  if (!p || p.status !== 'live' || !p.open_implementation) throw notFound('That build skill is not in the Creator Store.');
  if (!(p.skill_price_cents > 0)) throw bad('This build skill is free.');
  if (!s.paid_skills_enabled) throw forbidden('Build skill sales are turned off on this platform.');
  if (u.id === p.owner_id) throw bad('This is your own game\'s skill.');
  if (await ownsSkill(c.env, u.id, p.id)) throw new AppError(409, 'You already own this build skill.', 'already');
  const live = await liveSkill(c.env, p);
  if (!live || live.generated) throw new AppError(409, 'This build skill is not written yet.', 'not_ready');
  return checkout(c, u, `Build skill: ${p.title}`, p.skill_price_cents, { kind: 'skill', user_id: u.id, project_id: p.id }, `/creator-store/${p.slug}`, { listPence: p.skill_price_cents, owner: p.owner_id, digitalGoods: true, returnOrigin: c.get('sites')?.creator });
});

api.post('/games/:slug/buy', async (c) => {
  const u = requireUser(c), p = await liveGame(c, c.req.param('slug'));
  if (p.status !== 'live') throw new AppError(409, 'This game is offline.', 'offline');
  if (p.price_cents <= 0) throw bad('This game is free.');
  // paid_games_enabled off stops new game sales, not only new prices: a game priced earlier is not sold either
  if (!(await getSettings(c.env)).paid_games_enabled) throw new AppError(409, 'This game is not for sale right now.', 'not_for_sale');
  if (u.id === p.owner_id) throw bad('This is your own game.');
  if (await owns(c.env, u.id, p.id)) throw new AppError(409, 'You already own this game.', 'already');
  // During a sale the buyer pays the sale price. The checkout closes when the sale ends (Stripe keeps a session open at
  // least 30 minutes), so a sale price is never charged long after the sale. Stripe's amount_total is what gets recorded,
  // and what a refund gives back.
  // A discount code comes off the regular price; the buyer pays the lower of it and any sale (src/coupons.js).
  // A player who owns another game of one of its bundles gets the bundle's discount (src/bundles.js). Discounts do not
  // stack: the buyer pays the lowest of them.
  const b = await c.req.json<{ coupon?: string }>().catch(() => ({} as { coupon?: string }));
  const cp = b.coupon ? await checkDiscount(c.env.DB, b.coupon, p, u.id, now(), false, { secret: c.env.SESSION_SECRET }).catch(couponErr) : null;
  const floor = (await getSettings(c.env)).min_paid_price_cents;
  const sale = saleOf(p), base = atPaidFloor(sale ? sale.price_cents : p.price_cents, p.price_cents, floor);
  const withCode = cp ? atPaidFloor(discounted(p.price_cents, cp.percent_off, sale ? sale.price_cents : null), p.price_cents, floor) : base;
  const offer = await bundleOffer(c.env.DB, p, u.id, await bundleSettled(c.env), floor), useBundle = !!offer && offer.price_cents < withCode;
  const amount = useBundle ? offer!.price_cents : withCode;
  // a checkout with a code closes within the hour its use is held for (src/coupons.js HOLD_MS), so a code switched off
  // meanwhile is honoured for at most that hour
  const closeBy = Math.min(sale ? sale.ends_at : Infinity, cp && !useBundle ? now() + COUPON_HOLD_MS : Infinity);
  // A code's use is held only after acquiring the per-buyer checkout lock (so a concurrent checkout_opening never leaves
  // an orphan hold), and any failure before a Stripe session is persisted releases that hold at once (PLAYER-P3-5).
  const unhold = () => cp ? c.env.DB.prepare('DELETE FROM coupon_holds WHERE coupon_id = ? AND user_id = ? AND session_id IS NULL').bind(cp.id, u.id).run().catch(() => {}) : null;
  let heldInSlot = false;
  const onSlot = cp && !useBundle ? async () => {
    await checkDiscount(c.env.DB, b.coupon, p, u.id, now(), true, { secret: c.env.SESSION_SECRET }).catch(couponErr);
    heldInSlot = true;
  } : undefined;
  try {
    return await checkout(c, u, p.title, amount, { kind: 'game', user_id: u.id, project_id: p.id, ...(sale ? { sale_regular_cents: String(sale.regular_cents), sale_ends_at: String(sale.ends_at) } : {}), ...(cp && !useBundle ? { coupon_id: cp.id } : {}), ...(useBundle ? { bundle_id: offer!.bundle_id } : {}) }, `/g/${p.slug}`, { open: freeSkillShared(p), listPence: p.price_cents, owner: p.owner_id, digitalGoods: true, closeBy: Number.isFinite(closeBy) ? closeBy : undefined, onSlot });
  } catch (e) {
    if (heldInSlot && (e as AppError)?.code !== 'checkout_opening') await unhold();
    throw e;
  }
});

// ----- gifts between friends (src/gifts.ts) -------------------------------------------------------------------------------
const playerId = (v: unknown) => { const id = String(v || ''); if (!/^[A-Za-z0-9_-]{2,64}$/.test(id)) throw bad('Choose a friend.'); return id; };
const giftEvent = (p: { id: string; slug: string; title: string }) => ({ id: p.id, slug: p.slug, title: p.title });

// Buy a game for a friend: the same Checkout at the price the game sells for now, a gift's own non-refundable terms, and
// the game lands with the friend once paid (applySession). request: the gift request this answers, if any.
api.post('/games/:slug/gift', async (c) => {
  const u = requireUser(c), s = await getSettings(c.env), p = await liveGame(c, c.req.param('slug'));
  const b = await c.req.json<{ to?: string; request?: string }>().catch(() => ({} as { to?: string; request?: string }));
  const to = playerId(b.to);
  await rateLimit(c.env, 'gift:' + u.id, 20, 3600);
  await checkGift(c.env, s, u.id, to, p);
  const friend = (await c.env.DB.prepare('SELECT name FROM users WHERE id = ?').bind(to).first<{ name: string }>())!.name;
  const sale = saleOf(p), amount = sale ? sale.price_cents : p.price_cents;
  const request = typeof b.request === 'string' && /^gfr_[A-Za-z0-9]+$/.test(b.request) ? b.request : undefined;
  return checkout(c, u, `Gift: ${p.title} for ${friend}`.slice(0, 250), amount, { kind: 'gift', user_id: u.id, recipient_id: to, project_id: p.id, ...(request ? { request_id: request } : {}), ...(sale ? { sale_regular_cents: String(sale.regular_cents), sale_ends_at: String(sale.ends_at) } : {}) }, `/g/${p.slug}?gift=1`, { open: freeSkillShared(p), listPence: p.price_cents, owner: p.owner_id, beneficiary: to, digitalGoods: true, closeBy: sale ? sale.ends_at : undefined, giftFor: friend.slice(0, 60) });
});
// "Gift me this game": ask a friend to buy it for you.
api.post('/games/:slug/gift-request', async (c) => {
  const u = requireUser(c), s = await getSettings(c.env), p = await liveGame(c, c.req.param('slug'));
  const b = await c.req.json<{ to?: string; note?: string }>().catch(() => ({} as { to?: string; note?: string }));
  const to = playerId(b.to);
  await rateLimit(c.env, 'giftreq:' + u.id, 30, 86400);
  const r = await askForGift(c.env, s, u.id, to, p, b.note);
  if (r.created) await pushTo(c.env, to, { kind: 'gift_request', from: { id: u.id, name: u.name }, game: giftEvent(p), request: r.request.id });
  return c.json({ ok: true, request: r.request.id, already: !r.created });
});
// Friends to pick from on a game page, each with whether they can receive this game.
api.get('/games/:slug/gift-friends', async (c) => {
  const u = requireUser(c), p = await liveGame(c, c.req.param('slug'));
  c.header('cache-control', 'private, no-store');
  return c.json({ friends: await giftableFriends(c.env, u.id, p) });
});
api.get('/me/gifts', async (c) => {
  const u = requireUser(c), s = await getSettings(c.env);
  c.header('cache-control', 'private, no-store');
  const q = (k: string) => c.req.query(k);
  const paged = ['incoming_page', 'outgoing_page', 'received_page', 'sent_page', 'per_page'].some((k) => q(k) != null && q(k) !== '');
  if (!paged) return c.json({ enabled: giftsOn(s), ...(await giftOverview(c.env, u.id)) });
  const rawPer = Math.floor(Number(q('per_page') || 10));
  const per = Number.isFinite(rawPer) ? Math.max(1, Math.min(100, rawPer)) : 10;
  const sec = (k: string) => {
    const p = Math.floor(Number(q(k) || 1));
    const page = Number.isFinite(p) ? Math.max(1, Math.min(10_000, p)) : 1;
    return { limit: per, offset: (page - 1) * per };
  };
  return c.json({
    enabled: giftsOn(s),
    per_page: per,
    ...(await giftOverview(c.env, u.id, now(), { incoming: sec('incoming_page'), outgoing: sec('outgoing_page'), received: sec('received_page'), sent: sec('sent_page') })),
  });
});
api.post('/me/gifts/requests/:id/decline', async (c) => {
  const u = requireUser(c), r = await declineGift(c.env, u.id, c.req.param('id'));
  const p = await c.env.DB.prepare('SELECT id, slug, title FROM projects WHERE id = ?').bind(r.project_id).first<{ id: string; slug: string; title: string }>();
  await pushTo(c.env, r.from_id, { kind: 'gift_declined', by: { id: u.id, name: u.name }, game: p ? giftEvent(p) : null, request: r.id });
  return c.json({ ok: true });
});
api.delete('/me/gifts/requests/:id', async (c) => {
  const u = requireUser(c), r = await cancelGiftRequest(c.env, u.id, c.req.param('id'));
  await pushTo(c.env, r.to_id, { kind: 'counts' });
  return c.json({ ok: true });
});

// The page showing a game (the store page, or the console's preview) checks in every 30 seconds while the game is open,
// saying how long the game was on screen since the last check-in. This is the platform's play clock (src/play-clock.ts):
// it runs on the platform's own origin with the player's sign-in, so the game, on another origin, cannot send it. Every
// play number (counted plays, play time, players online, the player's record, trial time, refund play time) comes from it.
api.post('/plays/:sid/seen', async (c) => {
  const s = await getSettings(c.env), sid = c.req.param('sid');
  const b = await c.req.json<{ visible_ms?: number; final?: boolean }>().catch(() => ({} as { visible_ms?: number; final?: boolean }));
  const final = b.final === true;   // the page is leaving the game (R17: a session that just stops has an unknown tail)
  // At scale (play_clock_do) the check-in goes to the player's clock in a Durable Object. Its ticket says whose it is
  // without a database read, and the clock confirms the sign-in once a minute (src/clock-do.ts). Free-trial sessions,
  // and anything the clock does not know, take the database path below.
  if (s.play_clock_do && c.env.PLAY_CLOCK) {
    const ticketed = await readClockTicket(c.env.SESSION_SECRET, c.req.header(CLOCK_HEADER), sid, await loginIdOf(c.req.raw));
    // the sign-in middleware skipped its lookup for a ticketed check-in (src/index.ts): without a good ticket, look now
    const player = ticketed && (!isGuestId(ticketed) || ticketed === await guestCookieId(c.env, c.req.raw)) ? ticketed
      : ((c.get('user') ?? await userFromRequest(c.env, c.req.raw))?.id || await existingGuestId(c.env, c.req.raw));
    if (!player) throw new AppError(401, 'Sign in first.', 'unauthenticated');
    const r = await playClock(c.env, player).checkIn(sid, player, b.visible_ms, now(), s.play_min_seconds, final);
    if (r.ok || r.reason !== 'unknown') { return c.json(JSON.parse(JSON.stringify(r))); }
    return c.json(await checkIn(c.env, s, sid, player, b.visible_ms, now(), final));
  }
  const u = c.get('user'), player = u?.id || await existingGuestId(c.env, c.req.raw);
  if (!player) throw new AppError(401, 'Sign in first.', 'unauthenticated');
  return c.json(await checkIn(c.env, s, sid, player, b.visible_ms, now(), final));
});

// A buyer refunds a game themselves (src/refunds.ts): within refund_window_hours of buying it and with less than
// refund_max_play_minutes played, once per game. The server checks every rule; an eligible refund goes back through
// Stripe at once, access goes and the creator's credit (still on hold) is taken back. What the platform cannot settle
// by itself becomes a request an admin decides. Build skills are non-refundable.
async function buyerRefund(c: Ctx, purchaseId: string | null, projectId: string | null) {
  const u = requireUser(c), s = await getSettings(c.env);
  await rateLimit(c.env, 'refund:' + u.id, 5, 3600);
  const b = await c.req.json<{ note?: string }>().catch(() => ({} as { note?: string }));
  // the play time a refund depends on must be the clock's latest, not its last batch (src/clock-do.ts)
  if (s.play_clock_do && c.env.PLAY_CLOCK) await playClock(c.env, u.id).flush();
  let id = purchaseId;
  if (!id) {
    const x = await c.env.DB.prepare("SELECT id FROM purchases WHERE user_id = ? AND project_id = ? AND status = 'paid' ORDER BY created_at DESC LIMIT 1").bind(u.id, projectId).first<{ id: string }>();
    if (!x) throw new AppError(409, 'You have no purchase of this game to refund.', 'not_refundable');
    id = x.id;
  }
  const r = await requestRefund(c.env, s, u.id, id, String(b.note || ''), stripePay(c.env), c.get('origin'));
  return c.json({ ok: true, status: r.status, id: r.id, review: r.review_reason, timeline: '5-10 business days' });
}
api.post('/games/:slug/refund', async (c) => {
  const p = await c.env.DB.prepare('SELECT id FROM projects WHERE slug = ?').bind(c.req.param('slug')).first<{ id: string }>();
  if (!p) throw notFound('That game is not available.');
  return buyerRefund(c, null, p.id);
});
api.post('/me/purchases/:id/refund', (c) => buyerRefund(c, c.req.param('id'), null));
// The buyer's purchase history: every game and build skill bought, each game with its refund button state.
api.get('/me/purchases', async (c) => {
  const u = requireUser(c), s = await getSettings(c.env);
  c.header('cache-control', 'private, no-store');
  const q = (k: string) => c.req.query(k);
  const paged = ['page', 'per_page', 'limit', 'offset'].some((k) => q(k) != null && q(k) !== '');
  const pg = paged ? parsePage(q, 20, 100) : null;
  const rawStatus = String(q('status') || '').trim().toLowerCase();
  const statusFilter = rawStatus && rawStatus !== 'all' ? rawStatus : null;
  let h: Awaited<ReturnType<typeof purchaseHistory>>;
  if (!statusFilter) {
    h = await purchaseHistory(c.env, s, u.id, c.get('origin'), pg ? { limit: pg.limit, offset: pg.offset } : undefined);
  } else {
    const first = await purchaseHistory(c.env, s, u.id, c.get('origin'), { limit: 200, offset: 0 });
    const allItems = [...first.purchases];
    for (let off = 200; off < first.total; off += 200) {
      const next = await purchaseHistory(c.env, s, u.id, c.get('origin'), { limit: 200, offset: off });
      allItems.push(...next.purchases);
    }
    const matches = (st: string) => statusFilter === 'paid' ? (st === 'paid' || st === 'dispute_won' || st === 'won_duplicate') : st === statusFilter;
    const filtered = allItems.filter((x) => matches(x.status));
    const total = filtered.length;
    const purchases = pg ? filtered.slice(pg.offset, pg.offset + pg.limit) : filtered;
    const per_page = pg ? pg.per_page : first.per_page;
    const page = pg ? pg.page : 1;
    h = { ...first, purchases, total, page, per_page, pages: Math.max(1, Math.ceil(total / per_page)) };
  }
  const cases = await casesOfPurchases(c.env, u.id, h.purchases.map((x) => x.id));
  return c.json({ ...h, purchases: h.purchases.map((x) => ({ ...x, help: cases.get(x.id) || null })), help_escalate_hours: s.purchase_help_escalate_hours });
});

// Purchase help (src/purchase-help.ts): platform-first support; cases open in 'escalated' for the platform and appear
// in the creator's inbox when the platform asks for creator technical help ('ask_creator').
api.get('/me/purchases/:id/help', async (c) => {
  const u = requireUser(c);
  c.header('cache-control', 'private, no-store');
  const k = await buyerCase(c.env, u.id, c.req.param('id'));
  return c.json({ case: k ? await caseView(c.env, k, 'buyer') : null });
});
api.post('/me/purchases/:id/help', async (c) => {
  const u = requireUser(c);
  await rateLimit(c.env, 'pchelp:' + u.id, 20, 3600);
  const b = await c.req.json<{ body?: string; topic?: string }>().catch(() => ({} as any));
  const k = await buyerWrite(c.env, u.id, c.req.param('id'), b, c.get('origin'));
  return c.json({ case: await caseView(c.env, k, 'buyer') });
});
api.post('/me/purchase-help/:id/escalate', async (c) => {
  const u = requireUser(c);
  await rateLimit(c.env, 'pchelpesc:' + u.id, 10, 3600);
  const b = await c.req.json<{ note?: string }>().catch(() => ({} as any));
  return c.json({ case: await caseView(c.env, await escalate(c.env, u.id, c.req.param('id'), b.note, c.get('origin')), 'buyer') });
});
api.post('/me/purchase-help/:id/resolve', async (c) => {
  const u = requireUser(c);
  return c.json({ case: await caseView(c.env, await buyerResolve(c.env, u.id, c.req.param('id')), 'buyer') });
});
// The owner's conversations, or with ?project=<id> one game's, for the owner or a member with buyer messages read
// (that game's only: a member never sees the owner's other games).
api.get('/console/purchase-help', async (c) => {
  const u = requireUser(c);
  c.header('cache-control', 'private, no-store');
  const pg = parsePage((k) => c.req.query(k), 10, 50);
  const f = c.req.query('filter') as CaseFilter | undefined;
  const filter = f && CASE_FILTERS.includes(f) ? f : null;
  const pid = c.req.query('project'), proj = pid ? await accessProject(c.env, u, String(pid), 'buyers_read') : null;
  const [r, s] = await Promise.all([creatorCases(c.env, proj ? proj.p.owner_id : u.id, { limit: pg.limit, offset: pg.offset, filter, project: proj?.p.id }), getSettings(c.env)]);
  return c.json({ cases: r.cases, waiting: r.waiting, counts: r.counts, all: r.all, escalate_hours: s.purchase_help_escalate_hours, ...pageMeta(r.total, pg.page, pg.per_page),
    ...(proj ? { you: { reply: can(proj.access, 'buyers_reply'), refund: can(proj.access, 'refund') } } : {}) });
});
/** A conversation and what the caller may do on it: its game's owner, or a member of that game with `need`. */
async function caseFor(c: Ctx, need: Action) {
  const u = requireUser(c), k = await caseById(c.env, c.req.param('id') || '');
  const access = k ? await accessFor(c.env, u, { id: k.project_id, owner_id: k.owner_id }) : null;
  if (!k || !access) throw notFound('No such conversation.');
  if (!can(access, need)) await accessProject(c.env, u, k.project_id, need);   // refuses with what is missing
  return { u, k, access, you: { reply: can(access, 'buyers_reply'), refund: can(access, 'refund') } };
}
api.get('/console/purchase-help/:id', async (c) => {
  const { k, you } = await caseFor(c, 'buyers_read');
  c.header('cache-control', 'private, no-store');
  return c.json({ case: await caseView(c.env, k, 'creator'), you });
});
api.post('/console/purchase-help/:id/reply', async (c) => {
  const { u, k, you } = await caseFor(c, 'buyers_reply');
  await rateLimit(c.env, 'pchelp:' + u.id, 60, 3600);
  const b = await c.req.json<{ body?: string }>().catch(() => ({} as any));
  return c.json({ case: await caseView(c.env, await creatorWrite(c.env, k.owner_id, k.id, b, c.get('origin'), u.id), 'creator'), you });
});
// A reply drafted for the creator to review (by the creator assistant, which says so in a header, or by the creator):
// kept on the conversation, never sent. The creator sends it from the conversation (POST .../reply). DELETE drops it.
api.put('/console/purchase-help/:id/draft', async (c) => {
  const { u, k, you } = await caseFor(c, 'buyers_reply');
  await rateLimit(c.env, 'pchelpdraft:' + u.id, 120, 3600);
  const b = await c.req.json<{ body?: string }>().catch(() => ({} as any));
  return c.json({ case: await caseView(c.env, await saveDraft(c.env, k.owner_id, k.id, { body: b.body }, 'assistant'), 'creator'), you });
});
api.delete('/console/purchase-help/:id/draft', async (c) => {
  const { k, you } = await caseFor(c, 'buyers_reply');
  return c.json({ case: await caseView(c.env, await saveDraft(c.env, k.owner_id, k.id, { body: '' }, 'assistant'), 'creator'), you });
});
// The refund of the sale: the game's owner, an admin of the project, or a member with buyer messages edit AND finance
// edit (sanchai 2026-12-13). The owner's share comes off the owner's earnings as before; money moves, so it needs a
// fresh proof it is them (audit H2).
api.post('/console/purchase-help/:id/refund', async (c) => {
  const { u, k, you } = await caseFor(c, 'refund');
  await requireConfirmed(c);
  await rateLimit(c.env, 'pchelpref:' + u.id, 20, 3600);
  const b = await c.req.json<{ note?: string }>().catch(() => ({} as any));
  const out = await creatorRefund(c.env, await getSettings(c.env), k.owner_id, k.id, b.note, stripePay(c.env), c.get('origin'), u.id);
  if (u.id !== k.owner_id) await logEvent(c.env, k.project_id, 'refund', `Refund sent from a buyer conversation by team member ${u.name || u.id}`, null, 'console').catch(() => {});
  return c.json({ case: await caseView(c.env, out, 'creator'), you });
});
// A member who may answer buyers but not refund asks for the refund; no money moves (src/purchase-help.ts teamRefundRequest).
api.post('/console/purchase-help/:id/refund-request', async (c) => {
  const { u, k, you } = await caseFor(c, 'buyers_reply');
  await rateLimit(c.env, 'pchelpreq:' + u.id, 30, 3600);
  const b = await c.req.json<{ note?: string }>().catch(() => ({} as any));
  const out = await teamRefundRequest(c.env, k.owner_id, k.id, u.id, b.note);
  await logEvent(c.env, k.project_id, 'refund_request', `Refund requested by ${u.name || u.id}`, null, 'console').catch(() => {});
  return c.json({ case: await caseView(c.env, out, 'creator'), you });
});

async function creatorFeeSession(env: Env, paymentIntent: string): Promise<string | null> {
  // A Stripe failure here must reach the webhook's caller, so Stripe retries the event instead of it being dropped.
  // Creator licenses are the platform's own sales, so the session is on the platform's account.
  const list = await stripe<{ data: { id: string }[] }>(env, 'GET', '/checkout/sessions', { payment_intent: paymentIntent, limit: 1 });
  return list.data[0]?.id || null;
}

/** Takes back a creator license whose payment was refunded or disputed. A replay (the status already changed, the Worker
 *  stopped before the books or the account) finishes what is left (review v1 P1-06). */
async function revokeCreatorFee(env: Env, paymentIntent: string, status: 'refunded' | 'disputed' = 'refunded', disputeId?: string | null): Promise<void> {
  const sid = await creatorFeeSession(env, paymentIntent);
  if (!sid) return;
  const pay = await env.DB.prepare("SELECT id, user_id, status FROM payments WHERE provider_ref = ? AND kind = 'creator_fee'").bind(sid).first<{ id: string; user_id: string; status: string }>();
  if (!pay || (pay.status !== 'paid' && pay.status !== status)) return;
  if (pay.status === 'paid') await env.DB.batch([env.DB.prepare("UPDATE payments SET status = ? WHERE id = ? AND status = 'paid'").bind(status, pay.id), syncLicenseStmt(env, pay.user_id)]);
  if (status === 'refunded') await bookLicenseRefunds(env, pay.id, paymentIntent); else await bookLicenseChange(env, pay.id, 'license_dispute', disputeId);   // F16
  await syncLicense(env, pay.user_id);   // any other paid grant (an admin grant, a later payment) still counts
  const u = await userById(env, pay.user_id);
  if (u && !u.creator) await revokeLicensedAccess(env, pay.user_id).catch(() => {});   // work on projects they were invited to goes on
}

/**
 * A creator license payment follows Stripe's refunds on it, whichever refund event arrives (charge.refunded, refund.created,
 * refund.updated, refund.failed) (audit R03 re-review): src/license.ts followLicenseRefunds books each refund as it
 * succeeds or fails, ends the license once the whole payment is refunded, and gives it back if that refund fails later.
 * Payments of games and skills are left to the sale's own refund flow; Stripe is asked for the session only otherwise.
 */
async function settleLicenseRefunds(env: Env, pi: string, total?: number, currency?: string | null): Promise<void> {
  if (await env.DB.prepare('SELECT 1 FROM purchases WHERE payment_intent = ?1 UNION ALL SELECT 1 FROM skill_purchases WHERE payment_intent = ?1 LIMIT 1').bind(pi).first()) return;
  const sid = await creatorFeeSession(env, pi);
  const pay = sid ? await env.DB.prepare("SELECT id, user_id, status, amount_cents, currency FROM payments WHERE provider_ref = ? AND kind = 'creator_fee'").bind(sid).first<{ id: string; user_id: string; status: string; amount_cents: number; currency: string | null }>() : null;
  if (!pay) return;
  const out = await followLicenseRefunds(env, pay, pi, total, (lines) => moneyAlertMail(env, 'a failed license refund met another license', lines), currency);
  if (out === 'revoked') {
    const u = await userById(env, pay.user_id);
    if (u && !u.creator) await revokeLicensedAccess(env, pay.user_id).catch(() => {});   // work on projects they were invited to goes on
  }
}

/** A disputed creator license payment that the platform won: the license comes back. A replay finishes the books. */
async function restoreCreatorFee(env: Env, paymentIntent: string, disputeId?: string | null): Promise<void> {
  const sid = await creatorFeeSession(env, paymentIntent);
  if (!sid) return;
  const pay = await env.DB.prepare("SELECT id, user_id, status FROM payments WHERE provider_ref = ? AND kind = 'creator_fee'").bind(sid).first<{ id: string; user_id: string; status: string }>();
  if (!pay || (pay.status !== 'disputed' && pay.status !== 'paid')) return;
  if (pay.status === 'disputed') await env.DB.batch([env.DB.prepare("UPDATE payments SET status = 'paid' WHERE id = ? AND status = 'disputed'").bind(pay.id), syncLicenseStmt(env, pay.user_id)]);
  await bookLicenseChange(env, pay.id, 'license_dispute_won', disputeId);   // F16; booked once per dispute, nothing when never lost
  await syncLicense(env, pay.user_id);
}

/**
 * Makes sure the sale behind a payment is recorded before a refund or dispute is applied to it. Stripe does not promise
 * event order, and a chargeback on a fresh payment can arrive before checkout.session.completed; without this the dispute
 * would find nothing to reverse and the late sale would then grant the game anyway.
 */
async function syncPayment(env: Env, paymentIntent: string): Promise<void> {
  const list = await stripe<{ data: any[] }>(env, 'GET', '/checkout/sessions', { payment_intent: paymentIntent, limit: 1 });
  if (list.data[0]) await applySession(env, list.data[0], false);
}

/**
 * Gives a second game, gift or skill payment straight back and records the refund like any other (external review
 * 2026-12-13): Stripe can leave it pending and fail it later, so the duplicate's refunded_at is set only once Stripe
 * reports it succeeded (settleStripeRefunds sets it then), and a failure is listed for an admin and emailed. Returns when
 * it was refunded, or null while it is under way.
 */
async function giveBackDuplicate(env: Env, pi: string, session: any, buyer: string): Promise<number | null> {
  // the money in and its refund are in the books, and its processing fee is booked later (review v1 P1-03, audit A-13)
  const t = await orderTerms(env, session);
  await recordGiveBack(env, { userId: buyer, sessionId: session.id, paymentIntent: pi, amount: Number(session.amount_total || 0), currency: t.currency || CURRENCY, presentment: t.presentment, orderId: t.orderId });
  const sid = String(session.id);
  const r = await refundDuplicate(env, pi, sid);
  if (!r?.id) return null;
  const { newlyFailed } = await recordStripeRefund(env, { ...r, payment_intent: pi });
  if (newlyFailed) await refundFailedAlert(env);
  await followGiveBack(env, pi);
  return r.status === 'succeeded' ? now() : null;
}

/** Gives a second payment straight back (the buyer already owns it, or the license was already granted). */
async function refundDuplicate(env: Env, pi: string, sessionId: string): Promise<StripeRefund> {
  return stripe<StripeRefund>(env, 'POST', '/refunds', { payment_intent: pi, reason: 'duplicate', metadata: { session: sessionId } }, { idempotencyKey: 'dup:' + sessionId });
}

/**
 * The terms a paid Checkout Session is recorded under: its order (written before Stripe was called, with the commission
 * and policy locked), the GBP amounts Stripe confirms (integration currency, tax), and what the buyer actually paid when
 * Adaptive Pricing showed them their own currency. A session without an order (opened before GBP) keeps its own currency
 * and is recorded as evidence only (src/earnings.ts recordPurchase).
 */
async function orderTerms(env: Env, session: any) {
  const orderId = String(session?.metadata?.order_id || '') || null;
  const order = orderId ? await env.DB.prepare('SELECT * FROM orders WHERE id = ?').bind(orderId).first<{ commission_bps: number; fee_policy: string; amount_pence: number; open_implementation: number; platform_subsidy_pence: number; kind: string; user_id: string; project_id: string | null; beneficiary_id: string | null; currency: string | null }>() : null;
  const pd = session?.presentment_details;
  const currency = String(session?.currency || '').toLowerCase();
  // v7.5 §4: the paid amount is checked against the stored order before the sale is credited. The buyer paid, so the sale
  // is granted, but a different amount holds the sale's earnings for an admin (src/earnings.ts recordPurchase). The total
  // charged is checked as well as the subtotal, and the order must be for this buyer, item and beneficiary (review v1
  // P1-02: a £10 subtotal charged £5 in total was credited as £10).
  const mismatch = order ? orderMismatch(session, order, orderId!, currency) : null;
  return {
    ...(mismatch ? { amountMismatch: mismatch } : {}),
    currency, taxCents: Number(session?.total_details?.amount_tax || 0), orderId: order ? orderId : null,
    ...(order ? { commissionBps: order.commission_bps, feePolicy: order.fee_policy, openImplementation: !!order.open_implementation, subsidyPence: order.platform_subsidy_pence || 0 } : {}),
    presentment: pd?.presentment_currency && String(pd.presentment_currency).toLowerCase() !== currency ? { currency: String(pd.presentment_currency), amount: Number(pd.presentment_amount) } : null,
  };
}

/**
 * A payment whose billing address is in a place where Stripe prohibits dealings (the four countries, or Crimea,
 * Sevastopol, Donetsk or Luhansk by the address's region or city name) (src/regions.ts, terms §8) is never granted or
 * credited: its order is held as 'blocked' first, so later calls (webhook retries, the return page) never grant it,
 * and the whole payment is refunded under a key tied to the session, so two callers at once refund once. The refund is
 * recorded like any other Stripe refund (stripe_refunds): it can stay pending and fail later, in which case the
 * refund.failed webhook (syncRefund) lists it under Admin, Money, failed refunds and emails the admins. The buyer is
 * told it was refunded only once Stripe reports the refund succeeded; until then, that it is being refunded.
 * Returns null when the payment is not blocked, else 'blocked_refunded' or 'blocked_refund_pending'.
 */
async function blockedRefund(env: Env, session: any, pi: string | null): Promise<'blocked_refunded' | 'blocked_refund_pending' | 'unavailable_refunded' | 'unavailable_refund_pending' | null> {
  const orderId = String(session?.metadata?.order_id || '');
  if (!orderId || !pi) return null;
  const order = await env.DB.prepare('SELECT kind, user_id, beneficiary_id, status, owner_id, project_id, created_at FROM orders WHERE id = ?').bind(orderId).first<{ kind: string; user_id: string; beneficiary_id: string | null; status: string; owner_id: string | null; project_id: string | null; created_at: number }>();
  if (!order) return null;
  let seller = order.status === 'blocked_seller';
  if (order.status !== 'blocked' && order.status !== 'blocked_refunded' && !seller) {
    if (order.status !== 'open') return null;
    const address = session?.customer_details?.address || null;
    // A seller confirmed as a sanctions match (or with an L4 finding) after this checkout opened (external review
    // 2026-12-13): nothing of theirs may be sold, so a payment that arrives late is given back like a prohibited place's.
    // So is one for a game taken down for a violation, unpublished/offline, under DMCA hold, or violating gift pre-delivery
    // invariants after the checkout opened.
    seller = !prohibitedAddress(address) && ((!!order.owner_id && await sellerBarred(env, order.owner_id)) || (!!order.project_id && await takenDownSince(env, order.project_id, order.created_at)) || await orderUnavailable(env, order));
    if (!seller && !prohibitedAddress(address)) return null;
    // held before the refund: whatever happens to the refund, this order is never fulfilled
    await env.DB.prepare("UPDATE orders SET status = ? WHERE id = ? AND status = 'open'").bind(seller ? 'blocked_seller' : 'blocked', orderId).run();
    if (session?.metadata?.coupon_id && session?.metadata?.user_id) {
      await releaseHold(env.DB, session.metadata.coupon_id, session.metadata.user_id, session.id);
    }
    await releasePromoHold(env.DB, orderId, session?.id || null);
  }
  // refunds already on record for the payment (an earlier call, its webhook, or one made by hand) count towards the
  // whole amount; only what they leave is asked for, so the buyer always gets everything back
  // Stripe's refund amounts are in the charge's own currency: the buyer's, when Adaptive Pricing showed them one, else the
  // order's GBP. The whole and what is already refunded are both read in it, never pence against cents of another
  // currency (daily payment check, low item).
  const pd = session?.presentment_details, own = String(session?.currency || 'gbp').toLowerCase();
  const cur = pd?.presentment_currency && String(pd.presentment_currency).toLowerCase() !== own ? String(pd.presentment_currency).toLowerCase() : own;
  const total = cur === own ? Number(session?.amount_total || 0) : Number(pd.presentment_amount || 0);
  const sums = async () => (await env.DB.prepare("SELECT COALESCE(SUM(CASE WHEN status = 'succeeded' THEN amount ELSE 0 END), 0) AS done, COALESCE(SUM(CASE WHEN status IN ('succeeded', 'pending', 'requires_action') THEN amount ELSE 0 END), 0) AS live FROM stripe_refunds WHERE payment_intent = ?1 AND COALESCE(lower(currency), ?2) = ?2").bind(pi, cur).first<{ done: number; live: number }>()) || { done: 0, live: 0 };
  const t = await orderTerms(env, session);
  await recordGiveBack(env, { userId: String(session?.metadata?.user_id || session?.client_reference_id || ''), sessionId: session.id, paymentIntent: pi, amount: Number(session?.amount_total || 0), currency: own, presentment: t.presentment, orderId });
  let { done, live } = await sums();
  const left = total - live;
  if (left > 0) {
    const country = String(session?.customer_details?.address?.country || '').toUpperCase();
    const refund = await stripe(env, 'POST', '/refunds', { payment_intent: pi, ...(live > 0 ? { amount: left } : {}), reason: 'requested_by_customer', metadata: { session: session.id, order_id: orderId, why: seller ? 'the seller can no longer sell' : `billing country ${country} is prohibited` } }, { idempotencyKey: `blocked:${session.id}:${live}` });
    await syncRefund(env, refund as any);   // recorded like any refund; a failure already in the response emails the admins
    ({ done, live } = await sums());
  }
  await followGiveBack(env, pi);
  const back = total > 0 && done >= total;
  if (seller) return back ? 'unavailable_refunded' : 'unavailable_refund_pending';
  return back ? 'blocked_refunded' : 'blocked_refund_pending';
}

/** A game offline, unpublished, under DMCA hold, price-changed, or a gift whose pre-delivery invariants no longer hold. */
async function orderUnavailable(env: Env, order: { kind: string; user_id: string; beneficiary_id: string | null; project_id: string | null }): Promise<boolean> {
  if (order.project_id) {
    const p = await env.DB.prepare('SELECT status, price_cents, open_implementation, skill_price_cents, copyright_hold, hidden_reason FROM projects WHERE id = ?')
      .bind(order.project_id).first<{ status: string; price_cents: number; open_implementation: number; skill_price_cents: number; copyright_hold: string | null; hidden_reason: string | null }>();
    if (!p || p.status !== 'live' || p.copyright_hold != null || saleStopped(p.hidden_reason, null)) return true;
    if (order.kind === 'skill' && (!p.open_implementation || !(p.skill_price_cents > 0))) return true;
    if ((order.kind === 'game' || order.kind === 'gift') && !(p.price_cents > 0)) return true;
  }
  if (order.kind === 'gift') {
    if (!order.beneficiary_id) return true;
    const why = await giftBlocker(env, order.user_id, order.beneficiary_id);
    if (why === 'inactive' || why === 'blocked' || why === 'self') return true;
  }
  return false;
}

/** A game removed, or taken down for a serious or buyer-harming violation at or after `since` (src/takedown.ts). */
async function takenDownSince(env: Env, projectId: string, since: number): Promise<boolean> {
  return !!(await env.DB.prepare("SELECT 1 FROM projects WHERE id = ? AND (status = 'removed' OR (takedown_category IS NOT NULL AND takedown_category != 'minor' AND takedown_at >= ?))").bind(projectId, since).first());
}

/** A seller nothing may be sold for: a confirmed sanctions match, or an L4 risk finding (sanctions, minors). */
async function sellerBarred(env: Env, ownerId: string): Promise<boolean> {
  const r = await env.DB.prepare("SELECT EXISTS (SELECT 1 FROM payout_profiles WHERE user_id = ?1 AND sanctions_status = 'blocked') OR EXISTS (SELECT 1 FROM risk_cases WHERE creator_id = ?1 AND finding_level >= 4) AS barred").bind(ownerId).first<{ barred: number }>();
  return !!r?.barred;
}

/** Applies a paid Checkout Session (always on the platform's own Stripe account). Safe to call more than once for the
 *  same session. */
/**
 * Records a paid Checkout Session, then applies any refund Stripe already reported for its payment (audit R14 re-review):
 * refund events can arrive before checkout.session.completed, and then found no sale to apply to. They are kept in
 * stripe_refunds, so the sale recorded now is brought in line with them without waiting for another event.
 */
async function applySession(env: Env, session: any, replayPending = true): Promise<string> {
  const out = await recordSession(env, session);
  const pi = typeof session?.payment_intent === 'string' ? session.payment_intent : session?.payment_intent?.id || null;
  if (pi && ['game', 'gift', 'skill', 'creator_fee'].includes(out) && await env.DB.prepare('SELECT 1 FROM stripe_refunds WHERE payment_intent = ?').bind(pi).first()) {
    if (out === 'creator_fee') {
      const pay = await env.DB.prepare("SELECT id, user_id, status, amount_cents, currency FROM payments WHERE provider_ref = ? AND kind = 'creator_fee'").bind(session.id).first<{ id: string; user_id: string; status: string; amount_cents: number; currency: string | null }>();
      if (pay) await followLicenseRefunds(env, pay, pi, session.amount_total || undefined, (lines) => moneyAlertMail(env, 'a failed license refund met another license', lines), session.currency);
    } else {
      await env.DB.prepare('UPDATE stripe_refunds SET purchase_id = (SELECT id FROM purchases WHERE payment_intent = ?1 UNION ALL SELECT id FROM skill_purchases WHERE payment_intent = ?1 LIMIT 1) WHERE payment_intent = ?1 AND purchase_id IS NULL').bind(pi).run();
      await settleStripeRefunds(env, pi);
    }
  }
  if (replayPending && pi && ['game', 'gift', 'skill', 'creator_fee'].includes(out)) {
    const pendingEvs = (await env.DB.prepare(
      "SELECT id FROM stripe_events WHERE processed_at IS NULL AND failed_at IS NULL AND type IN ('charge.dispute.created', 'charge.dispute.updated', 'charge.dispute.closed', 'charge.dispute.funds_withdrawn', 'charge.dispute.funds_reinstated', 'radar.early_fraud_warning.created') AND received_at > ? ORDER BY received_at LIMIT 10"
    ).bind(now() - 600_000).all<{ id: string }>()).results;
    for (const evRow of pendingEvs) {
      const ev = await stripe<any>(env, 'GET', `/events/${encodeURIComponent(evRow.id)}`).catch(() => null);
      const evPi = typeof ev?.data?.object?.payment_intent === 'string' ? ev.data.object.payment_intent : ev?.data?.object?.payment_intent?.id || null;
      if (ev && evPi === pi) await processStripeEvent(env, ev).catch(() => {});
    }
  }
  return out;
}

async function recordSession(env: Env, session: any): Promise<string> {
  if (!session || session.payment_status !== 'paid') {
    if (session?.status === 'complete' && session?.payment_status === 'unpaid') {
      if (session?.metadata?.coupon_id && session?.metadata?.user_id) {
        await holdForSlowPayment(env.DB, session.metadata.coupon_id, session.metadata.user_id, undefined, session.id);
      }
      if (session?.metadata?.promo_id || session?.metadata?.order_id) {
        await holdPromoForSlowPayment(env.DB, session?.metadata?.order_id || null, session.id);
      }
    }
    return 'unpaid';
  }
  const m = session.metadata || {};
  const pi = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id || null;
  const blocked = await blockedRefund(env, session, pi);
  if (blocked) return blocked;
  if (m.kind === 'creator_fee' && m.user_id) {
    // Checkouts made before there were two licenses carry no plan: they bought the one-time unlimited license, now lifetime.
    const plan = isPlan(m.plan) ? m.plan : 'lifetime';
    const terms = await orderTerms(env, session);
    // A payment that does not match its order (another amount, buyer or item) grants nothing (review v1 P1-02: a £50
    // lifetime order paid £10 granted the lifetime license): it is given back like a duplicate and an admin is told.
    const off = terms.amountMismatch && !(await env.DB.prepare('SELECT 1 FROM payments WHERE provider_ref = ?').bind(session.id).first());
    if (off) await moneyAlertMail(env, 'a license payment did not match its order', [`${terms.amountMismatch}.`, `The license was not granted; the payment ${pi || session.id} is being refunded in full.`]).catch(() => 0);
    const r = off ? 'already_licensed' : await grantLicense(env, await getSettings(env), m.user_id, plan, 'stripe', session.id, session.amount_total || 0, false, { ...terms, paymentIntent: pi });
    if (r === 'already_licensed') {
      // The account got a valid license while this checkout was open (another tab, the other kind): the payment is given
      // back at once and kept on record as refunded, so nobody pays for a license they cannot use.
      const refund = pi ? await refundDuplicate(env, pi, session.id) : null;
      // The payment came in and is being given back: the sale is booked once with the record, and the record stays
      // 'refunding' until Stripe's refund has actually succeeded (audit R03 re-review): the refund itself is booked from
      // Stripe's own refund records like any other license refund, and a refund that fails leaves the record open and
      // an admin alerted. A second delivery of the same session finds the record and adds nothing.
      const id = 'pay_' + rid(16), amount = session.amount_total || 0, currency = String(session.currency || 'gbp').toLowerCase();
      const lines = amount > 0 && currency === CURRENCY ? licenseSaleLines(amount, Number(session?.total_details?.amount_tax || 0)) : null;
      const guard = { sql: 'EXISTS (SELECT 1 FROM payments WHERE id = ?)', args: [id] };
      await env.DB.batch([
        env.DB.prepare("INSERT OR IGNORE INTO payments (id, user_id, kind, amount_cents, provider, provider_ref, status, plan, created_at, currency, order_id, presentment_currency, presentment_amount, payment_intent) VALUES (?, ?, 'creator_fee', ?, 'stripe', ?, 'refunding', ?, ?, ?, ?, ?, ?, ?)")
          .bind(id, m.user_id, amount, session.id, plan, now(), currency, terms.orderId || null, terms.presentment?.currency?.toLowerCase() || null, terms.presentment?.amount ?? null, pi),
        ...(lines ? journal(env, id, 'license_sale', lines, { evidence: `stripe checkout ${session.id} (duplicate)`, guard }) : []),
      ]);
      if (!pi) console.error('duplicate license payment without a payment intent, not refunded', session.id);
      if (refund?.id && pi) {
        const { newlyFailed } = await recordStripeRefund(env, { ...refund, payment_intent: pi, amount: refund.amount ?? amount, currency: refund.currency || currency });
        if (newlyFailed) await refundFailedAlert(env);
        const pay = await env.DB.prepare("SELECT id, user_id, status, amount_cents, currency FROM payments WHERE provider_ref = ? AND kind = 'creator_fee'").bind(session.id).first<{ id: string; user_id: string; status: string; amount_cents: number; currency: string | null }>();
        if (pay) await followLicenseRefunds(env, pay, pi);
      }
      return 'duplicate_refunded';
    }
    return 'creator_fee';
  }
  if (m.kind === 'game' && m.user_id && m.project_id) {
    const p = await getProject(env, m.project_id);
    if (!p) return 'missing_project';
    const sale = { userId: m.user_id, projectId: p.id, ownerId: p.owner_id, title: p.title, priceCents: session.amount_total || p.price_cents, provider: 'stripe' as const, providerRef: session.id, paymentIntent: pi, ...(await orderTerms(env, session)) };
    try { await recordPurchase(env, await getSettings(env), { openImplementation: freeSkillShared(p), ...sale }); }
    catch (e) {
      // The buyer already owns the game (two checkouts open at once, or paid in two tabs): the second payment is given
      // back at once and kept on record as refunded, instead of failing and leaving the money taken.
      if (!/UNIQUE/i.test(String((e as Error).message))) throw e;
      if (await env.DB.prepare('SELECT 1 FROM purchases WHERE provider_ref = ?').bind(session.id).first()) return 'game';
      await releasePromoHold(env.DB, sale.orderId, session.id);
      const doneAt = pi ? await giveBackDuplicate(env, pi, session, m.user_id) : null;
      await env.DB.prepare("INSERT OR IGNORE INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, payment_intent, status, created_at, refunded_at, duplicate, currency, order_id) VALUES (?, ?, ?, ?, ?, 0, 0, 'stripe', ?, ?, 'refunded', ?, ?, 1, ?, ?)")
        .bind('pur_' + rid(20), m.user_id, p.id, p.owner_id, sale.priceCents, session.id, pi, now(), doneAt, sale.currency, sale.orderId).run();
      return 'duplicate_refunded';
    }
    if (m.coupon_id) await countDiscountUse(env.DB, m.coupon_id, m.user_id, session.id);
    return 'game';
  }
  if (m.kind === 'gift' && m.user_id && m.recipient_id && m.project_id) {
    // a gift: the purchase is the recipient's, the payer is gifted_by, the creator is credited as for any sale
    const p = await getProject(env, m.project_id);
    if (!p) return 'missing_project';
    const sale = { userId: m.recipient_id, projectId: p.id, ownerId: p.owner_id, title: p.title, priceCents: session.amount_total || p.price_cents, provider: 'stripe' as const, providerRef: session.id, paymentIntent: pi, giftedBy: m.user_id, ...(await orderTerms(env, session)) };
    if (m.recipient_id === p.owner_id) {
      // the friend made the game (it changed hands while the checkout was open): nothing to give, the payment goes back
      if (await env.DB.prepare('SELECT 1 FROM purchases WHERE provider_ref = ?').bind(session.id).first()) return 'gift';
      const doneAt = pi ? await giveBackDuplicate(env, pi, session, m.user_id) : null;
      await env.DB.prepare("INSERT OR IGNORE INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, payment_intent, status, created_at, refunded_at, duplicate, gifted_by, currency, order_id) VALUES (?, ?, ?, ?, ?, 0, 0, 'stripe', ?, ?, 'refunded', ?, ?, 1, ?, ?, ?)")
        .bind('pur_' + rid(20), m.recipient_id, p.id, p.owner_id, sale.priceCents, session.id, pi, now(), doneAt, m.user_id, sale.currency, sale.orderId).run();
      return 'duplicate_refunded';
    }
    try { await recordPurchase(env, await getSettings(env), { openImplementation: freeSkillShared(p), ...sale }); }
    catch (e) {
      // The friend already owns the game (they bought it, or another friend's gift was paid first while this checkout
      // was open): the payment is given back to the payer at once and kept on record as refunded.
      if (!/UNIQUE/i.test(String((e as Error).message))) throw e;
      if (await env.DB.prepare('SELECT 1 FROM purchases WHERE provider_ref = ?').bind(session.id).first()) return 'gift';
      const doneAt = pi ? await giveBackDuplicate(env, pi, session, m.user_id) : null;
      await env.DB.prepare("INSERT OR IGNORE INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, payment_intent, status, created_at, refunded_at, duplicate, gifted_by, currency, order_id) VALUES (?, ?, ?, ?, ?, 0, 0, 'stripe', ?, ?, 'refunded', ?, ?, 1, ?, ?, ?)")
        .bind('pur_' + rid(20), m.recipient_id, p.id, p.owner_id, sale.priceCents, session.id, pi, now(), doneAt, m.user_id, sale.currency, sale.orderId).run();
      return 'duplicate_refunded';
    }
    const row = await env.DB.prepare('SELECT id, status FROM purchases WHERE provider_ref = ?').bind(session.id).first<{ id: string; status: string }>();
    if (row && await giftDelivered(env, { purchaseId: row.id, giver: m.user_id, recipient: m.recipient_id, project: p, requestId: m.request_id || null })) {
      const [giver, recipient] = await Promise.all([m.user_id, m.recipient_id].map((id) => env.DB.prepare('SELECT id, name FROM users WHERE id = ?').bind(id).first<{ id: string; name: string }>()));
      const game = giftEvent(p);
      await Promise.all([
        pushTo(env, m.recipient_id, { kind: 'gift_received', from: giver ? { id: giver.id, name: giver.name } : null, game }),
        pushTo(env, m.user_id, { kind: 'gift_sent', by: recipient ? { id: recipient.id, name: recipient.name } : null, game, mine: true }),
      ]);
    }
    return 'gift';
  }
  if (m.kind === 'skill' && m.user_id && m.project_id) {
    // a build skill: its own table and sales count, the skill commission (src/earnings.ts splitSkillSale)
    const p = await getProject(env, m.project_id);
    if (!p) return 'missing_project';
    const sale = { userId: m.user_id, projectId: p.id, ownerId: p.owner_id, title: p.title, priceCents: session.amount_total || p.skill_price_cents, provider: 'stripe' as const, providerRef: session.id, paymentIntent: pi, item: 'skill' as const, ...(await orderTerms(env, session)) };
    try { await recordPurchase(env, await getSettings(env), sale); }
    catch (e) {
      if (!/UNIQUE/i.test(String((e as Error).message))) throw e;
      if (await env.DB.prepare('SELECT 1 FROM skill_purchases WHERE provider_ref = ?').bind(session.id).first()) return 'skill';
      const doneAt = pi ? await giveBackDuplicate(env, pi, session, m.user_id) : null;
      await env.DB.prepare("INSERT OR IGNORE INTO skill_purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, payment_intent, status, created_at, refunded_at, currency, order_id) VALUES (?, ?, ?, ?, ?, 0, 0, 'stripe', ?, ?, 'refunded', ?, ?, ?, ?)")
        .bind('spur_' + rid(20), m.user_id, p.id, p.owner_id, sale.priceCents, session.id, pi, now(), doneAt, sale.currency, sale.orderId).run();
      return 'duplicate_refunded';
    }
    return 'skill';
  }
  return 'ignored';
}

// Called by the web app when Stripe sends the buyer back, so access does not wait for the webhook. The session must be
// one this platform opened for this user (checkout_sessions), read back from Stripe.
api.post('/billing/confirm', async (c) => {
  const u = requireUser(c), b = await c.req.json<{ session_id?: string }>().catch(() => ({} as any));
  await rateLimit(c.env, 'billingconfirm:' + u.id, 60, 3600);
  if (!/^cs_[A-Za-z0-9_]+$/.test(String(b.session_id || ''))) throw bad('Bad session id.');
  const row = await c.env.DB.prepare('SELECT user_id FROM checkout_sessions WHERE id = ?').bind(b.session_id).first<{ user_id: string }>();
  if (!row || row.user_id !== u.id) throw forbidden();
  const session = await stripe(c.env, 'GET', `/checkout/sessions/${b.session_id}`);
  if (session.client_reference_id !== u.id) throw forbidden();
  return c.json({ result: await applySession(c.env, session) });
});

api.post('/stripe/webhook', async (c) => {
  const { event } = await verifyWebhook(c.env, await c.req.text(), c.req.header('stripe-signature') || null);
  // An event from the other mode than the key (a sandbox endpoint still pointing here after going live) changes nothing.
  if (!eventMatchesKey(c.env, event)) return c.json({ received: true, ignored: 'mode' });
  // Every payment is on the platform's own Stripe account: an event about any other account is not ours to act on.
  if (event.account) return c.json({ received: true, ignored: 'account' });
  // Durable inbox (v7.5 §9, docs.stripe.com/webhooks best practices): the event is stored first and answered at once; it
  // is worked on after the answer, and one that fails is retried by the scheduled job (read back from Stripe by its id).
  // A duplicate delivery of an event already processed does nothing.
  if (!(await inboxStripeEvent(c.env, event))) return c.json({ received: true, duplicate: true });
  const work = processStripeEvent(c.env, event).catch((e) => console.error('stripe event failed, retried by the job', event.id, (e as Error).message));
  try { c.executionCtx.waitUntil(work); } catch { await work; }
  return c.json({ received: true });
});

/** Stores a Stripe event in the inbox. False when it was already processed (a duplicate delivery). */
async function inboxStripeEvent(env: Env, event: any): Promise<boolean> {
  const id = String(event?.id || '');
  if (!id) return true;   // an event without an id (never sent by Stripe) is still handled, just not deduplicated
  await env.DB.prepare('INSERT OR IGNORE INTO stripe_events (id, type, received_at) VALUES (?, ?, ?)').bind(id, String(event.type || '').slice(0, 80), now()).run();
  return !(await env.DB.prepare('SELECT 1 FROM stripe_events WHERE id = ? AND processed_at IS NOT NULL').bind(id).first());
}

/** Works on one stored Stripe event and marks it processed; a failure is kept with the event for the retry. Every
 *  handler below is idempotent on its own (event keys, refund tokens), so a retry never counts twice. */
export async function processStripeEvent(env: Env, event: any): Promise<void> {
  const id = String(event?.id || '');
  try { await handleStripeEvent(env, event); }
  catch (e) {
    // an outage or rate limit (stripe_unknown) is not the event's fault: recorded, never counted towards giving it up (F4)
    const count = (e as AppError)?.code === 'stripe_unknown' ? 0 : 1;
    if (id) await env.DB.prepare('UPDATE stripe_events SET attempts = attempts + ?, error = ? WHERE id = ?').bind(count, String((e as Error).message).slice(0, 300), id).run().catch(() => {});
    throw e;
  }
  if (id) await env.DB.prepare('UPDATE stripe_events SET processed_at = ?, attempts = attempts + 1, error = NULL WHERE id = ?').bind(now(), id).run();
}

/** The scheduled retry of stored Stripe events (src/stripe-inbox.ts). */
export const retryStripeEvents = (env: Env, max = 10): Promise<number> => retryInbox(env, processStripeEvent, max);

async function handleStripeEvent(env: Env, event: any): Promise<void> {
  const o = event.data?.object;
  const piOf = (x: any): string | null => (typeof x === 'string' ? x : x?.id) || null;
  if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
    // a checkout completed with its payment still on the way keeps its discount code's and promo's holds until it arrives (R15)
    if (event.type === 'checkout.session.completed' && o?.payment_status === 'unpaid') {
      if (o?.metadata?.coupon_id && o?.metadata?.user_id) await holdForSlowPayment(env.DB, o.metadata.coupon_id, o.metadata.user_id, undefined, o.id);
      if (o?.metadata?.promo_id || o?.metadata?.order_id) await holdPromoForSlowPayment(env.DB, o?.metadata?.order_id ? String(o.metadata.order_id) : null, o?.id ? String(o.id) : null);
    }
    await applySession(env, o);
  } else if (event.type === 'checkout.session.async_payment_failed' || event.type === 'checkout.session.expired') {
    const newStatus = event.type === 'checkout.session.expired' ? 'expired' : 'failed';
    const orderId = o?.metadata?.order_id ? String(o.metadata.order_id) : null;
    if (orderId) {
      await env.DB.prepare("UPDATE orders SET status = ? WHERE id = ? AND status = 'open'").bind(newStatus, orderId).run();
    } else if (o?.id) {
      await env.DB.prepare("UPDATE orders SET status = ? WHERE session_id = ? AND status = 'open'").bind(newStatus, String(o.id)).run();
    }
    if (o?.metadata?.coupon_id && o?.metadata?.user_id) await releaseHold(env.DB, o.metadata.coupon_id, o.metadata.user_id, o.id);
    await releasePromoHold(env.DB, orderId, o?.id ? String(o.id) : null);
  } else if (event.type === 'charge.refunded' && o?.payment_intent) {
    const pi = piOf(o.payment_intent)!;
    await syncPayment(env, pi);
    // charge.refunded counts refunds that have not succeeded yet, so what has actually been refunded is read from Stripe's
    // own refunds: a partial amount takes back its share and the buyer keeps the game; the whole amount ends access and
    // reverses the sale. A refunded creator license takes back the license.
    const out = await syncStripeRefunds(env, pi, o.amount > 0 ? o.amount : undefined, typeof o.currency === 'string' ? o.currency : null);
    // a creator license: each refund is booked as Stripe reports it, a partial one too (the license stays) (F16); the
    // whole amount refunded ends the license
    if (out === 'none') await settleLicenseRefunds(env, pi, o.amount > 0 ? o.amount : undefined, typeof o.currency === 'string' ? o.currency : null);
    await followGiveBack(env, pi);
  } else if ((event.type === 'refund.created' || event.type === 'refund.updated' || event.type === 'refund.failed') && o?.object === 'refund') {
    // each refund's state is recorded; the sale follows only what has succeeded, and a failure is sent to an admin. A
    // creator license follows the same events (audit R03 re-review): before, only charge.refunded moved it, so a refund
    // that succeeded or failed later left the license and its books where they were.
    await syncRefund(env, o);
    const pi = piOf(o.payment_intent);
    if (pi) { await settleLicenseRefunds(env, pi); await followGiveBack(env, pi); }
  } else if (/^charge\.dispute\.(created|updated|closed|funds_withdrawn|funds_reinstated)$/.test(String(event.type)) && o?.payment_intent && o?.id) {
    // Every dispute event is handled from the dispute as Stripe has it now (events are not ordered): refunds on the payment
    // are synced first (an inquiry stays refundable, and a refund made while it is open ends the sale once), then the
    // dispute's own status and money decide (src/earnings.ts applyDispute): open holds the earnings, won or closed gives
    // them back less refunds made meanwhile, lost ends the sale, a late win restores it, prevented follows the money.
    const pi = piOf(o.payment_intent)!;
    await syncPayment(env, pi);
    await syncStripeRefunds(env, pi);
    // Only the dispute as Stripe has it now decides (review v1 P1-07): when it cannot be read, the event is retried later.
    // Using the event's own copy instead let an old needs_response, delivered after the win, open the dispute again.
    const d = await stripe<StripeDispute>(env, 'GET', `/disputes/${encodeURIComponent(o.id)}`);
    const r = await applyDispute(env, { ...d, payment_intent: pi });
    // the dispute fee (and its return, if reinstated) is a provider expense in the books (W10)
    await disputeFees(env, d);
    // an inquiry on a small sale is resolved by refunding it in full; a larger one is sent to an admin once, when it is new.
    // The refund is tried again on every event while the inquiry is open (keyed by the dispute, so it is made once), so a
    // refund that failed after the hold was recorded is not lost when the event is retried.
    if ((r === 'held' || r === 'open') && d.status === 'warning_needs_response') await autoRefundSmall(env, pi, 'inquiry', d.id, (await getSettings(env)).dispute_fee_cents, r === 'held');
    if (d.status === 'needs_response') {
      const alertKey = `alert:dispute:${d.id}`;
      if (!(await hasMark(env, alertKey))) {
        const due = d.evidence_details?.due_by ? new Date(d.evidence_details.due_by * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : 'unknown';
        const amt = d.amount != null ? `${d.amount} ${String(d.currency || 'gbp').toUpperCase()}` : 'unknown amount';
        if (r === 'held' || r === 'open') {
          const sale = await env.DB.prepare(
            "SELECT 'game' AS item, id, (dispute_ref = ?2) AS ours, (status = 'paid') AS live FROM purchases WHERE payment_intent = ?1 UNION ALL SELECT 'skill', id, (dispute_ref = ?2) AS ours, (status = 'paid') AS live FROM skill_purchases WHERE payment_intent = ?1 ORDER BY ours DESC, live DESC LIMIT 1"
          ).bind(pi, d.id).first<{ item: string; id: string }>();
          await setMark(env, alertKey, 30 * 86400);
          await moneyAlertMail(env, `Stripe dispute needs response: ${d.id}`, [
            `Dispute ${d.id} on ${sale ? `${sale.item} sale ${sale.id}` : 'sale'} (${pi}): ${amt}, reason: ${d.reason || 'unknown'}.`,
            `Evidence due by: ${due}. Earnings are held until the dispute is decided.`,
          ]).catch(() => 0);
        } else if (r === 'none') {
          const lic = await env.DB.prepare("SELECT id, user_id, amount_cents, currency FROM payments WHERE kind = 'creator_fee' AND payment_intent = ? LIMIT 1")
            .bind(pi).first<{ id: string; user_id: string; amount_cents: number; currency: string }>();
          if (lic) {
            await setMark(env, alertKey, 30 * 86400);
            await moneyAlertMail(env, `Stripe dispute on creator license: ${d.id}`, [
              `Dispute ${d.id} on creator license payment ${lic.id} of account ${lic.user_id} (${pi}): ${amt} (order ${lic.amount_cents} ${String(lic.currency || 'gbp').toUpperCase()}), reason: ${d.reason || 'unknown'}.`,
              `Evidence due by: ${due}. Decide whether to respond in the Stripe Dashboard.`,
            ]).catch(() => 0);
          }
        }
      }
    }
    if (r === 'none') {
      // not a sale: a creator license payment (or an out-of-order dispute before checkout.session.completed landed)
      const known = await env.DB.prepare(
        "SELECT 1 FROM payments WHERE kind = 'creator_fee' AND payment_intent = ?1 UNION ALL SELECT 1 FROM purchases WHERE payment_intent = ?1 UNION ALL SELECT 1 FROM skill_purchases WHERE payment_intent = ?1 LIMIT 1"
      ).bind(pi).first();
      if (!known) {
        const evAt = Number(event?.created || 0) * 1000;
        if (evAt > 0 && now() - evAt < 600_000) {
          throw new AppError(502, 'The payment service could not complete this request. Try again.', 'stripe_unknown');
        }
      }
      if (d.status === 'won' || d.status === 'warning_closed') await restoreCreatorFee(env, pi, d.id);
      else if (d.status === 'lost') await revokeCreatorFee(env, pi, 'disputed', d.id);
    }
  } else if (event.type === 'payout.paid' && o?.object === 'payout') {
    // cash left the Stripe balance for the Wise GBP account: in transit until Wise reports the credit (src/cash.ts)
    await stripePayoutPaid(env, o);
  } else if (event.type === 'payout.failed' && o?.object === 'payout') {
    await stripePayoutFailed(env, o);
  } else if (event.type === 'radar.early_fraud_warning.created' && o?.payment_intent) {
    // an early fraud warning is treated as an open dispute for holds (v7.5 §3.1)
    const pi = piOf(o.payment_intent)!;
    await syncPayment(env, pi);
    if (await earlyFraudWarning(env, pi, String(o.id || 'efw')))
      await autoRefundSmall(env, pi, 'early_fraud_warning', String(o.id || 'efw'), (await getSettings(env)).dispute_fee_cents);
    else {
      // not a sale: a creator license paid with a card its bank now calls fraudulent goes to an admin (audit A-20)
      const lic = await env.DB.prepare("SELECT id, user_id, amount_cents FROM payments WHERE payment_intent = ? AND kind = 'creator_fee' AND status = 'paid'").bind(pi).first<{ id: string; user_id: string; amount_cents: number }>();
      if (lic) await moneyAlertMail(env, 'early fraud warning on a creator license', [`License payment ${lic.id} (${pi}) of account ${lic.user_id}, ${lic.amount_cents}p: the card's bank reported it as fraud (${String(o.id || 'efw')}).`, 'Decide whether to refund it and end the license before a dispute arrives.']).catch(() => 0);
      else {
        const known = await env.DB.prepare(
          "SELECT 1 FROM payments WHERE kind = 'creator_fee' AND payment_intent = ?1 UNION ALL SELECT 1 FROM purchases WHERE payment_intent = ?1 UNION ALL SELECT 1 FROM skill_purchases WHERE payment_intent = ?1 LIMIT 1"
        ).bind(pi).first();
        if (!known) {
          const evAt = Number(event?.created || 0) * 1000;
          if (evAt > 0 && now() - evAt < 600_000) {
            throw new AppError(502, 'The payment service could not complete this request. Try again.', 'stripe_unknown');
          }
        }
      }
    }
  } else if (event.type === 'payment_intent.payment_failed' && o?.object === 'payment_intent') {
    // a failed card attempt counts against its buyer for card testing (many cards or failures from one buyer)
    const err = o.last_payment_error || {};
    await recordPaymentFailure(env, await getSettings(env), { eventId: String(event.id || `${o.id}:${o.created}`), paymentIntent: String(o.id), orderId: o.metadata?.order_id || null, card: err.payment_method?.card?.fingerprint || null, code: err.decline_code || err.code || null, at: (Number(event.created) || 0) * 1000 || undefined });
  }
}

// ----- creator console -------------------------------------------------------------------------
const PREVIEW_JOIN = `LEFT JOIN versions pv ON pv.project_id = p.id AND pv.n = p.preview_version`;
const PREVIEW_COLS = `pv.status AS preview_status, pv.stage AS preview_stage, pv.report AS preview_report, pv.human_ok AS preview_human_ok, pv.review AS preview_review, pv.review_note AS preview_review_note, pv.verified_at AS preview_verified_at`;
function previewCheckOf(p: Record<string, any>) {
  if (!p.preview_version || !p.preview_status) return null;
  const report = parseJson<{ ok?: boolean; summary?: string; failures?: string[]; errors?: string[]; note?: string }>(p.preview_report, {});
  const st = String(p.preview_status);
  const ok = (st === 'verified' && report.ok === true)
    || (!!p.preview_human_ok && p.preview_review === 'approved' && !['queued', 'deploying', 'verifying'].includes(st));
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
const consoleProjectCard = (origin: string, p: Record<string, any>) => ({
  ...card(origin, p), live_version: p.live_version, preview_version: p.preview_version,
  preview_check: previewCheckOf(p),
  sales: p.sales, skill_price_cents: p.skill_price_cents, skill_sales: p.skill_sales, updated_at: p.updated_at,
});

api.get('/console/overview', async (c) => {
  const u = requireUser(c), origin = c.get('reqOrigin') || c.get('origin');
  const includeProjects = c.req.query('projects') !== '0';
  const [agg, projects, sales, skillSales] = await Promise.all([
    c.env.DB.prepare(`SELECT COUNT(*) AS total_games,
        COALESCE(SUM(CASE WHEN status = 'live' THEN 1 ELSE 0 END), 0) AS live_games,
        COALESCE(SUM(plays), 0) AS total_plays,
        COALESCE(SUM(seconds), 0) AS total_seconds,
        COALESCE(SUM(CASE WHEN open_implementation = 1 AND status = 'live' THEN 1 ELSE 0 END), 0) AS skills_shared
      FROM projects WHERE owner_id = ? AND status != 'removed'`).bind(u.id).first<{ total_games: number; live_games: number; total_plays: number; total_seconds: number; skills_shared: number }>(),
    includeProjects
      ? c.env.DB.prepare(`SELECT p.*, ? AS author, ${PREVIEW_COLS} FROM projects p ${PREVIEW_JOIN} WHERE p.owner_id = ? AND p.status != 'removed' ORDER BY p.updated_at DESC`).bind(u.name, u.id).all<Record<string, any>>()
      : Promise.resolve({ results: [] as Record<string, any>[] }),
    c.env.DB.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(net_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)), 0) AS net FROM purchases WHERE owner_id = ? AND status = 'paid' AND COALESCE(currency, 'gbp') = 'gbp' AND provider != 'kept'").bind(u.id).first<{ n: number; net: number }>(),
    c.env.DB.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(net_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)), 0) AS net FROM skill_purchases WHERE owner_id = ? AND status = 'paid' AND COALESCE(currency, 'gbp') = 'gbp'").bind(u.id).first<{ n: number; net: number }>(),
  ]);
  const stats = {
    total_games: agg?.total_games || 0,
    live_games: agg?.live_games || 0,
    total_plays: agg?.total_plays || 0,
    total_minutes: Math.round((agg?.total_seconds || 0) / 60),
    skills_shared: agg?.skills_shared || 0,
  };
  return c.json({
    user: pubUser(u), sales: sales || { n: 0, net: 0 }, skill_sales: skillSales || { n: 0, net: 0 },
    skills_shared: stats.skills_shared,
    stats,
    projects: projects.results.map((p) => consoleProjectCard(origin, p)),
  });
});

api.get('/console/projects', async (c) => {
  const u = requireUser(c), origin = c.get('reqOrigin') || c.get('origin');
  const pg = parsePage((k) => c.req.query(k), 20, 100);
  const q = (c.req.query('q') || '').trim().slice(0, 80);
  const status = String(c.req.query('status') || 'all');
  const sort = String(c.req.query('sort') || 'updated');
  const where = ["p.owner_id = ?", "p.status != 'removed'"], args: unknown[] = [u.id];
  if (status === 'live' || status === 'draft' || status === 'offline') { where.push('p.status = ?'); args.push(status); }
  if (q) {
    const like = '%' + q.replace(/[\\%_]/g, '\\$&') + '%';
    where.push("(p.title LIKE ? ESCAPE '\\' OR p.slug LIKE ? ESCAPE '\\' OR p.tagline LIKE ? ESCAPE '\\')");
    args.push(like, like, like);
  }
  const order = sort === 'plays' ? 'p.plays DESC, p.updated_at DESC' : sort === 'title' ? 'LOWER(p.title) ASC, p.updated_at DESC' : 'p.updated_at DESC';
  const w = where.join(' AND ');
  const [rows, tot, counts] = await Promise.all([
    c.env.DB.prepare(`SELECT p.*, ? AS author, ${PREVIEW_COLS} FROM projects p ${PREVIEW_JOIN} WHERE ${w} ORDER BY ${order} LIMIT ? OFFSET ?`).bind(u.name, ...args, pg.limit, pg.offset).all<Record<string, any>>(),
    c.env.DB.prepare(`SELECT COUNT(*) AS n FROM projects p WHERE ${w}`).bind(...args).first<{ n: number }>(),
    c.env.DB.prepare(`SELECT COUNT(*) AS all_n,
        COALESCE(SUM(CASE WHEN status = 'live' THEN 1 ELSE 0 END), 0) AS live,
        COALESCE(SUM(CASE WHEN status = 'draft' THEN 1 ELSE 0 END), 0) AS draft,
        COALESCE(SUM(CASE WHEN status = 'offline' THEN 1 ELSE 0 END), 0) AS offline
      FROM projects WHERE owner_id = ? AND status != 'removed'`).bind(u.id).first<{ all_n: number; live: number; draft: number; offline: number }>(),
  ]);
  return c.json({
    projects: rows.results.map((p) => consoleProjectCard(origin, p)),
    counts: { all: counts?.all_n || 0, live: counts?.live || 0, draft: counts?.draft || 0, offline: counts?.offline || 0 },
    ...pageMeta(tot?.n || 0, pg.page, pg.per_page),
  });
});

/**
 * A project's overview for a member who is not its owner: the parts their access opens (development, data, pricing,
 * finance), never more. The owner's full overview below has the money and every setting.
 */
/** A member's view of the project page: the owner's payload with only the parts their access opens (src/collab-core.ts
 * NEEDS). Development: versions, files, activity. Store and community: the store standing, metadata and player
 * features. Data: plays, errors, players online. Pricing: price, sale, trial, build skill (its sales only with finance).
 * Finance: sales. Nothing else of the owner's (the open implementation, other games, totals) is in it. */
function memberView(full: Record<string, any>, access: Access, owner: string) {
  const dev = can(access, 'dev_read'), store = can(access, 'store_read'), data = can(access, 'data_read'), pricing = can(access, 'pricing_read'), fin = can(access, 'finance_read');
  const { regular_price_cents, price_cents, sale: cardSale, player_features, description, controls, open_implementation_at, ...card } = full.project;
  return {
    member_view: true, access: accessView(access), owner,
    project: { ...card, ...(store ? { player_features, description, controls } : {}), ...(pricing ? { regular_price_cents, price_cents, sale: cardSale } : {}) },
    ...(store ? { store: full.store, metadata: full.metadata } : {}),
    ...(dev ? { versions: full.versions, versions_total: full.versions_total, files: full.files, events: full.events, events_total: full.events_total } : {}),
    ...(data ? { daily: full.daily, online: full.online } : {}),
    ...(data || dev ? { errors: full.errors, errors_total: full.errors_total } : {}),
    ...(fin ? { sales: full.sales } : {}),
    ...(pricing ? { split: full.split, sale: full.sale, trial: full.trial, skill: fin ? full.skill : { ...full.skill, sales: undefined } } : {}),
  };
}

api.get('/console/projects/:id', async (c) => {
  // every member may open a project's overview; what it shows follows their access (src/collab-core.ts NEEDS)
  const u = requireUser(c), { p, access } = await accessProject(c.env, u, c.req.param('id'), 'view'), origin = c.get('reqOrigin') || c.get('origin'), db = c.env.DB;
  const author = access.kind === 'owner' ? u.name : (await db.prepare('SELECT name FROM users WHERE id = ?').bind(p.owner_id).first<{ name: string }>())?.name || '';
  const [versions, events, daily, errors, files, sales, vTot, evTot, erTot] = await Promise.all([
    db.prepare('SELECT * FROM versions WHERE project_id = ? ORDER BY n DESC LIMIT 30').bind(p.id).all<any>(),
    db.prepare('SELECT kind, detail, version, actor, created_at FROM events WHERE project_id = ? ORDER BY id DESC LIMIT 40').bind(p.id).all(),
    db.prepare('SELECT day, sessions, plays, seconds FROM game_daily WHERE project_id = ? AND day >= ? ORDER BY day').bind(p.id, addDays(dayOf(now()), -29)).all(),
    db.prepare('SELECT version, env, message, count, last_at FROM client_errors WHERE project_id = ? ORDER BY last_at DESC LIMIT 20').bind(p.id).all(),
    listFiles(c.env, p.id),
    db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(price_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)), 0) AS gross, COALESCE(SUM(net_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)), 0) AS net FROM purchases WHERE project_id = ? AND status = 'paid' AND COALESCE(currency, 'gbp') = 'gbp' AND provider != 'kept'").bind(p.id).first(),
    db.prepare('SELECT COUNT(*) AS n FROM versions WHERE project_id = ?').bind(p.id).first<{ n: number }>(),
    db.prepare('SELECT COUNT(*) AS n FROM events WHERE project_id = ?').bind(p.id).first<{ n: number }>(),
    db.prepare('SELECT COUNT(*) AS n FROM client_errors WHERE project_id = ?').bind(p.id).first<{ n: number }>(),
  ]);
  const [skillSales, skillRows, skillTrLangs] = await Promise.all([
    db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(price_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)), 0) AS gross, COALESCE(SUM(net_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)), 0) AS net FROM skill_purchases WHERE project_id = ? AND status = 'paid' AND COALESCE(currency, 'gbp') = 'gbp'").bind(p.id).first(),
    db.prepare('SELECT version, description, content, i18n, written_by, updated_at, LENGTH(content) AS characters FROM game_skills WHERE project_id = ? ORDER BY version DESC LIMIT 10').bind(p.id).all<any>(),
    db.prepare('SELECT version, lang FROM game_skill_i18n WHERE project_id = ?').bind(p.id).all<{ version: number; lang: string }>(),
  ]);
  const s = await getSettings(c.env), trials = await trialStats(c.env, p.id);
  // The newest version's store-page metadata: what publishing still needs (field ids), and the age rating it works out to.
  const newest = versions.results[0], vm = newest ? await ensureVersionMeta(c.env, newest).catch(() => null) : null;
  const cov = listingCoverage(p);
  const rawMissing = [
    ...missingToPublish(vm?.meta, !!vm?.compat?.declared, JSON.parse(p.tags || '[]')).map((m) => m.split(' ')[0]),
    ...missingBaseListing(p).map((m) => m.split(' ')[0]),
    ...(!hasDesignedCover(p, newest) ? ['cover'] : []),
    ...(cov.missing.length || cov.problems.length ? ['listing_translations'] : []),
  ];
  const metadata = newest ? { version: newest.n, required: s.metadata_required, missing: [...new Set(rawMissing)], age: vm?.meta?.rating?.age ?? null, declared: vm?.meta?.declared ?? [] } : null;
  const langsByVer = new Map<number, string[]>();
  for (const r of skillTrLangs.results) {
    const arr = langsByVer.get(r.version) || [];
    arr.push(r.lang);
    langsByVer.set(r.version, arr);
  }
  const skillVersions = skillRows.results.map((r) => {
    const cov = skillCoverage(r, langsByVer.get(r.version) || []);
    return {
      version: r.version, description: r.description, written_by: r.written_by, updated_at: r.updated_at, characters: r.characters,
      languages: cov.available, missing_languages: cov.missing,
    };
  });
  const liveSk = await liveSkill(c.env, p).catch(() => null);
  const liveCov = liveSk && !liveSk.generated ? skillCoverage(liveSk.row, await skillLangCodes(c.env, p.id, liveSk.row.version, liveSk.row.i18n)) : null;
  const full = {
    metadata,
    // the New shelf, hiding by reports and the weekly cap on new games (src/store-quality.ts)
    store: await storeStatus(c.env, s, p),
    project: { ...card(origin, { ...p, author }), regular_price_cents: p.price_cents, open_implementation_at: p.open_implementation_at, description: p.description, controls: p.controls, live_version: p.live_version, preview_version: p.preview_version, removed_reason: p.removed_reason, created_at: p.created_at, updated_at: p.updated_at,
      // what players can add to the game: the discussion board, clips and shared levels (the console's Community tab)
      player_features: { board: !(p as any).board_off, clips: !(p as any).clips_off, levels: !(p as any).levels_off, levels_supported: supportsLevels((versions.results as any[]).find((v) => v.n === p.live_version)?.manifest || null) } },
    versions: versions.results.map((v) => { const g = storedGate(v); return { ...publicVersion(v, origin), eligible: versionEligible(v, s.verify_browser_required), current: currentChecks(v, s), release: g ? gateView(g) : null }; }),
    versions_total: vTot?.n || 0,
    events: events.results, events_total: evTot?.n || 0,
    daily: daily.results,
    errors: errors.results, errors_total: erTot?.n || 0,
    sales,
    files: { count: files.length, bytes: files.reduce((a, f) => a + f.size, 0), storage_bytes: budgetOf(p, s).bytes, storage_set: budgetOf(p, s).source === 'game', request: await latestRequest(c.env, p.id).then((r) => r && { status: r.status, bytes: r.bytes, granted_bytes: r.granted_bytes, note: r.note, created_at: r.created_at }) },
    split: p.price_cents > 0 ? splitSale(p.price_cents, s, freeSkillShared(p)) : null,
    // the limited-time sale: the one running (with what the creator receives per sale at that price), the last one, and
    // when the next can start (src/sales.ts)
    sale: (() => { const v = saleView(p, s); return { ...v, split: v.running ? splitSale(v.running.price_cents, s, freeSkillShared(p)) : null }; })(),
    skill: {
      shared: !!p.open_implementation, price_cents: p.skill_price_cents || 0, sales: skillSales, copies: p.skill_copies, views: p.skill_views,
      split: p.skill_price_cents > 0 ? splitSkillSale(p.skill_price_cents, s) : null, versions: skillVersions,
      live: liveSk && { version: liveSk.row.version, in_sync: liveSk.current, written_by_platform: liveSk.generated, languages: liveCov ? liveCov.available : ['en'], missing_languages: liveCov ? liveCov.missing : [] },
      newest_version: p.preview_version, required_to_publish: !!s.skill_required_to_publish,
    },
    trial: { minutes: p.trial_minutes, active: trialMinutes(p, s) > 0, ...trials },
    online: await onlineNow(c.env, p.id),
    implementation: p.open_implementation ? await db.prepare('SELECT version, summary_source, reads, created_at FROM implementations WHERE project_id = ?').bind(p.id).first() : null,
  };
  return c.json(access.kind === 'owner' ? full : memberView(full, access, author));
});

api.get('/console/projects/:id/versions', async (c) => {
  const u = requireUser(c), { p } = await accessProject(c.env, u, c.req.param('id'), 'dev_read'), origin = c.get('reqOrigin') || c.get('origin');
  const pg = parsePage((k) => c.req.query(k), 10, 50);
  const [rows, tot, s] = await Promise.all([
    c.env.DB.prepare('SELECT * FROM versions WHERE project_id = ? ORDER BY n DESC LIMIT ? OFFSET ?').bind(p.id, pg.limit, pg.offset).all<any>(),
    c.env.DB.prepare('SELECT COUNT(*) AS n FROM versions WHERE project_id = ?').bind(p.id).first<{ n: number }>(),
    getSettings(c.env),
  ]);
  return c.json({
    versions: rows.results.map((v) => { const g = storedGate(v); return { ...publicVersion(v, origin), eligible: versionEligible(v, s.verify_browser_required), current: currentChecks(v, s), release: g ? gateView(g) : null }; }),
    ...pageMeta(tot?.n || 0, pg.page, pg.per_page),
  });
});

api.get('/console/projects/:id/errors', async (c) => {
  // the game's errors matter to development and to data: either opens them
  const u = requireUser(c), { p, access } = await accessProject(c.env, u, c.req.param('id'), 'view');
  if (!can(access, 'dev_read') && !can(access, 'data_read')) await accessProject(c.env, u, p.id, 'data_read');
  const pg = parsePage((k) => c.req.query(k), 10, 100);
  const envName = c.req.query('env');
  const days = Number(c.req.query('days') || 0);
  const sort = c.req.query('sort') || (envName === 'live' && days > 0 ? 'count' : 'recent');
  const where = ['project_id = ?'], args: unknown[] = [p.id];
  if (envName === 'live' || envName === 'preview') { where.push('env = ?'); args.push(envName); }
  if (Number.isFinite(days) && days > 0) { where.push('last_at >= ?'); args.push(now() - Math.min(365, Math.round(days)) * 86400000); }
  const w = where.join(' AND ');
  const order = sort === 'count' ? 'count DESC, last_at DESC' : 'last_at DESC, count DESC';
  const [rows, tot] = await Promise.all([
    c.env.DB.prepare(`SELECT version, env, message, count, last_at FROM client_errors WHERE ${w} ORDER BY ${order} LIMIT ? OFFSET ?`).bind(...args, pg.limit, pg.offset).all(),
    c.env.DB.prepare(`SELECT COUNT(*) AS n FROM client_errors WHERE ${w}`).bind(...args).first<{ n: number }>(),
  ]);
  return c.json({ errors: rows.results, ...pageMeta(tot?.n || 0, pg.page, pg.per_page) });
});

api.get('/console/projects/:id/events', async (c) => {
  const u = requireUser(c), { p } = await accessProject(c.env, u, c.req.param('id'), 'dev_read');
  const pg = parsePage((k) => c.req.query(k), 15, 100);
  const [rows, tot] = await Promise.all([
    c.env.DB.prepare('SELECT kind, detail, version, actor, created_at FROM events WHERE project_id = ? ORDER BY id DESC LIMIT ? OFFSET ?').bind(p.id, pg.limit, pg.offset).all(),
    c.env.DB.prepare('SELECT COUNT(*) AS n FROM events WHERE project_id = ?').bind(p.id).first<{ n: number }>(),
  ]);
  return c.json({ events: rows.results, ...pageMeta(tot?.n || 0, pg.page, pg.per_page) });
});

// Preview test bots (src/bots.ts): bot players that join the creator's own preview over the real network path.
api.get('/console/projects/:id/bots', async (c) => {
  const u = requireUser(c), p = await ownedProject(c.env, u, c.req.param('id'));
  const [options, status] = await Promise.all([botOptions(c.env, p, u), botStatus(c.env, u, p.id)]);
  return c.json({ options, status });
});
api.post('/console/projects/:id/bots', async (c) => {
  const u = requireUser(c), b = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  await rateLimit(c.env, 'bots:' + u.id, 30, 3600);
  return c.json(await startBots(c.env, c.get('origin'), u, c.req.param('id'), b));
});
api.post('/console/projects/:id/bots/act', async (c) => {
  const u = requireUser(c), b = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  return c.json(await actBots(c.env, u, c.req.param('id'), b));
});
// the invite picker over the preview (GCP.friends.open) invites a test bot as a friend: { bot, lobby?, label?, data? }
api.post('/console/projects/:id/bots/invite', async (c) => {
  const u = requireUser(c), b = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  await rateLimit(c.env, 'botinvite:' + u.id, 120, 600);
  return c.json(await inviteBotFor(c.env, u, c.req.param('id'), b));
});
api.delete('/console/projects/:id/bots', async (c) => {
  const u = requireUser(c);
  return c.json(await stopBots(c.env, u, c.req.param('id')));
});

/** Players who started a free trial of this game, and how many of them then bought it. */
export async function trialStats(env: Env, pid: string): Promise<{ players: number; bought: number }> {
  const r = await env.DB.prepare("SELECT COUNT(*) AS players, COALESCE(SUM(EXISTS (SELECT 1 FROM purchases x WHERE x.project_id = t.project_id AND x.user_id = t.user_id AND x.status = 'paid')), 0) AS bought FROM trials t WHERE t.project_id = ?").bind(pid).first<{ players: number; bought: number }>();
  return { players: r?.players || 0, bought: r?.bought || 0 };
}

// Analytics: the full picture for a window of days, and the cheap live count the dashboard polls.
api.get('/console/projects/:id/analytics', async (c) => {
  const u = requireUser(c), { p } = await accessProject(c.env, u, c.req.param('id'), 'data_read');
  return c.json({ mine: p.owner_id === u.id, project: { id: p.id, title: p.title, slug: p.slug, status: p.status, live_version: p.live_version, cover: media(c.get('reqOrigin') || c.get('origin'), p.cover_key) }, ...(await gameAnalytics(c.env, p.id, Number(c.req.query('days')) || 30, c.req.query('funnel') ? String(c.req.query('funnel')).split(',').slice(0, 10) : undefined)) });
});
api.get('/console/projects/:id/online', async (c) => {
  const u = requireUser(c), { p } = await accessProject(c.env, u, c.req.param('id'), 'data_read');
  return c.json(await onlineNow(c.env, p.id));
});

// Upload build (web/src/upload-build.tsx): an upload address for the browser's folder sync, then a deploy of main.
api.post('/console/projects/:id/upload-url', async (c) => {
  const u = requireUser(c), p = await ownedProject(c.env, u, c.req.param('id'));
  return c.json(await consoleUploadUrl(c.env, c.get('origin'), u, p, c.get('reqOrigin')));
});
api.post('/console/projects/:id/deploy', async (c) => {
  const u = requireUser(c), p = await ownedProject(c.env, u, c.req.param('id'));
  const b = await c.req.json<{ note?: string }>().catch(() => ({} as { note?: string }));
  return c.json(await consoleDeploy(c.env, c.get('origin'), u, p, b.note));
});
api.post('/console/projects/:id/preview', async (c) => {
  const u = requireUser(c), { p } = await accessProject(c.env, u, c.req.param('id'), 'dev_read');
  if (!p.preview_version) throw new AppError(409, 'No preview has been deployed yet. Ask your agent to run deploy_preview.', 'no_preview');
  await ensurePreview(c.env, c.get('origin'), p);   // removed after two idle weeks: deployed again first
  // The player is set up from the same facts the game page uses for the live version (the orientation it declares), so
  // the preview plays in the same frame and the same way as the game will on its store page.
  const v = await getVersion(c.env, p.id, p.preview_version);
  // the on-screen controls go with it, so a preview opened without the project's versions (the Workbench) draws them too
  const m = v ? await ensureVersionMeta(c.env, v).then(({ compat, controls }) => ({ orientation: compat.requirements?.orientation ?? 'any', controls }), () => ({ orientation: 'any', controls: null })) : { orientation: 'any', controls: null };
  return c.json({ ...(await startPlay(c, p, 'preview', p.preview_version, u)), orientation: m.orientation, controls: m.controls ?? null });
});

// The creator feedback queue (src/feedback.ts): annotated screenshots of the preview, waiting for the creator's agent.
// base64 of every picture of one item, with room for the note, marks and context
const FEEDBACK_BODY_MAX = Math.ceil(FEEDBACK_LIMITS.item_bytes / 3) * 4 + 300_000;
// Owner only, never an admin looking at someone else's game.
api.get('/console/projects/:id/feedback', async (c) => {
  const u = requireUser(c), p = await feedbackProject(c.env, u, c.req.param('id'));
  const q = (k: string) => c.req.query(k);
  const paged = ['page', 'per_page', 'limit', 'offset'].some((k) => q(k) != null && q(k) !== '');
  const pg = parsePage(q, paged ? 10 : 100, 100);
  const res = await listFeedback(c.env, p, { limit: pg.limit, offset: pg.offset });
  return c.json({ ...res, ...pageMeta(res.total, pg.page, pg.per_page) });
});
api.post('/console/projects/:id/feedback', async (c) => {
  const u = requireUser(c), p = await feedbackProject(c.env, u, c.req.param('id'));
  // the pictures travel as data URLs (the screenshot and any attached, FEEDBACK_LIMITS.item_bytes together): refuse an
  // oversized body before reading it
  const raw = await readCapped(c.req.raw, FEEDBACK_BODY_MAX);   // with or without a Content-Length, never more than the limit
  if (!raw) throw new AppError(413, 'The pictures are too large together.', 'too_large');
  const text = new TextDecoder().decode(raw);
  const b = parseJson<Record<string, unknown> | null>(text, null);
  if (!b || typeof b !== 'object') throw bad('Send the feedback as JSON.');
  return c.json(await addFeedback(c.env, u, p, b));
});
api.get('/console/projects/:id/feedback/:fid/image', async (c) => {
  const u = requireUser(c), p = await feedbackProject(c.env, u, c.req.param('id'));
  // ?n=1… for the pictures the creator attached
  const n = Math.round(Number(c.req.query('n') || 0));
  return feedbackImage(c.env, p, c.req.param('fid'), Number.isFinite(n) && n > 0 && n <= 10 ? n : 0);
});
api.delete('/console/projects/:id/feedback/:fid', async (c) => {
  const u = requireUser(c), p = await feedbackProject(c.env, u, c.req.param('id'));
  return c.json(await removeFeedback(c.env, p, c.req.param('fid')));
});

api.post('/console/projects/:id/offline', async (c) => {
  const u = requireUser(c), { p } = await accessProject(c.env, u, c.req.param('id'), 'publish');
  if (p.status !== 'live') throw bad('This game is not live.');
  await takeOffline(c.env, p, 'console');
  return c.json({ ok: true });
});
export { takeOffline };

/** Whether this game, taken offline, is still playable by this player: they own it (src/routes/api.ts takeOffline). */
async function ownersOnly(env: Env, p: Project, u: User | null | undefined): Promise<boolean> {
  return p.status === 'offline' && !!p.owners_only && !!p.live_version && !p.copyright_hold && !!u && (u.id === p.owner_id || u.role === 'admin' || await owns(env, u.id, p.id));
}

// Delete project (src/project-delete.ts): the body's confirm is the game's address, typed by the creator.
api.post('/console/projects/:id/delete', async (c) => {
  const u = requireUser(c), p = await ownedProject(c.env, u, c.req.param('id'));
  const b = await c.req.json<{ confirm?: string }>().catch(() => ({} as { confirm?: string }));
  if (!b.confirm) throw bad('Type the game\'s address to confirm.', `Its address is ${p.slug}.`);
  return c.json(await deleteProject(c.env, u, p, b.confirm, 'console'));
});
api.get('/console/projects/:id/delete', async (c) => {
  const u = requireUser(c), p = await ownedProject(c.env, u, c.req.param('id'));
  return c.json(deleteVerdict(await deleteFacts(c.env, p), undefined));
});

api.post('/console/projects/:id/online', async (c) => {
  const u = requireUser(c), { p } = await accessProject(c.env, u, c.req.param('id'), 'publish'), s = await getSettings(c.env);
  if (p.status !== 'offline' || !p.live_version) throw bad('Only a game that was taken offline can be put back online.');
  // the owner's licence (or active official jam pass for a free game), whoever presses the button
  if (s.creator_fee_required) {
    const lic = await currentLicense(c.env, p.owner_id);
    const passOk = !lic.active && p.price_cents === 0 && !!(await activeJamPass(c.env, p.owner_id, p.id));
    if (!lic.active && !passOk) throw forbidden('A creator license is required to publish.');
  }
  // checked here so the console can say why at once; the pipeline checks again before the game goes back live
  const v = await getVersion(c.env, p.id, p.live_version);
  if (!v) throw bad('The version that was live no longer exists.');
  const g = await releaseGate(c.env, p, v, { mode: 'restore' });
  await recordGate(c.env, g);
  if (!g.ok) throw gateError(g);
  await enqueue(c.env, { kind: 'publish', pid: p.id, n: p.live_version, origin: c.get('origin'), actor: 'console', mode: 'restore' });
  return c.json({ ok: true });
});

api.patch('/console/projects/:id', async (c) => {
  const u = requireUser(c), { p, access } = await accessProject(c.env, u, c.req.param('id'), 'view');
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, any>));
  // each field is its area's: prices, the trial and the sale need pricing edit, the colour store edit, and opening the
  // implementation is the owner's (src/collab-core.ts NEEDS); all are checked before anything is written
  const needs: Action[] = [];
  if (['price_cents', 'trial_minutes', 'skill_price_cents', 'sale'].some((k) => b[k] !== undefined)) needs.push('pricing');
  if (b.key_color !== undefined) needs.push('edit_listing');
  if (typeof b.open_implementation === 'boolean') needs.push('open_implementation');
  for (const n of needs) if (!can(access, n)) await accessProject(c.env, u, p.id, n);
  if (b.price_cents !== undefined || b.trial_minutes !== undefined) await updateProjectMeta(c.env, p, { price_cents: b.price_cents, trial_minutes: b.trial_minutes });
  if (b.trial_minutes !== undefined) await logEvent(c.env, p.id, 'trial', Number(b.trial_minutes) > 0 ? `Free trial set to ${Math.round(Number(b.trial_minutes))} min` : 'Free trial turned off', null, 'console');
  if (b.skill_price_cents !== undefined) await setSkillPrice(c.env, await getSettings(c.env), p, b.skill_price_cents, 'console');
  if (b.sale !== undefined) await applySale(c.env, p, b.sale, 'console');
  if (typeof b.open_implementation === 'boolean') await setOpenImplementation(c.env, p, b.open_implementation, 'console');
  // the store Key Colour (a #rrggbb from the console palette, or null for the colour derived from the slug)
  if (b.key_color !== undefined) {
    const hex = b.key_color === null || b.key_color === '' ? null : String(b.key_color).toLowerCase();
    if (hex !== null && !/^#[0-9a-f]{6}$/.test(hex)) throw new AppError(400, 'Pick a colour from the palette.', 'bad_key_color');
    await c.env.DB.prepare('UPDATE projects SET key_color = ? WHERE id = ?').bind(hex, p.id).run();
  }
  return c.json({ ok: true });
});
// What other developers' agents see when this game's implementation is open (a preview while it is not).
api.get('/console/projects/:id/implementation', async (c) => {
  const u = requireUser(c), p = await ownedProject(c.env, u, c.req.param('id'));
  if (!p.live_version) return c.json({ card: null });
  return c.json({ card: await implementationCard(c.env, c.get('origin'), u, p.id) });
});

// Sales (/console/earnings): what the creator sold on HearthCade and what they earned. Every sale is the platform's own
// (on its Stripe account); these figures are the platform's record of each sale: the price, the commission and the
// creator's share. Stripe's and Wise's fees are the platform's, never the creator's.
// ?4 (orders) / ?2 (count): a project id to show one game's orders, or NULL for all of the creator's games
// Every payment for the creator's games and skills is listed, a duplicate payment that was refunded at once included.
const ORDERS_SQL = `SELECT * FROM (
    SELECT x.id, 'game' AS item, p.id AS project_id, p.title, p.slug, x.price_cents, x.fee_cents, x.net_cents, x.currency, x.status, x.created_at, x.refunded_at, x.dispute_open_at, x.dispute_ref, (x.gifted_by IS NOT NULL) AS gift, x.duplicate,
      (x.risk_hold IS NOT NULL AND x.risk_hold NOT LIKE 'resolved:%') AS checking,
      COALESCE((SELECT q.stripe_refund_status FROM refund_requests q WHERE q.purchase_id = x.id), CASE WHEN x.duplicate = 1 THEN (SELECT r.status FROM stripe_refunds r WHERE r.payment_intent = x.payment_intent ORDER BY r.updated_at DESC LIMIT 1) END) AS refund_status
    FROM purchases x JOIN projects p ON p.id = x.project_id WHERE x.owner_id = ?1 AND x.provider = 'stripe' AND (?4 IS NULL OR x.project_id = ?4)
    UNION ALL
    SELECT x.id, 'skill' AS item, p.id AS project_id, p.title, p.slug, x.price_cents, x.fee_cents, x.net_cents, x.currency, x.status, x.created_at, x.refunded_at, x.dispute_open_at, x.dispute_ref, 0 AS gift, 0 AS duplicate,
      (x.risk_hold IS NOT NULL AND x.risk_hold NOT LIKE 'resolved:%') AS checking, NULL AS refund_status
    FROM skill_purchases x JOIN projects p ON p.id = x.project_id WHERE x.owner_id = ?1 AND x.provider = 'stripe' AND x.fee_cents + x.net_cents > 0 AND (?4 IS NULL OR x.project_id = ?4)
  ) ORDER BY created_at DESC, id DESC LIMIT ?2 OFFSET ?3`;
const ORDERS_COUNT = `SELECT (SELECT COUNT(*) FROM purchases WHERE owner_id = ?1 AND provider = 'stripe' AND (?2 IS NULL OR project_id = ?2))
  + (SELECT COUNT(*) FROM skill_purchases WHERE owner_id = ?1 AND provider = 'stripe' AND fee_cents + net_cents > 0 AND (?2 IS NULL OR project_id = ?2)) AS n`;

async function listUserPromos(db: D1Database, userId: string) {
  const rows = (await db.prepare(
    `SELECT pr.id, pr.project_id, p.slug AS project_slug, p.title AS project_title,
            pr.award_id, pr.kind, pr.status, pr.value_int, pr.cap_pence, pr.spent_pence,
            pr.activate_by, pr.duration_days, pr.starts_at, pr.ends_at, pr.revoked_at
     FROM project_promos pr
     JOIN projects p ON p.id = pr.project_id
     WHERE p.owner_id = ?
     ORDER BY CASE pr.status WHEN 'pending_activation' THEN 0 WHEN 'active' THEN 1 ELSE 2 END, COALESCE(pr.ends_at, pr.activate_by, 0) DESC, pr.id DESC
     LIMIT 100`,
  ).bind(userId).all<Record<string, any>>()).results;
  return rows.map((r) => ({
    id: r.id, project_id: r.project_id, project_slug: r.project_slug, project_title: r.project_title,
    award_id: r.award_id ?? null, kind: r.kind, status: r.status,
    value_int: Number(r.value_int) || 0, cap_pence: Number(r.cap_pence) || 0, spent_pence: Number(r.spent_pence) || 0,
    activate_by: r.activate_by ?? null, duration_days: r.duration_days ?? null,
    starts_at: r.starts_at ?? null, ends_at: r.ends_at ?? null, revoked_at: r.revoked_at ?? null,
  }));
}

async function listUserAwards(db: D1Database, userId: string, lang: string | null) {
  const rows = (await db.prepare(
    `SELECT a.id, a.jam_id, j.slug AS jam_slug, j.title AS jam_title, a.prize_id,
            pr.slot_key, pr.track, pr.label_i18n, a.project_id,
            p.slug AS project_slug, p.title AS project_title,
            a.recipient_role, a.rank, a.kind, a.amount_pence, a.config_json,
            a.status, a.claim_due_at, a.claimed_at, a.fulfilled_at,
            a.revoked_at, a.revoked_reason, a.created_at, a.updated_at
     FROM jam_awards a
     JOIN jams j ON j.id = a.jam_id
     JOIN jam_prizes pr ON pr.id = a.prize_id
     LEFT JOIN projects p ON p.id = a.project_id
     WHERE a.user_id = ?
     ORDER BY a.created_at DESC
     LIMIT 100`,
  ).bind(userId).all<Record<string, any>>()).results;
  return rows.map((r) => {
    const labels = parseJson<Record<string, string>>(r.label_i18n, {});
    const label = (lang && labels?.[lang]) || labels?.en || Object.values(labels || {}).find((v) => typeof v === 'string' && v) || r.slot_key;
    return {
      id: r.id, jam_id: r.jam_id, jam_slug: r.jam_slug, jam_title: r.jam_title, prize_id: r.prize_id,
      slot_key: r.slot_key, track: r.track, label, label_i18n: labels,
      project_id: r.project_id ?? null, project_slug: r.project_slug ?? null, project_title: r.project_title ?? null,
      recipient_role: r.recipient_role, rank: r.rank ?? null, kind: r.kind,
      amount_pence: Number(r.amount_pence) || 0, config: parseJson<Record<string, unknown>>(r.config_json, {}),
      status: r.status, claim_due_at: r.claim_due_at ?? null, claimed_at: r.claimed_at ?? null,
      fulfilled_at: r.fulfilled_at ?? null, revoked_at: r.revoked_at ?? null, revoked_reason: r.revoked_reason ?? null,
      created_at: r.created_at, updated_at: r.updated_at,
    };
  });
}

api.get('/console/earnings', async (c) => {
  const u = requireUser(c), s = await getSettings(c.env), db = c.env.DB;
  const summaryOnly = c.req.query('summary') === '1';
  const lang = jamLang(c);
  const [orders, byGame, gameTotal, skills, jamAwards, promos] = await Promise.all([
    summaryOnly ? Promise.resolve({ results: [] }) : db.prepare(ORDERS_SQL).bind(u.id, 10, 0, null).all(),
    summaryOnly ? Promise.resolve({ results: [] }) : db.prepare("SELECT p.id, p.title, p.slug, COUNT(*) AS n, SUM(x.price_cents * MAX(0, x.price_cents - x.refunded_cents) / MAX(x.price_cents, 1)) AS gross, SUM(x.fee_cents * MAX(0, x.price_cents - x.refunded_cents) / MAX(x.price_cents, 1)) AS fees, SUM(x.net_cents * MAX(0, x.price_cents - x.refunded_cents) / MAX(x.price_cents, 1)) AS net FROM purchases x JOIN projects p ON p.id = x.project_id WHERE x.owner_id = ? AND x.status = 'paid' AND COALESCE(x.currency, 'gbp') = 'gbp' AND x.provider != 'kept' GROUP BY x.project_id ORDER BY net DESC LIMIT 10").bind(u.id).all(),
    db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(price_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)), 0) AS gross, COALESCE(SUM(fee_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)), 0) AS fees, COALESCE(SUM(net_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)), 0) AS net FROM purchases WHERE owner_id = ? AND status = 'paid' AND COALESCE(currency, 'gbp') = 'gbp' AND provider != 'kept'").bind(u.id).first(),
    summaryOnly
      ? db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(price_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)), 0) AS gross, COALESCE(SUM(fee_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)), 0) AS fees, COALESCE(SUM(net_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)), 0) AS net FROM skill_purchases WHERE owner_id = ? AND status = 'paid' AND COALESCE(currency, 'gbp') = 'gbp'").bind(u.id).first().then((total) => ({ total, by_game: [] }))
      : skillSalesOf(c.env, u.id),
    listUserAwards(db, u.id, lang),
    listUserPromos(db, u.id),
  ]);
  // games of this creator with a price: they can only be bought once the creator has given their payout details
  const priced = await db.prepare("SELECT COUNT(*) AS n FROM projects WHERE owner_id = ? AND status != 'removed' AND (price_cents > 0 OR skill_price_cents > 0)").bind(u.id).first<{ n: number }>();
  const pv = await payoutView(c.env, u.id, s);
  return c.json({
    gate: pv.gate, prize_gate: pv.prize_gate, recipients: pv.recipients, mfa_ready: !!u.totp_enabled_at || !!(await db.prepare('SELECT 1 FROM passkeys WHERE user_id = ? LIMIT 1').bind(u.id).first()),
    seller: { has_account: !!pv.profile, ready: !!pv.profile, verified: pv.eligibility.ok, priced_items: priced?.n || 0 },
    balance: pv.balance, pools: pv.pools, profile: pv.profile, eligibility: pv.eligibility, payouts: pv.payouts, ledger: pv.ledger, payouts_enabled: !!s.payouts_enabled, currency: CURRENCY,
    commission_change: s.commission_change_on ? { on: s.commission_change_on, cut: s.platform_fee_percent_next, open: s.platform_fee_open_percent_next, skill: s.skill_fee_percent_next } : null,
    payout_min_cents: s.payout_min_cents, prize_min_cents: Math.max(PRIZE_MIN_PENCE, s.payout_min_cents || 0), hold_days: s.earnings_hold_days,
    jam_cash_prizes_enabled: !!s.jam_cash_prizes_enabled,
    jam_commercial_promos_enabled: !!(s.jam_commercial_promos_enabled && s.gbp_prices_confirmed),
    jam_awards: jamAwards,
    promos,
    fee_percent: s.platform_fee_percent, fee_open_percent: s.platform_fee_open_percent, skill_fee_percent: s.skill_fee_percent,
    game_sales: gameTotal, skill_sales: skills.total, by_skill: skills.by_game, by_game: byGame.results, orders: orders.results,
    payments: stripeReady(c.env), paid_games: !!s.paid_games_enabled, alipay: !!s.payout_alipay_enabled, user: pubUser(u),
    risk: await creatorRiskStatus(c.env, u.id), safety: await openSafetyCheck(c.env, u.id),
    identity: { available: identityReady(c.env), check: pv.profile && identityReady(c.env) ? checkView(await creatorCheck(c.env, u.id)) : null },
  });
});

// Commercial promo vouchers (Phase 1B): list & activate pending_activation vouchers on live paid games.
const getPromos = async (c: Ctx) => {
  const u = requireUser(c), s = await getSettings(c.env);
  c.header('cache-control', 'private, no-store');
  return c.json({ promos: await listUserPromos(c.env.DB, u.id), enabled: !!(s.jam_commercial_promos_enabled && s.gbp_prices_confirmed) });
};
const activatePromo = async (c: Ctx) => {
  const u = requireUser(c);
  await rateLimit(c.env, 'promoact:' + u.id, 30, 3600);
  const promo = await activateProjectPromo(c.env, u.id, String(c.req.param('id') || ''));
  return c.json({ ok: true, promo });
};
api.get('/console/promos', getPromos);
api.get('/me/promos', getPromos);
api.post('/console/promos/:id/activate', activatePromo);
api.post('/me/promos/:id/activate', activatePromo);

// Cash contest award claim & closed-country non-cash fallback (Phase 2): NEVER gated on a creator license.
api.post('/console/awards/:id/claim', async (c) => {
  const u = requireUser(c);
  await requireMfa(c);
  await rateLimit(c.env, 'awardclaim:' + u.id, 20, 3600);
  const b = await c.req.json<{ rules_accepted?: unknown; age_18_confirmed?: unknown }>().catch(() => ({} as { rules_accepted?: unknown; age_18_confirmed?: unknown }));
  const awardId = c.req.param('id');
  const res = await claimCashAward(c.env, u.id, awardId, {
    rulesAccepted: b.rules_accepted === true,
    age18Confirmed: b.age_18_confirmed === true,
    mfaVerified: true,
  });
  return c.json({ ok: true, award_id: awardId, ...res });
});
api.post('/console/awards/:id/fallback', async (c) => {
  const u = requireUser(c);
  await rateLimit(c.env, 'awardfallback:' + u.id, 20, 3600);
  const b = await c.req.json<{ country?: unknown }>().catch(() => ({} as { country?: unknown }));
  const res = await switchAwardToFallback(c.env, u.id, c.req.param('id'), {
    country: typeof b.country === 'string' ? b.country : undefined,
  });
  return c.json({ ok: true, ...res });
});

// The creator's own ledger and withdrawals on their own, read-only (the creator assistant's earnings_ledger and
// withdrawals sections read these; audit R19): the same rows the Earnings page shows, newest first, at most 50.
api.get('/console/earnings/ledger', async (c) => {
  const u = requireUser(c), pv = await payoutView(c.env, u.id, await getSettings(c.env));
  return c.json({ balance: pv.balance, ledger: pv.ledger, currency: CURRENCY });
});
api.get('/console/earnings/withdrawals', async (c) => {
  const u = requireUser(c), pv = await payoutView(c.env, u.id, await getSettings(c.env));
  return c.json({ withdrawals: pv.payouts, gate: pv.gate, currency: CURRENCY });
});

// A printable record of one sent withdrawal (payer, payee, agreement, what the payment is for, period and amount), for
// creators to give the wallet provider when it asks for the contract behind a CNY payout.
api.get('/console/earnings/withdrawals/:id/record', async (c) => {
  const u = requireUser(c);
  return c.html(await payoutRecordHtml(c.env, u.id, c.req.param('id')), 200, { 'cache-control': 'private, no-store' });
});

// "Was this you?" (account safety track, risk model §8.4). Yes needs two-step verification; no locks payout details,
// cancels withdrawals not yet sent and signs out every other session.
api.post('/console/safety/:id', async (c) => {
  const u = requireUser(c), b = await c.req.json<{ answer?: string }>().catch(() => ({} as { answer?: string }));
  const yes = b.answer === 'yes';
  if (yes) { await requireConfirmed(c); await requireMfa(c); }
  if (!(await answerSafety(c.env, u.id, c.req.param('id'), yes))) throw new AppError(409, 'This check was already answered.', 'answered');
  if (!yes) { await cancelUnfunded(c.env, u.id, 'Cancelled: you told us recent changes to your account were not you'); await endOtherSessions(c, u.id); }
  return c.json({ ok: true });
});

// 1-click emergency stop from safetyCheckMail (no active session/2FA required): GET verifies HMAC and renders a safe
// confirmation page so link-scanner prefetches never mutate state; POST verifies HMAC, locks payouts, cancels unfunded
// withdrawals, ends all sessions, and alerts admins.
api.get('/safety/emergency', async (c) => {
  const id = c.req.query('id') || '', sig = c.req.query('sig') || '';
  const row = await verifySafetyEmergency(c.env, id, sig);
  c.header('cache-control', 'no-store');
  if (!row) {
    return c.html('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Account safety</title><p style="font:16px system-ui;max-width:32em;margin:3em auto;padding:0 1em">This link is not valid.</p>', 400);
  }
  if (row.status === 'no') {
    return c.html('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Account safety</title><p style="font:16px system-ui;max-width:32em;margin:3em auto;padding:0 1em">Your payout details are already locked and all sessions were signed out. Contact support when you are ready to unlock them.</p>', 200);
  }
  if (row.status !== 'pending') {
    return c.html('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Account safety</title><p style="font:16px system-ui;max-width:32em;margin:3em auto;padding:0 1em">This safety check was already answered.</p>', 409);
  }
  return c.html(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Emergency stop</title><main style="font:16px/1.5 system-ui;max-width:32em;margin:3em auto;padding:0 1em"><h1 style="font-size:20px;margin:0 0 12px">Lock your payout details?</h1><p>Confirm to lock your payout details, cancel withdrawals not yet sent, and sign out every device on your HearthCade account.</p><form method="post" action="/api/safety/emergency"><input type="hidden" name="id" value="${esc(row.id)}"><input type="hidden" name="sig" value="${esc(sig)}"><button type="submit" style="font:inherit;padding:10px 18px;border-radius:6px;border:0;background:#b91c1c;color:#fff;cursor:pointer">No, it wasn't me — lock payouts now</button></form></main>`, 200);
});
api.post('/safety/emergency', async (c) => {
  const ct = (c.req.header('content-type') || '').toLowerCase();
  let id: unknown = c.req.query('id'), sig: unknown = c.req.query('sig');
  if (ct.includes('application/json')) {
    const b = await c.req.json<{ id?: unknown; sig?: unknown }>().catch(() => ({} as { id?: unknown; sig?: unknown }));
    id = b.id ?? id; sig = b.sig ?? sig;
  } else if (ct.includes('application/x-www-form-urlencoded') || ct.includes('multipart/form-data')) {
    const f = await c.req.parseBody().catch(() => ({} as Record<string, any>));
    id = f.id ?? id; sig = f.sig ?? sig;
  }
  const wantsJson = ct.includes('application/json') || (c.req.header('accept') || '').includes('application/json');
  const res = await emergencyStopSafety(c.env, String(id || ''), String(sig || ''));
  c.header('cache-control', 'no-store');
  if (!res.ok) {
    const status = res.reason === 'answered' ? 409 : 400;
    const msg = res.reason === 'answered' ? 'This check was already answered.' : 'This link is not valid.';
    if (wantsJson) return c.json({ ok: false, error: msg, code: res.reason }, status);
    return c.html(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Account safety</title><p style="font:16px system-ui;max-width:32em;margin:3em auto;padding:0 1em">${esc(msg)}</p>`, status);
  }
  if (!res.already) {
    await cancelUnfunded(c.env, res.userId, 'Cancelled: you told us recent changes to your account were not you')
      .catch((e) => console.error('emergency cancelUnfunded failed', res.userId, (e as Error).message));
  }
  for (const sc of sessionCookies(c.env, c.req.raw, '', 0, c.get('site'))) c.header('set-cookie', sc, { append: true });
  if (wantsJson) return c.json({ ok: true, already: res.already });
  return c.html('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Payout details locked</title><p style="font:16px system-ui;max-width:32em;margin:3em auto;padding:0 1em">Done. Your payout details are locked, all sessions were signed out, and withdrawals not yet sent were cancelled. Contact support when you are ready to unlock them.</p>', 200);
});

// A final settlement opened from its emailed link (src/settlement.ts): the creator may no longer be able to sign in, so
// holding the link sent to the account's email is the check. Rate-limited per network so a link cannot be guessed.
const settleLimit = (c: Ctx) => rateLimit(c.env, 'settle:' + clientNet(c.req.raw), 60, 3600);
api.get('/settlement/:token', async (c) => { await settleLimit(c); return c.json(await linkView(c.env, c.req.param('token'))); });
api.post('/settlement/:token/quote', async (c) => { await settleLimit(c); return c.json({ ok: true, quote: await linkQuote(c.env, c.req.param('token')) }); });
api.post('/settlement/:token/authorize', async (c) => {
  await settleLimit(c);
  const b = await c.req.json<{ id?: string; quote?: string; receive?: number }>().catch(() => ({} as { id?: string; quote?: string; receive?: number }));
  return c.json(await linkAuthorize(c.env, c.req.param('token'), String(b.id || ''), undefined, { quote: b.quote ?? null, receive: b.receive ?? null }));
});

// A creator's request for a review of a risk decision on their account (risk model design §9).
api.post('/console/earnings/risk/appeal', async (c) => {
  const u = requireUser(c), b = await c.req.json<{ statement?: string }>().catch(() => ({} as { statement?: string }));
  return c.json(await fileAppeal(c.env, await getSettings(c.env), u.id, String(b.statement || '')));
});

// Withdrawals (payments v7.3, /legal/payouts, src/payouts.ts): the creator's payee details and agreement, their Wise
// recipient once their checks pass, and a GBP withdrawal in two steps: a quote they see, then their authorisation. An
// authorised withdrawal is sent automatically by the scheduled job; ordinary withdrawals need no operator.
api.put('/console/payout-profile', async (c) => {
  const u = requireUser(c);
  await requireConfirmed(c);   // where the money goes: a fresh proof it is them
  await requireMfaIfStrong(c);   // A-02: with a second factor on the account, the payee is changed only with it
  await rateLimit(c.env, 'payoutprof:' + u.id, 10, 3600);
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  return c.json({ profile: await setProfile(c.env, u.id, b, await getSettings(c.env)) });
});
// The identity check (a document and a selfie, src/identity.ts): the creator is sent to the check's own page and comes
// back to Earnings. Starting one is a fresh proof it is them, and a few a month at most (each live check is billed).
api.get('/console/identity', async (c) => {
  const u = requireUser(c);
  c.header('cache-control', 'private, no-store');
  return c.json({ available: identityReady(c.env), check: checkView(await creatorCheck(c.env, u.id)) });
});
api.post('/console/identity', async (c) => {
  const u = requireUser(c);
  await requireConfirmed(c);
  await rateLimit(c.env, 'identity:' + u.id, 10, 3600);
  const back = `${String(c.get('sites')?.creator || c.get('origin') || '').replace(/\/+$/, '')}/console/earnings?identity=1`;
  return c.json(await startCheck(c.env, u.id, { lang: u.lang || undefined, returnTo: back }));
});
// Didit webhook (status.updated). The body only names the session; its decision is read from Didit's API.
api.post('/didit/webhook', async (c) => {
  if (!c.env.DIDIT_WEBHOOK_SECRET) return c.json({ error: 'webhook not configured' }, 503);
  const raw = await c.req.text();
  const r = await webhookSession(c.env, raw, { signature: c.req.header('x-signature') || null, timestamp: c.req.header('x-timestamp') || null });
  if (!r.ok) return c.json({ error: 'bad signature' }, 400);
  if (!r.session) return c.json({ received: true, ignored: 'session' });
  const work = refreshCheck(c.env, r.session).catch((err) => console.error('identity webhook failed, left for the scheduled job', r.session, (err as Error).message));
  try { c.executionCtx.waitUntil(work); } catch { await work; }
  return c.json({ received: true });
});

// TaxBandits webhook (API 1.7.3): only the sender is signed (client id + timestamp), so each event is kept as a summary and
// the state it names is read again from the API (src/taxbandits.ts). 401 on a bad signature, as TaxBandits' docs ask.
api.post('/taxbandits/webhook', async (c) => {
  if (!taxbanditsMode(c.env)) return c.json({ error: 'not configured' }, 404);
  if (!(await webhookValid(c.env, c.req.header('signature') || null, c.req.header('timestamp') || null))) return c.json({ error: 'bad signature' }, 401);
  const r = await recordEvent(c.env, await c.req.text(), fetch, (p) => { try { c.executionCtx.waitUntil(p); } catch { /* no context in tests */ } });
  return c.json({ received: true, id: r.id });
});

/** All creators together: Wise quote calls a minute from user actions (R2). Wise publishes no fixed limit for a business
 *  profile's personal token, and quotes are the likeliest service limit, so user-triggered quotes are kept well below the
 *  partner figure of 100 a second; the payout run is serial and bounded on its own. */
const WISE_QUOTE_PER_MIN = 120;
// The payout account form (v7.5 §7.1), built from Wise's account requirements for the creator's currency. POST asks again
// with the values so far, after a field marked refresh changed. The values are passed to Wise and never stored or logged.
api.get('/console/payout-requirements', async (c) => {
  const u = requireUser(c);
  await rateLimit(c.env, 'payoutreqs:' + u.id, 30, 3600);
  await rateLimit(c.env, 'wisequotes', WISE_QUOTE_PER_MIN, 60);   // every route below asks Wise for a quote (R2)
  c.header('cache-control', 'private, no-store');
  return c.json(await payoutRequirements(c.env, await getSettings(c.env), u.id));
});
api.post('/console/payout-requirements', async (c) => {
  const u = requireUser(c);
  await rateLimit(c.env, 'payoutreqs:' + u.id, 60, 3600);
  await rateLimit(c.env, 'wisequotes', WISE_QUOTE_PER_MIN, 60);   // every route below asks Wise for a quote (R2)
  const b = await c.req.json<{ type?: unknown; details?: unknown }>().catch(() => ({} as { type?: unknown; details?: unknown }));
  c.header('cache-control', 'private, no-store');
  return c.json(await payoutRequirements(c.env, await getSettings(c.env), u.id, b));
});
api.put('/console/payout-recipient', async (c) => {
  const u = requireUser(c);
  await requireMfa(c);
  await rateLimit(c.env, 'payoutrcpt:' + u.id, 10, 3600);
  await rateLimit(c.env, 'wisequotes', WISE_QUOTE_PER_MIN, 60);   // every route below asks Wise for a quote (R2)
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  return c.json({ profile: await bindRecipient(c.env, await getSettings(c.env), u.id, b) });
});
// A team member with finance edit (or an admin) prepares payout or tax changes for the project's owner
// (src/payout-delegation.ts): two-step verification and a fresh confirmation, and nothing changes until the owner
// confirms. The owner is always the payee; only the owner withdraws.
api.get('/console/projects/:id/payout', async (c) => {
  const u = requireUser(c), { p, access } = await accessProject(c.env, u, c.req.param('id'), 'finance_read');
  c.header('cache-control', 'private, no-store');
  return c.json({ ...(await memberPayoutView(c.env, p.owner_id, p.id, can(access, 'finance'))), mine: p.owner_id === u.id });
});
const delegateReqs = async (c: Ctx) => {
  const u = requireUser(c), { p } = await accessProject(c.env, u, c.req.param('id') || '', 'finance');
  await rateLimit(c.env, 'payoutreqs:' + u.id, 60, 3600);
  await rateLimit(c.env, 'wisequotes', WISE_QUOTE_PER_MIN, 60);
  const b = c.req.method === 'POST' ? await c.req.json<{ type?: unknown; details?: unknown }>().catch(() => ({} as { type?: unknown; details?: unknown })) : null;
  c.header('cache-control', 'private, no-store');
  return c.json(await payoutRequirements(c.env, await getSettings(c.env), p.owner_id, b));
};
api.get('/console/projects/:id/payout/requirements', delegateReqs);
api.post('/console/projects/:id/payout/requirements', delegateReqs);
api.put('/console/projects/:id/payout/profile', async (c) => {
  const u = requireUser(c), { p } = await accessProject(c.env, u, c.req.param('id'), 'finance');
  await requireMfa(c); await requireConfirmed(c);
  await rateLimit(c.env, 'payoutprof:' + u.id, 10, 3600);
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  return c.json({ change: await prepareProfileChange(c.env, await getSettings(c.env), p.owner_id, p.id, u.id, b) });
});
api.put('/console/projects/:id/payout/account', async (c) => {
  const u = requireUser(c), { p } = await accessProject(c.env, u, c.req.param('id'), 'finance');
  await requireMfa(c); await requireConfirmed(c);
  await rateLimit(c.env, 'payoutrcpt:' + u.id, 10, 3600);
  await rateLimit(c.env, 'wisequotes', WISE_QUOTE_PER_MIN, 60);
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  return c.json({ change: await prepareAccountChange(c.env, await getSettings(c.env), p.owner_id, p.id, u.id, b) });
});
// The owner's side: changes waiting, confirmed with two-step verification (payee details also with their declarations).
api.get('/console/payout-changes', async (c) => {
  const u = requireUser(c);
  return c.json({ changes: await ownerChanges(c.env, u.id) });
});
api.post('/console/payout-changes/:id/confirm', async (c) => {
  const u = requireUser(c);
  await requireMfa(c);
  await rateLimit(c.env, 'payoutrcpt:' + u.id, 10, 3600);
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  return c.json(await decideChange(c.env, await getSettings(c.env), u.id, c.req.param('id'), true, b));
});
api.post('/console/payout-changes/:id/reject', async (c) => {
  const u = requireUser(c);
  return c.json(await decideChange(c.env, await getSettings(c.env), u.id, c.req.param('id'), false, {}));
});
api.post('/console/payouts', async (c) => {
  const u = requireUser(c);
  await requireConfirmed(c);
  await rateLimit(c.env, 'payoutreq:' + u.id, 10, 3600);
  await rateLimit(c.env, 'wisequotes', WISE_QUOTE_PER_MIN, 60);   // every route below asks Wise for a quote (R2)
  const b = await c.req.json<{ amount_pence?: unknown; amount?: unknown; payout_kind?: unknown; award_id?: unknown }>().catch(() => ({} as { amount_pence?: unknown; amount?: unknown; payout_kind?: unknown; award_id?: unknown }));
  const rawKind = b.payout_kind === undefined || b.payout_kind === null || b.payout_kind === '' ? 'royalty' : String(b.payout_kind);
  if (rawKind !== 'royalty' && rawKind !== 'prize') {
    throw new AppError(400, 'Withdrawals must be requested separately for sales earnings or contest prizes.', 'payout_kind_invalid');
  }
  const awardId = b.award_id != null && String(b.award_id).trim() ? String(b.award_id).trim() : null;
  const amount = b.amount_pence != null ? Number(b.amount_pence) : parsePounds(b.amount);
  if (amount == null || !Number.isFinite(amount)) throw bad('Enter the amount to withdraw, in pounds.');
  const s = await getSettings(c.env);
  const quote = await requestPayout(c.env, s, u.id, amount, undefined, { payoutKind: rawKind, awardId });
  return c.json({ ok: true, quote, ...(await payoutView(c.env, u.id, s)) });
});
api.post('/console/payouts/:id/authorize', async (c) => {
  const u = requireUser(c);
  await requireMfa(c);
  await rateLimit(c.env, 'payoutauth:' + u.id, 20, 3600);
  await rateLimit(c.env, 'wisequotes', WISE_QUOTE_PER_MIN, 60);   // an expired quote is refreshed (R2)
  const b = await c.req.json<{ quote?: string; receive?: number }>().catch(() => ({} as { quote?: string; receive?: number }));
  const r = await authorizePayout(c.env, u.id, c.req.param('id'), undefined, await getSettings(c.env), { quote: b.quote ?? null, receive: b.receive ?? null });
  return c.json({ ok: true, ...r, ...(await payoutView(c.env, u.id)) });
});
api.post('/console/payouts/:id/cancel', async (c) => {
  const u = requireUser(c);
  await cancelPayout(c.env, u.id, c.req.param('id'));
  return c.json({ ok: true, ...(await payoutView(c.env, u.id)) });
});
api.post('/console/payouts/:id/received', async (c) => {
  const u = requireUser(c);
  await confirmReceipt(c.env, u.id, c.req.param('id'));
  return c.json({ ok: true, ...(await payoutView(c.env, u.id)) });
});
// Wise transfer events (transfers#state-change). The signature is checked against Wise's public key, deliveries are
// deduplicated, and the payout is followed from Wise's own record of the transfer, never from the event body alone.
api.post('/wise/webhook', async (c) => {
  const body = await c.req.text();
  if (!(await verifyWiseSignature(c.env.WISE_WEBHOOK_PUBLIC_KEY || '', body, c.req.header('x-signature-sha256') || null))) return c.json({ error: 'bad signature' }, 400);
  // a signed body that is not JSON is refused with 400, so Wise does not retry it (F2)
  let e: any;
  try { e = JSON.parse(body || '{}'); } catch { return c.json({ error: 'bad body' }, 400); }
  // transfers#payout-failure names its transfer as data.transfer_id, with no data.resource (F1)
  const transfer = String(e?.data?.resource?.id ?? e?.data?.transfer_id ?? ''), state = String(e?.data?.current_state || '');
  // Wise's subscription check (X-Test-Notification) and events of another profile than the platform's own are answered
  // and left alone (daily payment check: profile and mode). The other environment is already kept out by the signature:
  // sandbox and live sign with different keys, and only this environment's key is configured.
  if (c.req.header('x-test-notification') === 'true') return c.json({ received: true, ignored: 'test' });
  const profile = e?.data?.resource?.profile_id ?? e?.data?.profile_id;
  if (c.env.WISE_PROFILE_ID && profile != null && String(profile) !== String(c.env.WISE_PROFILE_ID)) return c.json({ received: true, ignored: 'profile' });
  if (e?.event_type === 'balances#update') {
    // a credit on the GBP balance: matched to the Stripe payout it came from (src/cash.ts, W10)
    const out = await wiseBalanceUpdate(c.env, c.req.header('x-delivery-id') || (await sha256(body)), e.data || {});
    return c.json({ received: true, balance: out });
  }
  if (!/^\d+$/.test(transfer)) return c.json({ received: true, ignored: 'resource' });
  const delivery = c.req.header('x-delivery-id') || (await sha256(body));
  // Wise wants an answer within 5 seconds and retries with the same X-Delivery-Id: the event is stored and answered at
  // once, then followed after the answer (or by the payout run). transfers#state-change, transfers#refund (with the
  // amount refunded) and transfers#payout-failure all name a transfer and are followed from Wise's own record.
  const r = e?.data?.resource || {};
  const failure = e?.event_type === 'transfers#payout-failure' ? { code: e.data?.failure_reason_code ? String(e.data.failure_reason_code).slice(0, 80) : null, description: e.data?.failure_description ? String(e.data.failure_description).slice(0, 300) : null } : null;
  const stored = await storeWiseEvent(c.env, delivery, transfer, state, { type: e?.event_type, refundAmount: r.refund_amount ?? null, refundCurrency: r.refund_currency ?? null, failureCode: failure?.code, failureDescription: failure?.description });
  if (!stored) return c.json({ received: true, duplicate: true });
  const work = getSettings(c.env).then((s) => processWiseEvent(c.env, s, delivery, transfer)).catch((err) => console.error('wise event failed, left for the run', delivery, (err as Error).message));
  try { c.executionCtx.waitUntil(work); } catch { await work; }
  return c.json({ received: true });
});

// Every sale, refund and chargeback of this creator's games and build skills, newest first.
api.get('/console/earnings/orders', async (c) => {
  const u = requireUser(c), db = c.env.DB, pg = parsePage((k) => c.req.query(k), 10, 100);
  // ?project=<id>: one game's orders (its sales page), for its owner or a member with finance read (that game's only)
  const proj = c.req.query('project') ? (await accessProject(c.env, u, String(c.req.query('project')), 'finance_read')).p : null;
  const owner = proj ? proj.owner_id : u.id, project = proj ? proj.id : null;
  const [rows, tot] = await Promise.all([db.prepare(ORDERS_SQL).bind(owner, pg.limit, pg.offset, project).all(), db.prepare(ORDERS_COUNT).bind(owner, project).first<{ n: number }>()]);
  return c.json({ orders: rows.results, ...pageMeta(tot?.n || 0, pg.page, pg.per_page) });
});

// One game's sales over time (the console's Sales data tab, /console/p/:id/revenue): its game sales (gifts included) and its
// build skill sales, by the creator's local day, month or year. by: day (with days 7, 30, 90 or 365), month (the last 12)
// or year (every year since the first sale). tz is the browser's getTimezoneOffset() in minutes (UTC-8 is 480). Sales
// refunded or disputed since are left out, like every other sales total on the Sales page.
// The game's figures belong to its owner: a member with finance read sees this game's, never the owner's other games
// or totals (sanchai 2026-12-13), so every query is by this project and its owner.
api.get('/console/projects/:id/revenue', async (c) => {
  const u = requireUser(c), { p } = await accessProject(c.env, u, c.req.param('id'), 'finance_read'), db = c.env.DB;
  const by = (['day', 'month', 'year'] as const).find((x) => x === c.req.query('by')) || 'day';
  const days = [7, 30, 90, 365].includes(Number(c.req.query('days'))) ? Number(c.req.query('days')) : 30;
  const tz = Math.max(-840, Math.min(840, Math.round(Number(c.req.query('tz')) || 0)));
  const shift = tz * 60000, local = new Date(now() - shift), today = local.toISOString().slice(0, 10);
  const Y = local.getUTCFullYear(), M = local.getUTCMonth();
  const first = by === 'year' ? await db.prepare(`SELECT MIN(created_at) AS t FROM (SELECT created_at FROM purchases WHERE owner_id = ?1 AND project_id = ?2 AND status = 'paid' AND provider != 'kept' UNION ALL SELECT created_at FROM skill_purchases WHERE owner_id = ?1 AND project_id = ?2 AND status = 'paid')`).bind(p.owner_id, p.id).first<{ t: number | null }>() : null;
  const firstYear = first?.t ? new Date(first.t - shift).getUTCFullYear() : Y;
  // the periods shown, oldest first, and the local midnight the first one starts at (as a UTC time)
  const periods: string[] = by === 'day'
    ? Array.from({ length: days }, (_, i) => new Date(Date.parse(today + 'T00:00:00Z') - (days - 1 - i) * 86400000).toISOString().slice(0, 10))
    : by === 'month'
      ? Array.from({ length: 12 }, (_, i) => new Date(Date.UTC(Y, M - 11 + i, 1)).toISOString().slice(0, 7))
      : Array.from({ length: Math.min(10, Y - firstYear + 1) }, (_, i) => String(Y - Math.min(10, Y - firstYear + 1) + 1 + i));
  const from = Date.parse(by === 'day' ? periods[0] + 'T00:00:00Z' : by === 'month' ? periods[0] + '-01T00:00:00Z' : periods[0] + '-01-01T00:00:00Z') + shift;
  const KEY = `strftime('${by === 'day' ? '%Y-%m-%d' : by === 'month' ? '%Y-%m' : '%Y'}', (created_at - ?3) / 1000, 'unixepoch')`;
  const totals = (table: string) => db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(price_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)), 0) AS gross, COALESCE(SUM(fee_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)), 0) AS fees, COALESCE(SUM(net_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)), 0) AS net,
      (SELECT COUNT(*) FROM ${table} WHERE owner_id = ?1 AND project_id = ?2 AND provider = 'stripe' AND status != 'paid'${table === 'purchases' ? ' AND duplicate = 0' : ' AND fee_cents + net_cents > 0'}) AS refunded
    FROM ${table} WHERE owner_id = ?1 AND project_id = ?2 AND status = 'paid' AND provider != 'kept' AND currency = 'gbp'`).bind(p.owner_id, p.id).first<{ n: number; gross: number; fees: number; net: number; refunded: number }>();
  const perPeriod = (table: string) => db.prepare(`SELECT ${KEY} AS k, COUNT(*) AS n, SUM(price_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)) AS gross, SUM(fee_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)) AS fees, SUM(net_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)) AS net
    FROM ${table} WHERE owner_id = ?1 AND project_id = ?2 AND status = 'paid' AND provider != 'kept' AND currency = 'gbp' AND created_at >= ?4 GROUP BY k`).bind(p.owner_id, p.id, shift, from).all<{ k: string; n: number; gross: number; fees: number; net: number }>();
  const [game, skill, gameRows, skillRows] = await Promise.all([totals('purchases'), totals('skill_purchases'), perPeriod('purchases'), perPeriod('skill_purchases')]);
  const g = new Map(gameRows.results.map((r) => [r.k, r])), k = new Map(skillRows.results.map((r) => [r.k, r]));
  const rows = periods.map((period) => {
    const a = g.get(period), b = k.get(period);
    return { period, games: a?.n || 0, skills: b?.n || 0, gross: (a?.gross || 0) + (b?.gross || 0), fees: (a?.fees || 0) + (b?.fees || 0), net: (a?.net || 0) + (b?.net || 0) };
  });
  return c.json({
    project: { id: p.id, title: p.title, slug: p.slug, status: p.status, price_cents: p.price_cents, skill_price_cents: p.skill_price_cents || 0, cover: media(c.get('reqOrigin') || c.get('origin'), p.cover_key) },
    mine: p.owner_id === u.id, by, days, game, skill, rows,
  });
});

// Every order of one game (game sales, gifts and build skill sales, refunded ones too), for the CSV export on its Sales data
// tab. Times are milliseconds; the browser writes them in the creator's own time zone.
api.get('/console/projects/:id/revenue/orders', async (c) => {
  const u = requireUser(c), { p } = await accessProject(c.env, u, c.req.param('id'), 'finance_read');
  await rateLimit(c.env, 'revexport:' + u.id, 30, 3600);
  const rows = await c.env.DB.prepare(ORDERS_SQL).bind(p.owner_id, 20000, 0, p.id).all();
  return c.json({ orders: rows.results });
});

// Each project's own ledger (src/project-ledger.ts): the project's figures and lines, for whoever may see its finances.
// Only this project's rows of its owner: never the owner's total, withdrawals or other games.
api.get('/console/projects/:id/ledger', async (c) => {
  const u = requireUser(c), { p } = await accessProject(c.env, u, c.req.param('id'), 'finance_read');
  const pg = parsePage((k) => c.req.query(k), 15, 100);
  const [figures, lines] = await Promise.all([projectFigures(c.env, p.owner_id, p.id), projectEntries(c.env, p.owner_id, p.id, pg.limit, pg.offset)]);
  return c.json({ figures, entries: lines.entries, ...pageMeta(lines.total, pg.page, pg.per_page) });
});

// The owner's ledger split by project, with the account's own lines (withdrawals, adjustments). Owner only.
api.get('/console/earnings/by-project', async (c) => {
  const u = requireUser(c);
  return c.json(await ownerLedger(c.env, u.id));
});

api.get('/console/earnings/by-game', async (c) => {
  const u = requireUser(c), db = c.env.DB, pg = parsePage((k) => c.req.query(k), 10, 100);
  const [rows, tot] = await Promise.all([
    db.prepare("SELECT p.id, p.title, p.slug, COUNT(*) AS n, SUM(x.price_cents * MAX(0, x.price_cents - x.refunded_cents) / MAX(x.price_cents, 1)) AS gross, SUM(x.fee_cents * MAX(0, x.price_cents - x.refunded_cents) / MAX(x.price_cents, 1)) AS fees, SUM(x.net_cents * MAX(0, x.price_cents - x.refunded_cents) / MAX(x.price_cents, 1)) AS net FROM purchases x JOIN projects p ON p.id = x.project_id WHERE x.owner_id = ? AND x.status = 'paid' AND COALESCE(x.currency, 'gbp') = 'gbp' AND x.provider != 'kept' GROUP BY x.project_id ORDER BY net DESC, p.title ASC LIMIT ? OFFSET ?")
      .bind(u.id, pg.limit, pg.offset).all(),
    db.prepare("SELECT COUNT(DISTINCT x.project_id) AS n FROM purchases x JOIN projects p ON p.id = x.project_id WHERE x.owner_id = ? AND x.status = 'paid' AND x.provider != 'kept'").bind(u.id).first<{ n: number }>(),
  ]);
  return c.json({ by_game: rows.results, ...pageMeta(tot?.n || 0, pg.page, pg.per_page) });
});

api.get('/console/earnings/by-skill', async (c) => {
  const u = requireUser(c), db = c.env.DB, pg = parsePage((k) => c.req.query(k), 10, 100);
  const [rows, tot] = await Promise.all([
    db.prepare("SELECT p.id, p.title, p.slug, p.skill_copies AS copies, COUNT(x.id) AS n, COALESCE(SUM(x.price_cents * MAX(0, x.price_cents - x.refunded_cents) / MAX(x.price_cents, 1)), 0) AS gross, COALESCE(SUM(x.fee_cents * MAX(0, x.price_cents - x.refunded_cents) / MAX(x.price_cents, 1)), 0) AS fees, COALESCE(SUM(x.net_cents * MAX(0, x.price_cents - x.refunded_cents) / MAX(x.price_cents, 1)), 0) AS net FROM projects p LEFT JOIN skill_purchases x ON x.project_id = p.id AND x.status = 'paid' AND COALESCE(x.currency, 'gbp') = 'gbp' WHERE p.owner_id = ? AND (p.open_implementation = 1 OR x.id IS NOT NULL) GROUP BY p.id ORDER BY net DESC, copies DESC, p.title ASC LIMIT ? OFFSET ?")
      .bind(u.id, pg.limit, pg.offset).all(),
    db.prepare("SELECT COUNT(DISTINCT p.id) AS n FROM projects p LEFT JOIN skill_purchases x ON x.project_id = p.id AND x.status = 'paid' WHERE p.owner_id = ? AND (p.open_implementation = 1 OR x.id IS NOT NULL)").bind(u.id).first<{ n: number }>(),
  ]);
  return c.json({ by_skill: rows.results, ...pageMeta(tot?.n || 0, pg.page, pg.per_page) });
});

api.get('/console/agents', async (c) => {
  const u = requireUser(c);
  const q = (k: string) => c.req.query(k);
  const paged = ['page', 'per_page', 'limit', 'offset'].some((k) => q(k) != null && q(k) !== '');
  const pg = parsePage(q, paged ? 8 : 50, 50);
  const allGrants: any[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 20; i++) {
    const res = await c.env.OAUTH_PROVIDER.listUserGrants(u.id, cursor ? { cursor } : undefined);
    allGrants.push(...res.items);
    if (!res.cursor) break;
    cursor = res.cursor;
  }
  // the workbench's own grants (one per running bridge, src/acp.ts) are listed on the workbench, not here
  for (let i = allGrants.length - 1; i >= 0; i--) if ((allGrants[i] as any).metadata?.via === 'workbench') allGrants.splice(i, 1);
  allGrants.sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
  const slice = allGrants.slice(pg.offset, pg.offset + pg.limit);
  // Batch-resolve any project IDs stored in grant metadata for display in the console.
  const allPids = new Set<string>();
  const grantPids = slice.map((g) => {
    const pids = normalizeProjectIds((g as any).metadata?.projectIds);
    if (pids) for (const pid of pids) allPids.add(pid);
    return pids;
  });
  const byId = new Map<string, { id: string; slug: string; title: string; status: string }>();
  if (allPids.size) {
    const rows = await c.env.DB.prepare('SELECT id, slug, title, status FROM projects WHERE owner_id = ? AND id IN (SELECT value FROM json_each(?))')
      .bind(u.id, JSON.stringify([...allPids])).all<{ id: string; slug: string; title: string; status: string }>();
    for (const r of rows.results) byId.set(r.id, r);
  }
  const out = [];
  for (let i = 0; i < slice.length; i++) {
    const g = slice[i], pids = grantPids[i];
    const client = await c.env.OAUTH_PROVIDER.lookupClient(g.clientId).catch(() => null);
    out.push({
      id: g.id,
      client: client?.clientName || g.clientId,
      scope: g.scope,
      project_scope: pids ? 'selected' : 'all',
      projects: pids ? pids.map((pid) => {
        const p = byId.get(pid);
        return p ? { id: p.id, slug: p.slug, title: p.title, status: p.status } : { id: pid, slug: null, title: null, status: 'removed' };
      }) : null,
      created_at: (g as any).createdAt * 1000,
      expires_at: (g as any).expiresAt ? (g as any).expiresAt * 1000 : null,
    });
  }
  return c.json({ agents: out, ...pageMeta(allGrants.length, pg.page, pg.per_page) });
});
api.delete('/console/agents/:id', async (c) => {
  const u = requireUser(c);
  await c.env.OAUTH_PROVIDER.revokeGrant(c.req.param('id'), u.id);
  // its upload and download links end with it (audit 2026-12-06 L-03)
  await dropGrantLinks(c.env, c.req.param('id'));
  return c.json({ ok: true });
});

// ----- first admin -----------------------------------------------------------------------------
api.post('/claim-admin', async (c) => {
  const u = requireUser(c), b = await c.req.json<{ token?: string }>().catch(() => ({} as any));
  await rateLimit(c.env, 'claim:' + clientNet(c.req.raw), 10, 3600);
  if (!c.env.ADMIN_CLAIM_TOKEN || !safeEqual(String(b.token || ''), c.env.ADMIN_CLAIM_TOKEN)) throw forbidden('That claim link is not valid.');
  // one statement: two people claiming at the same moment cannot both become the first admin. The link works once
  // ever: once used it stays used, even if every admin is later demoted (the _admin_claimed row; getSettings ignores it).
  const r = await c.env.DB.prepare("UPDATE users SET role = 'admin', creator = 1, creator_since = COALESCE(creator_since, ?1) WHERE id = ?2 AND NOT EXISTS (SELECT 1 FROM users WHERE role = 'admin') AND NOT EXISTS (SELECT 1 FROM settings WHERE key = '_admin_claimed')").bind(now(), u.id).run();
  if (!r.meta.changes) throw forbidden('This claim link was already used. Ask an admin to promote you.');
  await c.env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('_admin_claimed', ?, ?) ON CONFLICT(key) DO NOTHING").bind(JSON.stringify(u.id), now()).run();
  // the first admin is a creator for good: a lifetime license on record, so recomputing the license keeps it
  await grantLicense(c.env, await getSettings(c.env), u.id, 'lifetime', 'admin', 'claim:' + u.id, 0, true);
  return c.json({ ok: true });
});

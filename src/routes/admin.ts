// Back office: every product parameter, every user, every game, sales, payments and refunds.
import { reported as reportedLevels } from '../levels.js';
import { reportedClips } from '../clips.js';
import { Hono } from 'hono';
import { AppError, bad, notFound, type Env, type User } from '../env';
import { ChallengeError, clearDaily, schedule as dailySchedule, setDaily } from '../challenges.js';
import { loginIdOf, requireAdmin, type AppVariables } from '../auth';
import { hasStrongFactor, requireMfa } from '../mfa';
import { freeSkillShared, liftTakedown, recordPurchase } from '../earnings';
import { adminRefund, adminRefundRequests, adminRefundRequestsPage, decideRefund, resolveFailedRefund, setRefundReview, stripePay } from '../refunds';
import { adminAct, adminCases, caseById, caseView } from '../purchase-help';
import { confirmedFindings, getProject, getVersion, logEvent } from '../projects';
import { getSettings, putSettings, SETTING_DEFS } from '../settings';
import { AI_TASKS, MAX_CHAIN, PRICES } from '../ai-models';
import { commissionChangeMail, devMailOn, drainOutbox } from '../mail';
import { stripe, stripeReady } from '../stripe';
import { clearSandbox, keyMode, sandboxSummary } from '../stripe-sandbox';
import { stripeHealth } from '../stripe-health';
import { rolloutRuntime, undeployGame } from '../deploy';
import { adsReport, sendTestEvent } from '../ads';
import { auditFiles } from '../audit';
import { disableTwoFactor } from '../two-factor';
import { dbSize } from '../db-guard';
import { enqueue } from '../pipeline';
import { hostId, hostKind, hostingProblems } from '../hosting';
import { decideRequest, setGameStorage, MB } from '../storage';
import { addDays, dayOf, now, parseJson, rid } from '../util';
import { currentPicks, JOBS } from '../rankings';
import { requireConfirmed } from './api';
import { alertsFor, attention, markRead } from '../admin-inbox';
import { isCategory, markRemoved, takedownGame, takeOffline, undoTakedown, VIOLATIONS, withdrawWrongFinding } from '../takedown';
import { grantLicense, isPlan, revokeLicense } from '../license';
import { stopWorkbench } from '../norulo';
import { RULES, RULESET, gameKindReview, contentReviewWhy, gateView, recordGate, releaseGate, unwaive, waive } from '../release-gate';
import { reportQueuePage, reviewReports, suspendedRatingsStmts, type ReviewAction } from '../store-quality';
import { closeShelfRequestsStmt, decideShelf } from '../shelf-requests';
import { pageMeta, parsePage } from '../paging';
import { adminDraft as supportDraft, adminList as supportAdminList, adminReply as supportReply, adminSetStatus as supportSetStatus, adminTranslate as supportTranslate, adminView as supportAdminView, ticketOf as supportTicket } from '../support';
import { usageSummary as aiUsageSummary, writeChecked } from '../ai';
import { parsePounds } from '../money';
import { requestSanctionsRefresh, reviewSanctionsHit, sanctionsHits, sanctionsState, screenCreator } from '../sanctions';
import { cancelSettlement, resendSettlement, settlementView, startSettlement } from '../settlement';
import { decideCheck, grantIdentityRetry, refreshCheck } from '../identity';
import { adjustEarnings, adminPayouts, confirmReceipt, recordChecks, releaseRiskHold, releaseSettlementHold, reviewProfile, runPayouts, seedFixtureCreator, seenPayee } from '../payouts';
import { wiseWebhookSetup } from '../wise';
import { CollectionError, moderate as moderateList } from '../collections.js';
import { adminList as copyrightList, decide as copyrightDecide, receiveNotice, type NoticeAction } from '../copyright';
import { holdGameEarnings, riskAction, riskCase, riskMetrics, riskQueue } from '../risk-admin';
import { evaluateCreator, hideOwnerGamesStmt, logRisk, unhideOwnerGamesStmt } from '../risk';
import { recordSecurity, unlockPayouts } from '../safety';
import { adminSensitive } from '../admin-confirm';
import { JamError, frozenSnapshotOf, hostJam, jamReportsOf, prizesOf, publicView, updateJam } from '../jams.js';
import { queueTranslations as jamQueue, translateJam } from '../jam-i18n.js';
import { createJamPrize, endCashClaim, extendCashClaim, freezeJamResults, holdSingleJamAward, passPrizeOn, runnersUp, reinstateJamAward, revokePassOnWithdraw, revokeSingleJamAward, type CreateJamPrizeInput } from '../jam-prizes';
import { markPrizePaid, prizeCsv, prizeQueue, releasePrizePayment, returnPrizePayment, startPrizePayment } from '../prize-payments';

export const admin = new Hono<{ Bindings: Env; Variables: AppVariables }>();
// Every admin change is on record (audit M7): who, what, the request and how it ended, in admin_log (GET /admin/log).
// Changes need an admin account with two-factor sign-in or a passkey (setting admin_strong_auth), and the ones that move
// money, grant access or change who can do what need a fresh proof it is the admin, as a sign-in from a new place does.
// Also releases (publishing past a review or waiving a release rule), a game's status (removing or restoring it) and a
// user's refund review (audit R01: every action that moves money, grants access or lifts a restriction).
// Reads need the same sign-in as changes (review 2026-12-15 Z10): an admin signed in with only an emailed code sees no
// user emails, payout details or risk cases, and every read is on record too (body: the query string).
admin.use('*', async (c, next) => {
  const me = requireAdmin(c as any);
  if (c.req.method === 'OPTIONS') return next();
  const url = new URL(c.req.url), path = url.pathname.replace(/^\/api(?:\/v1)?\/admin/, '') || '/';
  const s = await getSettings(c.env);
  if (c.req.method === 'GET' || c.req.method === 'HEAD') {
    if (s.admin_strong_auth) {
      if (!(await hasStrongFactor(c.env, me))) throw new AppError(403, 'Admin changes need two-factor sign-in or a passkey on your account. Add one on your account page, then try again.', 'admin_strong_auth');
      const id = await loginIdOf(c.req.raw, c.get('site'));
      const sessionSite = c.get('site') === 'admin' ? 'admin' : 'app';
      const r = id ? await c.env.DB.prepare('SELECT mfa_at FROM sessions WHERE id = ? AND site = ?').bind(id, sessionSite).first<{ mfa_at: number | null }>() : null;
      if (!r?.mfa_at) throw new AppError(403, 'Confirm it is you with your authenticator app or a passkey.', 'mfa_required', me.totp_enabled_at ? 'totp' : 'passkey');
    }
    // the console's once-a-minute read of counts and the bell is not an admin's look at records: kept out of the log
    if (path === '/attention') return next();
    let status = 500;
    try { await next(); status = c.res.status; }
    finally {
      await c.env.DB.prepare('INSERT INTO admin_log (admin_id, method, path, body, status, created_at) VALUES (?, ?, ?, ?, ?, ?)').bind(me.id, c.req.method, path.slice(0, 300), url.search.slice(0, 500), status, now()).run()
        .catch((e) => console.error('admin log failed', String(e)));
    }
    return;
  }
  if (s.admin_strong_auth && !me.totp_enabled_at && !(await c.env.DB.prepare('SELECT 1 FROM passkeys WHERE user_id = ? LIMIT 1').bind(me.id).first()))
    throw new AppError(403, 'Admin changes need two-factor sign-in or a passkey on your account. Add one on your account page, then try again.', 'admin_strong_auth');
  const sensitive = adminSensitive(path);
  if (s.admin_strong_auth) {
    // Having a second factor on the account is not proof this sign-in used it (audit R01): every admin change needs a
    // sign-in that passed two-factor or a passkey at some point, and the sensitive ones a fresh one (ten minutes). The
    // web app answers mfa_required with the confirm dialog and retries.
    if (sensitive) await requireMfa(c as any);
    else {
      const id = await loginIdOf(c.req.raw, c.get('site'));
      const sessionSite = c.get('site') === 'admin' ? 'admin' : 'app';
      const r = id ? await c.env.DB.prepare('SELECT mfa_at FROM sessions WHERE id = ? AND site = ?').bind(id, sessionSite).first<{ mfa_at: number | null }>() : null;
      if (!r?.mfa_at) throw new AppError(403, 'Confirm it is you with your authenticator app or a passkey.', 'mfa_required', me.totp_enabled_at ? 'totp' : 'passkey');
    }
  } else if (sensitive) await requireConfirmed(c as any);
  const body = (await c.req.text().catch(() => '')).slice(0, 4000);
  let status = 500;
  try { await next(); status = c.res.status; }
  finally {
    await c.env.DB.prepare('INSERT INTO admin_log (admin_id, method, path, body, status, created_at) VALUES (?, ?, ?, ?, ?, ?)').bind(me.id, c.req.method, path.slice(0, 300), body, status, now()).run()
      .catch((e) => console.error('admin log failed', String(e)));
  }
});
admin.get('/log', async (c) => {
  const pg = parsePage((k) => c.req.query(k), 50, 200);
  const [rows, tot] = await Promise.all([
    c.env.DB.prepare('SELECT l.id, l.admin_id, u.email AS admin_email, l.method, l.path, l.body, l.status, l.created_at FROM admin_log l LEFT JOIN users u ON u.id = l.admin_id ORDER BY l.id DESC LIMIT ? OFFSET ?').bind(pg.limit, pg.offset).all(),
    c.env.DB.prepare('SELECT COUNT(*) AS n FROM admin_log').first<{ n: number }>(),
  ]);
  return c.json({ log: rows.results, ...pageMeta(tot?.n || 0, pg.page, pg.per_page) });
});
// An admin picks the daily challenge of a day (src/challenges.js): a free, live game and one of its leaderboards.
// Curated collections: mark a staff pick for the home page, or take a list down.
admin.put('/collections/:slug', async (c) => {
  requireAdmin(c as any);
  const b = await c.req.json<{ staff_pick?: boolean; hidden?: boolean }>().catch(() => ({} as { staff_pick?: boolean; hidden?: boolean }));
  try { return c.json(await moderateList(c.env.DB, c.req.param('slug'), b)); }
  catch (e) { if (e instanceof CollectionError) throw new AppError((e as any).status, e.message, (e as any).code); throw e; }
});

const challengeErr = (e: unknown): never => { if (e instanceof ChallengeError) throw new AppError((e as any).status, e.message, (e as any).code); throw e; };
admin.get('/challenges', async (c) => c.json(await dailySchedule(c.env.DB)));
admin.put('/challenges/:day', async (c) => {
  const me = requireAdmin(c as any), b = await c.req.json<{ project?: string; board?: string }>().catch(() => ({} as { project?: string; board?: string }));
  return c.json(await setDaily(c.env.DB, c.req.param('day'), String(b.project || ''), String(b.board || 'default'), me.id).catch(challengeErr));
});
// a later day back to the automatic pick
admin.delete('/challenges/:day', async (c) => c.json(await clearDaily(c.env.DB, c.req.param('day')).catch(challengeErr)));


// Brings game Workers up to this build's runtime now, instead of waiting for the scheduled rollout (16 every 10 minutes).
// Run it again while `remaining` is above 0. A security fix to the runtime reaches every game this way.
admin.post('/hosting/rollout', async (c) => c.json(await rolloutRuntime(c.env, 25)));

// One page of the games bucket checked against the database (src/audit.ts). Pass the returned cursor to go on.
admin.post('/audit/files', async (c) => {
  const b = await c.req.json<{ cursor?: string; limit?: number }>().catch(() => ({} as { cursor?: string; limit?: number }));
  return c.json(await auditFiles(c.env, typeof b.cursor === 'string' && b.cursor ? b.cursor : undefined, Number(b.limit) || 500));
});

admin.get('/overview', async (c) => {
  const db = c.env.DB, since = addDays(dayOf(now()), -29), t30 = now() - 30 * 86400000;
  const [users, games, plays, sales, fees, daily, signups, salesDaily, flags, ai, runs, picks, skillSales, outboxHealth] = await Promise.all([
    db.prepare("SELECT COUNT(*) AS n, SUM(CASE WHEN creator = 1 AND (creator_plan IS NOT 'term' OR creator_until > ?2) THEN 1 ELSE 0 END) AS creators, SUM(CASE WHEN created_at >= ?1 THEN 1 ELSE 0 END) AS new30 FROM users").bind(t30, now()).first<any>(),
    db.prepare("SELECT COUNT(*) AS n, SUM(status = 'live') AS live, SUM(status = 'live' AND price_cents > 0) AS paid, SUM(status = 'draft') AS draft, SUM(status = 'offline') AS offline, SUM(status = 'removed') AS removed FROM projects").first<any>(),
    db.prepare('SELECT COALESCE(SUM(plays), 0) AS plays, COALESCE(SUM(seconds), 0) AS seconds, COALESCE(SUM(sessions), 0) AS sessions FROM game_daily WHERE day >= ?').bind(since).first<any>(),
    db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(price_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)), 0) AS gross, COALESCE(SUM(fee_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)), 0) AS fees, COALESCE(SUM(net_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)), 0) AS net, COALESCE(SUM(CASE WHEN created_at >= ?1 THEN price_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1) ELSE 0 END), 0) AS gross30, COALESCE(SUM(CASE WHEN created_at >= ?1 THEN fee_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1) ELSE 0 END), 0) AS fees30 FROM purchases WHERE status = 'paid' AND COALESCE(currency, 'gbp') = 'gbp' AND provider != 'kept'").bind(t30).first<any>(),
    db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS total, COALESCE(SUM(CASE WHEN created_at >= ? THEN amount_cents ELSE 0 END), 0) AS total30 FROM payments WHERE kind = 'creator_fee' AND status IN ('paid', 'revoked') AND provider = 'stripe' AND COALESCE(currency, 'gbp') = 'gbp'").bind(t30).first<any>(),
    db.prepare('SELECT day, SUM(sessions) AS sessions, SUM(plays) AS plays, SUM(seconds) AS seconds FROM game_daily WHERE day >= ? GROUP BY day ORDER BY day').bind(since).all(),
    db.prepare("SELECT strftime('%Y-%m-%d', created_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM users WHERE created_at >= ? GROUP BY day ORDER BY day").bind(t30).all(),
    db.prepare("SELECT strftime('%Y-%m-%d', created_at / 1000, 'unixepoch') AS day, COUNT(*) AS n, SUM(price_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)) AS gross, SUM(fee_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)) AS fees FROM purchases WHERE status = 'paid' AND COALESCE(currency, 'gbp') = 'gbp' AND provider != 'kept' AND created_at >= ? GROUP BY day ORDER BY day").bind(t30).all(),
    db.prepare("SELECT e.kind, e.detail, e.version, e.created_at, p.id, p.title, p.slug, u.email FROM events e JOIN projects p ON p.id = e.project_id JOIN users u ON u.id = p.owner_id WHERE e.kind IN ('copy_flagged', 'not_game_flagged', 'player_report', 'content_flagged', 'cover_unreviewed', 'listing_changed', 'auto_hidden') ORDER BY e.id DESC LIMIT 30").all(),
    db.prepare("SELECT purpose, SUM(calls) AS calls FROM ai_usage WHERE day >= ? AND purpose NOT LIKE 'acct:%' GROUP BY purpose").bind(since).all(),
    db.prepare('SELECT job, last_run_at, last_ok_at, last_error, last_error_at, runs FROM job_runs').all<Record<string, any>>(),
    currentPicks(db),
    // build skill sales (the Creator Store), counted apart from game sales
    db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(price_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)), 0) AS gross, COALESCE(SUM(fee_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)), 0) AS fees, COALESCE(SUM(net_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1)), 0) AS net, COALESCE(SUM(CASE WHEN created_at >= ?1 THEN price_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1) ELSE 0 END), 0) AS gross30, COALESCE(SUM(CASE WHEN created_at >= ?1 THEN fee_cents * MAX(0, price_cents - refunded_cents) / MAX(price_cents, 1) ELSE 0 END), 0) AS fees30, (SELECT COUNT(*) FROM projects WHERE status = 'live' AND open_implementation = 1) AS shared, (SELECT COUNT(*) FROM projects WHERE status = 'live' AND open_implementation = 1 AND skill_price_cents > 0) AS paid FROM skill_purchases WHERE status = 'paid' AND COALESCE(currency, 'gbp') = 'gbp'").bind(t30).first<any>(),
    db.prepare("SELECT SUM(CASE WHEN status IN ('pending', 'sending') THEN 1 ELSE 0 END) AS pending, SUM(CASE WHEN status = 'dead' THEN 1 ELSE 0 END) AS dead FROM email_outbox").first<{ pending: number | null; dead: number | null }>().catch(() => ({ pending: 0, dead: 0 })),
  ]);
  // the scheduled jobs (src/rankings.ts): each one's last run, so a stuck job shows without anyone having to watch it
  const ran = new Map(runs.results.map((r) => [r.job, r]));
  const jobs = JOBS.map((j) => { const r = ran.get(j.job); return { ...j, last_run_at: r?.last_run_at ?? null, last_ok_at: r?.last_ok_at ?? null, last_error: r && r.last_error_at && (!r.last_ok_at || r.last_error_at > r.last_ok_at) ? r.last_error : null, runs: r?.runs || 0 }; });
  return c.json({
    users, games, plays, sales, skill_sales: skillSales, creator_fees: fees, daily: daily.results, signups: signups.results, sales_daily: salesDaily.results, flags: flags.results, ai_calls_30d: ai.results,
    jobs, picks: picks.map((p) => ({ id: p.id, slug: p.slug, title: p.title, reason: p.pick })),
    health: {
      payments: stripeReady(c.env), stripe_mode: keyMode(c.env), webhook: !!c.env.STRIPE_WEBHOOK_SECRET,
      deploy: hostKind(c.env) === 'local' || (!hostingProblems(c.env).length && (hostKind(c.env) === 'shared' || !!(c.env.CF_API_TOKEN && c.env.CF_ACCOUNT_ID))),
      hosting: hostId(c.env), hosting_problems: hostingProblems(c.env), browser: !!c.env.BROWSER || !!(c.env as any).VERIFIER_URL,
      driver: c.env.DEPLOY_DRIVER, db_bytes: await dbSize(c.env),
      email_binding_ok: !!c.env.EMAIL,
      outbox_pending: Number(outboxHealth?.pending || 0),
      outbox_dead: Number(outboxHealth?.dead || 0),
    },
  });
});

// What waits for an admin (counts per queue and per tab) and the admin's own notifications (src/admin-inbox.ts). The
// console reads /admin/attention every minute for its sidebar counts and the bell.
admin.get('/attention', async (c) => {
  const me = requireAdmin(c as any);
  const [a, n] = await Promise.all([attention(c.env), alertsFor(c.env, me.id, { limit: 8, offset: 0 })]);
  return c.json({ ...a, alerts: n.alerts, unread: n.unread });
});
admin.get('/alerts', async (c) => {
  const me = requireAdmin(c as any), pg = parsePage((k) => c.req.query(k), 20, 100);
  const r = await alertsFor(c.env, me.id, { limit: pg.limit, offset: pg.offset, unread: c.req.query('unread') === '1' });
  return c.json({ alerts: r.alerts, unread: r.unread, ...pageMeta(r.total, pg.page, pg.per_page) });
});
admin.post('/alerts/read', async (c) => {
  const me = requireAdmin(c as any), b = await c.req.json<{ ids?: unknown; all?: boolean }>().catch(() => ({} as { ids?: unknown; all?: boolean }));
  // all: every alert; otherwise the ids given (none: nothing changes)
  await markRead(c.env, me.id, b.all ? null : (Array.isArray(b.ids) ? b.ids : []).map(String));
  return c.json({ ok: true });
});

// Ad conversion measurement (src/ads.ts): what is set up, results per campaign, and a made-up test event.
admin.get('/ads', async (c) => c.json(await adsReport(c.env)));
admin.post('/ads/test', async (c) => {
  const b = await c.req.json<{ test_id?: unknown }>().catch(() => ({} as { test_id?: unknown })), id = String(b.test_id ?? '').trim();
  if (!/^[\w.:-]{1,100}$/.test(id)) throw bad('Enter the test ID from the Event Testing page.');
  return c.json(await sendTestEvent(c.env, id));
});

admin.post('/outbox/retry', async (c) => {
  const b = await c.req.json<{ ids?: unknown; drain?: boolean }>().catch(() => ({} as { ids?: unknown; drain?: boolean }));
  const t = now();
  const ids = Array.isArray(b.ids) ? b.ids.map((x) => String(x || '')).filter(Boolean).slice(0, 100) : [];
  const res = ids.length
    ? await c.env.DB.prepare(`UPDATE email_outbox SET status = 'pending', attempts = 0, next_at = ?, error = NULL WHERE status = 'dead' AND id IN (${ids.map(() => '?').join(',')})`).bind(t, ...ids).run()
    : await c.env.DB.prepare("UPDATE email_outbox SET status = 'pending', attempts = 0, next_at = ?, error = NULL WHERE status = 'dead'").bind(t).run();
  const drained = b.drain !== false && (devMailOn(c.env) || !!c.env.EMAIL) ? await drainOutbox(c.env) : null;
  return c.json({ ok: true, retried: res.meta.changes, ...(drained ? { drained } : {}) });
});

// Going live with Stripe (src/stripe-sandbox.ts): what a sandbox left behind, previewed, then cleared once. Both need the
// live key, which is what tells sandbox rows from live ones.
// Stripe health: what the key may read, the webhook endpoints and event destinations, recent events still undelivered.
admin.get('/stripe/health', async (c) => c.json(await stripeHealth(c.env)));
admin.get('/stripe-sandbox', async (c) => c.json(await sandboxSummary(c.env)));
admin.post('/stripe-sandbox/clear', async (c) => {
  const b = await c.req.json<{ licenses?: boolean }>().catch(() => ({} as { licenses?: boolean }));
  const cleared = await clearSandbox(c.env, { licenses: b.licenses !== false });
  return c.json({ cleared, left: await sandboxSummary(c.env) });
});

// levels players reported (src/levels.js), for a look: show one again or delete it from its game page
admin.get('/levels/reported', async (c) => c.json({ levels: await reportedLevels(c.env.DB) }));
// clips players reported (src/clips.js): three reports hide one until an admin keeps it hidden, shows it again or deletes it
admin.get('/clips/reported', async (c) => c.json({ clips: await reportedClips(c.env.DB) }));
admin.get('/flags', async (c) => {
  const pg = parsePage((k) => c.req.query(k), 20, 100);
  const where = "e.kind IN ('copy_flagged', 'not_game_flagged', 'player_report', 'content_flagged', 'cover_unreviewed', 'listing_changed', 'auto_hidden')";
  const [rows, tot] = await Promise.all([
    c.env.DB.prepare(`SELECT e.id, e.kind, e.detail, e.version, e.created_at, p.id AS project_id, p.title, p.slug, u.email
      FROM events e JOIN projects p ON p.id = e.project_id JOIN users u ON u.id = p.owner_id
      WHERE ${where} ORDER BY e.id DESC LIMIT ?1 OFFSET ?2`).bind(pg.limit, pg.offset).all(),
    c.env.DB.prepare(`SELECT COUNT(*) AS n FROM events e JOIN projects p ON p.id = e.project_id JOIN users u ON u.id = p.owner_id WHERE ${where}`).first<{ n: number }>(),
  ]);
  return c.json({ flags: rows.results, ...pageMeta(tot?.n || 0, pg.page, pg.per_page) });
});

// ai_tasks: every AI use with its default chain, so Settings can show what the ai_models setting changes (src/ai-models.ts)
admin.get('/settings', async (c) => c.json({
  defs: SETTING_DEFS, values: await getSettings(c.env, true),
  ai_tasks: Object.entries(AI_TASKS).map(([id, t]) => ({ id, kind: t.kind, about: t.about, about_zh: t.about_zh, why: t.why, why_zh: t.why_zh, default_models: t.models })),
  ai_prices: PRICES, ai_max_chain: MAX_CHAIN,
}));
admin.put('/settings', async (c) => {
  const patch = await c.req.json<Record<string, unknown>>(), before = await getSettings(c.env, true);
  const values = await putSettings(c.env, patch);
  // a newly scheduled commission change is announced to creators by email (and shown in their console)
  if (values.commission_change_on && values.commission_change_on !== before.commission_change_on) {
    const sent = commissionChangeMail(c.env, c.get('sites')?.creator).catch((e) => { console.error('commission notice failed', e); return 0; });
    try { c.executionCtx.waitUntil(sent); } catch { await sent; }
  }
  return c.json({ values });
});

// The Admin UI requests a shorter page. Keep the existing default for API callers.
const ADMIN_PAGE = 50;

admin.get('/users', async (c) => {
  const q = (c.req.query('q') || '').trim(), like = '%' + q.replace(/[\\%_]/g, '\\$&') + '%';
  const pg = parsePage((k) => c.req.query(k), ADMIN_PAGE, ADMIN_PAGE);
  const rows = await c.env.DB.prepare(
    `SELECT u.id, u.email, u.name, u.role, u.status, u.creator, u.creator_plan, u.creator_until, u.created_at, u.last_seen_at, (u.totp_enabled_at IS NOT NULL) AS two_factor,
       (SELECT COUNT(*) FROM projects p WHERE p.owner_id = u.id AND p.status != 'removed') AS projects,
       (SELECT COUNT(*) FROM projects p WHERE p.owner_id = u.id AND p.status = 'live') AS live,
       (SELECT COUNT(*) FROM purchases x WHERE x.user_id = u.id AND x.status = 'paid') AS bought,
       (SELECT COALESCE(SUM(seconds), 0) FROM plays y WHERE y.user_id = u.id AND y.kind = 'player') AS played
     FROM users u WHERE ?1 = '' OR u.email LIKE ?2 ESCAPE '\\' OR u.name LIKE ?2 ESCAPE '\\' ORDER BY u.created_at DESC, u.id DESC LIMIT ?3 OFFSET ?4`).bind(q, like, pg.limit, pg.offset).all();
  const total = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM users u WHERE ?1 = '' OR u.email LIKE ?2 ESCAPE '\\' OR u.name LIKE ?2 ESCAPE '\\'").bind(q, like).first<{ n: number }>();
  return c.json({ users: rows.results, total: total?.n || 0, per_page: pg.per_page });
});

admin.patch('/users/:id', async (c) => {
  const me = requireAdmin(c as any), id = c.req.param('id'), b = await c.req.json<Record<string, any>>().catch(() => ({} as Record<string, any>));
  const u = await c.env.DB.prepare('SELECT id, role, status FROM users WHERE id = ?').bind(id).first<{ id: string; role: string; status: string }>();
  if (!u) throw notFound();
  if (u.status === 'deleted') throw bad('This account was deleted by its owner.');
  // license: "lifetime" or "term" grants that kind (free, on record as an admin grant); "none" takes every grant back.
  // creator true / false are the older form of the same thing (true grants lifetime).
  const lic = b.license ?? (b.creator === true ? 'lifetime' : b.creator === false ? 'none' : undefined);
  if (lic !== undefined) {
    if (lic === 'none') { await revokeLicense(c.env, id); }   // work on projects they were invited to goes on
    else if (isPlan(lic)) { await revokeLicense(c.env, id); await grantLicense(c.env, await getSettings(c.env), id, lic, 'admin', 'grant:' + id + ':' + rid(6), 0, true); }
    else throw bad('license must be "term", "lifetime" or "none".');
  }
  if (b.status === 'active' || b.status === 'suspended') {
    if (id === me.id) throw bad('You cannot suspend yourself.');
    await c.env.DB.prepare('UPDATE users SET status = ? WHERE id = ?').bind(b.status, id).run();
    // A suspension also takes the creator's games off the store (audit H6): unlisted and not for sale, still playable by
    // the players who own them. Lifting it brings back only the games the suspension hid, and a game hidden before it
    // for another reason goes back to that (review 2026-12-20 F5).
    if (b.status === 'suspended') await c.env.DB.batch([
      ...suspendedRatingsStmts(c.env.DB, id, true),
      c.env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(id),
      hideOwnerGamesStmt(c.env.DB, id, 'owner_suspended', now(), ['reports', 'admin']),
    ]);
    else await c.env.DB.batch([
      ...suspendedRatingsStmts(c.env.DB, id, false),
      unhideOwnerGamesStmt(c.env.DB, id, 'owner_suspended'),
    ]);
    // a suspended account's workbench grants stop now (src/norulo.ts)
    if (b.status === 'suspended') await stopWorkbench(c.env, id).catch(() => {});
  }
  // For someone who lost both their authenticator and their recovery codes: after checking it is really them, an admin
  // turns two-factor off and they sign in with an email code alone (and can turn it on again from their account).
  if (b.two_factor === false) {
    await disableTwoFactor(c.env, id);
    await recordSecurity(c.env, id, 'two_factor_off').catch(() => 0);
    console.log(JSON.stringify({ event: 'two_factor_reset', user: id, by: me.id }));
  }
  if (b.role === 'admin' || b.role === 'user') {
    if (id === me.id) throw bad('You cannot change your own role.');
    await c.env.DB.prepare('UPDATE users SET role = ? WHERE id = ?').bind(b.role, id).run();
    if (b.role === 'user') {
      await c.env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(id).run();
    }
  }
  return c.json({ ok: true });
});

admin.get('/games', async (c) => {
  const q = (c.req.query('q') || '').trim(), like = '%' + q.replace(/[\\%_]/g, '\\$&') + '%', since = addDays(dayOf(now()), -6);
  const pg = parsePage((k) => c.req.query(k), ADMIN_PAGE, ADMIN_PAGE);
  const rows = await c.env.DB.prepare(
    `SELECT p.id, p.slug, p.title, p.status, p.shelf, p.hidden_at, p.hidden_reason, p.featured, p.price_cents, p.sales, p.plays, p.seconds, p.rating_sum, p.rating_count, p.live_version, p.preview_version, p.created_at, p.published_at, p.removed_reason, p.cover_key, p.storage_bytes, p.takedown_category, p.takedown_finding, p.takedown_finding_ref,
       (SELECT COALESCE(SUM(size), 0) FROM files f WHERE f.project_id = p.id) AS used_bytes,
       u.name AS author, u.email AS author_email,
       (SELECT COALESCE(SUM(plays), 0) FROM game_daily d WHERE d.project_id = p.id AND d.day >= ?3) AS plays7,
       (SELECT COALESCE(SUM(net_cents), 0) FROM purchases x WHERE x.project_id = p.id AND x.status = 'paid' AND COALESCE(x.currency, 'gbp') = 'gbp') AS net,
       (SELECT COALESCE(SUM(fee_cents), 0) FROM purchases x WHERE x.project_id = p.id AND x.status = 'paid' AND COALESCE(x.currency, 'gbp') = 'gbp') AS fees,
       (SELECT COALESCE(SUM(count), 0) FROM client_errors e WHERE e.project_id = p.id AND e.env = 'live') AS errors
     FROM projects p JOIN users u ON u.id = p.owner_id WHERE ?1 = '' OR p.title LIKE ?2 ESCAPE '\\' OR p.slug LIKE ?2 ESCAPE '\\' OR u.email LIKE ?2 ESCAPE '\\'
     ORDER BY (p.status = 'live') DESC, p.plays DESC, p.updated_at DESC, p.id DESC LIMIT ?4 OFFSET ?5`).bind(q, like, since, pg.limit, pg.offset).all<any>();
  const total = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM projects p JOIN users u ON u.id = p.owner_id WHERE ?1 = '' OR p.title LIKE ?2 ESCAPE '\\' OR p.slug LIKE ?2 ESCAPE '\\' OR u.email LIKE ?2 ESCAPE '\\'").bind(q, like).first<{ n: number }>();
  return c.json({ total: total?.n || 0, per_page: pg.per_page, games: rows.results.map((g) => ({ ...g, cover: g.cover_key ? `${c.get('origin')}/api/media/${g.cover_key}` : null })) });
});

admin.patch('/games/:id', async (c) => {
  const p = await getProject(c.env, c.req.param('id')), b = await c.req.json<Record<string, any>>().catch(() => ({} as Record<string, any>));
  if (!p) throw notFound();
  if (typeof b.featured === 'boolean') await c.env.DB.prepare('UPDATE projects SET featured = ? WHERE id = ?').bind(b.featured ? 1 : 0, p.id).run();
  // the New shelf (src/store-quality.ts): an admin can move a game to the main store at once, or back to the New shelf
  if (b.shelf === 'main' || b.shelf === 'new') {
    await c.env.DB.prepare('UPDATE projects SET shelf = ?, shelf_at = ? WHERE id = ?').bind(b.shelf, b.shelf === 'main' ? now() : null, p.id).run();
    await logEvent(c.env, p.id, 'shelf', b.shelf === 'main' ? 'Moved to the main store by a platform admin.' : 'Moved back to the New shelf by a platform admin.', null, 'admin');
    if (b.shelf === 'main') await closeShelfRequestsStmt(c.env, p.id).run();
  }
  if (b.action === 'offline' && p.status === 'live') await takeOffline(c.env, p, 'admin');
  // A takedown for a violation, by its category (owner decisions 2026-12-13, src/takedown.ts VIOLATIONS)
  if (b.action === 'takedown') {
    const why = String(b.reason || '').trim().slice(0, 300), cat = b.category;
    if (!isCategory(cat)) throw bad('Choose what was wrong: one of the violation categories.');
    if (!why) throw bad('Give the reason shown to its creator.');
    if (VIOLATIONS[cat].severity !== 'serious' && p.status !== 'live' && p.status !== 'offline') throw bad('Only a live or offline game can be taken down for a fixable problem.');
    return c.json({ ok: true, ...(await takedownGame(c.env, p, cat, why, 'admin', (o, g, r) => holdGameEarnings(c.env, o, g, r))) });
  }
  if (b.action === 'remove') {
    // A removed game cannot be played, so its buyers are refunded (audit H6): every paid purchase that is not a gift, by
    // the scheduled job a few at a time, each buyer emailed as with any admin refund. Gate on actual paid purchase
    // history rather than current price_cents so lowering a paid game to free before removal never skips refunds.
    // refund_buyers false keeps the sales (a game removed at its creator's request after a long life, say).
    const hasPaidPurchase = p.price_cents > 0 || !!(await c.env.DB.prepare(
      "SELECT 1 FROM purchases WHERE project_id = ? AND status = 'paid' AND price_cents > 0 LIMIT 1",
    ).bind(p.id).first());
    const refund = b.refund_buyers !== false && hasPaidPurchase ? 1 : 0;
    await markRemoved(c.env, p.id, String(b.reason || 'Removed by the platform').slice(0, 300), refund);
    await undeployGame(c.env, p.id, 'live'); await undeployGame(c.env, p.id, 'preview');
    await logEvent(c.env, p.id, 'removed', String(b.reason || ''), null, 'admin');
  }
  // storage: a number of MB for this game, or null for the platform default
  if (b.storage_mb !== undefined) await setGameStorage(c.env, p, b.storage_mb === null || b.storage_mb === '' ? null : Math.round(Number(b.storage_mb) * MB), 'admin');
  if (b.action === 'restore') {
    // "The risk finding was wrong" (owner decision, sanchai 2026-12-21): the finding behind the takedown is withdrawn and
    // the takedown undone, so the held earnings are released in full with no penalty part (src/takedown.ts
    // withdrawWrongFinding). A normal restore releases them less the penalty part, held for its 30-day appeal window.
    const wrong = b.finding_wrong === true, me = requireAdmin(c as any);
    const down = (await c.env.DB.prepare('SELECT takedown_category, takedown_finding_ref FROM projects WHERE id = ?').bind(p.id).first<{ takedown_category: string | null; takedown_finding_ref: string | null }>()) ?? { takedown_category: null, takedown_finding_ref: null };
    const ref = down.takedown_finding_ref, note = String(b.reason || '').trim();
    if (wrong && !ref) throw bad('This game was not taken down after a risk finding.');
    if (wrong && note.length < 3) throw bad('Write a note: why this decision (it goes in the case record).');
    // a state a restore does nothing for says so (review 2026-12-22: it answered ok and changed nothing)
    if (p.status !== 'removed' && !wrong) {
      if (p.status !== 'offline' || !down.takedown_category) throw new AppError(409, 'This game is not removed or taken down, so there is nothing to restore.', 'conflict');
      if (ref) throw new AppError(409, 'The risk finding stands, so this game comes back when its creator publishes a fixed, newer version. If the finding was wrong, restore it as wrong.', 'conflict');
    }
    if (wrong) {
      const { game, ...out } = await withdrawWrongFinding(c.env, me.id, p.owner_id, ref!, `game restored: ${note}`, now(), false);
      await logRisk(c.env, p.owner_id, me.id, 'withdraw_finding', { note, ...out, undone: game, finding_ref: ref, game: p.id });
      await evaluateCreator(c.env, await getSettings(c.env), p.owner_id, 'admin withdraw_finding');
    } else if (!ref) await undoTakedown(c.env, p.id);   // a direct takedown the admin takes back
    // a game removed for another reason, or restored although its risk finding stands
    if (p.status === 'removed') {
      await c.env.DB.prepare("UPDATE projects SET status = ?, removed_reason = NULL, deleted_at = NULL, removal_refunds = 0, removal_refund_since = NULL, owners_only = 0 WHERE id = ? AND status = 'removed'").bind(p.live_version ? 'offline' : 'draft', p.id).run();
      // a restore withdraws a violation takedown too: its window and its holds on the game's earnings go with it (review
      // 2026-12-19 B1: they stayed, and every earlier sale was frozen for good)
      await liftTakedown(c.env, p.id);
    }
    // lifting a removal undoes a platform decision: it stays on record with who did it (review 2026-12-20)
    await logEvent(c.env, p.id, 'restored', `${p.status === 'removed' ? 'Removal' : 'Takedown'} lifted by a platform admin${wrong ? ' (the risk finding was wrong)' : ''}${b.reason ? `: ${String(b.reason).slice(0, 280)}` : ''}${p.removed_reason ? ` (was removed: ${p.removed_reason})` : ''}`.slice(0, 300), null, 'admin:' + me.id);
  }
  return c.json({ ok: true });
});

// The release gate (src/release-gate.ts): every platform requirement for one version, with the waivers on it. An admin
// can waive a waivable rule for that version (with a reason, for a few days) and publish it; every rule is checked again
// right before it goes live, and the waiver is logged with the release.
admin.get('/release-rules', (c) => c.json({ ruleset: RULESET, rules: RULES }));

admin.get('/games/:id/release', async (c) => {
  const p = await getProject(c.env, c.req.param('id'));
  if (!p) throw notFound();
  const want = Number(c.req.query('version') || 0);
  const vrow = want > 0 ? await getVersion(c.env, p.id, want) : await c.env.DB.prepare('SELECT * FROM versions WHERE project_id = ? ORDER BY n DESC LIMIT 1').bind(p.id).first<any>();
  if (!vrow) return c.json({ ruleset: RULESET, version: null, requirements: null, waivers: [], versions: [] });
  // [ARCH-P2-6] Strictly read-only GET: compute requirements without mutating version gate or manifest state
  const g = await releaseGate(c.env, p, vrow, { mode: 'publish', readOnly: true } as Parameters<typeof releaseGate>[3] & { readOnly?: boolean });
  const [waivers, versions] = await Promise.all([
    c.env.DB.prepare('SELECT w.*, u.email AS admin_email FROM release_waivers w LEFT JOIN users u ON u.id = w.created_by WHERE w.project_id = ? ORDER BY w.created_at DESC LIMIT 200').bind(p.id).all(),
    c.env.DB.prepare('SELECT n, status, published_at, created_at FROM versions WHERE project_id = ? ORDER BY n DESC LIMIT 100').bind(p.id).all(),
  ]);
  return c.json({ ruleset: RULESET, game: { id: p.id, title: p.title, status: p.status, live_version: p.live_version }, version: vrow.n, requirements: gateView(g), waivable: RULES.filter((r) => r.waivable).map((r) => r.id), waivers: waivers.results, versions: versions.results });
});

admin.post('/games/:id/release/:n/check', async (c) => {
  const p = await getProject(c.env, c.req.param('id')), n = Number(c.req.param('n'));
  if (!p) throw notFound();
  const v = await getVersion(c.env, p.id, n);
  if (!v) throw notFound(`Version ${n} does not exist.`);
  const g = await releaseGate(c.env, p, v, { mode: 'publish', readOnly: false } as Parameters<typeof releaseGate>[3] & { readOnly?: boolean });
  await recordGate(c.env, g);
  return c.json({ ok: g.ok, requirements: gateView(g) });
});

admin.post('/games/:id/release/:n/waivers', async (c) => {
  const me = requireAdmin(c as any), p = await getProject(c.env, c.req.param('id')), b = await c.req.json<{ rule?: string; reason?: string; days?: number }>().catch(() => ({} as any));
  if (!p) throw notFound();
  return c.json({ ok: true, waiver: await waive(c.env, me, p, Number(c.req.param('n')), String(b.rule || ''), b.reason, b.days) });
});

admin.delete('/games/:id/release/:n/waivers/:rule', async (c) => {
  const me = requireAdmin(c as any), p = await getProject(c.env, c.req.param('id'));
  if (!p) throw notFound();
  if (!(await unwaive(c.env, me, p, Number(c.req.param('n')), c.req.param('rule')))) throw notFound('No active waiver for that rule.');
  return c.json({ ok: true });
});

// Publishes a version for its creator. The pipeline still checks every requirement (waivers included) before it goes live.
admin.post('/games/:id/release/:n/publish', async (c) => {
  const me = requireAdmin(c as any), p = await getProject(c.env, c.req.param('id')), n = Number(c.req.param('n'));
  if (!p) throw notFound();
  const v = await getVersion(c.env, p.id, n);
  if (!v) throw notFound(`Version ${n} does not exist.`);
  const g = await releaseGate(c.env, p, v, { mode: 'publish' });
  await recordGate(c.env, g);
  if (!g.ok) return c.json({ ok: false, requirements: gateView(g) }, 409);
  await logEvent(c.env, p.id, 'publish_requested', 'Published by an admin', n, 'admin:' + me.id);
  // a release made now replaces a creator's request still waiting for a review on another version (moderation review 2026-12-21)
  await c.env.DB.prepare('UPDATE versions SET publish_requested_at = NULL, publish_requested_by = NULL WHERE project_id = ? AND publish_requested_at IS NOT NULL').bind(p.id).run();
  await enqueue(c.env, { kind: 'publish', pid: p.id, n, origin: c.get('origin'), actor: 'admin:' + me.id, mode: 'publish' });
  return c.json({ ok: true, requirements: gateView(g) });
});

// Creators' requests for more storage: pending first, then the latest decisions.
admin.get('/storage-requests', async (c) => {
  const pg = parsePage((k) => c.req.query(k), 20, 100), since = now() - 30 * 86400000;
  const where = "r.status = 'pending' OR r.decided_at > ?1";
  const [rows, tot, s] = await Promise.all([
    c.env.DB.prepare(
      `SELECT r.*, p.title, p.slug, p.status AS game_status, p.storage_bytes, u.name AS author, u.email AS author_email,
         (SELECT COALESCE(SUM(size), 0) FROM files f WHERE f.project_id = r.project_id) AS used_now
       FROM storage_requests r JOIN projects p ON p.id = r.project_id JOIN users u ON u.id = r.user_id
       WHERE ${where} ORDER BY (r.status = 'pending') DESC, r.created_at DESC LIMIT ?2 OFFSET ?3`).bind(since, pg.limit, pg.offset).all(),
    c.env.DB.prepare(`SELECT COUNT(*) AS n, SUM(CASE WHEN r.status = 'pending' THEN 1 ELSE 0 END) AS waiting FROM storage_requests r JOIN projects p ON p.id = r.project_id JOIN users u ON u.id = r.user_id WHERE ${where}`).bind(since).first<{ n: number; waiting: number | null }>(),
    getSettings(c.env),
  ]);
  return c.json({ requests: rows.results, default_bytes: s.bundle_max_bytes, waiting: tot?.waiting || 0, ...pageMeta(tot?.n || 0, pg.page, pg.per_page) });
});

admin.post('/storage-requests/:id', async (c) => {
  const me = requireAdmin(c as any), b = await c.req.json<{ action?: string; megabytes?: number | string; note?: string }>().catch(() => ({} as any));
  if (b.action !== 'approve' && b.action !== 'deny') throw bad('action must be "approve" or "deny".');
  await decideRequest(c.env, me, c.req.param('id'), b.action === 'approve', b.megabytes, b.note);
  return c.json({ ok: true });
});

// Creators' requests to move a game from the New shelf to the main store (src/shelf-requests.ts): waiting first, then
// the last 30 days' decisions, each with what the platform measured for the game.
admin.get('/shelf-requests', async (c) => {
  const pg = parsePage((k) => c.req.query(k), 20, 100), since = now() - 30 * 86400000;
  const where = "r.status = 'pending' OR r.decided_at > ?1";
  const [rows, tot] = await Promise.all([
    c.env.DB.prepare(
      `SELECT r.id, r.project_id, r.note, r.status, r.answer, r.decided_at, r.created_at, p.title, p.slug, p.status AS game_status, p.shelf,
         p.eng_players, p.eng_avg_s, p.eng_quit, p.rating_count, p.rating_sum, u.name AS author, u.email AS author_email
       FROM shelf_requests r JOIN projects p ON p.id = r.project_id JOIN users u ON u.id = r.user_id
       WHERE ${where} ORDER BY (r.status = 'pending') DESC, r.created_at DESC LIMIT ?2 OFFSET ?3`).bind(since, pg.limit, pg.offset).all(),
    c.env.DB.prepare(`SELECT COUNT(*) AS n, SUM(CASE WHEN r.status = 'pending' THEN 1 ELSE 0 END) AS waiting FROM shelf_requests r WHERE ${where}`).bind(since).first<{ n: number; waiting: number | null }>(),
  ]);
  return c.json({ requests: rows.results, waiting: tot?.waiting || 0, ...pageMeta(tot?.n || 0, pg.page, pg.per_page) });
});
admin.post('/shelf-requests/:id', async (c) => {
  const me = requireAdmin(c as any), b = await c.req.json<{ action?: string; answer?: string }>().catch(() => ({} as { action?: string; answer?: string }));
  if (b.action !== 'approve' && b.action !== 'decline') throw bad('action must be "approve" or "decline".');
  await decideShelf(c.env, me, c.req.param('id'), b.action === 'approve', b.answer);
  return c.json({ ok: true });
});

// Versions a person checks before they go live: the verification browser could not run them (WebGPU, or no browser), the
// verification found no game in them, or the originality judge could not finish on one like another creator's game. The
// originality review has its own columns (migrations/0159_review_reasons.sql); one decision answers every review the
// version waits for, and an approval publishes it only when the creator asked for that (moderation review 2026-12-21).
admin.get('/reviews', async (c) => {
  const pg = parsePage((k) => c.req.query(k), 20, 100), since = now() - 30 * 86400000;
  const where = "v.review = 'pending' OR v.orig_review = 'pending' OR v.reviewed_at > ?1 OR v.orig_reviewed_at > ?1";
  const waitingNow = "(v.review = 'pending' OR v.orig_review = 'pending')";
  const [rows, tot] = await Promise.all([
    c.env.DB.prepare(
      `SELECT v.project_id, v.n, v.note, v.review, v.review_note, v.reviewed_at, v.orig_review, v.orig_review_note, v.orig_reviewed_at, v.orig_review_target, v.publish_requested_at,
         v.created_at, v.screenshot_key, v.report, p.title, p.slug, p.status AS game_status, u.name AS author, u.email AS author_email, t.title AS similar_title, t.slug AS similar_slug
       FROM versions v JOIN projects p ON p.id = v.project_id JOIN users u ON u.id = p.owner_id LEFT JOIN projects t ON t.id = v.orig_review_target
       WHERE ${where} ORDER BY ${waitingNow} DESC, v.created_at DESC LIMIT ?2 OFFSET ?3`).bind(since, pg.limit, pg.offset).all<any>(),
    c.env.DB.prepare(`SELECT COUNT(*) AS n, SUM(CASE WHEN ${waitingNow} THEN 1 ELSE 0 END) AS waiting FROM versions v JOIN projects p ON p.id = v.project_id JOIN users u ON u.id = p.owner_id WHERE ${where}`).bind(since).first<{ n: number; waiting: number | null }>(),
  ]);
  const origin = c.get('origin');
  return c.json({
    reviews: rows.results.map(({ report, screenshot_key, orig_review, orig_review_note, orig_reviewed_at, orig_review_target: _t, publish_requested_at, similar_title, similar_slug, ...r }) => {
      const rep = JSON.parse(report || '{}');
      const pending = r.review === 'pending' || orig_review === 'pending';
      const kind = gameKindReview({ report }) ? 'not_game' : contentReviewWhy({ report }) ? 'content' : rep.gpuLimited ? 'webgpu' : rep.browser === 'unavailable' ? 'no_browser' : 'other';
      // every reason this version was (or is) reviewed for, the ones still waiting first
      const why = [...(orig_review ? [{ w: 'originality', p: orig_review === 'pending' }] : []), ...(r.review || !orig_review ? [{ w: kind, p: r.review === 'pending' }] : [])]
        .sort((x, y) => Number(y.p) - Number(x.p)).map((x) => x.w);
      return {
        ...r,
        // one status for the row: waiting while any review waits, otherwise the latest decision
        review: pending ? 'pending' : (orig_reviewed_at || 0) > (r.reviewed_at || 0) ? orig_review : r.review,
        review_note: orig_review === 'pending' || (orig_reviewed_at || 0) > (r.reviewed_at || 0) ? orig_review_note : r.review_note,
        screenshot: screenshot_key ? `${origin}/api/media/${screenshot_key}` : null,
        why: why[0] || 'other', reasons: why, game_kind: gameKindReview({ report }), content_why: contentReviewWhy({ report }),
        ...(orig_review ? { similar: similar_slug ? { title: similar_title, slug: similar_slug } : null } : {}),
        publish_requested: !!publish_requested_at,
        summary: rep.summary || '', findings: confirmedFindings(rep),
      };
    }),
    waiting: tot?.waiting || 0,
    ...pageMeta(tot?.n || 0, pg.page, pg.per_page),
  });
});

admin.post('/reviews/:pid/:n', async (c) => {
  const me = requireAdmin(c as any), b = await c.req.json<{ action?: string; note?: string }>().catch(() => ({} as any));
  if (b.action !== 'approve' && b.action !== 'deny') throw bad('action must be "approve" or "deny".');
  const pid = c.req.param('pid'), n = Number(c.req.param('n')), note = String(b.note || '').slice(0, 500) || null;
  if (b.action === 'approve') {
    // a review covers what the verification browser could not run, never what it found wrong (review 2026-12-20 H1)
    const ver = await c.env.DB.prepare('SELECT report FROM versions WHERE project_id = ? AND n = ?').bind(pid, n).first<{ report: string | null }>();
    const findings = confirmedFindings(parseJson(ver?.report ?? null, {}));
    if (findings.length) throw new AppError(409, `This version cannot be approved: ${findings.map((f) => `${f.label}${f.detail ? ` (${f.detail})` : ''}`).join('; ')}. Deny it; the creator fixes it and deploys a new version. If the finding is wrong, record why in the denial note so the new version's review can refer to it.`, 'findings_stand');
  }
  const decision = b.action === 'approve' ? 'approved' : 'denied', t = now();
  // every review the version waits for, in one write that only lands while one still waits
  const r = await c.env.DB.prepare(
    `UPDATE versions SET
       review = CASE WHEN review = 'pending' THEN ?1 ELSE review END, review_note = CASE WHEN review = 'pending' THEN ?2 ELSE review_note END,
       reviewed_at = CASE WHEN review = 'pending' THEN ?3 ELSE reviewed_at END, reviewed_by = CASE WHEN review = 'pending' THEN ?4 ELSE reviewed_by END,
       orig_review = CASE WHEN orig_review = 'pending' THEN ?1 ELSE orig_review END, orig_review_note = CASE WHEN orig_review = 'pending' THEN COALESCE(?2, orig_review_note) ELSE orig_review_note END,
       orig_reviewed_at = CASE WHEN orig_review = 'pending' THEN ?3 ELSE orig_reviewed_at END, orig_reviewed_by = CASE WHEN orig_review = 'pending' THEN ?4 ELSE orig_reviewed_by END
     WHERE project_id = ?5 AND n = ?6 AND (review = 'pending' OR orig_review = 'pending')`)
    .bind(decision, note, t, me.id, pid, n).run();
  if (!r.meta.changes) throw notFound('No pending review for that version.');
  await logEvent(c.env, pid, b.action === 'approve' ? 'review_approved' : 'review_denied', note || '', n, 'admin:' + me.id);
  // The creator's request to publish is used up by this decision, whichever it is. Only the one decision that takes it
  // publishes, and only when the creator asked: a preview or a dry run that made a version wait never publishes it.
  const req = await c.env.DB.prepare('UPDATE versions SET publish_requested_at = NULL, publish_requested_by = NULL WHERE project_id = ? AND n = ? AND publish_requested_at IS NOT NULL').bind(pid, n).run();
  const still = await c.env.DB.prepare("SELECT 1 AS w FROM versions WHERE project_id = ? AND n = ? AND (review = 'pending' OR orig_review = 'pending')").bind(pid, n).first();
  const publish = b.action === 'approve' && !!req.meta.changes && !still;
  if (publish) await enqueue(c.env, { kind: 'publish', pid, n, origin: c.get('origin'), actor: 'admin:' + me.id, mode: 'publish' });
  return c.json({ ok: true, published: publish });
});

admin.get('/money', async (c) => {
  const db = c.env.DB;
  const [purchases, payments, skillPurchases] = await Promise.all([
    db.prepare("SELECT x.id, 'game' AS item, x.gifted_by, x.price_cents, x.fee_cents, x.net_cents, x.status, x.provider, x.created_at, p.title, p.slug, b.email AS buyer, o.email AS creator FROM purchases x JOIN projects p ON p.id = x.project_id JOIN users b ON b.id = x.user_id JOIN users o ON o.id = x.owner_id ORDER BY x.created_at DESC LIMIT 200").all(),
    db.prepare('SELECT y.id, y.amount_cents, y.currency, y.provider, y.status, y.created_at, u.email FROM payments y CROSS JOIN users u ON u.id = y.user_id ORDER BY y.created_at DESC LIMIT 200').all(),
    db.prepare("SELECT x.id, 'skill' AS item, x.price_cents, x.fee_cents, x.net_cents, x.status, x.provider, x.created_at, p.title, p.slug, b.email AS buyer, o.email AS creator FROM skill_purchases x JOIN projects p ON p.id = x.project_id JOIN users b ON b.id = x.user_id JOIN users o ON o.id = x.owner_id ORDER BY x.created_at DESC LIMIT 200").all(),
  ]);
  return c.json({ purchases: [...purchases.results, ...skillPurchases.results].sort((a: any, b: any) => b.created_at - a.created_at).slice(0, 200), payments: payments.results, refunds: await adminRefundRequests(c.env) });
});

// Creator payouts (payments v7.3, src/payouts.ts): requested payouts to send through Wise, and payout details to check.
admin.get('/payouts', async (c) => c.json(await adminPayouts(c.env)));
// Withdrawals run automatically (src/payouts.ts runPayouts). Admins see the ones that need a look, record phase 2 review
// outcomes, set up sandbox test creators (refused on a live deployment), and can run the job or confirm a receipt.
// Wise webhook subscriptions for this profile (src/wise.ts wiseWebhookSetup): GET shows them, POST adds the missing ones,
// all to this deployment's public /api/wise/webhook (PUBLIC_ORIGIN, never the admin subdomain the request came from).
const wiseHookUrl = (c: { env: Env; req: { url: string } }) => `${String(c.env.PUBLIC_ORIGIN || new URL(c.req.url).origin).replace(/\/$/, '')}/api/wise/webhook`;
admin.get('/payouts/wise-webhooks', async (c) => c.json(await wiseWebhookSetup(c.env, wiseHookUrl(c), false)));
admin.post('/payouts/wise-webhooks', async (c) => c.json(await wiseWebhookSetup(c.env, wiseHookUrl(c), true)));
admin.post('/payouts/run', async (c) => c.json({ ok: true, result: await runPayouts(c.env, await getSettings(c.env)) }));
admin.post('/payouts/:id/received', async (c) => { await confirmReceipt(c.env, null, c.req.param('id')); return c.json({ ok: true }); });
// Both take the payee the admin was looking at (legal name, country, tax form): a decision or a tax form record is
// written only while the creator's payout details still name that payee (review 2026-12-19 A3)
admin.post('/payouts/profiles/:user/review', async (c) => {
  const me = requireAdmin(c as any), b = await c.req.json<{ identity?: string; tax?: string; note?: string; payee?: unknown }>().catch(() => ({} as Record<string, string>));
  const seen = seenPayee((b as { payee?: unknown }).payee);
  if (!seen) throw new AppError(409, "Reload this creator's payout details and review them again.", 'payee_changed');
  await reviewProfile(c.env, me.id, c.req.param('user'), {
    ...(b.identity !== undefined ? { identity: b.identity as 'approved' | 'rejected' | 'pending' } : {}),
    tax: b.tax as 'approved' | 'rejected' | 'pending',
    ...(b.note !== undefined ? { note: String(b.note) } : {}),
  }, seen);
  return c.json({ ok: true });
});
// v7.5 review results (src/payouts.ts recordChecks): the payout name check sent to review, the fallback check's bank
// document, the Tier 2 identity check, the tax-form status and TIN match, and the first-payout review. References only.
admin.post('/payouts/profiles/:user/checks', async (c) => {
  const me = requireAdmin(c as any), b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  const seen = seenPayee(b.payee);
  if (b.tax && typeof b.tax === 'object' && !seen) throw new AppError(409, "Reload this creator's payout details and review them again.", 'payee_changed');
  return c.json({ ok: true, profile: await recordChecks(c.env, me.id, c.req.param('user'), b, undefined, seen) });
});
// identity checks (src/identity.ts): a creator's checks, a fresh read of one from Didit, a decision on one sent to review,
// and granting one extra attempt when a creator hit the 30-day self-service limit
admin.get('/payouts/profiles/:user/identity', async (c) => c.json({ checks: (await c.env.DB.prepare('SELECT session_id, status, reason, doc_country, transliterated_doc_name, doc_type, name_match, duplicate_of, environment, created_at, updated_at, decided_at FROM identity_checks WHERE user_id = ? ORDER BY created_at DESC LIMIT 20').bind(c.req.param('user')).all()).results }));
admin.post('/payouts/profiles/:user/identity/retry', async (c) => {
  const me = requireAdmin(c as any), b = await c.req.json<{ note?: string }>().catch(() => ({} as { note?: string }));
  return c.json({ ok: true, ...(await grantIdentityRetry(c.env, me.id, c.req.param('user'), String(b.note || ''))) });
});
admin.post('/payouts/profiles/:user/identity/:session/refresh', async (c) => {
  const row = await c.env.DB.prepare('SELECT 1 FROM identity_checks WHERE session_id = ? AND user_id = ?').bind(c.req.param('session'), c.req.param('user')).first();
  if (!row) throw new AppError(404, 'No such identity check for this creator.', 'not_found');
  return c.json({ ok: true, result: await refreshCheck(c.env, c.req.param('session')) });
});
admin.post('/payouts/profiles/:user/identity/:session/decide', async (c) => {
  const me = requireAdmin(c as any), b = await c.req.json<{ approve?: boolean; note?: string }>().catch(() => ({} as { approve?: boolean; note?: string }));
  if (!String(b.note || '').trim()) throw new AppError(400, 'Add a short note explaining your identity review decision.', 'note_required');
  return c.json({ ok: true, check: await decideCheck(c.env, me.id, c.req.param('user'), c.req.param('session'), b.approve === true, String(b.note || '')) });
});
admin.post('/payouts/profiles/:user/fixture', async (c) => {
  const me = requireAdmin(c as any);
  return c.json({ ok: true, profile: await seedFixtureCreator(c.env, me.id, c.req.param('user')) });
});
// A final settlement when a creator's account or agreement ends (src/settlement.ts; owner's decisions 2026-12-13): the
// per-sale breakdown (payable now, due later, held), starting one (locks the payout account and emails the creator a
// one-time link), sending a new link, and closing one by hand.
admin.get('/payouts/final/:user', async (c) => c.json(await settlementView(c.env, c.req.param('user'))));
admin.post('/payouts/final/:user', async (c) => {
  const me = requireAdmin(c as any), b = await c.req.json<{ reason?: string }>().catch(() => ({} as { reason?: string }));
  return c.json({ ok: true, settlement: await startSettlement(c.env, me.id, c.req.param('user'), String(b.reason || '')) });
});
admin.post('/payouts/final/:user/resend', async (c) => { await resendSettlement(c.env, c.req.param('user')); return c.json({ ok: true }); });
admin.post('/payouts/final/:user/cancel', async (c) => {
  const me = requireAdmin(c as any), b = await c.req.json<{ note?: string }>().catch(() => ({} as { note?: string }));
  await cancelSettlement(c.env, me.id, c.req.param('user'), String(b.note || ''));
  return c.json({ ok: true });
});
// US sanctions screening (src/sanctions.ts): the list's state, matches to review, a refresh now, a creator screened now,
// and an admin's decision on a match (cleared: a different person; confirmed: withdrawals stay held).
admin.get('/sanctions', async (c) => {
  const [state, rawHits] = await Promise.all([
    sanctionsState(c.env),
    sanctionsHits(c.env, c.req.query('all') === '1' ? 'all' : 'open'),
  ]);
  const hits = rawHits as Record<string, any>[];
  const uids = [...new Set(hits.map((h) => String(h.user_id || '')).filter(Boolean))];
  const profByUser = new Map<string, Record<string, unknown>>();
  const docByUser = new Map<string, Record<string, unknown>>();
  for (let i = 0; i < uids.length; i += 90) {
    const part = uids.slice(i, i + 90), q = part.map(() => '?').join(',');
    const [profs, docs] = await Promise.all([
      c.env.DB.prepare(`SELECT user_id, legal_name, verification_resolved_name, transliterated_name, name_check_status, name_check_note FROM payout_profiles WHERE user_id IN (${q})`).bind(...part).all<Record<string, unknown>>().catch(() => ({ results: [] as Record<string, unknown>[] })),
      c.env.DB.prepare(`SELECT user_id, doc_country, transliterated_doc_name FROM identity_checks WHERE user_id IN (${q}) ORDER BY created_at DESC`).bind(...part).all<Record<string, unknown>>().catch(() => ({ results: [] as Record<string, unknown>[] })),
    ]);
    for (const p of profs.results) profByUser.set(String(p.user_id), p);
    for (const d of docs.results) if (!docByUser.has(String(d.user_id))) docByUser.set(String(d.user_id), d);
  }
  const enrichedHits = hits.map((h) => {
    const p = profByUser.get(String(h.user_id)), d = docByUser.get(String(h.user_id));
    return {
      ...h,
      transliterated_name: p?.transliterated_name ?? null,
      name_check_status: p?.name_check_status ?? null,
      name_check_note: p?.name_check_note ?? null,
      doc_country: d?.doc_country ?? null,
      transliterated_doc_name: d?.transliterated_doc_name ?? null,
    };
  });
  const nameReviews = (await c.env.DB.prepare(
    `SELECT p.user_id, u.email, u.name AS user_name, p.legal_name, p.verification_resolved_name, p.transliterated_name, p.name_check_status, p.name_check_note, p.sanctions_status,
       (SELECT ic.doc_country FROM identity_checks ic WHERE ic.user_id = p.user_id ORDER BY ic.created_at DESC LIMIT 1) AS doc_country,
       (SELECT ic.transliterated_doc_name FROM identity_checks ic WHERE ic.user_id = p.user_id ORDER BY ic.created_at DESC LIMIT 1) AS transliterated_doc_name
     FROM payout_profiles p LEFT JOIN users u ON u.id = p.user_id
     WHERE p.name_check_status IN ('mismatch', 'uncertain')
     ORDER BY p.updated_at DESC LIMIT 100`
  ).all<Record<string, unknown>>().catch(() => ({ results: [] as Record<string, unknown>[] }))).results;
  return c.json({ ...state, hits: enrichedHits, name_reviews: nameReviews });
});
admin.post('/sanctions/refresh', async (c) => { await requestSanctionsRefresh(c.env); return c.json({ ok: true, queued: true }); });
admin.post('/sanctions/screen/:user', async (c) => { const r = await screenCreator(c.env, c.req.param('user'), 'admin'); return c.json({ status: r.status, screened: r.screened, matches: r.matches.length }); });
admin.post('/sanctions/hits/:id', async (c) => {
  const me = requireAdmin(c as any), b = await c.req.json<{ decision?: string; note?: string }>().catch(() => ({} as { decision?: string; note?: string }));
  if (b.decision !== 'clear' && b.decision !== 'confirm') throw bad('decision must be clear or confirm.');
  return c.json({ ok: true, status: await reviewSanctionsHit(c.env, me.id, c.req.param('id'), b.decision, String(b.note || '')) });
});
// A correction to a creator's earnings (for example a payment returned outside Wise's reports): signed pounds and a note,
// kept with the admin's id. The form makes a key when it opens; a request without one is refused, and the same key
// twice counts once (audit R11).
admin.post('/payouts/adjust/:user', async (c) => {
  const me = requireAdmin(c as any), b = await c.req.json<{ amount?: string; note?: string; key?: string }>().catch(() => ({} as { amount?: string; note?: string; key?: string }));
  const raw = String(b.amount ?? '').trim(), neg = raw.startsWith('-'), pence = parsePounds(neg ? raw.slice(1) : raw);
  if (pence == null) throw new AppError(400, 'Enter a non-zero amount in pounds.', 'amount_nonzero');
  return c.json({ ok: await adjustEarnings(c.env, me.id, c.req.param('user'), neg ? -pence : pence, String(b.note || ''), String(b.key || '')) });
});
// A Stripe refund that failed: the sale was given back automatically; an admin follows up with the buyer and marks it
// resolved with a note.
admin.post('/payouts/failed-refunds/:id/resolve', async (c) => {
  const b = await c.req.json<{ note?: string }>().catch(() => ({} as { note?: string }));
  if (!(await resolveFailedRefund(c.env, c.req.param('id'), String(b.note || '')))) throw new AppError(409, 'This refund has no open failure.', 'not_found');
  return c.json({ ok: true });
});
// Sales whose Stripe settlement was not in GBP: listed for investigation, released once reconciled.
admin.get('/payouts/settlement-holds', async (c) => c.json({ holds: (await c.env.DB.prepare(`SELECT 'game' AS item, id, owner_id, price_cents, currency, settlement_issue, created_at FROM purchases WHERE settlement_issue IS NOT NULL AND settlement_issue NOT LIKE 'resolved:%'
  UNION ALL SELECT 'skill', id, owner_id, price_cents, currency, settlement_issue, created_at FROM skill_purchases WHERE settlement_issue IS NOT NULL AND settlement_issue NOT LIKE 'resolved:%' ORDER BY created_at LIMIT 200`).all()).results }));
admin.post('/payouts/settlement-holds/:item/:id/release', async (c) => {
  const item = c.req.param('item') === 'skill' ? 'skill' as const : 'game' as const, b = await c.req.json<{ note?: string }>().catch(() => ({} as { note?: string }));
  if (!String(b.note || '').trim()) throw bad('Say how the settlement was reconciled.');
  if (!(await releaseSettlementHold(c.env, item, c.req.param('id'), String(b.note)))) throw new AppError(409, 'This sale has no settlement hold.', 'not_found');
  return c.json({ ok: true });
});
// Sales held for a risk reason (v7.5 §3.1: buyer–creator link, velocity, early fraud warning): released after review.
admin.post('/payouts/risk-holds/:item/:id/release', async (c) => {
  const item = c.req.param('item') === 'skill' ? 'skill' as const : 'game' as const, b = await c.req.json<{ note?: string }>().catch(() => ({} as { note?: string }));
  if (!String(b.note || '').trim()) throw new AppError(400, 'Say why the hold can be released.', 'note_required');
  if (!(await releaseRiskHold(c.env, item, c.req.param('id'), String(b.note)))) throw new AppError(409, 'This sale has no risk hold.', 'not_found');
  return c.json({ ok: true });
});
// The creator risk model (src/risk.ts, src/risk-admin.ts): the queue of cases, one case, and a reviewer's actions.
// Account safety track (risk model §8.4): payout details locked after a creator said recent changes were not them.
admin.post('/payouts/profiles/:id/unlock', async (c) => {
  requireAdmin(c as any);
  await unlockPayouts(c.env, c.req.param('id'));
  return c.json({ ok: true });
});
admin.get('/risk/metrics', async (c) => c.json(await riskMetrics(c.env, await getSettings(c.env))));
admin.get('/risk/cases', async (c) => c.json(await riskQueue(c.env, { shadow: c.req.query('shadow') === '1' })));
admin.get('/risk/cases/:id', async (c) => c.json(await riskCase(c.env, c.req.param('id'))));
admin.post('/risk/cases/:id/action', async (c) => {
  const me = requireAdmin(c as any);
  return c.json(await riskAction(c.env, await getSettings(c.env), me.id, c.req.param('id'), await c.req.json<Record<string, unknown>>().catch(() => ({}))));
});
admin.get('/money/refunds', async (c) => {
  const pg = parsePage((k) => c.req.query(k), 20, 100);
  const { refunds, total, waiting } = await adminRefundRequestsPage(c.env, { limit: pg.limit, offset: pg.offset });
  return c.json({ refunds, waiting, ...pageMeta(total, pg.page, pg.per_page) });
});

admin.get('/money/sales', async (c) => {
  const pg = parsePage((k) => c.req.query(k), 20, 100);
  const [rows, tot] = await Promise.all([
    c.env.DB.prepare(`SELECT * FROM (
        SELECT x.id, 'game' AS item, x.gifted_by, x.price_cents, x.fee_cents, x.net_cents, x.currency, x.presentment_currency, x.presentment_amount, x.status, x.provider, x.dispute_open_at, x.dispute_ref, x.created_at, p.title, p.slug, b.email AS buyer, o.email AS creator
        FROM purchases x JOIN projects p ON p.id = x.project_id JOIN users b ON b.id = x.user_id JOIN users o ON o.id = x.owner_id
        UNION ALL
        SELECT x.id, 'skill' AS item, NULL AS gifted_by, x.price_cents, x.fee_cents, x.net_cents, x.currency, x.presentment_currency, x.presentment_amount, x.status, x.provider, x.dispute_open_at, x.dispute_ref, x.created_at, p.title, p.slug, b.email AS buyer, o.email AS creator
        FROM skill_purchases x JOIN projects p ON p.id = x.project_id JOIN users b ON b.id = x.user_id JOIN users o ON o.id = x.owner_id
      ) ORDER BY created_at DESC, id DESC LIMIT ?1 OFFSET ?2`).bind(pg.limit, pg.offset).all(),
    c.env.DB.prepare('SELECT (SELECT COUNT(*) FROM purchases) + (SELECT COUNT(*) FROM skill_purchases) AS n').first<{ n: number }>(),
  ]);
  return c.json({ purchases: rows.results, ...pageMeta(tot?.n || 0, pg.page, pg.per_page) });
});

admin.get('/money/payments', async (c) => {
  const pg = parsePage((k) => c.req.query(k), 20, 100);
  const [rows, tot] = await Promise.all([
    c.env.DB.prepare('SELECT y.id, y.amount_cents, y.currency, y.provider, y.status, y.created_at, u.email FROM payments y CROSS JOIN users u ON u.id = y.user_id ORDER BY y.created_at DESC LIMIT ?1 OFFSET ?2').bind(pg.limit, pg.offset).all(),
    c.env.DB.prepare('SELECT COUNT(*) AS n FROM payments').first<{ n: number }>(),
  ]);
  return c.json({ payments: rows.results, ...pageMeta(tot?.n || 0, pg.page, pg.per_page) });
});

// Refunds a game purchase (support cases, or where the law requires it), with the same books as a buyer's refund
// (src/refunds.ts settleRefund). Build skills are non-refundable: the platform never starts a refund for one.
admin.post('/purchases/:id/refund', async (c) => {
  const me = requireAdmin(c as any);
  await adminRefund(c.env, await getSettings(c.env), me.id, c.req.param('id'), stripePay(c.env), c.get('origin'));
  return c.json({ ok: true });
});

// Purchase help cases (src/purchase-help.ts): platform-first cases waiting for review (all=1: every case).
admin.get('/money/cases', async (c) => {
  const pg = parsePage((k) => c.req.query(k), 20, 100);
  const r = await adminCases(c.env, { limit: pg.limit, offset: pg.offset, all: c.req.query('all') === '1' });
  return c.json({ cases: r.cases, waiting: r.waiting, ...pageMeta(r.total, pg.page, pg.per_page) });
});
admin.get('/cases/:id', async (c) => {
  const k = await caseById(c.env, c.req.param('id'));
  if (!k) throw notFound('No such case.');
  return c.json({ case: await caseView(c.env, k, 'admin') });
});
// Write to both sides, ask the creator to step in for technical help, refund the purchase (whatever the refund policy says), or close.
const CASE_ACTIONS = ['reply', 'refund', 'close', 'ask_creator'] as const;
admin.post('/cases/:id', async (c) => {
  const me = requireAdmin(c as any), b = await c.req.json<{ action?: string; note?: string }>().catch(() => ({} as any));
  if (!CASE_ACTIONS.includes(b.action as any)) throw bad(`action must be one of: ${CASE_ACTIONS.join(', ')}.`);
  const k = await adminAct(c.env, await getSettings(c.env), me.id, c.req.param('id'), b.action as (typeof CASE_ACTIONS)[number], b.note, stripePay(c.env), c.get('origin'));
  return c.json({ case: await caseView(c.env, k, 'admin') });
});

// A refund waiting for the platform: approve (refund it) or deny (with a note the buyer reads).
admin.post('/refunds/:id', async (c) => {
  const me = requireAdmin(c as any), b = await c.req.json<{ action?: string; note?: string }>().catch(() => ({} as any));
  if (b.action !== 'approve' && b.action !== 'deny') throw bad('action must be "approve" or "deny".');
  const r = await decideRefund(c.env, await getSettings(c.env), me.id, c.req.param('id'), b.action, String(b.note || ''), stripePay(c.env), c.get('origin'));
  return c.json({ ok: true, status: r });
});

// Gives an account its self-service refunds back (on: false) after it lost them for refunding too often, or takes them away.
admin.post('/users/:id/refund-review', async (c) => {
  const b = await c.req.json<{ on?: boolean }>().catch(() => ({} as any));
  await setRefundReview(c.env, c.req.param('id'), !!b.on);
  return c.json({ ok: true });
});

// Give a player a paid game without charging (support cases, testing). Credits the creator nothing.
admin.post('/grant-game', async (c) => {
  const b = await c.req.json<{ email?: string; slug?: string; credit?: boolean }>().catch(() => ({} as any));
  const u = await c.env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(String(b.email || '').toLowerCase()).first<{ id: string }>();
  const p = await getProject(c.env, String(b.slug || ''));
  if (!u || !p) throw notFound('User or game not found.');
  // A grant never credits the creator (audit M7): no money moves, so the sale counts nothing for them.
  if (b.credit) throw bad('A grant credits the creator nothing: no money moves. A creator owed money is paid outside the platform.');
  const s = await getSettings(c.env);
  await recordPurchase(c.env, s, { userId: u.id, projectId: p.id, ownerId: p.owner_id, title: p.title, priceCents: 0, commissionBps: 10000, provider: 'admin', providerRef: 'grant:' + rid(12), openImplementation: freeSkillShared(p) });
  return c.json({ ok: true });
});


// ----- game reports (src/store-quality.ts) --------------------------------------------------------------------------
// Games players reported (broken, low effort, …) and games hidden from the store, most reported first. dismiss: nothing
// wrong, back in the store; hide: reports upheld, it stays out of the store; unhide: back in the store, reports left open.
// Taking a game offline or removing it is done from Games.
admin.get('/game-reports', async (c) => {
  const pg = parsePage((k) => c.req.query(k), 15, 100);
  const { games, total } = await reportQueuePage(c.env, await getSettings(c.env), { limit: pg.limit, offset: pg.offset });
  return c.json({ games, ...pageMeta(total, pg.page, pg.per_page) });
});
admin.post('/game-reports/:id', async (c) => {
  const p = await getProject(c.env, c.req.param('id')), b = await c.req.json<{ action?: string }>().catch(() => ({} as { action?: string }));
  if (!p) throw notFound('No such game.');
  if (b.action !== 'dismiss' && b.action !== 'hide' && b.action !== 'unhide') throw bad('action must be dismiss, hide or unhide.');
  await reviewReports(c.env, c.get('user')!.id, p, b.action as ReviewAction);
  return c.json({ ok: true });
});

// ----- copyright notices (src/copyright.ts) -------------------------------------------------------------------------
// Open: notices and counter-notices waiting for a decision, and notices waiting out a counter-notice. Each has its
// history from copyright_log. An admin can also enter a notice that reached the agent by post or email.
const COPYRIGHT_ACTIONS: NoticeAction[] = ['disable', 'reject', 'withdraw', 'court', 'restore', 'accept_counter', 'reject_counter'];
admin.get('/copyright', async (c) => {
  const pg = parsePage((k) => c.req.query(k), 15, 100);
  const { notices, total } = await copyrightList(c.env, c.req.query('status') !== 'closed', pg.limit, pg.offset);
  return c.json({ notices, ...pageMeta(total, pg.page, pg.per_page) });
});
admin.post('/copyright', async (c) => {
  const me = requireAdmin(c as any), b = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  return c.json(await receiveNotice(c.env, b, { userId: null, net: 'admin', actor: me.id }));
});
admin.post('/copyright/:id', async (c) => {
  const me = requireAdmin(c as any), b = await c.req.json<{ action?: string; note?: string; project?: string }>().catch(() => ({} as { action?: string; note?: string; project?: string }));
  if (!COPYRIGHT_ACTIONS.includes(b.action as NoticeAction)) throw bad(`action must be one of: ${COPYRIGHT_ACTIONS.join(', ')}.`);
  return c.json(await copyrightDecide(c.env, me.id, c.req.param('id'), { action: b.action as NoticeAction, note: b.note, project: b.project }));
});

// ----- player reports (friends and chat, src/social-rules.js) -------------------------------------------------------
// Open reports first, each with the reported messages as they were when reported. Suspending the account is done from
// Users (Actions); here a report is closed as dismissed or acted on.
admin.get('/social-reports', async (c) => {
  const pg = parsePage((k) => c.req.query(k), 20, 100);
  // reports about an event entry are handled under Reports, Events (GET /admin/jam-reports)
  const status = `${c.req.query('status') === 'closed' ? "r.status != 'open'" : "r.status = 'open'"} AND r.context NOT LIKE '%"kind":"jam_report"%'`;
  const [rows, tot] = await Promise.all([
    c.env.DB.prepare(`SELECT r.*, a.name AS reporter_name, a.email AS reporter_email, b.name AS target_name, b.email AS target_email, b.status AS target_status,
        (SELECT COUNT(*) FROM social_reports x WHERE x.target_id = r.target_id) AS target_reports
        FROM social_reports r JOIN users a ON a.id = r.reporter_id JOIN users b ON b.id = r.target_id WHERE ${status} ORDER BY CASE WHEN r.status = 'open' THEN COALESCE(r.ai_risk, 0.5) ELSE 0 END DESC, r.created_at DESC LIMIT ?1 OFFSET ?2`).bind(pg.limit, pg.offset).all<Record<string, any>>(),
    c.env.DB.prepare(`SELECT COUNT(*) AS n FROM social_reports r WHERE ${status}`).first<{ n: number }>(),
  ]);
  return c.json({
    reports: rows.results.map((r) => { let ctx: { messages?: unknown[] } = {}; try { ctx = JSON.parse(r.context || '{}'); } catch { /* bad row */ }
      return { id: r.id, reason: r.reason, detail: r.detail, status: r.status, created_at: r.created_at, handled_at: r.handled_at, messages: ctx.messages || [], ai: r.ai_risk == null ? null : { risk: r.ai_risk, severity: r.ai_severity },
        reporter: { id: r.reporter_id, name: r.reporter_name, email: r.reporter_email }, target: { id: r.target_id, name: r.target_name, email: r.target_email, status: r.target_status, reports: r.target_reports } }; }),
    ...pageMeta(tot?.n || 0, pg.page, pg.per_page),
  });
});
admin.post('/social-reports/:id', async (c) => {
  const b = await c.req.json<{ status?: string }>().catch(() => ({} as { status?: string }));
  if (b.status !== 'dismissed' && b.status !== 'actioned' && b.status !== 'open') throw bad('status must be dismissed, actioned or open.');
  const me = c.get('user')!;
  const r = await c.env.DB.prepare('UPDATE social_reports SET status = ?, handled_by = ?, handled_at = ? WHERE id = ?').bind(b.status, me.id, now(), c.req.param('id')).run();
  if (!r.meta.changes) throw notFound('No such report.');
  return c.json({ ok: true });
});

// ----- support requests (src/support.ts) and the AI layer (src/ai.ts) -----------------------------------------------
// The queue: waiting requests first, ordered by the AI's urgency hint (unsorted ones in the middle), then the oldest.
// A draft or a translation is only shown to the admin, who edits and sends the answer themselves.
admin.get('/support', async (c) => {
  const pg = parsePage((k) => c.req.query(k), 20, 100);
  const st = String(c.req.query('status') || 'waiting');
  const status = (['waiting', 'answered', 'closed', 'all'].includes(st) ? st : 'waiting') as 'waiting' | 'answered' | 'closed' | 'all';
  const r = await supportAdminList(c.env, { status, limit: pg.limit, offset: pg.offset });
  return c.json({ tickets: r.tickets, waiting: r.waiting, ...pageMeta(r.total, pg.page, pg.per_page) });
});
admin.get('/support/:id', async (c) => {
  const t = await supportTicket(c.env, c.req.param('id'));
  if (!t) throw notFound('No such request.');
  return c.json({ ticket: await supportAdminView(c.env, t) });
});
admin.post('/support/:id/reply', async (c) => {
  const me = requireAdmin(c as any), b = await c.req.json<{ body?: string; close?: boolean }>().catch(() => ({} as { body?: string; close?: boolean }));
  const sites = c.get('sites');
  const t = await supportReply(c.env, me.id, c.req.param('id'), b.body, b.close === true, sites.play, sites.creator);
  return c.json({ ticket: await supportAdminView(c.env, t) });
});
admin.post('/support/:id/status', async (c) => {
  const b = await c.req.json<{ status?: string }>().catch(() => ({} as { status?: string }));
  if (b.status !== 'open' && b.status !== 'closed') throw bad('status must be open or closed.');
  return c.json({ ticket: await supportAdminView(c.env, await supportSetStatus(c.env, c.req.param('id'), b.status)) });
});
admin.post('/support/:id/draft', async (c) => {
  const text = await supportDraft(c.env, c.req.param('id'));
  if (!text) throw new AppError(503, 'No draft could be written just now. Try again, or write the answer yourself.', 'ai_unavailable');
  return c.json({ draft: text });
});
admin.post('/support/:id/translate', async (c) => {
  const b = await c.req.json<{ target?: string }>().catch(() => ({} as { target?: string }));
  const target = ['en', 'zh', 'zh-TW', 'ja', 'ko', 'es'].includes(String(b.target)) ? String(b.target) : 'en';
  return c.json({ translations: await supportTranslate(c.env, c.req.param('id'), target) });
});
admin.get('/ai-usage', async (c) => {
  const days = Math.max(1, Math.min(30, Number(c.req.query('days')) || 7));
  return c.json(await aiUsageSummary(c.env, days));
});

// ----- official jams, prizes, judging & awards (src/jam-prizes.ts, src/jams.js) -------------------------------------
const adminJamErr = (e: unknown): never => { if (e instanceof JamError) throw new AppError((e as any).status, e.message, (e as any).code); throw e; };
const adminJamTranslator = (env: Env) => (system: string, data: string, check: (text: string) => unknown) => writeChecked(env, 'event_translate', system, data, check);

async function adminJamById(db: D1Database, idOrSlug: string) {
  const key = String(idOrSlug || '').trim();
  if (!key) throw notFound('Jam not found.');
  const j = await db.prepare('SELECT j.*, u.name AS host_name, u.email AS host_email FROM jams j LEFT JOIN users u ON u.id = j.host_id WHERE j.id = ?1 OR j.slug = ?1 LIMIT 1').bind(key).first<Record<string, any>>();
  if (!j) throw notFound('Jam not found.');
  return j;
}

function shapeAdminAward(r: Record<string, any>) {
  const labels = parseJson<Record<string, string>>(r.label_i18n, {});
  const label = labels?.en || Object.values(labels || {}).find((v) => typeof v === 'string' && v) || r.slot_key || '';
  return {
    id: r.id, jam_id: r.jam_id, jam_slug: r.jam_slug ?? null, jam_title: r.jam_title ?? null,
    prize_id: r.prize_id, slot_key: r.slot_key ?? null, track: r.track ?? null,
    label, label_i18n: labels,
    project_id: r.project_id ?? null, project_slug: r.project_slug ?? null, project_title: r.project_title ?? null,
    user_id: r.user_id, recipient_name: r.recipient_name ?? null, recipient_email: r.recipient_email ?? null,
    recipient_role: r.recipient_role, rank: r.rank ?? null, kind: r.kind,
    amount_pence: Number(r.amount_pence) || 0, hold_free_pence: Number(r.hold_free_pence) || 0,
    config: parseJson<Record<string, unknown>>(r.config_json, {}),
    evidence: parseJson<Record<string, unknown> | null>(r.evidence_json, null),
    status: r.status, claim_due_at: r.claim_due_at ?? null, claimed_at: r.claimed_at ?? null,
    fulfilled_at: r.fulfilled_at ?? null, revoked_at: r.revoked_at ?? null, revoked_reason: r.revoked_reason ?? null,
    ledger_event_key: r.ledger_event_key ?? null, clawback_event_key: r.clawback_event_key ?? null,
    created_at: r.created_at, updated_at: r.updated_at,
  };
}

admin.get('/jams', async (c) => {
  const me = requireAdmin(c as any);
  const rows = (await c.env.DB.prepare(
    `SELECT j.*, u.name AS host_name, u.email AS host_email,
            (SELECT COUNT(*) FROM jam_entries e WHERE e.jam_id = j.id AND e.disqualified_at IS NULL) AS entries,
            (SELECT COUNT(*) FROM jam_prizes pr WHERE pr.jam_id = j.id) AS prize_count,
            (SELECT COUNT(*) FROM jam_judges jg WHERE jg.jam_id = j.id) AS judge_count,
            (SELECT COUNT(*) FROM jam_awards aw WHERE aw.jam_id = j.id) AS award_count
     FROM jams j LEFT JOIN users u ON u.id = j.host_id
     ORDER BY j.featured DESC, j.created_at DESC
     LIMIT 100`,
  ).all<Record<string, any>>()).results;
  return c.json({
    jams: rows.map((j) => ({
      ...publicView(j, me.id),
      status: j.status,
      host_email: j.host_email ?? null,
      entries: Number(j.entries) || 0,
      prize_count: Number(j.prize_count) || 0,
      judge_count: Number(j.judge_count) || 0,
      award_count: Number(j.award_count) || 0,
      results_frozen_by: j.results_frozen_by ?? null,
      created_at: j.created_at,
    })),
  });
});

admin.post('/jams', async (c) => {
  const me = requireAdmin(c as any);
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const j = await hostJam(c.env.DB, me.id, b).catch(adminJamErr) as Record<string, any>;
  if (await jamQueue(c.env.DB, j)) {
    const work = translateJam(c.env.DB, j, adminJamTranslator(c.env)).catch(() => {});
    try { c.executionCtx.waitUntil(work); } catch { await work; }
  }
  return c.json({ ok: true, id: j.id, slug: j.slug, jam: publicView(j, me.id) });
});

admin.patch('/jams/:id', async (c) => {
  const me = requireAdmin(c as any), j = await adminJamById(c.env.DB, c.req.param('id'));
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const updated = await updateJam(c.env.DB, j, me, b).catch(adminJamErr) as Record<string, any>;
  return c.json({ ok: true, jam: publicView(updated, me.id) });
});

admin.get('/jams/:id', async (c) => {
  const me = requireAdmin(c as any), j = await adminJamById(c.env.DB, c.req.param('id'));
  const [prizes, judgesRes, entriesRes, scoresRes, rankingsRes, awardsRes, reports, frozenSnapshot] = await Promise.all([
    prizesOf(c.env.DB, j.id),
    c.env.DB.prepare(
      `SELECT g.jam_id, g.user_id, g.is_independent, g.added_by, g.added_at, u.name, u.email
       FROM jam_judges g LEFT JOIN users u ON u.id = g.user_id
       WHERE g.jam_id = ? ORDER BY g.is_independent DESC, g.added_at ASC`,
    ).bind(j.id).all<Record<string, any>>(),
    c.env.DB.prepare(
      `SELECT e.jam_id, e.project_id, e.user_id, e.version, e.locked_version, e.submitted_at,
              e.disqualified_at, e.disqualified_reason, p.slug, p.title, p.price_cents, p.status,
              u.name AS author, u.email AS author_email,
              (SELECT COUNT(DISTINCT v.voter_id) FROM jam_votes v WHERE v.jam_id = e.jam_id AND v.project_id = e.project_id) AS voters
       FROM jam_entries e JOIN projects p ON p.id = e.project_id LEFT JOIN users u ON u.id = p.owner_id
       WHERE e.jam_id = ? ORDER BY (e.disqualified_at IS NOT NULL) ASC, e.submitted_at ASC`,
    ).bind(j.id).all<Record<string, any>>(),
    c.env.DB.prepare(
      `SELECT s.jam_id, s.project_id, s.judge_id, s.criterion, s.score, s.note, s.at,
              u.name AS judge_name, p.title AS project_title, p.slug AS project_slug
       FROM jam_jury_scores s LEFT JOIN users u ON u.id = s.judge_id LEFT JOIN projects p ON p.id = s.project_id
       WHERE s.jam_id = ? ORDER BY s.at DESC LIMIT 1000`,
    ).bind(j.id).all<Record<string, any>>(),
    c.env.DB.prepare(
      `SELECT r.jam_id, r.batch_id, r.judge_id, r.project_id, r.rank_pos, r.note, r.at,
              u.name AS judge_name, p.title AS project_title, p.slug AS project_slug
       FROM jam_jury_rankings r LEFT JOIN users u ON u.id = r.judge_id LEFT JOIN projects p ON p.id = r.project_id
       WHERE r.jam_id = ? ORDER BY r.batch_id ASC, r.judge_id ASC, r.rank_pos ASC LIMIT 1000`,
    ).bind(j.id).all<Record<string, any>>(),
    c.env.DB.prepare(
      `SELECT a.*, j2.slug AS jam_slug, j2.title AS jam_title, pr.slot_key, pr.track, pr.label_i18n,
              p.slug AS project_slug, p.title AS project_title, u.name AS recipient_name, u.email AS recipient_email
       FROM jam_awards a JOIN jams j2 ON j2.id = a.jam_id JOIN jam_prizes pr ON pr.id = a.prize_id
       LEFT JOIN projects p ON p.id = a.project_id LEFT JOIN users u ON u.id = a.user_id
       WHERE a.jam_id = ? ORDER BY (a.rank IS NULL) ASC, a.rank ASC, a.created_at DESC`,
    ).bind(j.id).all<Record<string, any>>(),
    jamReportsOf(c.env.DB, j.id),
    frozenSnapshotOf(c.env.DB, j),
  ]);
  return c.json({
    jam: { ...publicView(j, me.id), status: j.status, host_email: j.host_email ?? null, results_frozen_by: j.results_frozen_by ?? null },
    prizes,
    judges: judgesRes.results.map((r) => ({ ...r, is_independent: !!r.is_independent })),
    entries: entriesRes.results,
    jury_scores: scoresRes.results.map((r) => ({ ...r, comment: r.note ?? null })),
    jury_rankings: rankingsRes.results.map((r) => ({ ...r, comment: r.note ?? null })),
    awards: awardsRes.results.map(shapeAdminAward),
    reports,
    frozen_snapshot: frozenSnapshot,
  });
});

admin.get('/jams/:id/prizes', async (c) => {
  const j = await adminJamById(c.env.DB, c.req.param('id'));
  return c.json({ prizes: await prizesOf(c.env.DB, j.id) });
});

admin.post('/jams/:id/prizes', async (c) => {
  const j = await adminJamById(c.env.DB, c.req.param('id'));
  const b = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const row = await createJamPrize(c.env, j.id, b as unknown as CreateJamPrizeInput);
  const labels = parseJson<Record<string, string>>(row.label_i18n, {});
  const label = labels?.en || Object.values(labels || {}).find((v) => typeof v === 'string' && v) || row.slot_key;
  return c.json({
    ok: true,
    prize: {
      id: row.id, jam_id: row.jam_id, slot_key: row.slot_key, track: row.track,
      recipient_role: row.recipient_role, rank_from: row.rank_from, rank_to: row.rank_to,
      kind: row.kind, label, label_i18n: labels, amount_pence: Number(row.amount_pence) || 0,
      config: parseJson<Record<string, unknown>>(row.config_json, {}), created_at: row.created_at,
    },
  });
});

admin.delete('/jams/:id/prizes/:prizeId', async (c) => {
  const j = await adminJamById(c.env.DB, c.req.param('id')), prizeId = c.req.param('prizeId');
  if (j.results_status === 'frozen') throw new AppError(409, 'Cannot delete prizes after results are frozen.', 'results_frozen');
  const used = await c.env.DB.prepare('SELECT 1 FROM jam_awards WHERE prize_id = ? LIMIT 1').bind(prizeId).first();
  if (used) throw new AppError(409, 'This prize already has issued awards and cannot be deleted.', 'prize_has_awards');
  const r = await c.env.DB.prepare('DELETE FROM jam_prizes WHERE id = ? AND jam_id = ?').bind(prizeId, j.id).run();
  if (!r.meta.changes) throw notFound('Prize not found.');
  return c.json({ ok: true });
});

admin.get('/jams/:id/judges', async (c) => {
  const j = await adminJamById(c.env.DB, c.req.param('id'));
  const rows = (await c.env.DB.prepare(
    `SELECT g.jam_id, g.user_id, g.is_independent, g.added_by, g.added_at, u.name, u.email
     FROM jam_judges g LEFT JOIN users u ON u.id = g.user_id
     WHERE g.jam_id = ? ORDER BY g.is_independent DESC, g.added_at ASC`,
  ).bind(j.id).all<Record<string, any>>()).results;
  return c.json({ judges: rows.map((r) => ({ ...r, is_independent: !!r.is_independent })) });
});

admin.post('/jams/:id/judges', async (c) => {
  const me = requireAdmin(c as any), j = await adminJamById(c.env.DB, c.req.param('id'));
  if (j.results_status === 'frozen') throw new AppError(409, 'Cannot modify judges after results are frozen.', 'results_frozen');
  const b = await c.req.json<{ user_id?: unknown; email?: unknown; is_independent?: unknown }>().catch(() => ({} as any));
  const uid = typeof b.user_id === 'string' && b.user_id.trim() ? b.user_id.trim() : null;
  const email = typeof b.email === 'string' && b.email.trim() ? b.email.trim().toLowerCase() : null;
  if (!uid && !email) throw bad('Provide user_id or email for the judge.');
  const target = uid
    ? await c.env.DB.prepare("SELECT id, name, email FROM users WHERE id = ? AND status = 'active'").bind(uid).first<{ id: string; name: string; email: string }>()
    : await c.env.DB.prepare("SELECT id, name, email FROM users WHERE lower(email) = ? AND status = 'active'").bind(email).first<{ id: string; name: string; email: string }>();
  if (!target) throw notFound('Active user account not found.');
  const indep = b.is_independent === true || b.is_independent === 1 ? 1 : 0;
  const t = now();
  await c.env.DB.prepare(
    `INSERT INTO jam_judges (jam_id, user_id, is_independent, added_by, added_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (jam_id, user_id) DO UPDATE SET is_independent = excluded.is_independent, added_by = excluded.added_by, added_at = excluded.added_at`,
  ).bind(j.id, target.id, indep, me.id, t).run();
  return c.json({
    ok: true,
    judge: { jam_id: j.id, user_id: target.id, name: target.name, email: target.email, is_independent: !!indep, added_by: me.id, added_at: t },
  });
});

admin.delete('/jams/:id/judges/:userId', async (c) => {
  const j = await adminJamById(c.env.DB, c.req.param('id'));
  if (j.results_status === 'frozen') throw new AppError(409, 'Cannot remove judges after results are frozen.', 'results_frozen');
  const r = await c.env.DB.prepare('DELETE FROM jam_judges WHERE jam_id = ? AND user_id = ?').bind(j.id, c.req.param('userId')).run();
  if (!r.meta.changes) throw notFound('Judge not found.');
  return c.json({ ok: true });
});

/** The judge of a jury score or ranking is always the signed-in admin: one admin can never score in another judge's name. */
function actingJudge(meId: string, raw: unknown): string {
  const named = raw == null ? '' : String(raw).trim();
  if (named && named !== meId) throw new AppError(403, 'Scores and rankings can only be entered by the judge themselves.', 'not_this_judge');
  return meId;
}

admin.post('/jams/:id/jury-scores', async (c) => {
  const me = requireAdmin(c as any), j = await adminJamById(c.env.DB, c.req.param('id'));
  if (j.results_status === 'frozen') throw new AppError(409, 'Cannot submit jury scores after results are frozen.', 'results_frozen');
  const b = await c.req.json<{ judge_id?: unknown; project_id?: unknown; scores?: Record<string, unknown>; note?: unknown; comment?: unknown }>().catch(() => ({} as any));
  const judgeId = actingJudge(me.id, b.judge_id);
  const projectId = String(b.project_id || '').trim();
  if (!projectId) throw bad('project_id is required.');
  const isJudge = await c.env.DB.prepare('SELECT 1 FROM jam_judges WHERE jam_id = ? AND user_id = ?').bind(j.id, judgeId).first();
  if (!isJudge) throw new AppError(403, 'Judge must be on this jam\'s official judge roster.', 'not_a_judge');
  const entry = await c.env.DB.prepare(
    `SELECT e.user_id, e.locked_members_json, p.owner_id FROM jam_entries e JOIN projects p ON p.id = e.project_id
     WHERE e.jam_id = ? AND e.project_id = ? AND e.disqualified_at IS NULL`,
  ).bind(j.id, projectId).first<{ user_id: string; locked_members_json: string | null; owner_id: string }>();
  if (!entry) throw notFound('Active jam entry not found.');
  const locked = parseJson<string[]>(entry.locked_members_json, []);
  const isMember = !!(await c.env.DB.prepare('SELECT 1 FROM project_members WHERE project_id = ? AND user_id = ? LIMIT 1').bind(projectId, judgeId).first());
  if (entry.owner_id === judgeId || entry.user_id === judgeId || isMember || (Array.isArray(locked) && locked.includes(judgeId))) {
    throw new AppError(403, 'A judge cannot score a project they own or collaborate on.', 'conflict_of_interest');
  }
  const scoresObj = b.scores && typeof b.scores === 'object' && !Array.isArray(b.scores) ? b.scores : null;
  if (!scoresObj) throw bad('scores object is required.');
  const pairs: [string, number][] = [];
  const jamCriteria = parseJson<string[]>((j as { criteria?: string }).criteria, []);
  for (const [k, raw] of Object.entries(scoresObj)) {
    const crit = String(k || '').trim().slice(0, 60);
    // Only this event's own criteria count toward a complete score (review 2026-12-19 C9).
    if (jamCriteria.length && !jamCriteria.includes(crit)) throw bad(`Unknown criterion for this event: ${crit || 'empty'}.`);
    const val = Math.round(Number(raw));
    if (!crit || !Number.isInteger(val) || val < 1 || val > 5) {
      throw bad(`Each criterion score must be an integer from 1 to 5 (invalid: ${crit || 'empty'}).`);
    }
    pairs.push([crit, val]);
  }
  if (!pairs.length) throw bad('Provide at least one criterion score.');
  const note = String(b.note ?? b.comment ?? '').trim().slice(0, 1000) || null;
  const t = now();
  await c.env.DB.batch(
    pairs.map(([crit, val]) =>
      c.env.DB.prepare(
        `INSERT INTO jam_jury_scores (jam_id, project_id, judge_id, criterion, score, note, at, entered_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (jam_id, project_id, judge_id, criterion) DO UPDATE SET score = excluded.score, note = excluded.note, at = excluded.at, entered_by = excluded.entered_by`,
      ).bind(j.id, projectId, judgeId, crit, val, note, t, me.id),
    ),
  );
  return c.json({ ok: true });
});

admin.post('/jams/:id/jury-rankings', async (c) => {
  const me = requireAdmin(c as any), j = await adminJamById(c.env.DB, c.req.param('id'));
  if (j.results_status === 'frozen') throw new AppError(409, 'Cannot submit jury rankings after results are frozen.', 'results_frozen');
  const b = await c.req.json<{ judge_id?: unknown; batch_id?: unknown; round?: unknown; order?: unknown; note?: unknown; comment?: unknown }>().catch(() => ({} as any));
  const judgeId = actingJudge(me.id, b.judge_id);
  const rawBatch = String(b.batch_id || '').trim().slice(0, 64);
  if (!rawBatch) throw bad('batch_id is required.');
  const roundNum = b.round != null ? Number(b.round) : null;
  if (roundNum !== null && roundNum !== 1 && roundNum !== 2) throw bad('round must be 1 or 2.');
  const batchId = roundNum === 2 && !/^(r2|round2|final)[:_-]/i.test(rawBatch) ? `r2:${rawBatch}`.slice(0, 64) : rawBatch;
  const isJudge = await c.env.DB.prepare('SELECT 1 FROM jam_judges WHERE jam_id = ? AND user_id = ?').bind(j.id, judgeId).first();
  if (!isJudge) throw new AppError(403, 'Judge must be on this jam\'s official judge roster.', 'not_a_judge');
  if (!Array.isArray(b.order)) throw bad('order must be an array of project IDs.');
  const order: string[] = b.order.map((x: unknown) => String(x || '').trim()).filter(Boolean);
  if (order.length < 2 || new Set(order).size !== order.length) throw bad('order must list at least 2 distinct project IDs.');
  const CHUNK = 80;
  const validSet = new Set<string>();
  for (let i = 0; i < order.length; i += CHUNK) {
    const chunk = order.slice(i, i + CHUNK);
    const rows = (await c.env.DB.prepare(
      `SELECT project_id FROM jam_entries WHERE jam_id = ? AND disqualified_at IS NULL AND project_id IN (${chunk.map(() => '?').join(',')})`,
    ).bind(j.id, ...chunk).all<{ project_id: string }>()).results;
    for (const r of rows) validSet.add(r.project_id);
  }
  const missing = order.filter((pid: string) => !validSet.has(pid));
  if (missing.length) throw bad(`Unknown or disqualified jam entries in order: ${missing.join(', ')}.`);
  // the same conflict-of-interest rule as a rubric score: a judge never ranks a game they own or work on
  const conflicts: { project_id: string }[] = [];
  for (let i = 0; i < order.length; i += CHUNK) {
    const chunk = order.slice(i, i + CHUNK);
    const rows = (await c.env.DB.prepare(
      `SELECT e.project_id, e.user_id, e.locked_members_json, p.owner_id,
              EXISTS (SELECT 1 FROM project_members m WHERE m.project_id = e.project_id AND m.user_id = ?) AS member
       FROM jam_entries e JOIN projects p ON p.id = e.project_id
       WHERE e.jam_id = ? AND e.project_id IN (${chunk.map(() => '?').join(',')})`,
    ).bind(judgeId, j.id, ...chunk).all<{ project_id: string; user_id: string; locked_members_json: string | null; owner_id: string; member: number }>()).results;
    for (const r of rows) {
      if (r.owner_id === judgeId || r.user_id === judgeId || !!r.member || [parseJson<unknown>(r.locked_members_json, [])].flat().includes(judgeId)) {
        conflicts.push(r);
      }
    }
  }
  if (conflicts.length) throw new AppError(403, 'A judge cannot rank a project they own or collaborate on.', 'conflict_of_interest');
  const note = String(b.note ?? b.comment ?? '').trim().slice(0, 1000) || null;
  const t = now();
  const rankedJson = JSON.stringify(order.map((pid: string, idx: number) => ({ pid, rank: idx + 1 })));
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM jam_jury_rankings WHERE jam_id = ? AND batch_id = ? AND judge_id = ?').bind(j.id, batchId, judgeId),
    c.env.DB.prepare(
      `INSERT INTO jam_jury_rankings (jam_id, batch_id, judge_id, project_id, rank_pos, note, at, entered_by)
       SELECT ?1, ?2, ?3, CAST(json_extract(value, '$.pid') AS TEXT), CAST(json_extract(value, '$.rank') AS INTEGER), ?4, ?5, ?6
       FROM json_each(?7)`,
    ).bind(j.id, batchId, judgeId, note, t, me.id, rankedJson),
  ]);
  return c.json({ ok: true, batch_id: batchId, count: order.length });
});

admin.post('/jams/:id/entries/:projectId/disqualify', async (c) => {
  const j = await adminJamById(c.env.DB, c.req.param('id')), projectId = c.req.param('projectId');
  if (j.results_status === 'frozen') throw new AppError(409, 'Cannot change entry disqualification after results are frozen.', 'results_frozen');
  const b = await c.req.json<{ disqualified?: unknown; reason?: unknown }>().catch(() => ({} as any));
  const entry = await c.env.DB.prepare('SELECT project_id, user_id FROM jam_entries WHERE jam_id = ? AND project_id = ?')
    .bind(j.id, projectId).first<{ project_id: string; user_id: string }>();
  if (!entry) throw notFound('Jam entry not found.');
  const dq = b.disqualified !== false;
  const reason = String(b.reason || '').trim().slice(0, 300) || null;
  const t = now();
  await c.env.DB.prepare('UPDATE jam_entries SET disqualified_at = ?, disqualified_reason = ? WHERE jam_id = ? AND project_id = ?')
    .bind(dq ? t : null, dq ? reason : null, j.id, projectId).run();
  if (dq && j.allow_free_entry) {
    await revokePassOnWithdraw(c.env, j.id, entry.user_id, projectId, t).catch(() => null);
  }
  return c.json({ ok: true, disqualified: dq });
});

admin.post('/jams/:id/freeze', async (c) => {
  const me = requireAdmin(c as any), j = await adminJamById(c.env.DB, c.req.param('id'));
  const b = await c.req.json<{ primary_criterion?: string | null; tiebreak_votes?: Record<string, number>; jury_scale_mode?: string; player_winners?: Record<string, string[]>; force?: boolean }>().catch(() => ({} as any));
  const result = await freezeJamResults(c.env, j.id, {
    actorId: me.id,
    primaryCriterion: b.primary_criterion ?? null,
    tiebreakVotes: b.tiebreak_votes,
    juryScaleMode: b.jury_scale_mode === 'std' ? 'std' : 'fixed',
    playerWinners: b.player_winners,
    force: b.force === true,
  });
  return c.json({ ok: true, result });
});

admin.get('/jams/:id/awards', async (c) => {
  const j = await adminJamById(c.env.DB, c.req.param('id'));
  const rows = (await c.env.DB.prepare(
    `SELECT a.*, j2.slug AS jam_slug, j2.title AS jam_title, pr.slot_key, pr.track, pr.label_i18n,
            p.slug AS project_slug, p.title AS project_title, u.name AS recipient_name, u.email AS recipient_email
     FROM jam_awards a JOIN jams j2 ON j2.id = a.jam_id JOIN jam_prizes pr ON pr.id = a.prize_id
     LEFT JOIN projects p ON p.id = a.project_id LEFT JOIN users u ON u.id = a.user_id
     WHERE a.jam_id = ? ORDER BY (a.rank IS NULL) ASC, a.rank ASC, a.created_at DESC`,
  ).bind(j.id).all<Record<string, any>>()).results;
  return c.json({ awards: rows.map(shapeAdminAward) });
});

admin.get('/jam-awards', async (c) => {
  const jamId = (c.req.query('jam_id') || '').trim();
  const status = (c.req.query('status') || '').trim();
  const where: string[] = [];
  const args: unknown[] = [];
  if (jamId) { where.push('a.jam_id = ?'); args.push(jamId); }
  if (status) { where.push('a.status = ?'); args.push(status); }
  const sqlWhere = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const rows = (await c.env.DB.prepare(
    `SELECT a.*, j2.slug AS jam_slug, j2.title AS jam_title, pr.slot_key, pr.track, pr.label_i18n,
            p.slug AS project_slug, p.title AS project_title, u.name AS recipient_name, u.email AS recipient_email
     FROM jam_awards a JOIN jams j2 ON j2.id = a.jam_id JOIN jam_prizes pr ON pr.id = a.prize_id
     LEFT JOIN projects p ON p.id = a.project_id LEFT JOIN users u ON u.id = a.user_id
     ${sqlWhere} ORDER BY a.updated_at DESC, a.created_at DESC LIMIT 200`,
  ).bind(...args).all<Record<string, any>>()).results;
  return c.json({ awards: rows.map(shapeAdminAward) });
});

admin.post('/jam-awards/:id/action', async (c) => {
  requireAdmin(c as any);
  const awardId = c.req.param('id');
  const b = await c.req.json<{ action?: unknown; reason?: unknown }>().catch(() => ({} as any));
  const action = String(b.action || '');
  if (action !== 'hold' && action !== 'revoke' && action !== 'reinstate') {
    throw bad('action must be "hold", "revoke", or "reinstate".');
  }
  const t = now();
  if (action === 'reinstate') {
    return c.json({ ok: true, result: await reinstateJamAward(c.env, awardId, t) });
  }
  if (action === 'hold') {
    return c.json({ ok: true, result: await holdSingleJamAward(c.env, awardId, String(b.reason || ''), t) });
  }
  return c.json({ ok: true, result: await revokeSingleJamAward(c.env, awardId, String(b.reason || 'admin_revoked'), t) });
});

// Cash prizes (src/prize-payments.ts): an admin sends the money from the business account, outside the site, and records
// it here. Nothing below moves money or touches a creator's balance.
admin.get('/prizes', async (c) => c.json({ prizes: await prizeQueue(c.env, { open: c.req.query('open') === '1' }) }));
admin.get('/prizes/export', async (c) => {
  const year = Number(c.req.query('year')), csv = await prizeCsv(c.env, year);
  return new Response('\ufeff' + csv, { headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="prizes-${year}.csv"`, 'cache-control': 'private, no-store' } });
});
admin.get('/prizes/:id/runners-up', async (c) => c.json({ entries: await runnersUp(c.env, c.req.param('id')) }));
admin.post('/prizes/:id/:step{pay|extend|end|pass}', async (c) => {
  const me = requireAdmin(c as any), id = c.req.param('id'), b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  switch (c.req.param('step')) {
    case 'pay': return c.json({ ok: true, payment: await startPrizePayment(c.env, me.id, id, b) });
    case 'extend': return c.json({ ok: true, ...(await extendCashClaim(c.env, id, Number(b.days))) });
    case 'end': return c.json({ ok: true, ...(await endCashClaim(c.env, id)) });
    default: return c.json({ ok: true, ...(await passPrizeOn(c.env, id, b.project_id ? String(b.project_id) : null)) });
  }
});
admin.post('/prize-payments/:id/:step{paid|release|returned}', async (c) => {
  const me = requireAdmin(c as any), id = c.req.param('id'), b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  const act = { paid: markPrizePaid, release: releasePrizePayment, returned: returnPrizePayment }[c.req.param('step') as 'paid' | 'release' | 'returned'];
  return c.json({ ok: true, payment: await act(c.env, me.id, id, b) });
});

admin.get('/jams/:id/reports', async (c) => {
  const j = await adminJamById(c.env.DB, c.req.param('id'));
  return c.json({ reports: await jamReportsOf(c.env.DB, j.id) });
});

admin.get('/jam-reports', async (c) => {
  const rows = (await c.env.DB.prepare(
    `SELECT r.id, r.reporter_id, r.target_id, r.reason, r.detail, r.context, r.status, r.created_at, r.handled_by, r.handled_at,
            a.name AS reporter_name, a.email AS reporter_email, b.name AS target_name, b.email AS target_email
     FROM social_reports r
     LEFT JOIN users a ON a.id = r.reporter_id
     LEFT JOIN users b ON b.id = r.target_id
     WHERE r.context LIKE '%"kind":"jam_report"%'
     ORDER BY r.status = 'open' DESC, r.created_at DESC
     LIMIT 100`,
  ).all<Record<string, any>>()).results;
  return c.json({
    reports: rows.map((r) => ({ ...r, context: parseJson<Record<string, unknown>>(r.context, {}) })),
  });
});

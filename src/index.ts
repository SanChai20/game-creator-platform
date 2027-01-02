// HearthCade platform Worker: web API, OAuth authorization server, MCP server, and static hosting
// for the web app, the SDK, the kits and the vendored Three.js build.
import { livePatrol } from './live-patrol';
// @ts-ignore plain JS module
import { auditRequest } from './project-audit';
import { refundNoticesDue, removalRefunds } from './refunds';
import { finishTakedowns } from './takedown';
import { readSaleCharges, retrySaleRisk } from './earnings';
import { dailyRisk, runRiskQueue } from './risk';
import { restoreDue } from './copyright';
import { phaseNotices as jamNotices } from './jams.js';
import { runJamAwardsTick, runJamJudgeTick } from './jam-prizes';
import { ensureDaily as ensureDailyChallenge, ensureWeekly as ensureWeeklyChallenge } from './challenges.js';
import { translateDue as jamTranslateDue } from './jam-i18n.js';
import { writeChecked } from './ai';
import { AuthorizationError, CimdFetchError, OAuthProvider, type ConsentDescription } from '@cloudflare/workers-oauth-provider';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { AppError, type Env, type User } from './env';
// @ts-ignore plain JS module
import { describeError } from './error-catalog.js';
import { loginIdOf, rateLimit, sessionToken, userFromRequest, type AppVariables } from './auth';
import { isAdminAccessSso } from './cf-access';
import { CONFIRM_WINDOW_MS, checkCode, confirmedUntil, markConfirmed, safeNext, startCode } from './email-auth';
import { checkFactorCode } from './two-factor';
import { sendAuthMail } from './auth-mail';
import { adCleanupStmts, runAdEvents } from './ads';
import { drainOutbox, notifyAdmins } from './mail';
import { announceQueues, pruneAlerts } from './admin-inbox';
import { gameBindings, rolloutRuntime } from './deploy';
import { pageIsolation, withIsolation } from './page-isolation';
import { eachStmt, purgeOldVersions, purgeRemovedGameData, retireIdlePreviews } from './cleanup';
import { reapDebugSessions } from './debug';
import { purgeOldFeedback } from './feedback';
import { dispatchGame, type Namespace } from './dispatch';
import { gameHostName, hostKind, matchGameRequest, pluginUiHost, type OutboundParams } from './hosting';
import { PLUGIN_UI_LABEL, PLUGIN_UI_PATH, pluginUiFrame, connectOrigins } from './plugin-ui';
import type {} from './sandbox/stage';
import { serveSharedGame } from './game-host';
import { CLOCK_HEADER } from './clock-ticket';
import { WorkerEntrypoint } from 'cloudflare:workers';
// @ts-ignore plain JS module
import { outboundDecision } from './runtime/outbound-worker.js';

import { runAiTriageQueues } from './ai-triage';
import { handleMcp } from './mcp/server';
import { listSelectableProjects, resolveAllowedProjects, type McpAuthProps, type SelectableProject } from './mcp/scope';
import { THREE_VERSION } from './generated/runtime-source';
import { getProject, getVersion } from './projects';
import { admin } from './routes/admin';
import { api, apiV1, retryStripeEvents, webhooks } from './routes/api';
import { handleV1Error, v1EnvelopeMiddleware } from './routes/api/shared';
import { toErrorEnvelope } from './contracts/errors';
import { DEVICE_GRANT, deviceApi, deviceOAuth, type TokenExchange } from './routes/device';
import { noruloApi, noruloToken } from './norulo';
import { rt } from './routes/rt';
import { social } from './routes/social';
import { follows } from './routes/follows';
// @ts-ignore plain JS module
import { creatorOf, followerCount } from './follows.js';
import { push } from './routes/push';
import { collab } from './routes/collab';
import { download, upload } from './routes/upload';
import { getSettings, applyCommissionChange } from './settings';
import { dayOf, esc, now, parseJson, readCapped, token } from './util';
import { GUIDES, SANDBOX_ROBOTS_TXT, adminRobotsTxt, bundlePage, categoryPage, collectionPage, creatorHomePage, creatorPage, creatorRobotsTxt, gamePage, guidePage, homePage, injectMeta, isNoindexPath, isPrivatePath, jamPage, llmsTxt, parseSiteVerification, robotsTxt, siteJsonLd, skillPage, staticPage, type PageMeta, type SitemapEntry } from './seo';
import { assistantApi } from './assistant';
import { supportApi } from './support';
import { resolveSiteOrigins, siteOfUrl, siteRedirectUrl, type Site, type SiteOrigins } from './sites';
import { GENRES, OPERATOR, TAGS, normalizeStoredTags } from './contracts/game';
import { embedHtml, embedLang, embedSize, oembed, shareDescription, slugFromUrl, type ShareGame } from './share';
import { onlineNow } from './analytics';
import { backfill, backfillIdentity } from './originality-check';
import { backfillMature } from './mature';
import { brandOrbGradient, TOKENS_CSS } from './contracts/tokens';
import { langTag, pageLang, TEXT } from './consent-text';
import type { Lang } from './contracts/langs';
// @ts-ignore plain JS module
import { handle as handleGame } from './runtime/game-worker.js';
// @ts-ignore plain JS module
import { GUEST_IDLE_DAYS, idleGuestCleanupStmts, verifierCleanupStmts } from './player-data.js';
// @ts-ignore plain JS module
import { claimedGuestCleanupStmts } from './session-binding.js';
// @ts-ignore plain JS module
import { oldSeatsStmt } from './match-seats.js';
// @ts-ignore plain JS module
import { cleanupStmts as socialCleanupStmts } from './social-rules.js';

import { recentStmt, refreshCatalog } from './catalog';
import { giftCleanupStmts } from './gifts';
import { CRON_AI, CRON_ANALYTICS, CRON_DAILY, CRON_MINUTE, CRON_MONEY, ensurePicks, oldPicksStmt, runJob, type JobResult } from './rankings';
import { acquire as acquireLease, release as releaseLease, renew as renewLease } from './locks';
import { engagementClearStmt, engagementStmt, graduate, tuneStmts } from './store-quality';
import { desktop } from './desktop';
export { GameRoom } from './room';
export { Matchmaker } from './matchmaker';
export { SharedMatch } from './shared-match';
export { BotFleet } from './bots';
export { Pipeline } from './pipeline';
import { reconcilePipelineJobs } from './pipeline';
import { drainPushOutbox } from './social';
export { SocialHub } from './social';
export { PlayClock, GameTally } from './clock-do';

type App = { Bindings: Env; Variables: AppVariables };
const app = new Hono<App>();
const originOf = (env: Env, req: Request) => resolveSiteOrigins(env, new URL(req.url)).play;

const WEBHOOK_PATHS = new Set([
  '/webhooks/stripe',
  '/api/stripe/webhook',
  '/api/v1/stripe/webhook',
  '/webhooks/gamejury',
  '/api/webhooks/gamejury',
  '/api/v1/webhooks/gamejury',
]);

// Machine endpoints that keep answering on the Worker's other hosts (workers.dev, www): game Workers deployed before a
// domain move call back to the address they were deployed with, and agents keep their configured MCP URL. None of them
// sets a cookie. Everything else (pages, cookie-session API) moves to its canonical site origin.
const MACHINE_PATHS = /^\/(webhooks\/|api\/(?:v1\/)?(?:rt|upload|download)\/|api\/(?:v1\/)?(?:stripe\/webhook|webhooks\/gamejury)$|mcp(\/|$)|oauth\/(token|register|norulo|device(\/token)?)$|\.well-known\/|sdk\/|kits\/|vendor\/|guides\/|templates\/|cli\/|__game\/)/;
const NON_PAGE_PATHS = /^\/(?:api\/|webhooks\/|assets\/|fonts\/|icons\/|download\/|embed\/|oembed$|authorize$|favicon\.(?:svg|ico)$|manifest\.webmanifest$|sw\.js$|offline\.html$|robots\.txt$|sitemap\.xml$|llms(?:-full)?\.txt$|google[0-9a-f]{16}\.html$)/;
export function canonicalRedirect(env: Pick<Env, 'PUBLIC_ORIGIN' | 'CREATOR_ORIGIN' | 'ADMIN_ORIGIN' | 'DEPLOY_DRIVER'>, url: URL, method = 'GET'): Response | null {
  if (MACHINE_PATHS.test(url.pathname)) return null;
  const origins = resolveSiteOrigins(env, url);
  const cur = siteOfUrl(url, origins);
  if (cur !== 'other' && ((method !== 'GET' && method !== 'HEAD') || NON_PAGE_PATHS.test(url.pathname))) return null;
  // Admin SPA paths (including /jams and /helpdesk, OPS-7) stay on the admin site instead of redirecting to Play.
  if (cur === 'admin' && ADMIN_PATHS.test(url.pathname.replace(/\/+$/, '') || '/')) return null;
  const to = siteRedirectUrl(url, origins);
  if (!to || to === url.href) return null;
  return new Response(null, { status: 308, headers: { location: to, 'cache-control': 'no-store' } });
}

app.onError((e, c) => {
  const path = new URL(c.req.url).pathname;
  if (path.startsWith('/api/v1/')) return handleV1Error(e, c);
  // key and params: which message this is and the values in it (src/error-catalog.js), so the web app can show it in
  // the reader's language; error stays the English text that agents and older pages read
  if (e instanceof AppError) return c.json({ error: e.message, code: e.code, hint: e.hint, ...((e as AppError & { fields?: unknown }).fields ? { fields: (e as AppError & { fields?: unknown }).fields } : {}), ...describeError(e.message) }, e.status as any);
  // A burst the database cannot take right now (D1 refuses work over a 10-second window): the page retries in a moment
  // (web/src/lib.tsx api), so a rush of players turns into a short wait instead of an error.
  if (/D1 DB is overloaded|D1_ERROR: .*(overloaded|Too many requests)/i.test(String((e as Error)?.message || ''))) {
    console.warn('busy', c.req.method, path);
    c.header('retry-after', '1');
    return c.json({ error: 'The platform is very busy right now. Try again in a moment.', code: 'busy', key: 'platform.busy', params: {} }, 503);
  }
  // the message first: Workers Logs keep an Error's stack but not always its message
  console.error('unhandled', c.req.method, path, String((e as Error)?.message || e), (e as Error)?.stack);
  return c.json({ error: 'Something went wrong on our side.', code: 'internal', key: 'platform.internal', params: {} }, 500);
});

const MAX_GAME_OUTBOUND_BODY_BYTES = 4 * 1024 * 1024;

function platformCsp(opts: {
  site: Site;
  env?: Partial<Pick<Env, 'GAME_HOST'>>;
  https?: boolean;
  nonce?: string;
  omitFormAction?: boolean;
  wasmUnsafeEval?: boolean;
}): string {
  const { site, env, https = false, nonce = '', omitFormAction = false, wasmUnsafeEval = false } = opts;
  const rawGameHost = String(env?.GAME_HOST || 'hearthcade.app').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '') || 'hearthcade.app';
  const gameHostNoPort = rawGameHost.replace(/:\d+$/, '');
  const wsScheme = https ? 'wss:' : 'wss: ws:';
  const devHttp = https ? '' : ` http://*.${gameHostNoPort}:* http://localhost:* http://127.0.0.1:*`;
  const gameFrameSrc = `https://*.${rawGameHost}${devHttp}`;
  const isCreator = site === 'creator';
  const isAdmin = site === 'admin';
  const norulo = isCreator ? ' https://norulo.com https://*.norulo.com' : '';
  const scriptSrc = [
    "'self'",
    'https://challenges.cloudflare.com',
    ...(nonce ? [`'nonce-${nonce}'`] : []),
    ...(isCreator || wasmUnsafeEval ? ["'wasm-unsafe-eval'"] : []),
    ...(isCreator ? ['https://norulo.com', 'https://*.norulo.com'] : []),
  ].join(' ');
  const connectSrc = isAdmin
    ? `'self' ${wsScheme} https://challenges.cloudflare.com${https ? '' : ' http://localhost:* http://127.0.0.1:*'}`
    : `'self' ${wsScheme} https://challenges.cloudflare.com${norulo}${devHttp}`;
  const frameSrc = isAdmin
    ? 'https://challenges.cloudflare.com'
    : `'self' https://challenges.cloudflare.com ${gameFrameSrc}${norulo}`;
  return [
    "default-src 'self'",
    `script-src ${scriptSrc}`,
    "worker-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' blob: data: https:",
    "media-src 'self' blob: data: https:",
    "font-src 'self' data:",
    `connect-src ${connectSrc}`,
    `frame-src ${frameSrc}`,
    "object-src 'none'",
    "base-uri 'self'",
    ...(omitFormAction ? [] : ["form-action 'self'"]),
    `frame-ancestors ${isAdmin ? "'none'" : "'self'"}`,
  ].join('; ');
}

app.use('*', async (c, next) => {
  const url = new URL(c.req.url);
  const sites = resolveSiteOrigins(c.env, url);
  const raw = siteOfUrl(url, sites);
  const site: Site = raw === 'other' ? 'play' : raw;
  c.set('origin', sites.play);
  c.set('reqOrigin', url.origin);
  c.set('site', site);
  c.set('sites', sites);
  await next();
  if (site === 'admin' && c.res.status !== 101) {
    const setAdminHeaders = (h: Headers) => {
      h.set('x-frame-options', 'DENY');
      const existingCsp = h.get('content-security-policy') || '';
      if (!existingCsp.includes("'nonce-") || !existingCsp.includes("frame-ancestors 'none'")) {
        h.set('content-security-policy', platformCsp({
          site: 'admin',
          env: c.env,
          https: url.protocol === 'https:',
          wasmUnsafeEval: url.pathname.startsWith('/assets/'),
        }));
      }
      h.set('x-content-type-options', 'nosniff');
      h.set('referrer-policy', 'no-referrer');
      h.set('x-robots-tag', 'noindex, nofollow');
      h.set('permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=()');
      if (url.protocol === 'https:') h.set('strict-transport-security', 'max-age=31536000; includeSubDomains');
      if (!/^\/(?:assets|fonts|icons)\//.test(url.pathname)) h.set('cache-control', 'no-store');
    };
    try {
      setAdminHeaders(c.res.headers);
    } catch {
      // env.ASSETS.fetch() / Response.redirect() carry immutable Headers in workerd: clone before mutating.
      const h = new Headers(c.res.headers);
      setAdminHeaders(h);
      c.res = new Response(c.res.body, { status: c.res.status, statusText: c.res.statusText, headers: h });
    }
  }
});

// Cryptographically verified provider webhooks (no session cookies, exempted from CSRF).
app.route('/webhooks', webhooks);

// In-game runtime API and curl uploads: token-authenticated, cross-origin, no cookies involved.
app.route('/api/rt', rt);
app.route('/api/v1/rt', rt);
app.route('/api/upload', upload);
app.route('/api/v1/upload', upload);
app.route('/api/download', download);   // pull_version's curl downloads of a version or the workspace
app.route('/api/v1/download', download);

const ADMIN_ALLOWED_API = /^\/api(?:\/v1)?\/(?:admin(?:\/|$)|config$|me(?:\/prefs)?$|claim-admin$|media\/|account(?:\/|$)|clips\/[^/]+(?:\/(?:hidden|view))?$|levels\/[^/]+(?:\/hidden)?$|auth\/(?:login(?:\/(?:verify|code))?|passkey\/(?:options|login)|logout|sessions\/end-others)$)/;
const apiNotFound = (c: Context<App>, path: string) =>
  path.startsWith('/api/v1/')
    ? c.json(toErrorEnvelope(new AppError(404, 'Not found', 'not_found'), { catalog: { key: 'platform.not_found_api', params: {} } }).body, 404)
    : c.json({ error: 'Not found', code: 'not_found', key: 'platform.not_found_api', params: {} }, 404);

// Everything else under /api uses the session cookie. Mutations must come from our own pages.
app.use('/api/*', async (c, next) => {
  const m = c.req.method, path = new URL(c.req.url).pathname;
  const site = c.get('site'), sites = c.get('sites');
  if (sites.split) {
    if (site !== 'admin' && (path === '/api/admin' || path.startsWith('/api/admin/') || path === '/api/v1/admin' || path.startsWith('/api/v1/admin/'))) {
      return apiNotFound(c, path);
    }
    if (site === 'admin' && !ADMIN_ALLOWED_API.test(path)) {
      return apiNotFound(c, path);
    }
  }
  const strictAdmin = site === 'admin' || path === '/api/admin' || path.startsWith('/api/admin/') || path === '/api/v1/admin' || path.startsWith('/api/v1/admin/');
  if (m !== 'GET' && m !== 'HEAD' && !WEBHOOK_PATHS.has(path)) {
    const o = c.req.header('origin'), fetchSite = c.req.header('sec-fetch-site');
    if (strictAdmin) {
      if (o && o !== c.get('reqOrigin')) throw new AppError(403, 'Cross-site request refused.', 'csrf');
      if (fetchSite && fetchSite !== 'same-origin') throw new AppError(403, 'Cross-site request refused.', 'csrf');
      if (!o && fetchSite !== 'same-origin' && (path.startsWith('/api/admin') || path.startsWith('/api/v1/admin') || sessionToken(c.req.raw, site, sites.split ? sites.rootDomain : undefined))) {
        throw new AppError(403, 'Cross-site request refused.', 'csrf');
      }
    } else {
      const trusted = o && (o === c.get('reqOrigin') || o === sites.play || o === sites.creator);
      if (o && !trusted) throw new AppError(403, 'Cross-site request refused.', 'csrf');
      // A browser always says where a cookie-carrying mutation comes from; one that says neither is refused.
      if (!o && sessionToken(c.req.raw, site, sites.split ? sites.rootDomain : undefined) && fetchSite !== 'same-origin' && fetchSite !== 'none') throw new AppError(403, 'Cross-site request refused.', 'csrf');
    }
  }
  // The creator assistant reads as the person (assistant/src/agent.ts): it may GET, and keep a drafted reply to a buyer,
  // never anything else. The header only ever narrows what a request may do.
  if (c.req.header('x-hearthcade-assistant') && m !== 'GET' && m !== 'HEAD' && !(m === 'PUT' && /^\/api(?:\/v1)?\/console\/purchase-help\/[A-Za-z0-9_-]+\/draft$/.test(path))) {
    throw new AppError(403, 'The assistant can only read, and draft replies for you to send.', 'assistant_read_only');
  }
  // The player assistant reads only the player's side: never the Creator Console, never a draft. Any value but
  // "creator" counts as the player assistant, so a missing role narrows, never widens.
  if (c.req.header('x-hearthcade-assistant') && c.req.header('x-hearthcade-assistant') !== 'creator' && /^\/api(?:\/v1)?\/(?:console|admin|norulo|collab)(?:\/|$)/.test(path)) {
    throw new AppError(403, 'The player assistant cannot read that.', 'assistant_scope');
  }
  // A ticketed play-clock check-in (every 30 s per open game) needs no sign-in lookup: the route reads its ticket instead.
  const ticketed = m === 'POST' && c.req.header(CLOCK_HEADER) && /^\/api(?:\/v1)?\/plays\/[^/]+\/seen$/.test(path);
  c.set('user', WEBHOOK_PATHS.has(path) || ticketed ? null : await userFromRequest(c.env, c.req.raw, site));
  await next();
});
// the project activity log: console changes by a project's owner or members (src/project-audit.ts)
app.use('/api/*', auditRequest);
app.use('/api/v1/*', v1EnvelopeMiddleware);

// Versioned REST API v1 (enveloped JSON + OpenAPI 3.1)
app.route('/api/v1/admin', admin);
app.route('/api/v1/device', deviceApi);
app.route('/api/v1/social', social);
app.route('/api/v1/push', push);
app.route('/api/v1/collab', collab);
app.route('/api/v1/assistant', assistantApi);
app.route('/api/v1/support', supportApi);
app.route('/api/v1', follows);
app.route('/api/v1', apiV1);
app.all('/api/v1/*', (c) => apiNotFound(c, new URL(c.req.url).pathname));

// Legacy /api/* surface preserved without envelope changes
app.route('/api/admin', admin);
app.route('/api/device', deviceApi);
app.route('/api/social', social);
app.route('/api/push', push);
app.route('/api/norulo', noruloApi);   // the workbench: open a Norulo bench session for the signed-in creator (src/norulo.ts)
app.route('/api/collab', collab);   // working together on a game: people, branches, change requests (src/routes/collab.ts)
app.route('/api/assistant', assistantApi);
app.route('/api/support', supportApi);   // support requests: written on the site, answered from Admin, Support (src/support.ts)   // the creator assistant on the Creator site (src/assistant.ts, assistant/)
app.route('/api', follows);   // creator profiles, following, the notification bell (src/routes/follows.ts)
app.route('/api', api);
app.route('/download/desktop', desktop);   // the desktop app's installers and updater manifest (src/desktop.ts)
app.all('/api/*', (c) => apiNotFound(c, new URL(c.req.url).pathname));

// Device sign-in for agents that cannot open a browser. Tokens come from the provider's own token endpoint.
const exchange: TokenExchange = async (env, ctx, origin, form) => {
  const s = await getSettings(env);
  return provider(origin, s.oauth_access_ttl_s, s.oauth_grant_ttl_s).fetch(new Request(`${origin}/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString() }), env, ctx);
};
app.route('/oauth/device', deviceOAuth(exchange));
// The workbench (a Norulo bench): Norulo's token exchange for the hearthcade MCP server (src/norulo.ts).
app.route('/oauth/norulo', noruloToken(exchange));
// Platform-hosted modules that games import cross-origin.
app.get('/:kind{sdk|kits|vendor|guides|templates}/*', async (c) => {
  const r = await c.env.ASSETS.fetch(c.req.raw);
  const path = new URL(c.req.url).pathname;
  if (!r.ok && r.status !== 304 || (r.headers.get('content-type') || '').includes('text/html') && !path.endsWith('.html')) return c.text('Not found', 404, { 'access-control-allow-origin': '*' });
  const h = new Headers(r.headers);
  h.set('access-control-allow-origin', '*');
  h.set('cross-origin-resource-policy', 'cross-origin');
  h.set('cache-control', path.startsWith('/vendor/') ? 'public, max-age=31536000, immutable' : 'public, max-age=300');
  if (path.startsWith('/guides/') && path.endsWith('.md') && r.status === 200) { // readable in a browser tab, with the placeholders filled in
    h.set('content-type', 'text/plain; charset=utf-8'); h.delete('content-length'); h.delete('etag');
    if (c.get('site') !== 'admin' && (typeof __HC_STAGE__ === 'undefined' || __HC_STAGE__ !== 'sandbox')) {
      h.set('link', `<${c.get('origin')}${path}>; rel="canonical"`);
    }
    return new Response((await r.text()).replaceAll('{{ORIGIN}}', c.get('origin')).replaceAll('{{THREE}}', THREE_VERSION).replaceAll('{{TARGET}}', String((await getSettings(c.env)).craft_target)), { headers: h });
  }
  return new Response(r.body, { status: r.status, headers: h });
});

// Local driver (wrangler dev): serve games from this Worker with the exact runtime the deployed Workers use, through
// the same dispatch code the Workers for Platforms dispatch Worker runs, with this namespace standing in for the real one.
app.all('/__game/:pid/:env/*', async (c) => {
  const m = hostKind(c.env) === 'local' ? matchGameRequest(c.env, new URL(c.req.url)) : null;
  if (!m || !m.script) return c.text('Not found', 404);
  const route = m, env = c.env, origin = c.get('origin'), ctx = c.executionCtx;
  const local: Namespace = {
    get: () => ({
      fetch: async (req: Request) => {
        const p = await getProject(env, route.pid);
        const n = p && p.status !== 'removed' ? (route.env === 'live' ? ((p.status === 'live' || (p.status === 'offline' && !!p.owners_only && !p.copyright_hold)) ? p.live_version : null) : p.preview_version) : null;
        const v = p && n ? await getVersion(env, p.id, n) : null;
        if (!p || !v) throw new Error(`Worker not found: ${route.script}`);
        const fake = { FILES: env.FILES, ...(await gameBindings(env, origin, p, v, route.env)) };
        return handleGame(req, fake, ctx, route.base);
      },
    }),
  };
  return dispatchGame(c.req.raw, env, local, await getSettings(env), m, origin);
});

// ----- OAuth consent ---------------------------------------------------------------------------
// Server-rendered pages use the shared generic design tokens without a site-specific accent.
const PAGE_CSS = `*,*::before,*::after{box-sizing:border-box}html,body{min-height:100%;margin:0;background:var(--paper);color:var(--text);font:400 var(--fs-md,15.5px)/1.6 var(--font-sans);-webkit-font-smoothing:antialiased}
body{min-height:100svh;display:grid;place-items:center;padding:24px 16px 48px}
main{width:min(520px,100%);display:grid;grid-template-columns:minmax(0,1fr);gap:24px;background:var(--surface);border-radius:var(--r-2xl,28px);padding:clamp(20px,5vw,36px);box-shadow:var(--shadow-2);overflow-wrap:anywhere}
.consent-top{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px}
.mark{display:inline-flex;align-items:center;gap:10px;font:800 20px/1.15 var(--font-sans);letter-spacing:-.04em;color:var(--text)}
.mark i{display:inline-block;width:26px;height:26px;flex:none;border-radius:50%;background:var(--brand-orb)}
.theme{display:flex;flex:none;padding:4px;border-radius:999px;background:var(--fill)}
.theme button{display:grid;place-items:center;width:36px;height:36px;padding:0;border:0;border-radius:999px;background:transparent;color:var(--text-2);cursor:pointer}
.theme button:hover{color:var(--text)}.theme button[aria-pressed=true]{background:var(--surface);color:var(--text);box-shadow:var(--shadow-1)}
.theme svg{width:17px;height:17px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round}
.consent-apps{display:flex;align-items:center;justify-content:center;gap:14px;padding:8px 0}
.consent-app{width:72px;height:72px;border-radius:22px;display:grid;place-items:center;background:var(--ink);color:var(--on-ink);font:800 24px/1 var(--font-mono)}
.consent-app:last-child{background:var(--fill);color:var(--text)}
.consent-dots{display:flex;gap:6px}.consent-dots i{width:6px;height:6px;border-radius:50%;background:var(--text-3)}
.consent-heading{display:grid;gap:12px;text-align:center}
.consent-foot{text-align:center}
h1{font:760 var(--fs-2xl,24px)/1.2 var(--font-sans);letter-spacing:-.02em;margin:0;text-wrap:balance}
p{margin:0;color:var(--text-2)}strong{color:var(--text);font-weight:650}
ul.can{margin:0;padding:0;list-style:none;display:grid;gap:4px;font-size:14px}
ul.can li{display:grid;grid-template-columns:16px minmax(0,1fr);gap:12px;align-items:center;min-height:44px;padding:8px 14px;border-radius:var(--r-md);background:var(--fill);color:var(--text)}
ul.can li::before{content:"";width:6px;height:10px;margin:auto;border:solid var(--good);border-width:0 2px 2px 0;transform:rotate(45deg)}
.warn{background:rgb(var(--bad-rgb) / .1);border-radius:var(--r-md,14px);padding:14px 16px;color:var(--text);font-weight:550;font-size:14px}
.web-only{font-size:13.5px;padding:12px 14px;background:var(--fill);border-radius:var(--r-md,14px);color:var(--text-2)}
.scope{display:grid;gap:10px;padding:16px;background:var(--fill);border-radius:var(--r-lg,18px)}
.scope-h{font:700 13.5px/1.3 var(--font-sans);color:var(--text)}
.scope-opt{display:flex;align-items:flex-start;gap:12px;padding:12px 14px;border-radius:var(--r-md,14px);background:var(--surface);cursor:pointer;transition:background-color var(--dur-fast),box-shadow var(--dur-fast)}
.scope-opt:hover{background:var(--rise)}
.scope-opt:has(input:checked){box-shadow:inset 0 0 0 2px var(--text)}
.scope-opt input{margin-top:3px;accent-color:var(--text);flex:none}
.scope-opt b{display:block;font-size:14.5px;color:var(--text)}.scope-opt span{display:block;font-size:13px;color:var(--text-2);line-height:1.45}
.proj-box{display:grid;gap:10px;margin-top:4px;padding-top:12px;border-top:1px solid var(--line)}
.proj-box[hidden]{display:none}
.proj-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.proj-search{flex:1 1 160px;min-width:0;height:40px;padding:0 12px;border-radius:10px;border:0;background:var(--surface);color:var(--text);font:400 14px/1 var(--font-sans)}
.proj-search:focus-visible{outline:none;box-shadow:0 0 0 2px var(--focus-ring)}
.proj-act{display:flex;align-items:center;flex-wrap:wrap;gap:8px;font-size:13px;color:var(--text-2)}
.proj-act button{all:unset;cursor:pointer;color:var(--text);font-weight:650;padding:2px 6px;border-radius:6px}.proj-act button:hover{background:var(--fill-2)}
.proj-list{display:grid;gap:6px;max-height:240px;overflow:auto;padding-right:2px}
.proj-item{display:grid;grid-template-columns:auto minmax(0,1fr) auto;align-items:center;gap:2px 10px;padding:9px 12px;border-radius:12px;background:var(--surface);cursor:pointer;font-size:14px}
.proj-item[hidden]{display:none}
.proj-item:hover{background:var(--rise)}
.proj-item input{grid-row:span 2;accent-color:var(--text)}
.proj-name{font-weight:650;color:var(--text)}
.proj-slug{grid-column:2;grid-row:2;font:400 12px/1.3 var(--font-mono);color:var(--text-3)}
.proj-st{grid-column:3;grid-row:1/span 2;font:650 11.5px/1 var(--font-sans);padding:4px 8px;border-radius:999px;background:var(--fill);color:var(--text-2)}
.proj-st.live{background:rgb(var(--good-rgb) / .14);color:var(--good)}
.proj-pager{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:13px;color:var(--text-2)}
.proj-pager[hidden]{display:none}
.proj-pager button{all:unset;cursor:pointer;padding:6px 12px;border-radius:8px;background:var(--surface);color:var(--text);font:650 12.5px/1 var(--font-sans)}
.proj-pager button:disabled{opacity:.4;cursor:default}
.scope-err{font-size:13px;color:var(--bad);font-weight:600}.scope-err[hidden]{display:none}
form{display:grid;grid-template-columns:minmax(0,1fr);gap:14px}
.row{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin-top:4px}
.row button{min-height:var(--btn-h-lg,52px);padding:8px 12px;border:0;border-radius:var(--r-btn,999px);font:650 15px/1.2 var(--font-sans);cursor:pointer;background:var(--fill);color:var(--text);transition:background-color var(--dur-fast),transform var(--dur-fast)}
.row button:only-child{grid-column:1/-1}
.row button:hover:not(:disabled){background:var(--fill-2)}.row button:active:not(:disabled){transform:scale(.98)}
.row button.go{background:var(--ink);color:var(--on-ink)}.row button.go:hover:not(:disabled){opacity:.9}
.row button:disabled{opacity:.45;cursor:not-allowed}
small{display:block;color:var(--text-3);font-size:13px}:focus-visible{outline:3px solid var(--focus-ring);outline-offset:3px}
input[name=code]{display:block;width:100%;height:56px;margin:8px 0 16px;padding:0 16px;border:0;border-radius:14px;background:var(--fill);color:var(--text);font:700 22px/1 var(--font-mono,monospace);letter-spacing:.25em;text-align:center}
input[name=code]:focus-visible{outline:none;background:var(--surface);box-shadow:0 0 0 3px var(--focus-ring)}
.err{color:var(--bad);font-weight:600}`;
// The same start-up line as the web app: the visitor's chosen theme, or the system's.
const themeCookieName = () => (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox' ? 'gcp_sbx_theme' : 'gcp_theme');
const themeJs = () => {
  const ck = themeCookieName();
  return `try{var ls=localStorage.getItem('gcp.theme'),ms=document.cookie.match(/(?:^|;\\s*)${ck}=(day|night)(?:;|$)/g),c=ms&&ms.length?ms[ms.length-1].match(/=(day|night)/):null,t=ls==='day'||ls==='night'?ls:c?c[1]:null;document.documentElement.dataset.theme=t==='day'||t==='night'?t:matchMedia('(prefers-color-scheme: dark)').matches?'night':'day'}catch(e){document.documentElement.dataset.theme='day'}`;
};
function page(title: string, body: string, lang: Lang = 'en', nonce = ''): string {
  return `<!doctype html><html lang="${langTag(lang)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title><link rel="icon" href="/favicon.svg" type="image/svg+xml"><script${nonce ? ` nonce="${esc(nonce)}"` : ''}>${themeJs()}</script>
<style>${TOKENS_CSS}${PAGE_CSS}</style></head><body><main>${body}</main></body></html>`;
}

const CONSENT_SCOPE_JS = `(function(){
  var f=document.getElementById('consent-form');if(!f)return;
  var box=document.getElementById('proj-box'),allow=document.getElementById('btn-allow'),err=document.getElementById('scope-err');
  var countEl=document.getElementById('proj-count'),search=document.getElementById('proj-search');
  var pager=document.getElementById('proj-pager'),prev=document.getElementById('proj-prev'),next=document.getElementById('proj-next'),pageInfo=document.getElementById('proj-page-info');
  var items=[].slice.call(f.querySelectorAll('.proj-item')),checks=[].slice.call(f.querySelectorAll('input[name="project_ids"]'));
  var selRadio=f.querySelector('input[name="project_scope"][value="selected"]'),allRadio=f.querySelector('input[name="project_scope"][value="all"]');
  var PER=8,cur=1,tpl=countEl?countEl.getAttribute('data-tpl')||'{n}':'{n}';
  function matched(){var q=search?search.value.trim().toLowerCase():'';return items.filter(function(el){return !q||(el.getAttribute('data-q')||'').indexOf(q)!==-1;});}
  function renderList(){
    var m=matched(),pages=Math.max(1,Math.ceil(m.length/PER));if(cur>pages)cur=pages;
    var s=(cur-1)*PER,e=s+PER;
    items.forEach(function(el){el.hidden=true;});
    m.slice(s,e).forEach(function(el){el.hidden=false;});
    if(pager){pager.hidden=pages<=1;if(prev)prev.disabled=cur<=1;if(next)next.disabled=cur>=pages;if(pageInfo)pageInfo.textContent=cur+' / '+pages;}
  }
  function sync(){
    var scoped=!!(selRadio&&selRadio.checked);
    if(box)box.hidden=!scoped;
    var n=checks.filter(function(c){return c.checked;}).length;
    if(countEl)countEl.textContent=tpl.replace('{n}',String(n));
    if(err)err.hidden=!scoped||n>0;
    if(allow)allow.disabled=scoped&&n===0;
    if(scoped)renderList();
  }
  if(allRadio)allRadio.addEventListener('change',sync);
  if(selRadio)selRadio.addEventListener('change',sync);
  checks.forEach(function(c){c.addEventListener('change',function(){if(c.checked&&selRadio)selRadio.checked=true;sync();});});
  if(search)search.addEventListener('input',function(){cur=1;renderList();});
  var selAll=document.getElementById('proj-all'),clr=document.getElementById('proj-clear');
  if(selAll)selAll.addEventListener('click',function(){matched().forEach(function(el){var c=el.querySelector('input');if(c)c.checked=true;});sync();});
  if(clr)clr.addEventListener('click',function(){checks.forEach(function(c){c.checked=false;});sync();});
  if(prev)prev.addEventListener('click',function(){if(cur>1){cur--;renderList();}});
  if(next)next.addEventListener('click',function(){cur++;renderList();});
  sync();
})();`;

// Confirming with a passkey on the consent page: the same calls as the web app's confirm dialog (web/src/confirm.tsx),
// then back to the consent. `back` is a same-site /authorize path, embedded as a JSON string.
const CONSENT_PASSKEY_JS = (back: string) => `(function(){
var b=document.getElementById('pk-go'),e=document.getElementById('pk-err'),back=${JSON.stringify(back).replace(/</g, '\\u003c')};
var tb=function(s){var x=atob(s.replace(/-/g,'+').replace(/_/g,'/')+'==='.slice((s.length+3)%4));return Uint8Array.from(x,function(c){return c.charCodeAt(0);});};
var tu=function(a){if(!a)return null;var s='';new Uint8Array(a).forEach(function(c){s+=String.fromCharCode(c);});return btoa(s).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');};
var post=function(p,body){return fetch('/api'+p,{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify(body)}).then(function(r){if(!r.ok)throw new Error('refused');return r.json();});};
if(!window.PublicKeyCredential||!navigator.credentials){b.disabled=true;e.hidden=false;return;}
b.addEventListener('click',function(){
  b.disabled=true;
  post('/auth/passkey/options',{purpose:'confirm'}).then(function(o){
    return navigator.credentials.get({publicKey:{challenge:tb(o.challenge),rpId:o.rpId,timeout:o.timeout,userVerification:o.userVerification,allowCredentials:(o.allowCredentials||[]).map(function(d){return {type:'public-key',id:tb(d.id),transports:d.transports};})}});
  }).then(function(c){
    if(!c)throw new Error('cancelled');var r=c.response;
    return post('/account/confirm/passkey',{credential:{id:c.id,type:c.type,response:{clientDataJSON:tu(r.clientDataJSON),authenticatorData:tu(r.authenticatorData),signature:tu(r.signature),userHandle:tu(r.userHandle)}}});
  }).then(function(){location.href=back;},function(){b.disabled=false;});
});
})();`;
const consentThemeJs = () => {
  const ck = themeCookieName();
  return `(function(){
  var root=document.documentElement,buttons=document.querySelectorAll('[data-set-theme]');
  function sync(){buttons.forEach(function(button){button.setAttribute('aria-pressed',String(button.dataset.setTheme===root.dataset.theme));});}
  buttons.forEach(function(button){button.addEventListener('click',function(){
    var theme=button.dataset.setTheme;root.dataset.theme=theme;sync();
    try{localStorage.setItem('gcp.theme',theme);}catch(e){}
    var domain=/^(?:(?:www|creator)\\.)?hearthcade\\.com$/.test(location.hostname)?'; domain=.hearthcade.com':'';
    var secure=location.protocol==='https:'?'; secure':'';
    document.cookie='${ck}='+theme+'; path=/; samesite=lax; max-age=31536000'+domain+secure;
  });});
  sync();
})();`;
};

function consentPage(brand: string, site: Site, d: ConsentDescription, handle: string, user: User, days: number, lang: Lang, projects: SelectableProject[], nonce = ''): string {
  const T = TEXT[lang], app = esc(d.clientName);
  const who = d.clientDomain ? T.publishedBy(esc(d.clientDomain)) : T.unverified;
  const countTpl = esc(T.scopeSelectedCount(0).replace('0', '{n}'));
  const scopeSection = projects.length > 0 ? `<div class="scope">
<div class="scope-h">${esc(T.scopeHeading)}</div>
<label class="scope-opt"><input type="radio" name="project_scope" value="all" checked><div><b>${esc(T.scopeAll)}</b><span>${esc(T.scopeAllHint)}</span></div></label>
<label class="scope-opt"><input type="radio" name="project_scope" value="selected"><div><b>${esc(T.scopeSelected)}</b><span>${esc(T.scopeSelectedHint)}</span></div></label>
<div class="proj-box" id="proj-box" hidden>
  <div class="proj-bar">
    ${projects.length > 6 ? `<input type="search" class="proj-search" id="proj-search" placeholder="${esc(T.scopeSearch)}" aria-label="${esc(T.scopeSearch)}">` : ''}
    <div class="proj-act"><span id="proj-count" data-tpl="${countTpl}">${esc(T.scopeSelectedCount(0))}</span><button type="button" id="proj-all">${esc(T.scopeSelectAll)}</button><button type="button" id="proj-clear">${esc(T.scopeClear)}</button></div>
  </div>
  <div class="proj-list">${projects.map((p) => {
    const st = T.statusLabels[p.status] || p.status;
    return `<label class="proj-item" data-q="${esc((p.title + ' ' + p.slug).toLowerCase())}"><input type="checkbox" name="project_ids" value="${esc(p.id)}"><span class="proj-name">${esc(p.title)}</span><span class="proj-slug">${esc(p.slug)}</span><span class="proj-st ${p.status === 'live' ? 'live' : ''}">${esc(st)}</span></label>`;
  }).join('')}</div>
  <div class="proj-pager" id="proj-pager" hidden><button type="button" id="proj-prev">‹ ${esc(T.scopePrev)}</button><span id="proj-page-info">1 / 1</span><button type="button" id="proj-next">${esc(T.scopeNext)} ›</button></div>
  <div class="scope-err" id="scope-err" hidden>${esc(T.scopePickOne)}</div>
</div>
</div>` : `<input type="hidden" name="project_scope" value="all"><small>${esc(T.scopeNoProjects)}</small>`;
  const [themeLabel, day, night] = T.theme;
  const orbStyle = site === 'creator' ? ` style="--brand-orb:${brandOrbGradient('creator')}"` : '';
  return page(T.connect(d.clientName), `<header class="consent-top">
  <span class="mark"><i aria-hidden="true"${orbStyle}></i>${esc(brand)}</span>
  <div class="theme" role="group" aria-label="${esc(themeLabel)}">
    <button type="button" data-set-theme="day" aria-label="${esc(day)}" aria-pressed="false"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/></svg></button>
    <button type="button" data-set-theme="night" aria-label="${esc(night)}" aria-pressed="false"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20.9 13.1a9 9 0 1 1-10-10 7 7 0 0 0 10 10Z"/></svg></button>
  </div>
</header>
<div class="consent-apps" aria-hidden="true"><span class="consent-app">&gt;_</span><span class="consent-dots"><i></i><i></i><i></i></span><span class="consent-app">H</span></div>
<div class="consent-heading"><h1>${T.heading(app)}</h1>
<p>${T.signedInAs(esc(user.name), esc(user.email))}</p></div>
<ul class="can">${T.can.map((c) => `<li>${c}</li>`).join('')}</ul>
<p>${who} ${T.sentTo(esc(d.redirectHost))}</p>
${d.redirectIsLoopback ? `<div class="warn"><strong>${T.loopback[0]}</strong> ${T.loopback[1]}</div>` : ''}
<p>${T.cannot}</p>
<p class="web-only">${T.webOnly}</p>
<form method="post" id="consent-form"><input type="hidden" name="handle" value="${esc(handle)}">
${scopeSection}
<div class="row"><button name="decision" value="deny">${T.deny}</button><button class="go" id="btn-allow" name="decision" value="approve">${T.allow}</button></div></form>
<small class="consent-foot">${T.expires(days)}</small><script${nonce ? ` nonce="${esc(nonce)}"` : ''}>${consentThemeJs()}${CONSENT_SCOPE_JS}</script>`, lang, nonce);
}

const SEND_CONFIRM_TEXT: Record<Lang, { prompt: (e: string) => string; sendBtn: string; resendBtn: string; badCode: string }> = {
  en: {
    prompt: (e) => `We will email a 6-digit code to <strong>${e}</strong> to confirm it is you before connecting this agent.`,
    sendBtn: 'Send confirmation code',
    resendBtn: 'Send a new code',
    badCode: 'That code is not right or has expired.',
  },
  zh: {
    prompt: (e) => `在连接此智能体之前，我们将向 <strong>${e}</strong> 发送 6 位验证码以确认是你本人。`,
    sendBtn: '发送验证码',
    resendBtn: '重新发送验证码',
    badCode: '验证码不正确或已过期。',
  },
  'zh-TW': {
    prompt: (e) => `在連接此 AI 代理前，我們將寄送 6 位數驗證碼到 <strong>${e}</strong> 以確認是你本人。`,
    sendBtn: '寄送驗證碼',
    resendBtn: '重新寄送驗證碼',
    badCode: '驗證碼不正確或已過期。',
  },
  ja: {
    prompt: (e) => `このエージェントを接続する前にご本人確認のため、<strong>${e}</strong> に 6 桁のコードをお送りします。`,
    sendBtn: '確認コードを送信',
    resendBtn: '新しいコードを送信',
    badCode: 'コードが正しくないか期限切れです。',
  },
  ko: {
    prompt: (e) => `이 에이전트를 연결하기 전에 본인 확인을 위해 <strong>${e}</strong>(으)로 6자리 코드를 보냅니다.`,
    sendBtn: '확인 코드 보내기',
    resendBtn: '새 코드 보내기',
    badCode: '코드가 올바르지 않거나 만료되었습니다.',
  },
  es: {
    prompt: (e) => `Enviaremos un código de 6 dígitos a <strong>${e}</strong> para confirmar que eres tú antes de conectar este agente.`,
    sendBtn: 'Enviar código de confirmación',
    resendBtn: 'Enviar un código nuevo',
    badCode: 'Ese código no es correcto o ha caducado.',
  },
};

app.all('/authorize', async (c) => {
  const env = c.env, req = c.req.raw, oauth = env.OAUTH_PROVIDER, s = await getSettings(env), lang = pageLang(req), T = TEXT[lang], CT = SEND_CONFIRM_TEXT[lang];
  const nonce = token(16);
  const authCsp = platformCsp({
    site: c.get('site'),
    env,
    https: new URL(req.url).protocol === 'https:',
    nonce,
    omitFormAction: true,
  });
  const authHtml = (title: string, body: string, status = 200) =>
    c.html(page(title, body, lang, nonce), status as any, { 'content-security-policy': authCsp });
  try {
    const user = await userFromRequest(env, req);
    // Approving an agent gives it the whole account, so the sign-in proves it is the owner first, as for any sensitive
    // change (audit D10): a code to the account's email, checked here on the Worker's own page.
    const authSites = c.get('sites');
    const loginId = user ? await loginIdOf(req, c.get('site'), authSites?.split ? authSites.rootDomain : undefined) : null;
    // An account with a second factor confirms with it, not an emailed code, unless its owner chose the emailed code
    // (users.step_up; sanchai, 2026-12-14): the same rule as requireConfirmed in src/routes/api.ts.
    const hasPasskey = user ? !!(await env.DB.prepare('SELECT 1 FROM passkeys WHERE user_id = ? LIMIT 1').bind(user.id).first()) : false;
    const strong = !!user && (!!user.totp_enabled_at || hasPasskey);
    const byFactor = strong && user!.step_up !== 'email';
    const sbxSso = !!(user && typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox'
      && (await (await import('./sandbox/access')).isSandboxAccessSso(env, req, user, c.get('site'))));
    const mfaRow = !sbxSso && byFactor && loginId ? await env.DB.prepare('SELECT mfa_at FROM sessions WHERE id = ?').bind(loginId).first<{ mfa_at: number | null }>() : null;
    const confirmed = !user ? false : sbxSso ? true : byFactor ? !!mfaRow?.mfa_at && mfaRow.mfa_at + CONFIRM_WINDOW_MS > now() : (await confirmedUntil(env, loginId)) > 0;
    const askFactor = (back: string, bad: boolean) => authHtml(T.confirmTitle, `<h1>${T.confirmTitle}</h1>${bad ? `<p class="err">${T.factorBad}</p>` : ''}<p>${T.factorBody}</p>
${user!.totp_enabled_at ? `<form method="post"><input type="hidden" name="decision" value="totp"><input type="hidden" name="back" value="${esc(back)}">
<label>${T.factorCode} <input name="code" autocomplete="one-time-code" maxlength="20" required autofocus></label>
<div class="row"><button class="go">${T.confirmGo}</button></div></form>` : ''}
${hasPasskey ? `<div class="row"><button type="button" id="pk-go"${user!.totp_enabled_at ? '' : ' class="go"'}>${T.factorPasskey}</button></div><p class="err" id="pk-err" hidden>${T.factorNoPasskey}</p>
<script nonce="${esc(nonce)}">${CONSENT_PASSKEY_JS(back)}</script>` : ''}`, bad ? 401 : 200);
    const showSendConfirm = (back: string, errMsg = '', status = 200) => {
      if (byFactor) return askFactor(back, !!errMsg);
      return authHtml(T.confirmTitle, `<h1>${T.confirmTitle}</h1>${errMsg ? `<p class="err">${errMsg}</p>` : ''}<p>${CT.prompt(esc(user!.email))}</p>
<form method="post"><input type="hidden" name="decision" value="send_confirm"><input type="hidden" name="back" value="${esc(back)}">
<div class="row"><button class="go">${CT.sendBtn}</button></div></form><p class="consent-foot">${T.setupTip('/account#acct-security')}</p>`, status);
    };
    const showCodeForm = (back: string, challenge: string, bad: boolean) => authHtml(T.confirmTitle, `<h1>${T.confirmTitle}</h1>${bad ? `<p class="err">${CT.badCode}</p>` : ''}<p>${T.confirmBody(esc(user!.email))}</p>
<form method="post"><input type="hidden" name="decision" value="confirm"><input type="hidden" name="challenge" value="${esc(challenge)}"><input type="hidden" name="back" value="${esc(back)}">
<label>${T.confirmCode} <input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="8" required autofocus></label>
<div class="row"><button class="go">${T.confirmGo}</button></div></form>
<form method="post"><input type="hidden" name="decision" value="send_confirm"><input type="hidden" name="back" value="${esc(back)}">
<div class="row"><button>${CT.resendBtn}</button></div></form>
<p class="consent-foot">${T.setupTip('/account#acct-security')}</p>`, bad ? 401 : 200);
    const sendAndAskCode = async (back: string) => {
      if (byFactor) return askFactor(back, false);
      let challenge = '';
      try {
        await rateLimit(env, 'consentcode:' + user!.id, 5, 900);
        const r = await startCode(env, 'confirm', user!.email, user!.id);
        if (await sendAuthMail(env, user!.email, lang, { kind: 'confirm_code', name: user!.name, code: r.code! })) challenge = r.handle;
      } catch { /* too many codes: the form says to start again */ }
      if (!challenge) return authHtml(T.confirmTitle, `<h1>${T.confirmTitle}</h1><p>${T.startAgain}</p>`, 429);
      return showCodeForm(back, challenge, false);
    };
    if (req.method === 'POST') {
      if (!user) return authHtml(T.signInAgain, `<h1>${T.sessionEnded}</h1><p>${T.sessionEndedBody}</p>`, 401);
      const form = await req.formData(), handle = String(form.get('handle') || '');
      if (form.get('decision') === 'totp') {
        const back = String(form.get('back') || '');
        const safe = back.startsWith('/authorize?') && back.length <= 4000 ? back : null;
        if (!(await checkFactorCode(env, user.id, String(form.get('code') || '')))) return askFactor(safe || '/authorize', true);
        if (loginId) await markConfirmed(env, loginId, now(), true);
        if (!safe) return authHtml(T.cannotConnect, `<h1>${T.cannotContinue}</h1><p>${T.startAgain}</p>`, 400);
        return c.redirect(safe, 303);
      }
      if (form.get('decision') === 'send_confirm') {
        const back = String(form.get('back') || '');
        const safe = back.startsWith('/authorize?') && back.length <= 4000 ? back : null;
        if (!safe) return authHtml(T.cannotConnect, `<h1>${T.cannotContinue}</h1><p>${T.startAgain}</p>`, 400);
        return sendAndAskCode(safe);
      }
      if (form.get('decision') === 'confirm') {
        const back = String(form.get('back') || '');
        const safe = back.startsWith('/authorize?') && back.length <= 4000 ? back : null;
        if (byFactor) return askFactor(safe || '/authorize', false);   // an emailed code does not confirm an account with a second factor
        await rateLimit(env, 'consentcheck:' + user.id, 20, 900);
        const challenge = String(form.get('challenge') || '');
        const r = await checkCode(env, 'confirm', challenge, String(form.get('code') || ''));
        if (!r.ok || r.userId !== user.id) {
          if (!challenge || (!r.ok && r.reason === 'expired')) return showSendConfirm(safe || '/authorize', CT.badCode, 401);
          return showCodeForm(safe || '/authorize', challenge, true);
        }
        if (loginId) await markConfirmed(env, loginId);
        if (!safe) return authHtml(T.cannotConnect, `<h1>${T.cannotContinue}</h1><p>${T.startAgain}</p>`, 400);
        return c.redirect(safe, 303);
      }
      if (form.get('decision') !== 'approve') { const denied = await oauth.denyConsent(req, handle); return new Response(null, { status: 302, headers: denied.headers }); }
      if (!confirmed) return authHtml(T.cannotConnect, `<h1>${T.confirmTitle}</h1><p>${T.startAgain}</p>`, 403);
      const projectScope = String(form.get('project_scope') || 'all');
      const projectIds = projectScope === 'selected'
        ? await resolveAllowedProjects(env, user.id, form.getAll('project_ids').map(String))
        : null;
      const approved = await oauth.approveConsent(req, handle);
      const client = await oauth.lookupClient(approved.request.clientId).catch(() => null);
      const clientName = client?.clientName || 'agent';
      const { redirectTo } = await oauth.completeAuthorization({
        request: approved.request, userId: user.id,
        metadata: { client: clientName, ...(projectIds ? { projectIds } : {}) },
        scope: approved.request.scope,
        props: { userId: user.id, client: clientName, ...(projectIds ? { projectIds } : {}) },
      });
      approved.headers.set('Location', redirectTo);
      return new Response(null, { status: 302, headers: approved.headers });
    }
    const authReq = await oauth.parseAuthRequest(req);
    if (!user) { const u = new URL(req.url); return c.redirect(`/login?next=${encodeURIComponent(u.pathname + u.search)}`, 302); }
    if (!confirmed) { const u = new URL(req.url); return showSendConfirm(u.pathname + u.search); }
    const [details, consent, projects] = await Promise.all([
      oauth.describeConsent(authReq),
      oauth.beginConsent(authReq),
      listSelectableProjects(env, user.id),
    ]);
    consent.headers.set('Content-Type', 'text/html; charset=utf-8');
    consent.headers.set('Content-Security-Policy', authCsp);
    return new Response(consentPage(s.brand_name, c.get('site'), details, consent.handle, user, Math.max(1, Math.round(s.oauth_grant_ttl_s / 86400)), lang, projects, nonce), { headers: consent.headers });
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
    if (error instanceof AuthorizationError || error instanceof CimdFetchError || error instanceof AppError) {
      const msg = error instanceof AuthorizationError ? error.description : error instanceof AppError ? error.message : T.notVerified;
      return authHtml(T.cannotConnect, `<h1>${T.cannotContinue}</h1><p>${esc(msg)}</p><p>${T.startAgain}</p>`, error instanceof AppError ? error.status : 400);
    }
    throw error;
  }
});

// ----- being found: robots.txt, the sitemap, llms.txt, and meta tags in the pages (src/seo.ts) ---------------------
const PUBLIC_TXT = { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=3600', 'access-control-allow-origin': '*' };
type SeoGame = { slug: string; title: string; tagline: string | null; tags: string | null; price_cents: number; plays: number; updated_at: number | null; published_at: number | null; author: string; age: number | null; open_implementation: number };
const liveGames = (env: Env, limit: number) => env.DB.prepare(`SELECT p.slug, p.title, p.tagline, p.tags, p.price_cents, p.plays, p.updated_at, p.published_at, p.age, p.open_implementation, u.name AS author
  FROM projects p JOIN users u ON u.id = p.owner_id WHERE p.status = 'live' AND p.hidden_at IS NULL ORDER BY p.plays DESC LIMIT ?`).bind(limit).all<SeoGame>().then((r) => r.results);
const genreOf = (tags: string | null) => normalizeStoredTags(parseJson<string[]>(tags, []))[0] || null;

// Google Search Console HTML file ownership verification (direct 200 OK, zero redirects).
app.on(['GET', 'HEAD'], '/:file{google[0-9a-f]{16}\\.html}', async (c) => {
  if ((typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') || c.get('site') === 'admin') {
    return new Response(c.req.method === 'HEAD' ? null : 'Not found', {
      status: 404,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'x-robots-tag': 'noindex, nofollow', 'cache-control': 'no-store' },
    });
  }
  const filename = c.req.param('file');
  const expected = `google-site-verification: ${filename}`;
  const { files } = parseSiteVerification(c.env.GOOGLE_SITE_VERIFICATION);
  const headers = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=300' };
  if (files.includes(filename)) {
    return new Response(c.req.method === 'HEAD' ? null : expected, { status: 200, headers });
  }
  if (c.env.ASSETS) {
    // Fetch extensionless path to bypass Workers Assets html_handling auto-trailing-slash 307 redirect.
    const assetUrl = new URL(`/${filename.replace(/\.html$/, '')}`, c.req.url);
    const r = await c.env.ASSETS.fetch(new Request(assetUrl, { method: 'GET' })).catch(() => null);
    if (r && r.status === 200 && (await r.text()).trim() === expected) {
      return new Response(c.req.method === 'HEAD' ? null : expected, { status: 200, headers });
    }
  }
  return new Response(c.req.method === 'HEAD' ? null : 'Not found', {
    status: 404,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'x-robots-tag': 'noindex, nofollow', 'cache-control': 'no-store' },
  });
});

const creatorPaths = (env: Env) => env.DB.prepare("SELECT DISTINCT owner_id AS id FROM projects WHERE status = 'live' AND hidden_at IS NULL LIMIT 20000").all<{ id: string }>().then((r) => r.results.map((x) => x.id)).catch(() => [] as string[]);
// A response from the asset store has fixed headers; the admin site adds its own after the route (above), so copy it.
const copyable = async (r: Promise<Response>) => { const res = await r; return new Response(res.body, res); };
// Each site's own favicon (scripts/brand-icons.py): red for Play, blue for Creator, yellow for Admin.
const siteAsset = (c: Context<App>, file: string) => {
  const site = c.get('site'), suffix = site === 'creator' || site === 'admin' ? `-${site}` : '';
  return copyable(c.env.ASSETS.fetch(new Request(new URL(file.replace(/\.(\w+)$/, `${suffix}.$1`), c.req.url), c.req.raw)));
};
app.get('/favicon.svg', (c) => siteAsset(c, '/favicon.svg'));
app.get('/favicon.ico', (c) => siteAsset(c, '/favicon.ico'));
app.get('/manifest.webmanifest', (c) => {
  const site = c.get('site');
  const request = site === 'creator' || site === 'admin'
    ? new Request(new URL(`/${site}.webmanifest`, c.req.url), c.req.raw)
    : c.req.raw;
  return copyable(c.env.ASSETS.fetch(request));
});
app.get('/robots.txt', (c) => {
  if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') {
    return c.text(SANDBOX_ROBOTS_TXT, 200, { ...PUBLIC_TXT, 'x-robots-tag': 'noindex, nofollow' });
  }
  const site = c.get('site'), sites = c.get('sites');
  if (site === 'admin') return c.text(adminRobotsTxt(), 200, PUBLIC_TXT);
  if (site === 'creator') return c.text(creatorRobotsTxt(sites.creator), 200, PUBLIC_TXT);
  return c.text(robotsTxt(sites.play), 200, PUBLIC_TXT);
});
app.get('/sitemap.xml', async (c) => {
  if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') {
    return c.text('Not found', 404, { 'x-robots-tag': 'noindex, nofollow', 'cache-control': 'no-store' });
  }
  const site = c.get('site'), sites = c.get('sites');
  if (site === 'admin') return c.text('Not found', 404);
  const cache = (globalThis as any).caches?.default as Cache | undefined;
  const cacheKey = new Request(new URL(c.req.url).toString(), { method: 'GET' });
  const hit = cache && (await cache.match(cacheKey).catch(() => undefined));
  if (hit) return hit;

  const baseOrigin = site === 'creator' ? sites.creator : sites.play;
  const enc = new TextEncoder();
  const seen = new Set<string>();
  const xmlText = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const formatEntry = (e: SitemapEntry): string => {
    if (isNoindexPath(e.path) || seen.has(e.path)) return '';
    seen.add(e.path);
    const mod = e.lastmod ? `<lastmod>${new Date(e.lastmod).toISOString().slice(0, 10)}</lastmod>` : '';
    const freq = e.changefreq ? `<changefreq>${e.changefreq}</changefreq>` : '';
    const prio = e.priority != null ? `<priority>${e.priority.toFixed(1)}</priority>` : '';
    return `<url><loc>${xmlText(baseOrigin + e.path)}</loc>${mod}${freq}${prio}</url>\n`;
  };
  const formatBatch = (list: SitemapEntry[]) => list.map(formatEntry).join('');

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        controller.enqueue(enc.encode('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'));
        if (site === 'creator') {
          controller.enqueue(enc.encode(formatBatch([
            { path: '/', changefreq: 'weekly', priority: 1 },
            { path: '/creator-store', changefreq: 'daily', priority: 0.9 },
            { path: '/docs', changefreq: 'weekly', priority: 0.9 },
            ...GUIDES.map(([f]) => ({ path: `/docs/guide/${encodeURIComponent(f.replace(/\.md$/, ''))}`, changefreq: 'monthly' as const, priority: 0.6 })),
            { path: '/docs/guide/github-action', changefreq: 'monthly', priority: 0.6 },
          ])));
          for (let offset = 0; offset < 20_000; offset += 1000) {
            const batch = await c.env.DB.prepare("SELECT slug, updated_at FROM projects WHERE status = 'live' AND open_implementation = 1 AND hidden_at IS NULL ORDER BY plays DESC, id ASC LIMIT 1000 OFFSET ?")
              .bind(offset)
              .all<{ slug: string; updated_at: number | null }>();
            if (!batch.results.length) break;
            controller.enqueue(enc.encode(formatBatch(batch.results.map((g) => ({
              path: `/creator-store/${encodeURIComponent(g.slug)}`,
              lastmod: g.updated_at,
              changefreq: 'weekly' as const,
              priority: 0.6,
            })))));
            if (batch.results.length < 1000) break;
          }
        } else {
          controller.enqueue(enc.encode(formatBatch([
            { path: '/', changefreq: 'daily', priority: 1 },
            { path: '/browse', changefreq: 'daily', priority: 0.8 },
            { path: '/categories', changefreq: 'weekly', priority: 0.7 },
            { path: '/jams', changefreq: 'daily', priority: 0.7 },
            { path: '/collections', changefreq: 'daily', priority: 0.7 },
            { path: '/download', changefreq: 'monthly', priority: 0.6 },
            ...(sites.split ? [] : [
              { path: '/create', changefreq: 'weekly' as const, priority: 0.9 },
              { path: '/docs', changefreq: 'weekly' as const, priority: 0.9 },
              { path: '/creator-store', changefreq: 'daily' as const, priority: 0.7 },
              ...GUIDES.map(([f]) => ({ path: `/docs/guide/${encodeURIComponent(f.replace(/\.md$/, ''))}`, changefreq: 'monthly' as const, priority: 0.5 })),
              { path: '/docs/guide/github-action', changefreq: 'monthly' as const, priority: 0.5 },
            ]),
            ...GUIDES.map(([f]) => ({ path: `/guides/${f}`, changefreq: 'monthly' as const, priority: 0.6 })),
            { path: '/llms.txt', priority: 0.6 },
            { path: '/llms-full.txt', priority: 0.4 },
            { path: '/support', changefreq: 'monthly' as const, priority: 0.3 },
            ...['terms', 'purchases', 'refunds', 'content', 'creators', 'payouts', 'privacy', 'cookies', 'copyright'].map((d) => ({
              path: `/legal/${d}`,
              changefreq: 'monthly' as const,
              priority: 0.2,
            })),
          ])));
          const activeTags = new Set<string>();
          for (let offset = 0; offset < 20_000; offset += 1000) {
            const batch = await c.env.DB.prepare("SELECT slug, tags, updated_at, published_at, open_implementation FROM projects WHERE status = 'live' AND hidden_at IS NULL ORDER BY plays DESC, id ASC LIMIT 1000 OFFSET ?")
              .bind(offset)
              .all<{ slug: string; tags: string | null; updated_at: number | null; published_at: number | null; open_implementation: number }>();
            if (!batch.results.length) break;
            const entries: SitemapEntry[] = [];
            for (const g of batch.results) {
              for (const tag of normalizeStoredTags(parseJson<string[]>(g.tags, []))) activeTags.add(tag);
              entries.push({ path: `/g/${encodeURIComponent(g.slug)}`, lastmod: g.updated_at || g.published_at, changefreq: 'weekly', priority: 0.8 });
              if (!sites.split && g.open_implementation) {
                entries.push({ path: `/creator-store/${encodeURIComponent(g.slug)}`, lastmod: g.updated_at, changefreq: 'weekly', priority: 0.5 });
              }
            }
            controller.enqueue(enc.encode(formatBatch(entries)));
            if (batch.results.length < 1000) break;
          }
          const populatedCategories = [...GENRES, ...TAGS]
            .filter((tag) => activeTags.has(tag))
            .map((tag) => ({ path: `/c/${encodeURIComponent(tag)}`, changefreq: 'weekly' as const, priority: 0.5 }));
          if (populatedCategories.length) controller.enqueue(enc.encode(formatBatch(populatedCategories)));
          for (let offset = 0; offset < 20_000; offset += 1000) {
            const creators = await c.env.DB.prepare("SELECT DISTINCT owner_id AS id FROM projects WHERE status = 'live' AND hidden_at IS NULL ORDER BY owner_id ASC LIMIT 1000 OFFSET ?")
              .bind(offset)
              .all<{ id: string }>()
              .catch(() => ({ results: [] as { id: string }[] }));
            if (!creators.results.length) break;
            controller.enqueue(enc.encode(formatBatch(creators.results.map((cr) => ({
              path: `/creator/${encodeURIComponent(cr.id)}`,
              changefreq: 'weekly' as const,
              priority: 0.5,
            })))));
            if (creators.results.length < 1000) break;
          }
          for (let offset = 0; offset < 20_000; offset += 1000) {
            const jams = await c.env.DB.prepare("SELECT slug, COALESCE(results_frozen_at, created_at) AS mod FROM jams WHERE status = 'active' AND (region IS NULL OR region = '') ORDER BY created_at DESC LIMIT 1000 OFFSET ?")
              .bind(offset)
              .all<{ slug: string; mod: number | null }>()
              .catch(() => ({ results: [] as { slug: string; mod: number | null }[] }));
            if (!jams.results.length) break;
            controller.enqueue(enc.encode(formatBatch(jams.results.map((j) => ({
              path: `/jams/${encodeURIComponent(j.slug)}`,
              lastmod: j.mod,
              changefreq: 'weekly' as const,
              priority: 0.6,
            })))));
            if (jams.results.length < 1000) break;
          }
          for (let offset = 0; offset < 20_000; offset += 1000) {
            const cols = await c.env.DB.prepare(
              `SELECT c.slug, c.updated_at FROM collections c
               WHERE c.public = 1 AND c.hidden_at IS NULL
                 AND EXISTS (SELECT 1 FROM collection_games g JOIN projects p ON p.id = g.project_id WHERE g.collection_id = c.id AND p.status = 'live' AND p.hidden_at IS NULL)
               ORDER BY c.followers DESC, c.updated_at DESC LIMIT 1000 OFFSET ?`,
            ).bind(offset).all<{ slug: string; updated_at: number | null }>().catch(() => ({ results: [] as { slug: string; updated_at: number | null }[] }));
            if (!cols.results.length) break;
            controller.enqueue(enc.encode(formatBatch(cols.results.map((col) => ({
              path: `/collections/${encodeURIComponent(col.slug)}`,
              lastmod: col.updated_at,
              changefreq: 'weekly' as const,
              priority: 0.5,
            })))));
            if (cols.results.length < 1000) break;
          }
          for (let offset = 0; offset < 20_000; offset += 1000) {
            const bundles = await c.env.DB.prepare(
              `SELECT b.slug, b.updated_at FROM bundles b
               WHERE (SELECT COUNT(*) FROM bundle_games g JOIN projects p ON p.id = g.project_id WHERE g.bundle_id = b.id AND p.status = 'live' AND p.hidden_at IS NULL AND p.price_cents > 0) >= 2
               ORDER BY b.updated_at DESC LIMIT 1000 OFFSET ?`,
            ).bind(offset).all<{ slug: string; updated_at: number | null }>().catch(() => ({ results: [] as { slug: string; updated_at: number | null }[] }));
            if (!bundles.results.length) break;
            controller.enqueue(enc.encode(formatBatch(bundles.results.map((b) => ({
              path: `/bundles/${encodeURIComponent(b.slug)}`,
              lastmod: b.updated_at,
              changefreq: 'weekly' as const,
              priority: 0.5,
            })))));
            if (bundles.results.length < 1000) break;
          }
        }
        controller.enqueue(enc.encode('</urlset>\n'));
        controller.close();
      } catch (err) {
        controller.error(err);
      }
    },
  });

  const headers = { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=3600' };
  if (cache) {
    const [s1, s2] = stream.tee();
    try {
      c.executionCtx.waitUntil(cache.put(cacheKey, new Response(s2, { status: 200, headers })).catch(() => {}));
    } catch {
      void s2.cancel().catch(() => {});
    }
    return new Response(s1, { status: 200, headers });
  }
  return new Response(stream, { status: 200, headers });
});
async function llmsBody(c: { env: Env; get: { (k: 'origin'): string; (k: 'sites'): SiteOrigins } }) {
  const s = await getSettings(c.env), games = await liveGames(c.env, 200), sites = c.get('sites');
  const stats = await c.env.DB.prepare("SELECT COUNT(*) AS games, COUNT(DISTINCT owner_id) AS creators FROM projects WHERE status = 'live' AND hidden_at IS NULL").first<{ games: number; creators: number }>();
  return llmsTxt({ brand: s.brand_name || 'HearthCade', origin: sites.play, creatorOrigin: sites.creator, games: stats?.games || 0, creators: stats?.creators || 0, licenseTermCents: s.license_term_cents, licenseTermDays: s.license_term_days, licenseLifetimeCents: s.license_lifetime_cents, feePercent: s.platform_fee_percent, feeOpenPercent: s.platform_fee_open_percent },
    games.filter((g) => !((g.age || 0) >= 18)).slice(0, 100).map((g) => ({ slug: g.slug, title: g.title, tagline: g.tagline, genre: genreOf(g.tags), price_cents: g.price_cents, author: g.author, plays: g.plays })));
}
const publicTxtHeaders = (c: Context<App>, canonicalPath: string) =>
  c.get('site') !== 'admin' && (typeof __HC_STAGE__ === 'undefined' || __HC_STAGE__ !== 'sandbox')
    ? { ...PUBLIC_TXT, link: `<${c.get('origin')}${canonicalPath}>; rel="canonical"` }
    : PUBLIC_TXT;
app.get('/llms.txt', async (c) => c.text(await llmsBody(c), 200, publicTxtHeaders(c, '/llms.txt')));
app.get('/llms-full.txt', async (c) => {
  const parts = [await llmsBody(c)];
  for (const [f] of GUIDES) {
    const r = await c.env.ASSETS.fetch(new Request(`${new URL(c.req.url).origin}/guides/${f}`));
    if (r.ok && !(r.headers.get('content-type') || '').includes('text/html')) parts.push(`\n\n---\n\n<!-- ${c.get('origin')}/guides/${f} -->\n\n` + (await r.text()).replaceAll('{{ORIGIN}}', c.get('origin')).replaceAll('{{THREE}}', THREE_VERSION).replaceAll('{{TARGET}}', String((await getSettings(c.env)).craft_target)));
  }
  return c.text(parts.join(''), 200, publicTxtHeaders(c, '/llms-full.txt'));
});

/** A live game as a link card, an embed and oEmbed show it (src/share.ts), with the players in it right now. Embeds
    leave out games taken off the store listings (listed); the game's own page keeps its link card. */
async function shareGame(env: Env, origin: string, slug: string, listed = true, soon = false): Promise<(ShareGame & { coming_soon: boolean; release_note: string | null; tags: string; description: string | null; published_at: number | null; updated_at: number | null; hidden_at: number | null }) | null> {
  const g = await env.DB.prepare(`SELECT p.id, p.slug, p.title, p.tagline, p.description, p.tags, p.price_cents, p.rating_sum, p.rating_count, p.cover_key, p.age, p.published_at, p.updated_at, p.plays, p.owner_id, p.status, p.release_note, p.hidden_at, u.name AS author
    FROM projects p JOIN users u ON u.id = p.owner_id WHERE p.slug = ? AND (p.status = 'live'${soon ? " OR (p.coming_soon_at IS NOT NULL AND p.published_at IS NULL AND p.status != 'removed' AND p.hidden_at IS NULL)" : ''})${listed ? ' AND p.hidden_at IS NULL' : ''}`).bind(slug).first<Record<string, any>>().catch(() => null);
  if (!g) return null;
  const live = g.status === 'live', playing = live ? await onlineNow(env, g.id).then((o) => o.online.live, () => 0) : 0;
  return { slug: g.slug, title: g.title, tagline: g.tagline, description: g.description, tags: g.tags, author: g.author, author_id: g.owner_id, price_cents: g.price_cents, rating_sum: g.rating_sum, rating_count: g.rating_count,
    cover: g.cover_key ? `${origin}/api/media/${g.cover_key}` : null, age: g.age, playing, plays: g.plays, published_at: g.published_at, updated_at: g.updated_at, coming_soon: !live, release_note: g.release_note || null, hidden_at: g.hidden_at ?? null };
}

// The embeddable game card: the one page any site may frame. Play opens the game on HearthCade in a new tab.
app.get('/embed/:slug', async (c) => {
  const origin = c.get('origin'), brand = (await getSettings(c.env)).brand_name || 'HearthCade';
  const g = await shareGame(c.env, origin, c.req.param('slug'));
  const ref = /^[a-z0-9_-]{1,24}$/.test(c.req.query('ref') || '') ? c.req.query('ref')! : 'embed';
  const headers = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=60', 'content-security-policy': "frame-ancestors *; default-src 'none'; img-src 'self' https: data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'", 'x-robots-tag': 'noindex' };
  if (!g) return c.body(`<!doctype html><meta charset="utf-8"><title>${esc(brand)}</title><p style="font:14px system-ui;padding:12px">This game is not available.</p>`, 404, headers);
  return c.body(embedHtml(origin, brand, g, embedLang(c.req.query('lang'), c.req.header('accept-language')), ref), 200, headers);
});

// oEmbed (https://oembed.com): a pasted game link becomes the embed card on sites that ask for it.
app.get('/oembed', async (c) => {
  const origin = c.get('origin'), brand = (await getSettings(c.env)).brand_name || 'HearthCade';
  const cors = { 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=3600' };
  if ((c.req.query('format') || 'json') !== 'json') return c.json({ error: 'Only format=json is offered.' }, 501, cors);
  const slug = slugFromUrl(origin, c.req.query('url') || '');
  const g = slug ? await shareGame(c.env, origin, slug) : null;
  if (!g) return c.json({ error: 'Not a live game on this site.' }, 404, cors);
  return c.json(oembed(origin, brand, g, embedSize(c.req.query('maxwidth'), c.req.query('maxheight'))), 200, cors);
});

async function creatorDynamicMeta(env: Env, sites: SiteOrigins, origin: string, brand: string, site: unknown[], path: string): Promise<PageMeta | null> {
  const sm = path.match(/^\/creator-store\/([^/]+)$/);
  if (sm) {
    let slug: string;
    try { slug = decodeURIComponent(sm[1]); } catch { return null; }
    const row = await env.DB.prepare(
      `SELECT p.slug, p.title, p.tagline, p.skill_price_cents, p.hidden_at, p.cover_key, u.name AS author,
              (SELECT gs.description FROM game_skills gs WHERE gs.project_id = p.id AND gs.version <= p.live_version ORDER BY gs.version DESC LIMIT 1) AS skill_desc
       FROM projects p JOIN users u ON u.id = p.owner_id
       WHERE p.slug = ? AND p.status = 'live' AND p.open_implementation = 1`,
    ).bind(slug).first<{ slug: string; title: string; tagline: string | null; skill_price_cents: number; hidden_at: number | null; cover_key: string | null; author: string; skill_desc: string | null }>().catch(() => null);
    if (!row) return null;
    if (row.hidden_at != null) return { title: brand, description: brand, path, noindex: true };
    const meta = skillPage(origin, brand, {
      slug: row.slug,
      title: row.title,
      tagline: row.tagline,
      skill_desc: row.skill_desc,
      skill_price_cents: row.skill_price_cents,
      author: row.author,
      cover: row.cover_key ? `${sites.play}/api/media/${row.cover_key}` : null,
    });
    return { ...meta, jsonld: [...(meta.jsonld || []), ...site] };
  }
  const gm = path.match(/^\/docs\/guide\/([a-z0-9-]{1,60})$/);
  if (gm) {
    const name = gm[1];
    const guide = GUIDES.find(([f]) => f === `${name}.md`);
    if (!guide && name !== 'github-action') return null;
    const summary = guide
      ? guide[1]
      : 'GitHub Actions workflow template for deploying and verifying HearthCade game previews on push.';
    const meta = guidePage(origin, brand, name, summary, sites.play);
    return { ...meta, jsonld: [...(meta.jsonld || []), ...site] };
  }
  return null;
}

/** The page's meta tags, JSON-LD and noscript summary for the app's HTML, or null to send it as it is. */
async function pageMeta(env: Env, sites: SiteOrigins, siteKind: Site, path: string): Promise<PageMeta | null> {
  const brand = (await getSettings(env)).brand_name || 'HearthCade';
  if (siteKind === 'admin') return { title: `${brand} Admin`, description: brand, path, noindex: true };
  if (isNoindexPath(path)) return { title: brand, description: brand, path, noindex: true };
  const origin = siteKind === 'creator' ? sites.creator : sites.play;
  const site = siteJsonLd(origin, brand, OPERATOR, siteKind === 'creator' ? 'creator' : 'play');
  const { metas: verifMetas } = parseSiteVerification(env.GOOGLE_SITE_VERIFICATION);
  if (siteKind === 'creator') {
    if (path === '/' || path === '/create') {
      return { ...creatorHomePage(origin, brand, path), ...(path === '/' && verifMetas.length ? { verificationTokens: verifMetas } : {}), jsonld: site };
    }
    const dyn = await creatorDynamicMeta(env, sites, origin, brand, site, path);
    if (dyn) return dyn;
    if (/^\/(?:creator-store|docs\/guide)\//.test(path)) return null;
    const st = staticPage(origin, brand, path, sites.play);
    return st ? { ...st, jsonld: site } : null;
  }
  if (path === '/') {
    const games = (await liveGames(env, 60).catch(() => [])).filter((g) => !((g.age || 0) >= 18)).slice(0, 40);
    return { ...homePage(origin, brand, games), ...(verifMetas.length ? { verificationTokens: verifMetas } : {}), jsonld: site };
  }
  if (path === '/legal') {
    const st = staticPage(origin, brand, '/legal/terms');
    return st ? { ...st, jsonld: site } : null;
  }
  const m = path.match(/^\/g\/([^/]+)$/);
  if (m) {
    // a malformed escape in the path is a page that does not exist, not an error (audit R23)
    let slug: string;
    try { slug = decodeURIComponent(m[1]); } catch { return null; }
    const g = await shareGame(env, origin, slug, false, true);
    if (!g) return null;
    const tags = normalizeStoredTags(parseJson<string[]>(g.tags, []));
    const meta = gamePage(origin, brand, { slug: g.slug, title: g.title, tagline: g.tagline, description: g.description, genre: tags[0] || null, tags: tags.slice(1), price_cents: g.price_cents, author: g.author,
      rating_sum: g.rating_sum, rating_count: g.rating_count, cover: (g.age || 0) >= 18 ? null : g.cover, age: g.age, published_at: g.published_at, updated_at: g.updated_at, plays: g.plays,
      multiplayer: tags.some((x) => ['multiplayer', 'co-op', 'pvp', 'local-multiplayer'].includes(x)) });
    if (g.hidden_at != null) return { ...meta, noindex: true };
    // the link card other sites show: players in it now, rating and price, and the embed for sites that read oEmbed
    // a coming soon page (src/wishlist.js): no play facts yet, just when
    if (g.coming_soon) return { ...meta, title: `${g.title}: coming soon | ${brand}`, description: `${g.tagline ? g.tagline.replace(/[.!?]?$/, '.') : ''} Coming soon${g.release_note ? ` (${g.release_note})` : ''} on ${brand}. Wishlist it to hear when it is out.`.trim(), jsonld: site };
    return { ...meta, description: shareDescription(g, brand), oembed: `${origin}/oembed?url=${encodeURIComponent(`${origin}/g/${g.slug}`)}&format=json`, jsonld: [...(meta.jsonld || []), ...site] };
  }
  const cm = path.match(/^\/creator\/([A-Za-z0-9_-]{2,64})$/);
  if (cm) {
    const u = await creatorOf(env.DB, cm[1]).catch(() => null) as { id: string; name: string; created_at: number } | null;
    if (!u) return null;
    const [games, followers] = await Promise.all([
      env.DB.prepare("SELECT slug, title FROM projects WHERE owner_id = ? AND status = 'live' AND hidden_at IS NULL AND COALESCE(age, 0) < 18 ORDER BY plays DESC LIMIT 40").bind(u.id).all<{ slug: string; title: string }>().then((r) => r.results).catch(() => []),
      followerCount(env.DB, u.id).catch(() => 0) as Promise<number>,
    ]);
    const meta = creatorPage(origin, brand, { id: u.id, name: u.name, joined_at: u.created_at, followers, games });
    return { ...meta, jsonld: [...(meta.jsonld || []), ...site] };
  }
  const catm = path.match(/^\/c\/([^/]+)$/);
  if (catm) {
    let tag: string;
    try { tag = decodeURIComponent(catm[1]).trim().toLowerCase(); } catch { return null; }
    if (!(GENRES as readonly string[]).includes(tag) && !(TAGS as readonly string[]).includes(tag)) return null;
    const like = '%"' + tag.replace(/[\\%_]/g, '\\$&') + '"%';
    const [cntRow, games] = await Promise.all([
      env.DB.prepare("SELECT COUNT(*) AS n FROM projects WHERE status = 'live' AND hidden_at IS NULL AND tags LIKE ? ESCAPE '\\'").bind(like).first<{ n: number }>().catch(() => null),
      env.DB.prepare("SELECT slug, title, tagline FROM projects WHERE status = 'live' AND hidden_at IS NULL AND COALESCE(age, 0) < 18 AND tags LIKE ? ESCAPE '\\' ORDER BY plays DESC LIMIT 24").bind(like).all<{ slug: string; title: string; tagline: string | null }>().then((r) => r.results).catch(() => []),
    ]);
    const count = cntRow?.n ?? 0;
    const meta = categoryPage(origin, brand, tag, count, games);
    if (cntRow !== null && count === 0) return { ...meta, noindex: true };
    return { ...meta, jsonld: [...(meta.jsonld || []), ...site] };
  }
  const jm = path.match(/^\/jams\/([a-z0-9-]{3,60})$/);
  if (jm) {
    const t = now();
    const j = await env.DB.prepare(
      `SELECT j.slug, j.kind, j.title, j.theme, j.description, j.starts_at, j.ends_at, j.voting_ends_at, u.name AS host_name
       FROM jams j LEFT JOIN users u ON u.id = j.host_id
       WHERE j.slug = ? AND j.status = 'active'`,
    ).bind(jm[1]).first<{ slug: string; kind: string; title: string; theme: string | null; description: string | null; starts_at: number; ends_at: number; voting_ends_at: number | null; host_name: string | null }>().catch(() => null);
    if (!j) return null;
    const meta = jamPage(origin, brand, { ...j, theme: j.starts_at > t ? null : j.theme }, t);
    return { ...meta, jsonld: [...(meta.jsonld || []), ...site] };
  }
  const colm = path.match(/^\/collections\/([a-z0-9-]{1,60})$/);
  if (colm) {
    const col = await env.DB.prepare(
      `SELECT c.id, c.slug, c.title, c.description, c.public, c.hidden_at, u.name AS owner_name
       FROM collections c LEFT JOIN users u ON u.id = c.owner_id
       WHERE c.slug = ?`,
    ).bind(colm[1]).first<{ id: string; slug: string; title: string; description: string | null; public: number; hidden_at: number | null; owner_name: string | null }>().catch(() => null);
    if (!col) return null;
    if (!col.public || col.hidden_at != null) return { title: brand, description: brand, path, noindex: true };
    const games = await env.DB.prepare(
      `SELECT p.slug, p.title, p.tagline
       FROM collection_games g JOIN projects p ON p.id = g.project_id
       WHERE g.collection_id = ? AND p.status = 'live' AND p.hidden_at IS NULL AND COALESCE(p.age, 0) < 18
       ORDER BY g.position LIMIT 24`,
    ).bind(col.id).all<{ slug: string; title: string; tagline: string | null }>().then((r) => r.results).catch(() => []);
    const meta = collectionPage(origin, brand, col, games);
    return { ...meta, jsonld: [...(meta.jsonld || []), ...site] };
  }
  const bm = path.match(/^\/bundles\/([a-z0-9-]{1,60})$/);
  if (bm) {
    const b = await env.DB.prepare(
      `SELECT b.id, b.slug, b.title, b.description, b.percent_off, u.name AS owner_name
       FROM bundles b LEFT JOIN users u ON u.id = b.owner_id
       WHERE b.slug = ?`,
    ).bind(bm[1]).first<{ id: string; slug: string; title: string; description: string | null; percent_off: number; owner_name: string | null }>().catch(() => null);
    if (!b) return null;
    const games = await env.DB.prepare(
      `SELECT p.slug, p.title, p.price_cents
       FROM bundle_games g JOIN projects p ON p.id = g.project_id
       WHERE g.bundle_id = ? AND p.status = 'live' AND p.hidden_at IS NULL AND p.price_cents > 0
       ORDER BY g.position`,
    ).bind(b.id).all<{ slug: string; title: string; price_cents: number }>().then((r) => r.results).catch(() => []);
    if (games.length < 2) return null;
    const meta = bundlePage(origin, brand, b, games);
    return { ...meta, jsonld: [...(meta.jsonld || []), ...site] };
  }
  if (!sites.split) {
    const dyn = await creatorDynamicMeta(env, sites, origin, brand, site, path);
    if (dyn) return dyn;
  }
  const st = staticPage(origin, brand, path, sites.play);
  return st ? { ...st, jsonld: site } : null;
}

/** The addresses the web app has a page for (web/src/main.tsx Routes); anything else is a not-found page (404). */
const PLAY_PATHS = /^\/(?:|browse|categories|queue|redeem|collections|clips|tv|jams|login|signup|verify|forgot|reset|account|library|purchases|gifts|download|device|support|offline|authorize|legal|legal\/(?:terms|purchases|refunds|content|creators|payouts|privacy|cookies|copyright)|c\/[^/]+|g\/[^/]+|creator\/[^/]+|u\/[^/]+|playtest\/[a-z0-9]{6,20}|clip\/clp_[a-z0-9]{6,20}|collections\/[a-z0-9-]{1,60}|bundles\/[a-z0-9-]{1,60}|jams\/[a-z0-9-]{3,60}(?:\/judge)?|create|creator-store(?:\/[^/]+)?|docs(?:\/guide\/[a-z0-9-]{1,60})?|license|team(?:\/[^/]+)?|projects|workbench|console(?:\/(?:earnings|messages|workbench|bench|oauth|jams(?:\/.*)?|projects\/[^/]+|p\/[^/]+(?:\/(?:selling|community|analytics|revenue|messages|dev|team))?))?)$/;
const CREATOR_PATHS = /^\/(?:|create|creator-store(?:\/[^/]+)?|docs(?:\/guide\/[a-z0-9-]{1,60})?|license|team(?:\/[^/]+)?|projects|workbench|console(?:\/(?:earnings|messages|workbench|bench|oauth|jams(?:\/.*)?|projects\/[^/]+|p\/[^/]+(?:\/(?:selling|community|analytics|revenue|messages|dev|team))?))?|login|signup|verify|forgot|reset|account|device|offline)$/;
const ADMIN_PATHS = /^\/(?:|overview|settings|users|games|jams|money|risk|reports|helpdesk|admin(?:\/(?:overview|settings|users|games|jams|money|risk|reports|helpdesk))?|claim-admin|login|signup|verify|forgot|reset|account|offline)$/;
const knownAppPath = (path: string, site: Site = 'play') =>
  site === 'creator' ? CREATOR_PATHS.test(path) : site === 'admin' ? ADMIN_PATHS.test(path) : PLAY_PATHS.test(path);
const DYNAMIC_ENTITY_PATH = /^\/(?:g|creator|c|jams|collections|bundles|creator-store|docs\/guide)\//;

const STATIC_ONLY_PATH = /^\/(?:assets|fonts|icons|splash|art|wasm|cli)(?:\/|$)/;
const STATIC_ASSET_CACHE: [RegExp, string][] = [
  [/^\/assets\//, 'public, max-age=31536000, immutable'],
  [/^\/fonts\//, 'public, max-age=2592000, stale-while-revalidate=604800'],
  [/^\/icons\//, 'public, max-age=86400, stale-while-revalidate=604800'],
  [/^\/(?:boot|offline|lab\/boot)\.js$/, 'public, max-age=300'],
];

function applyAdminHeaders(h: Headers, https: boolean, pathname: string, env?: Partial<Pick<Env, 'GAME_HOST'>>): void {
  h.set('x-frame-options', 'DENY');
  h.set('content-security-policy', platformCsp({
    site: 'admin',
    env,
    https,
    wasmUnsafeEval: pathname.startsWith('/assets/'),
  }));
  h.set('x-content-type-options', 'nosniff');
  h.set('referrer-policy', 'no-referrer');
  h.set('x-robots-tag', 'noindex, nofollow');
  h.set('permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  if (https) h.set('strict-transport-security', 'max-age=31536000; includeSubDomains');
  if (!/^\/(?:assets|fonts|icons)\//.test(pathname)) h.set('cache-control', 'no-store');
}

async function servePlatformStaticAsset(request: Request, env: Env, url: URL, reqSite: Site): Promise<Response | null> {
  const hit = STATIC_ASSET_CACHE.find(([re]) => re.test(url.pathname));
  if (!hit) return null;
  const https = url.protocol === 'https:';
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    const h = new Headers({ 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    if (https) h.set('strict-transport-security', 'max-age=31536000; includeSubDomains');
    if (reqSite === 'admin') applyAdminHeaders(h, https, url.pathname, env);
    h.set('cache-control', 'no-store');
    return new Response('Method not allowed', { status: 405, headers: h });
  }
  const served = env.ASSETS ? await env.ASSETS.fetch(request) : new Response('Not found', { status: 404 });
  const ct = (served.headers.get('content-type') || '').toLowerCase();
  // Never fall back to SPA index.html (noindex) or long-cached 200 HTML for missing static paths like /fonts/,
  // /assets/, /icons/, or stale hashed chunks after a deploy.
  if ((served.status !== 200 && served.status !== 304) || ct.includes('text/html')) {
    const h = new Headers({
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    if (https) h.set('strict-transport-security', 'max-age=31536000; includeSubDomains');
    if (reqSite === 'admin') {
      applyAdminHeaders(h, https, url.pathname, env);
      h.set('cache-control', 'no-store');
    }
    return new Response(request.method === 'HEAD' ? null : 'Not found', { status: 404, headers: h });
  }
  // Cloudflare omits _headers and returns immutable Headers on env.ASSETS.fetch() responses when run_worker_first runs.
  const h = new Headers(served.headers);
  h.set('cache-control', hit[1]);
  h.set('origin-agent-cluster', '?1');
  h.set('content-security-policy', platformCsp({
    site: reqSite,
    env,
    https,
    wasmUnsafeEval: url.pathname.startsWith('/assets/'),
  }));
  h.set('x-frame-options', 'SAMEORIGIN');
  h.set('x-content-type-options', 'nosniff');
  h.set('referrer-policy', 'strict-origin-when-cross-origin');
  if (https) h.set('strict-transport-security', 'max-age=31536000; includeSubDomains');
  if (reqSite === 'admin') applyAdminHeaders(h, https, url.pathname, env);
  return new Response(request.method === 'HEAD' || served.status === 304 ? null : served.body, {
    status: served.status,
    statusText: served.statusText,
    headers: h,
  });
}

// Anything else is the web app (served from static assets; with not_found_handling: "none", non-asset routes load the
// root index.html shell explicitly so static-only directories return clean 404s instead of 200 noindex HTML).
app.all('*', async (c) => {
  const method = c.req.method;
  const rawPath = new URL(c.req.url).pathname;
  let served = await c.env.ASSETS.fetch(c.req.raw);
  if ((method === 'GET' || method === 'HEAD') && served.status === 200 && rawPath.startsWith('/cli/') && !(served.headers.get('content-type') || '').includes('text/html')) {
    const h = new Headers(served.headers);
    if (c.get('site') !== 'admin' && (typeof __HC_STAGE__ === 'undefined' || __HC_STAGE__ !== 'sandbox')) {
      h.set('link', `<${c.get('origin')}${rawPath}>; rel="canonical"`);
    }
    return new Response(method === 'HEAD' ? null : served.body, { status: served.status, headers: h });
  }
  if ((method === 'GET' || method === 'HEAD') && served.status === 404) {
    if (STATIC_ONLY_PATH.test(rawPath)) {
      const h = new Headers({
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      if (new URL(c.req.url).protocol === 'https:') h.set('strict-transport-security', 'max-age=31536000; includeSubDomains');
      return new Response(method === 'HEAD' ? null : 'Not found', { status: 404, headers: h });
    }
    served = await c.env.ASSETS.fetch(new Request(new URL('/', c.req.url), { method: 'GET' }));
  }
  if ((method !== 'GET' && method !== 'HEAD') || served.status !== 200 || !(served.headers.get('content-type') || '').includes('text/html')) {
    return new Response(served.body, served);
  }
  const path = rawPath.replace(/\/+$/, '') || '/';
  const siteKind = c.get('site'), sites = c.get('sites'), metaOrigin = siteKind === 'creator' ? sites.creator : siteKind === 'admin' ? sites.admin : sites.play;
  if (path === '/lab' || path === '/lab/index.html') {
    const reqUrl = new URL(c.req.url);
    const nonce = token(16);
    const h = new Headers(served.headers);
    h.set('content-security-policy', platformCsp({ site: siteKind, env: c.env, https: reqUrl.protocol === 'https:', nonce }));
    h.set('cache-control', 'no-store');
    h.delete('content-length');
    h.delete('etag');
    if (method === 'HEAD') {
      await served.body?.cancel?.().catch(() => {});
      return new Response(null, { status: 200, headers: h });
    }
    const rawHtml = await served.text();
    const injected = rawHtml.replace(/<script\b([^>]*\bsrc=["']\/lab\/boot\.js["'][^>]*)>/i, (m, attrs) =>
      /\bnonce\s*=/i.test(attrs) ? m : `<script${attrs} nonce="${nonce}">`,
    );
    return new Response(injected, { status: 200, headers: h });
  }
  if (siteKind === 'admin' && (method === 'GET' || method === 'HEAD') && (path === '/login' || path === '/signup')) {
    if (typeof __HC_STAGE__ === 'undefined' || __HC_STAGE__ !== 'sandbox') {
      const reqUrl = new URL(c.req.url);
      const u = await userFromRequest(c.env, c.req.raw, siteKind);
      if (u && (await isAdminAccessSso(c.env, c.req.raw, u, siteKind))) {
        const nextParam = safeNext(reqUrl.searchParams.get('next'));
        return c.redirect(nextParam || '/', 302);
      }
    }
  }
  if (siteKind === 'admin' && (path === '/signup' || path === '/verify')) return c.redirect('/login', 302);
  if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox' && method === 'GET' && path === '/login') {
    const reqUrl = new URL(c.req.url);
    if (!reqUrl.searchParams.has('as')) {
      const u = await userFromRequest(c.env, c.req.raw, siteKind);
      if (u && (await (await import('./sandbox/access')).isSandboxAccessSso(c.env, c.req.raw, u, siteKind))) {
        const nextParam = safeNext(reqUrl.searchParams.get('next'));
        return c.redirect(nextParam || (siteKind === 'creator' ? '/console' : '/'), 302);
      }
    }
  }
  const [meta, isolated] = await Promise.all([
    pageMeta(c.env, sites, siteKind, path).catch((e) => { console.warn('page meta', path, (e as Error).message); return 'error' as const; }),
    pageIsolation(c.env, path).catch(() => false),
  ]);
  const res = isolated ? withIsolation(served) : served;
  const withSiteAssets = (html: string) => {
    let marked = html.replace('<html ', `<html data-site="${siteKind}" `);
    if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') {
      const noindexMeta = '<meta name="robots" content="noindex, nofollow">';
      marked = /<meta\b[^>]*\bname\s*=\s*["']robots["'][^>]*>/i.test(marked)
        ? marked.replace(/<meta\b[^>]*\bname\s*=\s*["']robots["'][^>]*>/i, () => noindexMeta)
        : marked.replace('</head>', () => `${noindexMeta}\n</head>`);
    }
    return siteKind === 'creator' || siteKind === 'admin'
      ? marked.replace('href="/icons/apple-touch-icon.png"', `href="/icons/${siteKind}-apple-touch.png"`)
      : marked;
  };
  // An address the app has no page for, or a dynamic entity that does not exist, answers 404 with a do-not-index hint,
  // so search engines never index empty "not found" pages (audit L10). The app still renders its own not-found page.
  if (!knownAppPath(path, siteKind) || (!meta && DYNAMIC_ENTITY_PATH.test(path))) {
    const h = new Headers(res.headers); h.set('x-robots-tag', 'noindex, nofollow'); h.set('cache-control', 'no-store');
    h.delete('content-length'); h.delete('etag');
    return new Response(method === 'HEAD' ? null : withSiteAssets(await res.text()), { status: 404, headers: h });
  }
  if (!meta || meta === 'error') {
    const h = new Headers(res.headers); h.delete('content-length'); h.delete('etag');
    return new Response(method === 'HEAD' ? null : withSiteAssets(await res.text()), { status: res.status, headers: h });
  }
  const h = new Headers(res.headers); h.delete('content-length'); h.delete('etag');
  if (meta.noindex) h.set('x-robots-tag', 'noindex, nofollow');
  // A page without a picture of its own shares the site's logo card (scripts/splash.mjs).
  const shared = meta.image ? meta : { ...meta, image: `${metaOrigin}/icons/og-${siteKind === 'creator' ? 'creator' : 'play'}.png` };
  return new Response(method === 'HEAD' ? null : injectMeta(withSiteAssets(await res.text()), metaOrigin, shared, { playOrigin: sites.play }), { status: 200, headers: h });
});

// ----- wiring ----------------------------------------------------------------------------------
const providers = new Map<string, OAuthProvider<Env>>();
function provider(origin: string, accessTtl: number, grantTtl: number): OAuthProvider<Env> {
  const key = `${origin}|${accessTtl}|${grantTtl}`;
  let p = providers.get(key);
  if (!p) {
    p = new OAuthProvider<Env>({
      apiRoute: '/mcp',
      apiHandler: { fetch: (req: Request, env: Env, ctx: ExecutionContext) => handleMcp(req, env, ((ctx as any).props || {}) as McpAuthProps, originOf(env, req)) } as any,
      defaultHandler: { fetch: (req: Request, env: Env, ctx: ExecutionContext) => app.fetch(req, env, ctx) } as any,
      authorizeEndpoint: '/authorize',
      tokenEndpoint: '/oauth/token',
      clientRegistrationEndpoint: '/oauth/register',
      scopesSupported: ['games', 'offline_access'],
      requiredScopes: ['games'],
      accessTokenTTL: Math.max(60, accessTtl),      // access tokens are short-lived…
      refreshTokenTTL: Math.max(3600, grantTtl),    // …and the whole authorization expires, forcing a fresh approval
      clientIdMetadataDocumentEnabled: true,
      allowPrivateUseRedirectUris: true,            // native clients (Cursor, desktop apps) use custom URI schemes
      resourceMetadata: { resource: `${origin}/mcp`, authorization_servers: [origin], resource_name: 'HearthCade MCP', bearer_methods_supported: ['header'] },
    });
    if (providers.size > 8) providers.clear();
    providers.set(key, p);
  }
  return p;
}

/** What an agent with no token is told, in words it can act on. The challenge header stays as the standard requires. */
function accessHelp(origin: string, hadToken: boolean, accessTtl: number) {
  const refresh = `POST ${origin}/oauth/token with grant_type=refresh_token, refresh_token=<your refresh token> and client_id=<your client id>. The answer has a new access_token and a new refresh_token; keep both.`;
  // an agent that sent a token only needs to refresh it: the short answer, with the full sign-in steps one request away
  if (hadToken) return {
    error: 'invalid_token',
    error_description: `This access token is not valid any more (access tokens last ${Math.round(accessTtl / 60)} minutes). Refresh it and repeat the call; nothing in the project is lost.`,
    refresh: refresh,
    if_the_refresh_is_refused: `The user revoked access or the authorization reached its end: sign in again. ${origin}/mcp without an Authorization header answers with the sign-in steps (how_to_connect).`,
  };
  return {
    error: 'invalid_token',
    error_description: hadToken ? `This access token is not valid any more. Access tokens last ${Math.round(accessTtl / 60)} minutes; get a new one with your refresh token (see if_you_had_a_token) and repeat the call. Nothing in the project is lost.` : 'Sign-in is required. This server uses OAuth; there are no API keys. See how_to_connect.',
    if_you_had_a_token: `${refresh} Only when that is refused too (the user revoked access, or the whole authorization reached its end) start again with how_to_connect.`,
    how_to_connect: {
      if_your_client_supports_mcp_oauth: `Add ${origin}/mcp as a remote MCP server (Streamable HTTP). The client discovers sign-in from ${origin}/.well-known/oauth-protected-resource/mcp and opens a browser for the user.`,
      if_you_cannot_open_a_browser: [
        `1. POST ${origin}/oauth/device with the form field client_name=<your agent's name>. No authentication is needed. The answer has device_code, user_code and verification_uri_complete.`,
        '2. Show verification_uri_complete to your user and ask them to open it in any browser, sign in (or create an account) and choose Allow. They have 15 minutes.',
        `3. Every 5 seconds, POST ${origin}/oauth/token with grant_type=${DEVICE_GRANT} and device_code=<device_code>. It answers authorization_pending until the user approves, then access_token and refresh_token.`,
        `4. Call ${origin}/mcp with the header "Authorization: Bearer <access_token>". Start with initialize, then tools/list, then the get_started tool.`,
        `5. The access token lasts ${Math.round(accessTtl / 60)} minutes. When a call answers 401, ${refresh}`,
      ],
      example: `curl -s -X POST ${origin}/oauth/device -d client_name=my-agent`,
      if_you_get_403_error_code_1010: "That answer comes from the network in front of this server and means your HTTP client's User-Agent was refused (Python urllib's default is). Send a descriptive User-Agent header such as my-agent/1.0.",
      for_your_user: `Open ${resolveSiteOrigins({ PUBLIC_ORIGIN: origin }, new URL(origin)).creator}/ to see how to connect an agent.`,
    },
  };
}

// Pages ask for their own agent cluster (Origin-Agent-Cluster). Games are served from sibling subdomains of the same site
// (<script>.<account>.workers.dev), and Chrome keeps same-site frames in one process, so a game that is busy loading
// froze the platform page around it. An origin-keyed page gets a process of its own, and so does the game frame inside
// it. web/public/_headers does the same for the web app's static pages, and the game runtime for game pages.
// They also refuse to be framed by any other site (clickjacking of sign-in, purchase and consent buttons) and send
// baseline security headers (nosniff, Referrer-Policy, and HSTS on https:) without overwriting stricter Admin headers
// or permissive /embed/* CSP headers already set on the response.
function isolated(res: Response, https = false, site: Site = 'play', env?: Partial<Pick<Env, 'GAME_HOST'>>): Response {
  if (res.status === 101 || !(res.headers.get('content-type') || '').includes('text/html')) return res;
  const needOac = !res.headers.has('origin-agent-cluster');
  const needCsp = !res.headers.has('content-security-policy');
  const csp = res.headers.get('content-security-policy') || '';
  const needXfo = !res.headers.has('x-frame-options') && !/frame-ancestors \*/.test(csp);
  const needNoSniff = !res.headers.has('x-content-type-options');
  const needRef = !res.headers.has('referrer-policy');
  const needHsts = https && !res.headers.has('strict-transport-security');
  if (!needOac && !needCsp && !needXfo && !needNoSniff && !needRef && !needHsts) return res;
  const set = (h: Headers) => {
    if (needOac) h.set('origin-agent-cluster', '?1');
    if (needCsp) h.set('content-security-policy', platformCsp({ site, env, https }));
    // the embed card (/embed/:slug) is the one page other sites may frame: it says so in its own CSP
    if (needXfo) h.set('x-frame-options', 'SAMEORIGIN');
    if (needNoSniff) h.set('x-content-type-options', 'nosniff');
    if (needRef) h.set('referrer-policy', 'strict-origin-when-cross-origin');
    if (needHsts) h.set('strict-transport-security', 'max-age=31536000; includeSubDomains');
  };
  // in place where possible, so a precompressed body keeps its encodeBody "manual" (see unlisted)
  try { set(res.headers); return res; } catch { /* headers of a fetched response */ }
  const h = new Headers(res.headers); set(h);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

const PUBLIC_MEDIA_PATH = /^\/api(?:\/v1)?\/media\/(?:covers|shots)\//;
/** Personal pages, sign-in, the API and MCP are never indexed, whatever answers them (src/seo.ts). */
function unlisted(path: string, res: Response): Response {
  // SEO-1: public cover and screenshot media stay indexable for social cards and search thumbnails;
  // private/unpublished or hidden-game media sets its own x-robots-tag in src/routes/api/storage.ts.
  if (PUBLIC_MEDIA_PATH.test(path) && (res.status === 200 || res.status === 206) && (res.headers.get('cache-control') || '').startsWith('public')) return res;
  if (!isNoindexPath(path) || res.status === 101 || res.headers.has('x-robots-tag')) return res;
  // set in place where the headers can be changed: a new Response would lose encodeBody "manual" (a precompressed game
  // file would be compressed a second time)
  try { res.headers.set('x-robots-tag', 'noindex, nofollow'); return res; } catch { /* headers of a fetched response */ }
  const h = new Headers(res.headers); h.set('x-robots-tag', 'noindex, nofollow');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

/** Every fetch() a game's Dynamic Worker makes (its server code, and the runtime's calls to the platform) comes here
    (src/game-host.ts): the admin's blocked hosts are refused, calls to the platform are answered in-process (one Worker
    does not reach itself over HTTP) and say which game made them, whatever the game's code put in the headers. */
export class GameOutbound extends WorkerEntrypoint<Env, OutboundParams> {
  async fetch(request: Request): Promise<Response> {
    const raw = this.ctx.props;
    let sites: { creator?: string; admin?: string } = {};
    try { sites = resolveSiteOrigins(this.env, new URL(raw.platform || this.env.PUBLIC_ORIGIN || 'https://hearthcade.com')); } catch { /* ignore */ }
    const p: OutboundParams = {
      ...raw,
      creator: this.env.CREATOR_ORIGIN || raw.creator || sites.creator,
      admin: this.env.ADMIN_ORIGIN || raw.admin || sites.admin,
      gameHost: this.env.GAME_HOST ? gameHostName(this.env) : raw.gameHost,
    };
    const blocked = (url: string, reason?: string) => {
      console.log(JSON.stringify({ outbound: 'blocked', game: p.game, env: p.env, url: String(url || '').split('?')[0], reason }));
      return Response.json({ error: reason, code: 'outbound_blocked' }, { status: 403 });
    };
    const d = outboundDecision(request.url, p);
    if (!d.allow) return blocked(request.url, d.reason);
    if (d.platform) {
      const r = new Request(request);
      r.headers.set('x-gcp-game', String(p.game || ''));
      r.headers.set('x-gcp-env', String(p.env || ''));
      return handler.fetch(r, this.env, this.ctx);
    }
    if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') {
      return blocked(request.url, 'External outbound fetches from game server code are disabled in sandbox.');
    }
    const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
    let curUrl = request.url;
    let method = request.method;
    const headers = new Headers(request.headers);
    let body: ArrayBuffer | undefined;
    if (method !== 'GET' && method !== 'HEAD' && request.body != null) {
      const capped = await readCapped(request, MAX_GAME_OUTBOUND_BODY_BYTES);
      if (capped === null) {
        return Response.json({ error: 'Outbound request body too large.', code: 'outbound_too_large' }, { status: 413 });
      }
      body = capped.buffer as ArrayBuffer;
    }
    for (let hop = 0; ; hop++) {
      const init: RequestInit = { method, headers, redirect: 'manual' };
      if (body !== undefined && method !== 'GET' && method !== 'HEAD') init.body = body;
      const res = await fetch(new Request(curUrl, init));
      if (!REDIRECT_STATUS.has(res.status)) return res;
      const loc = res.headers.get('location');
      if (!loc) return res;
      try { await res.body?.cancel?.(); } catch { /* ignore */ }
      if (hop >= 5) return blocked(curUrl, 'Too many redirects.');
      let next: URL;
      try { next = new URL(loc, curUrl); } catch { return blocked(loc, 'Bad redirect URL.'); }
      const nd = outboundDecision(next.href, p);
      if (!nd.allow || nd.platform) {
        return blocked(next.href, nd.platform ? 'Redirects to the platform are blocked.' : nd.reason);
      }
      if (next.origin !== new URL(curUrl).origin) {
        headers.delete('authorization');
        headers.delete('cookie');
        headers.delete('cookie2');
        headers.delete('x-gcp-game');
        headers.delete('x-gcp-env');
        headers.delete('x-gcp-key');
        headers.delete('x-gcp-play');
      }
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
        method = 'GET';
        body = undefined;
        headers.delete('content-length');
        headers.delete('content-type');
      }
      curUrl = next.href;
    }
  }
}

/**
 * The money lane's lease. Each money job renews it to this long before it starts, which is longer than any money job's
 * timeout (src/rankings.ts JOBS), so it does not run out under a run that is still going; after an overrun it is left to
 * run out, so the next tick skips the lane and the one after runs it again.
 */
const MONEY_LANE_LEASE = 'lane:money';
const MONEY_LANE_LEASE_MS = 15 * 60_000;

/** Positive event.cron dispatcher across the 5 staggered lanes (wrangler.jsonc, src/rankings.ts). */
export async function dispatchScheduledCron(cron: string, env: Env): Promise<void> {
  if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') {
    const { runInSandboxCronContext } = await import('./sandbox/ai');
    return runInSandboxCronContext(() => runScheduledCron(cron, env));
  }
  return runScheduledCron(cron, env);
}

async function runScheduledCron(cron: string, env: Env): Promise<void> {
  const job = (name: string, fn: () => Promise<unknown>) => runJob(env, name, fn);
  switch (cron) {
    case CRON_MINUTE: {
      // * * * * * — fast 1-minute lane (sequential/lightweight)
      await job('playing', () => refreshCatalog(env, false));
      await job('pipeline reconcile', () => reconcilePipelineJobs(env, env.PUBLIC_ORIGIN || 'https://hearthcade.com'));
      await job('jam translations', async () => {
        if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox' && !(await (await import('./sandbox/faults')).hasActiveSandboxFault(env, 'ai'))) {
          return { skipped: 'sandbox_zero_billing' };
        }
        return jamTranslateDue(env.DB, (system: string, data: string, check: (text: string) => unknown) => writeChecked(env, 'event_translate', system, data, check));
      });
      break;
    }
    case CRON_MONEY: {
      // */10 * * * * — Lane A: Money & Outbox STRICTLY SERIALIZED, under one lease (review 2026-12-19 E6). A run still
      // going when the next tick fires holds the lease, so the next tick skips the lane. A job's timeout only stops the
      // wait, not the job: once a money job has overrun it, no other money job starts beside it, in this run or the next,
      // and the lease is left to run out instead of being released.
      const lane = await acquireLease(env, MONEY_LANE_LEASE, MONEY_LANE_LEASE_MS).catch((e) => { console.error('money lane lease failed', e); return null; });
      if (!lane) { console.warn('money lane skipped: an earlier run still holds it'); break; }
      let overran = false;
      const money = async (step: () => Promise<JobResult>) => {
        if (overran) return;
        if (!(await renewLease(env, lane).catch(() => false))) { overran = true; return; }
        if ((await step()) === 'timeout') overran = true;
      };
      try {
        await money(() => job('stripe events', () => retryStripeEvents(env)));
        await money(() => job('sale charges', () => readSaleCharges(env)));
        await money(() => job('takedown awards', () => finishTakedowns(env)));
        await money(() => job('removal refunds', () => removalRefunds(env)));
        await money(() => job('refund notices', () => refundNoticesDue(env)));
        await money(() => job('commission change', () => applyCommissionChange(env)));
        // the outboxes move no money: they still run when a money job overran
        await job('email outbox', () => drainOutbox(env));
        await job('push outbox', () => drainPushOutbox(env));
      } finally {
        if (!overran) await releaseLease(env, lane).catch((e) => console.error('money lane lease release failed', e));
      }
      break;
    }
    case CRON_AI: {
      // 4,14,24,34,44,54 * * * * — Lane B: AI Triage & Moderation Queues
      await job('risk model', async () => runRiskQueue(env, await getSettings(env)));
      await job('sale risk retry', () => retrySaleRisk(env));
      // jams: lock entries & revoke unused passes at close, advance auditing/auto-freeze, fulfill awards & expire promos/holds, then send phase notices
      await job('jams', async () => {
        const errs: string[] = [];
        try { await runJamJudgeTick(env); } catch (e) { errs.push(`judge: ${(e as Error).message}`); }
        try { await runJamAwardsTick(env); } catch (e) { errs.push(`awards: ${(e as Error).message}`); }
        try { await jamNotices(env.DB); } catch (e) { errs.push(`notices: ${(e as Error).message}`); }
        if (errs.length) throw new Error(errs.join('; '));
      });
      await job('copyright restores', () => restoreDue(env));
      await job('ai triage', async () => {
        if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox' && !(await (await import('./sandbox/faults')).hasActiveSandboxFault(env, 'ai'))) {
          return { skipped: 'sandbox_zero_billing' };
        }
        return runAiTriageQueues(env);
      });
      // what waits for an admin and has no email of its own: each new item announced once (src/admin-inbox.ts)
      await job('admin queues', () => { const base = env.PUBLIC_ORIGIN || 'https://hearthcade.com'; return announceQueues(env, notifyAdmins, env.ADMIN_ORIGIN || resolveSiteOrigins({ ...env, PUBLIC_ORIGIN: base }, new URL(base)).admin); });
      break;
    }
    case CRON_ANALYTICS: {
      // 7,17,27,37,47,57 * * * * — Lane C: Analytics, Rankings & Housekeeping
      await job('engagement', async () => { const t = now(); await env.DB.batch([engagementStmt(env.DB, t), engagementClearStmt(env.DB, t)]); await env.DB.batch(tuneStmts(env.DB)); await graduate(env, await getSettings(env)); });
      await job('trending', async () => { await env.DB.batch([recentStmt(env.DB)]); });
      await job('picks', () => ensurePicks(env));
      await job('challenges', async () => { await ensureWeeklyChallenge(env.DB); await ensureDailyChallenge(env.DB); });
      await job('rollout', () => rolloutRuntime(env));
      await job('mature', () => backfillMature(env, 20));
      await job('debug sessions', () => reapDebugSessions(env));
      await job('identity index', () => backfillIdentity(env, 10));
      await job('ad conversions', () => runAdEvents(env));
      break;
    }
    case CRON_DAILY: {
      // 17 3 * * * — Daily Lane: deterministic sequential execution
      const t = now();
      await job('admin alerts', () => pruneAlerts(env, t));
      await job('cleanup', () => eachStmt([
        env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(t),
        // kept after its sign-in ended, so a later "sign out everywhere else" still stops the bench it opened (src/norulo.ts)
        env.DB.prepare('DELETE FROM workbench_logins WHERE opened_at < ? AND login_id NOT IN (SELECT id FROM sessions)').bind(t - 90 * 86400000),
        env.DB.prepare('DELETE FROM uploads WHERE expires_at < ?').bind(t),
        env.DB.prepare('DELETE FROM downloads WHERE expires_at < ?').bind(t),
        env.DB.prepare('DELETE FROM device_codes WHERE expires_at < ?').bind(t - 86400000),
        env.DB.prepare('DELETE FROM rate_limits WHERE reset_at < ?').bind(t),
        env.DB.prepare('DELETE FROM mcp_reads WHERE at < ?').bind(t - 86400_000),
        env.DB.prepare('DELETE FROM login_challenges WHERE expires_at < ?').bind(t),
        env.DB.prepare('DELETE FROM email_codes WHERE expires_at < ?').bind(t),
        env.DB.prepare('DELETE FROM signup_links WHERE expires_at < ?').bind(t),
        env.DB.prepare('DELETE FROM passkey_challenges WHERE expires_at < ?').bind(t),
        ...adCleanupStmts(env.DB, t),
        env.DB.prepare('DELETE FROM sign_in_handoffs WHERE expires_at < ?').bind(t),
        env.DB.prepare('DELETE FROM coupon_holds WHERE expires_at < ?').bind(t),
        env.DB.prepare('DELETE FROM promo_holds WHERE expires_at < ?').bind(t),
        // which creator's Stripe account a Checkout Session ran on: only needed until it is paid or expires
        env.DB.prepare('DELETE FROM checkout_sessions WHERE created_at < ?').bind(t - 30 * 86400000),
        env.DB.prepare("DELETE FROM plays WHERE kind = 'verify' AND started_at < ?").bind(t - 7 * 86400000),
        // preview test bots (src/bots.ts): a fleet removes its bots' sessions when it stops; these catch one that never did
        env.DB.prepare("DELETE FROM plays WHERE kind = 'bot' AND started_at < ?").bind(t - 86400000),
        env.DB.prepare("UPDATE bot_fleets SET ended_at = ends_at, summary = COALESCE(summary, '{\"why\":\"closed by the daily cleanup\"}') WHERE ended_at IS NULL AND ends_at < ?").bind(t - 3600000),
        env.DB.prepare('DELETE FROM bot_fleets WHERE started_at < ?').bind(t - 90 * 86400000),
        env.DB.prepare('DELETE FROM ai_usage WHERE day < ?').bind(dayOf(t - 60 * 86400000)),
        env.DB.prepare('DELETE FROM dup_judgments WHERE created_at < ?').bind(t - 30 * 86400000),
        // the AI layer's call log (src/ai.ts): a month is enough to compare models and costs
        env.DB.prepare('DELETE FROM ai_calls WHERE at < ?').bind(t - 30 * 86400000),
        // kept review translations (src/review-translate.ts): one asked for again after this is simply made again
        env.DB.prepare('DELETE FROM review_translations WHERE created_at < ?').bind(t - 90 * 86400000),
        env.DB.prepare('DELETE FROM matches WHERE created_at < ?').bind(t - 30 * 86400000),   // ratings stay; the match log is a month
        oldSeatsStmt(env.DB, t - 86400000),   // a match lasts an hour: older seats lead nowhere
        oldPicksStmt(env.DB, t),
        ...verifierCleanupStmts(env.DB, t - 86400000),
        ...claimedGuestCleanupStmts(env.DB, t - 30 * 86400000),
        ...idleGuestCleanupStmts(env.DB, t - GUEST_IDLE_DAYS * 86400000),   // guests who never came back keep nothing forever
      ]));
      await job('fingerprints', () => backfill(env, 20));
      await job('idle previews', () => retireIdlePreviews(env));
      await job('old versions', () => purgeOldVersions(env));
      await job('removed game data', () => purgeRemovedGameData(env));
      await job('old feedback', () => purgeOldFeedback(env));
      await job('old chat', async () => eachStmt(socialCleanupStmts(env.DB, t, Math.max(7, Number((await getSettings(env)).dm_keep_days) || 365))));
      await job('risk daily', async () => dailyRisk(env, await getSettings(env)));
      await job('live patrol', () => livePatrol(env, t));
      await job('gift requests', () => eachStmt(giftCleanupStmts(env, t)));
      await job('trials', () => env.DB.prepare('DELETE FROM trial_launches WHERE started_at < ? AND trial_until < ?').bind(t - 7 * 86400000, t).run());
      break;
    }
    default:
      console.warn('unknown cron trigger', cron);
  }
}

function withSandboxNoindex(res: Response): Response {
  if (res.status === 101) return res;
  try { res.headers.set('x-robots-tag', 'noindex, nofollow'); return res; } catch { /* immutable headers */ }
  const h = new Headers(res.headers);
  h.set('x-robots-tag', 'noindex, nofollow');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

async function handlePlatformFetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (!env.SESSION_SECRET) return new Response('Server is missing the SESSION_SECRET secret.', { status: 500 });
  const origin = originOf(env, request), url = new URL(request.url);
  // The shared game host (src/game-host.ts): requests for <script>[suffix].<GAME_HOST> are games and nothing else, so a game's
  // address never reaches the platform's pages, API or cookies. Games still on a Worker of their own are not routed here
  // (their per-script route is more specific than the wildcard).
  const gh = gameHostName(env);
  const puiHost = pluginUiHost(env, PLUGIN_UI_LABEL);
  // plugins' own pages run in a frame of their own on the game site (src/plugin-ui.ts): never a game, never the platform
  const uiSites = resolveSiteOrigins(env, url);
  const uiAncestors = () => Array.from(new Set([env.CREATOR_ORIGIN ? env.CREATOR_ORIGIN.replace(/\/+$/, '') : uiSites.creator].filter(Boolean)));
  if (puiHost && hostKind(env) !== 'local' && url.host.toLowerCase() === puiHost) {
    if (url.pathname === '/robots.txt' && (request.method === 'GET' || request.method === 'HEAD')) {
      return new Response(request.method === 'HEAD' ? null : adminRobotsTxt(), {
        status: 200,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=3600', 'x-robots-tag': 'noindex, nofollow' },
      });
    }
    return url.pathname === PLUGIN_UI_PATH && request.method === 'GET' ? pluginUiFrame(uiAncestors(), connectOrigins(url.searchParams.get('c'))) : new Response('Not found', { status: 404, headers: { 'x-robots-tag': 'noindex, nofollow' } });
  }
  if (gh && hostKind(env) !== 'local' && url.host.toLowerCase().endsWith('.' + gh)) {
    const matched = matchGameRequest(env, url);
    if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox' && matched?.script && /^\/(?:sdk\/|kits\/|vendor\/|api\/(?:v1\/)?rt\/)/.test(url.pathname)) {
      const res = await app.fetch(request, env, ctx);
      if (res.status !== 101 && !res.headers.has('x-robots-tag')) {
        const headers = new Headers(res.headers);
        headers.set('x-robots-tag', 'noindex, nofollow');
        return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
      }
      return res;
    }
    const exp = (ctx as unknown as { exports?: { GameOutbound?: (o: { props: OutboundParams }) => Fetcher } }).exports;
    const lc = env.LOADER && exp?.GameOutbound ? { loader: env.LOADER, outbound: (props: OutboundParams) => exp.GameOutbound!({ props }) } : null;
    return serveSharedGame(request, env, ctx, matched || { script: null }, env.PUBLIC_ORIGIN || origin, lc);
  }
  if (url.pathname === PLUGIN_UI_PATH && request.method === 'GET') {
    return puiHost && hostKind(env) !== 'local' ? Response.redirect(`https://${puiHost}${PLUGIN_UI_PATH}${url.search}`, 302) : pluginUiFrame(uiAncestors(), connectOrigins(url.searchParams.get('c')));
  }
  const reqSites = resolveSiteOrigins(env, url), reqSite = siteOfUrl(url, reqSites);
  if (reqSites.split && reqSite === 'admin' && /^\/(?:mcp|oauth|authorize|\.well-known)(?:\/|$)/.test(url.pathname)) {
    return new Response('Not found', { status: 404, headers: { 'x-robots-tag': 'noindex, nofollow', 'cache-control': 'no-store' } });
  }
  const moved = canonicalRedirect(env, url, request.method);
  if (moved) return moved;
  const staticRes = await servePlatformStaticAsset(request, env, url, reqSite === 'other' ? 'play' : reqSite);
  if (staticRes) return staticRes;

  let s;
  try { s = await getSettings(env); } catch { return new Response('Database is not initialised. Run the D1 migrations.', { status: 500 }); }
  const p = provider(origin, s.oauth_access_ttl_s, s.oauth_grant_ttl_s);

  // Reject OAuth DCR registering HearthCade's own platform origins as redirect URIs (prevents split-endpoint AS Mix-Up).
  if (request.method === 'POST' && url.pathname === '/oauth/register') {
    const reg = await request.clone().json<{ redirect_uris?: unknown[] }>().catch(() => null);
    if (reg && Array.isArray(reg.redirect_uris)) {
      const forbidden = new Set([origin, env.PUBLIC_ORIGIN, env.CREATOR_ORIGIN, env.ADMIN_ORIGIN].filter(Boolean).map((x) => { try { return new URL(x!).origin; } catch { return ''; } }).filter(Boolean));
      const badUri = reg.redirect_uris.some((u) => {
        if (typeof u !== 'string') return true;
        try { const pu = new URL(u); return forbidden.has(pu.origin) || (!!gh && (pu.hostname.toLowerCase() === gh || pu.hostname.toLowerCase().endsWith('.' + gh))); } catch { return false; }
      });
      if (badUri) {
        return new Response(JSON.stringify({ error: 'invalid_redirect_uri', error_description: 'Platform URLs cannot be registered as OAuth redirect URIs.' }), { status: 400, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
      }
    }
  }
  // Device-grant polls arrive at the standard token endpoint; the provider does not know that grant, so they are ours.
  if (request.method === 'POST' && url.pathname === '/oauth/token') {
    const body = await request.clone().text().catch(() => '');
    if (new URLSearchParams(body).get('grant_type') === DEVICE_GRANT) return p.fetch(new Request(new URL('/oauth/device/token', url), { method: 'POST', headers: request.headers, body }), env, ctx);
  }
  const res = await p.fetch(request, env, ctx);

  if (url.pathname === '/mcp' && res.status === 401) {
    const h = new Headers(res.headers);
    h.set('content-type', 'application/json'); h.delete('content-length');
    return new Response(JSON.stringify(accessHelp(origin, /^bearer\s+\S/i.test(request.headers.get('authorization') || ''), Math.max(60, s.oauth_access_ttl_s)), null, 2), { status: 401, headers: h });
  }
  if (url.pathname === '/.well-known/oauth-authorization-server' && res.ok && request.method === 'GET') {
    const meta = await res.clone().json<Record<string, unknown>>().catch(() => null);
    if (meta) {
      const grants = Array.isArray(meta.grant_types_supported) ? (meta.grant_types_supported as string[]) : [];
      const h = new Headers(res.headers); h.delete('content-length');
      return new Response(JSON.stringify({ ...meta, device_authorization_endpoint: `${origin}/oauth/device`, grant_types_supported: [...new Set([...grants, DEVICE_GRANT])] }), { status: 200, headers: h });
    }
  }
  return isolated(unlisted(url.pathname, res), url.protocol === 'https:', reqSite === 'other' ? 'play' : reqSite, env);
}

const handler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') {
      const url = new URL(request.url);
      const [{ enforceSandboxEntryGate }, { parseSandboxRequestContext, runWithSandboxContext }, { handleSandboxRoute }] = await Promise.all([
        import('./sandbox/access'),
        import('./sandbox/faults'),
        import('./sandbox/control'),
      ]);
      const gated = await enforceSandboxEntryGate(request, env);
      if (gated) return withSandboxNoindex(gated);
      const sbxCtx = parseSandboxRequestContext(request, env);
      const res = await runWithSandboxContext(sbxCtx, async () => {
        const ctrl = await handleSandboxRoute(request, env, ctx, {
          fetch: (r, e, c) => handlePlatformFetch(r, e, c),
          scheduled: (ev, e, c) => handler.scheduled(ev, e, c),
          dispatchCron: dispatchScheduledCron,
        });
        if (ctrl) return ctrl;
        if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/robots.txt') {
          return new Response(request.method === 'HEAD' ? null : SANDBOX_ROBOTS_TXT, {
            status: 200,
            headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=300', 'x-robots-tag': 'noindex, nofollow' },
          });
        }
        if ((request.method === 'GET' || request.method === 'HEAD') && (url.pathname === '/sitemap.xml' || /^\/google[0-9a-f]{16}\.html$/.test(url.pathname))) {
          return new Response(request.method === 'HEAD' ? null : 'Not found', {
            status: 404,
            headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow' },
          });
        }
        return handlePlatformFetch(request, env, ctx);
      });
      return withSandboxNoindex(res);
    }
    return handlePlatformFetch(request, env, ctx);
  },
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    // Everything the store keeps in order runs in staggered serialized lanes (src/rankings.ts lists them);
    // each job records its last run for the admin overview.
    ctx.waitUntil(dispatchScheduledCron(event.cron, env));
  },
} satisfies ExportedHandler<Env>;
export default handler;

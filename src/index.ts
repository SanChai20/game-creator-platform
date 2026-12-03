// HearthCade platform Worker: web API, OAuth authorization server, MCP server, and static hosting
// for the web app, the SDK, the kits and the vendored Three.js build.
// @ts-ignore plain JS module
import { removalRefunds } from './refunds';
import { phaseNotices as jamNotices } from './jams.js';
import { AuthorizationError, CimdFetchError, OAuthProvider, type ConsentDescription } from '@cloudflare/workers-oauth-provider';
import { Hono } from 'hono';
import { AppError, type Env, type User } from './env';
// @ts-ignore plain JS module
import { describeError } from './error-catalog.js';
import { loginIdOf, rateLimit, sessionToken, userFromRequest, type AppVariables } from './auth';
import { checkCode, confirmedUntil, markConfirmed, startCode } from './email-auth';
import { sendAuthMail } from './auth-mail';
import { gameBindings, rolloutRuntime } from './deploy';
import { pageIsolation, withIsolation } from './page-isolation';
import { eachStmt, purgeOldVersions, purgeRemovedGameData, retireIdlePreviews } from './cleanup';
import { reapDebugSessions } from './debug';
import { purgeOldFeedback } from './feedback';
import { dispatchGame, type Namespace } from './dispatch';
import { gameHostName, hostKind, matchGameRequest, type OutboundParams } from './hosting';
import { serveSharedGame } from './game-host';
import { CLOCK_HEADER } from './clock-ticket';
import { WorkerEntrypoint } from 'cloudflare:workers';
// @ts-ignore plain JS module
import { outboundDecision } from './runtime/outbound-worker.js';

const DAILY_CRON = '17 3 * * *';   // must match the first cron in wrangler.jsonc
const MINUTE_CRON = '* * * * *';
import { handleMcp } from './mcp/server';
import { listSelectableProjects, resolveAllowedProjects, type McpAuthProps, type SelectableProject } from './mcp/scope';
import { THREE_VERSION } from './generated/runtime-source';
import { getProject, getVersion } from './projects';
import { admin } from './routes/admin';
import { api, autoPayouts, retryTransfers } from './routes/api';
import { DEVICE_GRANT, deviceApi, deviceOAuth, type TokenExchange } from './routes/device';
import { rt } from './routes/rt';
import { social } from './routes/social';
import { follows } from './routes/follows';
// @ts-ignore plain JS module
import { creatorOf, followerCount } from './follows.js';
import { push } from './routes/push';
import { collab } from './routes/collab';
import { download, upload } from './routes/upload';
import { getSettings } from './settings';
import { dayOf, esc, now, parseJson } from './util';
import { GUIDES, adminRobotsTxt, creatorHomePage, creatorPage, creatorRobotsTxt, gamePage, homePage, injectMeta, isPrivatePath, llmsTxt, robotsTxt, siteJsonLd, sitemapXml, staticPage, type PageMeta, type SitemapEntry } from './seo';
import { resolveSiteOrigins, siteOfUrl, siteRedirectUrl, type Site, type SiteOrigins } from './sites';
import { GENRES } from '../web/src/gamemeta';
import { embedHtml, embedLang, embedSize, oembed, shareDescription, slugFromUrl, type ShareGame } from './share';
import { onlineNow } from './analytics';
import { TAGS, normalizeStoredTags } from '../web/src/tags';
import { OPERATOR } from '../web/src/operator';
import { backfill, backfillIdentity } from './originality-check';
import { backfillMature } from './mature';
import { TOKENS_CSS } from '../web/src/ui/tokens';
import { langTag, pageLang, TEXT } from './consent-text';
import type { Lang } from '../web/src/i18n/langs';
// @ts-ignore plain JS module
import { handle as handleGame } from './runtime/game-worker.js';
// @ts-ignore plain JS module
import { idleGuestCleanupStmts, verifierCleanupStmts } from './player-data.js';
// @ts-ignore plain JS module
import { claimedGuestCleanupStmts } from './session-binding.js';
// @ts-ignore plain JS module
import { oldSeatsStmt } from './match-seats.js';
// @ts-ignore plain JS module
import { cleanupStmts as socialCleanupStmts } from './social-rules.js';

import { recentStmt, refreshCatalog } from './catalog';
import { giftCleanupStmts } from './gifts';
import { ensurePicks, oldPicksStmt, runJob } from './rankings';
import { engagementStmt, graduate, tuneStmts } from './store-quality';
import { desktop } from './desktop';
import { acpApi, acpCleanupStmts, acpMachine, acpRegistry, BRIDGE_FILE } from './acp';
import { serveInstaller } from '../acp-bridge/install/fill.mjs';
export { GameRoom } from './room';
export { Matchmaker } from './matchmaker';
export { BotFleet } from './bots';
export { Pipeline } from './pipeline';
export { SocialHub } from './social';
export { PlayClock, GameTally } from './clock-do';
export { AcpHub } from './acp';

type App = { Bindings: Env; Variables: AppVariables };
const app = new Hono<App>();
const originOf = (env: Env, req: Request) => resolveSiteOrigins(env, new URL(req.url)).play;

// Machine endpoints that keep answering on the Worker's other hosts (workers.dev, www): game Workers deployed before a
// domain move call back to the address they were deployed with, and agents keep their configured MCP URL. None of them
// sets a cookie. Everything else (pages, cookie-session API) moves to its canonical site origin.
const MACHINE_PATHS = /^\/(acp\/|api\/rt\/|api\/upload\/|api\/download\/|api\/stripe\/webhook$|mcp(\/|$)|oauth\/(token|register|device(\/token)?)$|\.well-known\/|sdk\/|kits\/|vendor\/|guides\/|templates\/|cli\/|__game\/)/;
const NON_PAGE_PATHS = /^\/(?:api\/|assets\/|fonts\/|icons\/|acp-icons\/|download\/|embed\/|oembed$|authorize$|favicon\.svg$|manifest\.webmanifest$|sw\.js$|offline\.html$|robots\.txt$|sitemap\.xml$|llms(?:-full)?\.txt$)/;
export function canonicalRedirect(env: Pick<Env, 'PUBLIC_ORIGIN' | 'CREATOR_ORIGIN' | 'ADMIN_ORIGIN' | 'DEPLOY_DRIVER'>, url: URL, method = 'GET'): Response | null {
  if (MACHINE_PATHS.test(url.pathname)) return null;
  const origins = resolveSiteOrigins(env, url);
  const cur = siteOfUrl(url, origins);
  if (cur !== 'other' && ((method !== 'GET' && method !== 'HEAD') || NON_PAGE_PATHS.test(url.pathname))) return null;
  const to = siteRedirectUrl(url, origins);
  if (!to || to === url.href) return null;
  return new Response(null, { status: 308, headers: { location: to, 'cache-control': 'no-store' } });
}

app.onError((e, c) => {
  // key and params: which message this is and the values in it (src/error-catalog.js), so the web app can show it in
  // the reader's language; error stays the English text that agents and older pages read
  if (e instanceof AppError) return c.json({ error: e.message, code: e.code, hint: e.hint, ...describeError(e.message) }, e.status as any);
  // A burst the database cannot take right now (D1 refuses work over a 10-second window): the page retries in a moment
  // (web/src/lib.tsx api), so a rush of players turns into a short wait instead of an error.
  if (/D1 DB is overloaded|D1_ERROR: .*(overloaded|Too many requests)/i.test(String((e as Error)?.message || ''))) {
    console.warn('busy', c.req.method, new URL(c.req.url).pathname);
    c.header('retry-after', '1');
    return c.json({ error: 'The platform is very busy right now. Try again in a moment.', code: 'busy', key: 'platform.busy', params: {} }, 503);
  }
  // the message first: Workers Logs keep an Error's stack but not always its message
  console.error('unhandled', c.req.method, new URL(c.req.url).pathname, String((e as Error)?.message || e), (e as Error)?.stack);
  return c.json({ error: 'Something went wrong on our side.', code: 'internal', key: 'platform.internal', params: {} }, 500);
});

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
  if (site === 'admin') {
    c.res.headers.set('x-frame-options', 'DENY');
    c.res.headers.set('content-security-policy', "frame-ancestors 'none'");
    c.res.headers.set('x-content-type-options', 'nosniff');
    c.res.headers.set('referrer-policy', 'no-referrer');
    c.res.headers.set('x-robots-tag', 'noindex, nofollow');
    c.res.headers.set('permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    if (url.protocol === 'https:') c.res.headers.set('strict-transport-security', 'max-age=31536000; includeSubDomains');
    if (!/^\/(?:assets|fonts|icons)\//.test(url.pathname)) c.res.headers.set('cache-control', 'no-store');
  }
});

// In-game runtime API and curl uploads: token-authenticated, cross-origin, no cookies involved.
app.route('/api/rt', rt);
app.route('/api/upload', upload);
app.route('/api/download', download);   // pull_version's curl downloads of a version or the workspace

const ADMIN_ALLOWED_API = /^\/api\/(?:admin(?:\/|$)|config$|me$|claim-admin$|media\/|account(?:\/|$)|clips\/[^/]+(?:\/hidden)?$|levels\/[^/]+(?:\/hidden)?$|auth\/(?:login(?:\/(?:verify|code))?|passkey\/(?:options|login)|logout|sessions\/end-others)$)/;

// Everything else under /api uses the session cookie. Mutations must come from our own pages.
app.use('/api/*', async (c, next) => {
  const m = c.req.method, path = new URL(c.req.url).pathname;
  const site = c.get('site'), sites = c.get('sites');
  if (sites.split) {
    if (site !== 'admin' && (path === '/api/admin' || path.startsWith('/api/admin/'))) {
      return c.json({ error: 'Not found', code: 'not_found', key: 'platform.not_found_api', params: {} }, 404);
    }
    if (site === 'admin' && !ADMIN_ALLOWED_API.test(path)) {
      return c.json({ error: 'Not found', code: 'not_found', key: 'platform.not_found_api', params: {} }, 404);
    }
  }
  const strictAdmin = site === 'admin' || path === '/api/admin' || path.startsWith('/api/admin/');
  if (m !== 'GET' && m !== 'HEAD' && path !== '/api/stripe/webhook') {
    const o = c.req.header('origin'), fetchSite = c.req.header('sec-fetch-site');
    if (strictAdmin) {
      if (o && o !== c.get('reqOrigin')) throw new AppError(403, 'Cross-site request refused.', 'csrf');
      if (fetchSite && fetchSite !== 'same-origin') throw new AppError(403, 'Cross-site request refused.', 'csrf');
      if (!o && fetchSite !== 'same-origin' && (path.startsWith('/api/admin') || sessionToken(c.req.raw, site))) {
        throw new AppError(403, 'Cross-site request refused.', 'csrf');
      }
    } else {
      const trusted = o && (o === c.get('reqOrigin') || o === sites.play || o === sites.creator);
      if (o && !trusted) throw new AppError(403, 'Cross-site request refused.', 'csrf');
      // A browser always says where a cookie-carrying mutation comes from; one that says neither is refused.
      if (!o && sessionToken(c.req.raw, site) && fetchSite !== 'same-origin' && fetchSite !== 'none') throw new AppError(403, 'Cross-site request refused.', 'csrf');
    }
  }
  // A ticketed play-clock check-in (every 30 s per open game) needs no sign-in lookup: the route reads its ticket instead.
  const ticketed = m === 'POST' && c.req.header(CLOCK_HEADER) && /^\/api\/plays\/[^/]+\/seen$/.test(path);
  c.set('user', path === '/api/stripe/webhook' || ticketed ? null : await userFromRequest(c.env, c.req.raw, site));
  await next();
});
app.route('/api/admin', admin);
app.route('/api/device', deviceApi);
app.route('/api/social', social);
app.route('/api/push', push);
app.route('/api/acp', acpApi);   // the ACP workbench in the console (src/acp.ts)
app.route('/api/collab', collab);   // working together on a game: people, branches, change requests (src/routes/collab.ts)
app.route('/api', follows);   // creator profiles, following, the notification bell (src/routes/follows.ts)
app.route('/api', api);
app.route('/download/desktop', desktop);   // the desktop app's installers and updater manifest (src/desktop.ts)
app.all('/api/*', (c) => c.json({ error: 'Not found', code: 'not_found', key: 'platform.not_found_api', params: {} }, 404));

// Device sign-in for agents that cannot open a browser. Tokens come from the provider's own token endpoint.
const exchange: TokenExchange = async (env, ctx, origin, form) => {
  const s = await getSettings(env);
  return provider(origin, s.oauth_access_ttl_s, s.oauth_grant_ttl_s).fetch(new Request(`${origin}/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString() }), env, ctx);
};
app.route('/oauth/device', deviceOAuth(exchange));
// The ACP workbench's bridge: pairing, starting a run, and its end of the relay (src/acp.ts).
app.route('/acp/v1', acpMachine(exchange));
// The bridge itself, a tarball npx installs. Versioned names, so a cached copy is never a stale one.
app.get('/acp/:file{hearthcade-acp-[0-9.]+\\.tgz}', async (c) => {
  // An older version's name (a command copied before an update) gets the current bridge, never cached, so it updates.
  const current = c.req.param('file') === BRIDGE_FILE;
  const r = await c.env.ASSETS.fetch(new Request(new URL(`/acp/${BRIDGE_FILE}`, c.req.url)));
  if (!r.ok) return c.text('Not found', 404);
  return new Response(r.body, { headers: { 'content-type': 'application/gzip', 'cache-control': current ? 'public, max-age=86400' : 'no-cache', 'access-control-allow-origin': '*' } });
});

// The one command per system that starts the workbench on a creator's computer (acp-bridge/install, filled in by
// scripts/prepare.mjs): it downloads Node.js if needed and the bridge, checks both against the SHA-256 sums written in
// it, and runs the bridge. Pinned to this site's own address, which is filled in here.
app.get('/acp/:file{start\\.[a-z0-9]+}', async (c) => {
  const file = c.req.param('file');
  if (file !== 'start.sh' && file !== 'start.ps1') return c.text('Not found', 404);
  const r = await c.env.ASSETS.fetch(new Request(new URL(`/acp/${file}`, c.req.url)));
  const text = r.ok ? serveInstaller(await r.text(), c.get('origin')) : null;
  if (text === null) return c.text('Not found', 404);
  return c.body(text, 200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' });
});

// The ACP Registry the workbench follows: the page lists it, the bridge starts agents from it.
app.get('/acp/registry.json', async (c) => {
  const r = await acpRegistry();
  return c.json({ source: 'https://github.com/agentclientprotocol/registry', live: r.live, ...(r.snapshot ? { snapshot: r.snapshot } : {}), agents: r.agents }, 200, { 'cache-control': 'public, max-age=900', 'access-control-allow-origin': '*' });
});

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
    return new Response((await r.text()).replaceAll('{{ORIGIN}}', new URL(c.req.url).origin).replaceAll('{{THREE}}', THREE_VERSION).replaceAll('{{TARGET}}', String((await getSettings(c.env)).craft_target)), { headers: h });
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
        const n = p && (route.env === 'live' ? (p.status === 'live' ? p.live_version : null) : p.preview_version);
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
// Server-rendered pages share the web app's design tokens (web/src/ui/tokens.ts), so they look like the rest of the site.
const PAGE_CSS = `*,*::before,*::after{box-sizing:border-box}html,body{min-height:100%;margin:0;background:var(--paper);color:var(--text);font:400 var(--fs-md)/1.6 var(--font-sans);-webkit-font-smoothing:antialiased}
body{display:grid;place-items:center;padding:24px}
main{position:relative;width:min(520px,100%);display:grid;gap:14px;background:var(--surface);border:1px solid var(--line-2);border-radius:var(--r-lg);padding:clamp(24px,5vw,34px);box-shadow:var(--shadow-3)}
.mark{display:flex;align-items:center;gap:10px;font:800 15px/1 var(--font-display);font-stretch:82%;letter-spacing:.04em;text-transform:uppercase;margin-bottom:6px}.mark i{width:24px;height:24px;border-radius:50%;background:radial-gradient(circle at 34% 32%,var(--c-cream) 0 15%,transparent 16%),radial-gradient(circle at 26% 30%,var(--accent) 0 60%,var(--c-wine) 61%)}
h1{font:800 27px/1.05 var(--font-display);font-stretch:80%;text-transform:uppercase;margin:0;text-wrap:balance}p{margin:0;color:var(--text-2)}strong{color:var(--text);font-weight:650}
ul.can{margin:0;padding:14px 16px;list-style:none;display:grid;gap:9px;background:var(--sunk);border-radius:var(--r-sm);font-size:13.5px}ul.can li{padding-left:26px;position:relative}ul.can li::before{content:"";position:absolute;left:0;top:.5em;width:14px;height:7px;background:var(--accent);clip-path:polygon(4px 0,100% 0,calc(100% - 4px) 100%,0 100%)}
.warn{background:rgb(var(--bad-rgb) / .1);border-radius:var(--r-sm);padding:12px 14px;color:var(--text);font-weight:550}
.web-only{font-size:13px;padding:10px 12px;background:var(--sunk);border-radius:var(--r-sm)}
.scope{display:grid;gap:8px;padding:14px;background:var(--sunk);border:1px solid var(--line);border-radius:var(--r-sm)}
.scope-h{font:700 13px/1.3 var(--font-display);letter-spacing:.05em;text-transform:uppercase;color:var(--text)}
.scope-opt{display:flex;align-items:flex-start;gap:10px;padding:10px 12px;border-radius:var(--r-sm);border:1px solid var(--line);background:var(--surface);cursor:pointer;transition:border-color var(--dur-fast)}
.scope-opt:has(input:checked){border-color:var(--accent)}
.scope-opt input{margin-top:3px;accent-color:var(--accent);flex:none}
.scope-opt b{display:block;font-size:14px;color:var(--text)}.scope-opt span{display:block;font-size:12.5px;color:var(--text-2);line-height:1.4}
.proj-box{display:grid;gap:8px;margin-top:4px;padding-top:10px;border-top:1px solid var(--line)}
.proj-box[hidden]{display:none}
.proj-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.proj-search{flex:1 1 160px;height:34px;padding:0 10px;border-radius:var(--r-sm);border:1px solid var(--line-2);background:var(--surface);color:var(--text);font:400 13px/1 var(--font-sans)}
.proj-act{display:flex;align-items:center;gap:8px;font-size:12.5px;color:var(--text-2)}
.proj-act button{all:unset;cursor:pointer;color:var(--accent);font-weight:600;padding:2px 4px}.proj-act button:hover{text-decoration:underline}
.proj-list{display:grid;gap:4px;max-height:240px;overflow:auto;padding-right:2px}
.proj-item{display:flex;align-items:center;gap:9px;padding:7px 10px;border-radius:var(--r-sm);border:1px solid var(--line);background:var(--surface);cursor:pointer;font-size:13.5px}
.proj-item[hidden]{display:none}
.proj-item:hover{border-color:var(--line-3)}
.proj-item input{accent-color:var(--accent);flex:none}
.proj-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;color:var(--text)}
.proj-slug{font:400 12px/1 var(--font-mono);color:var(--text-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:120px}
.proj-st{font:700 11px/1 var(--font-display);text-transform:uppercase;padding:3px 6px;border-radius:3px;background:var(--sunk);color:var(--text-2)}
.proj-st.live{color:var(--good)}
.proj-pager{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12.5px;color:var(--text-2)}
.proj-pager[hidden]{display:none}
.proj-pager button{all:unset;cursor:pointer;padding:4px 10px;border:1px solid var(--line-2);border-radius:3px;background:var(--surface);color:var(--text);font:700 12px/1 var(--font-display)}
.proj-pager button:disabled{opacity:.4;cursor:default}
.scope-err{font-size:12.5px;color:var(--bad);font-weight:600}.scope-err[hidden]{display:none}
form{display:grid;gap:12px}
.row{display:flex;gap:16px;margin-top:4px;padding-inline:5px}
.row button{position:relative;isolation:isolate;flex:1;height:48px;font:700 14px/1 var(--font-display);letter-spacing:.06em;text-transform:uppercase;cursor:pointer;border:0;background:none;color:var(--text)}
.row button::before{content:"";position:absolute;inset:0;z-index:-1;transform:skewX(-12deg);border-radius:3px;border:1.5px solid var(--line-2);background:var(--surface);transition:border-color var(--dur-fast),background-position var(--dur) var(--ease)}.row button:hover:not(:disabled)::before{border-color:var(--edge)}.row button:active:not(:disabled){transform:translate(1px,1px)}
.row button.go{color:var(--on-accent)}.row button.go::before{border-color:transparent;background:var(--accent) linear-gradient(105deg,transparent 0 49.8%,rgb(0 0 0 / .16) 50% 100%) 22% 0 / 300% 100% no-repeat}.row button.go:hover:not(:disabled)::before{border-color:transparent;background-position:62% 0}
.row button.go::after{content:"";position:absolute;inset:0;z-index:-2;border-radius:3px;background:rgb(var(--accent-rgb) / .3);transform:skewX(-12deg) translate(3px,3px)}
.row button:disabled{opacity:.45;cursor:not-allowed}
small{display:block;color:var(--text-3);font-size:12.5px}:focus-visible{outline:2px solid var(--accent);outline-offset:3px}:lang(zh) h1,:lang(ja) h1,:lang(ko) h1{letter-spacing:0;line-height:1.25}
body.split{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);place-items:stretch;gap:16px;padding:16px;min-height:100dvh}
.split-side{background:var(--ink);color:var(--text);isolation:isolate;overflow:hidden;border-radius:var(--r-2xl,22px);display:grid;grid-template-rows:auto 1fr auto;gap:28px;padding:clamp(28px,4vw,56px);min-height:calc(100dvh - 32px);position:sticky;top:16px;align-self:start;box-shadow:inset 0 0 0 1px rgb(255 255 255 / .08),var(--shadow-2)}
.split-side::before{content:"";position:absolute;z-index:-1;width:560px;height:560px;right:-180px;top:-200px;border-radius:50%;background:radial-gradient(circle at 38% 36%,rgb(var(--accent-rgb) / .55),rgb(var(--accent-rgb) / .12) 52%,transparent 70%)}
.split-side::after{content:"";position:absolute;z-index:-1;inset:auto -10% -18% -10%;height:46%;background:repeating-linear-gradient(-62deg,rgb(255 255 255 / .045) 0 14px,transparent 14px 46px);transform:skewY(-6deg)}
.split-side .mark{margin:0}
.split-copy{align-self:center;display:grid;gap:18px;max-width:520px}
.kicker{font:700 12px/1 var(--font-display);letter-spacing:.14em;text-transform:uppercase;color:var(--accent-text,var(--accent))}
.split-copy h2{margin:0;font:800 clamp(34px,4.2vw,56px)/.94 var(--font-display);font-stretch:76%;letter-spacing:-.025em;text-transform:uppercase;text-wrap:balance}
.split-copy>p{font-size:var(--fs-lg,17px);max-width:44ch}
ol.steps{list-style:none;margin:10px 0 0;padding:0;display:grid;gap:10px;counter-reset:s}
ol.steps li{counter-increment:s;display:grid;grid-template-columns:44px 1fr;gap:2px 14px;align-items:center;padding:12px 14px;border-radius:var(--r-sm);background:rgb(255 255 255 / .05);border:1px solid rgb(255 255 255 / .08)}
ol.steps li::before{content:"0" counter(s);grid-row:span 2;display:grid;place-items:center;height:38px;font:800 17px/1 var(--font-display);color:var(--on-accent);background:var(--accent);clip-path:polygon(6px 0,100% 0,calc(100% - 6px) 100%,0 100%)}
ol.steps b{font:700 15px/1.2 var(--font-display);letter-spacing:.04em;text-transform:uppercase;color:var(--text)}ol.steps span{font-size:13.5px;color:var(--text-2);line-height:1.4}
.split-foot{font-size:13px;color:var(--text-3)}
.split-main{display:grid;place-items:center;padding:clamp(8px,3vw,40px) clamp(4px,2vw,24px)}
body.split main{width:min(540px,100%);background:none;border:0;box-shadow:none;padding:8px 0}
body.split main::before{display:none}
body.split main h1{font-size:clamp(27px,2.6vw,34px)}
:lang(zh) .split-copy h2,:lang(ja) .split-copy h2,:lang(ko) .split-copy h2{letter-spacing:0;line-height:1.15}
@media (max-width:900px){body.split{grid-template-columns:minmax(0,1fr);gap:12px;padding:12px}.split-side{position:relative;top:0;min-height:0;gap:14px;padding:22px}.split-side .split-copy{gap:10px}.split-copy h2{font-size:28px}.split-copy>p,ol.steps,.split-foot{display:none}.split-main{padding:4px 6px 20px}body.split main{background:var(--surface);border:1px solid var(--line-2);border-radius:var(--r-lg);padding:clamp(20px,5vw,30px);box-shadow:var(--shadow-3)}}
input[name=code]{display:block;width:100%;height:44px;margin:8px 0 16px;padding:0 12px;border:1px solid var(--line-2);border-radius:var(--r-sm,4px);background:var(--surface);color:var(--text);font:700 20px/1 var(--font-mono,monospace);letter-spacing:.3em}
.err{color:var(--bad,#c0392b);font-weight:600}`;
// The same start-up line as the web app: the visitor's chosen theme, or the system's.
const THEME_JS = `try{var t=localStorage.getItem('gcp.theme');document.documentElement.dataset.theme=t==='day'||t==='night'?t:matchMedia('(prefers-color-scheme: dark)').matches?'night':'day'}catch(e){document.documentElement.dataset.theme='day'}`;
function page(title: string, body: string, lang: Lang = 'en'): string {
  return `<!doctype html><html lang="${langTag(lang)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title><link rel="icon" href="/favicon.svg" type="image/svg+xml"><script>${THEME_JS}</script>
<style>${TOKENS_CSS}${PAGE_CSS}</style></head><body><main>${body}</main></body></html>`;
}
/** A page in the sign-in page's shape: the platform on an ink panel on the left, the task (`body`) on the right. Phones stack them. */
function splitPage(title: string, side: string, body: string, lang: Lang = 'en'): string {
  return `<!doctype html><html lang="${langTag(lang)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title><link rel="icon" href="/favicon.svg" type="image/svg+xml"><script>${THEME_JS}</script>
<style>${TOKENS_CSS}${PAGE_CSS}</style></head><body class="split"><aside class="split-side ink">${side}</aside><div class="split-main"><main>${body}</main></div></body></html>`;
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

function consentPage(brand: string, d: ConsentDescription, handle: string, user: User, days: number, lang: Lang, projects: SelectableProject[]): string {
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
  const side = `<div class="mark"><i></i>${esc(brand)}</div>
<div class="split-copy"><div class="kicker">${esc(T.sideKicker)}</div><h2>${esc(T.sideTitle)}</h2><p>${esc(T.sideBody)}</p>
<ol class="steps">${T.sideSteps.map(([b, t]) => `<li><b>${esc(b)}</b><span>${esc(t)}</span></li>`).join('')}</ol></div>
<div class="split-foot">${esc(T.sideFoot)}</div>`;
  return splitPage(T.connect(d.clientName), side, `<h1>${T.heading(app)}</h1>
<p>${who} ${T.sentTo(esc(d.redirectHost))}</p>
${d.redirectIsLoopback ? `<div class="warn"><strong>${T.loopback[0]}</strong> ${T.loopback[1]}</div>` : ''}
<p>${T.signedInAs(esc(user.name), esc(user.email))}</p>
<ul class="can">${T.can.map((c) => `<li>${c}</li>`).join('')}</ul>
<p>${T.cannot}</p>
<p class="web-only">${T.webOnly}</p>
<form method="post" id="consent-form"><input type="hidden" name="handle" value="${esc(handle)}">
${scopeSection}
<div class="row"><button name="decision" value="deny">${T.deny}</button><button class="go" id="btn-allow" name="decision" value="approve">${T.allow}</button></div></form>
<small>${T.expires(days)}</small><script>${CONSENT_SCOPE_JS}</script>`, lang);
}

app.all('/authorize', async (c) => {
  const env = c.env, req = c.req.raw, oauth = env.OAUTH_PROVIDER, s = await getSettings(env), lang = pageLang(req), T = TEXT[lang];
  try {
    const user = await userFromRequest(env, req);
    // Approving an agent gives it the whole account, so the sign-in proves it is the owner first, as for any sensitive
    // change (audit D10): a code to the account's email, checked here on the Worker's own page.
    const loginId = user ? await loginIdOf(req) : null;
    const confirmed = user ? (await confirmedUntil(env, loginId)) > 0 : false;
    const askCode = async (back: string, bad: boolean) => {
      let challenge = '';
      try {
        await rateLimit(env, 'consentcode:' + user!.id, 5, 900);
        const r = await startCode(env, 'confirm', user!.email, user!.id);
        if (await sendAuthMail(env, user!.email, lang, { kind: 'confirm_code', name: user!.name, code: r.code! })) challenge = r.handle;
      } catch { /* too many codes: the form says to start again */ }
      return c.html(page(T.confirmTitle, `<h1>${T.confirmTitle}</h1>${bad ? `<p class="err">${T.confirmBad}</p>` : ''}<p>${T.confirmBody(esc(user!.email))}</p>
${challenge ? `<form method="post"><input type="hidden" name="decision" value="confirm"><input type="hidden" name="challenge" value="${esc(challenge)}"><input type="hidden" name="back" value="${esc(back)}">
<label>${T.confirmCode} <input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="8" required autofocus></label>
<div class="row"><button class="go">${T.confirmGo}</button></div></form>` : `<p>${T.startAgain}</p>`}`, lang), challenge ? 200 : 429);
    };
    if (req.method === 'POST') {
      if (!user) return c.html(page(T.signInAgain, `<h1>${T.sessionEnded}</h1><p>${T.sessionEndedBody}</p>`, lang), 401);
      const form = await req.formData(), handle = String(form.get('handle') || '');
      if (form.get('decision') === 'confirm') {
        const back = String(form.get('back') || '');
        const safe = back.startsWith('/authorize?') && back.length <= 4000 ? back : null;
        await rateLimit(env, 'consentcheck:' + user.id, 20, 900);
        const r = await checkCode(env, 'confirm', String(form.get('challenge') || ''), String(form.get('code') || ''));
        if (!r.ok || r.userId !== user.id) return askCode(safe || '/authorize', true);
        if (loginId) await markConfirmed(env, loginId);
        if (!safe) return c.html(page(T.cannotConnect, `<h1>${T.cannotContinue}</h1><p>${T.startAgain}</p>`, lang), 400);
        return c.redirect(safe, 303);
      }
      if (form.get('decision') !== 'approve') { const denied = await oauth.denyConsent(req, handle); return new Response(null, { status: 302, headers: denied.headers }); }
      if (!confirmed) return c.html(page(T.cannotConnect, `<h1>${T.confirmTitle}</h1><p>${T.startAgain}</p>`, lang), 403);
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
    if (!confirmed) { const u = new URL(req.url); return askCode(u.pathname + u.search, false); }
    const [details, consent, projects] = await Promise.all([
      oauth.describeConsent(authReq),
      oauth.beginConsent(authReq),
      listSelectableProjects(env, user.id),
    ]);
    consent.headers.set('Content-Type', 'text/html; charset=utf-8');
    return new Response(consentPage(s.brand_name, details, consent.handle, user, Math.max(1, Math.round(s.oauth_grant_ttl_s / 86400)), lang, projects), { headers: consent.headers });
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
    if (error instanceof AuthorizationError || error instanceof CimdFetchError || error instanceof AppError) {
      const msg = error instanceof AuthorizationError ? error.description : error instanceof AppError ? error.message : T.notVerified;
      return c.html(page(T.cannotConnect, `<h1>${T.cannotContinue}</h1><p>${esc(msg)}</p><p>${T.startAgain}</p>`, lang), error instanceof AppError ? (error.status as any) : 400);
    }
    throw error;
  }
});

// ----- being found: robots.txt, the sitemap, llms.txt, and meta tags in the pages (src/seo.ts) ---------------------
const PUBLIC_TXT = { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=3600', 'access-control-allow-origin': '*' };
type SeoGame = { slug: string; title: string; tagline: string | null; tags: string | null; price_cents: number; plays: number; updated_at: number | null; published_at: number | null; author: string; age: number | null; open_implementation: number };
const liveGames = (env: Env, limit: number) => env.DB.prepare(`SELECT p.slug, p.title, p.tagline, p.tags, p.price_cents, p.plays, p.updated_at, p.published_at, p.age, p.open_implementation, u.name AS author
  FROM projects p JOIN users u ON u.id = p.owner_id WHERE p.status = 'live' ORDER BY p.plays DESC LIMIT ?`).bind(limit).all<SeoGame>().then((r) => r.results);
const genreOf = (tags: string | null) => normalizeStoredTags(parseJson<string[]>(tags, []))[0] || null;

const creatorPaths = (env: Env) => env.DB.prepare("SELECT DISTINCT owner_id AS id FROM projects WHERE status = 'live' AND hidden_at IS NULL LIMIT 20000").all<{ id: string }>().then((r) => r.results.map((x) => x.id)).catch(() => [] as string[]);
const FAVICON_SVG = (main: string, shade: string, glint: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="18" fill="#17151c"/><circle cx="32" cy="32" r="19" fill="${main}"/><path d="M32 13a19 19 0 0 1 0 38 26 26 0 0 0 0-38Z" fill="${shade}"/><circle cx="25" cy="25" r="5" fill="${glint}"/></svg>`;
app.get('/favicon.svg', async (c) => {
  const site = c.get('site');
  if (site === 'creator') return c.body(FAVICON_SVG('#2563eb', '#1e3a8a', '#e0f2fe'), 200, { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'public, max-age=86400' });
  if (site === 'admin') return c.body(FAVICON_SVG('#d97706', '#78350f', '#fef3c7'), 200, { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'public, max-age=86400' });
  return c.env.ASSETS.fetch(c.req.raw);
});
app.get('/robots.txt', (c) => {
  const site = c.get('site'), sites = c.get('sites');
  if (site === 'admin') return c.text(adminRobotsTxt(), 200, PUBLIC_TXT);
  if (site === 'creator') return c.text(creatorRobotsTxt(sites.creator), 200, PUBLIC_TXT);
  return c.text(robotsTxt(sites.play), 200, PUBLIC_TXT);
});
app.get('/sitemap.xml', async (c) => {
  const site = c.get('site'), sites = c.get('sites');
  if (site === 'admin') return c.text('Not found', 404);
  const games = await liveGames(c.env, 20000), t = now();
  if (site === 'creator') {
    const entries: SitemapEntry[] = [
      { path: '/', changefreq: 'weekly', priority: 1 },
      { path: '/creator-store', changefreq: 'daily', priority: 0.9 },
      { path: '/docs', changefreq: 'weekly', priority: 0.9 },
      ...games.filter((g) => g.open_implementation).map((g) => ({ path: `/creator-store/${encodeURIComponent(g.slug)}`, lastmod: g.updated_at, changefreq: 'weekly' as const, priority: 0.6 })),
      ...GUIDES.map(([f]) => ({ path: `/guides/${f}`, changefreq: 'monthly' as const, priority: 0.6 })),
      ...['terms', 'privacy', 'cookies', 'refunds'].map((d) => ({ path: `/legal/${d}`, changefreq: 'monthly' as const, priority: 0.2 })),
    ];
    return c.body(sitemapXml(sites.creator, entries), 200, { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=3600' });
  }
  const entries: SitemapEntry[] = [
    { path: '/', changefreq: 'daily', priority: 1 }, { path: '/browse', changefreq: 'daily', priority: 0.8 }, { path: '/categories', changefreq: 'weekly', priority: 0.7 },
    { path: '/download', changefreq: 'monthly', priority: 0.6 },
    ...(sites.split ? [] : [{ path: '/create', changefreq: 'weekly' as const, priority: 0.9 }, { path: '/docs', changefreq: 'weekly' as const, priority: 0.9 }, { path: '/creator-store', changefreq: 'daily' as const, priority: 0.7 }]),
    ...games.map((g) => ({ path: `/g/${encodeURIComponent(g.slug)}`, lastmod: g.updated_at || g.published_at, changefreq: 'weekly' as const, priority: 0.8 })),
    ...(await creatorPaths(c.env)).map((id) => ({ path: `/creator/${encodeURIComponent(id)}`, changefreq: 'weekly' as const, priority: 0.5 })),
    ...(sites.split ? [] : games.filter((g) => g.open_implementation).map((g) => ({ path: `/creator-store/${encodeURIComponent(g.slug)}`, lastmod: g.updated_at, changefreq: 'weekly' as const, priority: 0.5 }))),
    ...[...GENRES, ...TAGS].map((tag) => ({ path: `/c/${encodeURIComponent(tag)}`, changefreq: 'weekly' as const, priority: 0.5 })),
    ...GUIDES.map(([f]) => ({ path: `/guides/${f}`, changefreq: 'monthly' as const, priority: 0.6 })),
    { path: '/llms.txt', lastmod: t, priority: 0.6 }, { path: '/llms-full.txt', lastmod: t, priority: 0.4 },
    ...['terms', 'privacy', 'cookies', 'refunds'].map((d) => ({ path: `/legal/${d}`, changefreq: 'monthly' as const, priority: 0.2 })),
  ];
  return c.body(sitemapXml(sites.play, entries), 200, { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=3600' });
});
async function llmsBody(c: { env: Env; get: { (k: 'origin'): string; (k: 'sites'): SiteOrigins } }) {
  const s = await getSettings(c.env), games = await liveGames(c.env, 200), sites = c.get('sites');
  const stats = await c.env.DB.prepare("SELECT COUNT(*) AS games, COUNT(DISTINCT owner_id) AS creators FROM projects WHERE status = 'live'").first<{ games: number; creators: number }>();
  return llmsTxt({ brand: s.brand_name || 'HearthCade', origin: sites.play, creatorOrigin: sites.creator, games: stats?.games || 0, creators: stats?.creators || 0, licenseTermCents: s.license_term_cents, licenseTermDays: s.license_term_days, licenseLifetimeCents: s.license_lifetime_cents, feePercent: s.platform_fee_percent, feeOpenPercent: s.platform_fee_open_percent },
    games.filter((g) => !((g.age || 0) >= 18)).slice(0, 100).map((g) => ({ slug: g.slug, title: g.title, tagline: g.tagline, genre: genreOf(g.tags), price_cents: g.price_cents, author: g.author, plays: g.plays })));
}
app.get('/llms.txt', async (c) => c.text(await llmsBody(c), 200, PUBLIC_TXT));
app.get('/llms-full.txt', async (c) => {
  const parts = [await llmsBody(c)];
  for (const [f] of GUIDES) {
    const r = await c.env.ASSETS.fetch(new Request(`${new URL(c.req.url).origin}/guides/${f}`));
    if (r.ok && !(r.headers.get('content-type') || '').includes('text/html')) parts.push(`\n\n---\n\n<!-- ${c.get('origin')}/guides/${f} -->\n\n` + (await r.text()).replaceAll('{{ORIGIN}}', c.get('origin')).replaceAll('{{THREE}}', THREE_VERSION).replaceAll('{{TARGET}}', String((await getSettings(c.env)).craft_target)));
  }
  return c.text(parts.join(''), 200, PUBLIC_TXT);
});

/** A live game as a link card, an embed and oEmbed show it (src/share.ts), with the players in it right now. Embeds
    leave out games taken off the store listings (listed); the game's own page keeps its link card. */
async function shareGame(env: Env, origin: string, slug: string, listed = true, soon = false): Promise<(ShareGame & { coming_soon: boolean; release_note: string | null; tags: string; description: string | null; published_at: number | null; updated_at: number | null }) | null> {
  const g = await env.DB.prepare(`SELECT p.id, p.slug, p.title, p.tagline, p.description, p.tags, p.price_cents, p.rating_sum, p.rating_count, p.cover_key, p.age, p.published_at, p.updated_at, p.plays, p.owner_id, p.status, p.release_note, u.name AS author
    FROM projects p JOIN users u ON u.id = p.owner_id WHERE p.slug = ? AND (p.status = 'live'${soon ? " OR (p.coming_soon_at IS NOT NULL AND p.published_at IS NULL AND p.status != 'removed' AND p.hidden_at IS NULL)" : ''})${listed ? ' AND p.hidden_at IS NULL' : ''}`).bind(slug).first<Record<string, any>>().catch(() => null);
  if (!g) return null;
  const live = g.status === 'live', playing = live ? await onlineNow(env, g.id).then((o) => o.online.live, () => 0) : 0;
  return { slug: g.slug, title: g.title, tagline: g.tagline, description: g.description, tags: g.tags, author: g.author, author_id: g.owner_id, price_cents: g.price_cents, rating_sum: g.rating_sum, rating_count: g.rating_count,
    cover: g.cover_key ? `${origin}/api/media/${g.cover_key}` : null, age: g.age, playing, plays: g.plays, published_at: g.published_at, updated_at: g.updated_at, coming_soon: !live, release_note: g.release_note || null };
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

/** The page's meta tags, JSON-LD and noscript summary for the app's HTML, or null to send it as it is. */
async function pageMeta(env: Env, sites: SiteOrigins, siteKind: Site, path: string): Promise<PageMeta | null> {
  const brand = (await getSettings(env)).brand_name || 'HearthCade';
  if (siteKind === 'admin') return { title: `${brand} Admin`, description: brand, path, noindex: true };
  if (isPrivatePath(path)) return { title: brand, description: brand, path, noindex: true };
  const origin = siteKind === 'creator' ? sites.creator : sites.play;
  const site = siteJsonLd(origin, brand, OPERATOR);
  if (siteKind === 'creator') {
    if (path === '/') {
      const stats = await env.DB.prepare("SELECT COUNT(*) AS games, COUNT(DISTINCT owner_id) AS creators FROM projects WHERE status = 'live'").first<{ games: number; creators: number }>().catch(() => null);
      return { ...creatorHomePage(origin, brand, { games: stats?.games || 0, creators: stats?.creators || 0 }), jsonld: site };
    }
    const st = staticPage(origin, brand, path);
    return st ? { ...st, jsonld: site } : null;
  }
  if (path === '/') {
    const games = (await liveGames(env, 60)).filter((g) => !((g.age || 0) >= 18)).slice(0, 40);
    return { ...homePage(origin, brand, games), jsonld: site };
  }
  const m = path.match(/^\/g\/([^/]+)$/);
  if (m) {
    const g = await shareGame(env, origin, decodeURIComponent(m[1]), false, true);
    if (!g) return null;
    const tags = normalizeStoredTags(parseJson<string[]>(g.tags, []));
    const meta = gamePage(origin, brand, { slug: g.slug, title: g.title, tagline: g.tagline, description: g.description, genre: tags[0] || null, tags: tags.slice(1), price_cents: g.price_cents, author: g.author,
      rating_sum: g.rating_sum, rating_count: g.rating_count, cover: (g.age || 0) >= 18 ? null : g.cover, age: g.age, published_at: g.published_at, updated_at: g.updated_at, plays: g.plays,
      multiplayer: tags.some((x) => ['multiplayer', 'co-op', 'pvp', 'local-multiplayer'].includes(x)) });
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
  const st = staticPage(origin, brand, path);
  return st ? { ...st, jsonld: site } : null;
}

/** The addresses the web app has a page for (web/src/main.tsx Routes); anything else is a not-found page. */
const PLAY_PATHS = /^\/(?:|browse|categories|queue|redeem|collections|clips|tv|jams|login|signup|verify|forgot|reset|account|library|purchases|gifts|create|creator-store|docs|download|license|team|console|device|legal|offline|authorize|playtest|clip|bundles|u|c|g|creator)(?:\/.*)?$/;
const CREATOR_PATHS = /^\/(?:|console|create|creator-store|docs|team|license|workbench|login|signup|verify|forgot|reset|account|device|legal|offline)(?:\/.*)?$/;
const ADMIN_PATHS = /^\/(?:|overview|settings|users|games|money|reports|admin|claim-admin|login|forgot|reset|account|legal|offline)(?:\/.*)?$/;
const knownAppPath = (path: string, site: Site = 'play') =>
  site === 'creator' ? CREATOR_PATHS.test(path) : site === 'admin' ? ADMIN_PATHS.test(path) : PLAY_PATHS.test(path);

// Anything else is the web app (served from static assets; unknown paths fall back to index.html), with the page's own
// meta in its HTML for crawlers and link previews.
app.all('*', async (c) => {
  const served = await c.env.ASSETS.fetch(c.req.raw);
  if (c.req.method !== 'GET' || served.status !== 200 || !(served.headers.get('content-type') || '').includes('text/html')) return served;
  const path = new URL(c.req.url).pathname.replace(/\/+$/, '') || '/';
  const siteKind = c.get('site'), sites = c.get('sites'), metaOrigin = siteKind === 'creator' ? sites.creator : siteKind === 'admin' ? sites.admin : sites.play;
  if (siteKind === 'admin' && (path === '/signup' || path === '/verify')) return c.redirect('/login', 302);
  const [meta, isolated] = await Promise.all([
    pageMeta(c.env, sites, siteKind, path).catch((e) => { console.warn('page meta', path, (e as Error).message); return 'error' as const; }),
    pageIsolation(c.env, path).catch(() => false),
  ]);
  const res = isolated ? withIsolation(served) : served;
  const withSiteAttr = (html: string) => html.replace('<html ', `<html data-site="${siteKind}" `);
  // An address the app has no page for, or a game or creator that does not exist, answers 404 with a do-not-index hint,
  // so search engines never index empty "not found" pages (audit L10). The app still renders its own not-found page.
  if (!knownAppPath(path, siteKind) || (!meta && /^\/(g|creator)\//.test(path))) {
    const h = new Headers(res.headers); h.set('x-robots-tag', 'noindex'); h.set('cache-control', 'no-store');
    h.delete('content-length'); h.delete('etag');
    return new Response(withSiteAttr(await res.text()), { status: 404, headers: h });
  }
  if (!meta || meta === 'error') {
    const h = new Headers(res.headers); h.delete('content-length'); h.delete('etag');
    return new Response(withSiteAttr(await res.text()), { status: res.status, headers: h });
  }
  const h = new Headers(res.headers); h.delete('content-length'); h.delete('etag');
  if (meta.noindex) h.set('x-robots-tag', 'noindex, nofollow');
  return new Response(injectMeta(withSiteAttr(await res.text()), metaOrigin, meta), { status: 200, headers: h });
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
// They also refuse to be framed by any other site (clickjacking of sign-in, purchase and consent buttons).
function isolated(res: Response): Response {
  if (res.headers.has('origin-agent-cluster') || !(res.headers.get('content-type') || '').includes('text/html') || res.status === 101) return res;
  const h = new Headers(res.headers); h.set('origin-agent-cluster', '?1');
  if (!h.has('content-security-policy')) h.set('content-security-policy', "frame-ancestors 'self'");
  // the embed card (/embed/:slug) is the one page other sites may frame: it says so in its own CSP
  if (!h.has('x-frame-options') && !/frame-ancestors \*/.test(h.get('content-security-policy') || '')) h.set('x-frame-options', 'SAMEORIGIN');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

/** Personal pages, sign-in, the API and MCP are never indexed, whatever answers them (src/seo.ts). */
function unlisted(path: string, res: Response): Response {
  if (!isPrivatePath(path) || res.status === 101 || res.headers.has('x-robots-tag')) return res;
  const h = new Headers(res.headers); h.set('x-robots-tag', 'noindex, nofollow');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

/** Every fetch() a game's Dynamic Worker makes (its server code, and the runtime's calls to the platform) comes here
    (src/game-host.ts): the admin's blocked hosts are refused, calls to the platform are answered in-process (one Worker
    does not reach itself over HTTP) and say which game made them, whatever the game's code put in the headers. */
export class GameOutbound extends WorkerEntrypoint<Env, OutboundParams> {
  async fetch(request: Request): Promise<Response> {
    const p = this.ctx.props;
    const d = outboundDecision(request.url, p);
    if (!d.allow) {
      console.log(JSON.stringify({ outbound: 'blocked', game: p.game, env: p.env, url: request.url.split('?')[0], reason: d.reason }));
      return Response.json({ error: d.reason, code: 'outbound_blocked' }, { status: 403 });
    }
    if (!d.platform) return fetch(request);
    const r = new Request(request);
    r.headers.set('x-gcp-game', String(p.game || ''));
    r.headers.set('x-gcp-env', String(p.env || ''));
    return handler.fetch(r, this.env, this.ctx);
  }
}

const handler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (!env.SESSION_SECRET) return new Response('Server is missing the SESSION_SECRET secret.', { status: 500 });
    let s;
    try { s = await getSettings(env); } catch { return new Response('Database is not initialised. Run the D1 migrations.', { status: 500 }); }
    const origin = originOf(env, request), url = new URL(request.url);
    // The shared game host (src/game-host.ts): requests for <script>.<GAME_HOST> are games and nothing else, so a game's
    // address never reaches the platform's pages, API or cookies. Games still on a Worker of their own are not routed here
    // (their per-script route is more specific than the wildcard).
    const gh = gameHostName(env);
    if (gh && hostKind(env) !== 'local' && url.host.toLowerCase().endsWith('.' + gh)) {
      const exp = (ctx as unknown as { exports?: { GameOutbound?: (o: { props: OutboundParams }) => Fetcher } }).exports;
      const lc = env.LOADER && exp?.GameOutbound ? { loader: env.LOADER, outbound: (props: OutboundParams) => exp.GameOutbound!({ props }) } : null;
      return serveSharedGame(request, env, ctx, matchGameRequest(env, url) || { script: null }, env.PUBLIC_ORIGIN || origin, lc);
    }
    const reqSites = resolveSiteOrigins(env, url), reqSite = siteOfUrl(url, reqSites);
    if (reqSites.split && reqSite === 'admin' && /^\/(?:mcp|oauth|authorize|\.well-known|acp)(?:\/|$)/.test(url.pathname)) {
      return new Response('Not found', { status: 404, headers: { 'x-robots-tag': 'noindex, nofollow', 'cache-control': 'no-store' } });
    }
    const p = provider(origin, s.oauth_access_ttl_s, s.oauth_grant_ttl_s);
    const moved = canonicalRedirect(env, url, request.method);
    if (moved) return moved;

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
    return isolated(unlisted(url.pathname, res));
  },
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    // Everything the store keeps in order runs from here, so no admin has to look after it (src/rankings.ts lists it);
    // each job records its last run for the admin overview.
    const job = (name: string, fn: () => Promise<unknown>) => ctx.waitUntil(runJob(env, name, fn));
    // every minute: who is playing what
    job('playing', () => refreshCatalog(env, false));
    if (event.cron === MINUTE_CRON) return;
    // every 10 minutes: how players stick with each game and New shelf graduation (src/store-quality.ts), then trending
    // scores (which weigh that engagement), then today's picks (chosen at the first run of each UTC day, from those scores)
    job('trending', async () => {
      await runJob(env, 'engagement', async () => { await env.DB.batch([engagementStmt(env.DB)]); await env.DB.batch(tuneStmts(env.DB)); await graduate(env, await getSettings(env)); });
      await env.DB.batch([recentStmt(env.DB)]); await runJob(env, 'picks', () => ensurePicks(env));
    });
    job('transfers', () => retryTransfers(env));
    // jam entrants hear when voting opens and when the results are out (src/jams.js)
    job('jams', () => jamNotices(env.DB));
    // buyers of games the platform removed get their money back, a few at a time (src/refunds.ts, audit H6)
    job('removal refunds', () => removalRefunds(env));
    // bring game Workers deployed with an older runtime up to this build's (a no-op once all are current)
    job('rollout', () => rolloutRuntime(env));
    // live games published before adult games were labelled get their age rating on the project (a no-op once all have one)
    job('mature', () => backfillMature(env, 20));
    // debug browsers past their lifetime are closed (src/debug.ts)
    job('debug sessions', () => reapDebugSessions(env));
    // live games published before the identity index get their keys (a no-op once all have them; src/originality-check.ts)
    job('identity index', () => backfillIdentity(env, 10));
    if (event.cron !== DAILY_CRON) return;
    job('payouts', () => autoPayouts(env));
    const t = now();
    // Each statement runs on its own: they are independent, and one that runs out of time on a big table must not roll
    // back the others (a single batch is one transaction), or nothing would ever be cleaned up again.
    job('cleanup', () => eachStmt([
      env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(t),
      env.DB.prepare('DELETE FROM uploads WHERE expires_at < ?').bind(t),
      env.DB.prepare('DELETE FROM downloads WHERE expires_at < ?').bind(t),
      env.DB.prepare('DELETE FROM device_codes WHERE expires_at < ?').bind(t - 86400000),
      ...acpCleanupStmts(env, t),
      env.DB.prepare('DELETE FROM rate_limits WHERE reset_at < ?').bind(t),
      env.DB.prepare('DELETE FROM login_challenges WHERE expires_at < ?').bind(t),
      env.DB.prepare('DELETE FROM email_codes WHERE expires_at < ?').bind(t),
      env.DB.prepare('DELETE FROM signup_links WHERE expires_at < ?').bind(t),
      env.DB.prepare('DELETE FROM passkey_challenges WHERE expires_at < ?').bind(t),
      env.DB.prepare('DELETE FROM coupon_holds WHERE expires_at < ?').bind(t),
      env.DB.prepare("DELETE FROM plays WHERE kind = 'verify' AND started_at < ?").bind(t - 7 * 86400000),
      // preview test bots (src/bots.ts): a fleet removes its bots' sessions when it stops; these catch one that never did
      env.DB.prepare("DELETE FROM plays WHERE kind = 'bot' AND started_at < ?").bind(t - 86400000),
      env.DB.prepare("UPDATE bot_fleets SET ended_at = ends_at, summary = COALESCE(summary, '{\"why\":\"closed by the daily cleanup\"}') WHERE ended_at IS NULL AND ends_at < ?").bind(t - 3600000),
      env.DB.prepare('DELETE FROM bot_fleets WHERE started_at < ?').bind(t - 90 * 86400000),
      env.DB.prepare('DELETE FROM ai_usage WHERE day < ?').bind(dayOf(t - 60 * 86400000)),
      env.DB.prepare('DELETE FROM dup_judgments WHERE created_at < ?').bind(t - 30 * 86400000),
      env.DB.prepare('DELETE FROM matches WHERE created_at < ?').bind(t - 30 * 86400000),   // ratings stay; the match log is a month
      oldSeatsStmt(env.DB, t - 86400000),   // a match lasts an hour: older seats lead nowhere
      oldPicksStmt(env.DB, t),
      ...verifierCleanupStmts(env.DB, t - 86400000),
      ...claimedGuestCleanupStmts(env.DB, t - 30 * 86400000),
      ...idleGuestCleanupStmts(env.DB, t - 180 * 86400000),   // guests who never came back keep nothing forever
    ]));
    // games published before the duplication check existed get their fingerprints a few at a time
    job('fingerprints', () => backfill(env, 20));
    // hosting within its limits: idle preview Workers and old versions' files; removed games' player data (src/cleanup.ts)
    job('idle previews', () => retireIdlePreviews(env));
    job('old versions', () => purgeOldVersions(env));
    job('removed game data', () => purgeRemovedGameData(env));
    job('old feedback', () => purgeOldFeedback(env));
    // chat older than the setting, answered invites after a week, seen notifications after 90 days (src/social-rules.js)
    job('old chat', async () => eachStmt(socialCleanupStmts(env.DB, t, Math.max(7, Number((await getSettings(env)).dm_keep_days) || 365))));
    // gift requests that lapsed are closed; answered ones go after a year (src/gifts.ts)
    job('gift requests', () => eachStmt(giftCleanupStmts(env, t)));
  },
} satisfies ExportedHandler<Env>;
export default handler;

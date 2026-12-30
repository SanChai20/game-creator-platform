// Verifies Sandbox runtime parity (Stripe Connect + USD), single-level subdomain isolation fixes,
// anti-indexing red lines, Tier 1 Stripe Connect fail-closed live guards & 3-endpoint webhook matrix,
// 8 Tier 2 deterministic mocks + error matrix + atomic D1 partial counters, control plane (/__sandbox/*),
// and migrated Connect+USD paytest (/t/*) routes.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

const shim = 'data:text/javascript,' + encodeURIComponent(
  'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } ' +
  'export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }',
);
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);
globalThis.Cloudflare ??= { compatibilityFlags: { global_fetch_strictly_public: true } };

const { resolveSiteOrigins, siteOfUrl } = await import('../src/sites.ts');
const { sessionCookies, sessionToken, userFromRequest, rateLimit } = await import('../src/auth.ts');
const { adChoiceCookie, readAdChoice, runAdEvents, saveAttribution } = await import('../src/ads.ts');
const { gameUrlFor, matchGameRequest, outboundParams, pluginUiHost } = await import('../src/hosting.ts');
const { outboundDecision } = await import('../src/runtime/outbound-worker.js');
const { parseNetworkOrigins } = await import('../src/projects.ts');
const { injectMeta, SANDBOX_ROBOTS_TXT } = await import('../src/seo.ts');
const { sendMail, drainOutbox, enqueueMail } = await import('../src/mail.ts');
const { notify, saveSubscription, subscribed } = await import('../src/push.ts');
const { runAi } = await import('../src/ai-gateway.ts');
const { write: aiWrite, decide: aiDecideTask } = await import('../src/ai.ts');
const { browserVerify } = await import('../src/verify.ts');
const { stripe, stripeV2, verifyWebhook } = await import('../src/stripe.ts');
const { getSettings, putSettings } = await import('../src/settings.ts');
const { default: worker, GameOutbound, dispatchScheduledCron } = await import('../src/index.ts');
const { default: assistantWorker } = await import('../assistant/src/index.ts');
const { CRON_AI, CRON_MINUTE } = await import('../src/rankings.ts');
const { runInSandboxCronContext, utcDayStartMs } = await import('../src/sandbox/ai.ts');
const { guardCover, guardListing, originalityCheck, printVersion } = await import('../src/originality-check.ts');
const { verKey } = await import('../src/projects.ts');
const { sha256 } = await import('../src/util.ts');
const {
  clearSandboxFaults,
  clearSandboxInbox,
  readSandboxInbox,
  setSandboxFault,
  runWithSandboxContext,
  parseSandboxRequestContext,
  resetPartialCounters,
} = await import('../src/sandbox/faults.ts');
const { hasSandboxControlAuth, hasPaytestKeyAuth, sandboxConfigProblems } = await import('../src/sandbox/guards.ts');
const { verifyCfAccessJwt, resetCfAccessJwksCache } = await import('../src/sandbox/access.ts');
const { sandboxProblem } = await import('../paytest/harness.ts');

afterEach(() => {
  delete globalThis.__HC_STAGE__;
});

function makeD1() {
  const sql = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(f, dir), 'utf8'));
  }
  const stmt = (q, args = []) => ({
    bind: (...a) => stmt(q, a),
    first: async () => sql.prepare(q).get(...args) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...args) }),
    run: async () => { const r = sql.prepare(q).run(...args); return { meta: { changes: Number(r.changes) } }; },
  });
  const batch = async (list) => {
    sql.exec('BEGIN');
    try { const out = []; for (const s of list) out.push(await s.run()); sql.exec('COMMIT'); return out; }
    catch (e) { sql.exec('ROLLBACK'); throw e; }
  };
  return { prepare: (q) => stmt(q), batch, sql };
}

function makeKv() {
  const map = new Map();
  return {
    get: async (k) => map.get(k) ?? null,
    put: async (k, v) => { map.set(k, String(v)); },
    delete: async (k) => { map.delete(k); },
    list: async ({ prefix = '', limit = 1000 } = {}) => ({
      keys: [...map.keys()].filter((k) => k.startsWith(prefix)).slice(0, limit).map((name) => ({ name })),
      list_complete: true,
    }),
    _map: map,
  };
}

function makeR2() {
  const objs = new Map();
  return {
    get: async (k) => objs.has(k) ? { text: async () => objs.get(k), arrayBuffer: async () => new TextEncoder().encode(objs.get(k)).buffer } : null,
    put: async (k, v) => { objs.set(k, typeof v === 'string' ? v : ''); },
    delete: async (ks) => { for (const k of Array.isArray(ks) ? ks : [ks]) objs.delete(k); },
    list: async ({ prefix = '' } = {}) => ({ objects: [...objs.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })), truncated: false }),
    _objs: objs,
  };
}

async function signStripe(payload, secret, ts = Math.floor(Date.now() / 1000)) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = [...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${ts}.${payload}`)))]
    .map((b) => b.toString(16).padStart(2, '0')).join('');
  return `t=${ts},v1=${sig}`;
}

const SBX_CONTROL_TOKEN = 'sbx-ctrl-token-0123456789abcdef';
const SBX_PAYTEST_KEY = 'sbx-paytest-key-0123456789abcdef';
const CTX = { waitUntil() {}, passThroughOnException() {} };

function makeSandboxEnv(over = {}) {
  const DB = makeD1();
  const OAUTH_KV = makeKv();
  const FILES = makeR2();
  const html = '<!doctype html><html><head><title>HearthCade</title><meta name="description" content="desc"></head><body><div id="root"></div></body></html>';
  return {
    DB,
    OAUTH_KV,
    FILES,
    ASSETS: { fetch: async () => new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }) },
    ASSISTANT: { fetch: async () => new Response(JSON.stringify({ error: 'No account.' }), { status: 401 }) },
    AI: { run: async () => { throw new Error('unexpected real env.AI.run in default sandbox mode'); } },
    AI_GATEWAY_ID: 'hearthcade-sandbox',
    DEPLOY_DRIVER: 'shared',
    PUBLIC_ORIGIN: 'https://sandbox.hearthcade.com',
    CREATOR_ORIGIN: 'https://creator-sandbox.hearthcade.com',
    ADMIN_ORIGIN: 'https://admin-sandbox.hearthcade.com',
    GAME_HOST: 'hearthcade.app',
    GAME_HOST_SUFFIX: '--sandbox',
    GAME_ZONE_ID: '696f63e1c098bfd778b39bf941ae69c4',
    GAMES_BUCKET: 'gcp-sandbox-games',
    STRIPE_API_BASE: 'https://api.stripe.com',
    STRIPE_SECRET_KEY: 'sk_test_sandbox_dummy_key',
    STRIPE_WEBHOOK_SECRET: 'whsec_sandbox_platform_secret',
    STRIPE_CONNECT_WEBHOOK_SECRET: 'whsec_sandbox_connect_secret',
    STRIPE_ACCOUNTS_WEBHOOK_SECRET: 'whsec_sandbox_accounts_secret',
    PAYTEST_ACCOUNTS: 'acct_SandboxPool0001,acct_SandboxPool0002',
    NORULO_API_KEY: 'norulo_sandbox_mock_key',
    NORULO_TOKEN_SIGNING_KEY: 'norulo_sandbox_signing_key_123456',
    REDDIT_CONVERSIONS_TOKEN: 'sandbox_mock_reddit_token',
    TURN_KEY_ID: 'sandbox_mock_turn_id',
    TURN_KEY_TOKEN: 'sandbox_mock_turn_token',
    TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA',
    SESSION_SECRET: 'sandbox-session-secret-0123456789abcdef',
    SANDBOX_CONTROL_TOKEN: SBX_CONTROL_TOKEN,
    PAYTEST_KEY: SBX_PAYTEST_KEY,
    ...over,
  };
}

// ---- 1. Single-level subdomain isolation & cookie/WebAuthn/game-host parity -----------------------------------------
test('single-level sandbox subdomains isolate cookies, ignore parent prod __Secure-gcp_session, and scope WebAuthn rpId', async () => {
  const env = makeSandboxEnv();
  const sbxSites = resolveSiteOrigins(env, new URL('https://sandbox.hearthcade.com/'));
  assert.equal(sbxSites.split, true);
  assert.equal(sbxSites.rootDomain, null, 'sibling subdomains must have rootDomain: null');
  assert.equal(siteOfUrl(new URL('https://creator-sandbox.hearthcade.com/'), sbxSites), 'creator');
  assert.equal(siteOfUrl(new URL('https://admin-sandbox.hearthcade.com/'), sbxSites), 'admin');

  // Prod still shares .hearthcade.com
  const prodSites = resolveSiteOrigins(
    { PUBLIC_ORIGIN: 'https://hearthcade.com', CREATOR_ORIGIN: 'https://creator.hearthcade.com', ADMIN_ORIGIN: 'https://admin.hearthcade.com', DEPLOY_DRIVER: 'shared' },
    new URL('https://hearthcade.com/'),
  );
  assert.equal(prodSites.rootDomain, '.hearthcade.com');

  // Sandbox issues host-only __Host-gcp_session (never Domain=.sandbox.hearthcade.com or .hearthcade.com)
  const playCookies = sessionCookies(env, new Request('https://sandbox.hearthcade.com/api/auth/login'), 'sbx_tok', 3600, 'play');
  assert.equal(playCookies.length, 1);
  assert.match(playCookies[0], /^__Host-gcp_session=sbx_tok;/);
  assert.doesNotMatch(playCookies[0], /Domain=/i);

  const creatorCookies = sessionCookies(env, new Request('https://creator-sandbox.hearthcade.com/api/auth/login'), 'sbx_ctok', 3600, 'creator');
  assert.match(creatorCookies[0], /^__Host-gcp_session=sbx_ctok;/);
  assert.doesNotMatch(creatorCookies[0], /Domain=/i);

  // CRITICAL: Prod's .hearthcade.com __Secure-gcp_session NEVER shadows Sandbox's __Host-gcp_session!
  const shadowedReq = new Request('https://sandbox.hearthcade.com/api/me', {
    headers: { Cookie: '__Secure-gcp_session=prod_leaked_tok; __Host-gcp_session=sbx_real_tok' },
  });
  assert.equal(sessionToken(shadowedReq, 'play', null), 'sbx_real_tok');

  const prodOnlyReq = new Request('https://sandbox.hearthcade.com/api/me', {
    headers: { Cookie: '__Secure-gcp_session=prod_leaked_tok' },
  });
  assert.equal(sessionToken(prodOnlyReq, 'play', null), null);

  // Also verified through userFromRequest(env, req, 'play')
  const t = Date.now();
  env.DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_sbx', 'sbx@example.com', 'Sbx', '', 'user', 'active', ?)").run(t);
  env.DB.sql.prepare("INSERT INTO sessions (id, user_id, created_at, expires_at, site) VALUES (?, 'u_sbx', ?, ?, 'app')").run(await sha256('sbx_real_tok'), t, t + 60_000);
  env.DB.sql.prepare("INSERT INTO sessions (id, user_id, created_at, expires_at, site) VALUES (?, 'u_sbx', ?, ?, 'app')").run(await sha256('prod_leaked_tok'), t, t + 60_000);
  assert.equal((await userFromRequest(env, prodOnlyReq, 'play')), null);
  assert.equal((await userFromRequest(env, shadowedReq, 'play'))?.id, 'u_sbx');

  // Ads cookie is host-only __Host-gcp_ads on sandbox and ignores prod __Secure-gcp_ads
  const adCookie = adChoiceCookie(env, new Request('https://sandbox.hearthcade.com/api/ads/choice'), { choice: 'yes', ad: null });
  assert.match(adCookie, /^__Host-gcp_ads=yes;/);
  assert.doesNotMatch(adCookie, /Domain=/i);
  assert.equal(readAdChoice(new Request('https://sandbox.hearthcade.com/', { headers: { Cookie: '__Secure-gcp_ads=no' } }), null), null);
  assert.deepEqual(readAdChoice(new Request('https://sandbox.hearthcade.com/', { headers: { Cookie: '__Secure-gcp_ads=no; __Host-gcp_ads=yes' } }), null), { choice: 'yes', ad: null });

  // WebAuthn passkey rpId is host-scoped on sandbox sibling origins
  for (const host of ['sandbox.hearthcade.com', 'creator-sandbox.hearthcade.com', 'admin-sandbox.hearthcade.com']) {
    const res = await worker.fetch(new Request(`https://${host}/api/auth/passkey/options`, {
      method: 'POST',
      headers: { origin: `https://${host}`, 'content-type': 'application/json' },
      body: '{}',
    }), env, CTX);
    assert.equal(res.status, 200, host);
    const body = await res.json();
    assert.equal(body.rpId, host, `rpId should match ${host}`);
  }

  // Theme cookie JS never sets domain=.hearthcade.com on sandbox hosts
  const indexSrc = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const m = indexSrc.match(/var domain=(\/[^;]+\/)\.test/);
  assert.ok(m, 'CONSENT_THEME_JS domain regex exists');
  const re = new RegExp(m[1].slice(1, -1).replace(/\\\\/g, '\\'));
  assert.equal(re.test('hearthcade.com'), true);
  assert.equal(re.test('creator.hearthcade.com'), true);
  assert.equal(re.test('sandbox.hearthcade.com'), false);
  assert.equal(re.test('creator-sandbox.hearthcade.com'), false);
  assert.equal(re.test('admin-sandbox.hearthcade.com'), false);
  assert.equal(re.test('hearthcadexcom'), false);
});

test('GAME_HOST_SUFFIX="--sandbox" scopes game URLs, request matching, plugin-ui host, and SSRF platform blocking', () => {
  const env = makeSandboxEnv();
  assert.equal(
    gameUrlFor(env, { kind: 'shared', routeHost: 'hearthcade.app' }, 'gcp-abc123-live', { origin: env.PUBLIC_ORIGIN }),
    'https://gcp-abc123-live--sandbox.hearthcade.app/',
  );
  assert.equal(pluginUiHost(env), 'plugin-ui--sandbox.hearthcade.app');

  // Accepts suffixed sandbox game host
  assert.deepEqual(
    matchGameRequest(env, new URL('https://gcp-abc123-live--sandbox.hearthcade.app/index.html')),
    { script: 'gcp-abc123-live', pid: 'abc123', env: 'live', base: '', via: 'host' },
  );
  // Rejects unsuffixed prod game host
  assert.deepEqual(
    matchGameRequest(env, new URL('https://gcp-abc123-live.hearthcade.app/index.html')),
    { script: null },
  );

  // Outbound SSRF policy blocks ALL prod + sandbox platform & game hosts
  const params = outboundParams(
    { pid: 'abc123', env: 'live', script: 'gcp-abc123-live' },
    'https://sandbox.hearthcade.com',
    '',
    { creator: 'https://creator-sandbox.hearthcade.com', admin: 'https://admin-sandbox.hearthcade.com', gameHost: 'hearthcade.app' },
  );
  for (const blocked of [
    'https://creator-sandbox.hearthcade.com/api/me',
    'https://admin-sandbox.hearthcade.com/api/admin/settings',
    'https://hearthcade.com/api/me',
    'https://creator.hearthcade.com/api/me',
    'https://admin.hearthcade.com/api/admin/settings',
    'https://gcp-other1-live--sandbox.hearthcade.app/',
    'https://gcp-other1-live.hearthcade.app/',
    'https://sandbox.hearthcade.com/__sandbox/health',
    'https://sandbox.hearthcade.com/t/env',
  ]) {
    assert.equal(outboundDecision(blocked, params).allow, false, `should block ${blocked}`);
  }
  assert.deepEqual(outboundDecision('https://sandbox.hearthcade.com/api/rt/server-store', params), { allow: true, platform: true });

  // Manifest network.connect rejects both sandbox and prod platform hosts
  const parsed = parseNetworkOrigins(
    { network: { connect: ['https://sandbox.hearthcade.com', 'https://creator-sandbox.hearthcade.com', 'https://hearthcade.com', 'https://gcp-x12345-live--sandbox.hearthcade.app', 'https://cdn.example.org'] } },
    'https://sandbox.hearthcade.com',
  );
  assert.deepEqual(parsed.connect, ['https://cdn.example.org']);
  assert.equal(parsed.issues.length, 4);
});

// ---- 2. Anti-indexing red lines across all 4 hosts ------------------------------------------------------------------
test('IS_SANDBOX enforces anti-indexing red lines across all 4 hosts', async () => {
  globalThis.__HC_STAGE__ = 'sandbox';
  const env = makeSandboxEnv();

  for (const host of ['sandbox.hearthcade.com', 'creator-sandbox.hearthcade.com', 'admin-sandbox.hearthcade.com', 'plugin-ui--sandbox.hearthcade.app', 'gcp-abc123-live--sandbox.hearthcade.app']) {
    const robots = await worker.fetch(new Request(`https://${host}/robots.txt`), env, CTX);
    assert.equal(robots.status, 200, `${host}/robots.txt`);
    assert.equal(await robots.text(), SANDBOX_ROBOTS_TXT, `${host}/robots.txt body`);
    assert.equal(robots.headers.get('x-robots-tag'), 'noindex, nofollow', `${host}/robots.txt header`);

    const sitemap = await worker.fetch(new Request(`https://${host}/sitemap.xml`), env, CTX);
    assert.equal(sitemap.status, 404, `${host}/sitemap.xml`);
    assert.equal(sitemap.headers.get('x-robots-tag'), 'noindex, nofollow');

    const gsc = await worker.fetch(new Request(`https://${host}/google0123456789abcdef.html`, { headers: { 'x-sandbox-control-token': SBX_CONTROL_TOKEN } }), env, CTX);
    assert.equal(gsc.status, 404, `${host}/google*.html`);
    assert.equal(gsc.headers.get('x-robots-tag'), 'noindex, nofollow');
  }

  // HTML page always gets X-Robots-Tag + <meta name="robots" content="noindex, nofollow"> and no GSC meta
  const home = await worker.fetch(
    new Request('https://sandbox.hearthcade.com/', { headers: { 'x-sandbox-control-token': SBX_CONTROL_TOKEN } }),
    { ...env, GOOGLE_SITE_VERIFICATION: 'abcdef0123456789abcdef' },
    CTX,
  );
  assert.equal(home.status, 200);
  assert.equal(home.headers.get('x-robots-tag'), 'noindex, nofollow');
  const html = await home.text();
  assert.match(html, /<meta name="robots" content="noindex, nofollow">/);
  assert.doesNotMatch(html, /google-site-verification/);

  const injected = injectMeta('<!doctype html><html><head><title>x</title><meta name="description" content="d"></head><body></body></html>', 'https://sandbox.hearthcade.com', { title: 'Hi', description: 'Desc', path: '/', verificationTokens: ['tok1234567890abcdef'] });
  assert.match(injected, /<meta name="robots" content="noindex, nofollow">/);
  assert.doesNotMatch(injected, /google-site-verification/);
});

// ---- 3. Sandbox Control Plane & Migrated Connect+USD Paytest (/t/*) -------------------------------------------------
test('Control plane (/__sandbox/*) auth, frozen Connect+USD health, faults, inbox, state cleanup, and paytest /t/*', async () => {
  globalThis.__HC_STAGE__ = 'sandbox';
  const env = makeSandboxEnv();
  const auth = { authorization: `Bearer ${SBX_CONTROL_TOKEN}` };

  // Unauthenticated control endpoints return 401
  assert.equal((await worker.fetch(new Request('https://sandbox.hearthcade.com/__sandbox/health'), env, CTX)).status, 401);
  assert.equal((await worker.fetch(new Request('https://sandbox.hearthcade.com/__sandbox/faults'), env, CTX)).status, 401);

  // Mock Norulo SDK is served on sandbox behind admin-only gate (403 anonymous, 200 with gate token) with X-Robots-Tag
  assert.equal((await worker.fetch(new Request('https://sandbox.hearthcade.com/__sandbox/norulo-bench.js'), env, CTX)).status, 403);
  const sdkRes = await worker.fetch(new Request('https://sandbox.hearthcade.com/__sandbox/norulo-bench.js', { headers: auth }), env, CTX);
  assert.equal(sdkRes.status, 200);
  assert.equal(sdkRes.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.match(await sdkRes.text(), /window\.Norulo/);

  // Health reports frozen Stripe Connect + USD contract with ZERO legacy Wise/Didit/TaxBandits keys & ZERO billable bindings
  const healthRes = await worker.fetch(new Request('https://sandbox.hearthcade.com/__sandbox/health', { headers: auth }), env, CTX);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.stage, 'sandbox');
  assert.equal(health.currency, 'usd');
  assert.equal(health.payment_model, 'stripe_connect_direct');
  assert.deepEqual(health.workers, { platform: true, assistant: true });
  assert.equal(health.tiers.stripe, 'test');
  assert.deepEqual(health.tiers.stripe_webhooks, { platform: true, connect: true, accounts: true });
  assert.equal(health.tiers.wise, undefined);
  assert.equal(health.tiers.didit, undefined);
  assert.equal(health.tiers.taxbandits, undefined);
  assert.equal(health.send_email_bound, false);
  assert.equal(health.ai_bound, true);
  assert.equal(health.ai_gateway_id, 'hearthcade-sandbox');
  assert.equal(health.sandbox_real_ai_enabled, false);
  assert.equal(health.sandbox_real_ai_daily_limit, 25);
  assert.equal(health.sandbox_real_ai_used_today, 0);
  assert.equal(health.browser_bound, false);
  assert.equal(health.cf_api_token_set, false);
  assert.deepEqual(health.problems, []);

  // Fault CRUD
  const setF = await worker.fetch(new Request('https://sandbox.hearthcade.com/__sandbox/faults', {
    method: 'POST', headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ vendor: 'desktop', scenario: '503', remaining: 1 }),
  }), env, CTX);
  assert.equal(setF.status, 200);
  const listF = await (await worker.fetch(new Request('https://sandbox.hearthcade.com/__sandbox/faults', { headers: auth }), env, CTX)).json();
  assert.equal(listF.faults.length, 1);
  assert.equal(listF.faults[0].vendor, 'desktop');

  // Fault triggers once on /download/desktop/info.json -> { available: false }, then auto-clears!
  const dFail = await (await worker.fetch(new Request('https://sandbox.hearthcade.com/download/desktop/info.json', { headers: auth }), env, CTX)).json();
  assert.equal(dFail.available, false);
  const dOk = await (await worker.fetch(new Request('https://sandbox.hearthcade.com/download/desktop/info.json', { headers: auth }), env, CTX)).json();
  assert.equal(dOk.available, true);
  assert.equal(dOk.version, '9.9.9-sandbox');

  // DELETE /__sandbox/faults clears all
  await worker.fetch(new Request('https://sandbox.hearthcade.com/__sandbox/faults', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ vendor: 'turn', scenario: '500' }) }), env, CTX);
  await worker.fetch(new Request('https://sandbox.hearthcade.com/__sandbox/faults', { method: 'DELETE', headers: auth }), env, CTX);
  assert.equal((await (await worker.fetch(new Request('https://sandbox.hearthcade.com/__sandbox/faults', { headers: auth }), env, CTX)).json()).faults.length, 0);

  // State seed + GET/DELETE /__sandbox/state?prefix=... leaves zero residue
  const runPrefix = 'sbx_e2e_run42';
  const nowMs = Date.now();
  env.DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_e2e_1', ?, 'E2E User', '', 'user', 'active', ?)").run(`${runPrefix}_u1@sandbox-e2e.invalid`, nowMs);
  env.DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('p_e2e_1', 'u_e2e_1', ?, 'E2E Game', 'draft', 0, ?, ?)").run(`${runPrefix}-game`, nowMs, nowMs);
  await env.FILES.put('projects/p_e2e_1/index.html', '<h1>hi</h1>');
  const tState = Date.now();
  env.DB.sql.prepare(
    "INSERT INTO copyright_notices (id, kind, project_id, owner_id, user_id, name, address, phone, email, work, material, signature, created_at) VALUES ('cn_e2e_1', 'notice', 'p_e2e_1', 'u_e2e_1', 'u_e2e_1', 'Owner', '1 Main St', '+15550100', ?, ?, 'https://sandbox.hearthcade.com/g/p_e2e_1', 'Owner', ?)",
  ).run(`${runPrefix}_dmca@sandbox-e2e.invalid`, `${runPrefix} work`, tState);
  env.DB.sql.prepare(
    "INSERT INTO copyright_log (notice_id, project_id, action, detail, actor, created_at) VALUES ('cn_e2e_1', 'p_e2e_1', 'received', '', 'sender', ?)",
  ).run(tState);
  env.DB.sql.prepare(
    "INSERT INTO assistant_sessions (id, user_id, title, created_at, updated_at) VALUES ('as_0123456789abcdef01234567', 'u_e2e_1', 'Test chat', ?, ?)",
  ).run(tState, tState);
  env.DB.sql.prepare(
    "INSERT INTO stripe_events (id, type, received_at) VALUES (?, 'checkout.session.completed', ?)",
  ).run(`evt_sbx_e2e_${runPrefix}_1`, tState);

  const preState = await (await worker.fetch(new Request(`https://sandbox.hearthcade.com/__sandbox/state?prefix=${runPrefix}`, { headers: auth }), env, CTX)).json();
  assert.equal(preState.users, 1);
  assert.equal(preState.projects, 1);

  const delState = await (await worker.fetch(new Request(`https://sandbox.hearthcade.com/__sandbox/state?prefix=${runPrefix}`, { method: 'DELETE', headers: auth }), env, CTX)).json();
  assert.equal(delState.ok, true);
  assert.equal(delState.deleted_users, 1);
  assert.equal(delState.deleted_projects, 1);
  assert.equal(env.FILES._objs.size, 0);
  assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM copyright_notices').get().n, 0, 'copyright_notices cleaned up');
  assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM copyright_log').get().n, 0, 'copyright_log cleaned up');
  assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM assistant_sessions').get().n, 0, 'assistant_sessions cleaned up');
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM stripe_events WHERE id LIKE '%sbx_e2e_run42%'").get().n, 0, 'prefix stripe_events cleaned up');

  const postState = await (await worker.fetch(new Request(`https://sandbox.hearthcade.com/__sandbox/state?prefix=${runPrefix}`, { headers: auth }), env, CTX)).json();
  assert.equal(postState.users, 0);
  assert.equal(postState.projects, 0);

  // GDPR soft-delete tombstones (`status='deleted'`, `email='deleted-<id>@deleted.invalid'`) are purged by both
  // user_ids-scoped DELETE /__sandbox/state?prefix=... AND default DELETE /__sandbox/state (sandbox:reset)
  env.DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_gdpr_1', 'deleted-u_gdpr_1@deleted.invalid', 'Deleted account', '', 'user', 'deleted', ?)").run(tState);
  env.DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_gdpr_2', 'deleted-u_gdpr_2@deleted.invalid', 'Deleted account', '', 'user', 'deleted', ?)").run(tState);
  const delById = await (await worker.fetch(new Request(`https://sandbox.hearthcade.com/__sandbox/state?prefix=${runPrefix}`, {
    method: 'DELETE',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ prefix: runPrefix, user_ids: ['u_gdpr_1'] }),
  }), env, CTX)).json();
  assert.equal(delById.deleted_users, 1);
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM users WHERE id = 'u_gdpr_1'").get().n, 0);
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM users WHERE id = 'u_gdpr_2'").get().n, 1);
  env.DB.sql.prepare("INSERT INTO stripe_events (id, type, received_at) VALUES ('evt_sbx_default_1', 'checkout.session.completed', ?), ('evt_paytest_default_1', 'charge.dispute.created', ?), ('evt_keep_real_1', 'checkout.session.completed', ?)").run(tState, tState, tState);
  const delDefault = await (await worker.fetch(new Request('https://sandbox.hearthcade.com/__sandbox/state', { method: 'DELETE', headers: auth }), env, CTX)).json();
  assert.equal(delDefault.deleted_users, 1);
  assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM users').get().n, 0, 'all GDPR tombstones purged to 0 rows');
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM stripe_events WHERE id IN ('evt_sbx_default_1', 'evt_paytest_default_1')").get().n, 0, 'default reset clears evt_sbx_* and evt_paytest_* rows');
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM stripe_events WHERE id = 'evt_keep_real_1'").get().n, 1, 'default reset preserves non-synthetic stripe_events');
  env.DB.sql.prepare("DELETE FROM stripe_events WHERE id = 'evt_keep_real_1'").run();

  // Dual Authorization: Bearer <oauth> + X-Sandbox-Token: <control> still authenticates sandbox control & faults
  const dualReq = new Request('https://sandbox.hearthcade.com/mcp', {
    headers: {
      authorization: 'Bearer oauth_access_token_not_control',
      'x-sandbox-token': SBX_CONTROL_TOKEN,
      'x-sandbox-fault': 'email:429',
    },
  });
  assert.equal(hasSandboxControlAuth(dualReq, env), true, 'X-Sandbox-Token succeeds alongside non-matching OAuth Bearer');
  const dualCtx = parseSandboxRequestContext(dualReq, env);
  assert.equal(dualCtx?.faults.get('email'), '429');
  assert.equal(dualCtx?.bypassRateLimit, true);
  const badDualReq = new Request('https://sandbox.hearthcade.com/mcp', {
    headers: { authorization: 'Bearer wrong', 'x-sandbox-token': 'also-wrong' },
  });
  assert.equal(hasSandboxControlAuth(badDualReq, env), false);

  // Migrated Connect+USD /t/* paytest guard & constant-time auth check
  assert.equal(sandboxProblem(env), null, 'sandboxProblem must allow sandbox.hearthcade.com');
  assert.match(sandboxProblem({ ...env, PUBLIC_ORIGIN: 'https://hearthcade.com' }) || '', /production hosts/);
  assert.match(sandboxProblem({ ...env, STRIPE_SECRET_KEY: 'sk_live_xxx' }) || '', /not a Stripe test key/);
  assert.match(sandboxProblem({ ...env, STRIPE_CONNECT_WEBHOOK_SECRET: '' }) || '', /STRIPE_CONNECT_WEBHOOK_SECRET/);
  assert.equal((await worker.fetch(new Request('https://sandbox.hearthcade.com/t/env'), env, CTX)).status, 401);
  assert.equal((await worker.fetch(new Request('https://sandbox.hearthcade.com/t/env', { headers: { 'x-paytest-key': SBX_PAYTEST_KEY.slice(0, -1) + '0' } }), env, CTX)).status, 401);
  assert.equal((await worker.fetch(new Request('https://sandbox.hearthcade.com/t/state', { headers: { 'x-paytest-key': SBX_PAYTEST_KEY } }), env, CTX)).status, 200);

  // Regression: sendMail() under IS_SANDBOX writes to D1 sandbox inbox AND is visible via GET /t/mail (newest-first)
  await clearSandboxInbox(env, 'email');
  await sendMail(env, { to: 'seller@sandbox-e2e.invalid', subject: 'First notice', text: 'Body one', html: '<p>Body one</p>' }, { priority: 'auth' });
  await new Promise((r) => setTimeout(r, 5));
  await sendMail(env, { to: 'seller@sandbox-e2e.invalid', subject: 'Second notice', text: 'Body two', html: '<p>Body two</p>' }, { priority: 'auth' });
  const tMailRes = await worker.fetch(new Request('https://sandbox.hearthcade.com/t/mail', { headers: { 'x-paytest-key': SBX_PAYTEST_KEY } }), env, CTX);
  assert.equal(tMailRes.status, 200);
  const tMailJson = await tMailRes.json();
  assert.equal(tMailJson.mail.length, 2, 'GET /t/mail returns emails captured by sandbox email mock');
  assert.equal(tMailJson.mail[0].subject, 'Second notice', 'GET /t/mail orders newest-first');
  assert.equal(tMailJson.mail[0].to, 'seller@sandbox-e2e.invalid');
  assert.equal(tMailJson.mail[0].text, 'Body two');
  assert.equal(tMailJson.mail[1].subject, 'First notice');
  await clearSandboxInbox(env, 'email');

  // Authenticated GET /t/env returns Connect + USD contract (stub Stripe balance/account/v2 fetches)
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url, init) => {
      const sUrl = String(url);
      if (sUrl.startsWith('https://api.stripe.com/v1/balance')) {
        return new Response(JSON.stringify({ livemode: false, available: [{ amount: 0, currency: 'usd' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (sUrl.startsWith('https://api.stripe.com/v1/account')) {
        return new Response(JSON.stringify({ id: 'acct_PlatformSandbox', default_currency: 'usd' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (sUrl.startsWith('https://api.stripe.com/v2/core/accounts/')) {
        return new Response(JSON.stringify({ identity: { country: 'US' }, defaults: { currency: 'usd', responsibilities: { fees_collector: 'stripe', losses_collector: 'stripe' } }, configuration: { merchant: { capabilities: { card_payments: { status: 'active' } } } }, dashboard: 'express' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return origFetch(url, init);
    };
    const envRes = await worker.fetch(new Request('https://sandbox.hearthcade.com/t/env', { headers: { 'x-paytest-key': SBX_PAYTEST_KEY } }), env, CTX);
    assert.equal(envRes.status, 200);
    const envJson = await envRes.json();
    assert.equal(envJson.currency, 'usd');
    assert.equal(envJson.payment_model, 'stripe_connect_direct');
    assert.deepEqual(envJson.webhooks, { platform: true, connect: true, accounts: true });
    assert.deepEqual(envJson.sellers.map((s) => s.id), ['acct_SandboxPool0001', 'acct_SandboxPool0002']);
    assert.equal(envJson.stripe.livemode, false);
    assert.equal(envJson.wise, undefined);
  } finally {
    globalThis.fetch = origFetch;
  }

  // Unauthenticated /t/env returns 401 even when STRIPE_SECRET_KEY is unset; authenticated POST /t/ai works with ai:ok_mock without Stripe keys
  const noPayEnv = makeSandboxEnv({ STRIPE_SECRET_KEY: '', STRIPE_WEBHOOK_SECRET: '', STRIPE_CONNECT_WEBHOOK_SECRET: '', STRIPE_ACCOUNTS_WEBHOOK_SECRET: '' });
  assert.equal((await worker.fetch(new Request('https://sandbox.hearthcade.com/t/env'), noPayEnv, CTX)).status, 401, 'unauthenticated /t/env returns 401 even without STRIPE_SECRET_KEY');
  assert.equal((await worker.fetch(new Request('https://sandbox.hearthcade.com/t/env', { headers: { 'x-paytest-key': SBX_PAYTEST_KEY } }), noPayEnv, CTX)).status, 503, 'authenticated /t/env still enforces sandboxProblem when Stripe is unset');
  const aiProbeRes = await worker.fetch(new Request('https://sandbox.hearthcade.com/t/ai', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-paytest-key': SBX_PAYTEST_KEY,
      'x-sandbox-token': SBX_CONTROL_TOKEN,
      'x-sandbox-fault': 'ai:ok_mock',
    },
    body: JSON.stringify({ text: 'Hello gateway' }),
  }), noPayEnv, CTX);
  assert.equal(aiProbeRes.status, 200, 'authenticated POST /t/ai succeeds without STRIPE_SECRET_KEY');
  const aiProbeJson = await aiProbeRes.json();
  assert.equal(aiProbeJson.gateway, null, 'POST /t/ai must never route to a real AI Gateway in sandbox');
  // Fail-closed safety still blocks live Stripe keys on /t/ai
  const livePayEnv = makeSandboxEnv({ STRIPE_SECRET_KEY: 'sk_live_forbidden' });
  assert.equal((await worker.fetch(new Request('https://sandbox.hearthcade.com/t/ai', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-paytest-key': SBX_PAYTEST_KEY },
    body: JSON.stringify({ text: 'Should be blocked' }),
  }), livePayEnv, CTX)).status, 503, 'POST /t/ai refuses live Stripe key fail-closed');

  // Strongly consistent D1 _sbx_fault:* / _sbx_inbox:* storage (works with OAUTH_KV omitted & invisible to getSettings)
  const d1OnlyEnv = makeSandboxEnv({ OAUTH_KV: undefined });
  const setFaultRes = await worker.fetch(new Request('https://sandbox.hearthcade.com/__sandbox/faults', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ vendor: 'email', scenario: '429', remaining: 2 }),
  }), d1OnlyEnv, CTX);
  assert.equal(setFaultRes.status, 200);
  const gotFaults = await (await worker.fetch(new Request('https://sandbox.hearthcade.com/__sandbox/faults', { headers: auth }), d1OnlyEnv, CTX)).json();
  assert.equal(gotFaults.faults.length, 1, 'D1 fault immediately visible after POST without KV');
  assert.equal(gotFaults.faults[0].vendor, 'email');
  assert.equal(d1OnlyEnv.DB.sql.prepare("SELECT COUNT(*) AS n FROM settings WHERE key = '_sbx_fault:email'").get().n, 1);

  await clearSandboxFaults(d1OnlyEnv);
  await sendMail(d1OnlyEnv, { to: 'd1_inbox@sandbox-e2e.invalid', subject: 'D1 Inbox Check', text: 'Body', html: '<p>Body</p>' }, { priority: 'auth' });
  const gotInbox = await (await worker.fetch(new Request('https://sandbox.hearthcade.com/__sandbox/inbox/email', { headers: auth }), d1OnlyEnv, CTX)).json();
  assert.equal(gotInbox.items.length, 1, 'D1 inbox immediately visible after write without KV');
  assert.equal(gotInbox.items[0].to, 'd1_inbox@sandbox-e2e.invalid');
  assert.equal(d1OnlyEnv.DB.sql.prepare("SELECT COUNT(*) AS n FROM settings WHERE key LIKE '_sbx_inbox:email:%'").get().n, 1);

  // Verify getSettings(env, true) completely ignores _sbx_* rows in settings table
  await setSandboxFault(d1OnlyEnv, { vendor: 'norulo', scenario: '503' });
  const loadedSettings = await getSettings(d1OnlyEnv, true);
  assert.equal(Object.keys(loadedSettings).some((k) => k.startsWith('_sbx_')), false, 'getSettings must ignore _sbx_* internal keys');

  // Verify DELETE /__sandbox/state immediately clears both D1 faults & D1 inboxes with zero residue
  const delD1State = await (await worker.fetch(new Request('https://sandbox.hearthcade.com/__sandbox/state?prefix=sbx_d1_clean', { method: 'DELETE', headers: auth }), d1OnlyEnv, CTX)).json();
  assert.equal(delD1State.ok, true);
  assert.ok(delD1State.cleared_faults >= 1);
  assert.ok(delD1State.cleared_inboxes >= 1);
  const checkD1State = await (await worker.fetch(new Request('https://sandbox.hearthcade.com/__sandbox/state?prefix=sbx_d1_clean', { headers: auth }), d1OnlyEnv, CTX)).json();
  assert.equal(checkD1State.faults, 0);
  assert.deepEqual(checkD1State.inboxes, { email: 0, ads: 0, push: 0, norulo: 0 });
  assert.equal(d1OnlyEnv.DB.sql.prepare("SELECT COUNT(*) AS n FROM settings WHERE key LIKE '_sbx_%'").get().n, 0);
});

// ---- 4. Tier 1 Fail-Closed Live Guards (Stripe Connect 3-Endpoint Matrix + Legacy 404s) -----------------------------
test('Tier 1 fail-closed Stripe Connect guards (v1+v2 live refusal, 3-endpoint webhook matrix, legacy webhook 404s)', async () => {
  globalThis.__HC_STAGE__ = 'sandbox';
  const env = makeSandboxEnv();

  // v1 stripe() & v2 stripeV2() both refuse live secret keys
  await assert.rejects(() => stripe({ ...env, STRIPE_SECRET_KEY: 'sk_live_forbidden' }, 'GET', '/balance'), /Sandbox refuses live Stripe/);
  await assert.rejects(() => stripe({ ...env, STRIPE_SECRET_KEY: 'rk_live_forbidden' }, 'GET', '/balance'), /Sandbox refuses live Stripe/);
  await assert.rejects(() => stripeV2({ ...env, STRIPE_SECRET_KEY: 'sk_live_forbidden' }, 'GET', '/v2/core/accounts'), /Sandbox refuses live Stripe/);
  await assert.rejects(() => stripeV2({ ...env, STRIPE_SECRET_KEY: 'rk_live_forbidden' }, 'GET', '/v2/core/accounts'), /Sandbox refuses live Stripe/);

  const sendHook = async (payloadObj, secret, path = '/webhooks/stripe', host = 'sandbox.hearthcade.com') => {
    const raw = JSON.stringify(payloadObj);
    const header = await signStripe(raw, secret);
    const res = await worker.fetch(new Request(`https://${host}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'stripe-signature': header },
      body: raw,
    }), env, CTX);
    return { status: res.status, body: await res.json().catch(() => null), raw, header };
  };

  // 1) livemode=true ignored with 200 { received: true, ignored: 'mode' } across ALL 3 Connect webhook secrets (0 DB writes)
  for (const [label, secret, payload] of [
    ['platform', env.STRIPE_WEBHOOK_SECRET, { id: 'evt_live_platform', livemode: true, type: 'checkout.session.completed' }],
    ['connect', env.STRIPE_CONNECT_WEBHOOK_SECRET, { id: 'evt_live_connect', livemode: true, account: 'acct_SandboxPool0001', type: 'checkout.session.completed' }],
    ['accounts', env.STRIPE_ACCOUNTS_WEBHOOK_SECRET, { id: 'evt_live_accounts', livemode: true, type: 'v2.core.account.updated', related_object: { id: 'acct_SandboxPool0001', type: 'v2.core.account' } }],
  ]) {
    const res = await sendHook(payload, secret);
    assert.equal(res.status, 200, `${label} livemode=true status`);
    assert.deepEqual(res.body, { received: true, ignored: 'mode' }, `${label} livemode=true ignored:mode`);
    const v = await verifyWebhook(env, res.raw, res.header);
    assert.equal(v.source, label, `verifyWebhook identifies ${label} source`);
  }
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM stripe_events WHERE id LIKE 'evt_live_%'").get().n, 0, 'livemode=true writes zero rows');

  // 2) Cross-endpoint mixups -> 200 { received: true, ignored: 'endpoint' }
  assert.deepEqual(
    (await sendHook({ id: 'evt_mix_1', livemode: false, type: 'checkout.session.completed' }, env.STRIPE_CONNECT_WEBHOOK_SECRET)).body,
    { received: true, ignored: 'endpoint' },
    'platform event on connect secret ignored:endpoint',
  );
  assert.deepEqual(
    (await sendHook({ id: 'evt_mix_2', livemode: false, account: 'acct_SandboxPool0001', type: 'checkout.session.completed' }, env.STRIPE_WEBHOOK_SECRET)).body,
    { received: true, ignored: 'endpoint' },
    'connected-account event on platform secret ignored:endpoint',
  );
  assert.deepEqual(
    (await sendHook({ id: 'evt_mix_3', livemode: false, type: 'v2.core.account.updated', related_object: { id: 'acct_SandboxPool0001', type: 'v2.core.account' } }, env.STRIPE_WEBHOOK_SECRET)).body,
    { received: true, ignored: 'endpoint' },
    'v2 account event on platform secret ignored:endpoint',
  );

  // 3) Unknown connected account -> 200 { received: true, ignored: 'account' }
  assert.deepEqual(
    (await sendHook({ id: 'evt_unk_connect', livemode: false, account: 'acct_UnknownSandbox01', type: 'checkout.session.completed' }, env.STRIPE_CONNECT_WEBHOOK_SECRET)).body,
    { received: true, ignored: 'account' },
  );
  assert.deepEqual(
    (await sendHook({ id: 'evt_unk_accounts', livemode: false, type: 'v2.core.account.updated', related_object: { id: 'acct_UnknownSandbox01', type: 'v2.core.account' } }, env.STRIPE_ACCOUNTS_WEBHOOK_SECRET)).body,
    { received: true, ignored: 'account' },
  );

  // 4) Legacy removed webhook paths & Admin host Stripe webhook ALL return 404
  for (const legacyPath of [
    '/webhooks/wise',
    '/webhooks/didit',
    '/webhooks/taxbandits',
    '/api/wise/webhook',
    '/api/didit/webhook',
    '/api/taxbandits/webhook',
  ]) {
    const r = await worker.fetch(new Request(`https://sandbox.hearthcade.com${legacyPath}`, { method: 'POST', headers: { 'x-sandbox-control-token': SBX_CONTROL_TOKEN }, body: '{}' }), env, CTX);
    assert.equal(r.status, 404, `${legacyPath} must return 404 on Connect branch`);
  }
  const adminHook = await worker.fetch(new Request('https://admin-sandbox.hearthcade.com/api/stripe/webhook', { method: 'POST', body: '{}' }), env, CTX);
  assert.equal(adminHook.status, 404, 'Admin host must refuse /api/stripe/webhook with 404');
});

// ---- 5. Tier 2 Deterministic Mocks (8 Adapters — NO Sanctions) + Full Error Matrix ----------------------------------
test('Tier 2 Email, Norulo, Ads, Turnstile (+ rate-limit bypass), TURN, Push, Desktop, and AI mocks + error matrix', async () => {
  globalThis.__HC_STAGE__ = 'sandbox';
  const env = makeSandboxEnv();
  await clearSandboxInbox(env);
  await clearSandboxFaults(env);

  // #1 Email: allows *.invalid in sandbox, records to D1 inbox, and exercises suppressed/partial faults across isolates
  const okMail = await sendMail(env, { to: 'sbx_e2e_1@sandbox-e2e.invalid', subject: 'Sign in code 123456', text: 'Code: 123456', html: '<p>123456</p>' }, { priority: 'auth' });
  assert.equal(okMail, true);
  const mailItems = await readSandboxInbox(env, 'email', { to: 'sbx_e2e_1@sandbox-e2e.invalid' });
  assert.equal(mailItems.length, 1);
  assert.equal(mailItems[0].subject, 'Sign in code 123456');

  await setSandboxFault(env, { vendor: 'email', scenario: 'suppressed', remaining: 1 });
  const supMail = await sendMail(env, { to: 'bounce@sandbox-e2e.invalid', subject: 'Test', text: 'Hi', html: '<p>Hi</p>' });
  assert.equal(supMail, false);

  await setSandboxFault(env, { vendor: 'email', scenario: 'partial' });
  await enqueueMail(env, { kind: 'test', to: 'p1@sandbox-e2e.invalid', subject: 'P1', text: '1', html: '<p>1</p>' });
  await enqueueMail(env, { kind: 'test', to: 'p2@sandbox-e2e.invalid', subject: 'P2', text: '2', html: '<p>2</p>' });
  const drained = await drainOutbox(env, 10);
  assert.equal(drained.sent, 1);
  assert.equal(drained.retried, 1);
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM settings WHERE key = '_sbx_partial:email:partial'").get().n, 1, 'partial counter persisted in D1');
  await clearSandboxFaults(env);
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM settings WHERE key LIKE '_sbx_partial:%'").get().n, 0, 'clearSandboxFaults clears D1 _sbx_partial rows');

  // Verify email:partial alternates across simulated separate isolates (in-memory counters wiped between calls)
  await setSandboxFault(env, { vendor: 'email', scenario: 'partial' });
  assert.equal(await sendMail(env, { to: 'iso1@sandbox-e2e.invalid', subject: 'Iso 1', text: '1', html: '<p>1</p>' }, { priority: 'auth' }), true, 'isolate A call #1 succeeds');
  resetPartialCounters();
  assert.equal(await sendMail(env, { to: 'iso2@sandbox-e2e.invalid', subject: 'Iso 2', text: '2', html: '<p>2</p>' }, { priority: 'auth' }), false, 'isolate B call #2 fails using D1 counter');
  await clearSandboxFaults(env, 'email');
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM settings WHERE key LIKE '_sbx_partial:email%'").get().n, 0, 'clearSandboxFaults(env, "email") removes email partial counter');

  // #2 Norulo: happy session creation returns mock SDK + captures to norulo inbox; fault returns 502
  const t = Date.now();
  env.DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_norulo', 'norulo@example.com', 'Norulo', '', 'user', 'active', ?)").run(t);
  env.DB.sql.prepare("INSERT INTO sessions (id, user_id, created_at, expires_at, confirmed_at, site) VALUES (?, 'u_norulo', ?, ?, ?, 'app')").run(await sha256('norulo_tok'), t, t + 60_000, t);
  const noruloOk = await worker.fetch(new Request('https://creator-sandbox.hearthcade.com/api/norulo/session', {
    method: 'POST',
    headers: { origin: 'https://creator-sandbox.hearthcade.com', cookie: '__Host-gcp_session=norulo_tok', 'content-type': 'application/json', 'x-sandbox-control-token': SBX_CONTROL_TOKEN },
    body: '{}',
  }), env, CTX);
  assert.equal(noruloOk.status, 200);
  const noruloJson = await noruloOk.json();
  assert.equal(noruloJson.sdk, '/__sandbox/norulo-bench.js');
  assert.equal(noruloJson.publishable_key, 'pk_test_sandbox');
  assert.equal((await readSandboxInbox(env, 'norulo')).length, 1);

  const noruloErr = await worker.fetch(new Request('https://creator-sandbox.hearthcade.com/api/norulo/session', {
    method: 'POST',
    headers: {
      origin: 'https://creator-sandbox.hearthcade.com',
      cookie: '__Host-gcp_session=norulo_tok',
      'content-type': 'application/json',
      'x-sandbox-token': SBX_CONTROL_TOKEN,
      'x-sandbox-fault': 'norulo:503',
    },
    body: '{}',
  }), env, CTX);
  assert.ok(noruloErr.status >= 500, `norulo:503 fails cleanly (${noruloErr.status})`);

  // #3 Reddit Ads: happy capture + 400_bad_event batch bisection recovery
  await putSettings(env, { reddit_pixel_id: 'a2_sandbox_mock' });
  env.DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_ad1', 'ad1@example.com', 'Ad1', '', 'user', 'active', ?), ('u_ad2', 'ad2@example.com', 'Ad2', '', 'user', 'active', ?)").run(t - 1000, t - 1000);
  await saveAttribution(env, 'u_ad1', { click: 'good_click_1234', landed: t - 5000, consent: t - 5000, age: 21 });
  await saveAttribution(env, 'u_ad2', { click: 'bad_click_9999', landed: t - 5000, consent: t - 5000, age: 21 });
  await setSandboxFault(env, { vendor: 'ads', scenario: '400_bad_event' });
  const adRun = await runAdEvents(env, t);
  assert.equal(adRun.sent, 1, 'good event succeeds after bisection');
  assert.equal(adRun.dead, 1, 'bad event isolated and dead-lettered');
  assert.equal((await readSandboxInbox(env, 'ads')).length, 1);
  await clearSandboxFaults(env);

  // #4 Turnstile: 7+ scenarios pass without hitting 5/hr copyright rate limit when X-Sandbox-Token is sent
  const noticeBody = (tok) => JSON.stringify({
    claimant_name: 'Test Owner',
    claimant_email: 'owner@sandbox-e2e.invalid',
    work_description: 'Original pixel art assets',
    target_url: 'https://sandbox.hearthcade.com/g/missing-slug',
    good_faith: true,
    accuracy: true,
    signature: 'Test Owner',
    ...(tok !== undefined ? { turnstile_token: tok } : {}),
  });
  const callNotice = (tok, fault) => worker.fetch(new Request('https://sandbox.hearthcade.com/api/copyright/notices', {
    method: 'POST',
    headers: {
      origin: 'https://sandbox.hearthcade.com',
      'content-type': 'application/json',
      'cf-connecting-ip': '198.51.100.77',
      'x-sandbox-token': SBX_CONTROL_TOKEN,
      ...(fault ? { 'x-sandbox-fault': `turnstile:${fault}` } : {}),
    },
    body: noticeBody(tok),
  }), env, CTX);
  assert.equal((await callNotice(undefined)).status, 400, 'missing token returns real 400');
  for (const fault of ['fail', 'replay', '401', '429', '500', 'timeout', 'malformed']) {
    const r = await callNotice('DUMMY.TOK', fault);
    assert.equal(r.status, 403, `turnstile:${fault} must fail-closed with 403 (not 429 rate limit!)`);
  }
  // Without X-Sandbox-Token, rateLimit() still enforces limits normally
  await runWithSandboxContext(null, async () => {
    for (let i = 0; i < 2; i++) await rateLimit(env, 'sbx_rl_probe', 2, 60);
    await assert.rejects(() => rateLimit(env, 'sbx_rl_probe', 2, 60), /Too many attempts/);
  });

  // With X-Sandbox-Control-Token + X-Sandbox-Rate-Limit: enforce, /api/auth/login enforces 45s cooldown per IP
  const rlEnforceHeaders = {
    origin: 'https://sandbox.hearthcade.com',
    'content-type': 'application/json',
    'cf-connecting-ip': '203.0.113.42',
    'x-sandbox-control-token': SBX_CONTROL_TOKEN,
    'x-sandbox-rate-limit': 'enforce',
  };
  const rlLogin1 = await worker.fetch(new Request('https://sandbox.hearthcade.com/api/auth/login', {
    method: 'POST',
    headers: rlEnforceHeaders,
    body: JSON.stringify({ email: 'rl_enforce@sandbox-e2e.invalid' }),
  }), env, CTX);
  assert.equal(rlLogin1.status, 200, 'first login probe with x-sandbox-rate-limit: enforce succeeds');
  const rlLogin2 = await worker.fetch(new Request('https://sandbox.hearthcade.com/api/auth/login', {
    method: 'POST',
    headers: rlEnforceHeaders,
    body: JSON.stringify({ email: 'rl_enforce@sandbox-e2e.invalid' }),
  }), env, CTX);
  assert.equal(rlLogin2.status, 429, 'immediate second login probe from same IP with x-sandbox-rate-limit: enforce returns 429');

  // #5 TURN: ok + graceful STUN-only fallback on 503/timeout/empty
  await putSettings(env, { social_enabled: true, parties_enabled: true, party_voice_enabled: true });
  env.DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_turn', 'turn@example.com', 'Turn', '', 'user', 'active', ?)").run(t);
  env.DB.sql.prepare("INSERT INTO sessions (id, user_id, created_at, expires_at, site) VALUES (?, 'u_turn', ?, ?, 'app')").run(await sha256('turn_tok'), t, t + 60_000);
  const iceReq = (fault) => worker.fetch(new Request('https://sandbox.hearthcade.com/api/social/party/ice', {
    headers: { cookie: '__Host-gcp_session=turn_tok', 'x-sandbox-token': SBX_CONTROL_TOKEN, ...(fault ? { 'x-sandbox-fault': `turn:${fault}` } : {}) },
  }), env, CTX);
  const iceOk = await (await iceReq()).json();
  assert.ok(iceOk.iceServers.length >= 2, 'ok returns STUN + mock TURN');
  for (const fault of ['empty', '401', '429', '503', 'timeout', 'malformed']) {
    const r = await iceReq(fault);
    assert.equal(r.status, 200, `turn:${fault} must degrade gracefully`);
    const j = await r.json();
    assert.equal(j.iceServers.length, 1, `turn:${fault} falls back to STUN only`);
  }

  // #6 Web Push: happy 201 capture + 410 auto-prune + partial across simulated isolates sharing D1
  const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const rawPub = Buffer.from(await crypto.subtle.exportKey('raw', kp.publicKey)).toString('base64url');
  const authSecret = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64url');
  const ep = 'https://fcm.googleapis.com/fcm/send/sbx-device-1';
  await saveSubscription(env, 'u_turn', await sha256('turn_tok'), { endpoint: ep, p256dh: rawPub, auth: authSecret }, 'en', 'test');
  assert.equal(await subscribed(env, 'u_turn', ep), true);
  const sentPush = await notify(env, 'u_turn', { kind: 'request', from: { id: 'u2', name: 'Alex' } });
  assert.equal(sentPush, 1);
  assert.equal((await readSandboxInbox(env, 'push')).length, 1);

  await setSandboxFault(env, { vendor: 'push', scenario: '410', remaining: 1 });
  const gonePush = await notify(env, 'u_turn', { kind: 'request', from: { id: 'u2', name: 'Alex' } });
  assert.equal(gonePush, 0);
  assert.equal(await subscribed(env, 'u_turn', ep), false, '410 must immediately delete push subscription');

  const ep1 = 'https://fcm.googleapis.com/fcm/send/sbx-partial-1';
  const ep2 = 'https://fcm.googleapis.com/fcm/send/sbx-partial-2';
  await saveSubscription(env, 'u_turn', await sha256('turn_tok'), { endpoint: ep1, p256dh: rawPub, auth: authSecret }, 'en', 'test');
  await setSandboxFault(env, { vendor: 'push', scenario: 'partial' });
  assert.equal(await notify(env, 'u_turn', { kind: 'request', from: { id: 'u2', name: 'Alex' } }), 1, 'push:partial isolate A call #1 succeeds');
  resetPartialCounters();
  await saveSubscription(env, 'u_turn', await sha256('turn_tok'), { endpoint: ep2, p256dh: rawPub, auth: authSecret }, 'en', 'test');
  await env.DB.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').bind(ep1).run();
  assert.equal(await notify(env, 'u_turn', { kind: 'request', from: { id: 'u2', name: 'Alex' } }), 0, 'push:partial isolate B call #2 fails with 410 via D1 counter');
  assert.equal(await subscribed(env, 'u_turn', ep2), false, 'push:partial call #2 410 prunes second subscription');
  await clearSandboxFaults(env);
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM settings WHERE key LIKE '_sbx_partial:%'").get().n, 0, 'push partial counter cleaned up');

  // #7 Desktop: verified above via /download/desktop/info.json (happy 9.9.9-sandbox + 503 fault)

  // #8 Workers AI: NEVER calls real env.AI.run in sandbox (default returns $0.00 deterministic ok_mock), ai:3040 throws rate limit
  let aiCalled = 0;
  const aiEnv = { ...env, AI: { run: async () => { aiCalled++; return { response: 'real-ai' }; } } };
  const defaultMockAi = await runAi(aiEnv, '@cf/meta/llama-3', { messages: [] });
  assert.equal(aiCalled, 0, 'default runAi() in sandbox must NEVER invoke real env.AI.run');
  assert.equal(defaultMockAi.sandbox_mock, true);
  assert.ok(defaultMockAi.response);

  // Zero-cost mock telemetry: src/ai.ts write() and decide() log provider='sandbox-mock' and cost_micro=0
  const writeOut = await aiWrite(aiEnv, 'support_draft', 'You are helpful.', 'Hello player');
  assert.ok(writeOut?.text);
  const decideOut = await aiDecideTask(aiEnv, 'support_triage', { text: 'ok' }, { urgent: { type: 'noul', instructions: 'urgent?' } });
  assert.equal(typeof decideOut?.answers?.urgent?.noul, 'number');
  assert.equal(aiCalled, 0, 'aiWrite/aiDecideTask in sandbox must invoke 0 real Workers AI calls');
  const platformAiRows = env.DB.sql.prepare('SELECT task, provider, cost_micro FROM ai_calls').all();
  assert.ok(platformAiRows.length >= 2, 'ai_calls records platform sandbox mock calls');
  for (const row of platformAiRows) {
    assert.equal(row.provider, 'sandbox-mock', `sandbox ai_calls provider must be sandbox-mock, got ${row.provider}`);
    assert.equal(row.cost_micro, 0, `sandbox ai_calls cost_micro must be 0, got ${row.cost_micro}`);
  }

  await setSandboxFault(aiEnv, { vendor: 'ai', scenario: 'ok_mock', remaining: 1 });
  const mockedAi = await runAi(aiEnv, '@cf/meta/llama-3', { messages: [] });
  assert.equal(aiCalled, 0, 'ai:ok_mock must not call real env.AI');
  assert.ok(mockedAi.response);

  await setSandboxFault(aiEnv, { vendor: 'ai', scenario: '3040', remaining: 1 });
  await assert.rejects(() => runAi(aiEnv, '@cf/meta/llama-3', { messages: [] }), /3040/);

  // #8a Zero-billing Browser Rendering mock & sandboxConfigProblems guards
  const verifyOut = await browserVerify({ ...env, BROWSER: { fetch: () => { throw new Error('real BROWSER must never run'); } } }, 'https://gcp-test-preview--sandbox.hearthcade.app/', false);
  assert.equal(verifyOut.report.ok, true);
  assert.equal(verifyOut.report.browser, 'sandbox-mock');
  assert.ok(verifyOut.shot && verifyOut.shot.byteLength > 20, 'sandbox mock verifier emits valid PNG bytes');
  assert.deepEqual(sandboxConfigProblems({ ...env, AI: {}, AI_GATEWAY_ID: 'hearthcade-sandbox' }), [], 'AI paired with hearthcade-sandbox is valid');
  assert.ok(sandboxConfigProblems({ ...env, AI: {}, AI_GATEWAY_ID: '' }).some((p) => /Workers AI/i.test(p)), 'AI without AI_GATEWAY_ID must fail');
  assert.ok(sandboxConfigProblems({ ...env, AI: {}, AI_GATEWAY_ID: 'hearthcade' }).some((p) => /Workers AI/i.test(p)), 'AI with prod AI_GATEWAY_ID must fail');
  assert.ok(sandboxConfigProblems({ ...env, AI: undefined, AI_GATEWAY_ID: 'hearthcade' }).some((p) => /AI_GATEWAY_ID/i.test(p)), 'prod AI_GATEWAY_ID alone must fail');
  assert.ok(sandboxConfigProblems({ ...env, BROWSER: {} }).some((p) => /Browser Rendering/i.test(p)));
  assert.ok(sandboxConfigProblems({ ...env, VERIFIER_URL: 'http://127.0.0.1:9999' }).some((p) => /VERIFIER_URL/i.test(p)));

  // #8c GameOutbound blocks arbitrary external public internet fetches in sandbox
  const outbound = new GameOutbound({ props: { game: 'p_sbx', env: 'preview', platform: 'https://sandbox.hearthcade.com' } }, env);
  const extRes = await outbound.fetch(new Request('https://api.example.org/paid-endpoint'));
  assert.equal(extRes.status, 403);
  assert.equal((await extRes.json()).code, 'outbound_blocked');

  // #8b End-to-end ASSISTANT service binding: forwards x-hc-sbx-ai-fault & runs ai:ok_mock / ai:3040 fast (<5s) with SSE event:done
  await putSettings(env, { player_assistant_enabled: true, player_assistant_daily_messages: 10 });
  let assistantRealAiCalls = 0;
  const assistantPending = [];
  const assistantCtx = { waitUntil: (p) => assistantPending.push(p), passThroughOnException() {} };
  const assistantEnv = {
    DB: env.DB,
    FILES: env.FILES,
    PLAY_ORIGIN: 'https://sandbox.hearthcade.com',
    CREATOR_ORIGIN: 'https://creator-sandbox.hearthcade.com',
    ASSISTANT_THINKING: 'off',
    PLATFORM: { fetch: (r) => worker.fetch(r, env, CTX) },
    AI: { run: async () => { assistantRealAiCalls++; throw new Error('real AI must not be invoked in sandbox'); } },
  };
  const wiredEnv = {
    ...env,
    ASSISTANT: { fetch: (r) => assistantWorker.fetch(r, assistantEnv, assistantCtx) },
  };
  const createSess = await worker.fetch(new Request('https://sandbox.hearthcade.com/api/assistant/sessions', {
    method: 'POST',
    headers: { origin: 'https://sandbox.hearthcade.com', cookie: '__Host-gcp_session=turn_tok', 'x-sandbox-token': SBX_CONTROL_TOKEN },
  }), wiredEnv, CTX);
  assert.equal(createSess.status, 200);
  const { session: aSess } = await createSess.json();
  assert.ok(aSess?.id);

  // ok_mock via X-Sandbox-Fault -> SSE delta + done, 0 real AI calls
  const okRes = await worker.fetch(new Request(`https://sandbox.hearthcade.com/api/assistant/sessions/${aSess.id}/messages`, {
    method: 'POST',
    headers: {
      origin: 'https://sandbox.hearthcade.com',
      'content-type': 'application/json',
      cookie: '__Host-gcp_session=turn_tok',
      'x-sandbox-token': SBX_CONTROL_TOKEN,
      'x-sandbox-fault': 'ai:ok_mock',
    },
    body: JSON.stringify({ text: 'Hello sandbox assistant' }),
  }), wiredEnv, CTX);
  assert.equal(okRes.status, 200);
  const okSse = await okRes.text();
  await Promise.allSettled(assistantPending.splice(0));
  assert.match(okSse, /event: delta/, 'ai:ok_mock streams assistant delta');
  assert.match(okSse, /event: done/, 'ai:ok_mock finishes with SSE done');
  assert.equal(assistantRealAiCalls, 0, 'ai:ok_mock invokes 0 real Workers AI calls');

  // 3040 via X-Sandbox-Fault -> fast fallback (<5s), SSE error + done, 0 real AI calls
  const t3040 = Date.now();
  const busyRes = await worker.fetch(new Request(`https://sandbox.hearthcade.com/api/assistant/sessions/${aSess.id}/messages`, {
    method: 'POST',
    headers: {
      origin: 'https://sandbox.hearthcade.com',
      'content-type': 'application/json',
      cookie: '__Host-gcp_session=turn_tok',
      'x-sandbox-token': SBX_CONTROL_TOKEN,
      'x-sandbox-fault': 'ai:3040',
    },
    body: JSON.stringify({ text: 'Trigger 3040 capacity' }),
  }), wiredEnv, CTX);
  assert.equal(busyRes.status, 200);
  const busySse = await busyRes.text();
  await Promise.allSettled(assistantPending.splice(0));
  const elapsed3040 = Date.now() - t3040;
  assert.ok(elapsed3040 < 5000, `ai:3040 must finish fast (<5s), took ${elapsed3040}ms`);
  assert.match(busySse, /event: error/, 'ai:3040 emits SSE error');
  assert.match(busySse, /event: done/, 'ai:3040 still emits SSE done');
  assert.equal(assistantRealAiCalls, 0, 'ai:3040 invokes 0 real Workers AI calls');

  // Every ai_calls row (platform + assistant) in sandbox records provider='sandbox-mock' and cost_micro=0
  const allSandboxAiRows = env.DB.sql.prepare('SELECT task, provider, cost_micro FROM ai_calls').all();
  assert.ok(allSandboxAiRows.some((r) => r.task === 'creator_assistant'), 'assistant sandbox mock turns logged in ai_calls');
  for (const row of allSandboxAiRows) {
    assert.equal(row.provider, 'sandbox-mock', `all sandbox ai_calls must have provider=sandbox-mock (${row.task})`);
    assert.equal(row.cost_micro, 0, `all sandbox ai_calls must have cost_micro=0 (${row.task})`);
  }
});

// ---- 6. Admin-Only Sandbox Entry Gate (Worker Defense-in-Depth) -----------------------------------------------------
test('Admin-Only Sandbox Entry Gate blocks anonymous public traffic (403) and enforces token, Access JWT, and admin-session checks', async () => {
  globalThis.__HC_STAGE__ = 'sandbox';
  resetCfAccessJwksCache();
  const env = makeSandboxEnv();

  // 1) Anonymous GET / on all 5 Sandbox hosts + /login + /api/auth/* + /__sandbox/norulo-bench.js -> 403 + noindex
  for (const url of [
    'https://sandbox.hearthcade.com/',
    'https://creator-sandbox.hearthcade.com/',
    'https://admin-sandbox.hearthcade.com/',
    'https://admin-sandbox.hearthcade.com/login',
    'https://admin-sandbox.hearthcade.com/api/auth/login',
    'https://sandbox.hearthcade.com/api/auth/signup',
    'https://sandbox.hearthcade.com/__sandbox/norulo-bench.js',
    'https://plugin-ui--sandbox.hearthcade.app/plugin-ui/frame',
    'https://gcp-abc123-live--sandbox.hearthcade.app/',
  ]) {
    const r = await worker.fetch(new Request(url), env, CTX);
    assert.equal(r.status, 403, `anonymous ${url} must return 403, got ${r.status}`);
    assert.equal(r.headers.get('x-robots-tag'), 'noindex, nofollow', `anonymous ${url} missing noindex`);
    const j = await r.json();
    assert.equal(j.code, 'sandbox_admin_only');
  }

  // 2) Public crawler & Stripe webhook allowlist still works anonymously
  assert.equal((await worker.fetch(new Request('https://sandbox.hearthcade.com/robots.txt'), env, CTX)).status, 200);
  assert.equal((await worker.fetch(new Request('https://sandbox.hearthcade.com/sitemap.xml'), env, CTX)).status, 404);
  const hookNoSig = await worker.fetch(new Request('https://sandbox.hearthcade.com/webhooks/stripe', { method: 'POST', body: '{}' }), env, CTX);
  assert.equal(hookNoSig.status, 400, 'POST /webhooks/stripe reaches Stripe HMAC verification (400, not 403)');
  const hookLegacyNoSig = await worker.fetch(new Request('https://sandbox.hearthcade.com/api/stripe/webhook', { method: 'POST', body: '{}' }), env, CTX);
  assert.equal(hookLegacyNoSig.status, 400, 'POST /api/stripe/webhook reaches Stripe HMAC verification (400, not 403)');

  // 3) Control token headers (Bearer, X-Sandbox-Token, X-Sandbox-Control-Token) & X-Paytest-Key pass the gate
  for (const [label, hdrs] of [
    ['Authorization: Bearer', { authorization: `Bearer ${SBX_CONTROL_TOKEN}` }],
    ['X-Sandbox-Token', { 'x-sandbox-token': SBX_CONTROL_TOKEN }],
    ['X-Sandbox-Control-Token', { 'x-sandbox-control-token': SBX_CONTROL_TOKEN }],
    ['X-Paytest-Key', { 'x-paytest-key': SBX_PAYTEST_KEY }],
  ]) {
    const res = await worker.fetch(new Request('https://sandbox.hearthcade.com/', { headers: hdrs }), env, CTX);
    assert.equal(res.status, 200, `${label} must pass sandbox entry gate, got ${res.status}`);
  }
  assert.equal(hasPaytestKeyAuth(new Request('https://sandbox.hearthcade.com/', { headers: { 'x-paytest-key': SBX_PAYTEST_KEY } }), env), true);
  assert.equal(hasPaytestKeyAuth(new Request('https://sandbox.hearthcade.com/', { headers: { 'x-paytest-key': 'wrong-key' } }), env), false);

  // 4) Verified __Host-gcp_admin session cookie passes non-login routes; spoofed or non-admin cookies are rejected (403)
  const t = Date.now();
  const adminTok = 'sbx_admin_session_token_0123456789abcdef';
  const userTok = 'sbx_regular_user_token_0123456789abcdef';
  env.DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_adm', 'admin@example.com', 'Admin', '', 'admin', 'active', ?)").run(t);
  env.DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_reg', 'reg@example.com', 'Reg', '', 'user', 'active', ?)").run(t);
  env.DB.sql.prepare("INSERT INTO sessions (id, user_id, created_at, expires_at, mfa_at, site) VALUES (?, 'u_adm', ?, ?, ?, 'admin')").run(await sha256(adminTok), t, t + 3600_000, t);
  env.DB.sql.prepare("INSERT INTO sessions (id, user_id, created_at, expires_at, mfa_at, site) VALUES (?, 'u_reg', ?, ?, ?, 'admin')").run(await sha256(userTok), t, t + 3600_000, t);

  // Spoofed cookie & non-admin cookie -> 403
  assert.equal((await worker.fetch(new Request('https://admin-sandbox.hearthcade.com/', { headers: { cookie: '__Host-gcp_admin=bogus_forged_cookie_value_12345' } }), env, CTX)).status, 403);
  assert.equal((await worker.fetch(new Request('https://admin-sandbox.hearthcade.com/', { headers: { cookie: `__Host-gcp_admin=${userTok}` } }), env, CTX)).status, 403);
  // Real active admin session -> 200 on Admin root, STILL 403 on /login without Access/control token
  assert.equal((await worker.fetch(new Request('https://admin-sandbox.hearthcade.com/', { headers: { cookie: `__Host-gcp_admin=${adminTok}` } }), env, CTX)).status, 200);
  assert.equal((await worker.fetch(new Request('https://admin-sandbox.hearthcade.com/login', { headers: { cookie: `__Host-gcp_admin=${adminTok}` } }), env, CTX)).status, 403);

  // 5) Cloudflare Access RS256 JWT cryptographic verification (fail closed when unconfigured; real WebCrypto RS256 verify)
  assert.equal((await verifyCfAccessJwt(new Request('https://sandbox.hearthcade.com/', { headers: { 'cf-access-authenticated-user-email': 'admin@example.com' } }), env)).ok, false, 'spoofable email header without config fails closed');

  const kp = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const pubJwk = { ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid: 'cf-key-1', use: 'sig', alg: 'RS256' };
  const b64u = (buf) => Buffer.from(buf).toString('base64url');
  const signJwt = async (payload, hdr = { alg: 'RS256', kid: 'cf-key-1', typ: 'JWT' }) => {
    const h = b64u(JSON.stringify(hdr));
    const p = b64u(JSON.stringify(payload));
    const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', kp.privateKey, new TextEncoder().encode(`${h}.${p}`)));
    return `${h}.${p}.${b64u(sig)}`;
  };
  const jwksFetch = async () => new Response(JSON.stringify({ keys: [pubJwk] }), { status: 200, headers: { 'content-type': 'application/json' } });
  const nowSec = Math.floor(Date.now() / 1000);
  const accessEnv = {
    ...env,
    CF_ACCESS_TEAM_DOMAIN: 'proud-meadow-e01c.cloudflareaccess.com',
    CF_ACCESS_AUD: '5678f662f54b8836c33bb3276afa2bb511a3318bddd07f3c6a20168e8d770f47',
    SANDBOX_ADMIN_EMAILS: 'sanchai20@163.com,danuberiverferryman@gmail.com',
    CF_ACCESS_SERVICE_CLIENT_ID: 'e2350845aa3d1348abe35190623e23a1.access',
  };

  const validJwt = await signJwt({ iss: 'https://proud-meadow-e01c.cloudflareaccess.com', aud: ['5678f662f54b8836c33bb3276afa2bb511a3318bddd07f3c6a20168e8d770f47'], exp: nowSec + 300, iat: nowSec, email: 'sanchai20@163.com' });
  const okAccess = await verifyCfAccessJwt(new Request('https://admin-sandbox.hearthcade.com/login', { headers: { 'cf-access-jwt-assertion': validJwt } }), accessEnv, { fetchImpl: jwksFetch, nowSec });
  assert.equal(okAccess.ok, true, `valid RS256 Access JWT (admin email) should verify: ${JSON.stringify(okAccess)}`);
  assert.equal(okAccess.email, 'sanchai20@163.com');

  const validSvcJwt = await signJwt({ iss: 'https://proud-meadow-e01c.cloudflareaccess.com', aud: ['5678f662f54b8836c33bb3276afa2bb511a3318bddd07f3c6a20168e8d770f47'], exp: nowSec + 300, iat: nowSec, common_name: 'e2350845aa3d1348abe35190623e23a1.access' });
  const okSvcAccess = await verifyCfAccessJwt(new Request('https://sandbox.hearthcade.com/', { headers: { 'cf-access-jwt-assertion': validSvcJwt } }), accessEnv, { fetchImpl: jwksFetch, nowSec });
  assert.equal(okSvcAccess.ok, true, `valid RS256 Service Token Access JWT (common_name) should verify: ${JSON.stringify(okSvcAccess)}`);
  assert.equal(okSvcAccess.commonName, 'e2350845aa3d1348abe35190623e23a1.access');

  // Negative Access JWT checks: expired, bad aud, bad iss, tampered sig, non-allowlisted email, non-allowlisted service token
  const expiredJwt = await signJwt({ iss: 'https://proud-meadow-e01c.cloudflareaccess.com', aud: ['5678f662f54b8836c33bb3276afa2bb511a3318bddd07f3c6a20168e8d770f47'], exp: nowSec - 10, iat: nowSec - 300, email: 'sanchai20@163.com' });
  assert.equal((await verifyCfAccessJwt(new Request('https://sandbox.hearthcade.com/', { headers: { 'cf-access-jwt-assertion': expiredJwt } }), accessEnv, { fetchImpl: jwksFetch, nowSec })).ok, false);

  const badAudJwt = await signJwt({ iss: 'https://proud-meadow-e01c.cloudflareaccess.com', aud: ['aud-other'], exp: nowSec + 300, iat: nowSec, email: 'sanchai20@163.com' });
  assert.equal((await verifyCfAccessJwt(new Request('https://sandbox.hearthcade.com/', { headers: { 'cf-access-jwt-assertion': badAudJwt } }), accessEnv, { fetchImpl: jwksFetch, nowSec })).ok, false);

  const badIssJwt = await signJwt({ iss: 'https://evil.cloudflareaccess.com', aud: ['5678f662f54b8836c33bb3276afa2bb511a3318bddd07f3c6a20168e8d770f47'], exp: nowSec + 300, iat: nowSec, email: 'sanchai20@163.com' });
  assert.equal((await verifyCfAccessJwt(new Request('https://sandbox.hearthcade.com/', { headers: { 'cf-access-jwt-assertion': badIssJwt } }), accessEnv, { fetchImpl: jwksFetch, nowSec })).ok, false);

  const badEmailJwt = await signJwt({ iss: 'https://proud-meadow-e01c.cloudflareaccess.com', aud: ['5678f662f54b8836c33bb3276afa2bb511a3318bddd07f3c6a20168e8d770f47'], exp: nowSec + 300, iat: nowSec, email: 'stranger@example.com' });
  assert.equal((await verifyCfAccessJwt(new Request('https://sandbox.hearthcade.com/', { headers: { 'cf-access-jwt-assertion': badEmailJwt } }), accessEnv, { fetchImpl: jwksFetch, nowSec })).ok, false);

  const badSvcJwt = await signJwt({ iss: 'https://proud-meadow-e01c.cloudflareaccess.com', aud: ['5678f662f54b8836c33bb3276afa2bb511a3318bddd07f3c6a20168e8d770f47'], exp: nowSec + 300, iat: nowSec, common_name: '00000000000000000000000000000000.access' });
  assert.equal((await verifyCfAccessJwt(new Request('https://sandbox.hearthcade.com/', { headers: { 'cf-access-jwt-assertion': badSvcJwt } }), accessEnv, { fetchImpl: jwksFetch, nowSec })).ok, false);

  const tamperedJwt = validJwt.slice(0, -4) + 'AAAA';
  assert.equal((await verifyCfAccessJwt(new Request('https://sandbox.hearthcade.com/', { headers: { 'cf-access-jwt-assertion': tamperedJwt } }), accessEnv, { fetchImpl: jwksFetch, nowSec })).ok, false);

  // 6) Regression: immutable ASSETS.fetch headers on admin-sandbox.hearthcade.com/assets/* must not throw 500
  const immutableAssetsEnv = makeSandboxEnv({
    ASSETS: {
      fetch: async () => {
        const res = new Response('console.log("admin-asset");', {
          status: 200,
          headers: { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'public, max-age=31536000, immutable' },
        });
        Object.defineProperty(res.headers, 'set', {
          value() { throw new TypeError("Can't modify immutable headers"); },
        });
        return res;
      },
    },
  });
  const adminAssetRes = await worker.fetch(
    new Request('https://admin-sandbox.hearthcade.com/assets/admin-test.js', { headers: { 'x-sandbox-control-token': SBX_CONTROL_TOKEN } }),
    immutableAssetsEnv,
    CTX,
  );
  assert.equal(adminAssetRes.status, 200, 'admin-sandbox /assets/* with immutable ASSETS.fetch headers must return 200');
  assert.equal(adminAssetRes.headers.get('x-frame-options'), 'DENY');
  assert.equal(adminAssetRes.headers.get('x-robots-tag'), 'noindex, nofollow');
});

// ---- 7. Cloudflare Access JWT Replaces App Login Inside Sandbox Worker ----------------------------------------------
test('Sandbox Cloudflare Access SSO auto-logins verified human admin email across Play/Creator/Admin, passes MFA/fresh, respects cookie precedence, and ignores Service Tokens', async () => {
  globalThis.__HC_STAGE__ = 'sandbox';
  resetCfAccessJwksCache();
  const env = makeSandboxEnv();

  const kp = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const pubJwk = { ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid: 'cf-sso-key-1', use: 'sig', alg: 'RS256' };
  const b64u = (buf) => Buffer.from(buf).toString('base64url');
  const signJwt = async (payload, hdr = { alg: 'RS256', kid: 'cf-sso-key-1', typ: 'JWT' }) => {
    const h = b64u(JSON.stringify(hdr));
    const p = b64u(JSON.stringify(payload));
    const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', kp.privateKey, new TextEncoder().encode(`${h}.${p}`)));
    return `${h}.${p}.${b64u(sig)}`;
  };

  const nowSec = Math.floor(Date.now() / 1000);
  const accessEnv = {
    ...env,
    CF_ACCESS_TEAM_DOMAIN: 'proud-meadow-e01c.cloudflareaccess.com',
    CF_ACCESS_AUD: '5678f662f54b8836c33bb3276afa2bb511a3318bddd07f3c6a20168e8d770f47',
    SANDBOX_ADMIN_EMAILS: 'sanchai20@163.com,danuberiverferryman@gmail.com',
    CF_ACCESS_SERVICE_CLIENT_ID: 'e2350845aa3d1348abe35190623e23a1.access',
  };

  const humanJwt = await signJwt({
    iss: 'https://proud-meadow-e01c.cloudflareaccess.com',
    aud: ['5678f662f54b8836c33bb3276afa2bb511a3318bddd07f3c6a20168e8d770f47'],
    exp: nowSec + 600,
    iat: nowSec,
    email: 'sanchai20@163.com',
  });
  const serviceJwt = await signJwt({
    iss: 'https://proud-meadow-e01c.cloudflareaccess.com',
    aud: ['5678f662f54b8836c33bb3276afa2bb511a3318bddd07f3c6a20168e8d770f47'],
    exp: nowSec + 600,
    iat: nowSec,
    common_name: 'e2350845aa3d1348abe35190623e23a1.access',
  });
  const mixedBadEmailSvcJwt = await signJwt({
    iss: 'https://proud-meadow-e01c.cloudflareaccess.com',
    aud: ['5678f662f54b8836c33bb3276afa2bb511a3318bddd07f3c6a20168e8d770f47'],
    exp: nowSec + 600,
    iat: nowSec,
    common_name: 'e2350845aa3d1348abe35190623e23a1.access',
    email: 'stranger@example.com',
  });

  const origFetch = globalThis.fetch;
  const origVerify = crypto.subtle.verify.bind(crypto.subtle);
  let verifyCalls = 0;
  try {
    globalThis.fetch = async (url, init) => {
      if (String(url) === 'https://proud-meadow-e01c.cloudflareaccess.com/cdn-cgi/access/certs') {
        // Include `"ext": true` to verify `verifyCfAccessJwt` strips `ext` before `importKey(..., false, ['verify'])`
        return new Response(JSON.stringify({ keys: [{ ...pubJwk, ext: true }] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return origFetch(url, init);
    };
    crypto.subtle.verify = async (...args) => {
      verifyCalls++;
      return origVerify(...args);
    };

    const expectedId = 'u_sbx_access_' + (await sha256('sbx-access:sanchai20@163.com')).slice(0, 14);

    // 1) Verified human allowlisted CF Access JWT (NO cookie) -> GET /api/me returns 200 signed-in admin across Play, Creator, and Admin
    for (const [label, origin] of [
      ['play', 'https://sandbox.hearthcade.com'],
      ['creator', 'https://creator-sandbox.hearthcade.com'],
      ['admin', 'https://admin-sandbox.hearthcade.com'],
    ]) {
      verifyCalls = 0;
      const res = await worker.fetch(new Request(`${origin}/api/me`, {
        headers: { 'cf-access-jwt-assertion': humanJwt },
      }), accessEnv, CTX);
      assert.equal(res.status, 200, `${label} /api/me status`);
      const body = await res.json();
      assert.ok(body.user, `${label} /api/me must return signed-in user`);
      assert.equal(body.user.id, expectedId, `${label} deterministic u_sbx_access_* id`);
      assert.equal(body.user.email, 'sanchai20@163.com');
      assert.equal(body.user.name, 'sanchai20');
      assert.equal(body.user.role, 'admin');
      assert.equal(body.user.creator, true);
      assert.equal(body.user.license?.plan, 'lifetime');
      assert.equal(body.user.two_factor, true);
      assert.equal(verifyCalls, 1, `${label} per-request memoization must verify RS256 exactly once (got ${verifyCalls})`);
    }
    // Idempotent lazy upsert created exactly 1 admin row in D1
    assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM users WHERE LOWER(email) = 'sanchai20@163.com'").get().n, 1);

    // Also works via browser `CF_Authorization` cookie (no Cf-Access-Jwt-Assertion header)
    const viaCookieRes = await worker.fetch(new Request('https://admin-sandbox.hearthcade.com/api/me', {
      headers: { cookie: `CF_Authorization=${humanJwt}` },
    }), accessEnv, CTX);
    assert.equal(viaCookieRes.status, 200);
    assert.equal((await viaCookieRes.json()).user?.id, expectedId);

    // 2) Admin-only read route + sensitive admin mutation (requireAdmin + admin_strong_auth + requireMfa) pass cleanly with 1 RS256 verify
    verifyCalls = 0;
    const overviewRes = await worker.fetch(new Request('https://admin-sandbox.hearthcade.com/api/admin/overview', {
      headers: { 'cf-access-jwt-assertion': humanJwt },
    }), accessEnv, CTX);
    assert.equal(overviewRes.status, 200, `admin overview failed: ${overviewRes.status}`);
    assert.equal(verifyCalls, 1, 'admin overview verifies RS256 once across gate + auth + admin_strong_auth');

    verifyCalls = 0;
    const sensitivePut = await worker.fetch(new Request('https://admin-sandbox.hearthcade.com/api/admin/settings', {
      method: 'PUT',
      headers: {
        origin: 'https://admin-sandbox.hearthcade.com',
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        'cf-access-jwt-assertion': humanJwt,
      },
      body: JSON.stringify({ min_paid_price_cents: 99 }),
    }), accessEnv, CTX);
    assert.equal(sensitivePut.status, 200, `sensitive PUT /api/admin/settings must pass requireMfa (got ${sensitivePut.status}): ${await sensitivePut.clone().text()}`);
    assert.equal(verifyCalls, 1, 'sensitive admin PUT verifies RS256 once across gate + auth + requireMfa');

    // 3) Play/Creator requireMfa (`PUT /api/account/step-up`), requireConfirmed (`POST /api/norulo/session`), and `/api/account` confirmed_until pass cleanly
    const stepUpRes = await worker.fetch(new Request('https://sandbox.hearthcade.com/api/account/step-up', {
      method: 'PUT',
      headers: {
        origin: 'https://sandbox.hearthcade.com',
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        'cf-access-jwt-assertion': humanJwt,
      },
      body: JSON.stringify({ method: 'email' }),
    }), accessEnv, CTX);
    assert.equal(stepUpRes.status, 200, `PUT /api/account/step-up must pass requireMfa (got ${stepUpRes.status})`);

    const acctRes = await worker.fetch(new Request('https://sandbox.hearthcade.com/api/account', {
      headers: { 'cf-access-jwt-assertion': humanJwt },
    }), accessEnv, CTX);
    assert.equal(acctRes.status, 200);
    const acctBody = await acctRes.json();
    assert.ok(acctBody.confirmed_until > Date.now(), 'Access SSO /api/account reports fresh confirmed_until');

    const benchRes = await worker.fetch(new Request('https://creator-sandbox.hearthcade.com/api/norulo/session', {
      method: 'POST',
      headers: {
        origin: 'https://creator-sandbox.hearthcade.com',
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        'cf-access-jwt-assertion': humanJwt,
      },
      body: '{}',
    }), accessEnv, CTX);
    assert.equal(benchRes.status, 200, `POST /api/norulo/session must pass requireConfirmed without sessions row (got ${benchRes.status})`);

    // 4) GET /login redirects authenticated Access SSO admin away from login (Play -> /, Creator -> /console, Admin -> /, honors ?next=, respects ?as= opt-out)
    for (const [url, expectedLoc] of [
      ['https://sandbox.hearthcade.com/login', '/'],
      ['https://creator-sandbox.hearthcade.com/login', '/console'],
      ['https://admin-sandbox.hearthcade.com/login', '/'],
      ['https://admin-sandbox.hearthcade.com/login?next=/games', '/games'],
    ]) {
      const lr = await worker.fetch(new Request(url, { headers: { 'cf-access-jwt-assertion': humanJwt } }), accessEnv, CTX);
      assert.equal(lr.status, 302, `${url} should redirect authenticated Access SSO admin`);
      assert.equal(lr.headers.get('location'), expectedLoc, `${url} redirect target`);
    }
    const asOverrideRes = await worker.fetch(new Request('https://sandbox.hearthcade.com/login?as=tester', {
      headers: { 'cf-access-jwt-assertion': humanJwt },
    }), accessEnv, CTX);
    assert.equal(asOverrideRes.status, 200, 'GET /login?as=... keeps login page without redirect');

    // 5) CRITICAL: Verified Service Token CF Access JWT (common_name only, NO email), NO cookie -> user = null everywhere!
    for (const origin of ['https://sandbox.hearthcade.com', 'https://creator-sandbox.hearthcade.com', 'https://admin-sandbox.hearthcade.com']) {
      const svcMe = await worker.fetch(new Request(`${origin}/api/me`, {
        headers: { 'cf-access-jwt-assertion': serviceJwt },
      }), accessEnv, CTX);
      assert.equal(svcMe.status, 200, `${origin} Service Token /api/me status`);
      assert.equal((await svcMe.json()).user, null, `${origin} Service Token must remain unauthenticated (user: null)`);
    }
    const svcAdmin = await worker.fetch(new Request('https://admin-sandbox.hearthcade.com/api/admin/overview', {
      headers: { 'cf-access-jwt-assertion': serviceJwt },
    }), accessEnv, CTX);
    assert.equal(svcAdmin.status, 401, 'Service Token without admin cookie must get 401 on /api/admin/overview');
    const svcLogin = await worker.fetch(new Request('https://admin-sandbox.hearthcade.com/login', {
      headers: { 'cf-access-jwt-assertion': serviceJwt },
    }), accessEnv, CTX);
    assert.equal(svcLogin.status, 200, 'Service Token GET /login serves HTML (no SSO redirect)');

    // Service Token JWT carrying a non-allowlisted email claim STILL stays unauthenticated (never auto-logins non-allowlisted email)
    const mixedMe = await worker.fetch(new Request('https://sandbox.hearthcade.com/api/me', {
      headers: { 'cf-access-jwt-assertion': mixedBadEmailSvcJwt },
    }), accessEnv, CTX);
    assert.equal(mixedMe.status, 200);
    assert.equal((await mixedMe.json()).user, null, 'non-allowlisted email paired with service token must not auto-login');

    // 6) Precedence 1: Verified human CF Access JWT + explicit synthetic __Host-gcp_session cookie -> cookie user wins AND does NOT inherit Access SSO MFA!
    const t = Date.now();
    const synthTok = 'sbx_synth_precedence_token_0123456789';
    env.DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_synth_1', 'sbx-synth@example.com', 'Synth', '', 'user', 'active', ?)").run(t);
    env.DB.sql.prepare("INSERT INTO sessions (id, user_id, created_at, expires_at, confirmed_at, site) VALUES (?, 'u_synth_1', ?, ?, ?, 'app')").run(await sha256(synthTok), t, t + 3600_000, t);

    const precRes = await worker.fetch(new Request('https://sandbox.hearthcade.com/api/me', {
      headers: {
        'cf-access-jwt-assertion': humanJwt,
        cookie: `__Host-gcp_session=${synthTok}`,
      },
    }), accessEnv, CTX);
    assert.equal(precRes.status, 200);
    const precBody = await precRes.json();
    assert.equal(precBody.user?.id, 'u_synth_1', 'explicit synthetic __Host-gcp_session cookie MUST take precedence over CF Access JWT');
    assert.equal(precBody.user?.role, 'user');

    // Confirm cookie user (with no 2FA) does NOT inherit MFA bypass from the co-present CF Access JWT!
    const noBleedMfa = await worker.fetch(new Request('https://sandbox.hearthcade.com/api/account/step-up', {
      method: 'PUT',
      headers: {
        origin: 'https://sandbox.hearthcade.com',
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        'cf-access-jwt-assertion': humanJwt,
        cookie: `__Host-gcp_session=${synthTok}`,
      },
      body: JSON.stringify({ method: 'email' }),
    }), accessEnv, CTX);
    assert.equal(noBleedMfa.status, 403, 'cookie-authenticated user must NOT inherit Access SSO MFA bypass');
    assert.equal((await noBleedMfa.json()).code, 'mfa_setup_required');

    // 7) Spoofed cf-access-authenticated-user-email without valid RS256 JWT -> rejected 403 at gate (and user: null even with control token)
    const spoofGate = await worker.fetch(new Request('https://admin-sandbox.hearthcade.com/api/me', {
      headers: { 'cf-access-authenticated-user-email': 'sanchai20@163.com' },
    }), accessEnv, CTX);
    assert.equal(spoofGate.status, 403, 'spoofed cf-access-authenticated-user-email without valid RS256 JWT must be rejected 403');
    assert.equal((await spoofGate.json()).code, 'sandbox_admin_only');

    const spoofWithCtrl = await worker.fetch(new Request('https://sandbox.hearthcade.com/api/me', {
      headers: {
        'x-sandbox-control-token': SBX_CONTROL_TOKEN,
        'cf-access-authenticated-user-email': 'sanchai20@163.com',
      },
    }), accessEnv, CTX);
    assert.equal(spoofWithCtrl.status, 200);
    assert.equal((await spoofWithCtrl.json()).user, null, 'spoofed email header without valid RS256 JWT must NEVER sign in');

    // 8) /__sandbox/state & sandbox:reset exclude u_sbx_access_% so manual admin visits do not break automated zero-residue checks
    const auth = { authorization: `Bearer ${SBX_CONTROL_TOKEN}` };
    const preReset = await (await worker.fetch(new Request('https://sandbox.hearthcade.com/__sandbox/state', { headers: auth }), accessEnv, CTX)).json();
    assert.equal(preReset.users, 1, 'only synthetic user u_synth_1 counted, not u_sbx_access_*');
    const resetOut = await (await worker.fetch(new Request('https://sandbox.hearthcade.com/__sandbox/state', { method: 'DELETE', headers: auth }), accessEnv, CTX)).json();
    assert.equal(resetOut.deleted_users, 1, 'default sandbox:reset purges synthetic user only');
    const postReset = await (await worker.fetch(new Request('https://sandbox.hearthcade.com/__sandbox/state', { headers: auth }), accessEnv, CTX)).json();
    assert.equal(postReset.users, 0, 'post-reset synthetic residue is 0 while u_sbx_access_* stays intact');
    assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM users WHERE id = ?').get(expectedId).n, 1, 'u_sbx_access_* preserved across default sandbox:reset');
  } finally {
    globalThis.fetch = origFetch;
    crypto.subtle.verify = origVerify;
  }
});

// ---- 8. Cost-Controlled Opt-In Real Workers AI via `hearthcade-sandbox` AI Gateway ----------------------------------
test('Cost-controlled Sandbox AI: default $0.00 mock, opt-in strict gateway routing (0 direct fallback), daily cap, cron hard-block, fault precedence, and toggles', async () => {
  globalThis.__HC_STAGE__ = 'sandbox';
  const auth = { authorization: `Bearer ${SBX_CONTROL_TOKEN}` };
  const realCalls = [];
  let aiBehavior = async (model, input, opts) => {
    realCalls.push({ model, input, opts });
    return {
      choices: [{ message: { role: 'assistant', content: 'Real gateway hello.' } }],
      usage: { prompt_tokens: 100, completion_tokens: 20 },
    };
  };
  const env = makeSandboxEnv({
    AI: { run: (model, input, opts) => aiBehavior(model, input, opts) },
    AI_GATEWAY_ID: 'hearthcade-sandbox',
  });

  // 1) Default (sandbox_real_ai_enabled absent or 'false') NEVER invokes env.AI.run
  const defOut = await aiWrite(env, 'implementation_summary', 'Be brief.', 'Hello');
  assert.ok(defOut?.text);
  assert.equal(realCalls.length, 0, 'default mode must invoke 0 real env.AI.run calls');
  const defRow = env.DB.sql.prepare('SELECT provider, cost_micro FROM ai_calls ORDER BY id DESC LIMIT 1').get();
  assert.equal(defRow.provider, 'sandbox-mock');
  assert.equal(defRow.cost_micro, 0);

  // POST /t/ai in default mode uses sandbox-mock and reports gateway=null
  const tAiDefault = await (await worker.fetch(new Request('https://sandbox.hearthcade.com/t/ai', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-paytest-key': SBX_PAYTEST_KEY },
    body: JSON.stringify({ text: 'Default probe' }),
  }), env, CTX)).json();
  assert.equal(tAiDefault.gateway, null);
  assert.equal(tAiDefault.mode, 'sandbox-mock');
  assert.equal(realCalls.length, 0);

  // 2) Control plane toggle: POST /__sandbox/real-ai validates inputs and flips opt-in ON cleanly
  const badToggle1 = await worker.fetch(new Request('https://sandbox.hearthcade.com/__sandbox/real-ai', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ daily_limit: 201 }),
  }), env, CTX);
  assert.equal(badToggle1.status, 400, 'daily_limit > 200 rejected');

  const badToggle2 = await worker.fetch(new Request('https://sandbox.hearthcade.com/__sandbox/real-ai', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: 'maybe' }),
  }), env, CTX);
  assert.equal(badToggle2.status, 400, 'non-boolean enabled rejected');

  const enableRes = await worker.fetch(new Request('https://sandbox.hearthcade.com/__sandbox/real-ai', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true, daily_limit: 3 }),
  }), env, CTX);
  assert.equal(enableRes.status, 200);
  const enableJson = await enableRes.json();
  assert.equal(enableJson.sandbox_real_ai_enabled, true);
  assert.equal(enableJson.sandbox_real_ai_daily_limit, 3);
  assert.equal(enableJson.sandbox_real_ai_used_today, 0);

  // 3) Precedence 1: Explicit ai:* fault STILL intercepts first even when sandbox_real_ai_enabled === true!
  const faultedOut = await runWithSandboxContext(
    parseSandboxRequestContext(new Request('https://sandbox.hearthcade.com/', {
      headers: { 'x-sandbox-token': SBX_CONTROL_TOKEN, 'x-sandbox-fault': 'ai:ok_mock' },
    }), env),
    () => runAi(env, '@cf/google/gemma-4-26b-a4b-it', { messages: [{ role: 'user', content: 'hi' }] }),
  );
  assert.equal(faultedOut.sandbox_mock, true);
  assert.equal(realCalls.length, 0, 'explicit ai:ok_mock fault must intercept before real AI');

  // 4) Precedence 2: Background crons STILL skip real AI EVEN WHEN sandbox_real_ai_enabled === true!
  const nowMs = Date.now();
  env.DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_cron_1', 'cron@example.com', 'Cron', '', 'user', 'active', ?)").run(nowMs);
  env.DB.sql.prepare("INSERT INTO support_tickets (id, user_id, site, source, topic, subject, status, lang, last_from, created_at, updated_at) VALUES ('st_cron_1', 'u_cron_1', 'play', 'form', 'other', 'Need help', 'open', 'en', 'user', ?, ?)").run(nowMs, nowMs);
  env.DB.sql.prepare("INSERT INTO support_messages (id, ticket_id, author, user_id, body, created_at) VALUES ('sm_cron_1', 'st_cron_1', 'user', 'u_cron_1', 'Please assist me with my account.', ?)").run(nowMs);
  await dispatchScheduledCron(CRON_MINUTE, env);
  await dispatchScheduledCron(CRON_AI, env);
  // Direct runAi() inside cron context also stays mocked with 0 calls to env.AI.run
  const cronDirectOut = await runInSandboxCronContext(() => runAi(env, '@cf/google/gemma-4-26b-a4b-it', { messages: [{ role: 'user', content: 'cron' }] }));
  assert.equal(cronDirectOut.sandbox_mock, true, 'cron context hard-blocks real AI');
  // Assistant scheduled cron also makes 0 real AI calls
  const assistantScheduledWaits = [];
  await assistantWorker.scheduled({ cron: '23 * * * *', scheduledTime: nowMs }, {
    DB: env.DB,
    FILES: env.FILES,
    PLAY_ORIGIN: 'https://sandbox.hearthcade.com',
    CREATOR_ORIGIN: 'https://creator-sandbox.hearthcade.com',
    AI: env.AI,
    AI_GATEWAY_ID: 'hearthcade-sandbox',
    PLATFORM: { fetch: async () => new Response('{}') },
  }, { waitUntil: (p) => assistantScheduledWaits.push(p), passThroughOnException() {} });
  await Promise.allSettled(assistantScheduledWaits);
  assert.equal(realCalls.length, 0, 'background crons must NEVER invoke real env.AI.run even when sandbox_real_ai_enabled=true');

  // 5) Precedence 4a: Missing env.AI or non--sandbox AI_GATEWAY_ID fails closed with 0 env.AI.run calls
  await assert.rejects(
    () => runAi({ ...env, AI_GATEWAY_ID: 'hearthcade' }, '@cf/google/gemma-4-26b-a4b-it', { messages: [] }),
    (e) => e.code === 'sandbox_real_ai_misconfigured',
  );
  await assert.rejects(
    () => runAi({ ...env, AI_GATEWAY_ID: '' }, '@cf/google/gemma-4-26b-a4b-it', { messages: [] }),
    (e) => e.code === 'sandbox_real_ai_misconfigured',
  );
  assert.equal(realCalls.length, 0);

  // 6) Precedence 4c: Opt-in real AI routes strictly with { gateway: { id: 'hearthcade-sandbox' } } and logs provider='workers-ai' + real cost_micro
  const tAiReal = await (await worker.fetch(new Request('https://sandbox.hearthcade.com/t/ai', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-paytest-key': SBX_PAYTEST_KEY },
    body: JSON.stringify({ text: 'Real probe 1', models: ['@cf/google/gemma-4-26b-a4b-it'] }),
  }), env, CTX)).json();
  assert.equal(tAiReal.gateway, 'hearthcade-sandbox');
  assert.equal(tAiReal.mode, 'workers-ai');
  assert.equal(tAiReal.result.text, 'Real gateway hello.');
  assert.equal(realCalls.length, 1);
  assert.equal(realCalls[0].opts?.gateway?.id, 'hearthcade-sandbox');
  assert.equal(realCalls[0].opts?.gateway?.skipCache, undefined, 'sandbox lets hearthcade-sandbox 300s cache deduplicate probes');
  const realRow = env.DB.sql.prepare("SELECT provider, cost_micro FROM ai_calls WHERE provider = 'workers-ai' ORDER BY id DESC LIMIT 1").get();
  assert.equal(realRow.provider, 'workers-ai');
  assert.ok(realRow.cost_micro > 0, `real AI call must log real cost_micro > 0, got ${realRow.cost_micro}`);

  // 7) ZERO direct un-gatewayed fallback in Sandbox on gateway error (even 2001 / "Please configure AI Gateway" or 429)!
  aiBehavior = async (model, input, opts) => {
    realCalls.push({ model, input, opts });
    throw new Error('AiError 2001: Please configure AI Gateway in the Cloudflare dashboard');
  };
  await assert.rejects(
    () => runAi(env, '@cf/google/gemma-4-26b-a4b-it', { messages: [] }),
    /Please configure AI Gateway/,
  );
  assert.equal(realCalls.length, 2, 'gateway error in sandbox must NEVER fall back to a second un-gatewayed env.AI.run call');
  assert.equal(realCalls[1].opts?.gateway?.id, 'hearthcade-sandbox');

  // 8) Assistant Worker opt-in real AI (call #3 of 3): routes strictly via hearthcade-sandbox & logs provider='workers-ai'
  aiBehavior = async (model, input, opts) => {
    realCalls.push({ model, input, opts });
    return {
      choices: [{ message: { role: 'assistant', content: 'Assistant real gateway answer.' } }],
      usage: { prompt_tokens: 150, completion_tokens: 30 },
    };
  };
  await putSettings(env, { player_assistant_enabled: true, player_assistant_daily_messages: 10 });
  const aTok = 'sbx_real_ai_assistant_tok';
  env.DB.sql.prepare("INSERT INTO sessions (id, user_id, created_at, expires_at, confirmed_at, site) VALUES (?, 'u_cron_1', ?, ?, ?, 'app')").run(await sha256(aTok), nowMs, nowMs + 60_000, nowMs);
  const assistantPending = [];
  const assistantCtx = { waitUntil: (p) => assistantPending.push(p), passThroughOnException() {} };
  const assistantEnv = {
    DB: env.DB,
    FILES: env.FILES,
    PLAY_ORIGIN: 'https://sandbox.hearthcade.com',
    CREATOR_ORIGIN: 'https://creator-sandbox.hearthcade.com',
    ASSISTANT_THINKING: 'off',
    ASSISTANT_MODEL: '@cf/google/gemma-4-26b-a4b-it',
    AI: env.AI,
    AI_GATEWAY_ID: 'hearthcade-sandbox',
    PLATFORM: { fetch: (r) => worker.fetch(r, env, CTX) },
  };
  const wiredEnv = { ...env, ASSISTANT: { fetch: (r) => assistantWorker.fetch(r, assistantEnv, assistantCtx) } };
  const sessRes = await worker.fetch(new Request('https://sandbox.hearthcade.com/api/assistant/sessions', {
    method: 'POST',
    headers: { origin: 'https://sandbox.hearthcade.com', cookie: `__Host-gcp_session=${aTok}`, 'x-sandbox-token': SBX_CONTROL_TOKEN },
  }), wiredEnv, CTX);
  const { session: aSess } = await sessRes.json();
  const msgRes = await worker.fetch(new Request(`https://sandbox.hearthcade.com/api/assistant/sessions/${aSess.id}/messages`, {
    method: 'POST',
    headers: { origin: 'https://sandbox.hearthcade.com', 'content-type': 'application/json', cookie: `__Host-gcp_session=${aTok}`, 'x-sandbox-token': SBX_CONTROL_TOKEN },
    body: JSON.stringify({ text: 'Hello real assistant' }),
  }), wiredEnv, CTX);
  assert.equal(msgRes.status, 200);
  const msgSse = await msgRes.text();
  await Promise.allSettled(assistantPending.splice(0));
  assert.match(msgSse, /Assistant real gateway answer/);
  assert.equal(realCalls.length, 3);
  assert.equal(realCalls[2].opts?.gateway?.id, 'hearthcade-sandbox');
  const assistRow = env.DB.sql.prepare("SELECT provider, cost_micro FROM ai_calls WHERE task = 'creator_assistant' ORDER BY id DESC LIMIT 1").get();
  assert.equal(assistRow.provider, 'workers-ai');
  assert.ok(assistRow.cost_micro > 0);

  // 9) Hard daily cap reached (3/3): call #4 is REFUSED with sandbox_real_ai_cap_reached WITHOUT calling env.AI.run!
  await assert.rejects(
    () => runAi(env, '@cf/google/gemma-4-26b-a4b-it', { messages: [] }),
    (e) => e.code === 'sandbox_real_ai_cap_reached',
  );
  assert.equal(realCalls.length, 3, 'call past daily cap must invoke 0 additional env.AI.run calls');

  // Assistant Worker also stops cleanly at daily cap with 0 additional env.AI.run calls
  const capMsgRes = await worker.fetch(new Request(`https://sandbox.hearthcade.com/api/assistant/sessions/${aSess.id}/messages`, {
    method: 'POST',
    headers: { origin: 'https://sandbox.hearthcade.com', 'content-type': 'application/json', cookie: `__Host-gcp_session=${aTok}`, 'x-sandbox-token': SBX_CONTROL_TOKEN },
    body: JSON.stringify({ text: 'Over daily cap' }),
  }), wiredEnv, CTX);
  const capMsgSse = await capMsgRes.text();
  await Promise.allSettled(assistantPending.splice(0));
  assert.match(capMsgSse, /event: error/);
  assert.equal(realCalls.length, 3, 'assistant past daily cap must invoke 0 additional env.AI.run calls');

  // Health endpoint reflects exact usage & settings
  const healthAfter = await (await worker.fetch(new Request('https://sandbox.hearthcade.com/__sandbox/health', { headers: auth }), env, CTX)).json();
  assert.equal(healthAfter.ai_bound, true);
  assert.equal(healthAfter.ai_gateway_id, 'hearthcade-sandbox');
  assert.equal(healthAfter.sandbox_real_ai_enabled, true);
  assert.equal(healthAfter.sandbox_real_ai_daily_limit, 3);
  assert.equal(healthAfter.sandbox_real_ai_used_today, 3);

  // 10) Pre-existing ai_calls rows from today count against daily cap, while yesterday's rows do not
  const freshEnv = makeSandboxEnv({
    AI: { run: async () => { throw new Error('must not be called when ai_calls already at limit'); } },
    AI_GATEWAY_ID: 'hearthcade-sandbox',
  });
  const dayStart = utcDayStartMs();
  freshEnv.DB.sql.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('sandbox_real_ai_enabled', 'true', ?), ('sandbox_real_ai_daily_limit', '2', ?)").run(nowMs, nowMs);
  // 2 rows from yesterday do NOT block; 2 rows from today DO block
  freshEnv.DB.sql.prepare("INSERT INTO ai_calls (at, task, model, provider, attempt, ok, ms, tokens_in, tokens_out, cost_micro) VALUES (?, 't', '@cf/x', 'workers-ai', 0, 1, 10, 10, 10, 1), (?, 't', '@cf/x', 'workers-ai', 0, 1, 10, 10, 10, 1)").run(dayStart - 60_000, dayStart - 30_000);
  let freshCount = 0;
  const freshOkEnv = { ...freshEnv, AI: { run: async (_m, _i, opts) => { freshCount++; assert.equal(opts?.gateway?.id, 'hearthcade-sandbox'); return { choices: [{ message: { content: 'ok' } }] }; } } };
  await runAi(freshOkEnv, '@cf/google/gemma-4-26b-a4b-it', { messages: [] });
  assert.equal(freshCount, 1, 'yesterday rows do not count against today cap');
  freshEnv.DB.sql.prepare("INSERT INTO ai_calls (at, task, model, provider, attempt, ok, ms, tokens_in, tokens_out, cost_micro) VALUES (?, 't', '@cf/x', 'workers-ai', 0, 1, 10, 10, 10, 1), (?, 't', '@cf/x', 'workers-ai', 0, 1, 10, 10, 10, 1)").run(dayStart + 1000, dayStart + 2000);
  await assert.rejects(() => runAi(freshEnv, '@cf/google/gemma-4-26b-a4b-it', { messages: [] }), (e) => e.code === 'sandbox_real_ai_cap_reached');

  // 11) Admin settings endpoint (`GET/PUT /api/admin/settings`) toggles sandbox_real_ai_enabled back OFF cleanly
  const adminTok = 'sbx_admin_settings_toggle_tok';
  env.DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, totp_enabled_at, created_at) VALUES ('u_adm_ai', 'admai@example.com', 'AdminAI', '', 'admin', 'active', ?, ?)").run(nowMs, nowMs);
  env.DB.sql.prepare("INSERT INTO sessions (id, user_id, created_at, expires_at, mfa_at, site) VALUES (?, 'u_adm_ai', ?, ?, ?, 'admin')").run(await sha256(adminTok), nowMs, nowMs + 600_000, nowMs);
  const getAdminSettings = await worker.fetch(new Request('https://admin-sandbox.hearthcade.com/api/admin/settings', {
    headers: { cookie: `__Host-gcp_admin=${adminTok}` },
  }), env, CTX);
  assert.equal(getAdminSettings.status, 200);
  const adminSettingsJson = await getAdminSettings.json();
  assert.equal(adminSettingsJson.values.sandbox_real_ai_enabled, true);
  assert.equal(adminSettingsJson.values.sandbox_real_ai_daily_limit, 3);
  assert.ok(adminSettingsJson.defs.sandbox_real_ai_enabled);

  const putAdminOff = await worker.fetch(new Request('https://admin-sandbox.hearthcade.com/api/admin/settings', {
    method: 'PUT',
    headers: {
      origin: 'https://admin-sandbox.hearthcade.com',
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json',
      cookie: `__Host-gcp_admin=${adminTok}`,
    },
    body: JSON.stringify({ sandbox_real_ai_enabled: false, sandbox_real_ai_daily_limit: 25 }),
  }), env, CTX);
  assert.equal(putAdminOff.status, 200);
  const putOffJson = await putAdminOff.json();
  assert.equal(putOffJson.values.sandbox_real_ai_enabled, false);
  assert.equal(putOffJson.values.sandbox_real_ai_daily_limit, 25);

  // Immediately back to $0.00 mock after turning off!
  const backMock = await runAi(env, '@cf/google/gemma-4-26b-a4b-it', { messages: [] });
  assert.equal(backMock.sandbox_mock, true);
  assert.equal(realCalls.length, 3);

  // 12) Regression (verifier findings):
  //     (a) Single-shot stateful `ai:500` fault on assistant with sandbox_real_ai_enabled='true' does NOT retry `{ stream: false }` or invoke real env.AI.run.
  //     (b) Frozen Error & primitive rejections from real `env.AI.run` preserve `sandboxRealAi = true` (no second stream:false call, logged as provider='workers-ai').
  //     (c) Mixed PUT /api/admin/settings with an invalid setting key does NOT partially persist sandbox_real_ai_enabled.
  const regEnv = makeSandboxEnv({
    AI_GATEWAY_ID: 'hearthcade-sandbox',
    AI: { run: async () => { regRealCalls++; throw Object.freeze(Object.assign(new Error('frozen gateway 500'), { status: 500 })); } },
  });
  let regRealCalls = 0;
  const regNow = Date.now();
  regEnv.DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, totp_enabled_at, created_at) VALUES ('u_reg_ai', 'regai@example.com', 'RegAI', '', 'admin', 'active', ?, ?)").run(regNow, regNow);
  const regAdminTok = 'sbx_reg_admin_tok';
  regEnv.DB.sql.prepare("INSERT INTO sessions (id, user_id, created_at, expires_at, mfa_at, site) VALUES (?, 'u_reg_ai', ?, ?, ?, 'admin')").run(await sha256(regAdminTok), regNow, regNow + 600_000, regNow);
  await putSettings(regEnv, { player_assistant_enabled: true, player_assistant_daily_messages: 10 });
  // (c) Mixed invalid PUT /api/admin/settings must NOT partially write sandbox_real_ai_enabled=true
  const badMixPut = await worker.fetch(new Request('https://admin-sandbox.hearthcade.com/api/admin/settings', {
    method: 'PUT',
    headers: {
      origin: 'https://admin-sandbox.hearthcade.com',
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json',
      cookie: `__Host-gcp_admin=${regAdminTok}`,
    },
    body: JSON.stringify({ sandbox_real_ai_enabled: true, nonexistent_setting_key: 1 }),
  }), regEnv, CTX);
  assert.equal(badMixPut.status, 400);
  const regHealthAfterBadMix = await (await worker.fetch(new Request('https://sandbox.hearthcade.com/__sandbox/health', { headers: auth }), regEnv, CTX)).json();
  assert.equal(regHealthAfterBadMix.sandbox_real_ai_enabled, false, 'failed mixed PUT /api/admin/settings must not partially persist sandbox_real_ai_enabled');

  // Enable real AI (limit 5) and pin assistant to single model for clean deterministic assertions
  regEnv.DB.sql.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('sandbox_real_ai_enabled', 'true', ?), ('sandbox_real_ai_daily_limit', '5', ?), ('ai_models', ?, ?)").run(regNow, regNow, JSON.stringify('assistant=@cf/google/gemma-4-26b-a4b-it'), regNow);

  const regPending = [];
  const regAssistantCtx = { waitUntil: (p) => regPending.push(p), passThroughOnException() {} };
  const makeRegAssistantEnv = (aiRunFn) => ({
    DB: regEnv.DB,
    FILES: regEnv.FILES,
    PLAY_ORIGIN: 'https://sandbox.hearthcade.com',
    CREATOR_ORIGIN: 'https://creator-sandbox.hearthcade.com',
    ASSISTANT_THINKING: 'off',
    AI: { run: aiRunFn },
    AI_GATEWAY_ID: 'hearthcade-sandbox',
    PLATFORM: { fetch: (r) => worker.fetch(r, regEnv, CTX) },
  });
  const mkAsstReq = (sid, text) => new Request(`https://assistant.internal/sessions/${sid}/messages`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-hc-user': 'u_reg_ai',
      'x-hc-role': 'player',
      'x-hc-daily-limit': '10',
      'x-hc-play': 'https://sandbox.hearthcade.com',
      'x-hc-creator': 'https://creator-sandbox.hearthcade.com',
      'x-hc-host': 'https://sandbox.hearthcade.com',
    },
    body: JSON.stringify({ text }),
  });

  const regSessCreate = await assistantWorker.fetch(new Request('https://assistant.internal/sessions', {
    method: 'POST',
    headers: { 'x-hc-user': 'u_reg_ai', 'x-hc-role': 'player' },
  }), makeRegAssistantEnv(regEnv.AI.run), regAssistantCtx);
  const { session: regSess1 } = await regSessCreate.json();

  // (a) Single-shot stateful ai:500 fault on assistant with sandbox_real_ai_enabled='true' MUST NOT retry { stream: false } or call real env.AI.run
  await setSandboxFault(regEnv, { vendor: 'ai', scenario: '500', remaining: 1 });
  const faultOneShotRes = await assistantWorker.fetch(mkAsstReq(regSess1.id, 'Single-shot fault'), makeRegAssistantEnv(regEnv.AI.run), regAssistantCtx);
  const faultOneShotSse = await faultOneShotRes.text();
  await Promise.allSettled(regPending.splice(0));
  assert.match(faultOneShotSse, /event: error/, 'single-shot ai:500 fault emits SSE error instead of retrying stream:false');
  assert.equal(regRealCalls, 0, 'single-shot ai:500 fault must NOT fall through to real env.AI.run on stream:false retry');
  const faultOneShotRow = regEnv.DB.sql.prepare("SELECT provider, ok FROM ai_calls WHERE task = 'creator_assistant' ORDER BY id DESC LIMIT 1").get();
  assert.equal(faultOneShotRow.provider, 'sandbox-mock');
  assert.equal(faultOneShotRow.ok, 0);

  // (b1) Frozen Error thrown by real env.AI.run keeps sandboxRealAi=true (1 call only, no stream:false retry, logged as provider='workers-ai')
  const frozenRes = await assistantWorker.fetch(mkAsstReq(regSess1.id, 'Frozen real error'), makeRegAssistantEnv(regEnv.AI.run), regAssistantCtx);
  const frozenSse = await frozenRes.text();
  await Promise.allSettled(regPending.splice(0));
  assert.match(frozenSse, /event: error/);
  assert.equal(regRealCalls, 1, 'frozen Error from real env.AI.run must NOT trigger a second { stream: false } real call');
  const frozenRow = regEnv.DB.sql.prepare("SELECT provider, ok, error FROM ai_calls WHERE task = 'creator_assistant' ORDER BY id DESC LIMIT 1").get();
  assert.equal(frozenRow.provider, 'workers-ai', 'frozen real env.AI.run error must log provider=workers-ai');
  assert.equal(frozenRow.ok, 0);
  assert.match(frozenRow.error, /frozen gateway 500/);

  // (b2) Primitive string rejection thrown by real env.AI.run also keeps sandboxRealAi=true (1 call only, logged as provider='workers-ai')
  let primCalls = 0;
  const primRes = await assistantWorker.fetch(
    mkAsstReq(regSess1.id, 'Primitive real error'),
    makeRegAssistantEnv(async () => { primCalls++; throw 'primitive gateway failure'; }),
    regAssistantCtx,
  );
  const primSse = await primRes.text();
  await Promise.allSettled(regPending.splice(0));
  assert.match(primSse, /event: error/);
  assert.equal(primCalls, 1, 'primitive rejection from real env.AI.run must NOT trigger a second { stream: false } real call');
  const primRow = regEnv.DB.sql.prepare("SELECT provider, ok, error FROM ai_calls WHERE task = 'creator_assistant' ORDER BY id DESC LIMIT 1").get();
  assert.equal(primRow.provider, 'workers-ai', 'primitive real env.AI.run rejection must log provider=workers-ai');
  assert.equal(primRow.ok, 0);
  assert.match(primRow.error, /primitive gateway failure/);
});

// ---- 9. Regression: Sandbox env.AI bound + content_ai_daily=0 / dup_ai_daily=0 uses rule-based moderation -----------
test('Sandbox originalityCheck, guardListing, and guardCover run rule-based moderation when content_ai_daily=0 / dup_ai_daily=0 (no fail-closed review_unavailable) and engage AI when > 0', async () => {
  globalThis.__HC_STAGE__ = 'sandbox';
  let realAiCalls = 0;
  const env = makeSandboxEnv({
    AI: { run: async () => { realAiCalls++; throw new Error('unexpected real env.AI.run in default sandbox mode'); } },
    AI_GATEWAY_ID: 'hearthcade-sandbox',
  });
  const t = Date.now();
  await putSettings(env, {
    content_check: true,
    content_block: true,
    content_ai_daily: 0,
    dup_check: true,
    dup_block: true,
    dup_ai: true,
    dup_ai_daily: 0,
  });

  env.DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, creator, creator_plan, created_at) VALUES ('u_orig_1', 'orig1@example.com', 'Orig1', '', 'user', 'active', 1, 'lifetime', ?), ('u_orig_2', 'orig2@example.com', 'Orig2', '', 'user', 'active', 1, 'lifetime', ?)").run(t - 86400_000, t - 10_000);
  env.DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, tagline, description, controls, tags, status, live_version, price_cents, created_at, updated_at, published_at) VALUES ('p_orig_1', 'u_orig_1', 'orig-one', 'Orig One', 'Arcade dodge', 'A clean arcade space game.', 'WASD', '[\"arcade\"]', 'live', 1, 0, ?, ?, ?), ('p_orig_2', 'u_orig_2', 'orig-two', 'Orig Two', 'Different tagline', 'Another clean arcade space game.', 'Arrows', '[\"arcade\"]', 'draft', NULL, 0, ?, ?, NULL)").run(t - 86400_000, t, t - 86400_000, t - 5000, t);

  const shared = Array.from({ length: 45 }, (_, i) => `function step${i}(a, b) { if (a > ${i}) { return a + b * ${i + 2}; } return b - ${i}; }`).join('\n');
  const extra1 = Array.from({ length: 45 }, (_, i) => `function first${i}(x) { if (x < ${i + 100}) { return x * 3 + ${i}; } return x + 7; }`).join('\n');
  const extra2 = Array.from({ length: 45 }, (_, i) => `function second${i}(y) { if (y > ${i + 200}) { return y * 5 - ${i}; } return y + 9; }`).join('\n');
  const html = '<html><body><canvas></canvas><script src="src/main.js"></script></body></html>';
  const code1 = `${shared}\n${extra1}`;
  const code2 = `${shared}\n${extra2}`;
  await env.FILES.put(verKey('p_orig_1', 1, 'index.html'), html);
  await env.FILES.put(verKey('p_orig_1', 1, 'src/main.js'), code1);
  await env.FILES.put(verKey('p_orig_2', 1, 'index.html'), html);
  await env.FILES.put(verKey('p_orig_2', 1, 'src/main.js'), code2);

  const files1 = JSON.stringify([{ path: 'index.html', size: html.length, sha: await sha256(html) }, { path: 'src/main.js', size: code1.length, sha: await sha256(code1) }]);
  const files2 = JSON.stringify([{ path: 'index.html', size: html.length, sha: await sha256(html) }, { path: 'src/main.js', size: code2.length, sha: await sha256(code2) }]);
  env.DB.sql.prepare("INSERT INTO versions (project_id, n, note, manifest, file_count, bytes, files, status, stage, human_ok, created_at, actor) VALUES ('p_orig_1', 1, 'v1', '{}', 2, 1000, ?, 'live', 'live', 1, ?, 'u_orig_1'), ('p_orig_2', 1, 'v1', '{}', 2, 1000, ?, 'checking', 'check', 1, ?, 'u_orig_2')").run(files1, t - 86400_000, files2, t);

  const p1 = env.DB.sql.prepare("SELECT * FROM projects WHERE id = 'p_orig_1'").get();
  const v1 = env.DB.sql.prepare("SELECT * FROM versions WHERE project_id = 'p_orig_1' AND n = 1").get();
  await printVersion(env, p1, v1);

  const p2 = env.DB.sql.prepare("SELECT * FROM projects WHERE id = 'p_orig_2'").get();
  const v2 = env.DB.sql.prepare("SELECT * FROM versions WHERE project_id = 'p_orig_2' AND n = 1").get();

  // 1) With content_ai_daily=0 and dup_ai_daily=0 in Sandbox (default seeded config), originalityCheck + guardListing + guardCover pass via rule checks (no review_unavailable / no copy_judge_hold)
  const reportZero = { ok: true, checks: [] };
  await originalityCheck(env, p2, v2, reportZero);
  assert.equal(reportZero.ok, true, `originalityCheck failed with content_ai_daily=0: ${JSON.stringify(reportZero.checks)}`);
  assert.equal(reportZero.content?.by, 'rules');
  assert.notEqual(reportZero.content?.category, 'review_unavailable');
  assert.equal(reportZero.originality?.copy_judge_hold, undefined, 'dup_ai_daily=0 in sandbox must not trigger copy_judge_hold');

  await assert.doesNotReject(() => guardListing(env, p1, { description: 'Updated clean arcade game description.' }));
  await assert.doesNotReject(() => guardCover(env, p1, new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13])));
  assert.equal(realAiCalls, 0);

  // 2) Raising content_ai_daily > 0 in Sandbox engages AI content review (uses $0.00 sandbox-mock in default mode, and fails closed when AI faults)
  await putSettings(env, { content_ai_daily: 10 });
  const reportAi = { ok: true, checks: [] };
  await originalityCheck(env, p2, v2, reportAi);
  assert.equal(reportAi.ok, true, `originalityCheck with content_ai_daily=10 should pass via sandbox-mock: ${JSON.stringify(reportAi.checks)}`);
  assert.equal(reportAi.content?.by, 'ai');
  assert.equal(realAiCalls, 0);

  // When AI is faulted while content_ai_daily > 0, both originalityCheck and guardListing fail closed with review_unavailable
  await setSandboxFault(env, { vendor: 'ai', scenario: '500' });
  try {
    const reportFault = { ok: true, checks: [] };
    await originalityCheck(env, p2, v2, reportFault);
    assert.equal(reportFault.ok, false, 'faulted AI with content_ai_daily > 0 must fail closed');
    assert.equal(reportFault.content?.category, 'review_unavailable');
    await assert.rejects(
      () => guardListing(env, p1, { description: 'Another clean description while AI faults.' }),
      (e) => e.status === 503 && e.code === 'listing_review_unavailable',
    );
  } finally {
    await clearSandboxFaults(env);
  }

  // 3) Production mode (__HC_STAGE__='production') STILL fails closed when env.AI is bound and content_ai_daily=0
  globalThis.__HC_STAGE__ = 'production';
  await putSettings(env, { content_ai_daily: 0 });
  const reportProdZero = { ok: true, checks: [] };
  await originalityCheck(env, p2, v2, reportProdZero);
  assert.equal(reportProdZero.ok, false, 'production must keep failing closed when content_ai_daily=0');
  assert.equal(reportProdZero.content?.category, 'review_unavailable');
  await assert.rejects(
    () => guardListing(env, p1, { description: 'Prod edit with exhausted content_ai_daily=0.' }),
    (e) => e.status === 503 && e.code === 'listing_review_unavailable',
  );
  assert.equal(realAiCalls, 0);
});

// ---- 10. Opt-In Real Norulo Sandbox Bridge, SDK Proxy, Access SSO Token Exchange, & Narrow Entry Gate --------------
test('Opt-in real Norulo Sandbox bridge: default mock, /__sandbox/real-norulo validation, SDK proxy rewrite, SSO /oauth/norulo, and entry gate', async () => {
  globalThis.__HC_STAGE__ = 'sandbox';
  resetCfAccessJwksCache();
  const auth = { authorization: `Bearer ${SBX_CONTROL_TOKEN}` };
  const grants = new Map();
  let grantSeq = 0;
  const env = makeSandboxEnv({
    OAUTH_PROVIDER: {
      createClient: async () => ({ clientId: 'c_sbx_' + ++grantSeq }),
      completeAuthorization: async ({ userId }) => {
        const gid = 'g_sbx_' + grantSeq;
        grants.set(gid, userId);
        return { redirectTo: `https://sandbox.hearthcade.com/oauth/code?code=${userId}:${gid}:tok` };
      },
      revokeGrant: async (gid) => { grants.delete(gid); },
    },
  });

  // 1) Entry gate allows POST /oauth/norulo (HS256 verified -> 400 invalid grant on bad payload, never 403)
  //    and POST /mcp WITH Bearer header (OAuth verified -> 401 on bogus bearer), while blocking GET /oauth/norulo & anonymous POST /mcp (403)
  assert.equal((await worker.fetch(new Request('https://sandbox.hearthcade.com/oauth/norulo', { method: 'GET' }), env, CTX)).status, 403);
  const badEx = await worker.fetch(new Request('https://sandbox.hearthcade.com/oauth/norulo', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'grant_type=bad',
  }), env, CTX);
  assert.equal(badEx.status, 400, 'POST /oauth/norulo reaches HS256/OAuth handler (400, not 403)');
  assert.equal((await worker.fetch(new Request('https://sandbox.hearthcade.com/mcp', { method: 'POST', body: '{}' }), env, CTX)).status, 403, 'anonymous POST /mcp without Bearer stays 403');
  const bearerMcp = await worker.fetch(new Request('https://sandbox.hearthcade.com/mcp', {
    method: 'POST', headers: { authorization: 'Bearer bogus_token_0123456789abcdef', 'content-type': 'application/json' }, body: '{}',
  }), env, CTX);
  assert.notEqual(bearerMcp.status, 403, 'Bearer POST /mcp passes entry gate to OAuth verification');
  assert.equal((await worker.fetch(new Request('https://sandbox.hearthcade.com/__sandbox/norulo-sdk-proxy.js'), env, CTX)).status, 403, 'anonymous /__sandbox/norulo-sdk-proxy.js stays 403');

  // 2) /__sandbox/real-norulo validation refuses prod https://api.norulo.com and invalid publishable keys
  const badApiBase = await worker.fetch(new Request('https://sandbox.hearthcade.com/__sandbox/real-norulo', {
    method: 'POST', headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true, api_base: 'https://api.norulo.com' }),
  }), env, CTX);
  assert.equal(badApiBase.status, 400, 'prod https://api.norulo.com must be refused fail-closed');

  const badPk = await worker.fetch(new Request('https://sandbox.hearthcade.com/__sandbox/real-norulo', {
    method: 'POST', headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true, bench_key: 'not-a-pk' }),
  }), env, CTX);
  assert.equal(badPk.status, 400, 'malformed publishable key refused');

  const enableNorulo = await worker.fetch(new Request('https://sandbox.hearthcade.com/__sandbox/real-norulo', {
    method: 'POST', headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true, bench_key: 'pk_live_sbxTestBenchKey12345', api_base: 'https://sandbox-api.norulo.com' }),
  }), env, CTX);
  assert.equal(enableNorulo.status, 200);
  const enBody = await enableNorulo.json();
  assert.equal(enBody.sandbox_real_norulo_enabled, true);
  assert.equal(enBody.sandbox_norulo_bench_key, 'pk_live_sbxTestBenchKey12345');

  // 3) /__sandbox/norulo-sdk-proxy.js patches hardcoded prod API URL in upstream bench.js
  const origFetch = globalThis.fetch;
  let upstreamSessionCalls = 0;
  let lastSessionBody = null;
  try {
    globalThis.fetch = async (url, init) => {
      const sUrl = String(url);
      if (sUrl === 'https://sandbox-api.norulo.com/v1/bench.js') {
        return new Response("var API = 'https://api.norulo.com/v1/bench/public/';", { status: 200, headers: { 'content-type': 'text/javascript' } });
      }
      if (sUrl === 'https://sandbox-api.norulo.com/v1/bench/sessions') {
        upstreamSessionCalls++;
        lastSessionBody = JSON.parse(String(init?.body || '{}'));
        return new Response(JSON.stringify({ client_secret: 'cs_real_sandbox_secret_123', url: 'https://hc--sandbox.norulo.app/#cs=cs_real_sandbox_secret_123' }), {
          status: 201, headers: { 'content-type': 'application/json' },
        });
      }
      return origFetch(url, init);
    };

    const proxyRes = await worker.fetch(new Request('https://creator-sandbox.hearthcade.com/__sandbox/norulo-sdk-proxy.js', { headers: auth }), env, CTX);
    assert.equal(proxyRes.status, 200);
    assert.equal(proxyRes.headers.get('x-sandbox-norulo-patch'), 'api-origin-rewrite');
    assert.equal(proxyRes.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.match(await proxyRes.text(), /https:\/\/sandbox-api\.norulo\.com\/v1\/bench\/public\//);

    // 4) Real mode calls sandbox-api.norulo.com, while explicit X-Sandbox-Fault: norulo:503 still takes precedence!
    const t = Date.now();
    const tok = 'sbx_real_norulo_user_tok_0123456789';
    env.DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_nr1', 'nr1@example.com', 'NR1', '', 'user', 'active', ?)").run(t);
    env.DB.sql.prepare("INSERT INTO sessions (id, user_id, created_at, expires_at, confirmed_at, site) VALUES (?, 'u_nr1', ?, ?, ?, 'app')").run(await sha256(tok), t, t + 60_000, t);

    const realSess = await worker.fetch(new Request('https://creator-sandbox.hearthcade.com/api/norulo/session', {
      method: 'POST',
      headers: { origin: 'https://creator-sandbox.hearthcade.com', cookie: `__Host-gcp_session=${tok}`, 'content-type': 'application/json', 'x-sandbox-token': SBX_CONTROL_TOKEN },
      body: JSON.stringify({ language: 'zh-Hans' }),
    }), env, CTX);
    assert.equal(realSess.status, 200);
    const realSessJson = await realSess.json();
    assert.equal(realSessJson.mode, 'real-sandbox');
    assert.equal(realSessJson.client_secret, 'cs_real_sandbox_secret_123');
    assert.equal(realSessJson.publishable_key, 'pk_live_sbxTestBenchKey12345');
    assert.equal(realSessJson.sdk, '/__sandbox/norulo-sdk-proxy.js');
    assert.equal(upstreamSessionCalls, 1);
    assert.equal(lastSessionBody?.host_context?.language, 'zh-Hans');

    // Fault precedence: X-Sandbox-Fault: norulo:503 overrides real mode with 0 upstream calls
    const faultSess = await worker.fetch(new Request('https://creator-sandbox.hearthcade.com/api/norulo/session', {
      method: 'POST',
      headers: { origin: 'https://creator-sandbox.hearthcade.com', cookie: `__Host-gcp_session=${tok}`, 'content-type': 'application/json', 'x-sandbox-token': SBX_CONTROL_TOKEN, 'x-sandbox-fault': 'norulo:503' },
      body: '{}',
    }), env, CTX);
    assert.equal(faultSess.status, 502);
    assert.equal(upstreamSessionCalls, 1, 'explicit norulo fault must NOT call upstream real Norulo');

    // 5) Sandbox Access SSO user (u_sbx_access_*) opening workbench -> /oauth/norulo succeeds with iss=https://sandbox-api.norulo.com
    const { recordSandboxAccessWorkbenchLogin } = await import('../src/sandbox/norulo.ts');
    const { endWorkbenchIfUnused, stopWorkbench, noruloToken } = await import('../src/norulo.ts');
    env.DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_sbx_access_test1234', 'sanchai20@163.com', 'sanchai20', '', 'admin', 'active', ?)").run(t);
    await recordSandboxAccessWorkbenchLogin(env, 'u_sbx_access_test1234', t);
    const b64 = (x) => Buffer.from(x).toString('base64url');
    const makeAssertion = async (sub, jti) => {
      const h = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
      const p = b64(JSON.stringify({ iss: 'https://sandbox-api.norulo.com', aud: 'https://sandbox.hearthcade.com/oauth/norulo', sub, jti, exp: Math.floor(Date.now() / 1000) + 120 }));
      const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.NORULO_TOKEN_SIGNING_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      const s = b64(new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(`${h}.${p}`))));
      return `${h}.${p}.${s}`;
    };
    const { Hono } = await import('hono');
    const exApp = new Hono();
    exApp.use('*', async (c, next) => { c.set('origin', 'https://sandbox.hearthcade.com'); await next(); });
    exApp.route('/oauth/norulo', noruloToken(async (_e, _c, _o, f) => Response.json({ access_token: f.get('code'), expires_in: 900 })));
    const okSsoEx = await exApp.request('/oauth/norulo', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange', subject_token: await makeAssertion('u_sbx_access_test1234', 'jti-sso-1'), resource: 'https://sandbox.hearthcade.com/mcp' }).toString(),
    }, env, CTX);
    assert.equal(okSsoEx.status, 200, `SSO user /oauth/norulo with sandbox-api.norulo.com iss must succeed, got ${okSsoEx.status}: ${await okSsoEx.clone().text()}`);
    assert.equal(grants.size, 1);

    // Logout (`endWorkbenchIfUnused`) clears _sbx_sso_wb:* and revokes grants so /oauth/norulo refuses fresh mints
    await endWorkbenchIfUnused(env, 'u_sbx_access_test1234');
    assert.equal(grants.size, 0, 'endWorkbenchIfUnused must revoke SSO workbench grants');
    const loggedOutEx = await exApp.request('/oauth/norulo', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange', subject_token: await makeAssertion('u_sbx_access_test1234', 'jti-sso-logout'), resource: 'https://sandbox.hearthcade.com/mcp' }).toString(),
    }, env, CTX);
    assert.equal(loggedOutEx.status, 400, 'logged-out SSO user workbench must be refused 400');

    // Re-opening and calling stopWorkbench also revokes SSO user's workbench and increments workbench_gen
    await recordSandboxAccessWorkbenchLogin(env, 'u_sbx_access_test1234', t);
    const reOpenedEx = await exApp.request('/oauth/norulo', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange', subject_token: await makeAssertion('u_sbx_access_test1234', 'jti-sso-reopen'), resource: 'https://sandbox.hearthcade.com/mcp' }).toString(),
    }, env, CTX);
    assert.equal(reOpenedEx.status, 200);
    assert.equal(grants.size, 1);

    await stopWorkbench(env, 'u_sbx_access_test1234', null);
    assert.equal(grants.size, 0);
    const stoppedEx = await exApp.request('/oauth/norulo', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange', subject_token: await makeAssertion('u_sbx_access_test1234', 'jti-sso-2'), resource: 'https://sandbox.hearthcade.com/mcp' }).toString(),
    }, env, CTX);
    assert.equal(stoppedEx.status, 400, 'stopped SSO user workbench must be refused 400');
  } finally {
    globalThis.fetch = origFetch;
  }
});

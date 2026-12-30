// Offline unit tests for the HearthCade 1:1 Mirror Sandbox smoke suite (Track 2 — Stripe Connect + USD).
// Runs automatically in `npm test` (zero external network calls).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CRON_LANES,
  FORBIDDEN_PROD_IDS,
  PROD_GUARD_EXIT_CODE,
  ProdGuardError,
  SANDBOX_DEFAULTS,
  assertHostOnlyCookies,
  assertNoProdCookieDomain,
  assertNoSetCookie,
  assertRobotsNoindex,
  assertSandboxEnv,
  assertSandboxOrigins,
  assertSandboxUrl,
  checkSandboxUrl,
  createControlClient,
  createHttpClient,
  hasFrameAncestors,
  hasRobotsNoindex,
  isStrictRobotsDisallowAll,
  parseCliArgs,
  parseCsp,
  resolveConfig,
} from './sandbox-smoke/lib.mjs';
import { HOSTS_SEO_CONTRACT, extractAssetPath, runHostsSeo } from './sandbox-smoke/hosts-seo.mjs';
import { PLATFORM_BINDINGS_CONTRACT, runPlatformBindings } from './sandbox-smoke/platform-bindings.mjs';
import {
  MAX_WEBHOOK_BYTES,
  REMOVED_LEGACY_WEBHOOK_PATHS,
  TIER1_WEBHOOK_CONTRACT,
  UNKNOWN_CONNECT_ACCOUNT_ID,
  runTier1Webhooks,
  signStripePayload,
} from './sandbox-smoke/tier1-webhooks.mjs';
import { TIER2_FAULT_MATRIX, TIER2_VENDORS, runTier2Faults } from './sandbox-smoke/tier2-faults.mjs';
import { SUITES, main as runMain, runSelfTest } from './sandbox-smoke/run.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const RUN_SCRIPT = resolve(REPO_ROOT, 'tests/sandbox-smoke/run.mjs');
const SH_SCRIPT = resolve(REPO_ROOT, 'scripts/smoke-sandbox.sh');

function makeMockResponse(body, init = {}) {
  const status = init.status ?? 200;
  const headers = new Headers(init.headers || {});
  if (Array.isArray(init.setCookies)) {
    for (const c of init.setCookies) headers.append('set-cookie', c);
  }
  const raw = typeof body === 'string' || body == null ? body : JSON.stringify(body);
  if (body != null && typeof body !== 'string' && !headers.has('content-type')) {
    headers.set('content-type', 'application/json; charset=utf-8');
  }
  return new Response(status === 204 ? null : (raw ?? ''), { status, headers });
}

test('prod-host guard rejects every production, staging, and non-sandbox URL with exitCode=2', () => {
  const forbidden = [
    'https://hearthcade.com',
    'https://hearthcade.com/api/me',
    'https://www.hearthcade.com',
    'https://creator.hearthcade.com',
    'https://admin.hearthcade.com',
    'https://api.hearthcade.com',
    'https://staging.hearthcade.com',
    'https://HEARTHCADE.COM.',
    'https://creator.hearthcade.com:443',
    'https://sandbox.creator.hearthcade.com',
    'https://hearthcade.app',
    'https://plugin-ui.hearthcade.app',
    'https://gcp-p123-live.hearthcade.app',
    'https://gcp-p123-preview.hearthcade.app',
    'https://nested.label--sandbox.hearthcade.app',
    'https://--sandbox.hearthcade.app',
    'https://gcp-staging.sanchai-a65.workers.dev',
    'https://gcp-staging.workers.dev',
    'https://gcp-staging-alt.example.com',
    'https://game-creator-platform.sanchai-a65.workers.dev',
    'https://hearthcade-assistant.sanchai-a65.workers.dev',
    'http://sandbox.hearthcade.com',
    'http://plugin-ui--sandbox.hearthcade.app',
    'http://127.0.0.1:8787',
    'http://localhost:8787',
    'https://example.com',
    'ftp://sandbox.hearthcade.com',
    'javascript:alert(1)',
    'not-a-url',
    '',
  ];

  for (const url of forbidden) {
    const check = checkSandboxUrl(url);
    assert.equal(check.ok, false, `checkSandboxUrl should reject "${url}"`);
    assert.throws(
      () => assertSandboxUrl(url),
      (err) => err instanceof ProdGuardError && err.exitCode === PROD_GUARD_EXIT_CODE && err.code === 'PROD_GUARD',
      `assertSandboxUrl must throw ProdGuardError(exitCode=2) for "${url}"`,
    );
  }

  // Rejects object containing a single poisoned origin among valid ones
  assert.throws(
    () =>
      assertSandboxOrigins({
        playOrigin: 'https://sandbox.hearthcade.com',
        creatorOrigin: 'https://creator-sandbox.hearthcade.com',
        adminOrigin: 'https://admin.hearthcade.com',
        pluginUiOrigin: 'https://plugin-ui--sandbox.hearthcade.app',
      }),
    ProdGuardError,
  );
});

test('prod-host guard allows canonical sandbox hosts and explicit allowLocal opt-in', () => {
  const valid = [
    'https://sandbox.hearthcade.com',
    'https://creator-sandbox.hearthcade.com',
    'https://admin-sandbox.hearthcade.com',
    'https://plugin-ui--sandbox.hearthcade.app',
    'https://gcp-abc123-preview--sandbox.hearthcade.app',
    'https://gcp-abc123-live--sandbox.hearthcade.app',
    'https://game-creator-platform-sandbox.sanchai-a65.workers.dev',
    'https://hearthcade-assistant-sandbox.sanchai-a65.workers.dev',
  ];
  const parsed = assertSandboxOrigins(valid);
  assert.equal(parsed.length, valid.length);

  assert.equal(checkSandboxUrl('http://127.0.0.1:8787', { allowLocal: true }).ok, true);
  assert.equal(checkSandboxUrl('http://localhost:8787', { allowLocal: true }).ok, true);
  // Even with allowLocal=true, production hosts MUST still be rejected!
  assert.throws(() => assertSandboxUrl('https://hearthcade.com', { allowLocal: true }), ProdGuardError);
  assert.throws(() => assertSandboxUrl('https://gcp-staging.sanchai-a65.workers.dev', { allowLocal: true }), ProdGuardError);
});

test('assertSandboxEnv refuses live Stripe keys and prod/staging resource IDs', () => {
  assert.throws(() => assertSandboxEnv({ STRIPE_SECRET_KEY: 'sk_live_123456' }), ProdGuardError);
  assert.throws(() => assertSandboxEnv({ STRIPE_SECRET_KEY: 'rk_live_123456' }), ProdGuardError);
  for (const d1 of FORBIDDEN_PROD_IDS.d1Ids) {
    assert.throws(() => assertSandboxEnv({ D1_DATABASE_ID: d1 }), ProdGuardError);
    assert.throws(() => assertSandboxEnv({ CUSTOM_ENV: `prefix-${d1}-suffix` }), ProdGuardError);
  }
  for (const kv of FORBIDDEN_PROD_IDS.kvIds) {
    assert.throws(() => assertSandboxEnv({ OAUTH_KV_ID: kv }), ProdGuardError);
  }
  for (const bucket of FORBIDDEN_PROD_IDS.r2Buckets) {
    assert.throws(() => assertSandboxEnv({ GAMES_BUCKET: bucket }), ProdGuardError);
  }
  for (const dbName of FORBIDDEN_PROD_IDS.d1Names) {
    assert.throws(() => assertSandboxEnv({ D1_DATABASE_NAME: dbName }), ProdGuardError);
  }

  assert.equal(
    assertSandboxEnv({
      STRIPE_SECRET_KEY: 'sk_test_sandbox_ok',
      D1_DATABASE_ID: '45fe6bba-e103-43c9-aa85-2362f7f365c9',
      OAUTH_KV_ID: 'e828e900fe5c4b08b0339c8e3e4ceab0',
      GAMES_BUCKET: 'gcp-sandbox-games',
      D1_DATABASE_NAME: 'gcp-sandbox-db',
    }),
    true,
  );
});

test('CLI arg parsing and config resolution handle Connect 3-webhook secrets and guard errors', () => {
  const cli = parseCliArgs([
    '--only',
    'hosts-seo,tier1-webhooks',
    '--suite=platform-bindings',
    '--timeout',
    '12000',
    '--retries=3',
    '--strict',
    '--json',
  ]);
  assert.deepEqual(cli.suites, ['hosts-seo', 'tier1-webhooks', 'platform-bindings']);
  assert.equal(cli.overrides.timeoutMs, 12000);
  assert.equal(cli.overrides.retries, 3);
  assert.equal(cli.strict, true);
  assert.equal(cli.json, true);

  const cfg = resolveConfig(
    {
      STRIPE_WEBHOOK_SECRET: 'whsec_platform',
      STRIPE_CONNECT_WEBHOOK_SECRET: 'whsec_connect',
      STRIPE_ACCOUNTS_WEBHOOK_SECRET: 'whsec_accounts',
    },
    cli,
  );
  assert.equal(cfg.playOrigin, SANDBOX_DEFAULTS.playOrigin);
  assert.equal(cfg.creatorOrigin, SANDBOX_DEFAULTS.creatorOrigin);
  assert.equal(cfg.adminOrigin, SANDBOX_DEFAULTS.adminOrigin);
  assert.equal(cfg.pluginUiOrigin, SANDBOX_DEFAULTS.pluginUiOrigin);
  assert.equal(cfg.stripeWebhookSecret, 'whsec_platform');
  assert.equal(cfg.stripeConnectWebhookSecret, 'whsec_connect');
  assert.equal(cfg.stripeAccountsWebhookSecret, 'whsec_accounts');
  assert.equal('diditWebhookSecret' in cfg, false);
  assert.equal('wiseApiBase' in cfg, false);
  assert.equal('taxbanditsEnv' in cfg, false);
  assert.equal(cfg.timeoutMs, 12000);
  assert.equal(cfg.retries, 3);

  assert.throws(
    () => resolveConfig({ SANDBOX_PLAY_ORIGIN: 'https://hearthcade.com' }),
    ProdGuardError,
  );
  assert.throws(
    () => resolveConfig({}, parseCliArgs(['--plugin-ui', 'https://plugin-ui.hearthcade.app'])),
    ProdGuardError,
  );
});

test('header, robots.txt, CSP, and cookie assertion helpers validate exact security invariants', () => {
  assert.equal(hasRobotsNoindex(new Headers({ 'x-robots-tag': 'noindex, nofollow' })), true);
  assert.equal(hasRobotsNoindex(new Headers({ 'x-robots-tag': 'NOINDEX, NOFOLLOW' })), true);
  assert.equal(hasRobotsNoindex(new Headers({ 'x-robots-tag': 'noindex' })), false);
  assert.equal(hasRobotsNoindex(new Headers()), false);
  assert.throws(() => assertRobotsNoindex({ url: 'https://sandbox.hearthcade.com/', headers: new Headers() }));

  assert.equal(isStrictRobotsDisallowAll('User-agent: *\nDisallow: /\n'), true);
  assert.equal(isStrictRobotsDisallowAll('# sandbox\nUser-agent: *\nDisallow: /\n'), true);
  assert.equal(isStrictRobotsDisallowAll('User-agent: *\nAllow: /\nDisallow: /admin\n'), false);
  assert.equal(isStrictRobotsDisallowAll('User-agent: *\nDisallow: /\nSitemap: https://sandbox.hearthcade.com/sitemap.xml\n'), false);

  const csp = parseCsp("default-src 'none'; connect-src 'none'; frame-ancestors https://creator-sandbox.hearthcade.com");
  assert.deepEqual(csp.get('default-src'), ["'none'"]);
  assert.deepEqual(csp.get('connect-src'), ["'none'"]);
  assert.deepEqual(csp.get('frame-ancestors'), ['https://creator-sandbox.hearthcade.com']);
  assert.equal(hasFrameAncestors(new Headers({ 'content-security-policy': "frame-ancestors 'none'" }), "'none'"), true);
  assert.equal(hasFrameAncestors(new Headers({ 'content-security-policy': "frame-ancestors 'self'" }), "'none'"), false);

  assertHostOnlyCookies([
    '__Host-gcp_session=tok123; Path=/; HttpOnly; SameSite=Lax; Secure',
    '__Host-gcp_ads=no; Path=/; HttpOnly; SameSite=Lax; Secure',
  ]);
  assert.throws(() => assertNoProdCookieDomain(['__Secure-gcp_session=abc; Domain=.hearthcade.com; Path=/; Secure']));
  assert.throws(() => assertNoProdCookieDomain(['gcp_theme=night; Domain=.hearthcade.com; Path=/; Secure']));
  assert.throws(() => assertNoProdCookieDomain(['__Host-gcp_session=abc; Domain=.sandbox.hearthcade.com; Path=/; Secure']));
  assert.throws(() => assertHostOnlyCookies(['__Host-gcp_session=abc; Path=/; HttpOnly'])); // missing Secure
  assertNoSetCookie({ setCookies: [] });
  assert.throws(() => assertNoSetCookie({ setCookies: ['sid=1'] }));

  assert.equal(extractAssetPath('<link rel="stylesheet" href="/assets/app-12ab34.css">'), '/assets/app-12ab34.css');
  assert.equal(extractAssetPath('<html><body>no assets</body></html>'), null);
});

test('HTTP client enforces prod-guard before fetch and retries only idempotent unfaulted GETs', async () => {
  const cfg = resolveConfig({ SANDBOX_SMOKE_RETRIES: '2', SANDBOX_SMOKE_TIMEOUT_MS: '5000' });
  let calls = 0;

  // 1. Prod URL is blocked before fetchImpl is ever invoked
  const blockedHttp = createHttpClient(cfg, async () => {
    calls++;
    return makeMockResponse('should never run');
  });
  await assert.rejects(() => blockedHttp.get('https://hearthcade.com/'), ProdGuardError);
  await assert.rejects(() => blockedHttp.get('https://gcp-staging.sanchai-a65.workers.dev/'), ProdGuardError);
  assert.equal(calls, 0, 'fetchImpl must NEVER be called for forbidden origins');

  // 2. Idempotent GET retries on 503 up to configured retries
  let getAttempts = 0;
  const retryHttp = createHttpClient({ ...cfg, retries: 2 }, async () => {
    getAttempts++;
    if (getAttempts < 3) return makeMockResponse('busy', { status: 503 });
    return makeMockResponse({ ok: true }, { status: 200 });
  });
  const okRes = await retryHttp.get('https://sandbox.hearthcade.com/api/config');
  assert.equal(okRes.status, 200);
  assert.equal(getAttempts, 3);

  // 3. Non-idempotent POST never retries on 503
  let postAttempts = 0;
  const noRetryPost = createHttpClient({ ...cfg, retries: 2 }, async () => {
    postAttempts++;
    return makeMockResponse('err', { status: 503 });
  });
  const postRes = await noRetryPost.post('https://sandbox.hearthcade.com/api/ads/choice', { allow: false });
  assert.equal(postRes.status, 503);
  assert.equal(postAttempts, 1);

  // 4. Fault-injected GET (X-Sandbox-Fault) never retries on 503
  let faultAttempts = 0;
  const faultHttp = createHttpClient({ ...cfg, retries: 2 }, async () => {
    faultAttempts++;
    return makeMockResponse('faulted', { status: 503 });
  });
  const faultRes = await faultHttp.get('https://sandbox.hearthcade.com/download/desktop/info.json', {
    headers: { 'x-sandbox-fault': 'desktop:503', 'x-sandbox-token': 'tok' },
  });
  assert.equal(faultRes.status, 503);
  assert.equal(faultAttempts, 1);
});

test('control client attaches auth/fault headers and guarantees fault cleanup in withFault finally', async () => {
  const cfg = resolveConfig({ SANDBOX_CONTROL_TOKEN: 'sbx-secret-token-xyz' });
  const trace = [];
  const http = createHttpClient(cfg, async (url, init) => {
    const h = new Headers(init.headers);
    trace.push({
      method: init.method,
      path: new URL(url).pathname,
      auth: h.get('authorization'),
      sbxToken: h.get('x-sandbox-token'),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : null,
    });
    return makeMockResponse({ ok: true }, { status: 200 });
  });
  const control = createControlClient(http, cfg);
  assert.equal(control.hasToken, true);
  assert.deepEqual(control.faultHeaders('norulo', '429'), {
    'x-sandbox-fault': 'norulo:429',
    'x-sandbox-token': 'sbx-secret-token-xyz',
  });

  await assert.rejects(
    () =>
      control.withFault('norulo', '429', async () => {
        throw new Error('simulated assertion failure');
      }),
    /simulated assertion failure/,
  );

  await control.clearState('sbx_smoke_unit', { user_ids: ['u_tombstone_1'] });

  assert.equal(trace.length, 3);
  assert.equal(trace[0].method, 'POST');
  assert.equal(trace[0].path, '/__sandbox/faults');
  assert.equal(trace[0].auth, 'Bearer sbx-secret-token-xyz');
  assert.equal(trace[1].method, 'DELETE');
  assert.equal(trace[1].path, '/__sandbox/faults/norulo');
  assert.equal(trace[1].auth, 'Bearer sbx-secret-token-xyz');
  assert.equal(trace[2].method, 'DELETE');
  assert.equal(trace[2].path, '/__sandbox/state');
  assert.deepEqual(trace[2].body, { prefix: 'sbx_smoke_unit', user_ids: ['u_tombstone_1'] });
});

test('all 4 smoke modules pass against a full 1:1 Stripe Connect + USD mock sandbox server and clean up faults', async () => {
  const TOKEN = 'sbx_unit_ctrl_token_0123456789';
  const PAYTEST = 'pt_unit_key_0123456789abcdef';
  const STRIPE_PLATFORM_WHSEC = 'whsec_unit_platform_secret';
  const STRIPE_CONNECT_WHSEC = 'whsec_unit_connect_secret';
  const STRIPE_ACCOUNTS_WHSEC = 'whsec_unit_accounts_secret';

  const cfg = resolveConfig({
    SANDBOX_CONTROL_TOKEN: TOKEN,
    PAYTEST_KEY: PAYTEST,
    STRIPE_WEBHOOK_SECRET: STRIPE_PLATFORM_WHSEC,
    STRIPE_CONNECT_WEBHOOK_SECRET: STRIPE_CONNECT_WHSEC,
    STRIPE_ACCOUNTS_WEBHOOK_SECRET: STRIPE_ACCOUNTS_WHSEC,
    SANDBOX_SMOKE_RETRIES: '0',
  });

  const activeFaults = new Map();
  const inbox = { email: [], ads: [], push: [], norulo: [] };
  const pushSubs = new Set();
  const validCrons = new Set(CRON_LANES.map((c) => c.cron));
  let deletedAccount = false;
  let clearStateBody = null;

  const isControlAuthed = (h) =>
    h.get('authorization') === `Bearer ${TOKEN}` || h.get('x-sandbox-token') === TOKEN || h.get('x-sandbox-control-token') === TOKEN;
  const isEntryAuthed = (h) => isControlAuthed(h) || h.get('x-paytest-key') === PAYTEST;

  const faultFor = (vendor, h) => {
    const hdr = h.get('x-sandbox-fault') || '';
    if (hdr && h.get('x-sandbox-token') === TOKEN) {
      const [v, s] = hdr.split(':');
      if (v === vendor && s) return s;
    }
    return activeFaults.get(vendor) || null;
  };

  const baseHeaders = { 'x-robots-tag': 'noindex, nofollow' };
  const stripeSecrets = [
    [STRIPE_PLATFORM_WHSEC, 'platform'],
    [STRIPE_CONNECT_WHSEC, 'connect'],
    [STRIPE_ACCOUNTS_WHSEC, 'accounts'],
  ];

  const mockFetch = async (rawUrl, init = {}) => {
    const u = new URL(rawUrl);
    const host = u.hostname;
    const p = u.pathname;
    const m = (init.method || 'GET').toUpperCase();
    const h = new Headers(init.headers || {});
    const bodyText = typeof init.body === 'string' ? init.body : '';
    let bodyJson = null;
    if (bodyText) {
      try { bodyJson = JSON.parse(bodyText); } catch { /* not json */ }
    }

    // Mirror Admin-Only Sandbox Entry Gate (allows /robots.txt, /sitemap.xml, POST Stripe webhooks, /__sandbox/* except norulo-bench.js, /t/*, or valid gate headers)
    const isCrawlerPublic = (m === 'GET' || m === 'HEAD') && (p === '/robots.txt' || p === '/sitemap.xml');
    const isStripeWebhook = m === 'POST' && (p === '/webhooks/stripe' || p === '/api/stripe/webhook');
    const isSelfAuthed = (p.startsWith('/__sandbox/') && p !== '/__sandbox/norulo-bench.js') || p === '/t' || p.startsWith('/t/');
    if (!isCrawlerPublic && !isStripeWebhook && !isSelfAuthed && !isEntryAuthed(h)) {
      return makeMockResponse({ error: 'Sandbox access is restricted to administrators.', code: 'sandbox_admin_only' }, { status: 403, headers: baseHeaders });
    }

    // Plugin UI host
    if (host === 'plugin-ui--sandbox.hearthcade.app') {
      if (p === '/robots.txt') {
        return makeMockResponse('User-agent: *\nDisallow: /\n', {
          status: 200,
          headers: { ...baseHeaders, 'content-type': 'text/plain; charset=utf-8' },
        });
      }
      if (p === '/plugin-ui/frame') {
        return makeMockResponse('<!doctype html><html><body>plugin frame</body></html>', {
          status: 200,
          headers: {
            ...baseHeaders,
            'content-type': 'text/html; charset=utf-8',
            'x-content-type-options': 'nosniff',
            'referrer-policy': 'no-referrer',
            'content-security-policy':
              "default-src 'none'; script-src 'unsafe-inline'; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors https://creator-sandbox.hearthcade.com",
          },
        });
      }
      return makeMockResponse('Not found', { status: 404, headers: baseHeaders });
    }

    // Wildcard game host
    if (host.endsWith('--sandbox.hearthcade.app')) {
      return makeMockResponse('Not found', { status: 404, headers: baseHeaders });
    }

    // Control API routes
    if (p === '/__sandbox/norulo-bench.js') {
      return makeMockResponse('window.__NORULO_SANDBOX_BENCH__ = { ready: true };', {
        status: 200,
        headers: { ...baseHeaders, 'content-type': 'application/javascript; charset=utf-8' },
      });
    }
    if (p.startsWith('/__sandbox/')) {
      if (!isControlAuthed(h)) return makeMockResponse({ error: 'unauthorized' }, { status: 401, headers: baseHeaders });
      if (p === '/__sandbox/health') {
        return makeMockResponse(
          {
            stage: 'sandbox',
            sentinel: '__SANDBOX_MOCK_SENTINEL__',
            currency: 'usd',
            payment_model: 'stripe_connect_direct',
            workers: { platform: true, assistant: true },
            tiers: {
              stripe: 'test',
              stripe_webhooks: { platform: true, connect: true, accounts: true },
            },
            send_email_bound: false,
            ai_bound: true,
            ai_gateway_id: 'hearthcade-sandbox',
            sandbox_real_ai_enabled: false,
            sandbox_real_ai_daily_limit: 25,
            sandbox_real_ai_used_today: 0,
            browser_bound: false,
            cf_api_token_set: false,
            problems: [],
          },
          { status: 200, headers: baseHeaders },
        );
      }
      if (p === '/__sandbox/faults' && m === 'GET') {
        return makeMockResponse({ faults: Object.fromEntries(activeFaults) }, { status: 200, headers: baseHeaders });
      }
      if (p === '/__sandbox/faults' && m === 'POST') {
        activeFaults.set(bodyJson.vendor, bodyJson.scenario);
        return makeMockResponse({ ok: true, vendor: bodyJson.vendor, scenario: bodyJson.scenario }, { status: 200, headers: baseHeaders });
      }
      if (p === '/__sandbox/faults' && m === 'DELETE') {
        activeFaults.clear();
        return makeMockResponse({ ok: true }, { status: 200, headers: baseHeaders });
      }
      if (p.startsWith('/__sandbox/faults/') && m === 'DELETE') {
        activeFaults.delete(decodeURIComponent(p.slice('/__sandbox/faults/'.length)));
        return makeMockResponse({ ok: true }, { status: 200, headers: baseHeaders });
      }
      if (p.startsWith('/__sandbox/inbox/')) {
        const ch = p.slice('/__sandbox/inbox/'.length);
        if (m === 'DELETE') {
          inbox[ch] = [];
          return makeMockResponse({ ok: true }, { status: 200, headers: baseHeaders });
        }
        return makeMockResponse({ items: inbox[ch] || [] }, { status: 200, headers: baseHeaders });
      }
      if (p === '/__sandbox/cron' && m === 'POST') {
        if (!validCrons.has(bodyJson?.cron)) return makeMockResponse({ error: 'unknown cron' }, { status: 400, headers: baseHeaders });
        return makeMockResponse({ ok: true, cron: bodyJson.cron, duration_ms: 4 }, { status: 200, headers: baseHeaders });
      }
      if (p === '/__sandbox/state' && m === 'GET') {
        return makeMockResponse(
          {
            prefix: u.searchParams.get('prefix') || '',
            users: deletedAccount ? 0 : 1,
            projects: 0,
            sessions: deletedAccount ? 0 : 1,
            faults: activeFaults.size,
            inboxes: 0,
          },
          { status: 200, headers: baseHeaders },
        );
      }
      if (p === '/__sandbox/state' && m === 'DELETE') {
        clearStateBody = bodyJson;
        deletedAccount = true;
        return makeMockResponse({ ok: true, deleted_users: 0, deleted_projects: 0, cleared_faults: 0, cleared_inboxes: 0 }, { status: 200, headers: baseHeaders });
      }
    }

    // Anti-indexing routes
    if (p === '/robots.txt') {
      return makeMockResponse('User-agent: *\nDisallow: /\n', {
        status: 200,
        headers: { ...baseHeaders, 'content-type': 'text/plain; charset=utf-8' },
      });
    }
    if (p === '/sitemap.xml' || /^\/google[0-9a-f]{16}\.html$/.test(p)) {
      return makeMockResponse('Not found', { status: 404, headers: { ...baseHeaders, 'cache-control': 'no-store' } });
    }

    // Static assets & SDK
    if (p === '/assets/app-deadbeef.js') {
      return makeMockResponse('console.log("ok");', {
        status: 200,
        headers: { ...baseHeaders, 'content-type': 'application/javascript', 'cache-control': 'public, max-age=31536000, immutable' },
      });
    }
    if (p === '/sdk/nonexistent-smoke.js') {
      return makeMockResponse('Not found', {
        status: 404,
        headers: { ...baseHeaders, 'access-control-allow-origin': '*' },
      });
    }
    if (p === '/__smoke_nonexistent_page__') {
      return makeMockResponse('Not found', { status: 404, headers: { ...baseHeaders, 'cache-control': 'no-store' } });
    }
    if (p === '/sdk/gcp.js') {
      return makeMockResponse('export const GCP = {};', {
        status: 200,
        headers: {
          ...baseHeaders,
          'content-type': 'application/javascript',
          'access-control-allow-origin': '*',
          'cross-origin-resource-policy': 'cross-origin',
        },
      });
    }

    // Redirect Play /plugin-ui/frame -> sandbox plugin-ui host
    if (p === '/plugin-ui/frame') {
      return makeMockResponse('', {
        status: 302,
        headers: { ...baseHeaders, location: 'https://plugin-ui--sandbox.hearthcade.app/plugin-ui/frame' },
      });
    }

    // Admin host checks
    if (host === 'admin-sandbox.hearthcade.com') {
      if (p === '/') {
        return makeMockResponse('<!doctype html><html data-site="admin"><head><meta name="robots" content="noindex, nofollow"></head><body>admin</body></html>', {
          status: 200,
          headers: {
            ...baseHeaders,
            'content-type': 'text/html; charset=utf-8',
            'x-frame-options': 'DENY',
            'content-security-policy': "frame-ancestors 'none'",
            'x-content-type-options': 'nosniff',
            'referrer-policy': 'no-referrer',
            'strict-transport-security': 'max-age=31536000; includeSubDomains',
            'cache-control': 'no-store',
          },
        });
      }
      if (p === '/api/admin/overview') return makeMockResponse({ error: 'Sign in first.' }, { status: 401, headers: baseHeaders });
      if (p === '/api/me') return makeMockResponse({ user: null }, { status: 200, headers: baseHeaders });
      return makeMockResponse({ error: 'Not found' }, { status: 404, headers: baseHeaders });
    }

    // Assistant middleware enforcement
    if (h.get('x-hearthcade-assistant')) {
      if (m !== 'GET' && m !== 'HEAD') {
        return makeMockResponse({ error: 'read-only', code: 'assistant_read_only' }, { status: 403, headers: baseHeaders });
      }
      if (h.get('x-hearthcade-assistant') !== 'creator' && /^\/api\/(?:console|admin|norulo|collab)(?:\/|$)/.test(p)) {
        return makeMockResponse({ error: 'scope', code: 'assistant_scope' }, { status: 403, headers: baseHeaders });
      }
    }

    // Admin anti-discovery on Play/Creator
    if (p.startsWith('/api/admin/') || p.startsWith('/api/v1/admin/')) {
      return makeMockResponse({ error: 'Not found' }, { status: 404, headers: baseHeaders });
    }
    if (p === '/admin') {
      return makeMockResponse('<!doctype html><html><body>not found</body></html>', { status: 404, headers: baseHeaders });
    }

    // Root HTML for Play & Creator
    if (p === '/') {
      const site = host === 'creator-sandbox.hearthcade.com' ? 'creator' : 'play';
      return makeMockResponse(
        `<!doctype html><html data-site="${site}"><head><meta name="robots" content="noindex, nofollow"><script src="/assets/app-deadbeef.js"></script></head><body>${site}</body></html>`,
        {
          status: 200,
          headers: {
            ...baseHeaders,
            'content-type': 'text/html; charset=utf-8',
            'content-security-policy': "frame-ancestors 'self'",
            'x-frame-options': 'SAMEORIGIN',
            'origin-agent-cluster': '?1',
            'x-content-type-options': 'nosniff',
            'strict-transport-security': 'max-age=31536000',
          },
        },
      );
    }

    // Migrated /t/ routes (Connect + USD)
    if (p === '/t/env') {
      if (h.get('x-paytest-key') !== PAYTEST) return makeMockResponse({ error: 'need key' }, { status: 401, headers: baseHeaders });
      return makeMockResponse(
        {
          sandbox_only: true,
          problem: null,
          currency: 'usd',
          payment_model: 'stripe_connect_direct',
          stripe: { key_mode: 'test', livemode: false },
          webhooks: { platform: true, connect: true, accounts: true },
          origins: { play: cfg.playOrigin, creator: cfg.creatorOrigin, admin: cfg.adminOrigin },
        },
        { status: 200, headers: baseHeaders },
      );
    }
    if (p === '/t/ai' && m === 'POST') {
      if (h.get('x-paytest-key') !== PAYTEST) return makeMockResponse({ error: 'need key' }, { status: 401, headers: baseHeaders });
      const f = faultFor('ai', h);
      if (f && f !== 'ok_mock') return makeMockResponse({ result: { error: `mock ai fault ${f}` } }, { status: 200, headers: baseHeaders });
      return makeMockResponse({ result: 'mock ai hello', gateway: 'hearthcade-sandbox' }, { status: 200, headers: baseHeaders });
    }

    // OAuth & MCP
    if (p === '/mcp') {
      return makeMockResponse(
        { error: 'invalid_token', how_to_connect: { example: `curl ${cfg.playOrigin}/oauth/device` } },
        {
          status: 401,
          headers: {
            ...baseHeaders,
            'www-authenticate': `Bearer resource_metadata="${cfg.playOrigin}/.well-known/oauth-protected-resource/mcp"`,
          },
        },
      );
    }
    if (p === '/.well-known/oauth-protected-resource') {
      return makeMockResponse('Not found', { status: 404, headers: baseHeaders });
    }
    if (p === '/.well-known/oauth-protected-resource/mcp') {
      return makeMockResponse({ resource: `${cfg.playOrigin}/mcp`, authorization_servers: [cfg.playOrigin] }, { status: 200, headers: baseHeaders });
    }
    if (p === '/.well-known/oauth-authorization-server') {
      return makeMockResponse(
        {
          issuer: cfg.playOrigin,
          authorization_endpoint: `${cfg.playOrigin}/authorize`,
          token_endpoint: `${cfg.playOrigin}/oauth/token`,
          registration_endpoint: `${cfg.playOrigin}/oauth/register`,
          device_authorization_endpoint: `${cfg.playOrigin}/oauth/device`,
          grant_types_supported: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:device_code'],
        },
        { status: 200, headers: baseHeaders },
      );
    }
    if (p === '/oauth/register' && m === 'POST') {
      return makeMockResponse({ error: 'invalid_redirect_uri' }, { status: 400, headers: baseHeaders });
    }
    if (p === '/oauth/norulo' && m === 'POST') {
      const form = new URLSearchParams(bodyText);
      if (form.get('grant_type') !== 'urn:ietf:params:oauth:grant-type:token-exchange') {
        return makeMockResponse({ error: 'unsupported_grant_type' }, { status: 400, headers: baseHeaders });
      }
      return makeMockResponse({ error: 'invalid_grant' }, { status: 400, headers: baseHeaders });
    }

    // Removed legacy vendor webhook paths MUST return 404
    if (REMOVED_LEGACY_WEBHOOK_PATHS.includes(p)) {
      return makeMockResponse({ error: 'Not found', code: 'not_found' }, { status: 404, headers: baseHeaders });
    }

    // Tier-1 Stripe Connect 3-endpoint Webhook (mirrors src/routes/api/webhooks.ts & src/stripe.ts)
    if (p === '/webhooks/stripe' || p === '/api/stripe/webhook') {
      if (Buffer.byteLength(bodyText) > MAX_WEBHOOK_BYTES) {
        return makeMockResponse({ code: 'too_large' }, { status: 413, headers: baseHeaders });
      }
      const sig = h.get('stripe-signature') || '';
      const ts = Number((sig.match(/t=(\d+)/) || [])[1]);
      const nowSec = Math.floor(Date.now() / 1000);
      if (!ts || !/,v1=[0-9a-f]{64}/.test(sig) || Math.abs(nowSec - ts) > 300) {
        return makeMockResponse({ error: 'bad signature timestamp' }, { status: 400, headers: baseHeaders });
      }
      let matchedSource = null;
      for (const [sec, src] of stripeSecrets) {
        if (sig === signStripePayload(sec, bodyText, ts)) {
          matchedSource = src;
          break;
        }
      }
      if (!matchedSource || !bodyJson) {
        return makeMockResponse({ error: 'bad signature' }, { status: 400, headers: baseHeaders });
      }
      if (bodyJson.livemode === true) {
        return makeMockResponse({ received: true, ignored: 'mode' }, { status: 200, headers: baseHeaders });
      }
      if (String(bodyJson.type || '').startsWith('v2.core.account')) {
        if (matchedSource !== 'accounts') {
          return makeMockResponse({ received: true, ignored: 'endpoint' }, { status: 200, headers: baseHeaders });
        }
        const id = bodyJson.related_object?.type === 'v2.core.account' ? bodyJson.related_object.id : null;
        if (!/^acct_[A-Za-z0-9]+$/.test(String(id || '')) || id === UNKNOWN_CONNECT_ACCOUNT_ID) {
          return makeMockResponse({ received: true, ignored: 'account' }, { status: 200, headers: baseHeaders });
        }
        return makeMockResponse({ received: true }, { status: 200, headers: baseHeaders });
      }
      const account = bodyJson.account ? String(bodyJson.account) : null;
      const validAcct = account ? /^acct_[A-Za-z0-9]+$/.test(account) : false;
      if (account ? matchedSource !== 'connect' || !validAcct : matchedSource !== 'platform') {
        return makeMockResponse({ received: true, ignored: 'endpoint' }, { status: 200, headers: baseHeaders });
      }
      if (account) {
        return makeMockResponse({ received: true, ignored: 'account' }, { status: 200, headers: baseHeaders });
      }
      return makeMockResponse({ received: true }, { status: 200, headers: baseHeaders });
    }

    // Desktop updater (Tier 2)
    if (p === '/download/desktop/info.json') {
      const f = faultFor('desktop', h);
      return makeMockResponse(f && f !== 'ok' ? { available: false } : { available: true, version: '9.9.9-sandbox' }, { status: 200, headers: baseHeaders });
    }
    if (p === '/download/desktop/latest.json') {
      const f = faultFor('desktop', h);
      return f && f !== 'ok'
        ? makeMockResponse(null, { status: 204, headers: baseHeaders })
        : makeMockResponse({ version: '9.9.9-sandbox' }, { status: 200, headers: baseHeaders });
    }

    // Auth / Session / Handoff / Account / Ads / Console / Assistant
    const hasHostSession = (h.get('cookie') || '').includes('__Host-gcp_session=sbx_valid');
    if (p === '/api/config') {
      return makeMockResponse(
        {
          currency: 'usd',
          payments: true,
          settings: { usd_prices_confirmed: true },
          origins: { play: cfg.playOrigin, creator: cfg.creatorOrigin },
        },
        { status: 200, headers: baseHeaders },
      );
    }
    if (p === '/api/me') {
      return makeMockResponse(
        { user: hasHostSession ? { id: 'u_smoke', email: inbox.email[0]?.to || 'smoke@example.com' } : null },
        { status: 200, headers: baseHeaders },
      );
    }
    if (p === '/api/ads/choice' && m === 'POST') {
      return makeMockResponse(
        { choice: 'no' },
        {
          status: 200,
          headers: baseHeaders,
          setCookies: ['__Host-gcp_ads=no; Path=/; HttpOnly; SameSite=Lax; Max-Age=2419200; Secure'],
        },
      );
    }
    if (p === '/api/console/projects' || p === '/api/assistant/sessions') {
      return makeMockResponse({ error: 'Sign in first.' }, { status: 401, headers: baseHeaders });
    }
    if (p === '/api/auth/signup' && m === 'POST') {
      const f = faultFor('email', h);
      if (f && f !== 'ok') return makeMockResponse({ error: 'email failed', code: 'email_failed' }, { status: 503, headers: baseHeaders });
      inbox.email.push({ to: bodyJson.email, subject: 'Verify', text: `Link: ${cfg.playOrigin}/verify?token=tok_smoke_123` });
      return makeMockResponse({ ok: true }, { status: 200, headers: baseHeaders });
    }
    if (p === '/api/auth/signup/confirm' && m === 'POST') {
      return makeMockResponse(
        { ok: true },
        {
          status: 200,
          headers: baseHeaders,
          setCookies: ['__Host-gcp_session=sbx_valid; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000; Secure'],
        },
      );
    }
    if (p === '/api/auth/handoff' && m === 'POST') {
      return makeMockResponse({ code: 'handoff_code_123' }, { status: 200, headers: baseHeaders });
    }
    if (p === '/api/auth/handoff/redeem' && m === 'POST') {
      return makeMockResponse(
        { ok: true, signed_in: true, carried: true },
        {
          status: 200,
          headers: baseHeaders,
          setCookies: ['__Host-gcp_session=sbx_valid; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000; Secure'],
        },
      );
    }
    if (p === '/api/account/delete' && m === 'POST') {
      deletedAccount = true;
      return makeMockResponse({ ok: true }, { status: 200, headers: baseHeaders });
    }
    if (p === '/api/norulo/session' && m === 'POST') {
      const f = faultFor('norulo', h);
      if (f && f !== 'ok') return makeMockResponse({ error: 'upstream', code: 'upstream' }, { status: 502, headers: baseHeaders });
      return makeMockResponse(
        { client_secret: 'sbx_cs_123', publishable_key: 'pk_test_sandbox', sdk: '/__sandbox/norulo-bench.js' },
        { status: 200, headers: baseHeaders },
      );
    }
    if (p === '/api/social/party/ice') {
      const f = faultFor('turn', h);
      const servers = [{ urls: ['stun:stun.cloudflare.com:3478'] }];
      if (!f || f === 'ok') servers.push({ urls: ['turn:sandbox-mock.invalid:3478'], username: 'sbx', credential: 'sbx' });
      return makeMockResponse({ iceServers: servers }, { status: 200, headers: baseHeaders });
    }
    if (p === '/api/copyright/notices' && m === 'POST') {
      if (!bodyJson?.turnstile_token) return makeMockResponse({ error: 'challenge', code: 'turnstile_required' }, { status: 400, headers: baseHeaders });
      const f = faultFor('turnstile', h);
      if (f && f !== 'ok') return makeMockResponse({ error: 'failed', code: 'turnstile_failed' }, { status: 403, headers: baseHeaders });
      return makeMockResponse({ error: 'missing notice details', code: 'bad_request' }, { status: 400, headers: baseHeaders });
    }
    if (p === '/api/push/key') {
      return makeMockResponse({ key: 'B'.repeat(64) }, { status: 200, headers: baseHeaders });
    }
    if (p === '/api/push/subscribe' && m === 'POST') {
      pushSubs.add(bodyJson.subscription.endpoint);
      return makeMockResponse({ ok: true }, { status: 200, headers: baseHeaders });
    }
    if (p === '/api/push/state' && m === 'POST') {
      return makeMockResponse({ subscribed: pushSubs.has(bodyJson.endpoint) }, { status: 200, headers: baseHeaders });
    }
    if (p === '/api/push/test' && m === 'POST') {
      const f = faultFor('push', h);
      if (f === '410') {
        pushSubs.delete(bodyJson.endpoint);
        return makeMockResponse({ sent: false }, { status: 200, headers: baseHeaders });
      }
      if (f && f !== 'ok') return makeMockResponse({ sent: false }, { status: 200, headers: baseHeaders });
      inbox.push.push({ endpoint: bodyJson.endpoint, status: 201 });
      return makeMockResponse({ sent: true }, { status: 200, headers: baseHeaders });
    }

    return makeMockResponse({ error: 'unhandled mock route', path: p, host }, { status: 404, headers: baseHeaders });
  };

  const http = createHttpClient(cfg, mockFetch);
  const control = createControlClient(http, cfg);

  const s1 = await runHostsSeo({ config: cfg, http, quiet: true });
  assert.equal(s1.failed, 0, `hosts-seo failures: ${JSON.stringify(s1.checks.filter((c) => c.status === 'fail'))}`);
  assert.equal(s1.passed, 36, `expected all 36 hosts-seo checks to pass, got ${s1.passed}`);

  const s2 = await runPlatformBindings({ config: cfg, http, control, quiet: true });
  assert.equal(s2.failed, 0, `platform-bindings failures: ${JSON.stringify(s2.checks.filter((c) => c.status === 'fail'))}`);
  assert.ok(s2.passed >= 16, `expected >=16 platform-bindings checks, got ${s2.passed}`);

  const s3 = await runTier1Webhooks({ config: cfg, http, quiet: true });
  assert.equal(s3.failed, 0, `tier1-webhooks failures: ${JSON.stringify(s3.checks.filter((c) => c.status === 'fail'))}`);
  // 6 removed legacy 404 + 12 Stripe negative (6 canonical + 6 legacy) + 9 signed Connect endpoint-mixup + 1 Admin 404 = 28
  assert.equal(s3.passed, 28, `expected 28 tier1-webhooks checks (incl. all 3 Connect webhook secrets), got ${s3.passed}`);

  const s4 = await runTier2Faults({ config: cfg, http, control, quiet: true });
  assert.equal(s4.failed, 0, `tier2-faults failures: ${JSON.stringify(s4.checks.filter((c) => c.status === 'fail'))}`);
  assert.ok(s4.passed >= 13, `expected >=13 tier2-faults checks across 8 Tier-2 adapters, got ${s4.passed}`);
  assert.equal(activeFaults.size, 0, 'all faults must be cleared in finally');
  assert.equal(deletedAccount, true, 'ephemeral smoke account must be deleted in finally');
  assert.ok(clearStateBody && typeof clearStateBody === 'object', 'DELETE /__sandbox/state must receive JSON body');
  assert.ok(
    Array.isArray(clearStateBody.user_ids) && clearStateBody.user_ids.includes('u_smoke'),
    `DELETE /__sandbox/state must include smoke user_ids to purge GDPR tombstone, got ${JSON.stringify(clearStateBody)}`,
  );
  assert.match(String(clearStateBody.prefix || ''), /^sbx_smoke_/);
});

test('negative regression: /__sandbox/health rejects legacy vendor tiers, GBP, or live Stripe', async () => {
  const cfg = resolveConfig({ SANDBOX_CONTROL_TOKEN: 'sbx_unit_ctrl_token_0123456789', SANDBOX_SMOKE_RETRIES: '0' });
  const baseHeaders = { 'x-robots-tag': 'noindex, nofollow' };
  const badHealthPayloads = [
    {
      label: 'reintroduced wise tier',
      body: {
        stage: 'sandbox',
        currency: 'usd',
        payment_model: 'stripe_connect_direct',
        workers: { platform: true, assistant: true },
        tiers: { stripe: 'test', stripe_webhooks: { platform: true, connect: true, accounts: true }, wise: 'sandbox' },
        send_email_bound: false,
        cf_api_token_set: false,
      },
    },
    {
      label: 'GBP currency regression',
      body: {
        stage: 'sandbox',
        currency: 'gbp',
        payment_model: 'stripe_connect_direct',
        workers: { platform: true, assistant: true },
        tiers: { stripe: 'test', stripe_webhooks: { platform: true, connect: true, accounts: true } },
        send_email_bound: false,
        cf_api_token_set: false,
      },
    },
    {
      label: 'live stripe key in sandbox',
      body: {
        stage: 'sandbox',
        currency: 'usd',
        payment_model: 'stripe_connect_direct',
        workers: { platform: true, assistant: true },
        tiers: { stripe: 'live', stripe_webhooks: { platform: true, connect: true, accounts: true } },
        send_email_bound: false,
        ai_bound: false,
        browser_bound: false,
        cf_api_token_set: false,
      },
    },
    {
      label: 'billable AI bound in sandbox',
      body: {
        stage: 'sandbox',
        currency: 'usd',
        payment_model: 'stripe_connect_direct',
        workers: { platform: true, assistant: true },
        tiers: { stripe: 'test', stripe_webhooks: { platform: true, connect: true, accounts: true } },
        send_email_bound: false,
        ai_bound: true,
        browser_bound: false,
        cf_api_token_set: false,
      },
    },
    {
      label: 'billable Browser bound in sandbox',
      body: {
        stage: 'sandbox',
        currency: 'usd',
        payment_model: 'stripe_connect_direct',
        workers: { platform: true, assistant: true },
        tiers: { stripe: 'test', stripe_webhooks: { platform: true, connect: true, accounts: true } },
        send_email_bound: false,
        ai_bound: false,
        browser_bound: true,
        cf_api_token_set: false,
      },
    },
  ];

  for (const { label, body } of badHealthPayloads) {
    const http = createHttpClient(cfg, async (rawUrl) => {
      const p = new URL(rawUrl).pathname;
      if (p === '/__sandbox/health') return makeMockResponse(body, { status: 200, headers: baseHeaders });
      return makeMockResponse({ error: 'stub' }, { status: 404, headers: baseHeaders });
    });
    const control = createControlClient(http, cfg);
    const res = await runPlatformBindings({ config: cfg, http, control, quiet: true });
    const healthCheck = res.checks.find((c) => c.name.includes('Connect+USD'));
    assert.equal(healthCheck?.status, 'fail', `Expected /__sandbox/health check to fail on ${label}`);
  }
});

test('negative regression: tier1-webhooks fails if removed legacy webhook returns non-404 or endpoint mixup is accepted', async () => {
  const cfg = resolveConfig({
    STRIPE_WEBHOOK_SECRET: 'whsec_platform',
    STRIPE_CONNECT_WEBHOOK_SECRET: 'whsec_connect',
    STRIPE_ACCOUNTS_WEBHOOK_SECRET: 'whsec_accounts',
    SANDBOX_SMOKE_RETRIES: '0',
  });
  const baseHeaders = { 'x-robots-tag': 'noindex, nofollow' };
  const http = createHttpClient(cfg, async (rawUrl) => {
    const p = new URL(rawUrl).pathname;
    // Simulate a broken legacy webhook still returning 400 instead of 404
    if (p === '/webhooks/wise') return makeMockResponse({ error: 'still alive' }, { status: 400, headers: baseHeaders });
    // Simulate broken endpoint mixup returning { received: true } instead of ignored: 'endpoint'
    if (p === '/webhooks/stripe') return makeMockResponse({ received: true }, { status: 200, headers: baseHeaders });
    return makeMockResponse({ error: 'not found' }, { status: 404, headers: baseHeaders });
  });
  const res = await runTier1Webhooks({ config: cfg, http, quiet: true });
  const wiseCheck = res.checks.find((c) => c.name.includes('/webhooks/wise'));
  const mixupCheck = res.checks.find((c) => c.name.includes('connected event.account mixup'));
  assert.equal(wiseCheck?.status, 'fail', 'Expected /webhooks/wise 400 to fail the 404 removal check');
  assert.equal(mixupCheck?.status, 'fail', 'Expected missing ignored:"endpoint" to fail the mixup check');
});

test('module contracts cover 4 suites, 5 crons, Stripe Connect 3-endpoint webhooks (zero legacy), and 8 Tier-2 vendors', () => {
  assert.deepEqual(
    SUITES.map((s) => s.name),
    ['hosts-seo', 'platform-bindings', 'tier1-webhooks', 'tier2-faults'],
  );
  assert.equal(HOSTS_SEO_CONTRACT.requiredRobotsTag, 'noindex, nofollow');
  assert.equal(HOSTS_SEO_CONTRACT.missingSdkPath, '/sdk/nonexistent-smoke.js');
  assert.equal(HOSTS_SEO_CONTRACT.unknownRoutePath, '/__smoke_nonexistent_page__');
  assert.deepEqual(PLATFORM_BINDINGS_CONTRACT.wellKnownProtectedPaths, ['/.well-known/oauth-protected-resource/mcp']);
  assert.equal(PLATFORM_BINDINGS_CONTRACT.expectedCurrency, 'usd');
  assert.equal(PLATFORM_BINDINGS_CONTRACT.expectedPaymentModel, 'stripe_connect_direct');
  assert.deepEqual(PLATFORM_BINDINGS_CONTRACT.stripeWebhookEndpoints, ['platform', 'connect', 'accounts']);
  assert.equal(PLATFORM_BINDINGS_CONTRACT.cronLanes.length, 5);
  assert.equal(TIER1_WEBHOOK_CONTRACT.providers.length, 1);
  assert.equal(TIER1_WEBHOOK_CONTRACT.providers[0].name, 'stripe');
  assert.deepEqual(TIER1_WEBHOOK_CONTRACT.endpoints, ['platform', 'connect', 'accounts']);
  assert.equal(TIER1_WEBHOOK_CONTRACT.removedLegacyPaths.length, 6);
  assert.match(UNKNOWN_CONNECT_ACCOUNT_ID, /^acct_[A-Za-z0-9]+$/);
  assert.equal(TIER2_VENDORS.length, 8);
  assert.equal(TIER2_FAULT_MATRIX.sanctions, undefined);
  for (const v of ['desktop', 'email', 'norulo', 'ads', 'turnstile', 'turn', 'push', 'ai']) {
    assert.ok(TIER2_FAULT_MATRIX[v], `missing Tier-2 vendor ${v}`);
  }
});

test('--self-test passes offline via direct API and CLI subprocess; prod target CLI exits with code 2', async () => {
  const direct = await runSelfTest({ quiet: true });
  assert.equal(direct.failed, 0);
  assert.ok(direct.passed >= 6);

  const codeSelf = await runMain(['--self-test', '--json'], {});
  assert.equal(codeSelf, 0);

  const cliSelf = spawnSync(process.execPath, [RUN_SCRIPT, '--self-test', '--json'], { encoding: 'utf8' });
  assert.equal(cliSelf.status, 0, `CLI --self-test failed: ${cliSelf.stderr}`);
  const parsed = JSON.parse(cliSelf.stdout);
  assert.equal(parsed.mode, 'self-test');
  assert.equal(parsed.failed, 0);
  assert.ok(parsed.passed >= 6);

  // Prod-host CLI override MUST exit with code 2
  for (const args of [
    ['--play', 'https://hearthcade.com'],
    ['--creator', 'https://creator.hearthcade.com'],
    ['--admin', 'https://admin.hearthcade.com'],
    ['--plugin-ui', 'https://plugin-ui.hearthcade.app'],
    ['--play', 'https://gcp-staging.sanchai-a65.workers.dev'],
  ]) {
    const res = spawnSync(process.execPath, [RUN_SCRIPT, ...args], { encoding: 'utf8' });
    assert.equal(res.status, PROD_GUARD_EXIT_CODE, `Expected exit code 2 for ${args.join(' ')}, got ${res.status}: ${res.stderr}`);
    assert.match(res.stderr, /\[PROD-GUARD\]/);
  }
});

test('scripts/smoke-sandbox.sh uses LF endings, enables NODE_USE_ENV_PROXY, guards prod hosts/IDs, and has zero Wise/TaxBandits refs', () => {
  const sh = readFileSync(SH_SCRIPT, 'utf8');
  assert.ok(!sh.includes('\r'), 'scripts/smoke-sandbox.sh must use LF line endings (zero CR bytes) for cross-platform bash compatibility');
  assert.match(sh, /^#!\/usr\/bin\/env bash\n/);
  assert.match(sh, /NODE_USE_ENV_PROXY/);
  assert.match(sh, /PROD_GUARD_EXIT=2/);
  assert.match(sh, /hearthcade\.com/);
  assert.match(sh, /gcp-staging/);
  assert.match(sh, /111e0b7d-ed5f-4e81-97bd-8ba0444e54bf/);
  assert.match(sh, /tests\/sandbox-smoke\/run\.mjs/);
  assert.ok(!/WISE_API_BASE|TAXBANDITS_ENV|DIDIT/i.test(sh), 'scripts/smoke-sandbox.sh must not reference removed Wise/Didit/TaxBandits vars');
});

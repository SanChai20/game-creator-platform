// Offline unit tests for the Persistent Mirror Sandbox E2E suite (Track 3 — Stripe Connect + USD).
// Runs automatically under `npm test` with zero external network dependencies.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ALL_FAULT_VENDORS,
  CleanupVerificationError,
  DISPLAY_NAME_MAX,
  DISPLAY_NAME_MIN,
  INBOX_CHANNELS,
  PROD_GUARD_EXIT_CODE,
  ProdGuardError,
  ROOM_MAX,
  RUN_ID_RE,
  SANDBOX_DEFAULTS,
  SLUG_MAX,
  assertNoLiveSecretsOrIds,
  assertSandboxOrigins,
  createCleanupLedger,
  createControlClient,
  createHttpClient,
  createRunIdentity,
  estimateServerClockSkewMs,
  fetchTextWithTransportRetry,
  isTransientTransportError,
  makePkce,
  makePushSubscription,
  parseSseEvents,
  pinStableIpFamily,
  planCleanupSteps,
  resolveSandboxConfig,
  signNoruloAssertion,
  signStripeWebhook,
  totpAtStep,
  totpNow,
  validateSandboxOrigin,
  waitForSafeTotpBaseStep,
} from './sandbox-e2e/lib.mjs';
import { SUITES, parseCliArgs, runLiveE2e, runSelfTest } from './sandbox-e2e/run.mjs';
import { assertGameHostCookies, buildCreateProjectArgs, buildMinimalGameFiles } from './sandbox-e2e/creator-game-host.mjs';
import {
  REMOVED_LEGACY_ROUTES,
  REMOVED_LEGACY_TIER_KEYS,
  assertConnectSandboxHealth,
  assertUsdLicenseResponse,
  runCommercePayoutsSuite,
} from './sandbox-e2e/commerce-payouts.mjs';
import { THIRD_PARTY_FAULT_MATRIX } from './sandbox-e2e/third-parties.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

test('prod-host guard: accepts valid sandbox origins and rejects prod, non---sandbox .hearthcade.app, and gcp-staging*', () => {
  const valid = assertSandboxOrigins(SANDBOX_DEFAULTS);
  assert.equal(valid.play, 'https://sandbox.hearthcade.com');
  assert.equal(valid.creator, 'https://creator-sandbox.hearthcade.com');
  assert.equal(valid.admin, 'https://admin-sandbox.hearthcade.com');
  assert.equal(valid.pluginUiOrigin, 'https://plugin-ui--sandbox.hearthcade.app');

  assert.equal(
    validateSandboxOrigin('https://gcp-ab12cd34-preview--sandbox.hearthcade.app/index.html', 'preview'),
    'https://gcp-ab12cd34-preview--sandbox.hearthcade.app',
  );
  assert.equal(
    validateSandboxOrigin('https://gcp-ab12cd34-live--sandbox.hearthcade.app/', 'live'),
    'https://gcp-ab12cd34-live--sandbox.hearthcade.app',
  );

  const forbidden = [
    'https://hearthcade.com',
    'https://HEARTHCADE.COM',
    'https://hearthcade.com.',
    'https://www.hearthcade.com',
    'https://creator.hearthcade.com',
    'https://admin.hearthcade.com',
    'https://staging.hearthcade.com',
    'https://hearthcade.app',
    'https://gcp-abc12345-live.hearthcade.app',
    'https://gcp-abc12345-preview.hearthcade.app',
    'https://plugin-ui.hearthcade.app',
    'https://nested.gcp-abc12345-live--sandbox.hearthcade.app',
    'https://gcp-staging.sanchai-a65.workers.dev',
    'https://gcp-staging-2.sanchai-a65.workers.dev',
    'https://foo.gcp-staging.workers.dev',
    'http://sandbox.hearthcade.com',
    'ftp://sandbox.hearthcade.com',
    'not-a-url',
    '',
  ];
  for (const target of forbidden) {
    assert.throws(
      () => validateSandboxOrigin(target, 'test-target'),
      (err) => err instanceof ProdGuardError && err.exitCode === PROD_GUARD_EXIT_CODE && err.code === 'PROD_GUARD_VIOLATION',
      `Expected ProdGuardError(exitCode=2) for "${target}"`,
    );
  }

  assert.throws(
    () => assertSandboxOrigins({ ...SANDBOX_DEFAULTS, gameHostSuffix: '' }),
    (err) => err instanceof ProdGuardError && err.exitCode === PROD_GUARD_EXIT_CODE,
  );
  assert.throws(
    () => assertSandboxOrigins({ ...SANDBOX_DEFAULTS, gameHost: 'evil.example' }),
    (err) => err instanceof ProdGuardError && err.exitCode === PROD_GUARD_EXIT_CODE,
  );
});

test('prod-host guard: rejects live Stripe keys and prod/paytest CF resource IDs; resolves 3 Connect webhook secrets', () => {
  const badEnvs = [
    { STRIPE_SECRET_KEY: 'sk_live_51abcdef' },
    { STRIPE_SECRET_KEY: 'rk_live_51abcdef' },
    { SANDBOX_DB_ID: '111e0b7d-ed5f-4e81-97bd-8ba0444e54bf' },
    { SANDBOX_DB_ID: '9515f845-fe1a-4f43-879a-e0ae9761fda1' },
    { SANDBOX_KV_ID: 'd573f7e6dbe34a35993fd1ac678687c0' },
    { SANDBOX_KV_ID: '64f5549cd4be46db9a7d80f9cbb45be4' },
    { SANDBOX_BUCKET: 'gcp-games' },
    { SANDBOX_BUCKET: 'gcp-staging-games' },
  ];
  for (const env of badEnvs) {
    assert.throws(
      () => assertNoLiveSecretsOrIds(env),
      (err) => err instanceof ProdGuardError && err.exitCode === PROD_GUARD_EXIT_CODE,
      `Expected ProdGuardError for ${JSON.stringify(env)}`,
    );
  }

  // Safe test/sandbox env passes cleanly and parses all 3 Stripe Connect webhook secrets
  assert.doesNotThrow(() =>
    assertNoLiveSecretsOrIds({
      STRIPE_SECRET_KEY: 'sk_test_sandbox_ok',
      SANDBOX_BUCKET: 'gcp-sandbox-games',
    }),
  );

  const cfg = resolveSandboxConfig({
    STRIPE_WEBHOOK_SECRET: 'whsec_platform_123',
    STRIPE_CONNECT_WEBHOOK_SECRET: 'whsec_connect_456',
    STRIPE_ACCOUNTS_WEBHOOK_SECRET: 'whsec_accounts_789',
  });
  assert.equal(cfg.stripeWebhookSecret, 'whsec_platform_123');
  assert.equal(cfg.stripeConnectWebhookSecret, 'whsec_connect_456');
  assert.equal(cfg.stripeAccountsWebhookSecret, 'whsec_accounts_789');
  assert.equal('diditWebhookSecret' in cfg, false);
  assert.equal('taxbanditsClientId' in cfg, false);
  assert.equal('taxbanditsClientSecret' in cfg, false);
});

test('CLI subprocess exits with code 2 when given a production or gcp-staging origin', () => {
  for (const badOrigin of [
    'https://hearthcade.com',
    'https://creator.hearthcade.com',
    'https://gcp-staging.sanchai-a65.workers.dev',
  ]) {
    const r = spawnSync(process.execPath, ['scripts/e2e/sandbox-full.mjs'], {
      cwd: root,
      env: { ...process.env, SANDBOX_PLAY_ORIGIN: badOrigin },
      encoding: 'utf8',
    });
    assert.equal(r.status, PROD_GUARD_EXIT_CODE, `Expected exit code 2 for ${badOrigin}, got ${r.status}: ${r.stderr}`);
    assert.match(r.stderr, /PROD GUARD REFUSED/);
  }
});

test('unique run-ID tagging: prefix format, isolation across runs, emails, slugs, keys, and belongsToRun', () => {
  const a = createRunIdentity();
  const b = createRunIdentity();
  assert.match(a.id, RUN_ID_RE);
  assert.match(b.id, RUN_ID_RE);
  assert.notEqual(a.id, b.id);

  assert.match(a.email('creator'), new RegExp(`^${a.id}_creator@sandbox-e2e\\.invalid$`));
  assert.match(a.email('alt', 'example.com'), new RegExp(`^${a.id}_alt@example\\.com$`));
  assert.ok(a.slug('My Game!').startsWith(`${a.slugPrefix}-my-game`));
  assert.ok(a.slug('extremely-long-game-title-that-exceeds-limits').length <= SLUG_MAX);
  assert.ok(a.projectTitle('Arena').startsWith(a.id) && a.projectTitle('Arena').length <= 80);
  assert.ok(a.kvKey('state').startsWith(`${a.id}:state`));
  assert.ok(a.r2Key('build').startsWith(`${a.id}/build`));
  assert.ok(a.room('Lobby').startsWith(`${a.slugPrefix}-lobby`));
  assert.ok(a.room('extremely-long-room-name-for-sandbox').length <= ROOM_MAX);

  assert.equal(a.belongsToRun(a.email('creator')), true);
  assert.equal(a.belongsToRun(a.slug('arena')), true);
  assert.equal(a.belongsToRun(b.email('creator')), false);
  assert.equal(a.belongsToRun('unrelated@hearthcade.com'), false);
});

test('signup displayName is ALWAYS 2..16 characters across all roles, long tags, empty tags, and punctuation', () => {
  const run = createRunIdentity(1798215625000, 'c5f4d276');
  const tags = [
    undefined,
    '',
    'a',
    'auth',
    'creator',
    'player',
    'buyer',
    'tp_user',
    'mailok',
    'suppressed',
    'ads_bisect1',
    'ads_err_timeout',
    'extremely_long_role_name_exceeding_sixteen_chars',
    '!!!@@@###',
    '🎮player-name',
  ];
  for (const tag of tags) {
    const name = run.displayName(tag);
    const len = Array.from(name.normalize('NFC')).length;
    assert.ok(
      len >= DISPLAY_NAME_MIN && len <= DISPLAY_NAME_MAX,
      `displayName(${JSON.stringify(tag)}) -> "${name}" has length ${len}, outside ${DISPLAY_NAME_MIN}..${DISPLAY_NAME_MAX}`,
    );
    assert.match(name, /^[A-Za-z0-9]+$/, `displayName(${JSON.stringify(tag)}) -> "${name}" must be clean alphanumeric`);
  }
  assert.notEqual(run.displayName('creator'), run.displayName('player'));
  assert.ok(run.email('creator').startsWith(`${run.id}_creator@sandbox-e2e.invalid`));
});

test('cleanup plan invariants: LIFO ordering, full teardown, state delete, and zero-residue verification', () => {
  const run = createRunIdentity(1798200000000, 'deadbeef');
  const ledger = createCleanupLedger(run);
  ledger.addSocket({ readyState: 3, close() {} }, 'sock-1');
  ledger.addSocket({ readyState: 3, close() {} }, 'sock-2');
  ledger.addPushSubscription({}, 'https://fcm.googleapis.com/fcm/send/ep1');
  ledger.addAssistantSession({}, 'as_0123456789abcdef01234567', SANDBOX_DEFAULTS.play);
  ledger.addProject({ id: 'proj1', slug: run.slug('proj1') });
  ledger.addAccount({ email: run.email('a1'), userId: 'u1' });
  ledger.addSession({}, 'sess1');
  ledger.trackFault('norulo');

  const steps = planCleanupSteps(ledger.snapshot(), run.id);
  assert.deepEqual(
    steps.slice(0, 2),
    [
      { kind: 'close_socket', label: 'sock-2' },
      { kind: 'close_socket', label: 'sock-1' },
    ],
  );
  const idx = (k) => steps.findIndex((s) => s.kind === k);
  assert.ok(idx('close_socket') < idx('unsubscribe_push'));
  assert.ok(idx('unsubscribe_push') < idx('delete_assistant_session'));
  assert.ok(idx('delete_assistant_session') < idx('offline_project'));
  assert.ok(idx('offline_project') < idx('delete_project'));
  assert.ok(idx('delete_project') < idx('delete_account'));
  assert.ok(idx('delete_account') < idx('logout_session'));
  assert.ok(idx('logout_session') < idx('clear_faults'));
  assert.ok(idx('clear_faults') < idx('clear_inboxes'));
  assert.ok(idx('clear_inboxes') < idx('delete_sandbox_state'));
  assert.equal(steps[steps.length - 1].kind, 'verify_zero_residue');
  assert.equal(steps[steps.length - 1].prefix, run.id);
  assert.deepEqual(steps[idx('clear_inboxes')].channels, [...INBOX_CHANNELS]);
});

test('cleanup execution + verifyZeroResidue: passes when clean and throws CleanupVerificationError on any residue', async () => {
  const calls = [];
  let residualMode = 'clean';

  const srv = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push({ method: req.method, path: url.pathname + url.search, body });
    const send = (status, obj) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };

    if (req.method === 'GET' && url.pathname === '/__sandbox/faults') {
      return send(200, { faults: residualMode === 'fault' ? [{ vendor: 'email', scenario: '500' }] : [] });
    }
    if (req.method === 'DELETE' && url.pathname.startsWith('/__sandbox/faults')) {
      return send(200, { ok: true });
    }
    if (req.method === 'DELETE' && url.pathname.startsWith('/__sandbox/inbox/')) {
      return send(200, { ok: true });
    }
    if (req.method === 'GET' && url.pathname.startsWith('/__sandbox/inbox/')) {
      return send(200, { items: [] });
    }
    if (req.method === 'DELETE' && url.pathname === '/__sandbox/state') {
      return send(200, { ok: true, deleted_users: 1, deleted_projects: 1, cleared_faults: 1, cleared_inboxes: 4 });
    }
    if (req.method === 'GET' && url.pathname === '/__sandbox/state') {
      return send(200, {
        prefix: url.searchParams.get('prefix'),
        users: residualMode === 'user' ? ['u_leaked'] : [],
        projects: residualMode === 'project' ? ['p_leaked'] : [],
        sessions: [],
        faults: [],
        inboxes: {},
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/me') {
      return send(200, { user: null });
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/games/')) {
      return send(404, { error: 'Not found' });
    }
    return send(200, { ok: true });
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  const origin = `http://127.0.0.1:${port}`;

  try {
    const config = resolveSandboxConfig(
      {
        SANDBOX_PLAY_ORIGIN: origin,
        SANDBOX_CREATOR_ORIGIN: origin,
        SANDBOX_ADMIN_ORIGIN: origin,
        SANDBOX_PLUGIN_UI_ORIGIN: origin,
        SANDBOX_GAME_HOST: '127.0.0.1',
        SANDBOX_GAME_HOST_SUFFIX: '--sandbox',
        SANDBOX_CONTROL_TOKEN: 'test_control_token_1234567890',
      },
      { allowLocalhost: true },
    );
    const run = createRunIdentity(1798200001000, 'cafebabe');
    const control = createControlClient(config, run);
    const ledger = createCleanupLedger(run);
    const client = createHttpClient(origin, { allowLocalhost: true, controlToken: config.controlToken });

    let socketClosed = false;
    ledger.addSocket({ readyState: 1, close() { socketClosed = true; } }, 'mock-ws');
    ledger.addProject({ id: 'p_mock', slug: run.slug('mock'), ownerClient: client, origin });
    ledger.addAccount({ email: run.email('mock'), userId: 'u_mock', client, origin });
    ledger.trackFault('email');

    const report = await ledger.executeCleanup(control);
    assert.equal(socketClosed, true);
    assert.equal(report.deletedProjects, 1);
    assert.equal(report.deletedAccounts, 1);
    assert.equal(report.clearedFaults, true);
    assert.deepEqual(report.clearedInboxes, [...INBOX_CHANNELS]);
    const stateDelCall = calls.find((c) => c.method === 'DELETE' && c.path === `/__sandbox/state?prefix=${run.id}`);
    assert.ok(stateDelCall, `expected DELETE /__sandbox/state?prefix=${run.id}`);
    const stateDelBody = JSON.parse(stateDelCall.body || '{}');
    assert.equal(stateDelBody.prefix, run.id);
    assert.deepEqual(stateDelBody.user_ids, ['u_mock']);
    assert.deepEqual(stateDelBody.project_ids, ['p_mock']);

    residualMode = 'clean';
    const verified = await ledger.verifyZeroResidue(control, config);
    assert.equal(verified.ok, true);

    residualMode = 'fault';
    await assert.rejects(() => ledger.verifyZeroResidue(control, config), CleanupVerificationError);

    residualMode = 'user';
    await assert.rejects(() => ledger.verifyZeroResidue(control, config), CleanupVerificationError);

    residualMode = 'project';
    await assert.rejects(() => ledger.verifyZeroResidue(control, config), CleanupVerificationError);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('cookie jar isolates hosts, detects leaked .hearthcade.com domain cookies, and supports shadow-cookie injection', async () => {
  let receivedCookies = [];
  const srv = createServer((req, res) => {
    receivedCookies.push(req.headers.cookie || '');
    if (req.url === '/login') {
      res.writeHead(200, {
        'content-type': 'application/json',
        'set-cookie': [
          '__Host-gcp_session=sbx_real_tok; Path=/; HttpOnly; SameSite=Lax',
        ],
      });
      return res.end(JSON.stringify({ ok: true }));
    }
    if (req.url === '/leak') {
      res.writeHead(200, {
        'content-type': 'application/json',
        'set-cookie': ['gcp_theme=dark; Domain=.hearthcade.com; Path=/'],
      });
      return res.end(JSON.stringify({ ok: true }));
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${srv.address().port}`;
  try {
    const cl = createHttpClient(origin, { allowLocalhost: true });
    await cl.post('/login', {});
    assert.equal(cl.getCookie('__Host-gcp_session'), 'sbx_real_tok');
    assert.equal(cl.getLeakedDomainCookies().length, 0);

    await cl.get('/me', {
      rawCookieHeader: '__Secure-gcp_session=prod_shadow_bogus; __Host-gcp_session=sbx_real_tok',
    });
    assert.equal(receivedCookies[receivedCookies.length - 1], '__Secure-gcp_session=prod_shadow_bogus; __Host-gcp_session=sbx_real_tok');

    await cl.get('/leak');
    assert.equal(cl.getLeakedDomainCookies().length, 1);
    assert.equal(cl.getLeakedDomainCookies()[0].domain, '.hearthcade.com');
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('CLI arg parsing, suite registry, and 8-vendor Tier-2 fault matrix (zero sanctions/legacy vendors)', () => {
  assert.deepEqual(parseCliArgs(['--self-test', '--json']), {
    selfTest: true,
    only: null,
    report: null,
    json: true,
  });
  assert.deepEqual(parseCliArgs(['--only=auth-sites,third-parties', '--report', 'out.json']), {
    selfTest: false,
    only: ['auth-sites', 'third-parties'],
    report: 'out.json',
    json: false,
  });
  assert.equal(SUITES.length, 4);
  assert.equal(Object.keys(THIRD_PARTY_FAULT_MATRIX).length, 8);
  assert.equal('sanctions' in THIRD_PARTY_FAULT_MATRIX, false);
  for (const removed of ['sanctions', ...REMOVED_LEGACY_TIER_KEYS]) {
    assert.equal(ALL_FAULT_VENDORS.includes(removed), false, `ALL_FAULT_VENDORS must not include "${removed}"`);
  }
});

test('Connect + USD health & license assertions enforce USD, stripe_connect_direct, and zero legacy keys', () => {
  const validHealth = {
    stage: 'sandbox',
    currency: 'usd',
    payment_model: 'stripe_connect_direct',
    send_email_bound: false,
    ai_bound: true,
    ai_gateway_id: 'hearthcade-sandbox',
    sandbox_real_ai_enabled: false,
    sandbox_real_ai_daily_limit: 25,
    sandbox_real_ai_used_today: 0,
    browser_bound: false,
    cf_api_token_set: false,
    tiers: {
      stripe: 'test',
      stripe_webhooks: { platform: true, connect: true, accounts: true },
    },
  };
  assert.doesNotThrow(() => assertConnectSandboxHealth(validHealth));

  assert.throws(() => assertConnectSandboxHealth({ ...validHealth, currency: 'gbp' }));
  assert.throws(() => assertConnectSandboxHealth({ ...validHealth, payment_model: 'legacy' }));
  assert.throws(() => assertConnectSandboxHealth({ ...validHealth, send_email_bound: true }));
  assert.throws(() => assertConnectSandboxHealth({ ...validHealth, ai_bound: false }));
  assert.throws(() => assertConnectSandboxHealth({ ...validHealth, ai_gateway_id: 'hearthcade' }));
  assert.throws(() => assertConnectSandboxHealth({ ...validHealth, sandbox_real_ai_enabled: true }));
  assert.throws(() => assertConnectSandboxHealth({ ...validHealth, browser_bound: true }));
  assert.throws(() => assertConnectSandboxHealth({ ...validHealth, cf_api_token_set: true }));
  assert.throws(() => assertConnectSandboxHealth({ ...validHealth, tiers: { ...validHealth.tiers, stripe: 'live' } }));
  for (const legacy of REMOVED_LEGACY_TIER_KEYS) {
    assert.throws(() =>
      assertConnectSandboxHealth({ ...validHealth, tiers: { ...validHealth.tiers, [legacy]: 'sandbox' } }),
    );
  }

  assert.doesNotThrow(() =>
    assertUsdLicenseResponse(
      {
        license: { active: false, plan: null, until: null, since: null, expired: false },
        offers: [
          { plan: 'term', cents: 1000, days: 365 },
          { plan: 'lifetime', cents: 5000, days: null },
        ],
        payments: true,
      },
      '{"offers":[{"plan":"term","cents":1000}]}',
      { usd_prices_confirmed: true, license_term_cents: 1000, min_paid_price_cents: 99 },
    ),
  );
  assert.throws(() =>
    assertUsdLicenseResponse({ currency: 'gbp', offers: [{ plan: 'term', cents: 1000 }] }, '{"currency":"gbp"}'),
  );
  assert.throws(() =>
    assertUsdLicenseResponse({ offers: [{ plan: 'term', pence: 1000 }] }, '{"offers":[{"pence":1000}]}'),
  );
  assert.throws(() =>
    assertUsdLicenseResponse(
      { offers: [{ plan: 'term', cents: 1000 }] },
      '{}',
      { usd_prices_confirmed: true, gbp_prices_confirmed: true },
    ),
  );
});

test('runCommercePayoutsSuite passes end-to-end against a mock Stripe Connect + USD sandbox server', async () => {
  const controlToken = 'sbx_ctrl_unit_token_1234567890';
  const paytestKey = 'paytest_unit_key_1234567890123456';
  const secrets = {
    platform: 'whsec_unit_platform_secret',
    connect: 'whsec_unit_connect_secret',
    accounts: 'whsec_unit_accounts_secret',
  };
  const inboxEmails = [];
  const seenEvents = new Set();
  let createdSellerAttempts = 0;

  const verifyStripeSig = (raw, header) => {
    if (!header) return { ok: false, status: 400 };
    const parts = Object.fromEntries(
      header
        .split(',')
        .map((p) => p.split('='))
        .filter((p) => p.length === 2)
        .map(([k, v]) => [k.trim(), v.trim()]),
    );
    const t = Number(parts.t);
    if (!t || !parts.v1 || Math.abs(Date.now() / 1000 - t) > 300) return { ok: false, status: 400 };
    for (const [source, sec] of Object.entries(secrets)) {
      const expect = createHmac('sha256', sec).update(`${t}.${raw}`).digest('hex');
      if (expect === parts.v1) return { ok: true, source, event: JSON.parse(raw) };
    }
    return { ok: false, status: 400 };
  };

  const srv = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const buf = Buffer.concat(chunks);
    const raw = buf.toString('utf8');
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch { /* non-JSON */ }
    const send = (status, obj, extraHeaders = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...extraHeaders });
      res.end(JSON.stringify(obj));
    };

    const hasCtrl = req.headers['x-sandbox-token'] === controlToken;
    const hasCookie = String(req.headers.cookie || '').includes('gcp_session=unit_sess');
    const hasPaytest = req.headers['x-paytest-key'] === paytestKey;

    if (req.method === 'GET' && url.pathname === '/__sandbox/health') {
      if (!hasCtrl) return send(401, { error: 'Unauthorized' });
      return send(200, {
        stage: 'sandbox',
        sentinel: 'sbx_mock',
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
      });
    }
    if (req.method === 'POST' && url.pathname === '/__sandbox/cron') {
      if (!hasCtrl) return send(401, { error: 'Unauthorized' });
      return send(200, { ok: true, cron: body.cron, duration_ms: 12 });
    }
    if (req.method === 'GET' && url.pathname === '/__sandbox/inbox/email') {
      if (!hasCtrl) return send(401, { error: 'Unauthorized' });
      const to = (url.searchParams.get('to') || '').toLowerCase();
      return send(200, { items: inboxEmails.filter((m) => !to || m.to.toLowerCase() === to) });
    }
    if (req.method === 'GET' && url.pathname === '/api/config') {
      return send(200, {
        payments: true,
        settings: {
          usd_prices_confirmed: true,
          license_term_cents: 1000,
          license_lifetime_cents: 5000,
          creator_fee_required: true,
          min_paid_price_cents: 99,
        },
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/auth/signup') {
      inboxEmails.unshift({ to: body.email, subject: 'Verify', text: 'Click /verify?token=unit_tok_123' });
      return send(200, { ok: true, sent: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/auth/signup/confirm') {
      return send(200, { ok: true }, { 'set-cookie': 'gcp_session=unit_sess; Path=/; HttpOnly' });
    }
    if (req.method === 'GET' && url.pathname === '/api/me') {
      return send(200, { user: hasCookie ? { id: 'u_unit_buyer', email: 'buyer@sandbox-e2e.invalid' } : null });
    }
    if (req.method === 'GET' && url.pathname === '/api/license') {
      if (!hasCookie) return send(401, { error: 'Sign in required' });
      return send(200, {
        license: { active: false, plan: null, until: null, since: null, expired: false },
        offers: [
          { plan: 'term', cents: 1000, days: 365 },
          { plan: 'lifetime', cents: 5000, days: null },
        ],
        payments: true,
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/billing/license') {
      if (!hasCookie) return send(401, { error: 'Sign in required' });
      if (body?.declaration?.individual !== true) {
        return send(400, { error: 'Individuals only', code: 'individual_required' });
      }
      return send(200, { url: 'https://checkout.stripe.com/c/pay/cs_test_a1UnitConnectUsd001' });
    }
    if (req.method === 'POST' && url.pathname === '/api/billing/seller-account') {
      if (!hasCookie) return send(401, { error: 'Sign in required' });
      createdSellerAttempts++;
      return send(403, { error: 'Enable MFA first', code: 'mfa_setup_required' });
    }
    if (req.method === 'POST' && url.pathname === '/api/billing/seller-account/refresh') {
      if (!hasCookie) return send(401, { error: 'Sign in required' });
      return send(200, { ready: false, requirements_due: false, closed: false, rejected: false });
    }
    if (req.method === 'GET' && url.pathname === '/api/console/earnings') {
      if (!hasCookie) return send(401, { error: 'Sign in required' });
      return send(403, { error: 'License required', code: 'license_required' });
    }
    if (req.method === 'POST' && url.pathname === '/webhooks/stripe') {
      if (buf.length > 1024 * 1024) return send(413, { error: 'Webhook payload too large.', code: 'too_large' });
      const v = verifyStripeSig(raw, req.headers['stripe-signature']);
      if (!v.ok) return send(v.status, { error: 'Bad signature' });
      const { event, source } = v;
      if (event.livemode === true) return send(200, { received: true, ignored: 'mode' });
      if (String(event.type || '').startsWith('v2.core.account')) {
        if (source !== 'accounts') return send(200, { received: true, ignored: 'endpoint' });
        return send(200, { received: true, ignored: 'account' });
      }
      const account = event.account ? String(event.account) : null;
      if (account ? source !== 'connect' : source !== 'platform') {
        return send(200, { received: true, ignored: 'endpoint' });
      }
      if (account) return send(200, { received: true, ignored: 'account' });
      if (seenEvents.has(event.id)) return send(200, { received: true, duplicate: true });
      seenEvents.add(event.id);
      return send(200, { received: true });
    }
    if (req.method === 'GET' && url.pathname === '/t/env') {
      if (!hasPaytest) return send(401, { error: 'Missing PAYTEST_KEY' });
      return send(200, {
        sandbox_only: true,
        problem: null,
        currency: 'usd',
        payment_model: 'stripe_connect_direct',
        stripe: { key_mode: 'test', livemode: false },
        webhooks: { platform: true, connect: true, accounts: true },
        settings: { usd_prices_confirmed: true },
      });
    }
    if (req.method === 'GET' && url.pathname.startsWith('/t/stripe/checkout/sessions/')) {
      if (!hasPaytest) return send(401, { error: 'Missing PAYTEST_KEY' });
      return send(200, { id: url.pathname.split('/').pop(), currency: 'usd', livemode: false });
    }
    return send(404, { error: 'Not found', code: 'not_found' });
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${srv.address().port}`;
  try {
    const config = resolveSandboxConfig(
      {
        SANDBOX_PLAY_ORIGIN: origin,
        SANDBOX_CREATOR_ORIGIN: origin,
        SANDBOX_ADMIN_ORIGIN: origin,
        SANDBOX_PLUGIN_UI_ORIGIN: origin,
        SANDBOX_GAME_HOST: '127.0.0.1',
        SANDBOX_GAME_HOST_SUFFIX: '--sandbox',
        SANDBOX_CONTROL_TOKEN: controlToken,
        PAYTEST_KEY: paytestKey,
        STRIPE_WEBHOOK_SECRET: secrets.platform,
        STRIPE_CONNECT_WEBHOOK_SECRET: secrets.connect,
        STRIPE_ACCOUNTS_WEBHOOK_SECRET: secrets.accounts,
      },
      { allowLocalhost: true },
    );
    const run = createRunIdentity(1798200002000, 'faceb00c');
    const control = createControlClient(config, run);
    const ledger = createCleanupLedger(run);

    const results = await runCommercePayoutsSuite({ config, run, control, ledger });
    assert.equal(results.length, 8);
    const failures = results.filter((r) => r.status !== 'pass');
    assert.deepEqual(failures, [], `Expected all 8 commerce-payouts checks to pass, got: ${JSON.stringify(failures)}`);
    assert.equal(createdSellerAttempts, 1);
    assert.equal(REMOVED_LEGACY_ROUTES.length, 5);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('hygiene: zero legacy Wise/Didit/TaxBandits/Sanctions helpers or config keys remain in E2E suite', () => {
  const cleanFiles = [
    'scripts/e2e/sandbox-full.mjs',
    'tests/sandbox-e2e/lib.mjs',
    'tests/sandbox-e2e/auth-sites.mjs',
    'tests/sandbox-e2e/creator-game-host.mjs',
    'tests/sandbox-e2e/third-parties.mjs',
    'tests/sandbox-e2e/run.mjs',
  ];
  const forbiddenAnywhere = /\b(wise|didit|taxbandits|sanctions|gbp_prices_confirmed|payout_profiles|creator_ledger|signDiditWebhook|signTaxBanditsWebhook|WISE_API_BASE|TAXBANDITS_ENV|DIDIT_WEBHOOK_SECRET|TAXBANDITS_CLIENT_ID|TAXBANDITS_CLIENT_SECRET)\b/i;
  for (const rel of cleanFiles) {
    const src = readFileSync(join(root, rel), 'utf8');
    const match = src.match(forbiddenAnywhere);
    assert.equal(match, null, `${rel} must not contain legacy reference "${match?.[0]}"`);
  }

  // commerce-payouts.mjs explicitly verifies legacy 404 routes and absent health keys,
  // but must never contain legacy signing helpers, env vars, or paytest Wise routes.
  const commerceSrc = readFileSync(join(root, 'tests/sandbox-e2e/commerce-payouts.mjs'), 'utf8');
  const forbiddenInCommerce = /\b(signDiditWebhook|signTaxBanditsWebhook|WISE_API_BASE|TAXBANDITS_ENV|DIDIT_WEBHOOK_SECRET|TAXBANDITS_CLIENT_ID|TAXBANDITS_CLIENT_SECRET|WISE_PROFILE_ID|sanctions|payout_profiles|creator_ledger)\b|\/t\/wise/i;
  const cm = commerceSrc.match(forbiddenInCommerce);
  assert.equal(cm, null, `commerce-payouts.mjs must not contain legacy helper/env "${cm?.[0]}"`);
});

test('crypto helpers and --self-test pass both in-process and via CLI entrypoint scripts/e2e/sandbox-full.mjs', async () => {
  assert.equal(totpAtStep('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 1), '287082');
  assert.match(totpNow('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'), /^\d{6}$/);
  assert.match(signStripeWebhook('{"a":1}', 'whsec_test', 1700000000), /^t=1700000000,v1=[0-9a-f]{64}$/);
  assert.equal(signNoruloAssertion({ sub: 'u1', exp: 9999999999 }, 'k').split('.').length, 3);
  const sub = await makePushSubscription('https://fcm.googleapis.com/fcm/send/unit');
  assert.equal(Buffer.from(sub.keys.p256dh, 'base64url').length, 65);
  assert.equal(Buffer.from(sub.keys.auth, 'base64url').length, 16);
  assert.ok(makePkce().challenge.length > 30);
  assert.equal(parseSseEvents('event: done\ndata: {"ok":true}\n\n')[0].json.ok, true);

  const res = await runSelfTest();
  assert.equal(res.ok, true);
  assert.ok(res.checks.length >= 6);

  for (const entry of ['scripts/e2e/sandbox-full.mjs', 'tests/sandbox-e2e/run.mjs']) {
    const proc = spawnSync(process.execPath, [entry, '--self-test'], {
      cwd: root,
      encoding: 'utf8',
    });
    assert.equal(proc.status, 0, `${entry} --self-test exited ${proc.status}:\n${proc.stdout}\n${proc.stderr}`);
    assert.match(proc.stdout, /Self-test PASSED/);
  }
});

test('runLiveE2e refuses invalid suite filter cleanly after prod-host validation', async () => {
  await assert.rejects(
    () => runLiveE2e({ SANDBOX_PLAY_ORIGIN: 'https://hearthcade.com' }),
    (err) => err instanceof ProdGuardError && err.exitCode === PROD_GUARD_EXIT_CODE,
  );
  await assert.rejects(
    () => runLiveE2e({}, { only: ['nonexistent-suite'] }),
    /No matching suites/,
  );
});

test('MCP create_project arguments and minimal game bundle match backend contract', () => {
  const run = createRunIdentity(1798215625000, 'c5f4d276');
  const args = buildCreateProjectArgs(run);
  const allowedKeys = new Set(['title', 'tagline', 'description', 'genre', 'tags']);
  for (const k of Object.keys(args)) {
    assert.ok(allowedKeys.has(k), `create_project arg "${k}" is not accepted by MCP create_project schema`);
  }
  assert.ok(!('slug' in args), 'create_project must NOT pass slug (derived from title on server)');
  assert.ok(args.title.startsWith(run.id), 'title must start with run.id so slug & title match prefix cleanup');
  assert.ok(args.title.length >= 2 && args.title.length <= 80, `title length ${args.title.length} outside 2..80`);
  assert.ok(args.tagline.length <= 140);

  const files = buildMinimalGameFiles(run.id);
  const paths = files.map((f) => f.path);
  assert.deepEqual(paths, ['index.html', 'src/main.js', 'server/index.js']);
  assert.match(files.find((f) => f.path === 'src/main.js').content, /GCP\.ready\(\)/);
  assert.match(files.find((f) => f.path === 'server/index.js').content, /\/api\/ping/);
  assert.match(files.find((f) => f.path === 'server/index.js').content, /\/api\/ssrf/);

  const gameUrl = 'https://gcp-abc12345-preview--sandbox.hearthcade.app/~t/tok/';
  assert.doesNotThrow(() =>
    assertGameHostCookies(['__Host-gcp_t=tok; Path=/; HttpOnly; Secure; SameSite=None; Partitioned'], gameUrl),
  );
  assert.doesNotThrow(() => assertGameHostCookies([], gameUrl));
  assert.throws(
    () => assertGameHostCookies(['__Host-gcp_t=tok; Domain=.hearthcade.app; Path=/; HttpOnly; Secure'], gameUrl),
    /Domain=/,
  );
  assert.throws(
    () => assertGameHostCookies(['__Host-gcp_session=bad; Path=/; HttpOnly; Secure'], gameUrl),
    /forbidden Set-Cookie/,
  );
  assert.throws(
    () => assertGameHostCookies(['__Secure-gcp_session=bad; Domain=.hearthcade.com; Path=/; HttpOnly; Secure'], gameUrl),
    /forbidden Set-Cookie/,
  );
});

test('runLiveE2e executes mandatory finally cleanup & zero-residue read-back even when a suite throws', async () => {
  const seen = [];
  const srv = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    seen.push(`${req.method} ${url.pathname}`);
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.method === 'GET' && url.pathname === '/__sandbox/faults') return res.end(JSON.stringify({ faults: [] }));
    if (req.method === 'GET' && url.pathname === '/__sandbox/state') {
      return res.end(JSON.stringify({ prefix: url.searchParams.get('prefix'), users: [], projects: [], sessions: [], faults: [], inboxes: {} }));
    }
    if (req.method === 'GET' && url.pathname.startsWith('/__sandbox/inbox/')) return res.end(JSON.stringify({ items: [] }));
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${srv.address().port}`;
  try {
    const summary = await runLiveE2e(
      {
        SANDBOX_PLAY_ORIGIN: origin,
        SANDBOX_CREATOR_ORIGIN: origin,
        SANDBOX_ADMIN_ORIGIN: origin,
        SANDBOX_PLUGIN_UI_ORIGIN: origin,
        SANDBOX_GAME_HOST: '127.0.0.1',
        SANDBOX_GAME_HOST_SUFFIX: '--sandbox',
        SANDBOX_CONTROL_TOKEN: 'test_token_finally_check_12345',
      },
      {
        allowLocalhost: true,
        suites: [
          {
            name: 'throwing-suite',
            async run({ ledger }) {
              ledger.trackFault('turn');
              throw new Error('simulated mid-suite explosion');
            },
          },
        ],
      },
    );
    assert.equal(summary.ok, false);
    assert.match(summary.suiteError || '', /simulated mid-suite explosion/);
    assert.equal(summary.zeroResidueVerified, true, 'finally cleanup & zero-residue read-back must still execute and pass');
    assert.ok(seen.includes('DELETE /__sandbox/faults'));
    assert.ok(seen.includes('DELETE /__sandbox/state'));
    assert.ok(seen.includes('GET /__sandbox/state'));
    assert.ok(seen.includes('GET /__sandbox/faults'));
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('transport retry recovers from UND_ERR_SOCKET / ECONNRESET drops without ever retrying HTTP errors or aborts', async () => {
  const sockErr = Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
  });
  const resetErr = Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
  });
  const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' });
  const timeoutErr = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
  const refusedErr = Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
  });

  assert.equal(isTransientTransportError(sockErr), true);
  assert.equal(isTransientTransportError(resetErr), true);
  assert.equal(isTransientTransportError(abortErr), false);
  assert.equal(isTransientTransportError(timeoutErr), false);
  assert.equal(isTransientTransportError(refusedErr), false);
  assert.equal(isTransientTransportError(new ProdGuardError('blocked')), false);

  let attempts = 0;
  const okAfterDrop = await fetchTextWithTransportRetry(
    'https://sandbox.hearthcade.com/api/health',
    { method: 'POST', body: '{}' },
    {
      backoffMs: 0,
      maxRetries: 2,
      fetchImpl: async () => {
        attempts++;
        if (attempts === 1) throw sockErr;
        return new Response('{"ok":true}', { status: 200 });
      },
    },
  );
  assert.equal(attempts, 2);
  assert.equal(okAfterDrop.res.status, 200);
  assert.equal(okAfterDrop.text, '{"ok":true}');

  // HTTP 500 must NOT be retried (only transport socket errors)
  let http500Attempts = 0;
  const fiveHundred = await fetchTextWithTransportRetry(
    'https://sandbox.hearthcade.com/api/health',
    { method: 'GET' },
    {
      backoffMs: 0,
      maxRetries: 2,
      fetchImpl: async () => {
        http500Attempts++;
        return new Response('boom', { status: 500 });
      },
    },
  );
  assert.equal(http500Attempts, 1);
  assert.equal(fiveHundred.res.status, 500);

  // noRetry=true disables transport retry
  let noRetryAttempts = 0;
  await assert.rejects(
    () =>
      fetchTextWithTransportRetry(
        'https://sandbox.hearthcade.com/api/health',
        { method: 'GET' },
        {
          backoffMs: 0,
          noRetry: true,
          fetchImpl: async () => {
            noRetryAttempts++;
            throw sockErr;
          },
        },
      ),
    /fetch failed/,
  );
  assert.equal(noRetryAttempts, 1);
});

test('server-clock TOTP alignment and IP-family pinning helpers avoid clock-skew and rollover flakes', async () => {
  assert.equal(typeof pinStableIpFamily, 'function');

  // HTTP Date truncation midpoint (+500ms) minus local time
  const serverSecMs = Date.UTC(2026, 11, 26, 12, 30, 17);
  const resWithDate = { headers: new Headers({ date: new Date(serverSecMs).toUTCString() }) };
  assert.equal(estimateServerClockSkewMs(resWithDate, serverSecMs - 1500), 2000);
  assert.equal(estimateServerClockSkewMs({ headers: new Headers() }, serverSecMs), 0);

  // Mid-window (10s into 30s step): zero sleep, returns aligned step directly
  let slept = 0;
  let clock = 300_000 + 10_000;
  const stepMid = await waitForSafeTotpBaseStep(0, {
    nowFn: () => clock,
    sleepFn: async (ms) => { slept += ms; clock += ms; },
  });
  assert.equal(slept, 0);
  assert.equal(stepMid, 10);

  // Near rollover (27s into step 10 with +1.5s server skew -> 28.5s into step 10): waits cleanly into step 11
  slept = 0;
  clock = 300_000 + 27_000;
  const stepRolled = await waitForSafeTotpBaseStep(1_500, {
    nowFn: () => clock,
    sleepFn: async (ms) => { slept += ms; clock += ms; },
  });
  assert.equal(slept, 3_000);
  assert.equal(stepRolled, 11);
});

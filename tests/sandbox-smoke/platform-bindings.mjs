// Track 2 Smoke Module 2: Platform Bindings, /__sandbox/health, Assistant Middleware,
// /mcp 401 + OAuth Discovery + DCR Anti-Mixup, Plugin UI Sandbox Host,
// /__sandbox/norulo-bench.js, Migrated /t/env, and All 5 Cron Lanes via POST /__sandbox/cron.
import assert from 'node:assert/strict';
import {
  CRON_LANES,
  SKIP,
  assertNoSetCookie,
  assertRobotsNoindex,
  createSuiteRunner,
  parseCsp,
} from './lib.mjs';

export const SUITE_NAME = 'platform-bindings';

export const PLATFORM_BINDINGS_CONTRACT = Object.freeze({
  suite: SUITE_NAME,
  healthPath: '/__sandbox/health',
  noruloBenchPath: '/__sandbox/norulo-bench.js',
  cronPath: '/__sandbox/cron',
  paytestEnvPath: '/t/env',
  mcpPath: '/mcp',
  wellKnownProtectedPaths: [
    '/.well-known/oauth-protected-resource/mcp',
  ],
  wellKnownAuthServerPath: '/.well-known/oauth-authorization-server',
  dcrPath: '/oauth/register',
  expectedCurrency: 'usd',
  expectedPaymentModel: 'stripe_connect_direct',
  stripeWebhookEndpoints: Object.freeze(['platform', 'connect', 'accounts']),
  removedTierKeys: Object.freeze(['wise', 'didit', 'taxbandits']),
  cronLanes: CRON_LANES,
});

export async function runPlatformBindings({ config, http, control, quiet = false }) {
  const r = createSuiteRunner(SUITE_NAME, { quiet });
  const { playOrigin, creatorOrigin, adminOrigin, pluginUiOrigin, gameHost, gameHostSuffix } = config;
  const playHost = new URL(playOrigin).hostname;

  // 1. /__sandbox/health auth gate + binding verification
  await r.check('control auth gate: unauthenticated /__sandbox/health is rejected (401/403)', async () => {
    const res = await control.health({ unauthenticated: true });
    assert.ok(res.status === 401 || res.status === 403, `unauthenticated /__sandbox/health expected 401/403, got ${res.status}`);
    assertRobotsNoindex(res, 'unauthenticated /__sandbox/health');
  });

  await r.check('/__sandbox/health verifies sandbox stage, Connect+USD model, platform+assistant workers, zero email/CF-API & Stripe-only tiers', async () => {
    if (!control.hasToken) {
      if (config.strict) assert.fail('SANDBOX_CONTROL_TOKEN is required in --strict mode');
      return { skip: true, reason: 'SANDBOX_CONTROL_TOKEN not set' };
    }
    const res = await control.health();
    assert.equal(res.status, 200, `/__sandbox/health expected 200, got ${res.status}: ${res.text.slice(0, 300)}`);
    assertRobotsNoindex(res, '/__sandbox/health');
    const h = res.json;
    assert.ok(h && typeof h === 'object', '/__sandbox/health must return JSON');
    assert.equal(h.stage, 'sandbox', `expected stage === "sandbox", got ${JSON.stringify(h.stage)}`);
    assert.equal(h.currency, 'usd', `expected currency === "usd", got ${JSON.stringify(h.currency)}`);
    assert.equal(
      h.payment_model,
      'stripe_connect_direct',
      `expected payment_model === "stripe_connect_direct", got ${JSON.stringify(h.payment_model)}`,
    );
    assert.equal(h.workers?.platform, true, `expected workers.platform === true, got ${JSON.stringify(h.workers)}`);
    assert.equal(h.workers?.assistant, true, `expected workers.assistant === true, got ${JSON.stringify(h.workers)}`);
    assert.equal(h.send_email_bound, false, 'HARD SAFETY LINE: send_email_bound must be false in Sandbox');
    assert.equal(h.ai_bound, true, 'sandbox must bind Workers AI behind dedicated hearthcade-sandbox AI Gateway');
    assert.equal(h.ai_gateway_id, 'hearthcade-sandbox', `expected ai_gateway_id === "hearthcade-sandbox", got ${JSON.stringify(h.ai_gateway_id)}`);
    assert.equal(h.sandbox_real_ai_enabled, false, 'HARD COST-CONTROL LINE: sandbox_real_ai_enabled must default to false ($0.00 mock)');
    assert.equal(typeof h.sandbox_real_ai_daily_limit, 'number', `expected numeric sandbox_real_ai_daily_limit, got ${JSON.stringify(h.sandbox_real_ai_daily_limit)}`);
    assert.equal(typeof h.sandbox_real_ai_used_today, 'number', `expected numeric sandbox_real_ai_used_today, got ${JSON.stringify(h.sandbox_real_ai_used_today)}`);
    assert.equal(h.browser_bound, false, 'HARD ZERO-BILLING LINE: browser_bound must be false in Sandbox');
    assert.equal(h.cf_api_token_set, false, 'HARD SAFETY LINE: cf_api_token_set must be false in Sandbox');
    assert.ok(h.tiers && typeof h.tiers === 'object', 'tiers summary missing from /__sandbox/health');
    assert.notEqual(h.tiers.stripe, 'live', 'HARD SAFETY LINE: Stripe tier must NEVER be "live" in Sandbox');
    assert.equal(h.tiers.stripe, 'test', `Stripe tier must be "test", got ${JSON.stringify(h.tiers.stripe)}`);
    assert.ok(
      h.tiers.stripe_webhooks && typeof h.tiers.stripe_webhooks === 'object',
      `tiers.stripe_webhooks object missing from /__sandbox/health: ${JSON.stringify(h.tiers)}`,
    );
    for (const ep of PLATFORM_BINDINGS_CONTRACT.stripeWebhookEndpoints) {
      assert.equal(
        typeof h.tiers.stripe_webhooks[ep],
        'boolean',
        `tiers.stripe_webhooks.${ep} expected boolean, got ${JSON.stringify(h.tiers.stripe_webhooks[ep])}`,
      );
    }
    for (const removed of PLATFORM_BINDINGS_CONTRACT.removedTierKeys) {
      assert.equal(
        h.tiers[removed],
        undefined,
        `HARD CONNECT LINE: removed legacy tier "${removed}" must NOT be present in /__sandbox/health tiers`,
      );
      assert.equal(
        Object.prototype.hasOwnProperty.call(h.tiers, removed),
        false,
        `HARD CONNECT LINE: removed legacy tier key "${removed}" must NOT exist on /__sandbox/health tiers`,
      );
    }
    return `stage=${h.stage} currency=${h.currency} model=${h.payment_model} stripe=${h.tiers.stripe}`;
  });

  // 2. Assistant security middleware (read-only & player-scope enforcement)
  await r.check('Assistant middleware enforces read-only on mutations (403 assistant_read_only)', async () => {
    const res = await http.post(`${playOrigin}/api/ads/choice`, {
      json: { allow: false },
      headers: { origin: playOrigin, 'x-hearthcade-assistant': 'player' },
    });
    assert.equal(res.status, 403, `assistant mutation expected 403, got ${res.status}: ${res.text.slice(0, 200)}`);
    assert.equal(res.json?.code, 'assistant_read_only', `expected code "assistant_read_only", got ${JSON.stringify(res.json)}`);
  });

  await r.check('Assistant middleware enforces player-scope isolation on /api/console/* (403 assistant_scope)', async () => {
    const res = await http.get(`${creatorOrigin}/api/console/projects`, {
      headers: { 'x-hearthcade-assistant': 'player' },
    });
    assert.equal(res.status, 403, `player assistant hitting /api/console/* expected 403, got ${res.status}: ${res.text.slice(0, 200)}`);
    assert.equal(res.json?.code, 'assistant_scope', `expected code "assistant_scope", got ${JSON.stringify(res.json)}`);
  });

  await r.check('Assistant endpoints: 401 unauthenticated on Play/Creator, 404 on Admin', async () => {
    const playRes = await http.get(`${playOrigin}/api/assistant/sessions`);
    assert.equal(playRes.status, 401, `Play /api/assistant/sessions expected 401, got ${playRes.status}`);
    const creatorRes = await http.get(`${creatorOrigin}/api/assistant/sessions`);
    assert.equal(creatorRes.status, 401, `Creator /api/assistant/sessions expected 401, got ${creatorRes.status}`);
    const adminRes = await http.get(`${adminOrigin}/api/assistant/sessions`);
    assert.equal(adminRes.status, 404, `Admin /api/assistant/sessions expected 404, got ${adminRes.status}`);
  });

  // 3. /mcp 401 + WWW-Authenticate + OAuth well-known discovery pointing to Sandbox origin
  await r.check('/mcp unauthenticated returns 401 + WWW-Authenticate pointing to Sandbox origin', async () => {
    const res = await http.post(`${playOrigin}/mcp`, {
      json: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    });
    assert.equal(res.status, 401, `/mcp unauthenticated expected 401, got ${res.status}`);
    const wwwAuth = String(res.header('www-authenticate') || '');
    assert.match(wwwAuth, /^Bearer\b/i, `/mcp missing Bearer WWW-Authenticate header: "${wwwAuth}"`);
    assert.ok(wwwAuth.includes(playHost), `WWW-Authenticate must reference ${playHost}, got "${wwwAuth}"`);
    assert.ok(!/https:\/\/hearthcade\.com\b/i.test(wwwAuth), `WWW-Authenticate leaked prod origin: "${wwwAuth}"`);
    assert.equal(res.json?.error, 'invalid_token', `expected invalid_token JSON body, got ${res.text.slice(0, 200)}`);
    assert.ok(!/https:\/\/hearthcade\.com\/mcp/i.test(res.text), '/mcp 401 help text leaked prod origin');
    assertRobotsNoindex(res, '/mcp 401');
  });

  await r.check('OAuth protected-resource metadata points exclusively to Sandbox origin', async () => {
    for (const p of PLATFORM_BINDINGS_CONTRACT.wellKnownProtectedPaths) {
      const res = await http.get(`${playOrigin}${p}`);
      assert.equal(res.status, 200, `${p} expected 200, got ${res.status}`);
      assert.equal(res.json?.resource, `${playOrigin}/mcp`, `${p} resource mismatch: ${JSON.stringify(res.json)}`);
      assert.ok(
        Array.isArray(res.json?.authorization_servers) && res.json.authorization_servers.includes(playOrigin),
        `${p} authorization_servers must include ${playOrigin}: ${JSON.stringify(res.json)}`,
      );
      assert.ok(!/https:\/\/hearthcade\.com(?:["/]|$)/i.test(res.text), `${p} leaked prod origin`);
      assertRobotsNoindex(res, p);
    }
  });

  await r.check('OAuth authorization-server metadata points exclusively to Sandbox origin + device grant', async () => {
    const res = await http.get(`${playOrigin}${PLATFORM_BINDINGS_CONTRACT.wellKnownAuthServerPath}`);
    assert.equal(res.status, 200, `oauth-authorization-server expected 200, got ${res.status}`);
    const m = res.json;
    assert.equal(m?.issuer, playOrigin, `issuer expected ${playOrigin}, got ${m?.issuer}`);
    assert.equal(m?.authorization_endpoint, `${playOrigin}/authorize`);
    assert.equal(m?.token_endpoint, `${playOrigin}/oauth/token`);
    assert.equal(m?.registration_endpoint, `${playOrigin}/oauth/register`);
    assert.equal(m?.device_authorization_endpoint, `${playOrigin}/oauth/device`);
    assert.ok(
      Array.isArray(m?.grant_types_supported) && m.grant_types_supported.includes('urn:ietf:params:oauth:grant-type:device_code'),
      'missing device_code grant type in oauth-authorization-server metadata',
    );
    assert.ok(!/https:\/\/hearthcade\.com(?:["/]|$)/i.test(res.text), 'oauth-authorization-server leaked prod origin');
    assertRobotsNoindex(res, 'oauth-authorization-server');
  });

  // 4. OAuth DCR anti-mixup rejection
  await r.check('OAuth DCR anti-mixup rejects Play, Creator, Admin & Game-Host redirect URIs (400 invalid_redirect_uri)', async () => {
    const forbiddenUris = [
      `${playOrigin}/cb`,
      `${creatorOrigin}/cb`,
      `${adminOrigin}/cb`,
      `https://gcp-mixup-live${gameHostSuffix}.${gameHost}/cb`,
    ];
    for (const uri of forbiddenUris) {
      const res = await http.post(`${playOrigin}${PLATFORM_BINDINGS_CONTRACT.dcrPath}`, {
        json: {
          client_name: 'sandbox-smoke-anti-mixup',
          redirect_uris: [uri],
          token_endpoint_auth_method: 'none',
          grant_types: ['authorization_code'],
          response_types: ['code'],
        },
      });
      assert.equal(res.status, 400, `DCR with platform redirect_uri "${uri}" expected 400, got ${res.status}: ${res.text.slice(0, 200)}`);
      assert.equal(res.json?.error, 'invalid_redirect_uri', `expected invalid_redirect_uri for "${uri}", got ${JSON.stringify(res.json)}`);
    }
  });

  // 5. Plugin UI sandbox host CSP & Play redirect
  await r.check('Plugin UI sandbox host (/plugin-ui/frame) enforces isolated CSP, zero cookies & Creator frame-ancestors', async () => {
    const res = await http.get(`${pluginUiOrigin}/plugin-ui/frame`);
    assert.equal(res.status, 200, `Plugin UI frame expected 200, got ${res.status}`);
    assertRobotsNoindex(res, 'Plugin UI frame');
    assertNoSetCookie(res, 'Plugin UI frame');

    const csp = parseCsp(res.header('content-security-policy'));
    assert.ok((csp.get('default-src') || []).includes("'none'"), 'CSP missing default-src none');
    assert.ok((csp.get('connect-src') || []).includes("'none'"), 'CSP missing connect-src none');
    assert.ok((csp.get('frame-src') || []).includes("'none'"), 'CSP missing frame-src none');
    assert.ok((csp.get('object-src') || []).includes("'none'"), 'CSP missing object-src none');
    assert.ok((csp.get('base-uri') || []).includes("'none'"), 'CSP missing base-uri none');
    assert.ok((csp.get('form-action') || []).includes("'none'"), 'CSP missing form-action none');

    // If HTTP CSP carries a sandbox directive, it must allow-scripts without allow-same-origin.
    if (csp.has('sandbox')) {
      const sb = csp.get('sandbox') || [];
      assert.ok(sb.includes('allow-scripts'), `CSP sandbox directive missing allow-scripts: ${sb.join(' ')}`);
      assert.ok(!sb.includes('allow-same-origin'), 'CSP sandbox directive must NEVER include allow-same-origin');
    }

    const ancestors = csp.get('frame-ancestors') || [];
    assert.ok(ancestors.includes(creatorOrigin), `Plugin UI frame-ancestors must include ${creatorOrigin}, got ${ancestors.join(' ')}`);
    assert.ok(!ancestors.includes('https://creator.hearthcade.com'), 'Plugin UI frame-ancestors leaked prod creator origin');

    // Also verify Play /plugin-ui/frame redirects to sandbox plugin-ui host (never prod)
    const redir = await http.get(`${playOrigin}/plugin-ui/frame`);
    assert.equal(redir.status, 302, `Play /plugin-ui/frame expected 302 redirect, got ${redir.status}`);
    const loc = String(redir.header('location') || '');
    assert.ok(loc.startsWith(`${pluginUiOrigin}/plugin-ui/frame`), `Play /plugin-ui/frame redirected to wrong target: ${loc}`);
  });

  // 6. Mock Norulo bench SDK script
  await r.check('/__sandbox/norulo-bench.js serves mock JS SDK (200, noindex)', async () => {
    const res = await http.get(`${playOrigin}${PLATFORM_BINDINGS_CONTRACT.noruloBenchPath}`);
    assert.equal(res.status, 200, `/__sandbox/norulo-bench.js expected 200, got ${res.status}`);
    assert.match(String(res.header('content-type') || ''), /javascript/i, 'norulo-bench.js must have JS content-type');
    assert.ok(res.text.trim().length > 20 && !/^<!doctype html/i.test(res.text.trim()), 'norulo-bench.js returned empty or HTML fallback');
    assertRobotsNoindex(res, '/__sandbox/norulo-bench.js');
  });

  // 7. Migrated /t/env checks (401 without/wrong key; 200 with PAYTEST_KEY)
  await r.check('migrated /t/env rejects missing and wrong x-paytest-key with 401', async () => {
    const noKey = await http.get(`${playOrigin}${PLATFORM_BINDINGS_CONTRACT.paytestEnvPath}`, { unauthenticated: true });
    assert.equal(noKey.status, 401, `/t/env without key expected 401, got ${noKey.status}`);
    const badKey = await http.get(`${playOrigin}${PLATFORM_BINDINGS_CONTRACT.paytestEnvPath}`, {
      unauthenticated: true,
      headers: { 'x-paytest-key': 'invalid-smoke-paytest-key-000000' },
    });
    assert.equal(badKey.status, 401, `/t/env with wrong key expected 401, got ${badKey.status}`);
  });

  await r.check('migrated /t/env authenticated reports sandbox_only=true, USD currency & Stripe test mode', async () => {
    if (!config.paytestKey) {
      if (config.strict) assert.fail('PAYTEST_KEY is required in --strict mode');
      return { skip: true, reason: 'PAYTEST_KEY not set' };
    }
    const res = await http.get(`${playOrigin}${PLATFORM_BINDINGS_CONTRACT.paytestEnvPath}`, {
      headers: { 'x-paytest-key': config.paytestKey },
    });
    assert.equal(res.status, 200, `/t/env with PAYTEST_KEY expected 200, got ${res.status}: ${res.text.slice(0, 300)}`);
    assertRobotsNoindex(res, '/t/env authenticated');
    const envRep = res.json;
    assert.equal(envRep?.sandbox_only, true, `expected sandbox_only=true, got ${JSON.stringify(envRep?.problem || envRep)}`);
    assert.equal(envRep?.stripe?.key_mode, 'test', `expected stripe.key_mode=test, got ${envRep?.stripe?.key_mode}`);
    assert.notEqual(envRep?.stripe?.livemode, true, 'Stripe /t/env reported livemode=true!');
    assert.equal(envRep?.currency, 'usd', `expected currency=usd, got ${JSON.stringify(envRep?.currency)}`);
    if (envRep?.payment_model !== undefined) {
      assert.equal(envRep.payment_model, 'stripe_connect_direct', `expected payment_model=stripe_connect_direct, got ${JSON.stringify(envRep.payment_model)}`);
    }
    if (envRep?.webhooks !== undefined) {
      assert.ok(envRep.webhooks && typeof envRep.webhooks === 'object', 'expected /t/env webhooks object');
      for (const ep of PLATFORM_BINDINGS_CONTRACT.stripeWebhookEndpoints) {
        assert.equal(typeof envRep.webhooks[ep], 'boolean', `/t/env webhooks.${ep} expected boolean`);
      }
    }
    for (const removed of PLATFORM_BINDINGS_CONTRACT.removedTierKeys) {
      assert.equal(envRep?.[removed], undefined, `/t/env must not expose removed legacy vendor "${removed}"`);
    }
    assert.equal(envRep?.origins?.play, playOrigin, `expected origins.play=${playOrigin}, got ${envRep?.origins?.play}`);
    return `stripe=${envRep.stripe.key_mode} currency=${envRep.currency}`;
  });

  // 8. All 5 Cron lanes sanity via POST /__sandbox/cron
  await r.check('control auth gate: unauthenticated POST /__sandbox/cron is rejected (401/403)', async () => {
    const res = await control.runCron('* * * * *', { unauthenticated: true });
    assert.ok(res.status === 401 || res.status === 403, `unauthenticated POST /__sandbox/cron expected 401/403, got ${res.status}`);
  });

  await r.check('POST /__sandbox/cron rejects unknown cron expression (400)', async () => {
    if (!control.hasToken) {
      if (config.strict) assert.fail('SANDBOX_CONTROL_TOKEN is required in --strict mode');
      return { skip: true, reason: 'SANDBOX_CONTROL_TOKEN not set' };
    }
    const res = await control.runCron('99 99 * * *');
    assert.equal(res.status, 400, `unknown cron expected 400, got ${res.status}: ${res.text.slice(0, 200)}`);
  });

  for (const { lane, cron } of CRON_LANES) {
    await r.check(`cron lane "${lane}" (${cron}) executes cleanly via POST /__sandbox/cron`, async () => {
      if (!control.hasToken) {
        if (config.strict) assert.fail('SANDBOX_CONTROL_TOKEN is required in --strict mode');
        return { skip: true, reason: 'SANDBOX_CONTROL_TOKEN not set' };
      }
      const res = await control.runCron(cron);
      assert.equal(res.status, 200, `cron "${lane}" (${cron}) expected 200, got ${res.status}: ${res.text.slice(0, 300)}`);
      assert.equal(res.json?.ok, true, `cron "${lane}" expected ok=true, got ${JSON.stringify(res.json)}`);
      assert.equal(res.json?.cron, cron, `cron "${lane}" echoed wrong cron: ${JSON.stringify(res.json)}`);
      assert.ok(typeof res.json?.duration_ms === 'number' && res.json.duration_ms >= 0, `cron "${lane}" missing duration_ms`);
      assertRobotsNoindex(res, `cron ${lane}`);
      return `${res.json.duration_ms}ms`;
    });
  }

  return r.summary();
}

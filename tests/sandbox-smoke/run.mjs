#!/usr/bin/env node
// HearthCade 1:1 Mirror Sandbox Smoke Suite Runner
// Usage:
//   node tests/sandbox-smoke/run.mjs                      # full live smoke against Sandbox
//   node tests/sandbox-smoke/run.mjs --self-test          # offline prod-guard & contract verification
//   node tests/sandbox-smoke/run.mjs --only hosts-seo     # run selected suite(s)
//   node tests/sandbox-smoke/run.mjs --json               # emit JSON report
// Exit codes:
//   0 = all checks passed
//   1 = one or more smoke checks failed
//   2 = hard prod-host guard tripped (production/staging target refused)
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { writeFileSync } from 'node:fs';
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
  assertSandboxEnv,
  assertSandboxOrigins,
  assertSandboxUrl,
  checkSandboxUrl,
  createControlClient,
  createHttpClient,
  createSuiteRunner,
  hasFrameAncestors,
  hasRobotsNoindex,
  isStrictRobotsDisallowAll,
  parseCliArgs,
  parseCsp,
  resolveConfig,
} from './lib.mjs';
import { HOSTS_SEO_CONTRACT, SUITE_NAME as HOSTS_SEO_NAME, extractAssetPath, runHostsSeo } from './hosts-seo.mjs';
import { PLATFORM_BINDINGS_CONTRACT, SUITE_NAME as PLATFORM_BINDINGS_NAME, runPlatformBindings } from './platform-bindings.mjs';
import { TIER1_WEBHOOK_CONTRACT, SUITE_NAME as TIER1_WEBHOOKS_NAME, runTier1Webhooks, signStripePayload } from './tier1-webhooks.mjs';
import { TIER2_FAULT_MATRIX, TIER2_VENDORS, SUITE_NAME as TIER2_FAULTS_NAME, runTier2Faults } from './tier2-faults.mjs';

export const SUITES = Object.freeze([
  { name: HOSTS_SEO_NAME, run: runHostsSeo },
  { name: PLATFORM_BINDINGS_NAME, run: runPlatformBindings },
  { name: TIER1_WEBHOOKS_NAME, run: runTier1Webhooks },
  { name: TIER2_FAULTS_NAME, run: runTier2Faults },
]);

function printHelp() {
  console.log(`HearthCade 1:1 Mirror Sandbox Smoke Runner

Usage:
  node tests/sandbox-smoke/run.mjs [options] [suite ...]

Suites:
  hosts-seo          4-host reachability, assets, anti-indexing, CSP/HSTS, anti-discovery, cookies
  platform-bindings  /__sandbox/health, Assistant middleware, /mcp & OAuth DCR, Plugin UI, /t/env, 5 crons
  tier1-webhooks     Stripe Connect 3-endpoint negative/oversized/mixup matrix + removed legacy 404 checks
  tier2-faults       Happy + error fault-injection matrix across all 8 Tier-2 adapters (cleans up in finally)

Options:
  --self-test        Offline verification of prod-host guard, helpers, and contract exports (zero network)
  --only <a,b>       Run only specified suite(s) (comma-separated or repeatable)
  --suite <name>     Alias for --only
  --play <url>       Override SANDBOX_PLAY_ORIGIN (default: ${SANDBOX_DEFAULTS.playOrigin})
  --creator <url>    Override SANDBOX_CREATOR_ORIGIN (default: ${SANDBOX_DEFAULTS.creatorOrigin})
  --admin <url>      Override SANDBOX_ADMIN_ORIGIN (default: ${SANDBOX_DEFAULTS.adminOrigin})
  --plugin-ui <url>  Override SANDBOX_PLUGIN_UI_ORIGIN (default: ${SANDBOX_DEFAULTS.pluginUiOrigin})
  --timeout <ms>     Per-request timeout in ms (default: ${SANDBOX_DEFAULTS.timeoutMs})
  --retries <n>      Bounded retries on idempotent GET/HEAD (default: ${SANDBOX_DEFAULTS.retries})
  --strict           Fail instead of skipping when SANDBOX_CONTROL_TOKEN or PAYTEST_KEY is unset
  --json[=path]      Emit JSON report to stdout (or file path)
  --report <path>    Write JSON report to file path
  -h, --help         Show this help text

Exit codes: 0 = pass, 1 = smoke failure, 2 = prod-host guard refused target.`);
}

/**
 * Offline self-test verifying prod-host guard rejections, valid sandbox acceptance,
 * secret guards, header/CSP/cookie helpers, and all 4 module exports/contracts.
 */
export async function runSelfTest({ quiet = false } = {}) {
  const r = createSuiteRunner('self-test', { quiet });

  await r.check('prod-guard blocks every production, staging & non-sandbox host (exitCode=2)', () => {
    const forbidden = [
      'https://hearthcade.com',
      'https://hearthcade.com/',
      'https://www.hearthcade.com',
      'https://creator.hearthcade.com',
      'https://admin.hearthcade.com',
      'https://api.hearthcade.com',
      'https://HEARTHCADE.COM.',
      'https://creator.hearthcade.com:443',
      'https://hearthcade.app',
      'https://plugin-ui.hearthcade.app',
      'https://gcp-p123-live.hearthcade.app',
      'https://foo.bar--sandbox.hearthcade.app',
      'https://--sandbox.hearthcade.app',
      'https://gcp-staging.sanchai-a65.workers.dev',
      'https://gcp-staging.workers.dev',
      'https://game-creator-platform.sanchai-a65.workers.dev',
      'https://hearthcade-assistant.sanchai-a65.workers.dev',
      'http://sandbox.hearthcade.com',
      'http://127.0.0.1:8787',
      'ftp://sandbox.hearthcade.com',
      'not-a-url',
      '',
    ];
    for (const url of forbidden) {
      let caught = null;
      try {
        assertSandboxOrigins(url);
      } catch (err) {
        caught = err;
      }
      assert.ok(caught instanceof ProdGuardError, `Expected ProdGuardError for "${url}", got ${caught}`);
      assert.equal(caught.exitCode, PROD_GUARD_EXIT_CODE, `Expected exitCode=2 for "${url}"`);
    }
    return `${forbidden.length} forbidden targets blocked`;
  });

  await r.check('prod-guard accepts all canonical Sandbox origins & allowLocal opt-in', () => {
    const allowed = [
      'https://sandbox.hearthcade.com',
      'https://creator-sandbox.hearthcade.com',
      'https://admin-sandbox.hearthcade.com',
      'https://plugin-ui--sandbox.hearthcade.app',
      'https://gcp-abc123-preview--sandbox.hearthcade.app',
      'https://gcp-abc123-live--sandbox.hearthcade.app',
      'https://game-creator-platform-sandbox.sanchai-a65.workers.dev',
    ];
    const parsed = assertSandboxOrigins(allowed);
    assert.equal(parsed.length, allowed.length);
    assert.equal(checkSandboxUrl('http://127.0.0.1:8787', { allowLocal: true }).ok, true);
    return `${allowed.length} valid sandbox origins allowed`;
  });

  await r.check('secret & prod-ID guard blocks live Stripe keys and prod/staging resource IDs', () => {
    assert.throws(() => assertSandboxEnv({ STRIPE_SECRET_KEY: 'sk_live_abc' }), ProdGuardError);
    assert.throws(() => assertSandboxEnv({ STRIPE_SECRET_KEY: 'rk_live_abc' }), ProdGuardError);
    assert.throws(() => assertSandboxEnv({ D1_DATABASE_ID: FORBIDDEN_PROD_IDS.d1Ids[0] }), ProdGuardError);
    assert.throws(() => assertSandboxEnv({ OAUTH_KV_ID: FORBIDDEN_PROD_IDS.kvIds[0] }), ProdGuardError);
    assert.throws(() => assertSandboxEnv({ GAMES_BUCKET: FORBIDDEN_PROD_IDS.r2Buckets[0] }), ProdGuardError);
    assert.throws(() => assertSandboxEnv({ D1_DATABASE_NAME: FORBIDDEN_PROD_IDS.d1Names[0] }), ProdGuardError);
    assert.equal(
      assertSandboxEnv({
        STRIPE_SECRET_KEY: 'sk_test_ok',
        D1_DATABASE_ID: '45fe6bba-e103-43c9-aa85-2362f7f365c9',
        OAUTH_KV_ID: 'e828e900fe5c4b08b0339c8e3e4ceab0',
        GAMES_BUCKET: 'gcp-sandbox-games',
        D1_DATABASE_NAME: 'gcp-sandbox-db',
      }),
      true,
    );
  });

  await r.check('header, robots.txt, CSP, and host-only cookie assertion helpers', () => {
    assert.equal(hasRobotsNoindex(new Headers({ 'x-robots-tag': 'noindex, nofollow' })), true);
    assert.equal(hasRobotsNoindex(new Headers({ 'x-robots-tag': 'noindex' })), false);
    assert.equal(isStrictRobotsDisallowAll('User-agent: *\nDisallow: /\n'), true);
    assert.equal(isStrictRobotsDisallowAll('User-agent: *\nAllow: /\nDisallow: /api\n'), false);
    assert.equal(isStrictRobotsDisallowAll('User-agent: *\nDisallow: /\nSitemap: https://sandbox.hearthcade.com/sitemap.xml\n'), false);

    const csp = parseCsp("default-src 'none'; connect-src 'none'; frame-ancestors 'none'");
    assert.deepEqual(csp.get('connect-src'), ["'none'"]);
    assert.equal(hasFrameAncestors(new Headers({ 'content-security-policy': "frame-ancestors 'self'" }), "'self'"), true);
    assert.equal(hasFrameAncestors(new Headers({ 'content-security-policy': "frame-ancestors 'none'" }), "'self'"), false);

    assertHostOnlyCookies(['__Host-gcp_session=abc; Path=/; HttpOnly; SameSite=Lax; Secure']);
    assert.throws(() => assertNoProdCookieDomain(['__Secure-gcp_session=x; Domain=.hearthcade.com; Path=/; Secure']));
    assert.throws(() => assertNoProdCookieDomain(['__Host-gcp_session=x; Domain=.sandbox.hearthcade.com; Path=/; Secure']));
    assertNoSetCookie({ setCookies: [] });
    assert.throws(() => assertNoSetCookie({ setCookies: ['a=1'] }));
    assert.equal(extractAssetPath('<script type="module" src="/assets/index-Abc123.js"></script>'), '/assets/index-Abc123.js');
  });

  await r.check('CLI parsing, config resolution & webhook signing utilities', () => {
    const parsed = parseCliArgs(['--self-test', '--only', 'hosts-seo,tier1-webhooks', '--timeout', '9000', '--retries=1']);
    assert.equal(parsed.selfTest, true);
    assert.deepEqual(parsed.suites, ['hosts-seo', 'tier1-webhooks']);
    assert.equal(parsed.overrides.timeoutMs, 9000);
    assert.equal(parsed.overrides.retries, 1);

    const cfg = resolveConfig(
      {
        STRIPE_WEBHOOK_SECRET: 'whsec_platform_test',
        STRIPE_CONNECT_WEBHOOK_SECRET: 'whsec_connect_test',
        STRIPE_ACCOUNTS_WEBHOOK_SECRET: 'whsec_accounts_test',
      },
      parsed,
    );
    assert.equal(cfg.playOrigin, SANDBOX_DEFAULTS.playOrigin);
    assert.equal(cfg.pluginUiOrigin, SANDBOX_DEFAULTS.pluginUiOrigin);
    assert.equal(cfg.timeoutMs, 9000);
    assert.equal(cfg.retries, 1);
    assert.equal(cfg.stripeWebhookSecret, 'whsec_platform_test');
    assert.equal(cfg.stripeConnectWebhookSecret, 'whsec_connect_test');
    assert.equal(cfg.stripeAccountsWebhookSecret, 'whsec_accounts_test');
    assert.equal('diditWebhookSecret' in cfg, false);

    const stripeSig = signStripePayload('whsec_test_123', '{"ok":true}', 1700000000);
    assert.match(stripeSig, /^t=1700000000,v1=[0-9a-f]{64}$/);
  });

  await r.check('all 4 smoke modules export canonical runners and complete Connect+USD frozen contracts', () => {
    assert.equal(SUITES.length, 4);
    for (const s of SUITES) assert.equal(typeof s.run, 'function', `Suite ${s.name} missing run function`);
    assert.equal(HOSTS_SEO_CONTRACT.requiredRobotsTag, 'noindex, nofollow');
    assert.equal(PLATFORM_BINDINGS_CONTRACT.expectedCurrency, 'usd');
    assert.equal(PLATFORM_BINDINGS_CONTRACT.expectedPaymentModel, 'stripe_connect_direct');
    assert.deepEqual(PLATFORM_BINDINGS_CONTRACT.stripeWebhookEndpoints, ['platform', 'connect', 'accounts']);
    assert.equal(PLATFORM_BINDINGS_CONTRACT.cronLanes.length, 5);
    assert.equal(CRON_LANES.length, 5);
    assert.equal(TIER1_WEBHOOK_CONTRACT.providers.length, 1);
    assert.deepEqual(
      TIER1_WEBHOOK_CONTRACT.providers.map((p) => p.name),
      ['stripe'],
    );
    assert.deepEqual(TIER1_WEBHOOK_CONTRACT.endpoints, ['platform', 'connect', 'accounts']);
    assert.equal(TIER1_WEBHOOK_CONTRACT.removedLegacyPaths.length, 6);
    assert.equal(TIER2_VENDORS.length, 8);
    assert.equal(TIER2_FAULT_MATRIX.sanctions, undefined);
    for (const v of ['desktop', 'email', 'norulo', 'ads', 'turnstile', 'turn', 'push', 'ai']) {
      assert.ok(TIER2_FAULT_MATRIX[v], `Missing Tier-2 vendor "${v}" in TIER2_FAULT_MATRIX`);
      assert.ok(TIER2_FAULT_MATRIX[v].errors.length >= 6, `Vendor "${v}" fault matrix too small`);
    }
    return `4 suites, 5 crons, 3 Stripe Connect webhook endpoints, ${TIER2_VENDORS.length} Tier-2 adapters`;
  });

  return r.summary();
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  let cli;
  try {
    cli = parseCliArgs(argv);
  } catch (err) {
    console.error(`[sandbox-smoke] ${err.message}`);
    return 1;
  }

  if (cli.help) {
    printHelp();
    return 0;
  }

  let config;
  try {
    config = resolveConfig(env, cli);
  } catch (err) {
    if (err instanceof ProdGuardError) {
      console.error(err.message);
      return PROD_GUARD_EXIT_CODE;
    }
    console.error(`[sandbox-smoke] configuration error: ${err.message}`);
    return 1;
  }

  const quiet = cli.json && !cli.reportPath;
  const startedAt = new Date().toISOString();
  const t0 = Date.now();

  if (cli.selfTest) {
    if (!quiet) console.log('HearthCade Sandbox Smoke — Offline Self-Test');
    const summary = await runSelfTest({ quiet });
    const report = {
      mode: 'self-test',
      startedAt,
      durationMs: Date.now() - t0,
      passed: summary.passed,
      failed: summary.failed,
      skipped: summary.skipped,
      suites: [summary],
    };
    if (cli.reportPath) writeFileSync(cli.reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
    if (cli.json && !cli.reportPath) console.log(JSON.stringify(report, null, 2));
    else console.log(`\nSelf-test complete: ${summary.passed} passed, ${summary.failed} failed, ${summary.skipped} skipped (${report.durationMs}ms)`);
    return summary.failed > 0 ? 1 : 0;
  }

  const selectedNames = cli.suites.length ? cli.suites : SUITES.map((s) => s.name);
  const selected = [];
  for (const name of selectedNames) {
    const found = SUITES.find((s) => s.name === name);
    if (!found) {
      console.error(`[sandbox-smoke] Unknown suite "${name}". Available: ${SUITES.map((s) => s.name).join(', ')}`);
      return 1;
    }
    if (!selected.includes(found)) selected.push(found);
  }

  if (!quiet) {
    console.log(`HearthCade Sandbox Smoke — Live Run`);
    console.log(`  Play:      ${config.playOrigin}`);
    console.log(`  Creator:   ${config.creatorOrigin}`);
    console.log(`  Admin:     ${config.adminOrigin}`);
    console.log(`  Plugin UI: ${config.pluginUiOrigin}`);
    if (config.proxyConfigured && !config.nodeUseEnvProxy) {
      console.log('  Note: HTTP(S)_PROXY detected without NODE_USE_ENV_PROXY=1; prefer scripts/smoke-sandbox.sh or NODE_USE_ENV_PROXY=1.');
    }
  }

  const http = createHttpClient(config);
  const control = createControlClient(http, config);
  const suiteResults = [];

  try {
    for (const suite of selected) {
      if (!quiet) console.log(`\n── Suite: ${suite.name} ──`);
      const res = await suite.run({ config, http, control, quiet });
      suiteResults.push(res);
    }
  } catch (err) {
    if (err instanceof ProdGuardError) {
      console.error(err.message);
      return PROD_GUARD_EXIT_CODE;
    }
    console.error(`[sandbox-smoke] fatal error: ${err?.stack || err}`);
    return 1;
  }

  const passed = suiteResults.reduce((n, s) => n + s.passed, 0);
  const failed = suiteResults.reduce((n, s) => n + s.failed, 0);
  const skipped = suiteResults.reduce((n, s) => n + s.skipped, 0);
  const report = {
    mode: 'live',
    startedAt,
    durationMs: Date.now() - t0,
    origins: {
      play: config.playOrigin,
      creator: config.creatorOrigin,
      admin: config.adminOrigin,
      pluginUi: config.pluginUiOrigin,
    },
    passed,
    failed,
    skipped,
    suites: suiteResults,
  };

  if (cli.reportPath) writeFileSync(cli.reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  if (cli.json && !cli.reportPath) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`\nSandbox smoke complete: ${passed} passed, ${failed} failed, ${skipped} skipped (${report.durationMs}ms)`);
  }

  return failed > 0 ? 1 : 0;
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try {
    const selfPath = resolve(fileURLToPath(import.meta.url)).toLowerCase();
    const argPath = resolve(process.argv[1]).toLowerCase();
    return selfPath === argPath;
  } catch {
    return false;
  }
})();

if (isEntrypoint) {
  const code = await main(process.argv.slice(2), process.env);
  process.exit(code);
}

// Orchestrator for HearthCade Persistent Mirror Sandbox End-to-End Suite.
// Usage:
//   node tests/sandbox-e2e/run.mjs --self-test
//   SANDBOX_CONTROL_TOKEN=... node tests/sandbox-e2e/run.mjs [--only=auth-sites,third-parties] [--report=path.json]
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  CleanupVerificationError,
  INBOX_CHANNELS,
  PROD_GUARD_EXIT_CODE,
  ProdGuardError,
  RUN_ID_RE,
  SANDBOX_DEFAULTS,
  assertNoLiveSecretsOrIds,
  assertSandboxOrigins,
  createCleanupLedger,
  createControlClient,
  createHttpClient,
  createRunIdentity,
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
} from './lib.mjs';
import { SUITE_NAME as AUTH_SUITE, runAuthSitesSuite } from './auth-sites.mjs';
import { SUITE_NAME as CREATOR_SUITE, runCreatorGameHostSuite } from './creator-game-host.mjs';
import { SUITE_NAME as COMMERCE_SUITE, runCommercePayoutsSuite } from './commerce-payouts.mjs';
import {
  SUITE_NAME as THIRD_PARTIES_SUITE,
  THIRD_PARTY_FAULT_MATRIX,
  runThirdPartiesSuite,
} from './third-parties.mjs';

export const SUITES = Object.freeze([
  { name: AUTH_SUITE, run: runAuthSitesSuite },
  { name: CREATOR_SUITE, run: runCreatorGameHostSuite },
  { name: COMMERCE_SUITE, run: runCommercePayoutsSuite },
  { name: THIRD_PARTIES_SUITE, run: runThirdPartiesSuite },
]);

export function parseCliArgs(argv) {
  const opts = { selfTest: false, only: null, report: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--self-test') opts.selfTest = true;
    else if (a === '--json') opts.json = true;
    else if (a.startsWith('--only=') || a.startsWith('--suite=')) {
      const val = a.split('=')[1] || '';
      opts.only = val.split(',').map((s) => s.trim()).filter(Boolean);
    } else if ((a === '--only' || a === '--suite') && argv[i + 1]) {
      opts.only = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    } else if (a.startsWith('--report=')) {
      opts.report = a.slice('--report='.length);
    } else if (a === '--report' && argv[i + 1]) {
      opts.report = argv[++i];
    }
  }
  return opts;
}

/**
 * Offline self-test mode (`--self-test`): validates prod-host guard, unique run-ID naming,
 * cleanup ledger + zero-residue verification invariants, fault matrix completeness, and crypto helpers
 * with zero network calls.
 */
export async function runSelfTest() {
  const checks = [];
  const check = async (name, fn) => {
    const t0 = Date.now();
    await fn();
    checks.push({ name, status: 'pass', ms: Date.now() - t0 });
    console.log(`  ✓ [self-test] ${name}`);
  };

  await check('assertSandboxOrigins accepts canonical 4-host Sandbox topology', () => {
    const ok = assertSandboxOrigins(SANDBOX_DEFAULTS);
    assert.equal(ok.play, 'https://sandbox.hearthcade.com');
    assert.equal(ok.creator, 'https://creator-sandbox.hearthcade.com');
    assert.equal(ok.admin, 'https://admin-sandbox.hearthcade.com');
    assert.equal(ok.pluginUiOrigin, 'https://plugin-ui--sandbox.hearthcade.app');
    assert.equal(
      validateSandboxOrigin('https://gcp-abc12345-preview--sandbox.hearthcade.app/', 'game'),
      'https://gcp-abc12345-preview--sandbox.hearthcade.app',
    );
  });

  await check('assertSandboxOrigins refuses all production, non---sandbox .hearthcade.app, and gcp-staging* hosts with exitCode=2', () => {
    const forbidden = [
      'https://hearthcade.com',
      'https://hearthcade.com.',
      'https://www.hearthcade.com',
      'https://creator.hearthcade.com',
      'https://admin.hearthcade.com',
      'https://hearthcade.app',
      'https://gcp-abc123-live.hearthcade.app',
      'https://plugin-ui.hearthcade.app',
      'https://a.b--sandbox.hearthcade.app',
      'https://gcp-staging.sanchai-a65.workers.dev',
      'https://gcp-staging-alt.workers.dev',
      'http://sandbox.hearthcade.com',
    ];
    for (const badUrl of forbidden) {
      assert.throws(
        () => validateSandboxOrigin(badUrl, 'test'),
        (err) => err instanceof ProdGuardError && err.exitCode === PROD_GUARD_EXIT_CODE,
        `Expected ProdGuardError(exitCode=2) for ${badUrl}`,
      );
    }
    assert.throws(
      () => assertNoLiveSecretsOrIds({ STRIPE_SECRET_KEY: 'sk_live_12345' }),
      (err) => err instanceof ProdGuardError && err.exitCode === PROD_GUARD_EXIT_CODE,
    );
    assert.throws(
      () => assertNoLiveSecretsOrIds({ STRIPE_SECRET_KEY: 'rk_live_12345' }),
      (err) => err instanceof ProdGuardError && err.exitCode === PROD_GUARD_EXIT_CODE,
    );
    const cfg = resolveSandboxConfig({
      STRIPE_WEBHOOK_SECRET: 'whsec_plat',
      STRIPE_CONNECT_WEBHOOK_SECRET: 'whsec_conn',
      STRIPE_ACCOUNTS_WEBHOOK_SECRET: 'whsec_acct',
    });
    assert.equal(cfg.stripeWebhookSecret, 'whsec_plat');
    assert.equal(cfg.stripeConnectWebhookSecret, 'whsec_conn');
    assert.equal(cfg.stripeAccountsWebhookSecret, 'whsec_acct');
  });

  await check('createRunIdentity generates unique sbx_e2e_<ts>_<rand> prefixes, @sandbox-e2e.invalid emails, and valid 2..16-char display names', () => {
    const r1 = createRunIdentity();
    const r2 = createRunIdentity();
    assert.match(r1.id, RUN_ID_RE);
    assert.match(r2.id, RUN_ID_RE);
    assert.notEqual(r1.id, r2.id);
    assert.match(r1.email('auth'), new RegExp(`^${r1.id}_auth@sandbox-e2e\\.invalid$`));
    for (const tag of ['auth', 'creator', 'player', 'suppressed', '', 'very_long_role_tag_name']) {
      const dn = r1.displayName(tag);
      const len = Array.from(dn.normalize('NFC')).length;
      assert.ok(len >= 2 && len <= 16, `displayName(${JSON.stringify(tag)})="${dn}" has length ${len}, expected 2..16`);
    }
    assert.ok(r1.slug('arena').startsWith(r1.slugPrefix) && r1.slug('arena').length <= 48);
    assert.ok(r1.room('arena').startsWith(r1.slugPrefix) && r1.room('arena').length <= 40);
    assert.ok(r1.projectTitle('Arena').startsWith(r1.id) && r1.projectTitle('Arena').length <= 80);
    assert.ok(r1.kvKey('k').startsWith(`${r1.id}:`));
    assert.ok(r1.r2Key('f').startsWith(`${r1.id}/`));
    assert.equal(r1.belongsToRun(r1.email('auth')), true);
    assert.equal(r1.belongsToRun(r1.slug('arena')), true);
    assert.equal(r1.belongsToRun(r2.email('auth')), false);
  });

  await check('cleanup plan enforces LIFO teardown, fault/inbox clears, DELETE /__sandbox/state, and verify_zero_residue', () => {
    const run = createRunIdentity();
    const ledger = createCleanupLedger(run);
    ledger.addSocket({ readyState: 3, close() {} }, 'ws1');
    ledger.addProject({ id: 'p1', slug: run.slug('p1') });
    ledger.addAccount({ email: run.email('u1'), userId: 'u1' });
    ledger.trackFault('email');

    const steps = planCleanupSteps(ledger.snapshot(), run.id);
    const kinds = steps.map((s) => s.kind);
    assert.equal(kinds[0], 'close_socket');
    assert.ok(kinds.indexOf('offline_project') < kinds.indexOf('delete_project'));
    assert.ok(kinds.indexOf('delete_project') < kinds.indexOf('delete_account'));
    assert.ok(kinds.indexOf('delete_account') < kinds.indexOf('clear_faults'));
    assert.ok(kinds.indexOf('clear_faults') < kinds.indexOf('clear_inboxes'));
    assert.ok(kinds.indexOf('clear_inboxes') < kinds.indexOf('delete_sandbox_state'));
    assert.equal(kinds[kinds.length - 1], 'verify_zero_residue');
    const stateStep = steps.find((s) => s.kind === 'delete_sandbox_state');
    assert.equal(stateStep.prefix, run.id);
    const inboxStep = steps.find((s) => s.kind === 'clear_inboxes');
    assert.deepEqual(inboxStep.channels, [...INBOX_CHANNELS]);
  });

  await check('all 4 suite modules and all 8 Tier-2 fault matrices are wired with complete error coverage', () => {
    assert.deepEqual(
      SUITES.map((s) => s.name),
      ['auth-sites', 'creator-game-host', 'commerce-payouts', 'third-parties'],
    );
    for (const s of SUITES) assert.equal(typeof s.run, 'function');

    const requiredMatrix = {
      email: ['400', '401', '429', 'suppressed', '500', 'timeout', 'partial'],
      norulo: ['empty', '400', '401', '429', '500', 'timeout'],
      ads: ['400_bad_event', '401', '429', '500', 'timeout'],
      turnstile: ['fail', 'replay', '401', '429', '500', 'timeout'],
      turn: ['empty', '401', '429', '500', 'timeout'],
      push: ['410', '401', '429', '500', 'timeout', 'partial'],
      desktop: ['403', '404', '429', '500', 'timeout'],
      ai: ['ok_mock', '3040', '429', '500', 'timeout', 'malformed_json'],
    };
    assert.equal(Object.keys(THIRD_PARTY_FAULT_MATRIX).length, 8);
    assert.deepEqual(Object.keys(THIRD_PARTY_FAULT_MATRIX).sort(), Object.keys(requiredMatrix).sort());
    for (const [vendor, scenarios] of Object.entries(requiredMatrix)) {
      for (const sc of scenarios) {
        assert.ok(
          THIRD_PARTY_FAULT_MATRIX[vendor].includes(sc),
          `THIRD_PARTY_FAULT_MATRIX.${vendor} missing required scenario "${sc}"`,
        );
      }
    }
  });

  await check('crypto, PKCE, SSE, and Web Push helpers produce valid protocol outputs', async () => {
    // RFC 6238 SHA-1 test vector: secret "12345678901234567890" (GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ), t=59s -> step=1 -> 287082
    assert.equal(totpAtStep('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 1), '287082');
    assert.match(totpNow('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'), /^\d{6}$/);
    assert.match(signStripeWebhook('{}', 'whsec_test', 1700000000), /^t=1700000000,v1=[0-9a-f]{64}$/);
    const jwt = signNoruloAssertion({ sub: 'u1', exp: 9999999999 }, 'signing_key');
    assert.equal(jwt.split('.').length, 3);
    const sub = await makePushSubscription('https://fcm.googleapis.com/fcm/send/sbx_self_test');
    assert.equal(Buffer.from(sub.keys.p256dh, 'base64url').length, 65);
    assert.equal(Buffer.from(sub.keys.auth, 'base64url').length, 16);
    const pkce = makePkce();
    assert.ok(pkce.verifier.length >= 40 && pkce.challenge.length >= 40);
    const evs = parseSseEvents('event: delta\ndata: {"t":"hi"}\n\nevent: done\ndata: {"ok":true}\n\n');
    assert.equal(evs.length, 2);
    assert.equal(evs[1].event, 'done');
  });

  await check('createHttpClient enforces prod-host guard before sending any request', async () => {
    const client = createHttpClient(SANDBOX_DEFAULTS.play);
    await assert.rejects(
      () => client.get('https://hearthcade.com/api/me'),
      (err) => err instanceof ProdGuardError && err.exitCode === PROD_GUARD_EXIT_CODE,
    );
    await assert.rejects(
      () => client.get('https://gcp-staging.sanchai-a65.workers.dev/t/env'),
      (err) => err instanceof ProdGuardError && err.exitCode === PROD_GUARD_EXIT_CODE,
    );
  });

  return { ok: true, mode: 'self-test', checks };
}

/**
 * Runs the live E2E suite against the configured Sandbox environment with mandatory
 * `finally` cleanup and post-cleanup zero-residue verification.
 */
export async function runLiveE2e(env = process.env, cliOpts = {}) {
  if (env.SANDBOX_E2E_KEEP_AUTO_SELECT_FAMILY !== '1') {
    pinStableIpFamily();
  }
  const config = resolveSandboxConfig(env, { allowLocalhost: cliOpts.allowLocalhost === true });
  const run = createRunIdentity();
  const ledger = createCleanupLedger(run);
  const control = createControlClient(config, run);

  const registry = Array.isArray(cliOpts.suites) ? cliOpts.suites : SUITES;
  const selected = cliOpts.only?.length
    ? registry.filter((s) => cliOpts.only.includes(s.name))
    : registry;
  if (!selected.length) {
    throw new Error(`No matching suites for --only=${cliOpts.only?.join(',')}. Valid: ${SUITES.map((s) => s.name).join(', ')}`);
  }

  console.log(`[sandbox-e2e] Starting live run ${run.id}`);
  console.log(`[sandbox-e2e] Targets: play=${config.play} creator=${config.creator} admin=${config.admin} game=*${config.gameHostSuffix}.${config.gameHost}`);

  const startedAt = Date.now();
  const allResults = [];
  let suiteError = null;
  let cleanupReport = null;
  let verificationResult = null;
  let cleanupError = null;

  try {
    for (const suite of selected) {
      console.log(`\n=== Suite: ${suite.name} ===`);
      const results = await suite.run({ config, run, control, ledger });
      allResults.push(...results);
    }
  } catch (err) {
    suiteError = err;
    console.error(`[sandbox-e2e] Uncaught suite error: ${err?.stack || err}`);
  } finally {
    console.log(`\n=== Mandatory Cleanup & Zero-Residue Verification (${run.id}) ===`);
    try {
      cleanupReport = await ledger.executeCleanup(control);
      console.log(
        `[sandbox-e2e] Cleanup executed: sockets=${cleanupReport.closedSockets} projects=${cleanupReport.deletedProjects} accounts=${cleanupReport.deletedAccounts} faultsCleared=${cleanupReport.clearedFaults} inboxes=${cleanupReport.clearedInboxes.join(',')}`,
      );
      if (cleanupReport.warnings.length) {
        console.warn(`[sandbox-e2e] Cleanup warnings: ${cleanupReport.warnings.join(' | ')}`);
      }
      verificationResult = await ledger.verifyZeroResidue(control, config);
      console.log(`[sandbox-e2e] Zero-residue read-back PASSED for ${run.id}`);
    } catch (err) {
      cleanupError = err;
      console.error(`[sandbox-e2e] CLEANUP / ZERO-RESIDUE FAILURE: ${err?.message || err}`);
    }
  }

  const passed = allResults.filter((r) => r.status === 'pass').length;
  const failed = allResults.filter((r) => r.status === 'fail').length;
  const skipped = allResults.filter((r) => r.status === 'skip').length;
  const durationMs = Date.now() - startedAt;

  const summary = {
    ok: failed === 0 && !suiteError && !cleanupError,
    runId: run.id,
    durationMs,
    counts: { passed, failed, skipped, total: allResults.length },
    results: allResults,
    cleanup: cleanupReport,
    zeroResidueVerified: Boolean(verificationResult?.ok) && !cleanupError,
    suiteError: suiteError ? String(suiteError.message || suiteError) : null,
    cleanupError: cleanupError ? String(cleanupError.message || cleanupError) : null,
  };

  if (cliOpts.report) {
    writeFileSync(cliOpts.report, JSON.stringify(summary, null, 2));
  }
  if (cliOpts.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(
      `\n[sandbox-e2e] Summary (${run.id}): ${passed} passed, ${failed} failed, ${skipped} skipped in ${(durationMs / 1000).toFixed(1)}s | zeroResidue=${summary.zeroResidueVerified}`,
    );
  }

  return summary;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const opts = parseCliArgs(argv);
  if (opts.selfTest) {
    console.log('[sandbox-e2e] Running offline --self-test...');
    const res = await runSelfTest();
    if (opts.json) console.log(JSON.stringify(res, null, 2));
    console.log(`[sandbox-e2e] Self-test PASSED (${res.checks.length} checks).`);
    return 0;
  }

  try {
    const summary = await runLiveE2e(env, opts);
    return summary.ok ? 0 : 1;
  } catch (err) {
    if (err instanceof ProdGuardError) {
      console.error(`[sandbox-e2e] FATAL ${err.message}`);
      return PROD_GUARD_EXIT_CODE;
    }
    if (err instanceof CleanupVerificationError) {
      console.error(`[sandbox-e2e] FATAL ${err.message}`);
      return 1;
    }
    console.error(`[sandbox-e2e] FATAL ${err?.stack || err}`);
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const code = await main(process.argv.slice(2), process.env);
  process.exit(code);
}

// Verifies 1:1 structural parity and strict isolation between production and sandbox Wrangler configs
// (Stripe Connect + USD), scripts/sandbox-guard.mjs prod protections, package.json scripts,
// CI dry-run/DCE workflow, paytest migration, and SANDBOX_SEED_SETTINGS validity against SETTING_DEFS.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import {
  assertNoLiveSecrets,
  assertSandboxConfig,
  assertSandboxUrl,
  readJsoncFile,
} from '../scripts/sandbox-guard.mjs';
import { SANDBOX_SEED_SETTINGS } from '../scripts/sandbox-seed.mjs';

register('./ts-hook.mjs', import.meta.url);
const { SETTING_DEFS } = await import('../src/settings.ts');
const { SANDBOX_SETTING_DEFS } = await import('../src/sandbox/ai.ts');

const root = fileURLToPath(new URL('..', import.meta.url));
const prodPlatform = readJsoncFile(join(root, 'wrangler.jsonc'));
const sbxPlatform = readJsoncFile(join(root, 'wrangler.sandbox.jsonc'));
const prodAssistant = readJsoncFile(join(root, 'assistant/wrangler.jsonc'));
const sbxAssistant = readJsoncFile(join(root, 'assistant/wrangler.sandbox.jsonc'));
const prodCompute = readJsoncFile(join(root, 'compute/wrangler.jsonc'));
const sbxCompute = readJsoncFile(join(root, 'compute/wrangler.sandbox.jsonc'));
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const ciYml = readFileSync(join(root, '.github/workflows/test.yml'), 'utf8');

test('platform configs maintain 1:1 runtime parity while isolating all stateful resources and routes (Stripe Connect + USD)', () => {
  // Build-time DCE stage switches
  assert.equal(prodPlatform.define?.__HC_STAGE__, '"production"');
  assert.equal(sbxPlatform.define?.__HC_STAGE__, '"sandbox"');

  // Identical runtime & structural fields
  assert.equal(sbxPlatform.main, prodPlatform.main);
  assert.equal(sbxPlatform.compatibility_date, prodPlatform.compatibility_date);
  assert.deepEqual(sbxPlatform.compatibility_flags, prodPlatform.compatibility_flags);
  assert.equal(sbxPlatform.workers_dev, false);
  assert.equal(sbxPlatform.preview_urls, false);
  assert.equal(sbxPlatform.assets.directory, prodPlatform.assets.directory);
  assert.equal(sbxPlatform.assets.binding, prodPlatform.assets.binding);
  assert.equal(sbxPlatform.assets.not_found_handling, prodPlatform.assets.not_found_handling);
  assert.deepEqual(sbxPlatform.assets.run_worker_first, ['/*'], 'sandbox routes all requests (incl. assets) through the admin-only entry gate');
  assert.deepEqual(sbxPlatform.worker_loaders, prodPlatform.worker_loaders);
  assert.deepEqual(sbxPlatform.durable_objects, prodPlatform.durable_objects);
  assert.equal(sbxPlatform.browser, undefined, 'sandbox must NEVER bind Browser Rendering (zero real billing)');
  assert.deepEqual(sbxPlatform.ai, { binding: 'AI' }, 'sandbox binds Workers AI strictly behind hearthcade-sandbox AI Gateway');
  assert.deepEqual(sbxPlatform.triggers, prodPlatform.triggers);
  assert.deepEqual(sbxPlatform.rules, prodPlatform.rules);
  assert.deepEqual(sbxPlatform.observability, prodPlatform.observability);
  assert.equal(prodPlatform.observability?.enabled, true);
  assert.equal(prodPlatform.observability?.traces?.enabled, true, 'platform Workers must enable Workers Traces');
  assert.equal(prodPlatform.observability?.redact_query_string, true, 'platform Workers must redact query strings in logs/traces');

  // All 8 active DO classes initialized in sandbox migrations
  const activeDoClasses = prodPlatform.durable_objects.bindings.map((b) => b.class_name).sort();
  const sbxMigratedClasses = sbxPlatform.migrations.flatMap((m) => m.new_sqlite_classes || []).sort();
  assert.deepEqual(sbxMigratedClasses, activeDoClasses);

  // Rate limits: identical bindings, limits & periods, 100% disjoint namespace_ids (6201-6205)
  assert.equal(sbxPlatform.ratelimits.length, prodPlatform.ratelimits.length);
  const prodRlIds = new Set(prodPlatform.ratelimits.map((r) => String(r.namespace_id)));
  for (let i = 0; i < prodPlatform.ratelimits.length; i++) {
    assert.equal(sbxPlatform.ratelimits[i].name, prodPlatform.ratelimits[i].name);
    assert.deepEqual(sbxPlatform.ratelimits[i].simple, prodPlatform.ratelimits[i].simple);
    assert.ok(!prodRlIds.has(String(sbxPlatform.ratelimits[i].namespace_id)), `RL namespace_id overlap: ${sbxPlatform.ratelimits[i].namespace_id}`);
  }
  assert.deepEqual(sbxPlatform.ratelimits.map((r) => String(r.namespace_id)), ['6201', '6202', '6203', '6204', '6205']);

  // Disjoint names, routes, D1, R2, KV, service bindings, and omitted send_email
  assert.equal(sbxPlatform.name, 'game-creator-platform-sandbox');
  assert.notEqual(sbxPlatform.name, prodPlatform.name);
  assert.equal(sbxPlatform.send_email, undefined, 'sandbox must NEVER bind send_email');
  assert.ok(Array.isArray(prodPlatform.send_email) && prodPlatform.send_email.length === 1);

  const prodRoutes = new Set(prodPlatform.routes.map((r) => r.pattern));
  for (const r of sbxPlatform.routes) {
    assert.ok(!prodRoutes.has(r.pattern), `route overlap: ${r.pattern}`);
  }
  assert.deepEqual(
    sbxPlatform.routes.map((r) => r.pattern),
    ['sandbox.hearthcade.com', 'creator-sandbox.hearthcade.com', 'admin-sandbox.hearthcade.com', '*--sandbox.hearthcade.app/*'],
  );

  // Real provisioned disjoint sandbox IDs
  assert.equal(sbxPlatform.d1_databases[0].database_name, 'gcp-sandbox-db');
  assert.equal(sbxPlatform.d1_databases[0].database_id, '45fe6bba-e103-43c9-aa85-2362f7f365c9');
  assert.notEqual(sbxPlatform.d1_databases[0].database_name, prodPlatform.d1_databases[0].database_name);
  assert.notEqual(sbxPlatform.d1_databases[0].database_id, prodPlatform.d1_databases[0].database_id);
  assert.equal(sbxPlatform.r2_buckets[0].bucket_name, 'gcp-sandbox-games');
  assert.notEqual(sbxPlatform.r2_buckets[0].bucket_name, prodPlatform.r2_buckets[0].bucket_name);
  assert.equal(sbxPlatform.kv_namespaces[0].id, 'e828e900fe5c4b08b0339c8e3e4ceab0');
  assert.notEqual(sbxPlatform.kv_namespaces[0].id, prodPlatform.kv_namespaces[0].id);
  assert.equal(sbxPlatform.services[0].service, 'hearthcade-assistant-sandbox');
  assert.notEqual(sbxPlatform.services[0].service, prodPlatform.services[0].service);
  const prodComputeBinding = prodPlatform.services.find((s) => s.binding === 'COMPUTE');
  const sbxComputeBinding = sbxPlatform.services.find((s) => s.binding === 'COMPUTE');
  assert.equal(prodComputeBinding?.service, 'hearthcade-compute');
  assert.equal(sbxComputeBinding?.service, 'hearthcade-compute-sandbox');
  assert.notEqual(sbxComputeBinding?.service, prodComputeBinding?.service);

  // Sandbox vars invariants (strictly Connect + USD; ZERO Wise/TaxBandits vars)
  assert.equal(sbxPlatform.vars.DEPLOY_DRIVER, 'shared');
  assert.equal(sbxPlatform.vars.PUBLIC_ORIGIN, 'https://sandbox.hearthcade.com');
  assert.equal(sbxPlatform.vars.CREATOR_ORIGIN, 'https://creator-sandbox.hearthcade.com');
  assert.equal(sbxPlatform.vars.ADMIN_ORIGIN, 'https://admin-sandbox.hearthcade.com');
  assert.equal(sbxPlatform.vars.GAME_HOST, 'hearthcade.app');
  assert.equal(sbxPlatform.vars.GAME_HOST_SUFFIX, '--sandbox');
  assert.equal(sbxPlatform.vars.GAMES_BUCKET, 'gcp-sandbox-games');
  assert.equal(sbxPlatform.vars.CF_ACCESS_TEAM_DOMAIN, 'proud-meadow-e01c.cloudflareaccess.com');
  assert.equal(sbxPlatform.vars.CF_ACCESS_AUD, '5678f662f54b8836c33bb3276afa2bb511a3318bddd07f3c6a20168e8d770f47');
  assert.equal(sbxPlatform.vars.SANDBOX_ADMIN_EMAILS, 'sanchai20@163.com,danuberiverferryman@gmail.com');
  assert.equal(sbxPlatform.vars.CF_ACCESS_SERVICE_CLIENT_ID, 'e2350845aa3d1348abe35190623e23a1.access');

  // Production Admin Cloudflare Access SSO vars (strictly disjoint AUD from sandbox, ZERO SANDBOX_* / service-client vars)
  assert.equal(prodPlatform.vars.CF_ACCESS_TEAM_DOMAIN, 'proud-meadow-e01c.cloudflareaccess.com');
  assert.equal(prodPlatform.vars.CF_ACCESS_AUD, 'b608e597228222f7481efc56b23b727c031446ac26f427682eec71c7558cc4c5');
  assert.equal(prodPlatform.vars.ADMIN_EMAILS, 'danuberiverferryman@gmail.com');
  assert.notEqual(prodPlatform.vars.CF_ACCESS_AUD, sbxPlatform.vars.CF_ACCESS_AUD, 'prod and sandbox CF_ACCESS_AUD must be disjoint');
  const prodAudSet = new Set(String(prodPlatform.vars.CF_ACCESS_AUD).split(/[\s,]+/).filter(Boolean));
  const sbxAudList = String(sbxPlatform.vars.CF_ACCESS_AUD).split(/[\s,]+/).filter(Boolean);
  for (const aud of sbxAudList) {
    assert.equal(prodAudSet.has(aud), false, `CF_ACCESS_AUD overlap between prod and sandbox: ${aud}`);
  }
  assert.deepEqual(
    Object.keys(prodPlatform.vars).filter((k) => k.startsWith('SANDBOX_')),
    [],
    'prod wrangler.jsonc must have zero SANDBOX_* vars',
  );
  assert.equal(Object.hasOwn(prodPlatform.vars, 'CF_ACCESS_SERVICE_CLIENT_ID'), false, 'prod wrangler.jsonc must never carry CF_ACCESS_SERVICE_CLIENT_ID');
  assert.equal(sbxPlatform.vars.AI_GATEWAY_ID, 'hearthcade-sandbox', 'sandbox must route AI strictly through hearthcade-sandbox AI Gateway');
  assert.notEqual(sbxPlatform.vars.AI_GATEWAY_ID, prodPlatform.vars.AI_GATEWAY_ID, 'sandbox AI_GATEWAY_ID must differ from prod');
  assert.equal(Object.hasOwn(sbxPlatform.vars, 'WISE_API_BASE'), false, 'WISE_API_BASE must not exist on Connect branch');
  assert.equal(Object.hasOwn(sbxPlatform.vars, 'TAXBANDITS_ENV'), false, 'TAXBANDITS_ENV must not exist on Connect branch');

  assert.equal(assertSandboxConfig(sbxPlatform, 'wrangler.sandbox.jsonc'), true);
});

test('assistant configs maintain 1:1 runtime parity with disjoint sandbox bindings', () => {
  assert.equal(prodAssistant.define?.__HC_STAGE__, '"production"');
  assert.equal(prodAssistant.define?.['import.meta.url'], '"file:///assistant/index.js"');
  assert.equal(sbxAssistant.define?.__HC_STAGE__, '"sandbox"');
  assert.equal(sbxAssistant.define?.['import.meta.url'], '"file:///assistant/index.js"');

  assert.equal(sbxAssistant.name, 'hearthcade-assistant-sandbox');
  assert.equal(sbxAssistant.main, prodAssistant.main);
  assert.equal(sbxAssistant.compatibility_date, prodAssistant.compatibility_date);
  assert.deepEqual(sbxAssistant.compatibility_flags, prodAssistant.compatibility_flags);
  assert.deepEqual(sbxAssistant.alias, prodAssistant.alias);
  assert.deepEqual(sbxAssistant.limits, prodAssistant.limits);
  assert.deepEqual(sbxAssistant.triggers, { crons: [] }, 'sandbox assistant must have 0 cron triggers (no hourly Browser Rendering doc render)');
  assert.deepEqual(sbxAssistant.ai, { binding: 'AI' }, 'sandbox assistant binds Workers AI strictly behind hearthcade-sandbox AI Gateway');
  assert.equal(sbxAssistant.browser, undefined, 'sandbox assistant must NEVER bind Browser Rendering (zero real billing)');

  assert.equal(sbxAssistant.d1_databases[0].database_name, sbxPlatform.d1_databases[0].database_name);
  assert.equal(sbxAssistant.d1_databases[0].database_id, sbxPlatform.d1_databases[0].database_id);
  assert.equal(sbxAssistant.r2_buckets[0].bucket_name, sbxPlatform.r2_buckets[0].bucket_name);
  assert.equal(sbxAssistant.services[0].service, 'game-creator-platform-sandbox');
  assert.equal(sbxAssistant.vars.PLAY_ORIGIN, 'https://sandbox.hearthcade.com');
  assert.equal(sbxAssistant.vars.CREATOR_ORIGIN, 'https://creator-sandbox.hearthcade.com');
  assert.equal(sbxAssistant.vars.AI_GATEWAY_ID, 'hearthcade-sandbox', 'sandbox assistant must route AI strictly through hearthcade-sandbox');
  assert.notEqual(sbxAssistant.vars.AI_GATEWAY_ID, prodAssistant.vars.AI_GATEWAY_ID, 'sandbox assistant AI_GATEWAY_ID must differ from prod');

  assert.equal(assertSandboxConfig(sbxAssistant, 'assistant/wrangler.sandbox.jsonc'), true);
});

test('compute configs maintain 1:1 runtime parity with disjoint R2 buckets and zero external routes', () => {
  assert.equal(prodCompute.name, 'hearthcade-compute');
  assert.equal(sbxCompute.name, 'hearthcade-compute-sandbox');
  assert.equal(prodCompute.define?.__HC_STAGE__, '"production"');
  assert.equal(sbxCompute.define?.__HC_STAGE__, '"sandbox"');
  assert.equal(sbxCompute.main, prodCompute.main);
  assert.equal(sbxCompute.compatibility_date, prodCompute.compatibility_date);
  assert.deepEqual(sbxCompute.compatibility_flags, prodCompute.compatibility_flags);
  assert.equal(prodCompute.workers_dev, false);
  assert.equal(prodCompute.preview_urls, false);
  assert.equal(sbxCompute.workers_dev, false);
  assert.equal(sbxCompute.preview_urls, false);
  assert.deepEqual(sbxCompute.rules, prodCompute.rules);
  assert.deepEqual(sbxCompute.limits, prodCompute.limits);
  assert.equal(prodCompute.r2_buckets[0].bucket_name, 'gcp-games');
  assert.equal(sbxCompute.r2_buckets[0].bucket_name, 'gcp-sandbox-games');
  assert.notEqual(sbxCompute.r2_buckets[0].bucket_name, prodCompute.r2_buckets[0].bucket_name);
  assert.equal(assertSandboxConfig(sbxCompute, 'compute/wrangler.sandbox.jsonc', { requireProvisionedIds: true }), true);
});

test('sandbox-guard rejects all production hosts, gcp-staging, live Stripe secrets, prod IDs, and forbidden legacy vars', () => {
  for (const badUrl of [
    'https://hearthcade.com',
    'https://www.hearthcade.com',
    'https://creator.hearthcade.com',
    'https://admin.hearthcade.com',
    'https://gcp-abc123-live.hearthcade.app',
    'https://gcp-staging.sanchai-a65.workers.dev',
  ]) {
    assert.throws(() => assertSandboxUrl(badUrl), (e) => e.exitCode === 2, `should block ${badUrl}`);
  }
  for (const okUrl of [
    'https://sandbox.hearthcade.com',
    'https://creator-sandbox.hearthcade.com',
    'https://admin-sandbox.hearthcade.com',
    'https://gcp-abc123-live--sandbox.hearthcade.app',
    'http://localhost:8787',
  ]) {
    assert.ok(assertSandboxUrl(okUrl), `should allow ${okUrl}`);
  }

  assert.throws(() => assertNoLiveSecrets({ STRIPE_SECRET_KEY: 'sk_live_abc' }), (e) => e.exitCode === 2);
  assert.throws(() => assertNoLiveSecrets({ STRIPE_SECRET_KEY: 'rk_live_abc' }), (e) => e.exitCode === 2);
  assert.doesNotThrow(() => assertNoLiveSecrets({ STRIPE_SECRET_KEY: 'sk_test_123' }));
  assert.doesNotThrow(() => assertNoLiveSecrets({ STRIPE_SECRET_KEY: 'rk_test_123' }));

  assert.throws(() => assertSandboxConfig(prodPlatform, 'wrangler.jsonc'), (e) => e.exitCode === 2);
  assert.throws(() => assertSandboxConfig({ ...sbxPlatform, send_email: [{ name: 'EMAIL' }] }, 'bad'), (e) => e.exitCode === 2);
  // AI binding without -sandbox AI_GATEWAY_ID or pointing at prod gateway MUST fail
  const varsNoGw = { ...sbxPlatform.vars };
  delete varsNoGw.AI_GATEWAY_ID;
  assert.throws(() => assertSandboxConfig({ ...sbxPlatform, ai: { binding: 'AI' }, vars: varsNoGw }, 'bad-ai-no-gw'), (e) => e.exitCode === 2);
  assert.throws(
    () => assertSandboxConfig({ ...sbxPlatform, ai: { binding: 'AI' }, vars: { ...sbxPlatform.vars, AI_GATEWAY_ID: 'hearthcade' } }, 'bad-ai-prod-gw'),
    (e) => e.exitCode === 2,
  );
  assert.throws(
    () => assertSandboxConfig({ ...sbxPlatform, ai: { binding: 'AI' }, vars: { ...sbxPlatform.vars, AI_GATEWAY_ID: 'custom-gateway' } }, 'bad-ai-non-sandbox-gw'),
    (e) => e.exitCode === 2,
  );
  assert.throws(
    () => assertSandboxConfig({ ...sbxPlatform, ai: undefined, vars: { ...sbxPlatform.vars, AI_GATEWAY_ID: 'hearthcade' } }, 'bad-prod-gw'),
    (e) => e.exitCode === 2,
  );
  assert.throws(
    () => assertSandboxConfig({ ...sbxAssistant, triggers: { crons: ['23 * * * *'] } }, 'assistant/wrangler.sandbox.jsonc'),
    (e) => e.exitCode === 2,
  );
  assert.throws(() => assertSandboxConfig({ ...sbxPlatform, browser: { binding: 'BROWSER' } }, 'bad-browser'), (e) => e.exitCode === 2);
  assert.throws(() => assertSandboxConfig({ ...sbxPlatform, vectorize: [{ binding: 'VEC', index_name: 'x' }] }, 'bad-vec'), (e) => e.exitCode === 2);
  assert.throws(() => assertSandboxConfig({ ...sbxPlatform, queues: { producers: [{ queue: 'q', binding: 'Q' }] } }, 'bad-q'), (e) => e.exitCode === 2);
  assert.throws(() => assertSandboxConfig({ ...sbxPlatform, hyperdrive: [{ binding: 'HD', id: 'x' }] }, 'bad-hd'), (e) => e.exitCode === 2);
  assert.throws(() => assertSandboxConfig({ ...sbxPlatform, analytics_engine_datasets: [{ binding: 'AE' }] }, 'bad-ae'), (e) => e.exitCode === 2);
  assert.throws(
    () => assertSandboxConfig({ ...sbxPlatform, vars: { ...sbxPlatform.vars, CF_ACCESS_AUD: prodPlatform.vars.CF_ACCESS_AUD } }, 'bad-prod-aud'),
    (e) => e.exitCode === 2,
  );
  assert.throws(
    () => assertSandboxConfig({ ...sbxPlatform, vars: { ...sbxPlatform.vars, CF_API_TOKEN: 'cf-tok' } }, 'bad-cf-token'),
    (e) => e.exitCode === 2,
  );
  assert.throws(
    () => assertSandboxConfig({ ...sbxPlatform, vars: { ...sbxPlatform.vars, VERIFIER_URL: 'http://127.0.0.1:9999' } }, 'bad-verifier'),
    (e) => e.exitCode === 2,
  );
  assert.throws(
    () => assertSandboxConfig({ ...sbxPlatform, vars: { ...sbxPlatform.vars, WISE_API_BASE: 'https://api.wise-sandbox.com' } }, 'bad-wise'),
    (e) => e.exitCode === 2,
  );
  assert.throws(
    () => assertSandboxConfig({ ...sbxPlatform, vars: { ...sbxPlatform.vars, TAXBANDITS_ENV: 'sandbox' } }, 'bad-tb'),
    (e) => e.exitCode === 2,
  );
  assert.doesNotThrow(() => assertSandboxConfig(sbxPlatform, 'wrangler.sandbox.jsonc', { requireProvisionedIds: true }));
  assert.doesNotThrow(() => assertSandboxConfig(sbxAssistant, 'assistant/wrangler.sandbox.jsonc', { requireProvisionedIds: true }));
  assert.throws(
    () => assertSandboxConfig({ ...sbxPlatform, d1_databases: [{ ...sbxPlatform.d1_databases[0], database_id: '00000000-0000-0000-0000-000000000001' }] }, 'placeholder-d1', { requireProvisionedIds: true }),
    (e) => e.exitCode === 2,
  );
  assert.throws(
    () => assertSandboxConfig({ ...sbxPlatform, kv_namespaces: [{ ...sbxPlatform.kv_namespaces[0], id: '00000000000000000000000000000001' }] }, 'placeholder-kv', { requireProvisionedIds: true }),
    (e) => e.exitCode === 2,
  );
});

test('package.json scripts, CI workflow dry-run + DCE gate, .gitattributes, and Connect paytest migration defaults are wired', () => {
  for (const name of ['sandbox:deploy', 'sandbox:seed', 'sandbox:reset', 'sandbox:verify-dce', 'smoke:sandbox', 'sandbox:smoke', 'e2e:sandbox', 'sandbox:e2e']) {
    assert.ok(pkg.scripts[name], `missing package.json script: ${name}`);
  }
  assert.match(ciYml, /npm run sandbox:verify-dce/);
  assert.match(ciYml, /--config wrangler\.jsonc/);
  assert.match(ciYml, /--config wrangler\.sandbox\.jsonc/);
  assert.match(ciYml, /--config assistant\/wrangler\.jsonc/);
  assert.match(ciYml, /--config assistant\/wrangler\.sandbox\.jsonc/);
  assert.match(ciYml, /--config compute\/wrangler\.jsonc/);
  assert.match(ciYml, /--config compute\/wrangler\.sandbox\.jsonc/);

  const gitattrs = readFileSync(join(root, '.gitattributes'), 'utf8');
  assert.match(gitattrs, /\*\.sh\s+text\s+eol=lf/);

  const payLib = readFileSync(join(root, 'paytest/tests/lib.mjs'), 'utf8');
  const payRun = readFileSync(join(root, 'paytest/run.sh'), 'utf8');
  const payDeploy = readFileSync(join(root, 'paytest/deploy.sh'), 'utf8');
  assert.match(payLib, /https:\/\/sandbox\.hearthcade\.com/);
  assert.match(payLib, /hearthcade\.com/);
  assert.match(payLib, /applicationFeeOf/);
  assert.doesNotMatch(payLib, /\bwise\b|creator_ledger/i);
  assert.match(payRun, /https:\/\/sandbox\.hearthcade\.com/);
  assert.match(payRun, /REFUSED/);
  assert.match(payRun, /\bconnect\)/);
  assert.doesNotMatch(payRun, /\bwise\)/);
  assert.match(payDeploy, /wrangler\.sandbox\.jsonc/);
  assert.match(payDeploy, /gcp-sandbox-db/);
});

test('sandbox-seed.mjs seeds only valid Connect + USD SETTING_DEFS / SANDBOX_SETTING_DEFS keys and zero GBP/payout legacy keys', () => {
  const keys = Object.keys(SANDBOX_SEED_SETTINGS);
  assert.ok(keys.length >= 16);
  // Sandbox-only AI settings must NEVER leak into production SETTING_DEFS
  for (const sbxKey of Object.keys(SANDBOX_SETTING_DEFS)) {
    assert.equal(Object.hasOwn(SETTING_DEFS, sbxKey), false, `sandbox-only setting "${sbxKey}" must not exist in prod SETTING_DEFS`);
  }
  for (const [k, raw] of Object.entries(SANDBOX_SEED_SETTINGS)) {
    const def = SETTING_DEFS[k] || SANDBOX_SETTING_DEFS[k];
    assert.ok(def, `sandbox-seed.mjs contains unknown setting key: ${k}`);
    const parsed = JSON.parse(raw);
    if (def.type === 'bool') assert.equal(typeof parsed, 'boolean', `${k} must be JSON boolean`);
    else if (def.type === 'int' || def.type === 'cents' || def.type === 'number') assert.equal(typeof parsed, 'number', `${k} must be JSON number`);
    else if (def.type === 'text') assert.equal(typeof parsed, 'string', `${k} must be JSON string`);
  }
  for (const required of [
    'content_ai_daily',
    'dup_ai_daily',
    'open_impl_ai_daily',
    'assistant_daily_messages',
    'player_assistant_daily_messages',
    'reddit_pixel_id',
    'assistant_enabled',
    'player_assistant_enabled',
    'social_enabled',
    'parties_enabled',
    'party_voice_enabled',
    'usd_prices_confirmed',
    'min_paid_price_cents',
    'paid_games_enabled',
    'sandbox_real_ai_enabled',
    'sandbox_real_ai_daily_limit',
  ]) {
    assert.ok(Object.hasOwn(SANDBOX_SEED_SETTINGS, required), `sandbox-seed.mjs missing required setting: ${required}`);
  }
  assert.equal(SANDBOX_SEED_SETTINGS.content_ai_daily, '0');
  assert.equal(SANDBOX_SEED_SETTINGS.dup_ai_daily, '0');
  assert.equal(SANDBOX_SEED_SETTINGS.open_impl_ai_daily, '0');
  assert.equal(SANDBOX_SEED_SETTINGS.party_voice_enabled, 'false');
  assert.equal(SANDBOX_SEED_SETTINGS.min_paid_price_cents, '99');
  assert.equal(SANDBOX_SEED_SETTINGS.sandbox_real_ai_enabled, 'false');
  assert.equal(SANDBOX_SEED_SETTINGS.sandbox_real_ai_daily_limit, '25');
  for (const forbidden of [
    'gbp_prices_confirmed',
    'payouts_enabled',
    'payout_reserve_floor_set',
    'payout_reserve_floor_cents',
    'new_creator_reserve_set',
    'new_creator_reserve_percent',
    'voice_enabled',
    'ai_daily_budget',
  ]) {
    assert.equal(Object.hasOwn(SANDBOX_SEED_SETTINGS, forbidden), false, `forbidden legacy key in SANDBOX_SEED_SETTINGS: ${forbidden}`);
  }
});

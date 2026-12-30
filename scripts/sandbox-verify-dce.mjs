// Build-Time Dead-Code Elimination (DCE) & 6-Config Wrangler Dry-Run Verification Gate (`npm run sandbox:verify-dce`).
//
// Proves three critical guarantees before any deploy or PR merge:
//   1. Production bundles (`wrangler.jsonc`, `assistant/wrangler.jsonc`, `compute/wrangler.jsonc`) contain ZERO
//      sandbox/mock/paytest symbols (`__SANDBOX_MOCK_SENTINEL__`, `x-sandbox-fault`, `/__sandbox/`, etc.).
//   2. Physical Wasm isolation: BOTH platform Workers (`wrangler.jsonc` & `wrangler.sandbox.jsonc`) emit ZERO `.wasm`
//      files and ZERO `terser`/`acorn`/`parse5` parser markers; server Wasm lives strictly inside `compute/`.
//   3. Sandbox bundles compile cleanly via `wrangler deploy --dry-run` AND platform sandbox bundle retains the sandbox
//      control plane & mock sentinels.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertSandboxConfig, isValidSandboxAiGatewayId, readJsoncFile } from './sandbox-guard.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const wranglerBin = join(root, 'node_modules/wrangler/bin/wrangler.js');

const FORBIDDEN_IN_PROD = [
  '__SANDBOX_MOCK_SENTINEL__',
  'x-sandbox-fault',
  '/__sandbox/',
  'sandbox_mock_outbox',
  'sandbox-norulo-bench',
  'PAYTEST_KEY',
  '/t/env',
  'function handlePaytestRequest',
  'function handleSandboxRoute',
  'function mockSandboxSendEmail',
  'function mockSandboxNoruloSession',
  'function mockSandboxPostReddit',
  'function mockSandboxTurnstileFetch',
  'function mockSandboxTurnFetch',
  'function maybeSandboxTier1Fault',
  'function mockSandboxPushFetch',
  'function mockSandboxDesktopFetch',
  'function mockSandboxAiIntercept',
  'function runSandboxAi',
  'function readSandboxRealAiConfig',
  'function setSandboxRealAiSettings',
  'function getSandboxRealAiUsedToday',
  'function runInSandboxCronContext',
  'function isInSandboxCronContext',
  'function isSandboxAiTerminalError',
  'function shouldSkipAssistantStreamRetry',
  'function sandboxAssistantErrorResponse',
  'function augmentAdminSettingsView',
  'function prepareAdminSettingsPatch',
  'function commitAdminSettingsPatch',
  'function validateSandboxRealAiPatch',
  'sandbox_real_ai_enabled',
  'sandbox_real_ai_daily_limit',
  'sandbox_real_ai_cap_reached',
  'sandbox_real_ai_misconfigured',
  '/__sandbox/real-ai',
  '/__sandbox/compute-bench',
  '/__sandbox/sanctions-screen',
  '_sbx_real_ai_used:',
  'sandbox_real_norulo_enabled',
  'sandbox_norulo_bench_key',
  'sandbox_norulo_api_base',
  '/__sandbox/real-norulo',
  '/__sandbox/norulo-sdk-proxy.js',
  '_sbx_sso_wb:',
  'function readSandboxRealNoruloConfig',
  'function setSandboxRealNoruloSettings',
  'function fetchSandboxNoruloSdkProxy',
  'function recordSandboxAccessWorkbenchLogin',
  'function hasSandboxAccessWorkbenchLogin',
  'function clearSandboxAccessWorkbenchLogin',
  '// src/sandbox/norulo.ts',
  'function assertSandboxStripe',
  'function assertSandboxStripeEvent',
  'function enforceSandboxEntryGate',
  'function verifySandboxCfAccessJwt',
  'SANDBOX_ADMIN_EMAILS',
  'CF_ACCESS_SERVICE_CLIENT_ID',
  'function hasVerifiedAdminSession',
  'function sandboxAccessUserFromRequest',
  'function isSandboxAccessSso',
  'u_sbx_access_',
  'sandbox_admin_only',
  '// paytest/harness.ts',
  '// paytest/console.ts',
  'function sandboxConfigProblems',
  '// src/sandbox/access.ts',
  '// src/sandbox/ai.ts',
  '// src/sandbox/control.ts',
  '// src/sandbox/faults.ts',
  '// src/sandbox/mocks.ts',
  '// src/sandbox/guards.ts',
];

const REQUIRED_IN_SANDBOX_PLATFORM = [
  '__SANDBOX_MOCK_SENTINEL__',
  'x-sandbox-fault',
  '/__sandbox/',
  'sandbox_mock_outbox',
  'PAYTEST_KEY',
  'sandbox_real_ai_enabled',
  'sandbox_real_ai_cap_reached',
];

const FORBIDDEN_IN_PLATFORM_PARSERS = [
  'node_modules/terser',
  'node_modules/acorn',
  'node_modules/parse5',
  'parse5/dist',
  'SourceMapGenerator',
  '// node_modules/terser',
  '// node_modules/acorn',
  '// node_modules/parse5',
];

function walkJsFiles(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walkJsFiles(p, out);
    else if (/\.(?:m?js|cjs)$/.test(name)) out.push(p);
  }
  return out;
}

function walkWasmFiles(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walkWasmFiles(p, out);
    else if (/\.wasm$/i.test(name)) out.push(p);
  }
  return out;
}

function dryRunBuild(configRel, outDir) {
  const args = [wranglerBin, 'deploy', '--dry-run', '--outdir', outDir, '--config', configRel];
  const res = spawnSync(process.execPath, args, {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' },
  });
  if (res.status !== 0) {
    console.error(`[FAIL] wrangler deploy --dry-run failed for ${configRel} (exit ${res.status}):`);
    if (res.stdout) console.error(res.stdout);
    if (res.stderr) console.error(res.stderr);
    process.exit(1);
  }
  const files = walkJsFiles(outDir);
  if (!files.length) {
    console.error(`[FAIL] No bundle JS files emitted for ${configRel} into ${outDir}`);
    process.exit(1);
  }
  return files;
}

function scanFiles(files, tokens, baseDir) {
  const hits = [];
  for (const f of files) {
    const text = readFileSync(f, 'utf8');
    for (const tok of tokens) {
      if (text.includes(tok)) {
        hits.push({ file: relative(baseDir, f), token: tok });
      }
    }
  }
  return hits;
}

const tmpRoot = mkdtempSync(join(tmpdir(), 'hc-dce-verify-'));
try {
  // 0. Static sandbox guard & cost-controlled AI / zero-browser invariants on both sandbox configs
  const prodPlatformCfg = readJsoncFile(join(root, 'wrangler.jsonc'));
  const prodAssistantCfg = readJsoncFile(join(root, 'assistant/wrangler.jsonc'));
  const sbxPlatformCfg = readJsoncFile(join(root, 'wrangler.sandbox.jsonc'));
  const sbxAssistantCfg = readJsoncFile(join(root, 'assistant/wrangler.sandbox.jsonc'));
  const sbxComputeCfg = readJsoncFile(join(root, 'compute/wrangler.sandbox.jsonc'));
  assertSandboxConfig(sbxPlatformCfg, 'wrangler.sandbox.jsonc');
  assertSandboxConfig(sbxAssistantCfg, 'assistant/wrangler.sandbox.jsonc');
  assertSandboxConfig(sbxComputeCfg, 'compute/wrangler.sandbox.jsonc');
  for (const [label, cfg, prodCfg] of [
    ['wrangler.sandbox.jsonc', sbxPlatformCfg, prodPlatformCfg],
    ['assistant/wrangler.sandbox.jsonc', sbxAssistantCfg, prodAssistantCfg],
  ]) {
    if (cfg.browser || (cfg.send_email && cfg.send_email.length)) {
      console.error(`[FAIL] ${label} must not bind Browser Rendering or send_email.`);
      process.exit(1);
    }
    const gwId = String(cfg.vars?.AI_GATEWAY_ID || '').trim();
    const prodGwId = String(prodCfg.vars?.AI_GATEWAY_ID || '').trim();
    if (!cfg.ai || cfg.ai.binding !== 'AI' || !isValidSandboxAiGatewayId(gwId) || gwId === prodGwId) {
      console.error(`[FAIL] ${label} must pair ai binding with a dedicated -sandbox AI_GATEWAY_ID distinct from prod ("${prodGwId}"), got ai=${JSON.stringify(cfg.ai)} AI_GATEWAY_ID=${JSON.stringify(gwId)}.`);
      process.exit(1);
    }
  }
  if (Array.isArray(sbxAssistantCfg.triggers?.crons) && sbxAssistantCfg.triggers.crons.length > 0) {
    console.error(`[FAIL] assistant/wrangler.sandbox.jsonc must have 0 cron triggers (got ${JSON.stringify(sbxAssistantCfg.triggers.crons)}).`);
    process.exit(1);
  }
  const prodSandboxVars = Object.keys(prodPlatformCfg.vars || {}).filter((k) => k.startsWith('SANDBOX_') || k === 'CF_ACCESS_SERVICE_CLIENT_ID');
  if (prodSandboxVars.length) {
    console.error(`[FAIL] wrangler.jsonc must not contain sandbox-only vars: ${prodSandboxVars.join(', ')}`);
    process.exit(1);
  }
  const parseAuds = (v) => String(v || '').split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
  const prodAuds = parseAuds(prodPlatformCfg.vars?.CF_ACCESS_AUD);
  const sbxAuds = parseAuds(sbxPlatformCfg.vars?.CF_ACCESS_AUD);
  if (!prodAuds.length || !sbxAuds.length) {
    console.error('[FAIL] Both wrangler.jsonc and wrangler.sandbox.jsonc must define non-empty vars.CF_ACCESS_AUD.');
    process.exit(1);
  }
  const overlappingAuds = prodAuds.filter((a) => sbxAuds.includes(a));
  if (overlappingAuds.length) {
    console.error(`[FAIL] wrangler.jsonc and wrangler.sandbox.jsonc must have disjoint CF_ACCESS_AUD values, found overlap: ${overlappingAuds.join(', ')}`);
    process.exit(1);
  }
  console.log('[PASS] Sandbox cost-controlled AI config & disjoint CF_ACCESS_AUD invariants verified (ai paired with hearthcade-sandbox, 0 browser, 0 send_email, 0 assistant crons, disjoint Access AUDs, 0 SANDBOX_* vars in prod).');

  // 1. Production platform Worker bundle: ZERO sandbox/mock/paytest tokens and ZERO .wasm files
  const prodPlatformDir = join(tmpRoot, 'prod-platform');
  const prodPlatformFiles = dryRunBuild('wrangler.jsonc', prodPlatformDir);
  const prodPlatformWasm = walkWasmFiles(prodPlatformDir);
  if (prodPlatformWasm.length) {
    console.error(`[FAIL] Production platform bundle must emit 0 .wasm files, found: ${prodPlatformWasm.map((f) => relative(prodPlatformDir, f)).join(', ')}`);
    process.exit(1);
  }
  const prodPlatformHits = scanFiles(prodPlatformFiles, FORBIDDEN_IN_PROD, prodPlatformDir);
  if (prodPlatformHits.length) {
    console.error('[FAIL] Production platform bundle leaked sandbox/paytest symbols:');
    for (const h of prodPlatformHits) console.error(`  - ${h.token} in ${h.file}`);
    process.exit(1);
  }
  const prodParserHits = scanFiles(prodPlatformFiles, FORBIDDEN_IN_PLATFORM_PARSERS, prodPlatformDir);
  if (prodParserHits.length) {
    console.error('[FAIL] Production platform bundle leaked terser/acorn/parse5 parser markers:');
    for (const h of prodParserHits) console.error(`  - ${h.token} in ${h.file}`);
    process.exit(1);
  }
  console.log(`[PASS] wrangler.jsonc DCE verified: 0/${FORBIDDEN_IN_PROD.length} sandbox/paytest symbols, 0 parser markers, 0 .wasm files in ${prodPlatformFiles.length} emitted file(s).`);

  // 2. Production assistant Worker bundle: ZERO sandbox/mock/paytest tokens
  const prodAssistantDir = join(tmpRoot, 'prod-assistant');
  const prodAssistantFiles = dryRunBuild('assistant/wrangler.jsonc', prodAssistantDir);
  const prodAssistantHits = scanFiles(prodAssistantFiles, FORBIDDEN_IN_PROD, prodAssistantDir);
  if (prodAssistantHits.length) {
    console.error('[FAIL] Production assistant bundle leaked sandbox/paytest symbols:');
    for (const h of prodAssistantHits) console.error(`  - ${h.token} in ${h.file}`);
    process.exit(1);
  }
  console.log(`[PASS] assistant/wrangler.jsonc DCE verified: 0/${FORBIDDEN_IN_PROD.length} sandbox/paytest symbols in ${prodAssistantFiles.length} emitted file(s).`);

  // 3. Production compute Worker bundle: compiles cleanly with compiled Wasm module & ZERO sandbox symbols
  const prodComputeDir = join(tmpRoot, 'prod-compute');
  const prodComputeFiles = dryRunBuild('compute/wrangler.jsonc', prodComputeDir);
  const prodComputeWasm = walkWasmFiles(prodComputeDir);
  if (!prodComputeWasm.length) {
    console.error('[FAIL] compute/wrangler.jsonc dry-run must include hc_compute_wasm.wasm.');
    process.exit(1);
  }
  const prodComputeHits = scanFiles(prodComputeFiles, FORBIDDEN_IN_PROD, prodComputeDir);
  if (prodComputeHits.length) {
    console.error('[FAIL] Production compute bundle leaked sandbox/paytest symbols:');
    for (const h of prodComputeHits) console.error(`  - ${h.token} in ${h.file}`);
    process.exit(1);
  }
  console.log(`[PASS] compute/wrangler.jsonc dry-run verified (${prodComputeFiles.length} JS file(s), ${prodComputeWasm.length} .wasm file(s), 0 sandbox symbols).`);

  // 4. Sandbox platform Worker bundle: compiles cleanly, emits ZERO .wasm files, AND retains sandbox control plane + mocks + paytest
  const sbxPlatformDir = join(tmpRoot, 'sbx-platform');
  const sbxPlatformFiles = dryRunBuild('wrangler.sandbox.jsonc', sbxPlatformDir);
  const sbxPlatformWasm = walkWasmFiles(sbxPlatformDir);
  if (sbxPlatformWasm.length) {
    console.error(`[FAIL] Sandbox platform bundle must emit 0 .wasm files, found: ${sbxPlatformWasm.map((f) => relative(sbxPlatformDir, f)).join(', ')}`);
    process.exit(1);
  }
  const sbxPlatformHits = new Set(scanFiles(sbxPlatformFiles, REQUIRED_IN_SANDBOX_PLATFORM, sbxPlatformDir).map((h) => h.token));
  const missingInSbx = REQUIRED_IN_SANDBOX_PLATFORM.filter((tok) => !sbxPlatformHits.has(tok));
  if (missingInSbx.length) {
    console.error(`[FAIL] Sandbox platform bundle is missing expected sandbox symbols: ${missingInSbx.join(', ')}`);
    process.exit(1);
  }
  const sbxParserHits = scanFiles(sbxPlatformFiles, FORBIDDEN_IN_PLATFORM_PARSERS, sbxPlatformDir);
  if (sbxParserHits.length) {
    console.error('[FAIL] Sandbox platform bundle leaked terser/acorn/parse5 parser markers:');
    for (const h of sbxParserHits) console.error(`  - ${h.token} in ${h.file}`);
    process.exit(1);
  }
  console.log(`[PASS] wrangler.sandbox.jsonc dry-run verified: ${sbxPlatformHits.size}/${REQUIRED_IN_SANDBOX_PLATFORM.length} sandbox symbols present, 0 parser markers, 0 .wasm files.`);

  // 5. Sandbox assistant Worker bundle: compiles cleanly
  const sbxAssistantDir = join(tmpRoot, 'sbx-assistant');
  const sbxAssistantFiles = dryRunBuild('assistant/wrangler.sandbox.jsonc', sbxAssistantDir);
  console.log(`[PASS] assistant/wrangler.sandbox.jsonc dry-run verified (${sbxAssistantFiles.length} emitted file(s)).`);

  // 6. Sandbox compute Worker bundle: compiles cleanly with compiled Wasm module
  const sbxComputeDir = join(tmpRoot, 'sbx-compute');
  const sbxComputeFiles = dryRunBuild('compute/wrangler.sandbox.jsonc', sbxComputeDir);
  const sbxComputeWasm = walkWasmFiles(sbxComputeDir);
  if (!sbxComputeWasm.length) {
    console.error('[FAIL] compute/wrangler.sandbox.jsonc dry-run must include hc_compute_wasm.wasm.');
    process.exit(1);
  }
  console.log(`[PASS] compute/wrangler.sandbox.jsonc dry-run verified (${sbxComputeFiles.length} JS file(s), ${sbxComputeWasm.length} .wasm file(s)).`);

  console.log('ALL 6 CONFIGS & BUILD-TIME DCE VERIFIED CLEANLY.');
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}

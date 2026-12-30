#!/usr/bin/env node
// HearthCade Sandbox <-> GameJury Sandbox End-to-End Integration Harness
//
// Runs the 4 live verification scenarios + negative error-branch checks against GameJury Sandbox:
//   0. Health check, capabilities discovery, Sandbox tenant seed, and cost-meter baseline
//   1. HTML5 ZIP Review (real Cloudflare AI `X-Sandbox-AI-Mode: live_fresh`, L3 off) + creator-feedback + evidence
//   2. CDR `game-bundle` ZIP + `output.review_handoff.artifact` (`kind: sanitized_artifact`) -> Real GCP Cloud Run L3 (`X-Sandbox-Enable-L3: true`)
//   3. PNG `ugc-image` CDR (`wait_ms: 5000`, sync 200 / async 202 compatible) + `@cf/cloudflare/clef-2` + purge
//   4. Malicious SVG `svg-strict` CDR (`<script>`/`onload=`/`javascript:`, sync 200 / async 202 compatible) + CSP/nosniff check
//   + Captured webhook inspection & HearthCade `/api/webhooks/gamejury` HMAC verification
//   + Guaranteed `finally`: cost-meter snapshot + `DELETE /v1/internal/sandbox/cleanup/:tenant_id` zero-residue cleanup
//
// Security:
// - Credentials are loaded strictly from environment variables (or an optional gitignored env file like `.dev.vars`).
// - NEVER hardcodes secrets and NEVER logs or writes plaintext secrets (`fk_live_*`, admin secret, CF Access secret).
//
// Usage:
//   node scripts/e2e/gamejury-sandbox.mjs --dry-run-fixtures
//   node scripts/e2e/gamejury-sandbox.mjs --out scratch/gamejury-e2e-report.json
//   node scripts/e2e/gamejury-sandbox.mjs --env-file .dev.vars --out scratch/gamejury-e2e-report.json
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { register } from 'node:module';
import { fileURLToPath } from 'node:url';
import { zipSync } from 'fflate';

register('../../tests/ts-hook.mjs', import.meta.url);

const {
  DEFAULT_GAMEJURY_SANDBOX_BASE_URL,
  DEFAULT_SANDBOX_MAX_UPLOAD_BYTES,
  GameJuryClient,
  GameJuryError,
  evaluateHearthCadePublishDecision,
  redactGameJurySecrets,
  verifyGameJuryWebhookSignature,
} = await import('../../src/gamejury.ts');
const { hmacHex, sha256 } = await import('../../src/util.ts');

const rootDir = fileURLToPath(new URL('../..', import.meta.url));

function parseArgs(argv) {
  const out = {
    dryRunFixtures: false,
    envFile: '',
    outPath: '',
    skipL3: false,
    l3PlaySeconds: 15,
    pollTimeoutMs: 180_000,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Option "${a}" requires a value.`);
      return argv[++i];
    };
    if (a === '--dry-run-fixtures') out.dryRunFixtures = true;
    else if (a === '--skip-l3') out.skipL3 = true;
    else if (a === '--env-file') out.envFile = next();
    else if (a.startsWith('--env-file=')) out.envFile = a.slice(11);
    else if (a === '--out') out.outPath = next();
    else if (a.startsWith('--out=')) out.outPath = a.slice(6);
    else if (a === '--l3-play-seconds') out.l3PlaySeconds = Number(next());
    else if (a === '--poll-timeout-ms') out.pollTimeoutMs = Number(next());
    else if (a === '--help' || a === '-h') out.help = true;
    else throw new Error(`Unknown option: ${a}`);
  }
  return out;
}

function loadEnvFileIntoMap(filePath) {
  const map = {};
  if (!filePath || !existsSync(filePath)) return map;
  const text = readFileSync(filePath, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key) map[key] = val;
  }
  return map;
}

function resolveEnvConfig(cli) {
  const defaultDevVars = join(rootDir, '.dev.vars');
  const filePath = cli.envFile ? resolve(cli.envFile) : (existsSync(defaultDevVars) ? defaultDevVars : '');
  const fileVars = loadEnvFileIntoMap(filePath);
  const pick = (...names) => {
    for (const n of names) {
      const fromProc = process.env[n];
      if (fromProc && fromProc.trim()) return fromProc.trim();
      const fromFile = fileVars[n];
      if (fromFile && fromFile.trim()) return fromFile.trim();
    }
    return '';
  };
  return {
    envFileLoaded: Boolean(filePath && existsSync(filePath)),
    baseUrl: pick('GAMEJURY_API_BASE_URL') || DEFAULT_GAMEJURY_SANDBOX_BASE_URL,
    cfAccessClientId: pick('CF_ACCESS_CLIENT_ID', 'GAMEJURY_CF_ACCESS_CLIENT_ID'),
    cfAccessClientSecret: pick('CF_ACCESS_CLIENT_SECRET', 'GAMEJURY_CF_ACCESS_CLIENT_SECRET'),
    sandboxAdminSecret: pick('GAMEJURY_SANDBOX_ADMIN_SECRET'),
    apiKey: pick('GAMEJURY_API_KEY'),
    tenantId: pick('GAMEJURY_TENANT_ID'),
    webhookSecret: pick('GAMEJURY_WEBHOOK_SECRET'),
  };
}

/** Builds real <= 2 MiB fixtures from HearthCade's standalone Comet Herder HTML5 game, real PNG, and test SVG. */
async function buildTestFixtures() {
  const enc = new TextEncoder();
  const cometDir = join(rootDir, 'tests/fixtures/comet-herder');
  const indexHtml = readFileSync(join(cometDir, 'index.html'));
  const gameJs = readFileSync(join(cometDir, 'game.js'));

  // Minimal 16x16 valid PNG (generated cleanly from known valid PNG chunk bytes if storm.png is too big)
  const stormPath = join(rootDir, 'storm.png');
  let pngBytes;
  if (existsSync(stormPath)) {
    const raw = readFileSync(stormPath);
    if (raw.byteLength <= 512 * 1024) pngBytes = new Uint8Array(raw);
  }
  if (!pngBytes) {
    // 1x1 solid amber PNG (valid CRC32/IHDR/IDAT/IEND)
    pngBytes = Uint8Array.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
      0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde,
      0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54,
      0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00,
      0x18, 0xdd, 0x8d, 0xb0,
      0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44,
      0xae, 0x42, 0x60, 0x82,
    ]);
  }

  const manifestJson = enc.encode(JSON.stringify({
    name: 'Comet Herder (HearthCade Sandbox E2E)',
    version: '0.1.0',
    entry: 'index.html',
    controls: ['WASD / Arrow keys', 'Mouse / Touch drag'],
  }, null, 2));

  // Clean HTML5 game bundle for Scenario 2 & Scenario 3
  const cleanGameZip = zipSync({
    'index.html': new Uint8Array(indexHtml),
    'game.js': new Uint8Array(gameJs),
    'manifest.json': manifestJson,
    'cover.png': pngBytes,
  }, { level: 6 });

  // Game bundle with harmless OS junk files for Scenario 4 CDR strip_os_junk verification
  const cdrGameZip = zipSync({
    'index.html': new Uint8Array(indexHtml),
    'game.js': new Uint8Array(gameJs),
    'manifest.json': manifestJson,
    'cover.png': pngBytes,
    '.DS_Store': enc.encode('Bud1-sandbox-os-junk'),
    '__MACOSX/._index.html': enc.encode('appledouble-junk'),
  }, { level: 6 });

  // SVG fixture containing safe shapes + active script/event/javascript: vectors to verify svg-strict CDR
  const svgStrictBytes = enc.encode(
    `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128" onload="alert('xss')">
  <rect width="128" height="128" rx="16" fill="#16213e"/>
  <circle cx="64" cy="64" r="36" fill="#ffb347"/>
  <script>console.log('should-be-stripped-or-blocked');</script>
  <a href="javascript:alert('xss')"><text x="64" y="70" text-anchor="middle" font-family="sans-serif" font-size="14" fill="#070b14">HC</text></a>
</svg>`,
  );

  // Clean benign SVG fixture
  const svgCleanBytes = enc.encode(
    `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128">
  <rect width="128" height="128" rx="16" fill="#16213e"/>
  <circle cx="64" cy="64" r="36" fill="#43d9a3"/>
</svg>`,
  );

  const fixtures = {
    cleanGameZip: { filename: 'comet-herder-sandbox.zip', contentType: 'application/zip', bytes: cleanGameZip, sha256: await sha256(cleanGameZip) },
    cdrGameZip: { filename: 'comet-herder-cdr-test.zip', contentType: 'application/zip', bytes: cdrGameZip, sha256: await sha256(cdrGameZip) },
    pngImage: { filename: 'hearthcade-cover.png', contentType: 'image/png', bytes: pngBytes, sha256: await sha256(pngBytes) },
    svgWithScript: { filename: 'badge-with-script.svg', contentType: 'image/svg+xml', bytes: svgStrictBytes, sha256: await sha256(svgStrictBytes) },
    svgClean: { filename: 'badge-clean.svg', contentType: 'image/svg+xml', bytes: svgCleanBytes, sha256: await sha256(svgCleanBytes) },
  };

  for (const [name, f] of Object.entries(fixtures)) {
    if (f.bytes.byteLength > DEFAULT_SANDBOX_MAX_UPLOAD_BYTES) {
      throw new Error(`Fixture ${name} (${f.bytes.byteLength} B) exceeds Sandbox 2 MiB upload limit.`);
    }
  }
  return fixtures;
}

function deepScrub(val, secrets) {
  if (typeof val === 'string') return redactGameJurySecrets(val, secrets);
  if (Array.isArray(val)) return val.map((v) => deepScrub(v, secrets));
  if (val && typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (/^(?:api_key|webhook_secret|secret|token|client_secret)$/i.test(k) && typeof v === 'string' && v.length > 0) {
        out[k] = `[REDACTED len=${v.length}]`;
      } else {
        out[k] = deepScrub(v, secrets);
      }
    }
    return out;
  }
  return val;
}

function summarizeError(err, secrets) {
  if (err instanceof GameJuryError) {
    return deepScrub({
      name: err.name,
      status: err.status,
      code: err.code,
      message: err.message,
      requestId: err.requestId,
      retryable: err.retryable,
      details: err.details,
      location: err.location,
      balanceInfo: err.balanceInfo,
      rawBodySnippet: err.rawBodySnippet,
    }, secrets);
  }
  return deepScrub({
    name: err?.name || 'Error',
    message: String(err?.message || err),
  }, secrets);
}

function findFirstBlobUrl(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const queue = [obj];
  const visited = new Set();
  while (queue.length) {
    const cur = queue.shift();
    if (!cur || typeof cur !== 'object' || visited.has(cur)) continue;
    visited.add(cur);
    if (Array.isArray(cur)) {
      for (const item of cur) queue.push(item);
      continue;
    }
    for (const [k, v] of Object.entries(cur)) {
      if (typeof v === 'string' && (/\/evidence\/.*\/blob/i.test(v) || (/(signed_url|blob_url|download_url|url)$/i.test(k) && (/^https?:\/\//i.test(v) || v.startsWith('/v1/'))))) {
        return v;
      }
      if (v && typeof v === 'object') queue.push(v);
    }
  }
  return null;
}

async function run() {
  const cli = parseArgs(process.argv.slice(2));
  if (cli.help) {
    console.log('Usage: node scripts/e2e/gamejury-sandbox.mjs [--dry-run-fixtures] [--env-file .dev.vars] [--out report.json] [--skip-l3]');
    return 0;
  }

  const fixtures = await buildTestFixtures();
  if (cli.dryRunFixtures) {
    const summary = Object.fromEntries(
      Object.entries(fixtures).map(([k, v]) => [k, { filename: v.filename, contentType: v.contentType, size_bytes: v.bytes.byteLength, sha256: v.sha256 }]),
    );
    console.log(JSON.stringify({ ok: true, mode: 'dry-run-fixtures', maxUploadBytes: DEFAULT_SANDBOX_MAX_UPLOAD_BYTES, fixtures: summary }, null, 2));
    return 0;
  }

  const cfg = resolveEnvConfig(cli);
  const secrets = [cfg.cfAccessClientSecret, cfg.sandboxAdminSecret, cfg.apiKey, cfg.webhookSecret].filter(Boolean);
  const hasCfAccess = Boolean(cfg.cfAccessClientId && cfg.cfAccessClientSecret);
  const hasSandboxAdmin = Boolean(cfg.sandboxAdminSecret);
  if (!hasCfAccess && !hasSandboxAdmin) {
    console.error('[gamejury-e2e] Missing required credentials: provide (CF_ACCESS_CLIENT_ID + CF_ACCESS_CLIENT_SECRET) and/or GAMEJURY_SANDBOX_ADMIN_SECRET.');
    console.error('Provide them via process environment variables or a gitignored env file (--env-file .dev.vars). Never commit secrets.');
    return 2;
  }

  const telemetry = [];
  const client = new GameJuryClient({
    baseUrl: cfg.baseUrl,
    cfAccessClientId: cfg.cfAccessClientId || undefined,
    cfAccessClientSecret: cfg.cfAccessClientSecret || undefined,
    sandboxAdminSecret: cfg.sandboxAdminSecret || undefined,
    apiKey: cfg.apiKey || undefined,
    timeoutMs: 60_000,
    onTelemetry: (ev) => telemetry.push(ev),
  });

  const runTag = `hc_sbx_${Date.now().toString(36)}`;
  const callbackUrl = 'https://sandbox.hearthcade.com/api/webhooks/gamejury';
  const report = {
    started_at: new Date().toISOString(),
    base_url: cfg.baseUrl,
    run_tag: runTag,
    credentials_present: {
      cf_access_client_id: Boolean(cfg.cfAccessClientId),
      cf_access_client_secret: Boolean(cfg.cfAccessClientSecret),
      sandbox_admin_secret: Boolean(cfg.sandboxAdminSecret),
      preconfigured_api_key: Boolean(cfg.apiKey),
      webhook_secret: Boolean(cfg.webhookSecret),
    },
    fixtures: Object.fromEntries(
      Object.entries(fixtures).map(([k, v]) => [k, { filename: v.filename, content_type: v.contentType, size_bytes: v.bytes.byteLength, sha256: v.sha256 }]),
    ),
    setup: {},
    scenarios: {},
    webhooks_verification: {},
    negative_branches: {},
    telemetry: [],
  };

  let tenantId = cfg.tenantId || '';
  let seededByRun = false;
  let webhookSecret = cfg.webhookSecret || '';

  try {
    // ============================================================================
    // PROLOGUE: Health + Capabilities + Tenant Seed + Baseline Cost Meter
    // ============================================================================
    console.log('\n=== Prologue: Health, Capabilities, Tenant Seed & Cost Meter Baseline ===');
    const setup = {};
    try {
      setup.health = await client.health();
      console.log('[Setup] GET /api/v1/health -> ok:', setup.health.ok, 'service:', setup.health.service);
    } catch (err) {
      setup.health_error = summarizeError(err, secrets);
      console.error('[Setup] health failed:', setup.health_error.status, setup.health_error.code, setup.health_error.message);
    }

    try {
      const caps = await client.capabilities();
      setup.capabilities_summary = {
        top_level_keys: Object.keys(caps || {}),
        raw: caps,
      };
      console.log('[Setup] GET /v1/capabilities -> keys:', setup.capabilities_summary.top_level_keys.join(', '));
    } catch (err) {
      setup.capabilities_error = summarizeError(err, secrets);
      console.error('[Setup] capabilities failed:', setup.capabilities_error.status, setup.capabilities_error.code);
    }

    if (!client.hasApiKey()) {
      try {
        const seeded = await client.seedSandboxTenant({
          tenant_name: `hearthcade-sandbox-${runTag}`,
          allowed_domains: ['sandbox.hearthcade.com', 'example.com'],
        });
        tenantId = String(seeded.tenant_id || '');
        seededByRun = Boolean(tenantId);
        const seededKey = String(seeded.fk_live_key || seeded.api_key || '').trim();
        if (seededKey) {
          secrets.push(seededKey);
          client.setApiKey(seededKey);
        }
        if (typeof seeded.webhook_secret === 'string' && seeded.webhook_secret) {
          secrets.push(seeded.webhook_secret);
          webhookSecret = seeded.webhook_secret;
        }
        setup.tenant_seed = deepScrub({
          tenant_id: tenantId,
          has_api_key: Boolean(seededKey),
          api_key_prefix: seededKey ? `${seededKey.slice(0, 12)}...` : null,
          live_key_id: seeded.live_key_id || null,
          has_webhook_secret: Boolean(seeded.webhook_secret),
          allowed_domains: seeded.allowed_domains || null,
          credits: seeded.credits || null,
        }, secrets);
        console.log('[Setup] POST /v1/internal/sandbox/agent/tenants/seed -> tenant_id:', tenantId, 'has_key:', Boolean(seededKey));
      } catch (err) {
        setup.tenant_seed_error = summarizeError(err, secrets);
        console.error('[Setup] tenant seed failed:', setup.tenant_seed_error.status, setup.tenant_seed_error.code, setup.tenant_seed_error.message);
      }
    } else {
      setup.tenant_seed = { skipped: true, reason: 'GAMEJURY_API_KEY preconfigured', tenant_id: tenantId || null };
    }

    try {
      setup.cost_meter_baseline = await client.getSandboxCostMeter();
      console.log('[Setup] GET /v1/internal/sandbox/agent/cost-meter baseline fetched');
    } catch (err) {
      setup.cost_meter_baseline_error = summarizeError(err, secrets);
    }
    report.setup = setup;

    // ============================================================================
    // SCENARIO 1: HTML5 ZIP Review (Real Cloudflare AI `live_fresh`, L3 off)
    // ============================================================================
    console.log('\n=== Scenario 1: HTML5 ZIP Review (Real Cloudflare AI: live_fresh) ===');
    const s1 = {};
    let s1Upload = null;
    if (client.hasApiKey()) {
      try {
        s1Upload = await client.uploadArtifact({
          filename: fixtures.cleanGameZip.filename,
          contentType: fixtures.cleanGameZip.contentType,
          bytes: fixtures.cleanGameZip.bytes,
          sha256: fixtures.cleanGameZip.sha256,
        });
        s1.upload = {
          upload_id: s1Upload.upload_id,
          upload_mode: s1Upload.upload_mode,
          size_bytes: s1Upload.size_bytes,
          sha256: s1Upload.sha256,
          expires_at: s1Upload.expires_at,
          complete_status: s1Upload.complete_response?.status || null,
        };
        console.log('[S1] Uploaded artifact:', s1Upload.upload_id, 'mode:', s1Upload.upload_mode);

        const gameId = `hc_game_${runTag}_s1`;
        const submitRes = await client.submitReview(
          {
            game_id: gameId,
            version: '0.1.0',
            title: 'Comet Herder (HearthCade Sandbox AI Test)',
            artifact: s1Upload.artifact,
            retention_policy: 'standard_7d',
            evidence_retention_policy: 'problem_frames_7d',
            inference_boundary: 'cf_workers_ai_only',
            priority_tier: 'standard',
            auto_cancel_previous: true,
            force_reeval: true,
            callback_url: callbackUrl,
            metadata: {
              genre: 'arcade',
              mature_rating: 'everyone',
              violence_level: 'none',
              sexual_level: 'none',
              devices: ['desktop'],
              orientation: 'landscape',
              monetization_tier: 'free',
              listing: {
                short_description: 'Standalone HTML5 Canvas2D arcade game from HearthCade sandbox E2E.',
                languages: ['en'],
              },
            },
          },
          { aiMode: 'live_fresh' },
        );
        s1.submit = submitRes;
        console.log('[S1] POST /v1/reviews -> review_id:', submitRes.review_id, 'status:', submitRes.status);

        const statusHistory = [];
        const finalReport = await client.waitForReview(submitRes.review_id, {
          pollIntervalMs: 2500,
          timeoutMs: cli.pollTimeoutMs,
          onPoll: (r, count) => {
            const last = statusHistory[statusHistory.length - 1];
            if (!last || last.status !== r.status) {
              statusHistory.push({ poll: count, at: new Date().toISOString(), status: r.status, verdict: r.verdict ?? null, terminal_stage: r.terminal_stage || null });
              console.log(`[S1] poll #${count}: status=${r.status} verdict=${r.verdict ?? 'null'}`);
            }
          },
        });
        s1.status_history = statusHistory;
        s1.report = finalReport;
        s1.hearthcade_publish_decision = evaluateHearthCadePublishDecision(finalReport);
        s1.inline_signed_url_check = {
          artifact_count: Array.isArray(finalReport.evidence_artifacts) ? finalReport.evidence_artifacts.length : 0,
          any_inline_signed_url_leaked: Array.isArray(finalReport.evidence_artifacts)
            ? finalReport.evidence_artifacts.some((a) => Boolean(a && ('signed_url' in a || 'url' in a)))
            : false,
        };
        console.log('[S1] Final status:', finalReport.status, 'verdict:', finalReport.verdict, 'score:', finalReport.overall_score, 'hcDecision:', s1.hearthcade_publish_decision.action);

        try { s1.events = await client.getReviewEvents(submitRes.review_id, 0); } catch (err) { s1.events_error = summarizeError(err, secrets); }
        try { s1.list_reviews = await client.listReviews({ game_id: gameId, limit: 10 }); } catch (err) { s1.list_reviews_error = summarizeError(err, secrets); }
        try { s1.creator_feedback = await client.getCreatorFeedback(submitRes.review_id); } catch (err) { s1.creator_feedback_error = summarizeError(err, secrets); }
        try { s1.evidence_platform_internal = await client.getReviewEvidence(submitRes.review_id, 'platform_internal'); } catch (err) { s1.evidence_platform_internal_error = summarizeError(err, secrets); }
        try { s1.evidence_creator_safe = await client.getReviewEvidence(submitRes.review_id, 'creator_safe'); } catch (err) { s1.evidence_creator_safe_error = summarizeError(err, secrets); }

        const blobUrl = findFirstBlobUrl(s1.creator_feedback)
          || findFirstBlobUrl(s1.evidence_creator_safe)
          || findFirstBlobUrl(s1.evidence_platform_internal);
        if (blobUrl) {
          try {
            const blob = await client.fetchSignedBlob(blobUrl);
            s1.evidence_blob_fetch = {
              url_path: (() => { try { return new URL(blobUrl, cfg.baseUrl).pathname; } catch { return blobUrl; } })(),
              status: blob.status,
              byte_length: blob.bytes.byteLength,
              content_type: blob.contentType,
              cache_control: blob.cacheControl,
              content_security_policy: blob.csp,
              request_id: blob.requestId,
            };
            console.log('[S1] Evidence blob fetched:', blob.status, blob.bytes.byteLength, 'bytes', blob.contentType);
          } catch (err) {
            s1.evidence_blob_fetch_error = summarizeError(err, secrets);
          }
        } else {
          s1.evidence_blob_fetch = { skipped: true, reason: 'No signed evidence blob URL returned in creator-feedback or evidence payloads' };
        }
      } catch (err) {
        s1.error = summarizeError(err, secrets);
        console.error('[S1] Scenario 1 error:', s1.error.status, s1.error.code, s1.error.message);
      }
    } else {
      s1.skipped = true;
    }
    report.scenarios.scenario_1_html5_zip_review = s1;

    // ============================================================================
    // SCENARIO 2: CDR ZIP (`game-bundle` + `clean_bundle`) -> `review_handoff.artifact` (`sanitized_artifact`) -> Real GCP Cloud Run L3
    // ============================================================================
    console.log('\n=== Scenario 2: CDR game-bundle ZIP + review_handoff -> Real GCP Cloud Run L3 ===');
    const s2 = {};
    if (client.hasApiKey()) {
      try {
        const zipUp = await client.uploadArtifact({
          filename: fixtures.cdrGameZip.filename,
          contentType: fixtures.cdrGameZip.contentType,
          bytes: fixtures.cdrGameZip.bytes,
          sha256: fixtures.cdrGameZip.sha256,
        });
        s2.upload = {
          upload_id: zipUp.upload_id,
          upload_mode: zipUp.upload_mode,
          size_bytes: zipUp.size_bytes,
          sha256: zipUp.sha256,
          complete_status: zipUp.complete_response?.status || null,
        };
        console.log('[S2] Uploaded CDR ZIP:', zipUp.upload_id, 'mode:', zipUp.upload_mode);

        const sanitizeHistory = [];
        const zipOut = await client.submitAndWaitSanitize(
          {
            profile: 'game-bundle',
            input: zipUp.artifact,
            retention_policy: 'ephemeral_24h',
            callback_url: callbackUrl,
            options: {
              bundle_asset_mode: 'reencode_all',
              output_mode: 'clean_bundle',
              strip_os_junk: true,
              generate_thumbnail: true,
              enforce_l0_redlines: true,
              semantic_decision: 'optional',
              declared_maturity: 'everyone',
              gray_zone_action: 'quarantine_review',
            },
            external_ref: { creator_id: 'hc_creator_01', project_id: `hc_proj_${runTag}`, deployment_stage: 'sandbox' },
          },
          {
            pollIntervalMs: 2500,
            timeoutMs: 120_000,
            onPoll: (r, count) => {
              const last = sanitizeHistory[sanitizeHistory.length - 1];
              if (!last || last.status !== r.status) {
                sanitizeHistory.push({ poll: count, at: new Date().toISOString(), status: r.status });
                console.log(`[S2-CDR] poll #${count}: status=${r.status}`);
              }
            },
          },
        );
        const finalZip = zipOut.report;
        s2.cdr_sanitize = {
          http_status: zipOut.httpStatus,
          polled: zipOut.polled,
          status_history: sanitizeHistory,
          report: finalZip,
        };
        console.log('[S2-CDR] game-bundle -> http:', zipOut.httpStatus, 'sanitize_id:', finalZip.sanitize_id, 'status:', finalZip.status, 'verdict:', finalZip.verdict, 'ai_decision.status:', finalZip.ai_decision?.status);

        if (finalZip?.output?.download_url) {
          try {
            const dl = await client.downloadSanitizedArtifact(finalZip.output.download_url);
            s2.cdr_sanitize.download = {
              status: dl.status,
              byte_length: dl.bytes.byteLength,
              content_type: dl.contentType,
              cache_control: dl.cacheControl,
              content_security_policy: dl.csp,
              x_content_type_options: dl.headers['x-content-type-options'] || null,
            };
          } catch (err) {
            s2.cdr_sanitize.download_error = summarizeError(err, secrets);
          }
        }

        const handoffArtifact = finalZip?.output?.review_handoff?.artifact;
        if (handoffArtifact && handoffArtifact.kind === 'sanitized_artifact' && !cli.skipL3) {
          try {
            const l3Submit = await client.submitReview(
              {
                game_id: `hc_game_${runTag}_s2_handoff_l3`,
                version: '0.2.0',
                title: 'Comet Herder (CDR Sanitized Handoff + Real GCP L3)',
                artifact: handoffArtifact,
                retention_policy: 'standard_7d',
                evidence_retention_policy: 'problem_frames_7d',
                inference_boundary: 'cf_workers_ai_only',
                priority_tier: 'standard',
                auto_cancel_previous: true,
                force_reeval: true,
                callback_url: callbackUrl,
                metadata: {
                  genre: 'arcade',
                  mature_rating: 'everyone',
                  violence_level: 'none',
                  sexual_level: 'none',
                  devices: ['desktop'],
                  orientation: 'landscape',
                  monetization_tier: 'free',
                  listing: {
                    short_description: 'CDR sanitized_artifact handoff to real GCP Cloud Run L3 harness.',
                    languages: ['en'],
                  },
                },
              },
              { aiMode: 'live_fresh', enableL3: true, l3PlaySeconds: cli.l3PlaySeconds },
            );
            s2.l3_review = { artifact: handoffArtifact, submit: l3Submit };
            console.log('[S2-L3] POST /v1/reviews (sanitized_artifact + L3 enabled) -> review_id:', l3Submit.review_id);

            const l3History = [];
            const l3Report = await client.waitForReview(l3Submit.review_id, {
              pollIntervalMs: 3000,
              timeoutMs: Math.max(cli.pollTimeoutMs, 180_000),
              onPoll: (r, count) => {
                const last = l3History[l3History.length - 1];
                if (!last || last.status !== r.status) {
                  l3History.push({ poll: count, at: new Date().toISOString(), status: r.status, verdict: r.verdict ?? null, terminal_stage: r.terminal_stage || null });
                  console.log(`[S2-L3] poll #${count}: status=${r.status} verdict=${r.verdict ?? 'null'}`);
                }
              },
            });
            s2.l3_review.status_history = l3History;
            s2.l3_review.report = l3Report;
            s2.l3_review.hearthcade_publish_decision = evaluateHearthCadePublishDecision(l3Report);
            console.log(
              '[S2-L3] Final status:', l3Report.status,
              'verdict:', l3Report.verdict,
              'score:', l3Report.overall_score,
              'l3.executed:', l3Report.l3_telemetry?.executed,
              'avg_fps:', l3Report.l3_telemetry?.avg_fps,
              'active_play_s:', l3Report.l3_telemetry?.active_play_s,
            );

            try { s2.l3_review.events = await client.getReviewEvents(l3Submit.review_id, 0); } catch (err) { s2.l3_review.events_error = summarizeError(err, secrets); }
            try { s2.l3_review.creator_feedback = await client.getCreatorFeedback(l3Submit.review_id); } catch (err) { s2.l3_review.creator_feedback_error = summarizeError(err, secrets); }
            try { s2.l3_review.evidence_platform_internal = await client.getReviewEvidence(l3Submit.review_id, 'platform_internal'); } catch (err) { s2.l3_review.evidence_platform_internal_error = summarizeError(err, secrets); }

            const l3BlobUrl = findFirstBlobUrl(s2.l3_review.creator_feedback) || findFirstBlobUrl(s2.l3_review.evidence_platform_internal);
            if (l3BlobUrl) {
              try {
                const blob = await client.fetchSignedBlob(l3BlobUrl);
                s2.l3_review.evidence_blob_fetch = {
                  status: blob.status,
                  byte_length: blob.bytes.byteLength,
                  content_type: blob.contentType,
                  cache_control: blob.cacheControl,
                  content_security_policy: blob.csp,
                };
              } catch (err) {
                s2.l3_review.evidence_blob_fetch_error = summarizeError(err, secrets);
              }
            }
          } catch (err) {
            s2.l3_review_error = summarizeError(err, secrets);
            console.error('[S2-L3] Handoff L3 review error:', s2.l3_review_error.status, s2.l3_review_error.code, s2.l3_review_error.message);
          }
        } else {
          s2.l3_review = {
            skipped: true,
            reason: cli.skipL3
              ? '--skip-l3 flag enabled'
              : 'No output.review_handoff.artifact (kind=sanitized_artifact) in game-bundle sanitize response',
          };
        }
      } catch (err) {
        s2.error = summarizeError(err, secrets);
        console.error('[S2] Scenario 2 error:', s2.error.status, s2.error.code, s2.error.message);
      }
    } else {
      s2.skipped = true;
    }
    report.scenarios.scenario_2_cdr_zip_handoff_l3 = s2;

    // ============================================================================
    // SCENARIO 3: PNG `ugc-image` CDR (sync 200 / async 202 compatible) + `@cf/cloudflare/clef-2`
    // ============================================================================
    console.log('\n=== Scenario 3: PNG ugc-image CDR + @cf/cloudflare/clef-2 ===');
    const s3 = {};
    if (client.hasApiKey()) {
      try {
        const imgUp = await client.uploadArtifact({
          filename: fixtures.pngImage.filename,
          contentType: fixtures.pngImage.contentType,
          bytes: fixtures.pngImage.bytes,
          sha256: fixtures.pngImage.sha256,
        });
        s3.upload = {
          upload_id: imgUp.upload_id,
          upload_mode: imgUp.upload_mode,
          size_bytes: imgUp.size_bytes,
          sha256: imgUp.sha256,
          complete_status: imgUp.complete_response?.status || null,
        };
        console.log('[S3] Uploaded PNG:', imgUp.upload_id, 'mode:', imgUp.upload_mode);

        const imgOut = await client.submitAndWaitSanitize(
          {
            profile: 'ugc-image',
            input: imgUp.artifact,
            retention_policy: 'ephemeral_24h',
            wait_ms: 5000,
            callback_url: callbackUrl,
            options: { semantic_decision: 'optional', declared_maturity: 'everyone', gray_zone_action: 'quarantine_review' },
            external_ref: { creator_id: 'hc_creator_01', project_id: `hc_proj_${runTag}`, deployment_stage: 'sandbox' },
          },
          { pollIntervalMs: 2000, timeoutMs: 90_000 },
        );
        const finalImg = imgOut.report;
        s3.http_status = imgOut.httpStatus;
        s3.polled = imgOut.polled;
        s3.report = finalImg;
        if (finalImg?.output?.download_url) {
          try {
            const dl = await client.downloadSanitizedArtifact(finalImg.output.download_url);
            s3.download = {
              status: dl.status,
              byte_length: dl.bytes.byteLength,
              content_type: dl.contentType,
              cache_control: dl.cacheControl,
              content_security_policy: dl.csp,
              x_content_type_options: dl.headers['x-content-type-options'] || null,
            };
          } catch (err) {
            s3.download_error = summarizeError(err, secrets);
          }
        }
        if (finalImg?.sanitize_id) {
          try {
            s3.sanitize_purge = await client.purgeSanitize(finalImg.sanitize_id);
          } catch (err) {
            s3.sanitize_purge_error = summarizeError(err, secrets);
          }
        }
        console.log('[S3] ugc-image -> http:', imgOut.httpStatus, 'polled:', imgOut.polled, 'sanitize_id:', finalImg.sanitize_id, 'status:', finalImg.status, 'verdict:', finalImg.verdict, 'ai_decision.status:', finalImg.ai_decision?.status);
      } catch (err) {
        s3.error = summarizeError(err, secrets);
        console.error('[S3] ugc-image failed:', s3.error.status, s3.error.code, s3.error.message);
      }
    } else {
      s3.skipped = true;
    }
    report.scenarios.scenario_3_png_ugc_image = s3;

    // ============================================================================
    // SCENARIO 4: Malicious SVG `svg-strict` CDR (sync 200 / async 202 compatible)
    // ============================================================================
    console.log('\n=== Scenario 4: Malicious SVG svg-strict CDR ===');
    const s4 = {};
    if (client.hasApiKey()) {
      try {
        const svgUp = await client.uploadArtifact({
          filename: fixtures.svgWithScript.filename,
          contentType: fixtures.svgWithScript.contentType,
          bytes: fixtures.svgWithScript.bytes,
          sha256: fixtures.svgWithScript.sha256,
        });
        s4.upload = {
          upload_id: svgUp.upload_id,
          upload_mode: svgUp.upload_mode,
          size_bytes: svgUp.size_bytes,
          sha256: svgUp.sha256,
          complete_status: svgUp.complete_response?.status || null,
        };
        console.log('[S4] Uploaded malicious SVG:', svgUp.upload_id, 'mode:', svgUp.upload_mode);

        const svgOut = await client.submitAndWaitSanitize(
          {
            profile: 'svg-strict',
            input: svgUp.artifact,
            retention_policy: 'ephemeral_24h',
            wait_ms: 5000,
            callback_url: callbackUrl,
            options: { semantic_decision: 'optional', declared_maturity: 'everyone' },
            external_ref: { creator_id: 'hc_creator_01', project_id: `hc_proj_${runTag}`, deployment_stage: 'sandbox' },
          },
          { pollIntervalMs: 2000, timeoutMs: 90_000 },
        );
        const finalSvg = svgOut.report;
        s4.http_status = svgOut.httpStatus;
        s4.polled = svgOut.polled;
        s4.report = finalSvg;
        if (finalSvg?.output?.download_url) {
          try {
            const dl = await client.downloadSanitizedArtifact(finalSvg.output.download_url);
            const bodyText = new TextDecoder().decode(dl.bytes);
            const csp = dl.csp || '';
            const nosniff = (dl.headers['x-content-type-options'] || '').toLowerCase();
            s4.download = {
              status: dl.status,
              byte_length: dl.bytes.byteLength,
              content_type: dl.contentType,
              content_security_policy: csp,
              x_content_type_options: dl.headers['x-content-type-options'] || null,
              csp_sandbox_ok: csp.includes("default-src 'none'") && csp.includes('sandbox'),
              nosniff_ok: nosniff === 'nosniff',
              no_script_tag: !/<script/i.test(bodyText),
              no_onload_attr: !/\bonload\s*=/i.test(bodyText),
              no_javascript_uri: !/javascript:/i.test(bodyText),
              script_stripped: !/<script/i.test(bodyText) && !/\bonload\s*=/i.test(bodyText) && !/javascript:/i.test(bodyText),
            };
          } catch (err) {
            s4.download_error = summarizeError(err, secrets);
          }
        }
        console.log('[S4] svg-strict -> http:', svgOut.httpStatus, 'polled:', svgOut.polled, 'sanitize_id:', finalSvg.sanitize_id, 'status:', finalSvg.status, 'verdict:', finalSvg.verdict, 'ai_decision.status:', finalSvg.ai_decision?.status);
      } catch (err) {
        s4.error = summarizeError(err, secrets);
        console.error('[S4] svg-strict failed:', s4.error.status, s4.error.code, s4.error.message);
      }
    } else {
      s4.skipped = true;
    }
    report.scenarios.scenario_4_malicious_svg_strict = s4;

    // ============================================================================
    // CAPTURED WEBHOOKS INSPECTION & HEARTHCADE VERIFICATION
    // ============================================================================
    console.log('\n=== Captured Outbound Webhooks Verification ===');
    const whReport = {};
    if (tenantId) {
      try {
        let captured = [];
        let lastCount = -1;
        for (let attempt = 0; attempt < 8; attempt++) {
          const whRes = await client.listSandboxWebhooks(tenantId);
          captured = Array.isArray(whRes?.items) ? whRes.items : Array.isArray(whRes?.webhooks) ? whRes.webhooks : [];
          if (captured.length >= 5) break;
          if (attempt >= 4 && captured.length > 0 && captured.length === lastCount) break;
          lastCount = captured.length;
          await new Promise((r) => setTimeout(r, 2000));
        }
        whReport.captured_count = captured.length;
        whReport.records = [];
        const localTestSecret = webhookSecret || 'hc_local_roundtrip_verify_secret_0123456789';
        whReport.verification_mode = webhookSecret ? 'live_cryptographic_match' : 'live_header_payload_audit_plus_local_hmac_roundtrip';

        for (const item of captured) {
          const rawBody = typeof item.payload === 'string' ? item.payload : JSON.stringify(item.payload ?? {});
          const hdrs = item.headers || {};
          const sigHeader = String(hdrs['x-funnel-signature'] || hdrs['X-Funnel-Signature'] || '');
          const tsHeader = String(hdrs['x-funnel-timestamp'] || hdrs['X-Funnel-Timestamp'] || '');
          const dlvHeader = String(hdrs['x-funnel-delivery-id'] || hdrs['X-Funnel-Delivery-Id'] || item.delivery_id || '');
          const evtHeader = String(hdrs['x-funnel-event-id'] || hdrs['X-Funnel-Event-Id'] || item.event_id || '');

          let liveVerify = null;
          if (webhookSecret) {
            liveVerify = await verifyGameJuryWebhookSignature({
              rawBody,
              headers: hdrs,
              webhookSecret,
              maxSkewSec: 3600,
            });
          }
          // Always also verify HearthCade's exact verifier against the captured envelope & timestamp/deliveryId
          const reSigned = `v1=${await hmacHex(localTestSecret, `${tsHeader}.${dlvHeader}.${rawBody}`)}`;
          const localRoundtrip = await verifyGameJuryWebhookSignature({
            rawBody,
            headers: {
              'x-funnel-timestamp': tsHeader,
              'x-funnel-delivery-id': dlvHeader,
              'x-funnel-event-id': evtHeader,
              'x-funnel-signature': reSigned,
            },
            webhookSecret: localTestSecret,
            maxSkewSec: 3600,
          });

          whReport.records.push({
            capture_id: item.capture_id,
            event_id: item.event_id,
            delivery_id: item.delivery_id,
            review_or_sanitize_id: item.review_id || item.payload?.data?.review_id || item.payload?.data?.sanitize_id || null,
            event_type: item.payload?.event_type || null,
            verdict: item.payload?.data?.verdict || null,
            callback_url: item.callback_url,
            has_valid_v1_sig_format: /^v1=[0-9a-f]{64}$/i.test(sigHeader),
            has_timestamp: /^\d{9,12}$/.test(tsHeader),
            has_delivery_id: Boolean(dlvHeader),
            live_crypto_verify: liveVerify ? { ok: liveVerify.ok, reason: liveVerify.reason || null } : null,
            hearthcade_verifier_roundtrip: { ok: localRoundtrip.ok, reason: localRoundtrip.reason || null, event_type: localRoundtrip.envelope?.event_type || null },
          });
        }
        console.log('[Webhooks] Captured:', captured.length, 'mode:', whReport.verification_mode);
      } catch (err) {
        whReport.error = summarizeError(err, secrets);
        console.error('[Webhooks] Inspection failed:', whReport.error.status, whReport.error.code);
      }
    }
    report.webhooks_verification = whReport;

    // ============================================================================
    // NEGATIVE ERROR BRANCHES
    // ============================================================================
    console.log('\n=== Negative Error Branches ===');
    const neg = {};

    // N1: Missing Idempotency-Key on POST /v1/reviews -> expect 400 ERR_MISSING_IDEMPOTENCY_KEY
    if (client.hasApiKey() && s1Upload) {
      try {
        await client.submitReview(
          {
            game_id: `hc_neg_${runTag}`,
            version: '0.0.1',
            title: 'Missing Idempotency Key Test',
            artifact: s1Upload.artifact,
          },
          { idempotencyKey: null },
        );
        neg.missing_idempotency_key = { unexpected_success: true };
      } catch (err) {
        neg.missing_idempotency_key = summarizeError(err, secrets);
        console.log('[N1] Missing Idempotency-Key ->', neg.missing_idempotency_key.status, neg.missing_idempotency_key.code);
      }
    }

    // N2: SHA-256 mismatch on upload -> expect 400
    if (client.hasApiKey()) {
      try {
        const badUp = await client.uploadArtifact({
          filename: 'bad-sha.zip',
          contentType: 'application/zip',
          bytes: fixtures.cleanGameZip.bytes,
          sha256: '0'.repeat(64),
        });
        neg.bad_sha256 = { unexpected_success: true, upload_id: badUp.upload_id };
      } catch (err) {
        neg.bad_sha256 = summarizeError(err, secrets);
        console.log('[N2] Bad SHA-256 ->', neg.bad_sha256.status, neg.bad_sha256.code);
      }
    }

    // N3: Oversized upload > 2 MiB -> expect 413
    if (client.hasApiKey()) {
      try {
        const overRes = await client.requestUpload({
          filename: 'oversized-game.zip',
          content_type: 'application/zip',
          size_bytes: 3 * 1024 * 1024,
          sha256: 'a'.repeat(64),
        });
        neg.oversized_upload = { unexpected_success: true, upload_id: overRes.upload_id };
      } catch (err) {
        neg.oversized_upload = summarizeError(err, secrets);
        console.log('[N3] Oversized upload (3 MiB) ->', neg.oversized_upload.status, neg.oversized_upload.code);
      }
    }

    // N4: Unauthenticated request (no CF Access, no Sandbox Admin) -> expect 302 Access redirect or 401 gate rejection
    try {
      const unauthClient = new GameJuryClient({
        baseUrl: cfg.baseUrl,
        maxRetries: 0,
        onTelemetry: (ev) => telemetry.push({ ...ev, note: 'negative_unauthenticated' }),
      });
      await unauthClient.health();
      neg.unauthenticated_gate = { unexpected_success: true };
    } catch (err) {
      neg.unauthenticated_gate = summarizeError(err, secrets);
      console.log('[N4] Unauthenticated outer gate ->', neg.unauthenticated_gate.status, neg.unauthenticated_gate.code);
    }

    report.negative_branches = neg;
  } finally {
    // Guaranteed cleanup & cost-meter snapshot
    try {
      report.final_cost_meter = await client.getSandboxCostMeter();
      console.log('\n[Finally] GET /v1/internal/sandbox/agent/cost-meter captured');
    } catch (err) {
      report.final_cost_meter_error = summarizeError(err, secrets);
      console.error('[Finally] cost-meter failed:', report.final_cost_meter_error.status, report.final_cost_meter_error.code);
    }

    if (seededByRun && tenantId) {
      try {
        report.cleanup = await client.cleanupSandboxTenant(tenantId);
        console.log('[Finally] DELETE /v1/internal/sandbox/cleanup/' + tenantId + ' -> ok:', report.cleanup.ok, 'r2_deleted:', report.cleanup.r2_deleted);
      } catch (err) {
        report.cleanup_error = summarizeError(err, secrets);
        console.error('[Finally] cleanup failed:', report.cleanup_error.status, report.cleanup_error.code, report.cleanup_error.message);
      }
    } else {
      report.cleanup = { skipped: true, reason: tenantId ? 'Preconfigured external tenant not auto-deleted' : 'No tenant seeded' };
    }
  }

  report.finished_at = new Date().toISOString();
  report.telemetry = deepScrub(telemetry, secrets);
  const scrubbedReport = deepScrub(report, secrets);

  if (cli.outPath) {
    const absOut = resolve(cli.outPath);
    mkdirSync(dirname(absOut), { recursive: true });
    writeFileSync(absOut, JSON.stringify(scrubbedReport, null, 2) + '\n', 'utf8');
    console.log(`\nReport written to ${absOut} (${telemetry.length} HTTP requests recorded, all secrets redacted).`);
  } else {
    console.log(JSON.stringify(scrubbedReport, null, 2));
  }
  return 0;
}

const code = await run();
process.exit(code);

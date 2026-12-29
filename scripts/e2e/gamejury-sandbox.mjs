#!/usr/bin/env node
// HearthCade Sandbox <-> GameJury Sandbox End-to-End Integration Harness
//
// Runs the 4 live verification scenarios + negative error-branch checks against GameJury Sandbox:
//   1. Health check, capabilities discovery, Sandbox tenant seed, and cost-meter baseline
//   2. Full Review Funnel with real Cloudflare AI (`X-Sandbox-AI-Mode: live_fresh`) + creator-feedback + evidence blob + webhooks + cost-meter
//   3. Full Review Funnel with real GCP Cloud Run L3 (`X-Sandbox-Enable-L3: true`, `X-Sandbox-L3-Play-Seconds: 10`)
//   4. Native CDR Sanitize (`ugc-image`, `svg-strict`, `game-bundle` + handoff to `POST /v1/reviews`) + negative error branches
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
const { sha256 } = await import('../../src/util.ts');

const rootDir = fileURLToPath(new URL('../..', import.meta.url));

function parseArgs(argv) {
  const out = {
    dryRunFixtures: false,
    envFile: '',
    outPath: '',
    skipL3: false,
    l3PlaySeconds: 10,
    pollTimeoutMs: 240_000,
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

  // SVG fixture containing safe shapes + active script/event vector to verify svg-strict CDR
  const svgStrictBytes = enc.encode(
    `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128" onload="alert('xss')">
  <rect width="128" height="128" rx="16" fill="#16213e"/>
  <circle cx="64" cy="64" r="36" fill="#ffb347"/>
  <script>console.log('should-be-stripped-or-blocked');</script>
  <text x="64" y="70" text-anchor="middle" font-family="sans-serif" font-size="14" fill="#070b14">HC</text>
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
  const missing = [];
  if (!cfg.sandboxAdminSecret) missing.push('GAMEJURY_SANDBOX_ADMIN_SECRET');
  if (!cfg.cfAccessClientId) missing.push('CF_ACCESS_CLIENT_ID');
  if (!cfg.cfAccessClientSecret) missing.push('CF_ACCESS_CLIENT_SECRET');
  if (missing.length) {
    console.error(`[gamejury-e2e] Missing required environment variables: ${missing.join(', ')}`);
    console.error('Provide them via process environment variables or a gitignored env file (--env-file .dev.vars). Never commit secrets.');
    return 2;
  }

  const telemetry = [];
  const client = new GameJuryClient({
    baseUrl: cfg.baseUrl,
    cfAccessClientId: cfg.cfAccessClientId,
    cfAccessClientSecret: cfg.cfAccessClientSecret,
    sandboxAdminSecret: cfg.sandboxAdminSecret,
    apiKey: cfg.apiKey || undefined,
    timeoutMs: 45_000,
    onTelemetry: (ev) => telemetry.push(ev),
  });

  const runTag = `hc_sbx_${Date.now().toString(36)}`;
  const report = {
    started_at: new Date().toISOString(),
    base_url: cfg.baseUrl,
    run_tag: runTag,
    credentials_present: {
      cf_access_client_id: Boolean(cfg.cfAccessClientId),
      cf_access_client_secret: Boolean(cfg.cfAccessClientSecret),
      sandbox_admin_secret: Boolean(cfg.sandboxAdminSecret),
      preconfigured_api_key: Boolean(cfg.apiKey),
    },
    fixtures: Object.fromEntries(
      Object.entries(fixtures).map(([k, v]) => [k, { filename: v.filename, content_type: v.contentType, size_bytes: v.bytes.byteLength, sha256: v.sha256 }]),
    ),
    scenarios: {},
    negative_branches: {},
    telemetry: [],
  };

  let tenantId = cfg.tenantId || '';
  let webhookSecret = cfg.webhookSecret || '';

  // ============================================================================
  // SCENARIO 1: Health + Capabilities + Tenant Seed + Baseline Cost Meter
  // ============================================================================
  console.log('\n=== Scenario 1: Health, Capabilities, Tenant Seed & Cost Meter ===');
  const s1 = {};
  try {
    s1.health = await client.health();
    console.log('[S1] GET /api/v1/health -> ok:', s1.health.ok, 'service:', s1.health.service);
  } catch (err) {
    s1.health_error = summarizeError(err, secrets);
    console.error('[S1] health failed:', s1.health_error.status, s1.health_error.code, s1.health_error.message);
  }

  try {
    const caps = await client.capabilities();
    s1.capabilities_summary = {
      top_level_keys: Object.keys(caps || {}),
      raw: caps,
    };
    console.log('[S1] GET /v1/capabilities -> keys:', s1.capabilities_summary.top_level_keys.join(', '));
  } catch (err) {
    s1.capabilities_error = summarizeError(err, secrets);
    console.error('[S1] capabilities failed:', s1.capabilities_error.status, s1.capabilities_error.code);
  }

  if (!client.hasApiKey()) {
    try {
      const seeded = await client.seedSandboxTenant({
        tenant_name: `hearthcade-sandbox-${runTag}`,
        contact_email: 'dev+hearthcade-sandbox@horylo.com',
        allowed_domains: ['hearthcade.com', 'sandbox.hearthcade.com'],
        billing_mode: 'trial_only',
        scopes: [
          'reviews:write', 'reviews:read', 'artifacts:read', 'reviews:purge',
          'sanitize:write', 'sanitize:read', 'sanitize:purge',
          'appeals:write', 'policies:read', 'policies:write', 'policies:activate',
          'billing:read', 'tenant:manage',
        ],
      });
      tenantId = String(seeded.tenant_id || '');
      if (seeded.api_key) {
        secrets.push(seeded.api_key);
        client.setApiKey(seeded.api_key);
      }
      if (typeof seeded.webhook_secret === 'string' && seeded.webhook_secret) {
        secrets.push(seeded.webhook_secret);
        webhookSecret = seeded.webhook_secret;
      }
      s1.tenant_seed = deepScrub({
        tenant_id: tenantId,
        has_api_key: Boolean(seeded.api_key),
        api_key_prefix: seeded.api_key ? `${seeded.api_key.slice(0, 12)}...` : null,
        has_webhook_secret: Boolean(seeded.webhook_secret),
        response_keys: Object.keys(seeded || {}),
        extra: seeded,
      }, secrets);
      console.log('[S1] POST /v1/internal/sandbox/agent/tenants/seed -> tenant_id:', tenantId, 'has_api_key:', Boolean(seeded.api_key));
    } catch (err) {
      s1.tenant_seed_error = summarizeError(err, secrets);
      console.error('[S1] tenant seed failed:', s1.tenant_seed_error.status, s1.tenant_seed_error.code, s1.tenant_seed_error.message);
    }
  } else {
    s1.tenant_seed = { skipped: true, reason: 'GAMEJURY_API_KEY preconfigured', tenant_id: tenantId || null };
  }

  try {
    s1.cost_meter_baseline = await client.getSandboxCostMeter();
    console.log('[S1] GET /v1/internal/sandbox/agent/cost-meter baseline fetched');
  } catch (err) {
    s1.cost_meter_baseline_error = summarizeError(err, secrets);
  }
  report.scenarios.scenario_1_connectivity_and_seed = s1;

  // ============================================================================
  // SCENARIO 2: Full Review Funnel (Real AI: X-Sandbox-AI-Mode: live_fresh)
  // ============================================================================
  console.log('\n=== Scenario 2: Full Review Funnel (Real Cloudflare AI: live_fresh) ===');
  const s2 = {};
  let s2Upload = null;
  if (client.hasApiKey()) {
    try {
      s2Upload = await client.uploadArtifact({
        filename: fixtures.cleanGameZip.filename,
        contentType: fixtures.cleanGameZip.contentType,
        bytes: fixtures.cleanGameZip.bytes,
        sha256: fixtures.cleanGameZip.sha256,
      });
      s2.upload = {
        upload_id: s2Upload.upload_id,
        upload_mode: s2Upload.upload_mode,
        size_bytes: s2Upload.size_bytes,
        sha256: s2Upload.sha256,
        expires_at: s2Upload.expires_at,
      };
      console.log('[S2] Uploaded artifact:', s2Upload.upload_id, 'mode:', s2Upload.upload_mode);

      const gameId = `hc_game_${runTag}_s2`;
      const submitRes = await client.submitReview(
        {
          game_id: gameId,
          version: '0.1.0',
          title: 'Comet Herder (HearthCade Sandbox AI Test)',
          artifact: s2Upload.artifact,
          retention_policy: 'standard_7d',
          evidence_retention_policy: 'problem_frames_7d',
          inference_boundary: 'cf_workers_ai_only',
          priority_tier: 'standard',
          auto_cancel_previous: true,
          force_reeval: true,
          callback_url: 'https://sandbox.hearthcade.com/api/webhooks/gamejury',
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
      s2.submit = submitRes;
      console.log('[S2] POST /v1/reviews -> review_id:', submitRes.review_id, 'status:', submitRes.status);

      const statusHistory = [];
      const finalReport = await client.waitForReview(submitRes.review_id, {
        pollIntervalMs: 2500,
        timeoutMs: cli.pollTimeoutMs,
        onPoll: (r, count) => {
          const last = statusHistory[statusHistory.length - 1];
          if (!last || last.status !== r.status) {
            statusHistory.push({ poll: count, at: new Date().toISOString(), status: r.status, terminal_stage: r.terminal_stage || null });
            console.log(`[S2] poll #${count}: status=${r.status}`);
          }
        },
      });
      s2.status_history = statusHistory;
      s2.report = finalReport;
      s2.hearthcade_publish_decision = evaluateHearthCadePublishDecision(finalReport);
      s2.inline_signed_url_check = {
        artifact_count: Array.isArray(finalReport.evidence_artifacts) ? finalReport.evidence_artifacts.length : 0,
        any_inline_signed_url_leaked: Array.isArray(finalReport.evidence_artifacts)
          ? finalReport.evidence_artifacts.some((a) => Boolean(a && ('signed_url' in a || 'url' in a)))
          : false,
      };
      console.log('[S2] Final status:', finalReport.status, 'verdict:', finalReport.verdict, 'score:', finalReport.overall_score, 'hcDecision:', s2.hearthcade_publish_decision.action);

      try {
        s2.events = await client.getReviewEvents(submitRes.review_id, 0);
      } catch (err) {
        s2.events_error = summarizeError(err, secrets);
      }

      try {
        s2.list_reviews = await client.listReviews({ game_id: gameId, limit: 10 });
      } catch (err) {
        s2.list_reviews_error = summarizeError(err, secrets);
      }

      try {
        s2.creator_feedback = await client.getCreatorFeedback(submitRes.review_id);
      } catch (err) {
        s2.creator_feedback_error = summarizeError(err, secrets);
      }

      try {
        s2.evidence_platform_internal = await client.getReviewEvidence(submitRes.review_id, 'platform_internal');
      } catch (err) {
        s2.evidence_platform_internal_error = summarizeError(err, secrets);
      }

      try {
        s2.evidence_creator_safe = await client.getReviewEvidence(submitRes.review_id, 'creator_safe');
      } catch (err) {
        s2.evidence_creator_safe_error = summarizeError(err, secrets);
      }

      const blobUrl = findFirstBlobUrl(s2.creator_feedback)
        || findFirstBlobUrl(s2.evidence_creator_safe)
        || findFirstBlobUrl(s2.evidence_platform_internal);
      if (blobUrl) {
        try {
          const blob = await client.fetchSignedBlob(blobUrl);
          s2.evidence_blob_fetch = {
            url_path: (() => { try { return new URL(blobUrl, cfg.baseUrl).pathname; } catch { return blobUrl; } })(),
            status: blob.status,
            byte_length: blob.bytes.byteLength,
            content_type: blob.contentType,
            cache_control: blob.cacheControl,
            content_security_policy: blob.csp,
            request_id: blob.requestId,
          };
          console.log('[S2] Evidence blob fetched:', blob.status, blob.bytes.byteLength, 'bytes', blob.contentType);
        } catch (err) {
          s2.evidence_blob_fetch_error = summarizeError(err, secrets);
        }
      } else {
        s2.evidence_blob_fetch = { skipped: true, reason: 'No signed evidence blob URL returned in creator-feedback or evidence payloads' };
      }

      if (tenantId) {
        try {
          const wh = await client.listSandboxWebhooks(tenantId);
          s2.sandbox_webhooks = wh;
          // Attempt HMAC signature verification on first captured webhook if secret is available
          const items = Array.isArray(wh?.webhooks) ? wh.webhooks : Array.isArray(wh?.items) ? wh.items : Array.isArray(wh) ? wh : [];
          if (items.length && webhookSecret) {
            const first = items[0];
            const rawBody = typeof first.payload === 'string' ? first.payload : JSON.stringify(first.payload ?? first.body ?? {});
            const hdrs = first.headers || {};
            s2.webhook_sig_verification = await verifyGameJuryWebhookSignature({
              rawBody,
              headers: hdrs,
              webhookSecret,
              maxSkewSec: 86_400,
            });
          }
        } catch (err) {
          s2.sandbox_webhooks_error = summarizeError(err, secrets);
        }
      }

      try {
        s2.cost_meter_after_s2 = await client.getSandboxCostMeter();
      } catch (err) {
        s2.cost_meter_after_s2_error = summarizeError(err, secrets);
      }
    } catch (err) {
      s2.error = summarizeError(err, secrets);
      console.error('[S2] Scenario 2 error:', s2.error.status, s2.error.code, s2.error.message);
    }
  } else {
    s2.skipped = true;
  }
  report.scenarios.scenario_2_real_ai_review = s2;

  // ============================================================================
  // SCENARIO 3: Real GCP Cloud Run L3 Execution (X-Sandbox-Enable-L3: true)
  // ============================================================================
  console.log('\n=== Scenario 3: Real GCP Cloud Run L3 Execution (X-Sandbox-Enable-L3: true) ===');
  const s3 = {};
  if (client.hasApiKey() && !cli.skipL3) {
    try {
      const s3Upload = await client.uploadArtifact({
        filename: 'comet-herder-l3-test.zip',
        contentType: fixtures.cleanGameZip.contentType,
        bytes: fixtures.cleanGameZip.bytes,
        sha256: fixtures.cleanGameZip.sha256,
      });
      s3.upload = { upload_id: s3Upload.upload_id, upload_mode: s3Upload.upload_mode };

      const submitRes = await client.submitReview(
        {
          game_id: `hc_game_${runTag}_s3_l3`,
          version: '0.2.0',
          title: 'Comet Herder (HearthCade Sandbox GCP L3 Test)',
          artifact: s3Upload.artifact,
          retention_policy: 'standard_7d',
          evidence_retention_policy: 'problem_frames_7d',
          inference_boundary: 'cf_workers_ai_only',
          priority_tier: 'standard',
          auto_cancel_previous: true,
          force_reeval: true,
          callback_url: 'https://sandbox.hearthcade.com/api/webhooks/gamejury',
          metadata: {
            genre: 'arcade',
            mature_rating: 'everyone',
            violence_level: 'none',
            sexual_level: 'none',
            devices: ['desktop'],
            orientation: 'landscape',
            monetization_tier: 'free',
            listing: {
              short_description: 'GCP Cloud Run L3 verification run for Comet Herder.',
              languages: ['en'],
            },
          },
        },
        { aiMode: 'live_fresh', enableL3: true, l3PlaySeconds: cli.l3PlaySeconds },
      );
      s3.submit = submitRes;
      console.log('[S3] POST /v1/reviews (L3 enabled) -> review_id:', submitRes.review_id);

      const statusHistory = [];
      const finalReport = await client.waitForReview(submitRes.review_id, {
        pollIntervalMs: 3000,
        timeoutMs: cli.pollTimeoutMs,
        onPoll: (r, count) => {
          const last = statusHistory[statusHistory.length - 1];
          if (!last || last.status !== r.status) {
            statusHistory.push({ poll: count, at: new Date().toISOString(), status: r.status, terminal_stage: r.terminal_stage || null });
            console.log(`[S3] poll #${count}: status=${r.status}`);
          }
        },
      });
      s3.status_history = statusHistory;
      s3.report = finalReport;
      s3.hearthcade_publish_decision = evaluateHearthCadePublishDecision(finalReport);
      console.log('[S3] Final status:', finalReport.status, 'verdict:', finalReport.verdict, 'terminal_stage:', finalReport.terminal_stage, 'score:', finalReport.overall_score);

      try { s3.events = await client.getReviewEvents(submitRes.review_id, 0); } catch (err) { s3.events_error = summarizeError(err, secrets); }
      try { s3.creator_feedback = await client.getCreatorFeedback(submitRes.review_id); } catch (err) { s3.creator_feedback_error = summarizeError(err, secrets); }
      try { s3.evidence_platform_internal = await client.getReviewEvidence(submitRes.review_id, 'platform_internal'); } catch (err) { s3.evidence_platform_internal_error = summarizeError(err, secrets); }

      const l3BlobUrl = findFirstBlobUrl(s3.creator_feedback) || findFirstBlobUrl(s3.evidence_platform_internal);
      if (l3BlobUrl) {
        try {
          const blob = await client.fetchSignedBlob(l3BlobUrl);
          s3.evidence_blob_fetch = {
            status: blob.status,
            byte_length: blob.bytes.byteLength,
            content_type: blob.contentType,
            cache_control: blob.cacheControl,
            content_security_policy: blob.csp,
          };
        } catch (err) {
          s3.evidence_blob_fetch_error = summarizeError(err, secrets);
        }
      }

      if (tenantId) {
        try { s3.sandbox_webhooks = await client.listSandboxWebhooks(tenantId); } catch (err) { s3.sandbox_webhooks_error = summarizeError(err, secrets); }
      }
      try { s3.cost_meter_after_s3 = await client.getSandboxCostMeter(); } catch (err) { s3.cost_meter_after_s3_error = summarizeError(err, secrets); }
    } catch (err) {
      s3.error = summarizeError(err, secrets);
      console.error('[S3] Scenario 3 error:', s3.error.status, s3.error.code, s3.error.message);
    }
  } else {
    s3.skipped = true;
  }
  report.scenarios.scenario_3_gcp_l3_review = s3;

  // ============================================================================
  // SCENARIO 4: Native CDR Sanitize (`ugc-image`, `svg-strict`, `game-bundle` + Handoff)
  // ============================================================================
  console.log('\n=== Scenario 4: Native CDR Sanitize + Review Handoff ===');
  const s4 = {};
  if (client.hasApiKey()) {
    // 4a. ugc-image
    try {
      const imgUp = await client.uploadArtifact({
        filename: fixtures.pngImage.filename,
        contentType: fixtures.pngImage.contentType,
        bytes: fixtures.pngImage.bytes,
        sha256: fixtures.pngImage.sha256,
      });
      const imgRes = await client.submitSanitize({
        profile: 'ugc-image',
        input: imgUp.artifact,
        retention_policy: 'ephemeral_24h',
        wait_ms: 5000,
        options: { semantic_decision: 'optional', declared_maturity: 'everyone', gray_zone_action: 'quarantine_review' },
        external_ref: { creator_id: 'hc_creator_01', project_id: `hc_proj_${runTag}`, deployment_stage: 'sandbox' },
      });
      const finalImg = imgRes.status === 202 && imgRes.report.sanitize_id
        ? await client.waitForSanitize(imgRes.report.sanitize_id, { timeoutMs: 60_000 })
        : imgRes.report;
      s4.ugc_image = { http_status: imgRes.status, report: finalImg };
      if (finalImg?.output?.download_url) {
        try {
          const dl = await client.downloadSanitizedArtifact(finalImg.output.download_url);
          s4.ugc_image.download = { status: dl.status, byte_length: dl.bytes.byteLength, content_type: dl.contentType, cache_control: dl.cacheControl, csp: dl.csp };
        } catch (err) {
          s4.ugc_image.download_error = summarizeError(err, secrets);
        }
      }
      console.log('[S4a] ugc-image -> status:', finalImg.status, 'verdict:', finalImg.verdict);
    } catch (err) {
      s4.ugc_image_error = summarizeError(err, secrets);
      console.error('[S4a] ugc-image failed:', s4.ugc_image_error.status, s4.ugc_image_error.code);
    }

    // 4b. svg-strict (active script vector)
    try {
      const svgUp = await client.uploadArtifact({
        filename: fixtures.svgWithScript.filename,
        contentType: fixtures.svgWithScript.contentType,
        bytes: fixtures.svgWithScript.bytes,
        sha256: fixtures.svgWithScript.sha256,
      });
      const svgRes = await client.submitSanitize({
        profile: 'svg-strict',
        input: svgUp.artifact,
        retention_policy: 'ephemeral_24h',
        wait_ms: 5000,
        options: { semantic_decision: 'optional', declared_maturity: 'everyone' },
        external_ref: { creator_id: 'hc_creator_01', project_id: `hc_proj_${runTag}`, deployment_stage: 'sandbox' },
      });
      const finalSvg = svgRes.status === 202 && svgRes.report.sanitize_id
        ? await client.waitForSanitize(svgRes.report.sanitize_id, { timeoutMs: 60_000 })
        : svgRes.report;
      s4.svg_strict = { http_status: svgRes.status, report: finalSvg };
      if (finalSvg?.output?.download_url) {
        try {
          const dl = await client.downloadSanitizedArtifact(finalSvg.output.download_url);
          const bodyText = new TextDecoder().decode(dl.bytes);
          s4.svg_strict.download = {
            status: dl.status,
            byte_length: dl.bytes.byteLength,
            content_type: dl.contentType,
            script_stripped: !/<script/i.test(bodyText) && !/\bonload\s*=/i.test(bodyText),
          };
        } catch (err) {
          s4.svg_strict.download_error = summarizeError(err, secrets);
        }
      }
      console.log('[S4b] svg-strict -> status:', finalSvg.status, 'verdict:', finalSvg.verdict);
    } catch (err) {
      s4.svg_strict_error = summarizeError(err, secrets);
      console.error('[S4b] svg-strict failed:', s4.svg_strict_error.status, s4.svg_strict_error.code);
    }

    // 4c. game-bundle + handoff to POST /v1/reviews
    try {
      const zipUp = await client.uploadArtifact({
        filename: fixtures.cdrGameZip.filename,
        contentType: fixtures.cdrGameZip.contentType,
        bytes: fixtures.cdrGameZip.bytes,
        sha256: fixtures.cdrGameZip.sha256,
      });
      const zipRes = await client.submitSanitize({
        profile: 'game-bundle',
        input: zipUp.artifact,
        retention_policy: 'ephemeral_24h',
        wait_ms: 5000,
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
      });
      const finalZip = zipRes.status === 202 && zipRes.report.sanitize_id
        ? await client.waitForSanitize(zipRes.report.sanitize_id, { timeoutMs: 90_000 })
        : zipRes.report;
      s4.game_bundle = { http_status: zipRes.status, report: finalZip };
      console.log('[S4c] game-bundle -> status:', finalZip.status, 'verdict:', finalZip.verdict);

      if (finalZip?.output?.download_url) {
        try {
          const dl = await client.downloadSanitizedArtifact(finalZip.output.download_url);
          s4.game_bundle.download = { status: dl.status, byte_length: dl.bytes.byteLength, content_type: dl.contentType, cache_control: dl.cacheControl, csp: dl.csp };
        } catch (err) {
          s4.game_bundle.download_error = summarizeError(err, secrets);
        }
      }

      const handoffArtifact = finalZip?.output?.review_handoff?.artifact;
      if (handoffArtifact) {
        try {
          const handoffReview = await client.submitReview(
            {
              game_id: `hc_game_${runTag}_s4_handoff`,
              version: '0.3.0',
              title: 'Comet Herder (CDR Sanitized Handoff)',
              artifact: handoffArtifact,
              retention_policy: 'standard_7d',
              evidence_retention_policy: 'problem_frames_7d',
              inference_boundary: 'cf_workers_ai_only',
              priority_tier: 'standard',
              callback_url: 'https://sandbox.hearthcade.com/api/webhooks/gamejury',
              metadata: {
                genre: 'arcade',
                mature_rating: 'everyone',
                violence_level: 'none',
                sexual_level: 'none',
                devices: ['desktop'],
                orientation: 'landscape',
                monetization_tier: 'free',
                listing: { short_description: 'CDR sanitized artifact handoff test.', languages: ['en'] },
              },
            },
            { aiMode: 'live_cached' },
          );
          s4.game_bundle_review_handoff = { submitted: handoffReview };
          console.log('[S4c] Handoff POST /v1/reviews -> review_id:', handoffReview.review_id);
          // Poll briefly or to completion
          try {
            s4.game_bundle_review_handoff.final = await client.waitForReview(handoffReview.review_id, {
              pollIntervalMs: 2500,
              timeoutMs: 90_000,
            });
          } catch (err) {
            s4.game_bundle_review_handoff.poll_error = summarizeError(err, secrets);
          }
        } catch (err) {
          s4.game_bundle_review_handoff_error = summarizeError(err, secrets);
        }
      } else {
        s4.game_bundle_review_handoff = { skipped: true, reason: 'No output.review_handoff.artifact in game-bundle sanitize response' };
      }

      // Test DELETE /v1/sanitize/{id} on ugc_image job (leave game_bundle intact if review uses it)
      const purgeTarget = s4.ugc_image?.report?.sanitize_id;
      if (purgeTarget) {
        try {
          s4.sanitize_purge = await client.purgeSanitize(purgeTarget);
        } catch (err) {
          s4.sanitize_purge_error = summarizeError(err, secrets);
        }
      }
    } catch (err) {
      s4.game_bundle_error = summarizeError(err, secrets);
      console.error('[S4c] game-bundle failed:', s4.game_bundle_error.status, s4.game_bundle_error.code);
    }
  } else {
    s4.skipped = true;
  }
  report.scenarios.scenario_4_cdr_sanitize = s4;

  // ============================================================================
  // NEGATIVE ERROR BRANCHES
  // ============================================================================
  console.log('\n=== Negative Error Branches ===');
  const neg = {};

  // N1: Missing Idempotency-Key on POST /v1/reviews -> expect 400 ERR_MISSING_IDEMPOTENCY_KEY
  if (client.hasApiKey() && s2Upload) {
    try {
      await client.submitReview(
        {
          game_id: `hc_neg_${runTag}`,
          version: '0.0.1',
          title: 'Missing Idempotency Key Test',
          artifact: s2Upload.artifact,
        },
        { idempotencyKey: null },
      );
      neg.missing_idempotency_key = { unexpected_success: true };
    } catch (err) {
      neg.missing_idempotency_key = summarizeError(err, secrets);
      console.log('[N1] Missing Idempotency-Key ->', neg.missing_idempotency_key.status, neg.missing_idempotency_key.code);
    }
  }

  // N2: SHA-256 mismatch on upload -> expect 400/422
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

  // N3: Oversized upload > 2 MiB -> expect 413 (or 400)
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

  // N4: Missing X-GameJury-Sandbox-Admin -> expect 401 ERR_SANDBOX_ADMIN_REQUIRED
  try {
    const noAdminClient = new GameJuryClient({
      baseUrl: cfg.baseUrl,
      cfAccessClientId: cfg.cfAccessClientId,
      cfAccessClientSecret: cfg.cfAccessClientSecret,
      maxRetries: 0,
      onTelemetry: (ev) => telemetry.push({ ...ev, note: 'negative_missing_sandbox_admin' }),
    });
    await noAdminClient.health();
    neg.missing_sandbox_admin = { unexpected_success: true };
  } catch (err) {
    neg.missing_sandbox_admin = summarizeError(err, secrets);
    console.log('[N4] Missing Sandbox Admin ->', neg.missing_sandbox_admin.status, neg.missing_sandbox_admin.code);
  }

  report.negative_branches = neg;

  // Final cost-meter snapshot
  try {
    report.final_cost_meter = await client.getSandboxCostMeter();
  } catch (err) {
    report.final_cost_meter_error = summarizeError(err, secrets);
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

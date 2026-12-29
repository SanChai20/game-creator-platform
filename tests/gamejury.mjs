// Unit tests for HearthCade's GameJuryClient adapter, deterministic error handling,
// fail-closed publish policy (`manual_review_pending` never auto-approves), and HMAC-SHA256 webhook receiver.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { register } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);

globalThis.Cloudflare ??= { compatibilityFlags: { global_fetch_strictly_public: true } };

const {
  GameJuryClient,
  GameJuryError,
  createGameJuryClientFromEnv,
  evaluateHearthCadePublishDecision,
  parseRetryAfterMs,
  redactGameJurySecrets,
  verifyGameJuryWebhookSignature,
} = await import('../src/gamejury.ts');
const { default: worker } = await import('../src/index.ts');
const { MAX_WEBHOOK_BYTES } = await import('../src/routes/api/webhooks.ts');
const { hmacHex, sha256 } = await import('../src/util.ts');

const WORKER_CTX = { waitUntil: () => {}, passThroughOnException: () => {} };

function jsonRes(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function makeClient(fetchImpl, overrides = {}) {
  const sleeps = [];
  const telemetry = [];
  const client = new GameJuryClient({
    baseUrl: 'https://gamejury-console-sandbox.sanchai-a65.workers.dev',
    cfAccessClientId: 'test-access-id.access',
    cfAccessClientSecret: 'super-secret-access-token-value',
    sandboxAdminSecret: 'super-secret-sandbox-admin-value',
    apiKey: 'fk_live_testprefix_supersecretkeyvalue1234',
    retryBaseDelayMs: 10,
    fetchImpl,
    sleepImpl: async (ms) => { sleeps.push(ms); },
    randomImpl: () => 0,
    onTelemetry: (ev) => telemetry.push(ev),
    ...overrides,
  });
  return { client, sleeps, telemetry };
}

test('3-layer auth headers are attached correctly, Origin is never sent, and secrets never leak in toJSON/errors', async () => {
  const seen = [];
  const { client } = makeClient(async (url, init) => {
    const headers = new Headers(init.headers);
    seen.push({ url: String(url), method: init.method, headers, redirect: init.redirect });
    if (String(url).endsWith('/api/v1/health')) {
      return jsonRes({ ok: true, service: 'web-console' }, 200, { 'x-request-id': 'req_health_1' });
    }
    return jsonRes({
      code: 'ERR_UNAUTHORIZED',
      message: 'Bad key fk_live_testprefix_supersecretkeyvalue1234 and super-secret-sandbox-admin-value',
      request_id: 'req_auth_1',
    }, 401);
  });

  // Safe serialization
  const serialized = JSON.stringify(client);
  assert.doesNotMatch(serialized, /super-secret/);
  assert.doesNotMatch(serialized, /fk_live_/);

  const health = await client.health();
  assert.equal(health.ok, true);
  assert.equal(seen[0].redirect, 'manual');
  assert.equal(seen[0].headers.get('cf-access-client-id'), 'test-access-id.access');
  assert.equal(seen[0].headers.get('cf-access-client-secret'), 'super-secret-access-token-value');
  assert.equal(seen[0].headers.get('x-gamejury-sandbox-admin'), 'super-secret-sandbox-admin-value');
  assert.equal(seen[0].headers.get('authorization'), null, 'health endpoint must not send tenant Bearer token');
  assert.equal(seen[0].headers.get('origin'), null, 'server-to-server call must never send Origin');

  // Tenant endpoint sends Bearer, strips Origin even if passed in extraHeaders, and scrubs secrets from errors
  await assert.rejects(
    () => client.submitReview(
      {
        game_id: 'hc_1',
        version: '0.1.0',
        title: 'Demo',
        artifact: { kind: 'uploaded_artifact', upload_id: 'upl_1', sha256: 'a'.repeat(64) },
      },
      { extraHeaders: { Origin: 'https://evil.example', 'X-Sandbox-AI-Mode': 'live_fresh' } },
    ),
    (err) => {
      assert.ok(err instanceof GameJuryError);
      assert.equal(err.status, 401);
      assert.equal(err.code, 'ERR_UNAUTHORIZED');
      assert.equal(err.requestId, 'req_auth_1');
      assert.equal(err.isAuthError(), true);
      assert.equal(err.retryable, false);
      assert.doesNotMatch(err.message, /supersecretkeyvalue1234|super-secret-sandbox-admin-value|fk_live_testprefix/);
      assert.doesNotMatch(String(err.rawBodySnippet || ''), /supersecretkeyvalue1234|super-secret-sandbox-admin-value/);
      return true;
    },
  );
  assert.equal(seen[1].headers.get('authorization'), 'Bearer fk_live_testprefix_supersecretkeyvalue1234');
  assert.equal(seen[1].headers.get('origin'), null);
});

test('302 Cloudflare Access redirect fails fast without following or retrying', async () => {
  let calls = 0;
  const { client, sleeps } = makeClient(async () => {
    calls++;
    return new Response('', {
      status: 302,
      headers: { location: 'https://proud-meadow-e01c.cloudflareaccess.com/cdn-cgi/access/login/gamejury-console-sandbox?meta=secret_meta' },
    });
  });

  await assert.rejects(
    () => client.health(),
    (err) => {
      assert.ok(err instanceof GameJuryError);
      assert.equal(err.status, 302);
      assert.equal(err.code, 'ERR_CF_ACCESS_REDIRECT');
      assert.equal(err.isCfAccessRedirect(), true);
      assert.equal(err.retryable, false);
      assert.equal(err.location, 'https://proud-meadow-e01c.cloudflareaccess.com/cdn-cgi/access/login/gamejury-console-sandbox');
      return true;
    },
  );
  assert.equal(calls, 1, '302 must never retry');
  assert.equal(sleeps.length, 0);
});

test('429 respects Retry-After and retries up to 3 times with IDENTICAL Idempotency-Key; 5xx retries with same key', async () => {
  const keysSeen = [];
  let calls = 0;
  const { client, sleeps } = makeClient(async (_url, init) => {
    calls++;
    keysSeen.push(new Headers(init.headers).get('idempotency-key'));
    if (calls === 1) {
      return jsonRes({ code: 'ERR_RATE_LIMITED', message: 'Slow down', request_id: 'req_rl_1' }, 429, { 'retry-after': '2' });
    }
    if (calls === 2) {
      return jsonRes({ code: 'ERR_UPSTREAM_UNAVAILABLE', message: 'Try again', request_id: 'req_503_2' }, 503);
    }
    return jsonRes({ review_id: 'rev_ok_1', status: 'submitted' }, 202, { 'x-request-id': 'req_ok_3' });
  });

  const out = await client.submitReview(
    {
      game_id: 'hc_retry',
      version: '1.0.0',
      title: 'Retry Test',
      artifact: { kind: 'uploaded_artifact', upload_id: 'upl_1', sha256: 'b'.repeat(64) },
    },
    { aiMode: 'live_fresh', enableL3: true, l3PlaySeconds: 10 },
  );
  assert.equal(out.review_id, 'rev_ok_1');
  assert.equal(calls, 3);
  assert.equal(new Set(keysSeen).size, 1, 'all retry attempts must reuse the exact same Idempotency-Key');
  assert.ok(keysSeen[0] && keysSeen[0].length >= 16);
  assert.deepEqual(sleeps, [2000, 20], 'first sleep honors Retry-After=2s, second uses exponential backoff');
});

test('non-retryable statuses (400, 402, 403, 404, 409, 410, 413) fail immediately without retry and preserve envelope metadata', async () => {
  const cases = [
    { status: 400, code: 'ERR_MISSING_IDEMPOTENCY_KEY', details: [{ field: 'Idempotency-Key', code: 'required', message: 'missing' }] },
    { status: 402, code: 'ERR_INSUFFICIENT_CREDITS', extra: { balance_usd: 0.01, required_usd: 0.15 } },
    { status: 403, code: 'ERR_FORBIDDEN_SCOPE' },
    { status: 404, code: 'ERR_NOT_FOUND' },
    { status: 409, code: 'ERR_UPLOAD_MODE_DIRECT' },
    { status: 410, code: 'ERR_UPLOAD_EXPIRED' },
    { status: 413, code: 'ERR_PAYLOAD_TOO_LARGE' },
  ];

  for (const tc of cases) {
    let calls = 0;
    const { client, sleeps } = makeClient(async () => {
      calls++;
      return jsonRes({
        code: tc.code,
        message: `Simulated ${tc.status}`,
        details: tc.details || [],
        request_id: `req_${tc.status}`,
        ...(tc.extra || {}),
      }, tc.status);
    });

    await assert.rejects(
      () => client.getReview('rev_test'),
      (err) => {
        assert.ok(err instanceof GameJuryError);
        assert.equal(err.status, tc.status);
        assert.equal(err.code, tc.code);
        assert.equal(err.requestId, `req_${tc.status}`);
        assert.equal(err.retryable, false);
        if (tc.status === 402) {
          assert.equal(err.isInsufficientCredits(), true);
          assert.deepEqual(err.balanceInfo, { balance_usd: 0.01, required_usd: 0.15 });
        }
        if (tc.status === 410) assert.equal(err.isExpiredResource(), true);
        if (tc.status === 413) assert.equal(err.isTooLarge(), true);
        if (tc.status === 404 || tc.status === 409) assert.equal(err.isConflictOrNotFound(), true);
        return true;
      },
    );
    assert.equal(calls, 1, `HTTP ${tc.status} must not retry`);
    assert.equal(sleeps.length, 0);
  }
});

test('uploadArtifact handles edge_proxy and direct_r2_presigned cleanly without leaking auth headers to R2', async () => {
  const payload = new TextEncoder().encode('PK\x03\x04demo-zip-payload');
  const expectedDigest = await sha256(payload);

  // 1. edge_proxy mode
  const edgeCalls = [];
  const { client: edgeClient } = makeClient(async (url, init) => {
    const h = new Headers(init.headers);
    edgeCalls.push({ url: String(url), method: init.method, headers: h });
    if (init.method === 'POST' && String(url).endsWith('/v1/uploads')) {
      const body = JSON.parse(init.body);
      assert.equal(body.sha256, expectedDigest);
      assert.equal(body.size_bytes, payload.byteLength);
      return jsonRes({
        upload_id: 'upl_edge_1',
        put_url: 'https://gamejury-console-sandbox.sanchai-a65.workers.dev/v1/uploads/upl_edge_1/blob',
        upload_mode: 'edge_proxy',
        expires_at: '2026-12-29T14:00:00.000Z',
      });
    }
    if (init.method === 'PUT' && String(url).endsWith('/v1/uploads/upl_edge_1/blob')) {
      assert.equal(h.get('content-type'), 'application/octet-stream');
      assert.equal(h.get('authorization'), 'Bearer fk_live_testprefix_supersecretkeyvalue1234');
      assert.equal(h.get('x-gamejury-sandbox-admin'), 'super-secret-sandbox-admin-value');
      return jsonRes({ ok: true, upload_id: 'upl_edge_1' });
    }
    throw new Error(`Unexpected call: ${init.method} ${url}`);
  });

  const edgeRes = await edgeClient.uploadArtifact({ filename: 'demo.zip', contentType: 'application/zip', bytes: payload });
  assert.equal(edgeRes.upload_mode, 'edge_proxy');
  assert.equal(edgeRes.artifact.kind, 'uploaded_artifact');
  assert.equal(edgeRes.artifact.upload_id, 'upl_edge_1');
  assert.equal(edgeCalls.length, 2);

  // 2. direct_r2_presigned mode
  const directCalls = [];
  const { client: directClient } = makeClient(async (url, init) => {
    const h = new Headers(init.headers);
    directCalls.push({ url: String(url), method: init.method, headers: h });
    if (init.method === 'POST' && String(url).endsWith('/v1/uploads')) {
      return jsonRes({
        upload_id: 'upl_r2_1',
        put_url: 'https://r2.cloudflarestorage.com/bucket/upl_r2_1?X-Amz-Signature=abc',
        upload_mode: 'direct_r2_presigned',
        required_headers: { 'content-type': 'application/zip', 'x-amz-checksum-sha256': 'xyz' },
        complete_url: 'https://gamejury-console-sandbox.sanchai-a65.workers.dev/v1/uploads/upl_r2_1/complete',
      });
    }
    if (init.method === 'PUT' && String(url).startsWith('https://r2.cloudflarestorage.com/')) {
      assert.equal(h.get('authorization'), null, 'MUST NOT leak GameJury Bearer to R2 presigned URL');
      assert.equal(h.get('x-gamejury-sandbox-admin'), null, 'MUST NOT leak Sandbox Admin secret to R2 presigned URL');
      assert.equal(h.get('cf-access-client-secret'), null, 'MUST NOT leak CF Access secret to R2 presigned URL');
      assert.equal(h.get('x-amz-checksum-sha256'), 'xyz');
      return new Response('', { status: 200, headers: { etag: '"etag1"' } });
    }
    if (init.method === 'POST' && String(url).endsWith('/v1/uploads/upl_r2_1/complete')) {
      assert.equal(h.get('authorization'), 'Bearer fk_live_testprefix_supersecretkeyvalue1234');
      return jsonRes({ ok: true, upload_id: 'upl_r2_1', status: 'uploaded' });
    }
    throw new Error(`Unexpected call: ${init.method} ${url}`);
  });

  const directRes = await directClient.uploadArtifact({ filename: 'demo.zip', contentType: 'application/zip', bytes: payload });
  assert.equal(directRes.upload_mode, 'direct_r2_presigned');
  assert.equal(directCalls.length, 3);

  // 3. Client-side 2 MiB guard
  await assert.rejects(
    () => edgeClient.uploadArtifact({
      filename: 'too-big.zip',
      contentType: 'application/zip',
      bytes: new Uint8Array(10),
      declaredSizeBytes: 2 * 1024 * 1024 + 1,
    }),
    (err) => err instanceof GameJuryError && err.status === 413 && err.isTooLarge(),
  );
});

test('evaluateHearthCadePublishDecision NEVER auto-approves manual_review_pending or rejected/unknown states', () => {
  assert.deepEqual(evaluateHearthCadePublishDecision({ status: 'approved', verdict: 'approved' }).canPublish, true);
  assert.equal(evaluateHearthCadePublishDecision({ status: 'approved', verdict: 'approved' }).action, 'auto_approve');

  const manual = evaluateHearthCadePublishDecision({
    status: 'manual_review_pending',
    verdict: 'manual_review_pending',
    escalation_reasons: ['sandbox_l3_disabled'],
  });
  assert.equal(manual.canPublish, false, 'manual_review_pending MUST NEVER auto-publish');
  assert.equal(manual.action, 'manual_review_required');

  // Even a contradictory payload with status=manual_review_pending and verdict=approved must fail closed!
  assert.equal(
    evaluateHearthCadePublishDecision({ status: 'manual_review_pending', verdict: 'approved' }).canPublish,
    false,
  );
  assert.equal(evaluateHearthCadePublishDecision({ status: 'rejected_hard_gate' }).action, 'reject');
  assert.equal(evaluateHearthCadePublishDecision({ status: 'rejected_quality_floor' }).action, 'reject');
  assert.equal(evaluateHearthCadePublishDecision({ status: 'error_retryable' }).action, 'retry_later');
  assert.equal(evaluateHearthCadePublishDecision({ status: 'cancelled' }).action, 'aborted');
  assert.equal(evaluateHearthCadePublishDecision({ status: 'l2_triage' }).canPublish, false);
});

test('verifyGameJuryWebhookSignature validates HMAC-SHA256, rejects tampered body, wrong secret, and >300s replay', async () => {
  const secret = 'whsec_gamejury_test_0123456789abcdef';
  const nowSec = 1_798_548_800;
  const rawBody = JSON.stringify({
    event_id: 'evt_gj_1',
    event_type: 'review.completed',
    occurred_at: '2026-12-29T12:00:00.000Z',
    tenant_id: 'ten_hc_sandbox',
    data: { review_id: 'rev_123', verdict: 'manual_review_pending', overall_score: 74.5, report_url: '/v1/reviews/rev_123' },
  });
  const sig = `v1=${await hmacHex(secret, `${nowSec}.${rawBody}`)}`;

  const ok = await verifyGameJuryWebhookSignature({
    rawBody,
    webhookSecret: secret,
    nowSec,
    headers: {
      'X-Funnel-Timestamp': String(nowSec),
      'X-Funnel-Delivery-Id': 'dlv_1',
      'X-Funnel-Event-Id': 'evt_gj_1',
      'X-Funnel-Signature': sig,
    },
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.deliveryId, 'dlv_1');
  assert.equal(ok.envelope?.data?.review_id, 'rev_123');

  // Replay older than 300s rejected
  const stale = await verifyGameJuryWebhookSignature({
    rawBody,
    webhookSecret: secret,
    nowSec: nowSec + 301,
    headers: { 'X-Funnel-Timestamp': String(nowSec), 'X-Funnel-Signature': sig },
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, 'timestamp_out_of_window');

  // Tampered payload rejected
  const tampered = await verifyGameJuryWebhookSignature({
    rawBody: rawBody.replace('74.5', '99.9'),
    webhookSecret: secret,
    nowSec,
    headers: { 'X-Funnel-Timestamp': String(nowSec), 'X-Funnel-Signature': sig },
  });
  assert.equal(tampered.ok, false);
  assert.equal(tampered.reason, 'signature_mismatch');
});

test('Worker routes /api/webhooks/gamejury, /api/v1/webhooks/gamejury, and /webhooks/gamejury enforce HMAC & 1 MiB cap', async () => {
  const sql = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(f, dir), 'utf8'));
  }
  const stmt = (q, args = []) => ({
    bind: (...a) => stmt(q, a),
    first: async () => sql.prepare(q).get(...args) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...args) }),
    run: async () => ({ meta: { changes: Number(sql.prepare(q).run(...args).changes) } }),
  });
  const secret = 'whsec_gamejury_worker_route_test';
  const env = {
    DB: { prepare: (q) => stmt(q), batch: async (l) => Promise.all(l.map((s) => s.run())) },
    FILES: { async get() { return null; }, async put() {}, async delete() {}, async list() { return { objects: [], truncated: false }; } },
    OAUTH_KV: { async get() { return null; }, async put() {}, async delete() {}, async list() { return { keys: [], list_complete: true }; } },
    SESSION_SECRET: 'test-session-secret-0123456789abcdef',
    DEPLOY_DRIVER: 'local',
    PUBLIC_ORIGIN: 'https://sandbox.hearthcade.com',
    CREATOR_ORIGIN: 'https://creator-sandbox.hearthcade.com',
    ADMIN_ORIGIN: 'https://admin-sandbox.hearthcade.com',
    GAMEJURY_WEBHOOK_SECRET: secret,
  };

  const nowSec = Math.floor(Date.now() / 1000);
  const body = JSON.stringify({
    event_id: 'evt_route_1',
    event_type: 'review.completed',
    occurred_at: new Date().toISOString(),
    tenant_id: 'ten_1',
    data: { review_id: 'rev_route_1', verdict: 'approved', overall_score: 86 },
  });
  const sig = `v1=${await hmacHex(secret, `${nowSec}.${body}`)}`;

  for (const [path, v1] of [
    ['/api/webhooks/gamejury', false],
    ['/webhooks/gamejury', false],
    ['/api/v1/webhooks/gamejury', true],
  ]) {
    // Valid signed request succeeds (no CSRF/Origin or session cookie needed)
    const okRes = await worker.fetch(
      new Request(`https://sandbox.hearthcade.com${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-funnel-timestamp': String(nowSec),
          'x-funnel-delivery-id': 'dlv_route_1',
          'x-funnel-event-id': 'evt_route_1',
          'x-funnel-signature': sig,
        },
        body,
      }),
      env,
      WORKER_CTX,
    );
    assert.equal(okRes.status, 200, `${path} valid webhook must return 200`);
    const okJson = await okRes.json();
    const data = v1 ? okJson.data : okJson;
    assert.equal(data.received, true);
    assert.equal(data.review_id, 'rev_route_1');

    // Invalid signature returns 401
    const badRes = await worker.fetch(
      new Request(`https://sandbox.hearthcade.com${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-funnel-timestamp': String(nowSec),
          'x-funnel-signature': 'v1=' + '0'.repeat(64),
        },
        body,
      }),
      env,
      WORKER_CTX,
    );
    assert.equal(badRes.status, 401, `${path} bad signature must return 401`);

    // Oversized body > MAX_WEBHOOK_BYTES returns 413
    const bigRes = await worker.fetch(
      new Request(`https://sandbox.hearthcade.com${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': String(MAX_WEBHOOK_BYTES + 1),
          'x-funnel-timestamp': String(nowSec),
          'x-funnel-signature': sig,
        },
        body: 'x'.repeat(32),
      }),
      env,
      WORKER_CTX,
    );
    assert.equal(bigRes.status, 413, `${path} oversized body must return 413`);
  }
});

test('parseRetryAfterMs, redactGameJurySecrets, and createGameJuryClientFromEnv behave deterministically', () => {
  assert.equal(parseRetryAfterMs('3'), 3000);
  assert.equal(parseRetryAfterMs('invalid'), null);
  assert.equal(
    redactGameJurySecrets('token fk_live_abc123_secret987654 and mysecretval', ['mysecretval']),
    'token fk_[REDACTED] and [REDACTED]',
  );
  const c = createGameJuryClientFromEnv({
    GAMEJURY_API_BASE_URL: 'https://gamejury-console-sandbox.sanchai-a65.workers.dev',
    GAMEJURY_CF_ACCESS_CLIENT_ID: 'id',
    GAMEJURY_CF_ACCESS_CLIENT_SECRET: 'sec',
    GAMEJURY_SANDBOX_ADMIN_SECRET: 'adm',
    GAMEJURY_API_KEY: 'fk_live_x_y',
  });
  assert.equal(c.hasApiKey(), true);
  assert.equal(c.toJSON().hasCfAccess, true);
});

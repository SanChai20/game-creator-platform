// A060 #11: Capped webhook body reading (readCapped) across all 12 mounted webhook paths.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { register } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { createSign, generateKeyPairSync } from 'node:crypto';

const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);

globalThis.Cloudflare ??= { compatibilityFlags: { global_fetch_strictly_public: true } };

const { default: worker } = await import('../src/index.ts');
const { MAX_WEBHOOK_BYTES } = await import('../src/routes/api/webhooks.ts');
const { hmacHex } = await import('../src/util.ts');
const { webhookSignature } = await import('../src/taxbandits.ts');

const WORKER_CTX = { waitUntil: () => {}, passThroughOnException: () => {} };

function d1() {
  const sql = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(f, dir), 'utf8'));
  }
  const stmt = (q, args = []) => ({
    bind: (...a) => stmt(q, a),
    first: async () => sql.prepare(q).get(...args) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...args) }),
    run: async () => {
      const r = sql.prepare(q).run(...args);
      return { meta: { changes: Number(r.changes) } };
    },
  });
  return {
    prepare: (q) => stmt(q),
    batch: async (list) => {
      const out = [];
      for (const s of list) out.push(await s.run());
      return out;
    },
    sql,
  };
}

const { publicKey: wisePublicPem, privateKey: wisePrivateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

function makeEnv(extra = {}) {
  const kv = new Map();
  return {
    DB: d1(),
    FILES: { async get() { return null; }, async put() {}, async delete() {}, async list() { return { objects: [], truncated: false }; } },
    OAUTH_KV: {
      async get(k) { return kv.get(k) ?? null; },
      async put(k, v) { kv.set(k, v); },
      async delete(k) { kv.delete(k); },
      async list() { return { keys: [...kv.keys()].map((name) => ({ name })), list_complete: true }; },
    },
    SESSION_SECRET: 'test-session-secret-0123456789abcdef',
    DEPLOY_DRIVER: 'local',
    PUBLIC_ORIGIN: 'https://hearthcade.test',
    CREATOR_ORIGIN: 'https://creator.hearthcade.test',
    ADMIN_ORIGIN: 'https://admin.hearthcade.test',
    STRIPE_SECRET_KEY: 'sk_test_0123456789',
    STRIPE_WEBHOOK_SECRET: 'whsec_test_secret',
    WISE_WEBHOOK_PUBLIC_KEY: wisePublicPem,
    DIDIT_WEBHOOK_SECRET: 'didit_test_secret',
    TAXBANDITS_CLIENT_ID: 'tb_client_id',
    TAXBANDITS_CLIENT_SECRET: 'tb_client_secret',
    TAXBANDITS_USER_TOKEN: 'tb_user_token',
    ...extra,
  };
}

const ALL_PATHS = [
  { provider: 'stripe', path: '/webhooks/stripe', v1: false, badSigStatus: 400 },
  { provider: 'wise', path: '/webhooks/wise', v1: false, badSigStatus: 400 },
  { provider: 'didit', path: '/webhooks/didit', v1: false, badSigStatus: 400 },
  { provider: 'taxbandits', path: '/webhooks/taxbandits', v1: false, badSigStatus: 401 },
  { provider: 'stripe', path: '/api/stripe/webhook', v1: false, badSigStatus: 400 },
  { provider: 'wise', path: '/api/wise/webhook', v1: false, badSigStatus: 400 },
  { provider: 'didit', path: '/api/didit/webhook', v1: false, badSigStatus: 400 },
  { provider: 'taxbandits', path: '/api/taxbandits/webhook', v1: false, badSigStatus: 401 },
  { provider: 'stripe', path: '/api/v1/stripe/webhook', v1: true, badSigStatus: 400 },
  { provider: 'wise', path: '/api/v1/wise/webhook', v1: true, badSigStatus: 400 },
  { provider: 'didit', path: '/api/v1/didit/webhook', v1: true, badSigStatus: 400 },
  { provider: 'taxbandits', path: '/api/v1/taxbandits/webhook', v1: true, badSigStatus: 401 },
];

function chunkedRequest(path, sizes, headers = {}) {
  let i = 0;
  let pulled = 0;
  const body = new ReadableStream({
    pull(ctl) {
      if (i >= sizes.length) return ctl.close();
      pulled += sizes[i];
      ctl.enqueue(new Uint8Array(sizes[i++]).fill(0x78));
    },
  });
  return {
    req: new Request(`https://hearthcade.test${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body,
      duplex: 'half',
    }),
    pulled: () => pulled,
  };
}

async function assertTooLargeResponse(res, v1, path) {
  assert.equal(res.status, 413, `Expected 413 on ${path}, got ${res.status}`);
  const json = await res.json();
  if (v1) {
    assert.equal(json.ok, false, `${path} v1 envelope ok:false`);
    assert.equal(json.error?.code, 'too_large', `${path} v1 error.code`);
    assert.equal(json.error?.message, 'Webhook payload too large.', `${path} v1 error.message`);
    assert.ok(typeof json.error?.requestId === 'string' && json.error.requestId.length > 0, `${path} v1 requestId`);
  } else {
    assert.equal('ok' in json, false, `${path} must not wrap in v1 envelope`);
    assert.equal(json.code, 'too_large', `${path} code`);
    assert.equal(json.error, 'Webhook payload too large.', `${path} error`);
  }
}

test('webhooks.ts uses readCapped(c.req.raw, MAX_WEBHOOK_BYTES) and never calls c.req.text() or arrayBuffer()', () => {
  assert.equal(MAX_WEBHOOK_BYTES, 1024 * 1024);
  const src = readFileSync(new URL('../src/routes/api/webhooks.ts', import.meta.url), 'utf8');
  assert.match(src, /export const MAX_WEBHOOK_BYTES\s*=\s*1024\s*\*\s*1024\s*;/);
  assert.match(src, /readCapped\(c\.req\.raw,\s*MAX_WEBHOOK_BYTES\)/);
  assert.doesNotMatch(src, /c\.req\.text\s*\(/, 'no handler may call c.req.text()');
  assert.doesNotMatch(src, /arrayBuffer\s*\(/, 'no handler may call arrayBuffer()');
});

test('config availability guards (Didit 503, TaxBandits 404) execute before reading oversized bodies', async () => {
  const env = makeEnv({
    DIDIT_WEBHOOK_SECRET: '',
    TAXBANDITS_CLIENT_ID: '',
    TAXBANDITS_CLIENT_SECRET: '',
    TAXBANDITS_USER_TOKEN: '',
  });
  for (const [path, wantStatus, v1] of [
    ['/webhooks/didit', 503, false],
    ['/api/didit/webhook', 503, false],
    ['/api/v1/didit/webhook', 503, true],
    ['/webhooks/taxbandits', 404, false],
    ['/api/taxbandits/webhook', 404, false],
    ['/api/v1/taxbandits/webhook', 404, true],
  ]) {
    const { req, pulled } = chunkedRequest(path, [1000, 1000], { 'content-length': String(MAX_WEBHOOK_BYTES + 500_000) });
    const res = await worker.fetch(req, env, WORKER_CTX);
    assert.equal(res.status, wantStatus, `${path} should keep config guard status ${wantStatus}`);
    assert.equal(pulled() <= 1000, true, `${path} should not drain oversized stream when unconfigured`);
    const json = await res.json();
    if (v1) assert.equal(json.ok, false);
  }
});

test('all 12 webhook paths reject declared Content-Length > MAX_WEBHOOK_BYTES with 413 before signature verification', async () => {
  const env = makeEnv();
  for (const { path, v1 } of ALL_PATHS) {
    // Missing/invalid signatures and non-JSON chunks: 413 must still win before verify/parse.
    const { req, pulled } = chunkedRequest(path, [4096, 4096, 4096], {
      'content-length': String(MAX_WEBHOOK_BYTES + 1),
      'stripe-signature': 't=1,v1=bad',
      'x-signature-sha256': 'not-base64',
      'x-signature': 'bad',
      'x-timestamp': '1',
      signature: 'bad',
      timestamp: '1',
    });
    const res = await worker.fetch(req, env, WORKER_CTX);
    await assertTooLargeResponse(res, v1, path);
    assert.ok(pulled() <= 4096, `${path} refused declared oversized body before draining (pulled=${pulled()})`);
  }
});

test('all 12 webhook paths reject chunked streams > MAX_WEBHOOK_BYTES without Content-Length with 413 before signature verification', async () => {
  const env = makeEnv();
  for (const { path, v1 } of ALL_PATHS) {
    // 1000 x 64 KiB = 64 MiB stream with NO Content-Length header and invalid signatures.
    const { req, pulled } = chunkedRequest(path, Array(1000).fill(64 * 1024), {
      'stripe-signature': 't=1,v1=bad',
      'x-signature-sha256': 'bad',
      'x-signature': 'bad',
      'x-timestamp': '1',
      signature: 'bad',
      timestamp: '1',
    });
    assert.equal(req.headers.has('content-length'), false);
    const res = await worker.fetch(req, env, WORKER_CTX);
    await assertTooLargeResponse(res, v1, path);
    assert.ok(pulled() < 1.2 * MAX_WEBHOOK_BYTES, `${path} stopped reading early at ${pulled()} bytes, not 64 MiB`);
  }
});

test('payloads <= MAX_WEBHOOK_BYTES (including exact MAX_WEBHOOK_BYTES) proceed to signature verification', async () => {
  const env = makeEnv();
  const exactBody = ' '.repeat(MAX_WEBHOOK_BYTES - 2) + '{}';
  assert.equal(Buffer.byteLength(exactBody), MAX_WEBHOOK_BYTES);

  for (const { path, v1, badSigStatus } of ALL_PATHS) {
    const res = await worker.fetch(
      new Request(`https://hearthcade.test${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: exactBody,
      }),
      env,
      WORKER_CTX,
    );
    assert.equal(res.status, badSigStatus, `${path} at exact MAX_WEBHOOK_BYTES must reach signature check (${badSigStatus})`);
    const json = await res.json();
    if (v1) {
      assert.equal(json.ok, false);
      assert.notEqual(json.error?.code, 'too_large');
    } else {
      assert.notEqual(json.code, 'too_large');
    }
  }
});

test('valid signed webhooks <= MAX_WEBHOOK_BYTES still succeed (200) across all 4 providers', async () => {
  const env = makeEnv();
  const nowSec = Math.floor(Date.now() / 1000);

  // 1. Stripe (valid signature; livemode: true vs sk_test -> { received: true, ignored: 'mode' })
  const stripeBody = JSON.stringify({ id: 'evt_cap_1', type: 'checkout.session.completed', livemode: true, data: { object: {} } });
  const stripeSig = `t=${nowSec},v1=${await hmacHex(env.STRIPE_WEBHOOK_SECRET, `${nowSec}.${stripeBody}`)}`;
  for (const [path, v1] of [['/webhooks/stripe', false], ['/api/stripe/webhook', false], ['/api/v1/stripe/webhook', true]]) {
    const res = await worker.fetch(
      new Request(`https://hearthcade.test${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'stripe-signature': stripeSig },
        body: stripeBody,
      }),
      env,
      WORKER_CTX,
    );
    assert.equal(res.status, 200, `${path} valid stripe sig`);
    const j = await res.json();
    assert.deepEqual(v1 ? j.data : j, { received: true, ignored: 'mode' });
  }

  // 2. Wise (valid RSA-SHA256 signature with x-test-notification: true)
  const wiseBody = JSON.stringify({ event_type: 'transfers#state-change', data: { resource: { id: 123 } } });
  const signer = createSign('RSA-SHA256');
  signer.update(wiseBody);
  const wiseSig = signer.sign(wisePrivateKey, 'base64');
  for (const [path, v1] of [['/webhooks/wise', false], ['/api/wise/webhook', false], ['/api/v1/wise/webhook', true]]) {
    const res = await worker.fetch(
      new Request(`https://hearthcade.test${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-signature-sha256': wiseSig, 'x-test-notification': 'true' },
        body: wiseBody,
      }),
      env,
      WORKER_CTX,
    );
    assert.equal(res.status, 200, `${path} valid wise sig`);
    const j = await res.json();
    assert.deepEqual(v1 ? j.data : j, { received: true, ignored: 'test' });
  }

  // 3. Didit (valid HMAC-SHA256 signature & recent timestamp)
  const diditBody = JSON.stringify({ session_id: 'not-a-uuid' });
  const diditSig = await hmacHex(env.DIDIT_WEBHOOK_SECRET, diditBody);
  for (const [path, v1] of [['/webhooks/didit', false], ['/api/didit/webhook', false], ['/api/v1/didit/webhook', true]]) {
    const res = await worker.fetch(
      new Request(`https://hearthcade.test${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-signature': diditSig, 'x-timestamp': String(nowSec) },
        body: diditBody,
      }),
      env,
      WORKER_CTX,
    );
    assert.equal(res.status, 200, `${path} valid didit sig`);
    const j = await res.json();
    assert.deepEqual(v1 ? j.data : j, { received: true, ignored: 'session' });
  }

  // 4. TaxBandits (valid HMAC-SHA256 timestamp signature)
  const tbBody = JSON.stringify({ EventType: 'TEST' });
  const tbTs = String(nowSec);
  const tbSig = await webhookSignature(env, tbTs);
  for (const [path, v1] of [['/webhooks/taxbandits', false], ['/api/taxbandits/webhook', false], ['/api/v1/taxbandits/webhook', true]]) {
    const res = await worker.fetch(
      new Request(`https://hearthcade.test${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', signature: tbSig, timestamp: tbTs },
        body: tbBody,
      }),
      env,
      WORKER_CTX,
    );
    assert.equal(res.status, 200, `${path} valid taxbandits sig`);
    const j = await res.json();
    const payload = v1 ? j.data : j;
    assert.equal(payload.received, true);
    assert.ok(payload.id > 0);
  }
});

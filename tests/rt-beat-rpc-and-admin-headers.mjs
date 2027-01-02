// Regression tests for live production errors observed 2026-12-30/31:
// 1. POST /api/rt/beat with play_clock_do=true: verifyPlayToken returns Object.create(null) (I.own), which causes
//    Cloudflare Workers RPC to throw DataCloneError unless converted to a plain Object before calling PLAY_CLOCK.beat().
// 2. admin.hearthcade.com security-header middleware & /api/rt/* CORS middleware: must clone immutable Response headers
//    (such as env.ASSETS.fetch() or Response.redirect() in workerd) instead of throwing TypeError.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { d1, load } from './audit-harness.mjs';

const { default: worker } = await load('src/index.ts');
const { playKey } = await load('src/deploy.ts');
const { signPlayToken, verifyPlayToken } = await load('src/runtime/game-worker.js');

const CTX = { waitUntil(p) { Promise.resolve(p).catch(() => {}); }, passThroughOnException() {} };

/** Simulates workerd's RPC serializer, which rejects null-prototype objects with DataCloneError. */
function assertWorkerdRpcSerializable(val, path = 'root') {
  if (val === null || typeof val !== 'object') return;
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i++) assertWorkerdRpcSerializable(val[i], `${path}[${i}]`);
    return;
  }
  const proto = Object.getPrototypeOf(val);
  if (proto !== Object.prototype) {
    const err = new Error(`Could not serialize object of type "Object" at ${path}. This type does not support serialization.`);
    err.name = 'DataCloneError';
    throw err;
  }
  for (const [k, v] of Object.entries(val)) {
    assertWorkerdRpcSerializable(v, `${path}.${k}`);
  }
}

/** Creates a Response whose headers.set throws TypeError('Can\'t modify immutable headers.') like workerd ASSETS.fetch(). */
function immutableResponse(body, init) {
  const res = new Response(body, init);
  const realHeaders = res.headers;
  const proxy = new Proxy(realHeaders, {
    get(target, prop) {
      if (prop === 'set' || prop === 'append' || prop === 'delete') {
        return () => { throw new TypeError("Can't modify immutable headers."); };
      }
      const v = Reflect.get(target, prop, target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  Object.defineProperty(res, 'headers', { value: proxy, configurable: true });
  return res;
}

test('POST /api/rt/beat with play_clock_do=true passes plain RPC-serializable objects to PLAY_CLOCK DO', async () => {
  const DB = d1();
  const t = Date.now();
  DB.sql.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('play_clock_do', 'true', ?)").run(t);
  DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_p1', 'p1@x.test', 'P1', '', 'user', 'active', ?)").run(t);
  DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, live_version, created_at, updated_at) VALUES ('g1234567', 'u_p1', 'g1', 'G1', 'live', 1, ?, ?)").run(t, t);

  let capturedPayload = null;
  const env = {
    DB,
    SESSION_SECRET: 'test-session-secret-0123456789abcdef',
    DEPLOY_DRIVER: 'shared',
    PUBLIC_ORIGIN: 'https://hearthcade.com',
    CREATOR_ORIGIN: 'https://creator.hearthcade.com',
    ADMIN_ORIGIN: 'https://admin.hearthcade.com',
    PLAY_CLOCK: {
      idFromName: (name) => name,
      get: () => ({
        beat: async (payload) => {
          assertWorkerdRpcSerializable(payload);
          capturedPayload = payload;
          return { ok: true, seconds: 42 };
        },
      }),
    },
    ASSETS: { fetch: async () => new Response('ok', { status: 200 }) },
    OAUTH_KV: { get: async () => null, put: async () => {}, delete: async () => {}, list: async () => ({ keys: [], list_complete: true }) },
  };

  const key = await playKey(env, 'g1234567', 'live');
  const rawToken = await signPlayToken({ g: 'g1234567', e: 'live', u: 'u_p1', n: 'P1', k: 'player', s: 'ps_abc', x: Math.floor(t / 1000) + 1800 }, key);

  // Sanity check: verifyPlayToken itself still returns a null-prototype object for game-worker prototype-pollution defense
  const verified = await verifyPlayToken(rawToken, key, 'g1234567', 'live');
  assert.equal(Object.getPrototypeOf(verified), null, 'verifyPlayToken preserves null-prototype hardening');

  const res = await worker.fetch(new Request('https://hearthcade.com/api/rt/beat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ t: rawToken, frames: 180, errors: [] }),
  }), env, CTX);

  assert.equal(res.status, 200, 'POST /api/rt/beat must not throw 500 DataCloneError');
  const body = await res.json();
  assert.deepEqual(body, { ok: true, seconds: 42 });
  assert.ok(capturedPayload, 'PLAY_CLOCK.beat received payload');
  assert.equal(Object.getPrototypeOf(capturedPayload.tok), Object.prototype);
  assert.deepEqual(capturedPayload.tok, { g: 'g1234567', e: 'live', u: 'u_p1', k: 'player', s: 'ps_abc' });
  assert.equal(capturedPayload.frames, 180);
});

test('admin.hearthcade.com middleware clones immutable asset/redirect responses instead of throwing TypeError', async () => {
  const DB = d1();
  const env = {
    DB,
    SESSION_SECRET: 'test-session-secret-0123456789abcdef',
    DEPLOY_DRIVER: 'shared',
    PUBLIC_ORIGIN: 'https://hearthcade.com',
    CREATOR_ORIGIN: 'https://creator.hearthcade.com',
    ADMIN_ORIGIN: 'https://admin.hearthcade.com',
    ASSETS: {
      fetch: async (req) => {
        const p = new URL(req.url).pathname;
        if (p === '/sw.js') return immutableResponse('self.addEventListener("fetch",()=>{});', { status: 200, headers: { 'content-type': 'application/javascript' } });
        if (p === '/cli/github-action.yml') return immutableResponse('name: CI\n', { status: 200, headers: { 'content-type': 'text/yaml' } });
        return immutableResponse('<!doctype html><title>Admin</title>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
      },
    },
    OAUTH_KV: { get: async () => null, put: async () => {}, delete: async () => {}, list: async () => ({ keys: [], list_complete: true }) },
  };

  const parseCsp = (hdr) => {
    const out = new Map();
    for (const part of String(hdr || '').split(';')) {
      const tokens = part.trim().split(/\s+/).filter(Boolean);
      if (tokens.length) out.set(tokens[0].toLowerCase(), tokens.slice(1));
    }
    return out;
  };
  for (const path of ['/sw.js', '/cli/github-action.yml', '/signup']) {
    const res = await worker.fetch(new Request(`https://admin.hearthcade.com${path}`), env, CTX);
    assert.ok(res.status === 200 || res.status === 302, `${path} returned ${res.status}`);
    assert.equal(res.headers.get('x-frame-options'), 'DENY', `${path} x-frame-options`);
    const cspHdr = res.headers.get('content-security-policy') || '';
    const csp = parseCsp(cspHdr);
    assert.deepEqual(csp.get('frame-ancestors'), ["'none'"], `${path} csp frame-ancestors`);
    assert.deepEqual(csp.get('default-src'), ["'self'"], `${path} csp default-src`);
    assert.deepEqual(csp.get('object-src'), ["'none'"], `${path} csp object-src`);
    assert.deepEqual(csp.get('base-uri'), ["'self'"], `${path} csp base-uri`);
    assert.deepEqual(csp.get('form-action'), ["'self'"], `${path} csp form-action`);
    assert.ok(!(csp.get('script-src') || []).includes("'unsafe-inline'"), `${path} csp omits unsafe-inline`);
    assert.ok(!cspHdr.includes('norulo.com'), `${path} csp omits norulo.com`);
    assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow', `${path} x-robots-tag`);
    assert.equal(res.headers.get('cache-control'), 'no-store', `${path} cache-control`);
    assert.equal(res.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains', `${path} hsts`);
  }
});

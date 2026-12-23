// Reading a game's files for its game Worker: conditions and ranges are parsed for R2, never handed over as raw headers
// (R2 failed with an internal error on a browser's revalidation, and fonts a game fetched came back 500).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}');
register('data:text/javascript,' + encodeURIComponent(`export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }`));
register('./ts-hook.mjs', import.meta.url);
const { conditionalStatus, preconditionStatus, readOptions } = await import('../src/file-read.ts');
const { rt } = await import('../src/routes/rt.ts');
const { storeKey } = await import('../src/deploy.ts');
const { handle: handleGame, signPlayToken } = await import('../src/runtime/game-worker.js');
const { Hono } = await import('hono');

const h = (o) => new Headers(o);

function makeR2Mock(stored, { throwOnOnlyIf = false } = {}) {
  const evalR2 = (opts = {}) => {
    const c = opts.onlyIf || {};
    const uploadedMs = stored.uploaded.getTime();
    const afterMs = c.uploadedAfter instanceof Date ? c.uploadedAfter.getTime() : NaN;
    const beforeMs = c.uploadedBefore instanceof Date ? c.uploadedBefore.getTime() : NaN;
    const upCmp = c.secondsGranularity ? Math.floor(uploadedMs / 1000) : uploadedMs;
    const afterCmp = c.secondsGranularity && Number.isFinite(afterMs) ? Math.floor(afterMs / 1000) : afterMs;
    const beforeCmp = c.secondsGranularity && Number.isFinite(beforeMs) ? Math.floor(beforeMs / 1000) : beforeMs;
    const ok =
      (!c.etagMatches || c.etagMatches === stored.etag) &&
      (!c.etagDoesNotMatch || c.etagDoesNotMatch !== stored.etag) &&
      (!Number.isFinite(afterCmp) || upCmp > afterCmp) &&
      (!Number.isFinite(beforeCmp) || upCmp <= beforeCmp);
    if (!ok) {
      return { size: stored.size, httpEtag: stored.httpEtag, etag: stored.etag, uploaded: stored.uploaded, httpMetadata: stored.httpMetadata };
    }
    return {
      ...stored,
      body: new ReadableStream({
        start(ctrl) { ctrl.enqueue(new TextEncoder().encode(stored.body)); ctrl.close(); },
      }),
    };
  };
  return {
    get: async (_key, opts) => {
      if (throwOnOnlyIf && opts && (opts.onlyIf || opts.range)) throw new Error('R2 internal error');
      return evalR2(opts);
    },
  };
}

test('a plain read has no conditions or range', () => {
  assert.deepEqual(readOptions(h({})), {});
});

test('a revalidation becomes an ETag condition, weak or strong, quoted or not', () => {
  assert.deepEqual(readOptions(h({ 'if-none-match': '"9591efe1be62434d2d107e2b19702029"' })), { onlyIf: { etagDoesNotMatch: '9591efe1be62434d2d107e2b19702029' } });
  assert.deepEqual(readOptions(h({ 'if-none-match': 'W/"abc"' })), { onlyIf: { etagDoesNotMatch: 'abc' } });
  // Multiple ETags or * are omitted from onlyIf so conditionalStatus evaluates the full list
  assert.deepEqual(readOptions(h({ 'if-none-match': 'W/"abc", "def"' })), {});
  assert.deepEqual(readOptions(h({ 'if-none-match': '*' })), {});
  assert.deepEqual(readOptions(h({ 'if-match': '"abc"' })), { onlyIf: { etagMatches: 'abc' } });
  // Weak, multi-ETag, or * If-Match is omitted from onlyIf so conditionalStatus enforces strong comparison / list matching
  assert.deepEqual(readOptions(h({ 'if-match': 'W/"abc"' })), {});
  assert.deepEqual(readOptions(h({ 'if-match': '"other", "abc"' })), {});
  assert.deepEqual(readOptions(h({ 'if-match': '*' })), {});
});

test('if-modified-since and if-unmodified-since parse valid HTTP dates with precedence and secondsGranularity, ignoring invalid ones', () => {
  const mod = 'Wed, 21 Oct 2015 07:28:00 GMT';
  const unmod = 'Thu, 01 Jan 2026 00:00:00 GMT';
  assert.deepEqual(readOptions(h({ 'if-modified-since': mod })), { onlyIf: { uploadedAfter: new Date(mod), secondsGranularity: true } });
  assert.deepEqual(readOptions(h({ 'if-unmodified-since': unmod })), { onlyIf: { uploadedBefore: new Date(unmod), secondsGranularity: true } });
  // RFC 9110 §13.2.2: If-Modified-Since is ignored when If-None-Match is present
  assert.deepEqual(
    readOptions(h({ 'if-none-match': '"abc"', 'if-modified-since': mod, 'if-unmodified-since': unmod })),
    { onlyIf: { etagDoesNotMatch: 'abc', uploadedBefore: new Date(unmod), secondsGranularity: true } },
  );
  // RFC 9110 §13.2.2: If-Unmodified-Since is ignored when If-Match is present
  assert.deepEqual(
    readOptions(h({ 'if-match': '"abc"', 'if-unmodified-since': unmod, 'if-modified-since': mod })),
    { onlyIf: { etagMatches: 'abc', uploadedAfter: new Date(mod), secondsGranularity: true } },
  );
  assert.deepEqual(readOptions(h({ 'if-match': '*', 'if-unmodified-since': unmod })), {});
  assert.deepEqual(readOptions(h({ 'if-none-match': '"other"', 'if-modified-since': mod })), { onlyIf: { etagDoesNotMatch: 'other' } });
  for (const bad of ['not-a-date', '', '   ', '123', 'Mon, 32 Jan 2025 00:00:00 GMT']) {
    assert.deepEqual(readOptions(h({ 'if-modified-since': bad })), {}, `bad if-modified-since: ${JSON.stringify(bad)}`);
    assert.deepEqual(readOptions(h({ 'if-unmodified-since': bad })), {}, `bad if-unmodified-since: ${JSON.stringify(bad)}`);
  }
});

test('conditionalStatus and preconditionStatus follow RFC 9110 §13.2.2 precedence and second granularity', () => {
  const uploaded = new Date('2026-06-01T00:00:00.500Z');
  const obj = { httpEtag: '"e1"', uploaded };
  assert.equal(conditionalStatus(h({}), obj), null);
  assert.equal(conditionalStatus(h({ 'if-none-match': '"e1"' }), obj), 304);
  assert.equal(conditionalStatus(h({ 'if-none-match': 'W/"e1"' }), obj), 304);
  assert.equal(conditionalStatus(h({ 'if-none-match': '"other", "e1"' }), obj), 304);
  assert.equal(conditionalStatus(h({ 'if-none-match': '*' }), obj), 304);
  assert.equal(conditionalStatus(h({ 'if-none-match': '"other"', 'if-modified-since': 'Thu, 01 Jan 2027 00:00:00 GMT' }), obj), null);
  assert.equal(conditionalStatus(h({ 'if-match': '"e1"' }), obj), null);
  assert.equal(conditionalStatus(h({ 'if-match': '*' }), obj), null);
  assert.equal(conditionalStatus(h({ 'if-match': '"other", "e1"' }), obj), null);
  assert.equal(conditionalStatus(h({ 'if-match': '"other"' }), obj), 412);
  assert.equal(conditionalStatus(h({ 'if-match': 'W/"e1"' }), obj), 412);
  // Same-second HTTP date vs sub-second .500Z upload
  assert.equal(conditionalStatus(h({ 'if-unmodified-since': 'Mon, 01 Jun 2026 00:00:00 GMT' }), obj), null);
  assert.equal(conditionalStatus(h({ 'if-modified-since': 'Mon, 01 Jun 2026 00:00:00 GMT' }), obj), 304);
  assert.equal(conditionalStatus(h({ 'if-unmodified-since': 'Thu, 01 Jan 2026 00:00:00 GMT' }), obj), 412);
  assert.equal(conditionalStatus(h({ 'if-unmodified-since': 'not-a-date' }), obj), null);
  // If-Match precedence over If-Unmodified-Since
  assert.equal(conditionalStatus(h({ 'if-match': '"e1"', 'if-unmodified-since': 'Thu, 01 Jan 2026 00:00:00 GMT' }), obj), null);
  assert.equal(conditionalStatus(h({ 'if-match': '*', 'if-unmodified-since': 'Thu, 01 Jan 2026 00:00:00 GMT' }), obj), null);
  assert.equal(conditionalStatus(h({ 'if-match': '"other"', 'if-unmodified-since': 'Thu, 01 Jan 2027 00:00:00 GMT' }), obj), 412);

  assert.equal(preconditionStatus(h({ 'if-none-match': '"e1"' }), obj), 304);
  assert.equal(preconditionStatus(h({ 'if-match': '"e1"', 'if-none-match': '"e1"' }), obj), 304);
  assert.equal(preconditionStatus(h({ 'if-match': 'W/"e1"' }), obj), 412);
  assert.equal(preconditionStatus(h({ 'if-match': '"e1"', 'if-unmodified-since': 'Thu, 01 Jan 2026 00:00:00 GMT' }), obj), 304);
});

test('one byte range is parsed; anything else reads the whole file', () => {
  assert.deepEqual(readOptions(h({ range: 'bytes=0-99' })), { range: { offset: 0, length: 100 } });
  assert.deepEqual(readOptions(h({ range: 'bytes=500-' })), { range: { offset: 500 } });
  assert.deepEqual(readOptions(h({ range: 'bytes=-200' })), { range: { suffix: 200 } });
  assert.deepEqual(readOptions(h({ range: 'bytes=0-1,5-9' })), {});
  assert.deepEqual(readOptions(h({ range: 'items=1-2' })), {});
});

test('/api/rt/file/:n/* and remote game-worker honor all RFC 9110 preconditions and fallback reads', async () => {
  const app = new Hono().route('/api/rt', rt);
  const uploaded = new Date('2026-06-01T12:00:00.500Z');
  const stored = { etag: 'abc123', httpEtag: '"abc123"', size: 4, uploaded, httpMetadata: { contentType: 'text/plain' }, body: 'ABCD' };

  for (const throwOnOnlyIf of [false, true]) {
    const env = { SESSION_SECRET: 'test-secret', FILES: makeR2Mock(stored, { throwOnOnlyIf }) };
    const sk = await storeKey(env, 'game01', 'live');
    const getRt = (headers = {}) => app.request(
      '/api/rt/file/1/assets/a.txt',
      { headers: { 'x-gcp-game': 'game01', 'x-gcp-env': 'live', 'x-gcp-key': sk, ...headers } },
      env,
    );

    const tok = await signPlayToken({ g: 'game01', e: 'live', u: 'u1', n: 'P', s: 'ps', x: Math.floor(Date.now() / 1000) + 600 }, 'pk');
    const gwEnv = {
      PREFIX: 'v/game01/1/', GAME_ID: 'game01', SLUG: 's', TITLE: 'T', VERSION: '1', ENV: 'live',
      PLAY_KEY: 'pk', STORE_KEY: sk, PLATFORM: 'https://p', MANIFEST: '{}',
      __testFetch: (url, init) => app.request(String(url).replace('https://p', ''), init, env),
    };
    const getGw = (headers = {}) => handleGame(
      new Request('https://g.example/assets/a.txt', { headers: { cookie: '__Host-gcp_t=' + tok, ...headers } }),
      gwEnv,
      {},
    );

    for (const [label, fn] of [['rt', getRt], ['gw_remote', getGw]]) {
      const ok = await fn();
      assert.equal(ok.status, 200, `${label} plain (throw=${throwOnOnlyIf})`);
      assert.equal(await ok.text(), 'ABCD');

      assert.equal((await fn({ 'if-match': '"abc123"' })).status, 200, `${label} If-Match match`);
      assert.equal((await fn({ 'if-match': '"wrong"' })).status, 412, `${label} If-Match mismatch`);
      assert.equal((await fn({ 'if-match': 'W/"abc123"' })).status, 412, `${label} weak If-Match -> 412`);
      assert.equal((await fn({ 'if-match': '"other", "abc123"' })).status, 200, `${label} multi If-Match -> 200`);
      assert.equal((await fn({ 'if-none-match': '"other", "abc123"' })).status, 304, `${label} multi If-None-Match -> 304`);
      assert.equal((await fn({ 'if-none-match': '*' })).status, 304, `${label} If-None-Match * -> 304`);
      assert.equal((await fn({ 'if-match': '"abc123"', 'if-unmodified-since': 'Thu, 01 Jan 2026 00:00:00 GMT' })).status, 200, `${label} If-Match overrides past If-Unmodified-Since`);
      assert.equal((await fn({ 'if-match': '*', 'if-unmodified-since': 'Thu, 01 Jan 2026 00:00:00 GMT' })).status, 200, `${label} If-Match * overrides past If-Unmodified-Since`);
      assert.equal((await fn({ 'if-none-match': '"other"', 'if-modified-since': 'Thu, 01 Jan 2027 00:00:00 GMT' })).status, 200, `${label} If-None-Match overrides future If-Modified-Since`);
      assert.equal((await fn({ 'if-unmodified-since': 'Mon, 01 Jun 2026 12:00:00 GMT' })).status, 200, `${label} same-second If-Unmodified-Since with .500Z -> 200`);
      assert.equal((await fn({ 'if-unmodified-since': 'Thu, 01 Jan 2026 00:00:00 GMT' })).status, 412, `${label} past If-Unmodified-Since -> 412`);
      assert.equal((await fn({ 'if-none-match': '"abc123"' })).status, 304, `${label} If-None-Match -> 304`);
      assert.equal((await fn({ 'if-modified-since': 'Thu, 01 Jan 2027 00:00:00 GMT' })).status, 304, `${label} future If-Modified-Since -> 304`);
    }
  }
});

// Reading a game's files for its game Worker: conditions and ranges are parsed for R2, never handed over as raw headers
// (R2 failed with an internal error on a browser's revalidation, and fonts a game fetched came back 500).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}');
register('data:text/javascript,' + encodeURIComponent(`export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }`));
register('./ts-hook.mjs', import.meta.url);
const { preconditionStatus, readOptions } = await import('../src/file-read.ts');
const { rt } = await import('../src/routes/rt.ts');
const { storeKey } = await import('../src/deploy.ts');
const { Hono } = await import('hono');

const h = (o) => new Headers(o);

test('a plain read has no conditions or range', () => {
  assert.deepEqual(readOptions(h({})), {});
});

test('a revalidation becomes an ETag condition, weak or strong, quoted or not', () => {
  assert.deepEqual(readOptions(h({ 'if-none-match': '"9591efe1be62434d2d107e2b19702029"' })), { onlyIf: { etagDoesNotMatch: '9591efe1be62434d2d107e2b19702029' } });
  assert.deepEqual(readOptions(h({ 'if-none-match': 'W/"abc", "def"' })), { onlyIf: { etagDoesNotMatch: 'abc' } });
  assert.deepEqual(readOptions(h({ 'if-match': '"abc"' })), { onlyIf: { etagMatches: 'abc' } });
  assert.deepEqual(readOptions(h({ 'if-none-match': '*' })), {});
});

test('if-modified-since and if-unmodified-since parse valid HTTP dates and ignore invalid ones', () => {
  const mod = 'Wed, 21 Oct 2015 07:28:00 GMT';
  const unmod = 'Thu, 01 Jan 2026 00:00:00 GMT';
  assert.deepEqual(readOptions(h({ 'if-modified-since': mod })), { onlyIf: { uploadedAfter: new Date(mod) } });
  assert.deepEqual(readOptions(h({ 'if-unmodified-since': unmod })), { onlyIf: { uploadedBefore: new Date(unmod) } });
  assert.deepEqual(
    readOptions(h({ 'if-none-match': '"abc"', 'if-modified-since': mod, 'if-unmodified-since': unmod })),
    { onlyIf: { etagDoesNotMatch: 'abc', uploadedAfter: new Date(mod), uploadedBefore: new Date(unmod) } },
  );
  for (const bad of ['not-a-date', '', '   ', '123', 'Mon, 32 Jan 2025 00:00:00 GMT']) {
    assert.deepEqual(readOptions(h({ 'if-modified-since': bad })), {}, `bad if-modified-since: ${JSON.stringify(bad)}`);
    assert.deepEqual(readOptions(h({ 'if-unmodified-since': bad })), {}, `bad if-unmodified-since: ${JSON.stringify(bad)}`);
  }
});

test('preconditionStatus distinguishes 412 (If-Match / If-Unmodified-Since) from 304 per RFC 9110', () => {
  const uploaded = new Date('2026-06-01T00:00:00Z');
  const obj = { httpEtag: '"e1"', uploaded };
  assert.equal(preconditionStatus(h({ 'if-none-match': '"e1"' }), obj), 304);
  assert.equal(preconditionStatus(h({ 'if-match': '"e1"' }), obj), 304);
  assert.equal(preconditionStatus(h({ 'if-match': '*' }), obj), 304);
  assert.equal(preconditionStatus(h({ 'if-match': '"other", "e1"' }), obj), 304);
  assert.equal(preconditionStatus(h({ 'if-match': '"other"' }), obj), 412);
  assert.equal(preconditionStatus(h({ 'if-match': 'W/"e1"' }), obj), 412);
  assert.equal(preconditionStatus(h({ 'if-unmodified-since': 'Thu, 01 Jan 2026 00:00:00 GMT' }), obj), 412);
  assert.equal(preconditionStatus(h({ 'if-unmodified-since': 'Thu, 01 Jan 2027 00:00:00 GMT' }), obj), 304);
  assert.equal(preconditionStatus(h({ 'if-unmodified-since': 'not-a-date' }), obj), 304);
  // RFC 9110 §13.2.2: If-Unmodified-Since is ignored when If-Match is present
  assert.equal(preconditionStatus(h({ 'if-match': '"e1"', 'if-unmodified-since': 'Thu, 01 Jan 2026 00:00:00 GMT' }), obj), 304);
  assert.equal(preconditionStatus(h({ 'if-match': '"other"', 'if-unmodified-since': 'Thu, 01 Jan 2027 00:00:00 GMT' }), obj), 412);
});

test('one byte range is parsed; anything else reads the whole file', () => {
  assert.deepEqual(readOptions(h({ range: 'bytes=0-99' })), { range: { offset: 0, length: 100 } });
  assert.deepEqual(readOptions(h({ range: 'bytes=500-' })), { range: { offset: 500 } });
  assert.deepEqual(readOptions(h({ range: 'bytes=-200' })), { range: { suffix: 200 } });
  assert.deepEqual(readOptions(h({ range: 'bytes=0-1,5-9' })), {});
  assert.deepEqual(readOptions(h({ range: 'items=1-2' })), {});
});

test('/api/rt/file/:n/* returns 412 on precondition mismatch and 304 on revalidation match', async () => {
  const app = new Hono().route('/api/rt', rt);
  const uploaded = new Date('2026-06-01T12:00:00Z');
  const stored = { etag: 'abc123', httpEtag: '"abc123"', size: 4, uploaded, httpMetadata: { contentType: 'text/plain' }, body: 'ABCD' };
  const env = {
    SESSION_SECRET: 'test-secret',
    FILES: {
      get: async (_key, opts = {}) => {
        const c = opts.onlyIf || {};
        const ok =
          (!c.etagMatches || c.etagMatches === stored.etag) &&
          (!c.etagDoesNotMatch || c.etagDoesNotMatch !== stored.etag) &&
          (!c.uploadedAfter || stored.uploaded > c.uploadedAfter) &&
          (!c.uploadedBefore || stored.uploaded <= c.uploadedBefore);
        if (!ok) return { size: stored.size, httpEtag: stored.httpEtag, etag: stored.etag, uploaded: stored.uploaded, httpMetadata: stored.httpMetadata };
        return stored;
      },
    },
  };
  const key = await storeKey(env, 'game01', 'live');
  const get = (headers = {}) => app.request(
    '/api/rt/file/1/assets/a.txt',
    { headers: { 'x-gcp-game': 'game01', 'x-gcp-env': 'live', 'x-gcp-key': key, ...headers } },
    env,
  );

  const ok = await get();
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), 'ABCD');

  const matchOk = await get({ 'if-match': '"abc123"' });
  assert.equal(matchOk.status, 200);

  const matchFail = await get({ 'if-match': '"wrong"' });
  assert.equal(matchFail.status, 412);

  const unmodFail = await get({ 'if-unmodified-since': 'Thu, 01 Jan 2026 00:00:00 GMT' });
  assert.equal(unmodFail.status, 412);

  const unmodOkWithNoneMatch = await get({ 'if-unmodified-since': 'Thu, 01 Jan 2027 00:00:00 GMT', 'if-none-match': '"abc123"' });
  assert.equal(unmodOkWithNoneMatch.status, 304);

  const noneMatch = await get({ 'if-none-match': '"abc123"' });
  assert.equal(noneMatch.status, 304);

  const modSinceFail = await get({ 'if-modified-since': 'Thu, 01 Jan 2027 00:00:00 GMT' });
  assert.equal(modSinceFail.status, 304);

  // If-Match takes precedence over If-Unmodified-Since when If-Match succeeds and If-None-Match causes 304
  const matchOverridesUnmod = await get({ 'if-match': '"abc123"', 'if-unmodified-since': 'Thu, 01 Jan 2026 00:00:00 GMT', 'if-none-match': '"abc123"' });
  assert.equal(matchOverridesUnmod.status, 304);
});

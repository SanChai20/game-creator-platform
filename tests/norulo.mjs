// The hosted workbench's token exchange (src/norulo.ts): Norulo's servers trade an HS256 assertion naming a creator for
// a short-lived /mcp token. Everything up to the mint is checked here: the signature, the claims, one use per
// assertion, and that nothing is minted for an unknown or inactive account.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { Hono } from 'hono';

register('./ts-hook.mjs', import.meta.url);
const { NORULO_API, noruloToken, verifyAssertion } = await import('../src/norulo.ts');
const { newerPreview, previewVersions, shownGame } = await import('../web/src/bench-games.ts');

const KEY = 'test-signing-key-0123456789';
const ORIGIN = 'https://hearthcade.com';
const b64u = (b) => Buffer.from(b).toString('base64url');
async function jwt(claims, { key = KEY, alg = 'HS256' } = {}) {
  const h = b64u(JSON.stringify({ alg, typ: 'JWT' })), p = b64u(JSON.stringify(claims));
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const s = b64u(new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(`${h}.${p}`))));
  return `${h}.${p}.${s}`;
}
const good = (over = {}) => ({ iss: NORULO_API, aud: `${ORIGIN}/oauth/norulo`, sub: 'u_test', jti: 'j-' + Math.random(), exp: Math.floor(Date.now() / 1000) + 120, ...over });

function app(env) {
  const a = new Hono();
  a.use('*', async (c, next) => { c.set('origin', ORIGIN); await next(); });
  a.route('/oauth/norulo', noruloToken(async () => { throw new Error('no mint in these tests'); }));
  return (body) => a.request('/oauth/norulo', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body).toString() }, env);
}
function env(users = {}, { failJtiStore = false } = {}) {
  const kv = new Map();
  const marks = new Map();
  return {
    NORULO_TOKEN_SIGNING_KEY: KEY,
    OAUTH_KV: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, v); }, delete: async (k) => { kv.delete(k); } },
    DB: {
      prepare: (sql) => ({
        bind: (...args) => ({
          first: async () => users[args[0]] ?? null,
          run: async () => {
            if (/INSERT INTO rate_limits/i.test(sql)) {
              if (failJtiStore) throw new Error('d1 unavailable');
              const [k, resetAt, nowMs] = args;
              const prev = marks.get(k);
              if (prev !== undefined && prev > nowMs) return { meta: { changes: 0 } };
              marks.set(k, resetAt);
              return { meta: { changes: 1 } };
            }
            return { meta: { changes: 0 } };
          },
        }),
      }),
    },
  };
}
const GRANT = 'urn:ietf:params:oauth:grant-type:token-exchange';

test('verifyAssertion accepts a good HS256 token and refuses tampering', async () => {
  const c = good();
  assert.equal((await verifyAssertion(await jwt(c), KEY)).sub, 'u_test');
  assert.equal(await verifyAssertion(await jwt(c, { key: 'other' }), KEY), null);
  assert.equal(await verifyAssertion(await jwt(c, { alg: 'none' }), KEY), null);
  const [h, , s] = (await jwt(c)).split('.');
  assert.equal(await verifyAssertion(`${h}.${b64u(JSON.stringify({ ...c, sub: 'u_admin' }))}.${s}`, KEY), null);
  assert.equal(await verifyAssertion('a.b', KEY), null);
  assert.equal(await verifyAssertion('', KEY), null);
});

test('token exchange is off until the signing key is set', async () => {
  const e = env(); delete e.NORULO_TOKEN_SIGNING_KEY;
  const r = await app(e)({ grant_type: GRANT, subject_token: await jwt(good()) });
  assert.equal(r.status, 503);
});

test('token exchange refuses wrong grants, targets and claims', async () => {
  const post = app(env());
  const err = async (body) => { const r = await post(body); return [r.status, (await r.json()).error]; };
  assert.deepEqual(await err({ grant_type: 'client_credentials' }), [400, 'unsupported_grant_type']);
  assert.deepEqual(await err({ grant_type: GRANT, resource: 'https://evil.example/mcp', subject_token: await jwt(good()) }), [400, 'invalid_target']);
  const nowSec = Math.floor(Date.now() / 1000);
  for (const bad of [
    { iss: 'https://evil.example' },
    { aud: `${ORIGIN}/oauth/token` },
    { exp: nowSec - 5 },
    { exp: nowSec + 7200 },
    { exp: '9999999999' },
    { nbf: nowSec + 300 },
    { sub: 7 },
    { sub: '' },
    { jti: '' },
  ]) {
    assert.deepEqual(await err({ grant_type: GRANT, subject_token: await jwt(good(bad)) }), [400, 'invalid_grant'], JSON.stringify(bad));
  }
  assert.deepEqual(await err({ grant_type: GRANT, subject_token: await jwt(good(), { key: 'other' }) }), [400, 'invalid_grant']);
});

test('an assertion works once, and never for an unknown or inactive account', async () => {
  const post = app(env({ u_off: { id: 'u_off', status: 'suspended' } }));
  const tok = await jwt(good({ sub: 'u_off' }));
  let r = await post({ grant_type: GRANT, subject_token: tok, resource: `${ORIGIN}/mcp` });
  assert.equal(r.status, 400); assert.match((await r.json()).error_description, /not active/);
  r = await post({ grant_type: GRANT, subject_token: tok });
  assert.equal(r.status, 400); assert.match((await r.json()).error_description, /already used/);
  r = await post({ grant_type: GRANT, subject_token: await jwt(good({ sub: 'u_nobody' })) });
  assert.equal(r.status, 400); assert.equal((await r.json()).error, 'invalid_grant');
});

test('token exchange fails closed 503 when jti replay store errors', async () => {
  const post = app(env({ u_test: { id: 'u_test', status: 'active' } }, { failJtiStore: true }));
  const r = await post({ grant_type: GRANT, subject_token: await jwt(good({ sub: 'u_test' })) });
  assert.equal(r.status, 503);
  assert.equal((await r.json()).error, 'server_error');
});

// ----- the game preview beside the bench (web/src/bench-games.ts): which game it shows, and that only a newer preview,
// never a game merely touched, moves it or opens it
const g = (id, preview_version, updated_at = 0) => ({ id, title: id, slug: id, preview_version, updated_at });

test('a newer preview is noticed, a touched game is not', () => {
  const was = previewVersions([g('a', 3), g('b', 1), g('c', null)]);
  assert.deepEqual(was, { a: 3, b: 1 });
  assert.equal(newerPreview(was, [g('b', 1, 99), g('a', 3), g('c', null)]), null);
  assert.equal(newerPreview(was, [g('b', 2), g('a', 3)]).id, 'b');
  assert.equal(newerPreview(was, [g('a', 3), g('c', 1)]).id, 'c', 'a first preview counts');
  assert.equal(newerPreview(was, [g('d', 1), g('a', 4)]).id, 'd', 'the most recently changed one first');
  assert.equal(newerPreview(was, [g('a', 2)]), null, 'a rolled-back preview is not newer');
});

test('the game shown: picked, then deployed, then the first', () => {
  const games = [g('a', 3), g('b', 1)];
  assert.equal(shownGame(games, 'b', 'a', 'a').id, 'b');
  assert.equal(shownGame(games, 'gone', 'b', 'a').id, 'b');
  assert.equal(shownGame(games, '', '', 'b').id, 'b');
  assert.equal(shownGame(games, '', '', '').id, 'a');
  assert.equal(shownGame([], 'a', 'a', 'a'), null);
});

test('the workbench page loads the player only when a preview opens, hears bench events, and wires V2 host tools', () => {
  const page = readFileSync(new URL('../web/src/pages/Bench.tsx', import.meta.url), 'utf8');
  assert.match(page, /lazy\(\(\) => import\('\.\.\/bench-preview'\)/);
  assert.doesNotMatch(page, /^import .*from '\.\.\/(player|bench-preview)';/m);
  assert.match(page, /on\?\.\('ready'/);
  assert.match(page, /on\?\.\('error'/);
  assert.match(page, /on\?\.\('plugin'/);
  assert.match(page, /registerClientTools\?\.\(/);
  assert.match(page, /setLocale\?\.\(/);
  assert.match(page, /zh-Hans/);
  assert.match(page, /zh-Hant/);
});

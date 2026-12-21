// The hosted workbench's token exchange (src/norulo.ts): Norulo's servers trade an HS256 assertion naming a creator for
// a short-lived /mcp token. Everything up to the mint is checked here: the signature, the claims, one use per
// assertion, and that nothing is minted for an unknown or inactive account.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { Hono } from 'hono';

register('./ts-hook.mjs', import.meta.url);
const { NORULO_API, noruloToken, verifyAssertion } = await import('../src/norulo.ts');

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
function env(users = {}) {
  const kv = new Map();
  return {
    NORULO_TOKEN_SIGNING_KEY: KEY,
    OAUTH_KV: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, v); }, delete: async (k) => { kv.delete(k); } },
    DB: { prepare: () => ({ bind: (id) => ({ first: async () => users[id] ?? null }) }) },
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
  for (const bad of [{ iss: 'https://evil.example' }, { aud: `${ORIGIN}/oauth/token` }, { exp: Math.floor(Date.now() / 1000) - 5 }, { sub: 7 }, { jti: '' }]) {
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

test('retiring the old workbench revokes only bridge grants, skips dropped tables and clears the rows', async () => {
  const { retireOldWorkbench } = await import('../src/workbench-retire.ts');
  const rows = { acp_bridges: ['u1', 'u1'], acp_links: ['u1'], acp_pairs: [] };
  const revoked = [];
  const env = {
    OAUTH_PROVIDER: {
      listUserGrants: async () => ({ items: [{ id: 'g_old', metadata: { bridge: 'b1' } }, { id: 'g_reg', metadata: { reg: 'r1' } }, { id: 'g_bench', metadata: { via: 'workbench' } }] }),
      revokeGrant: async (id) => { revoked.push(id); },
    },
    DB: {
      prepare: (q) => ({
        bind: (...a) => ({
          all: async () => { const t = /FROM (\w+)/.exec(q)[1]; if (!(t in rows)) throw new Error('D1_ERROR: no such table: ' + t); return { results: [...new Set(rows[t])].map((user_id) => ({ user_id })) }; },
          run: async () => { const t = /FROM (\w+)/.exec(q)[1]; if (q.startsWith('DELETE FROM acp')) rows[t] = rows[t].filter((u) => u !== a[0]); return {}; },
        }),
      }),
      batch: async (list) => { for (const s of list) await s.run(); },
    },
  };
  assert.equal(await retireOldWorkbench(env), 1);
  assert.deepEqual(revoked, ['g_old', 'g_reg']);
  assert.deepEqual(rows, { acp_bridges: [], acp_links: [], acp_pairs: [] });
  assert.equal(await retireOldWorkbench(env), 0);
});

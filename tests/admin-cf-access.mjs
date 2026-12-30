// Regression tests for Production Admin Cloudflare Access SSO (`admin.hearthcade.com` only, Option 1).
// Verifies RS256 JWKS verification, strict admin-site isolation, no auto-provisioning, active admin
// requirement, Service Token / spoofed-header rejection, explicit cookie precedence (no MFA bleed),
// seamless read/write/sensitive admin actions with `admin_log` audit entries, `/login` & `/signup`
// redirects, and `/cdn-cgi/access/logout` sign-out flow.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

const shim = 'data:text/javascript,' + encodeURIComponent(
  'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } ' +
  'export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }',
);
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);
globalThis.Cloudflare ??= { compatibilityFlags: { global_fetch_strictly_public: true } };

const { default: worker } = await import('../src/index.ts');
const {
  verifyCfAccessJwt,
  adminAccessUserFromRequest,
  isAdminAccessSso,
  resetCfAccessJwksCache,
} = await import('../src/cf-access.ts');
const { sha256 } = await import('../src/util.ts');

const PROD_TEAM_DOMAIN = 'proud-meadow-e01c.cloudflareaccess.com';
const PROD_AUD = 'b608e597228222f7481efc56b23b727c031446ac26f427682eec71c7558cc4c5';
const SANDBOX_AUD = '5678f662f54b8836c33bb3276afa2bb511a3318bddd07f3c6a20168e8d770f47';
const ADMIN_EMAIL = 'danuberiverferryman@gmail.com';
const CTX = { waitUntil() {}, passThroughOnException() {} };

afterEach(() => {
  delete globalThis.__HC_STAGE__;
  resetCfAccessJwksCache();
});

function makeD1() {
  const sql = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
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
  const batch = async (list) => {
    sql.exec('BEGIN');
    try {
      const out = [];
      for (const s of list) out.push(await s.run());
      sql.exec('COMMIT');
      return out;
    } catch (e) {
      sql.exec('ROLLBACK');
      throw e;
    }
  };
  return { prepare: (q) => stmt(q), batch, sql };
}

function makeProdEnv(over = {}) {
  const DB = makeD1();
  const html = '<!doctype html><html lang="en"><head><title>HearthCade</title><meta name="description" content="desc"></head><body><div id="root"></div></body></html>';
  return {
    DB,
    ASSETS: {
      fetch: async () => new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }),
    },
    DEPLOY_DRIVER: 'shared',
    PUBLIC_ORIGIN: 'https://hearthcade.com',
    CREATOR_ORIGIN: 'https://creator.hearthcade.com',
    ADMIN_ORIGIN: 'https://admin.hearthcade.com',
    GAME_HOST: 'hearthcade.app',
    GAMES_BUCKET: 'gcp-games',
    STRIPE_API_BASE: 'https://api.stripe.com',
    SESSION_SECRET: 'prod-test-session-secret-0123456789abcdef',
    CF_ACCESS_TEAM_DOMAIN: PROD_TEAM_DOMAIN,
    CF_ACCESS_AUD: PROD_AUD,
    ADMIN_EMAILS: ADMIN_EMAIL,
    ...over,
  };
}

async function makeKeypair(kid = 'prod-cf-key-1') {
  const kp = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const pubJwk = { ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid, use: 'sig', alg: 'RS256', ext: true };
  const b64u = (buf) => Buffer.from(buf).toString('base64url');
  const signJwt = async (payload, hdr = { alg: 'RS256', kid, typ: 'JWT' }) => {
    const h = b64u(JSON.stringify(hdr));
    const p = b64u(JSON.stringify(payload));
    const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', kp.privateKey, new TextEncoder().encode(`${h}.${p}`)));
    return `${h}.${p}.${b64u(sig)}`;
  };
  return { kp, pubJwk, signJwt };
}

test('Production Admin CF Access SSO: existing active admin seamlessly reads, mutates sensitive settings, logs to admin_log, and redirects /login & /signup', async () => {
  globalThis.__HC_STAGE__ = 'production';
  resetCfAccessJwksCache();
  const env = makeProdEnv();
  const t = Date.now();
  // Existing active admin WITHOUT TOTP or passkeys (proves Access SSO satisfies admin_strong_auth & fresh MFA)
  env.DB.sql.prepare(
    "INSERT INTO users (id, email, name, pw_hash, role, status, creator, creator_plan, created_at) VALUES ('u_prod_adm', ?, 'Ferryman', '', 'admin', 'active', 1, 'lifetime', ?)",
  ).run(ADMIN_EMAIL, t);

  const { pubJwk, signJwt } = await makeKeypair('prod-k1');
  const nowSec = Math.floor(Date.now() / 1000);
  const validJwt = await signJwt({
    iss: `https://${PROD_TEAM_DOMAIN}`,
    aud: [PROD_AUD],
    exp: nowSec + 600,
    iat: nowSec + 10, // within 15s clock skew
    nbf: nowSec + 10,
    email: ADMIN_EMAIL,
  });

  const origFetch = globalThis.fetch;
  const origVerify = crypto.subtle.verify.bind(crypto.subtle);
  let jwksFetches = 0;
  let verifyCalls = 0;
  try {
    globalThis.fetch = async (url, init) => {
      if (String(url) === `https://${PROD_TEAM_DOMAIN}/cdn-cgi/access/certs`) {
        jwksFetches++;
        return new Response(JSON.stringify({ keys: [pubJwk] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return origFetch(url, init);
    };
    crypto.subtle.verify = async (...args) => {
      verifyCalls++;
      return origVerify(...args);
    };

    // 1. GET /api/me returns existing admin
    verifyCalls = 0;
    const meRes = await worker.fetch(new Request('https://admin.hearthcade.com/api/me', {
      headers: { 'cf-access-jwt-assertion': validJwt },
    }), env, CTX);
    assert.equal(meRes.status, 200);
    const meJson = await meRes.json();
    assert.equal(meJson.user?.id, 'u_prod_adm');
    assert.equal(meJson.user?.email, ADMIN_EMAIL);
    assert.equal(meJson.user?.role, 'admin');
    assert.equal(verifyCalls, 1, 'RS256 signature verified once on /api/me');
    assert.equal(jwksFetches, 1, 'JWKS fetched once and cached');

    // Also works via CF_Authorization cookie
    const meCookieRes = await worker.fetch(new Request('https://admin.hearthcade.com/api/me', {
      headers: { cookie: `CF_Authorization=${validJwt}` },
    }), env, CTX);
    assert.equal(meCookieRes.status, 200);
    assert.equal((await meCookieRes.json()).user?.id, 'u_prod_adm');
    assert.equal(jwksFetches, 1, 'JWKS served from 5m cache on subsequent requests');

    // 2. GET /api/admin/overview -> 200 (satisfies admin_strong_auth with 1 RS256 verify per request)
    verifyCalls = 0;
    const ovRes = await worker.fetch(new Request('https://admin.hearthcade.com/api/admin/overview', {
      headers: { 'cf-access-jwt-assertion': validJwt },
    }), env, CTX);
    assert.equal(ovRes.status, 200, `GET /api/admin/overview failed: ${ovRes.status}`);
    assert.equal(verifyCalls, 1, 'per-request WeakMap memoization verifies RS256 once across auth + admin middleware');

    // 3. PUT /api/admin/settings (sensitive!) -> 200 without TOTP/cookie, recorded in admin_log
    verifyCalls = 0;
    const putRes = await worker.fetch(new Request('https://admin.hearthcade.com/api/admin/settings', {
      method: 'PUT',
      headers: {
        origin: 'https://admin.hearthcade.com',
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        'cf-access-jwt-assertion': validJwt,
      },
      body: JSON.stringify({ min_paid_price_cents: 199 }),
    }), env, CTX);
    assert.equal(putRes.status, 200, `PUT /api/admin/settings failed: ${putRes.status} ${await putRes.clone().text()}`);
    assert.equal((await putRes.json()).values.min_paid_price_cents, 199);
    assert.equal(verifyCalls, 1, 'sensitive PUT verifies RS256 once across auth + admin middleware');

    // Verify admin_log recorded BOTH the read and the mutation
    const logRows = env.DB.sql.prepare('SELECT admin_id, method, path, status, body FROM admin_log ORDER BY id ASC').all();
    assert.equal(logRows.length, 2, 'admin_log must record both GET /overview and PUT /settings');
    assert.deepEqual(
      { admin_id: logRows[0].admin_id, method: logRows[0].method, path: logRows[0].path, status: logRows[0].status },
      { admin_id: 'u_prod_adm', method: 'GET', path: '/overview', status: 200 },
    );
    assert.deepEqual(
      { admin_id: logRows[1].admin_id, method: logRows[1].method, path: logRows[1].path, status: logRows[1].status },
      { admin_id: 'u_prod_adm', method: 'PUT', path: '/settings', status: 200 },
    );
    assert.match(logRows[1].body, /min_paid_price_cents/);

    // 4. GET /api/account reports fresh confirmed_until and requireMfa/requireConfirmed/requireMfaIfStrong pass on admin site
    const acctRes = await worker.fetch(new Request('https://admin.hearthcade.com/api/account', {
      headers: { 'cf-access-jwt-assertion': validJwt },
    }), env, CTX);
    assert.equal(acctRes.status, 200);
    assert.ok((await acctRes.json()).confirmed_until > Date.now());

    const stepUpRes = await worker.fetch(new Request('https://admin.hearthcade.com/api/account/step-up', {
      method: 'PUT',
      headers: {
        origin: 'https://admin.hearthcade.com',
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        'cf-access-jwt-assertion': validJwt,
      },
      body: JSON.stringify({ method: 'email' }),
    }), env, CTX);
    assert.equal(stepUpRes.status, 200, 'requireMfa passes on admin site for Access SSO');

    const setup2faRes = await worker.fetch(new Request('https://admin.hearthcade.com/api/account/2fa/setup', {
      method: 'POST',
      headers: {
        origin: 'https://admin.hearthcade.com',
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        'cf-access-jwt-assertion': validJwt,
      },
      body: '{}',
    }), env, CTX);
    assert.equal(setup2faRes.status, 200, 'requireConfirmed + requireMfaIfStrong pass on admin site for Access SSO');

    // 5. GET /login and GET /signup redirect 302 to safe ?next= or /
    for (const [url, wantLoc] of [
      ['https://admin.hearthcade.com/login', '/'],
      ['https://admin.hearthcade.com/login?next=/games', '/games'],
      ['https://admin.hearthcade.com/login?next=https://evil.example/phish', '/'],
      ['https://admin.hearthcade.com/login?next=//evil.example/phish', '/'],
      ['https://admin.hearthcade.com/signup', '/'],
      ['https://admin.hearthcade.com/signup?next=/settings', '/settings'],
    ]) {
      const r = await worker.fetch(new Request(url, { headers: { 'cf-access-jwt-assertion': validJwt } }), env, CTX);
      assert.equal(r.status, 302, `${url} status`);
      assert.equal(r.headers.get('location'), wantLoc, `${url} location`);
      assert.equal(r.headers.get('cache-control'), 'no-store', `${url} cache-control`);
    }

    // Without Access JWT, GET /login still renders 200 HTML for break-glass auth
    const anonLogin = await worker.fetch(new Request('https://admin.hearthcade.com/login'), env, CTX);
    assert.equal(anonLogin.status, 200);
  } finally {
    globalThis.fetch = origFetch;
    crypto.subtle.verify = origVerify;
  }
});

test('Strict site === "admin" isolation: same valid JWT on Play and Creator returns { user: null } and isAdminAccessSso is false', async () => {
  globalThis.__HC_STAGE__ = 'production';
  resetCfAccessJwksCache();
  const env = makeProdEnv();
  env.DB.sql.prepare(
    "INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_prod_adm', ?, 'Ferryman', '', 'admin', 'active', ?)",
  ).run(ADMIN_EMAIL, Date.now());

  const { pubJwk, signJwt } = await makeKeypair('prod-k2');
  const nowSec = Math.floor(Date.now() / 1000);
  const validJwt = await signJwt({
    iss: `https://${PROD_TEAM_DOMAIN}`,
    aud: [PROD_AUD],
    exp: nowSec + 600,
    iat: nowSec,
    email: ADMIN_EMAIL,
  });

  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url, init) => {
      if (String(url) === `https://${PROD_TEAM_DOMAIN}/cdn-cgi/access/certs`) {
        return new Response(JSON.stringify({ keys: [pubJwk] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return origFetch(url, init);
    };

    for (const [site, origin] of [
      ['play', 'https://hearthcade.com'],
      ['creator', 'https://creator.hearthcade.com'],
    ]) {
      const req = new Request(`${origin}/api/me`, { headers: { 'cf-access-jwt-assertion': validJwt } });
      const res = await worker.fetch(req, env, CTX);
      assert.equal(res.status, 200, `${site} /api/me status`);
      assert.deepEqual(await res.json(), { user: null }, `${site} /api/me MUST return { user: null }`);

      assert.equal(await adminAccessUserFromRequest(env, req, site), null, `adminAccessUserFromRequest must return null on ${site}`);
      assert.equal(
        await isAdminAccessSso(env, req, { id: 'u_prod_adm', email: ADMIN_EMAIL, role: 'admin' }, site),
        false,
        `isAdminAccessSso must return false on ${site}`,
      );
    }
    // Omitted site also fails closed
    const noSiteReq = new Request('https://admin.hearthcade.com/api/me', { headers: { 'cf-access-jwt-assertion': validJwt } });
    assert.equal(await adminAccessUserFromRequest(env, noSiteReq), null);
    assert.equal(await isAdminAccessSso(env, noSiteReq, { id: 'u_prod_adm', email: ADMIN_EMAIL, role: 'admin' }), false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('Fail-closed rejections & zero D1 auto-provisioning: wrong AUD, unlisted email, Service Token, spoofed header, clock skew, and non-admin/suspended/missing D1 rows', async () => {
  globalThis.__HC_STAGE__ = 'production';
  resetCfAccessJwksCache();
  const { pubJwk, signJwt } = await makeKeypair('prod-k3');
  const nowSec = Math.floor(Date.now() / 1000);
  const jwksFetch = async () => new Response(JSON.stringify({ keys: [pubJwk] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

  const env = makeProdEnv({
    // Even if CF_ACCESS_SERVICE_CLIENT_ID is somehow set, production MUST NEVER accept Service Tokens!
    CF_ACCESS_SERVICE_CLIENT_ID: 'e2350845aa3d1348abe35190623e23a1.access',
  });
  const t = Date.now();
  // Insert an unlisted active admin, a non-admin active user, and a suspended admin — deliberately omit ADMIN_EMAIL first!
  env.DB.sql.prepare(
    "INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_other_adm', 'other-admin@example.com', 'Other', '', 'admin', 'active', ?)",
  ).run(t);
  env.DB.sql.prepare(
    "INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_regular', 'regular@example.com', 'Reg', '', 'user', 'active', ?)",
  ).run(t);
  env.DB.sql.prepare(
    "INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_susp_adm', 'suspended@example.com', 'Susp', '', 'admin', 'suspended', ?)",
  ).run(t);

  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url, init) => {
      if (String(url) === `https://${PROD_TEAM_DOMAIN}/cdn-cgi/access/certs`) return jwksFetch();
      return origFetch(url, init);
    };

    const baseCount = env.DB.sql.prepare('SELECT COUNT(*) AS n FROM users').get().n;

    // 1. Valid JWT for allowlisted email that does NOT exist in D1 -> rejected 401 and 0 rows inserted!
    const validMissingJwt = await signJwt({
      iss: `https://${PROD_TEAM_DOMAIN}`,
      aud: [PROD_AUD],
      exp: nowSec + 300,
      iat: nowSec,
      email: ADMIN_EMAIL,
    });
    const missingMe = await worker.fetch(new Request('https://admin.hearthcade.com/api/me', {
      headers: { 'cf-access-jwt-assertion': validMissingJwt },
    }), env, CTX);
    assert.deepEqual(await missingMe.json(), { user: null });
    const missingOv = await worker.fetch(new Request('https://admin.hearthcade.com/api/admin/overview', {
      headers: { 'cf-access-jwt-assertion': validMissingJwt },
    }), env, CTX);
    assert.equal(missingOv.status, 401);
    assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM users').get().n, baseCount, 'production MUST NEVER auto-create a user in D1');

    // 2. Allowlisted email whose D1 row is role='user' (non-admin) -> rejected
    const regularEnv = { ...env, ADMIN_EMAILS: `${ADMIN_EMAIL},regular@example.com,suspended@example.com` };
    const regularJwt = await signJwt({
      iss: `https://${PROD_TEAM_DOMAIN}`,
      aud: [PROD_AUD],
      exp: nowSec + 300,
      iat: nowSec,
      email: 'regular@example.com',
    });
    assert.equal(
      (await worker.fetch(new Request('https://admin.hearthcade.com/api/admin/overview', { headers: { 'cf-access-jwt-assertion': regularJwt } }), regularEnv, CTX)).status,
      401,
      'non-admin user row must be rejected',
    );

    // 3. Allowlisted email whose D1 row is status='suspended' -> rejected
    const suspendedJwt = await signJwt({
      iss: `https://${PROD_TEAM_DOMAIN}`,
      aud: [PROD_AUD],
      exp: nowSec + 300,
      iat: nowSec,
      email: 'suspended@example.com',
    });
    assert.equal(
      (await worker.fetch(new Request('https://admin.hearthcade.com/api/admin/overview', { headers: { 'cf-access-jwt-assertion': suspendedJwt } }), regularEnv, CTX)).status,
      401,
      'suspended admin row must be rejected',
    );

    // Now insert active ADMIN_EMAIL row to test JWT-level rejections
    env.DB.sql.prepare(
      "INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_prod_adm', ?, 'Ferryman', '', 'admin', 'active', ?)",
    ).run(ADMIN_EMAIL, t);

    // 4. Wrong AUD (Sandbox AUD) -> rejected
    const sandboxAudJwt = await signJwt({
      iss: `https://${PROD_TEAM_DOMAIN}`,
      aud: [SANDBOX_AUD],
      exp: nowSec + 300,
      iat: nowSec,
      email: ADMIN_EMAIL,
    });
    assert.equal(
      (await worker.fetch(new Request('https://admin.hearthcade.com/api/admin/overview', { headers: { 'cf-access-jwt-assertion': sandboxAudJwt } }), env, CTX)).status,
      401,
      'Sandbox AUD must be rejected on production',
    );

    // 5. Unlisted email (even though active admin in D1!) -> rejected
    const unlistedJwt = await signJwt({
      iss: `https://${PROD_TEAM_DOMAIN}`,
      aud: [PROD_AUD],
      exp: nowSec + 300,
      iat: nowSec,
      email: 'other-admin@example.com',
    });
    assert.equal(
      (await worker.fetch(new Request('https://admin.hearthcade.com/api/admin/overview', { headers: { 'cf-access-jwt-assertion': unlistedJwt } }), env, CTX)).status,
      401,
      'email not in ADMIN_EMAILS must be rejected',
    );

    // 6. Service Token (common_name without email) -> rejected!
    const svcTokenJwt = await signJwt({
      iss: `https://${PROD_TEAM_DOMAIN}`,
      aud: [PROD_AUD],
      exp: nowSec + 300,
      iat: nowSec,
      common_name: 'e2350845aa3d1348abe35190623e23a1.access',
    });
    const svcVerify = await verifyCfAccessJwt(
      new Request('https://admin.hearthcade.com/api/me', { headers: { 'cf-access-jwt-assertion': svcTokenJwt } }),
      env,
      { fetchImpl: jwksFetch, nowSec },
    );
    assert.equal(svcVerify.ok, false, 'verifyCfAccessJwt must reject Service Token JWTs');
    assert.equal(
      (await worker.fetch(new Request('https://admin.hearthcade.com/api/admin/overview', { headers: { 'cf-access-jwt-assertion': svcTokenJwt } }), env, CTX)).status,
      401,
      'Service Token must never authenticate on production admin',
    );

    // 7. Spoofed cf-access-authenticated-user-email header alone -> rejected!
    const spoofRes = await worker.fetch(new Request('https://admin.hearthcade.com/api/admin/overview', {
      headers: { 'cf-access-authenticated-user-email': ADMIN_EMAIL },
    }), env, CTX);
    assert.equal(spoofRes.status, 401);

    // 8. Tampered signature, expired, future iat/nbf (>15s skew), and unconfigured env -> all fail closed!
    const tamperedJwt = validMissingJwt.slice(0, -4) + 'AAAA';
    assert.equal(
      (await verifyCfAccessJwt(new Request('https://admin.hearthcade.com/', { headers: { 'cf-access-jwt-assertion': tamperedJwt } }), env, { fetchImpl: jwksFetch, nowSec })).ok,
      false,
    );
    const expiredJwt = await signJwt({ iss: `https://${PROD_TEAM_DOMAIN}`, aud: [PROD_AUD], exp: nowSec - 1, iat: nowSec - 300, email: ADMIN_EMAIL });
    assert.equal(
      (await verifyCfAccessJwt(new Request('https://admin.hearthcade.com/', { headers: { 'cf-access-jwt-assertion': expiredJwt } }), env, { fetchImpl: jwksFetch, nowSec })).reason,
      'expired',
    );
    const futureIatJwt = await signJwt({ iss: `https://${PROD_TEAM_DOMAIN}`, aud: [PROD_AUD], exp: nowSec + 300, iat: nowSec + 30, email: ADMIN_EMAIL });
    assert.equal(
      (await verifyCfAccessJwt(new Request('https://admin.hearthcade.com/', { headers: { 'cf-access-jwt-assertion': futureIatJwt } }), env, { fetchImpl: jwksFetch, nowSec })).reason,
      'future_iat',
    );
    const futureNbfJwt = await signJwt({ iss: `https://${PROD_TEAM_DOMAIN}`, aud: [PROD_AUD], exp: nowSec + 300, nbf: nowSec + 30, email: ADMIN_EMAIL });
    assert.equal(
      (await verifyCfAccessJwt(new Request('https://admin.hearthcade.com/', { headers: { 'cf-access-jwt-assertion': futureNbfJwt } }), env, { fetchImpl: jwksFetch, nowSec })).reason,
      'not_yet_valid',
    );
    assert.equal(
      (await verifyCfAccessJwt(new Request('https://admin.hearthcade.com/', { headers: { 'cf-access-jwt-assertion': validMissingJwt } }), { ...env, CF_ACCESS_AUD: '' }, { fetchImpl: jwksFetch, nowSec })).reason,
      'access_unconfigured',
    );
    assert.equal(
      (await verifyCfAccessJwt(new Request('https://admin.hearthcade.com/', { headers: { 'cf-access-jwt-assertion': validMissingJwt } }), { ...env, CF_ACCESS_TEAM_DOMAIN: '' }, { fetchImpl: jwksFetch, nowSec })).reason,
      'access_unconfigured',
    );
    assert.equal(
      (await verifyCfAccessJwt(new Request('https://admin.hearthcade.com/', { headers: { 'cf-access-jwt-assertion': validMissingJwt } }), { ...env, ADMIN_EMAILS: '' }, { fetchImpl: jwksFetch, nowSec })).reason,
      'identity_allowlist_unconfigured',
    );

    // Zero extra users were created across all failed attempts
    assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM users').get().n, baseCount + 1);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('Explicit __Host-gcp_admin session cookie takes precedence over Access JWT and never inherits Access SSO MFA', async () => {
  globalThis.__HC_STAGE__ = 'production';
  resetCfAccessJwksCache();
  const env = makeProdEnv();
  const t = Date.now();
  env.DB.sql.prepare(
    "INSERT INTO users (id, email, name, pw_hash, role, status, totp_enabled_at, created_at) VALUES ('u_adm_1', ?, 'Admin One', '', 'admin', 'active', ?, ?)",
  ).run(ADMIN_EMAIL, t, t);
  env.DB.sql.prepare(
    "INSERT INTO users (id, email, name, pw_hash, role, status, totp_enabled_at, created_at) VALUES ('u_adm_2', 'second-admin@example.com', 'Admin Two', '', 'admin', 'active', ?, ?)",
  ).run(t, t);

  const tok2NoMfa = 'prod_admin2_cookie_without_mfa_0123456789';
  const tok1NoMfa = 'prod_admin1_cookie_without_mfa_0123456789';
  env.DB.sql.prepare(
    "INSERT INTO sessions (id, user_id, created_at, expires_at, mfa_at, site) VALUES (?, 'u_adm_2', ?, ?, NULL, 'admin')",
  ).run(await sha256(tok2NoMfa), t, t + 3600_000);
  env.DB.sql.prepare(
    "INSERT INTO sessions (id, user_id, created_at, expires_at, mfa_at, site) VALUES (?, 'u_adm_1', ?, ?, NULL, 'admin')",
  ).run(await sha256(tok1NoMfa), t, t + 3600_000);

  const { pubJwk, signJwt } = await makeKeypair('prod-k4');
  const nowSec = Math.floor(Date.now() / 1000);
  const jwtForAdm1 = await signJwt({
    iss: `https://${PROD_TEAM_DOMAIN}`,
    aud: [PROD_AUD],
    exp: nowSec + 600,
    iat: nowSec,
    email: ADMIN_EMAIL,
  });

  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url, init) => {
      if (String(url) === `https://${PROD_TEAM_DOMAIN}/cdn-cgi/access/certs`) {
        return new Response(JSON.stringify({ keys: [pubJwk] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return origFetch(url, init);
    };

    // 1. Cookie for Admin Two wins over Access JWT for Admin One
    const meRes = await worker.fetch(new Request('https://admin.hearthcade.com/api/me', {
      headers: {
        cookie: `__Host-gcp_admin=${tok2NoMfa}`,
        'cf-access-jwt-assertion': jwtForAdm1,
      },
    }), env, CTX);
    assert.equal(meRes.status, 200);
    assert.equal((await meRes.json()).user?.id, 'u_adm_2', 'explicit __Host-gcp_admin cookie must take precedence');

    // 2. Cookie session without mfa_at (different admin) does NOT inherit Access SSO MFA
    const ov2 = await worker.fetch(new Request('https://admin.hearthcade.com/api/admin/overview', {
      headers: {
        cookie: `__Host-gcp_admin=${tok2NoMfa}`,
        'cf-access-jwt-assertion': jwtForAdm1,
      },
    }), env, CTX);
    assert.equal(ov2.status, 403);
    assert.equal((await ov2.json()).code, 'mfa_required');

    // 3. Cookie session without mfa_at (SAME email as Access JWT!) STILL does NOT inherit Access SSO MFA
    const ov1 = await worker.fetch(new Request('https://admin.hearthcade.com/api/admin/overview', {
      headers: {
        cookie: `__Host-gcp_admin=${tok1NoMfa}`,
        'cf-access-jwt-assertion': jwtForAdm1,
      },
    }), env, CTX);
    assert.equal(ov1.status, 403);
    assert.equal((await ov1.json()).code, 'mfa_required');

    // 4. Stale/expired cookie falls through cleanly to Access SSO (200)
    const staleOv = await worker.fetch(new Request('https://admin.hearthcade.com/api/admin/overview', {
      headers: {
        cookie: '__Host-gcp_admin=stale_deleted_cookie_0123456789abcdef',
        'cf-access-jwt-assertion': jwtForAdm1,
      },
    }), env, CTX);
    assert.equal(staleOv.status, 200);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('Logout returns /cdn-cgi/access/logout when authenticated via Access SSO, preserves CSRF checks, and omits logout_url on cookie-only logout', async () => {
  globalThis.__HC_STAGE__ = 'production';
  resetCfAccessJwksCache();
  const env = makeProdEnv();
  const t = Date.now();
  env.DB.sql.prepare(
    "INSERT INTO users (id, email, name, pw_hash, role, status, totp_enabled_at, created_at) VALUES ('u_adm_out', ?, 'Admin Out', '', 'admin', 'active', ?, ?)",
  ).run(ADMIN_EMAIL, t, t);
  const cookieTok = 'prod_admin_logout_cookie_0123456789abcdef';
  env.DB.sql.prepare(
    "INSERT INTO sessions (id, user_id, created_at, expires_at, mfa_at, site) VALUES (?, 'u_adm_out', ?, ?, ?, 'admin')",
  ).run(await sha256(cookieTok), t, t + 3600_000, t);

  const { pubJwk, signJwt } = await makeKeypair('prod-k5');
  const nowSec = Math.floor(Date.now() / 1000);
  const jwt = await signJwt({
    iss: `https://${PROD_TEAM_DOMAIN}`,
    aud: [PROD_AUD],
    exp: nowSec + 600,
    iat: nowSec,
    email: ADMIN_EMAIL,
  });

  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url, init) => {
      if (String(url) === `https://${PROD_TEAM_DOMAIN}/cdn-cgi/access/certs`) {
        return new Response(JSON.stringify({ keys: [pubJwk] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return origFetch(url, init);
    };

    // 1. Access SSO logout returns logout_url: '/cdn-cgi/access/logout' (both /api and /api/v1)
    const ssoOut = await worker.fetch(new Request('https://admin.hearthcade.com/api/auth/logout', {
      method: 'POST',
      headers: {
        origin: 'https://admin.hearthcade.com',
        'sec-fetch-site': 'same-origin',
        'cf-access-jwt-assertion': jwt,
      },
    }), env, CTX);
    assert.equal(ssoOut.status, 200);
    assert.deepEqual(await ssoOut.json(), { ok: true, logout_url: '/cdn-cgi/access/logout' });
    assert.match(ssoOut.headers.get('set-cookie') || '', /^__Host-gcp_admin=;/);

    const ssoOutV1 = await worker.fetch(new Request('https://admin.hearthcade.com/api/v1/auth/logout', {
      method: 'POST',
      headers: {
        origin: 'https://admin.hearthcade.com',
        'sec-fetch-site': 'same-origin',
        'cf-access-jwt-assertion': jwt,
      },
    }), env, CTX);
    assert.equal(ssoOutV1.status, 200);
    const v1Body = await ssoOutV1.json();
    assert.equal(v1Body.data?.logout_url, '/cdn-cgi/access/logout');

    // 2. Explicit cookie-only logout returns { ok: true } without logout_url
    const cookieOut = await worker.fetch(new Request('https://admin.hearthcade.com/api/auth/logout', {
      method: 'POST',
      headers: {
        origin: 'https://admin.hearthcade.com',
        'sec-fetch-site': 'same-origin',
        cookie: `__Host-gcp_admin=${cookieTok}`,
      },
    }), env, CTX);
    assert.equal(cookieOut.status, 200);
    assert.deepEqual(await cookieOut.json(), { ok: true });

    // 3. Cross-site CSRF still refused under Access SSO
    const csrfPut = await worker.fetch(new Request('https://admin.hearthcade.com/api/admin/settings', {
      method: 'PUT',
      headers: {
        origin: 'https://evil.example',
        'sec-fetch-site': 'cross-site',
        'content-type': 'application/json',
        'cf-access-jwt-assertion': jwt,
      },
      body: JSON.stringify({ min_paid_price_cents: 500 }),
    }), env, CTX);
    assert.equal(csrfPut.status, 403);
    assert.equal((await csrfPut.json()).code, 'csrf');
  } finally {
    globalThis.fetch = origFetch;
  }

  // Static sanity checks: src/cf-access.ts has ZERO sandbox imports/symbols; frontend handles logout_url via location.assign
  const cfAccessSrc = readFileSync(new URL('../src/cf-access.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(cfAccessSrc, /\b(?:from|import)\s*\(?['"][^'"]*sandbox/i, 'src/cf-access.ts must have zero imports from src/sandbox/*');
  assert.doesNotMatch(cfAccessSrc, /SANDBOX_ADMIN_EMAILS|CF_ACCESS_SERVICE_CLIENT_ID|u_sbx_access_|common_name/);
  const mainTsx = readFileSync(new URL('../web/src/main.tsx', import.meta.url), 'utf8');
  assert.match(mainTsx, /\/cdn-cgi\/access\/logout/);
  assert.match(mainTsx, /location\.assign\(res\.logout_url\)/);
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { register } from 'node:module';
import { readApiSources } from './helpers/read-api-sources.mjs';

register('./ts-hook.mjs', import.meta.url);

const {
  resolveSiteOrigins,
  siteOfUrl,
  siteOfPath,
  mapPathForSite,
  siteRedirectUrl,
} = await import('../src/sites.ts');
const { sessionCookies, sessionToken } = await import('../src/auth.ts');
const { creatorHomePage, creatorRobotsTxt, adminRobotsTxt, staticPage, injectMeta } = await import('../src/seo.ts');
const { verifyRegistration, verifyAssertion } = await import('../src/passkey.ts');

function b64u(bytes) {
  return Buffer.from(bytes).toString('base64url');
}

function encodeCoseEc2(x, y) {
  // Minimal deterministic CBOR map { 1: 2, 3: -7, -1: 1, -2: x(32), -3: y(32) }
  return Buffer.concat([
    Buffer.from([0xa5]), // map(5)
    Buffer.from([0x01, 0x02]), // 1: 2 (EC2)
    Buffer.from([0x03, 0x26]), // 3: -7 (ES256)
    Buffer.from([0x20, 0x01]), // -1: 1 (P-256)
    Buffer.from([0x21, 0x58, 0x20]), Buffer.from(x), // -2: bstr(32)
    Buffer.from([0x22, 0x58, 0x20]), Buffer.from(y), // -3: bstr(32)
  ]);
}

async function makeAttestationCredential({ rpId, origin, challenge }) {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', kp.publicKey);
  const x = Buffer.from(jwk.x, 'base64url');
  const y = Buffer.from(jwk.y, 'base64url');
  const coseKey = encodeCoseEc2(x, y);
  const rpIdHash = Buffer.from(await crypto.subtle.digest('SHA-256', Buffer.from(rpId)));
  const credId = Buffer.from(crypto.getRandomValues(new Uint8Array(16)));
  const credIdLen = Buffer.alloc(2);
  credIdLen.writeUInt16BE(credId.length, 0);
  const authData = Buffer.concat([
    rpIdHash,
    Buffer.from([0x45]), // UP (0x01) | UV (0x04) | AT (0x40)
    Buffer.from([0x00, 0x00, 0x00, 0x01]),
    Buffer.alloc(16, 0), // aaguid
    credIdLen,
    credId,
    coseKey,
  ]);
  const clientDataJSON = Buffer.from(
    JSON.stringify({ type: 'webauthn.create', challenge, origin, crossOrigin: false }),
  );
  // Minimal CBOR { "fmt": "none", "attStmt": {}, "authData": bstr(authData) }
  const lenBytes = authData.length < 256
    ? Buffer.from([0x58, authData.length])
    : Buffer.from([0x59, (authData.length >> 8) & 0xff, authData.length & 0xff]);
  const attestationObject = Buffer.concat([
    Buffer.from([0xa3]),
    Buffer.from([0x63]), Buffer.from('fmt'), Buffer.from([0x64]), Buffer.from('none'),
    Buffer.from([0x67]), Buffer.from('attStmt'), Buffer.from([0xa0]),
    Buffer.from([0x68]), Buffer.from('authData'), lenBytes, authData,
  ]);
  return {
    kp,
    credId,
    cred: {
      id: b64u(credId),
      rawId: b64u(credId),
      type: 'public-key',
      response: {
        clientDataJSON: b64u(clientDataJSON),
        attestationObject: b64u(attestationObject),
      },
    },
  };
}

async function makeAssertionCredential({ kp, credId, rpId, origin, challenge, signCount = 2 }) {
  const rpIdHash = Buffer.from(await crypto.subtle.digest('SHA-256', Buffer.from(rpId)));
  const counter = Buffer.alloc(4);
  counter.writeUInt32BE(signCount, 0);
  const authData = Buffer.concat([rpIdHash, Buffer.from([0x05]), counter]);
  const clientDataJSON = Buffer.from(
    JSON.stringify({ type: 'webauthn.get', challenge, origin, crossOrigin: false }),
  );
  const clientHash = Buffer.from(await crypto.subtle.digest('SHA-256', clientDataJSON));
  const signed = Buffer.concat([authData, clientHash]);
  const rawSig = Buffer.from(
    await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, signed),
  );
  // Convert IEEE P1363 (r||s) to ASN.1 DER
  const trim = (buf) => {
    let i = 0;
    while (i < buf.length - 1 && buf[i] === 0) i++;
    let out = buf.subarray(i);
    if (out[0] & 0x80) out = Buffer.concat([Buffer.from([0x00]), out]);
    return out;
  };
  const r = trim(rawSig.subarray(0, 32));
  const s = trim(rawSig.subarray(32, 64));
  const seq = Buffer.concat([
    Buffer.from([0x02, r.length]), r,
    Buffer.from([0x02, s.length]), s,
  ]);
  const derSig = Buffer.concat([Buffer.from([0x30, seq.length]), seq]);
  return {
    id: b64u(credId),
    rawId: b64u(credId),
    type: 'public-key',
    response: {
      authenticatorData: b64u(authData),
      clientDataJSON: b64u(clientDataJSON),
      signature: b64u(derSig),
    },
  };
}

describe('multi-subdomain routing (src/sites.ts)', () => {
  const prodEnv = {
    PUBLIC_ORIGIN: 'https://hearthcade.com',
    CREATOR_ORIGIN: 'https://creator.hearthcade.com',
    ADMIN_ORIGIN: 'https://admin.hearthcade.com',
  };
  const prodOrigins = resolveSiteOrigins(prodEnv, new URL('https://hearthcade.com/'));

  it('resolves production origins and rootDomain', () => {
    assert.deepEqual(prodOrigins, {
      play: 'https://hearthcade.com',
      creator: 'https://creator.hearthcade.com',
      admin: 'https://admin.hearthcade.com',
      split: true,
      rootDomain: '.hearthcade.com',
    });
  });

  it('resolves local dev subdomain origins (localhost / creator.localhost / admin.localhost)', () => {
    const local = resolveSiteOrigins(
      { DEPLOY_DRIVER: 'local' },
      new URL('http://creator.localhost:8787/console'),
    );
    assert.deepEqual(local, {
      play: 'http://localhost:8787',
      creator: 'http://creator.localhost:8787',
      admin: 'http://admin.localhost:8787',
      split: true,
      rootDomain: null,
    });
  });

  it('keeps 127.0.0.1 single-origin without splitting', () => {
    const loop = resolveSiteOrigins(
      { DEPLOY_DRIVER: 'local' },
      new URL('http://127.0.0.1:8787/'),
    );
    assert.equal(loop.split, false);
    assert.equal(loop.play, 'http://127.0.0.1:8787');
    assert.equal(loop.creator, 'http://127.0.0.1:8787');
    assert.equal(loop.admin, 'http://127.0.0.1:8787');
  });

  it('classifies URLs by site', () => {
    assert.equal(siteOfUrl(new URL('https://hearthcade.com/'), prodOrigins), 'play');
    assert.equal(siteOfUrl(new URL('https://creator.hearthcade.com/'), prodOrigins), 'creator');
    assert.equal(siteOfUrl(new URL('https://admin.hearthcade.com/'), prodOrigins), 'admin');
    assert.equal(siteOfUrl(new URL('https://www.hearthcade.com/'), prodOrigins), 'other');
  });

  it('classifies paths accurately including /creator/:id vs /creator-store and admin subpaths', () => {
    assert.equal(siteOfPath('/creator/alice', 'play'), 'play');
    assert.equal(siteOfPath('/g/abc', 'play'), 'play');
    assert.equal(siteOfPath('/creator-store', 'play'), 'creator');
    assert.equal(siteOfPath('/console', 'play'), 'creator');
    assert.equal(siteOfPath('/create', 'play'), 'creator');
    assert.equal(siteOfPath('/docs/sdk', 'play'), 'creator');
    assert.equal(siteOfPath('/team', 'play'), 'creator');
    assert.equal(siteOfPath('/license', 'play'), 'creator');
    assert.equal(siteOfPath('/workbench/proj', 'play'), 'creator');
    assert.equal(siteOfPath('/admin/users', 'play'), 'admin');
    assert.equal(siteOfPath('/claim-admin', 'play'), 'admin');
    assert.equal(siteOfPath('/users', 'admin'), 'admin');
    assert.equal(siteOfPath('/games', 'admin'), 'admin');
    assert.equal(siteOfPath('/games', 'play'), 'play');
    assert.equal(siteOfPath('/login', 'creator'), 'shared');
    assert.equal(siteOfPath('/account', 'admin'), 'shared');
    // one copy of the legal pages and help, on the play site
    assert.equal(siteOfPath('/legal/terms', 'creator'), 'play');
    assert.equal(siteOfPath('/support', 'admin'), 'play');
    assert.equal(siteOfPath('/', 'creator'), 'creator');
  });

  it('maps cross-subdomain paths cleanly', () => {
    assert.equal(mapPathForSite('/', 'creator'), '/');
    assert.equal(mapPathForSite('/create', 'creator'), '/create');
    assert.equal(mapPathForSite('/workbench', 'creator'), '/console/workbench');
    assert.equal(mapPathForSite('/admin', 'admin'), '/');
    assert.equal(mapPathForSite('/admin/users', 'admin'), '/users');
    assert.equal(mapPathForSite('/console', 'creator'), '/console');
  });

  it('computes cross-subdomain redirect URLs and respects shared & root paths', () => {
    assert.equal(
      siteRedirectUrl(new URL('https://creator.hearthcade.com/legal/privacy'), prodOrigins),
      'https://hearthcade.com/legal/privacy',
    );
    assert.equal(
      siteRedirectUrl(new URL('https://creator.hearthcade.com/support'), prodOrigins),
      'https://hearthcade.com/support',
    );
    assert.equal(siteRedirectUrl(new URL('https://hearthcade.com/legal/terms'), prodOrigins), null);
    assert.equal(
      siteRedirectUrl(new URL('https://hearthcade.com/console?tab=1'), prodOrigins),
      'https://creator.hearthcade.com/console?tab=1',
    );
    assert.equal(
      siteRedirectUrl(new URL('https://hearthcade.com/create'), prodOrigins),
      'https://creator.hearthcade.com/create',
    );
    assert.equal(
      siteRedirectUrl(new URL('https://hearthcade.com/admin/users'), prodOrigins),
      null,
    );
    assert.equal(
      siteRedirectUrl(new URL('https://www.hearthcade.com/admin'), prodOrigins),
      'https://hearthcade.com/admin',
    );
    assert.equal(
      siteRedirectUrl(new URL('https://creator.hearthcade.com/g/game-1'), prodOrigins),
      'https://hearthcade.com/g/game-1',
    );
    assert.equal(
      siteRedirectUrl(new URL('https://creator.hearthcade.com/library'), prodOrigins),
      'https://hearthcade.com/library',
    );
    assert.equal(
      siteRedirectUrl(new URL('https://admin.hearthcade.com/clip/clp_123456'), prodOrigins),
      'https://hearthcade.com/clip/clp_123456',
    );
    assert.equal(
      siteRedirectUrl(new URL('https://creator.hearthcade.com/nonexistent-page-xyz'), prodOrigins),
      null,
    );
    assert.equal(
      siteRedirectUrl(new URL('https://admin.hearthcade.com/nonexistent-page-xyz'), prodOrigins),
      null,
    );
    assert.equal(
      siteRedirectUrl(new URL('https://www.hearthcade.com/console'), prodOrigins),
      'https://creator.hearthcade.com/console',
    );
    assert.equal(
      siteRedirectUrl(new URL('https://www.hearthcade.com/login'), prodOrigins),
      'https://hearthcade.com/login',
    );
    assert.equal(
      siteRedirectUrl(new URL('https://creator.hearthcade.com/'), prodOrigins),
      null,
    );
    assert.equal(
      siteRedirectUrl(new URL('https://creator.hearthcade.com/create/?from=play'), prodOrigins),
      null,
    );
    assert.equal(
      siteRedirectUrl(new URL('https://creator.hearthcade.com/login'), prodOrigins),
      null,
    );
    assert.equal(
      siteRedirectUrl(new URL('https://hearthcade.com/creator/alice'), prodOrigins),
      null,
    );
    // HTTP requests on known subdomains preserve their host instead of misrouting to Play root
    assert.equal(
      siteRedirectUrl(new URL('http://hearthcade.com/'), prodOrigins),
      'https://hearthcade.com/',
    );
    assert.equal(
      siteRedirectUrl(new URL('http://creator.hearthcade.com/'), prodOrigins),
      'https://creator.hearthcade.com/',
    );
    assert.equal(
      siteRedirectUrl(new URL('http://creator.hearthcade.com/login?next=/console'), prodOrigins),
      'https://creator.hearthcade.com/login?next=/console',
    );
    assert.equal(
      siteRedirectUrl(new URL('http://creator.hearthcade.com/docs'), prodOrigins),
      'https://creator.hearthcade.com/docs',
    );
    assert.equal(
      siteRedirectUrl(new URL('http://creator.hearthcade.com/legal/terms'), prodOrigins),
      'https://hearthcade.com/legal/terms',
    );
    assert.equal(
      siteRedirectUrl(new URL('http://creator.hearthcade.com/admin'), prodOrigins),
      'https://hearthcade.com/admin',
    );
    assert.equal(
      siteRedirectUrl(new URL('http://admin.hearthcade.com/'), prodOrigins),
      'https://admin.hearthcade.com/',
    );
    assert.equal(
      siteRedirectUrl(new URL('http://admin.hearthcade.com/login'), prodOrigins),
      'https://admin.hearthcade.com/login',
    );
  });
});

describe('cross-subdomain session cookies (src/auth.ts)', () => {
  it('sets __Secure-gcp_session with Domain=.hearthcade.com and clears legacy __Host-gcp_session over HTTPS', () => {
    const req = new Request('https://hearthcade.com/api/auth/login');
    const cookies = sessionCookies(
      {
        PUBLIC_ORIGIN: 'https://hearthcade.com',
        CREATOR_ORIGIN: 'https://creator.hearthcade.com',
        ADMIN_ORIGIN: 'https://admin.hearthcade.com',
      },
      req,
      'tok123',
      3600,
    );
    assert.equal(cookies.length, 2);
    assert.match(cookies[0], /^__Secure-gcp_session=tok123;/);
    assert.match(cookies[0], /Domain=\.hearthcade\.com/);
    assert.match(cookies[0], /Secure/);
    assert.match(cookies[0], /HttpOnly/);
    assert.match(cookies[0], /SameSite=Lax/);
    assert.match(cookies[1], /^__Host-gcp_session=;/);
    assert.match(cookies[1], /Max-Age=0/);
  });

  it('uses host-only cookie on localhost HTTP without Secure flag', () => {
    const req = new Request('http://creator.localhost:8787/api/auth/login');
    const cookies = sessionCookies({ DEPLOY_DRIVER: 'local' }, req, 'localtok', 3600);
    assert.equal(cookies.length, 1);
    assert.match(cookies[0], /^gcp_session=localtok;/);
    assert.doesNotMatch(cookies[0], /Domain=/);
    assert.doesNotMatch(cookies[0], /Secure/);
  });

  it('reads __Secure-gcp_session first and falls back to legacy __Host-gcp_session', () => {
    const r1 = new Request('https://creator.hearthcade.com/api/me', {
      headers: { Cookie: '__Host-gcp_session=old; __Secure-gcp_session=newtok' },
    });
    assert.equal(sessionToken(r1), 'newtok');

    const r2 = new Request('https://hearthcade.com/api/me', {
      headers: { Cookie: '__Host-gcp_session=legacytok' },
    });
    assert.equal(sessionToken(r2), 'legacytok');
  });

  it('isolates admin sessions to a host-only SameSite=Strict __Host-gcp_admin cookie', () => {
    const req = new Request('https://admin.hearthcade.com/api/auth/login');
    const cookies = sessionCookies(
      {
        PUBLIC_ORIGIN: 'https://hearthcade.com',
        CREATOR_ORIGIN: 'https://creator.hearthcade.com',
        ADMIN_ORIGIN: 'https://admin.hearthcade.com',
      },
      req,
      'admintok',
      12 * 3600,
      'admin',
    );
    assert.equal(cookies.length, 1);
    assert.match(cookies[0], /^__Host-gcp_admin=admintok;/);
    assert.doesNotMatch(cookies[0], /Domain=/i);
    assert.match(cookies[0], /SameSite=Strict/);
    assert.match(cookies[0], /Secure/);
    assert.match(cookies[0], /HttpOnly/);

    const withSharedOnly = new Request('https://admin.hearthcade.com/api/me', {
      headers: { Cookie: '__Secure-gcp_session=playtok; __Host-gcp_session=oldtok' },
    });
    assert.equal(sessionToken(withSharedOnly, 'admin'), null);

    const withAdminCookie = new Request('https://admin.hearthcade.com/api/me', {
      headers: { Cookie: '__Secure-gcp_session=playtok; __Host-gcp_admin=admintok' },
    });
    assert.equal(sessionToken(withAdminCookie, 'admin'), 'admintok');
  });
});

describe('cross-subdomain passkeys (src/passkey.ts)', () => {
  const origins = [
    'https://hearthcade.com',
    'https://creator.hearthcade.com',
    'https://admin.hearthcade.com',
  ];

  it('verifies registration and assertion from creator subdomain using shared rpId', async () => {
    const challenge = b64u(crypto.getRandomValues(new Uint8Array(16)));
    const { kp, credId, cred } = await makeAttestationCredential({
      rpId: 'hearthcade.com',
      origin: 'https://creator.hearthcade.com',
      challenge,
    });
    const reg = await verifyRegistration(cred, { challenge, origin: origins, rpId: 'hearthcade.com' });
    assert.equal(reg.id, b64u(credId));

    const ch2 = b64u(crypto.getRandomValues(new Uint8Array(16)));
    const assertCred = await makeAssertionCredential({
      kp,
      credId,
      rpId: 'hearthcade.com',
      origin: 'https://admin.hearthcade.com',
      challenge: ch2,
      signCount: 5,
    });
    const nextCounter = await verifyAssertion(
      assertCred,
      { jwk: reg.jwk, alg: reg.alg, counter: reg.counter },
      { challenge: ch2, origin: origins, rpId: 'hearthcade.com' },
    );
    assert.equal(nextCounter, 5);
  });

  it('rejects untrusted origin outside allowlist', async () => {
    const challenge = b64u(crypto.getRandomValues(new Uint8Array(16)));
    const { cred } = await makeAttestationCredential({
      rpId: 'hearthcade.com',
      origin: 'https://evil.hearthcade.com',
      challenge,
    });
    await assert.rejects(
      () => verifyRegistration(cred, { challenge, origin: origins, rpId: 'hearthcade.com' }),
      /origin/i,
    );
  });
});

describe('creator & admin SEO helpers (src/seo.ts)', () => {
  it('generates distinct robots.txt for creator and admin', () => {
    const c = creatorRobotsTxt('https://creator.hearthcade.com');
    assert.match(c, /Allow: \//);
    assert.match(c, /Disallow: \/console/);
    assert.match(c, /Sitemap: https:\/\/creator\.hearthcade\.com\/sitemap\.xml/);

    const a = adminRobotsTxt();
    assert.match(a, /Disallow: \//);
  });

  it('keeps public Docs and Creator landing metadata on the creator origin', () => {
    const meta = staticPage('https://creator.hearthcade.com', 'HearthCade', '/docs');
    assert.equal(meta.path, '/docs');
    assert.notEqual(meta.noindex, true);
    assert.match(meta.title, /HearthCade/);
    const html = injectMeta(
      '<!doctype html><html><head><title>X</title><meta name="description" content="D"></head><body><div id="root"></div></body></html>',
      'https://creator.hearthcade.com',
      meta,
    );
    assert.match(html, /<link rel="canonical" href="https:\/\/creator\.hearthcade\.com\/docs">/);
    assert.match(html, /<link rel="alternate" type="text\/plain" title="Summary for language models" href="https:\/\/hearthcade\.com\/llms\.txt">/);

    for (const p of ['/', '/create']) {
      const lm = creatorHomePage('https://creator.hearthcade.com', 'HearthCade', p);
      assert.equal(lm.path, p);
      assert.notEqual(lm.noindex, true);
      const lhtml = injectMeta(
        '<!doctype html><html><head><title>X</title><meta name="description" content="D"></head><body><div id="root"></div></body></html>',
        'https://creator.hearthcade.com',
        lm,
      );
      assert.match(lhtml, /<link rel="canonical" href="https:\/\/creator\.hearthcade\.com\/">/);
      assert.match(lhtml, /<link rel="alternate" type="text\/plain" title="Summary for language models" href="https:\/\/hearthcade\.com\/llms\.txt">/);
    }
  });
});

describe('worker asset passthrough and SPA route completeness', () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const indexTs = readFileSync(resolve(root, 'src/index.ts'), 'utf8');
  const mainTsx = readFileSync(resolve(root, 'web/src/main.tsx'), 'utf8');
  const routeSkeletonTsx = readFileSync(resolve(root, 'web/src/route-skeleton.tsx'), 'utf8');

  const extractRegex = (name) => {
    const m = indexTs.match(new RegExp(`const ${name}\\s*=\\s*(\\/[^;]+\\/[a-z]*);`));
    assert.ok(m, `Expected regex ${name} in src/index.ts`);
    return eval(m[1]);
  };

  it('keeps static assets (/acp-icons, /cli, /offline.html) from cross-subdomain redirects', () => {
    const MACHINE_PATHS = extractRegex('MACHINE_PATHS');
    const NON_PAGE_PATHS = extractRegex('NON_PAGE_PATHS');
    const origins = resolveSiteOrigins(
      {
        PUBLIC_ORIGIN: 'https://hearthcade.com',
        CREATOR_ORIGIN: 'https://creator.hearthcade.com',
        ADMIN_ORIGIN: 'https://admin.hearthcade.com',
      },
      new URL('https://creator.hearthcade.com/'),
    );
    const shouldBypassRedirect = (path) => {
      if (MACHINE_PATHS.test(path)) return true;
      if (NON_PAGE_PATHS.test(path)) return true;
      return siteRedirectUrl(new URL(`https://creator.hearthcade.com${path}`), origins) === null;
    };
    for (const p of [
      '/acp-icons/claude-acp.svg',
      '/cli/github-action.yml',
      '/cli/hearthcade.mjs',
      '/cli/sync.mjs',
      '/offline.html',
      '/google0123456789abcdef.html',
    ]) {
      assert.equal(shouldBypassRedirect(p), true, `Expected ${p} not to redirect`);
    }
  });

  it('registers all Play/Creator/Admin routes in both SPA and Worker path allowlists', () => {
    const PLAY_PATHS = extractRegex('PLAY_PATHS');
    const CREATOR_PATHS = extractRegex('CREATOR_PATHS');
    const ADMIN_PATHS = extractRegex('ADMIN_PATHS');

    for (const r of [
      '/library', '/purchases', '/gifts', '/browse', '/categories', '/queue',
      '/redeem', '/collections', '/clips', '/tv', '/jams', '/download', '/device',
    ]) {
      assert.ok(mainTsx.includes(`path === '${r}'`), `Expected PlayRoutes in main.tsx to handle ${r}`);
      assert.ok(PLAY_PATHS.test(r), `Expected PLAY_PATHS to match ${r}`);
    }
    for (const r of [
      '/account', '/login', '/signup', '/legal/terms',
      '/c/puzzle', '/g/demo', '/creator/u1', '/u/u1', '/playtest/abc123',
      '/clip/clp_abc123', '/collections/list-1', '/bundles/bundle-1', '/jams/jam-1',
    ]) {
      assert.ok(PLAY_PATHS.test(r), `Expected PLAY_PATHS to match ${r}`);
    }
    assert.equal(PLAY_PATHS.test('/settings'), false);
    assert.equal(PLAY_PATHS.test('/admin'), false);
    assert.equal(PLAY_PATHS.test('/browse/nonexistent'), false);
    assert.equal(PLAY_PATHS.test('/legal/nonexistent'), false);
    assert.equal(PLAY_PATHS.test('/categories/extra'), false);
    assert.equal(PLAY_PATHS.test('/g/demo/extra'), false);
    assert.equal(PLAY_PATHS.test('/jams/jam-1/judge'), true);
    assert.equal(PLAY_PATHS.test('/jams/jam-1/other'), false);

    for (const r of [
      '/', '/create', '/console', '/console/workbench', '/workbench', '/console/earnings',
      '/console/p/p1', '/console/projects/p1', '/console/p/p1/selling',
      '/console/p/p1/community', '/console/p/p1/analytics', '/console/p/p1/team',
      '/creator-store', '/creator-store/demo', '/docs', '/docs/guide/github-action', '/license',
      '/team', '/team/p1', '/device', '/account', '/login', '/signup',
    ]) {
      assert.ok(CREATOR_PATHS.test(r), `Expected CREATOR_PATHS to match ${r}`);
    }
    assert.equal(CREATOR_PATHS.test('/admin'), false);
    assert.equal(CREATOR_PATHS.test('/docs/missing'), false);
    assert.equal(CREATOR_PATHS.test('/create/extra'), false);
    assert.equal(CREATOR_PATHS.test('/console/nonexistent'), false);
    assert.match(mainTsx, /const toConsole = isCreatorHome && !!user;/);
    assert.match(mainTsx, /if \(isLanding\) return <Creators \/>;/);

    for (const r of [
      '/', '/overview', '/settings', '/users', '/games', '/money', '/reports',
      '/admin', '/admin/overview', '/admin/users', '/claim-admin',
      '/login', '/account',
    ]) {
      assert.ok(ADMIN_PATHS.test(r), `Expected ADMIN_PATHS to match ${r}`);
    }
    assert.equal(ADMIN_PATHS.test('/device'), false);
    assert.equal(ADMIN_PATHS.test('/admin/nonexistent'), false);
    assert.equal(ADMIN_PATHS.test('/users/extra'), false);
  });

  it('aligns creator root skeleton and PlayShell creator links with signed-in free-game routing', () => {
    // Signed-in users on creator / redirect straight to /console (toConsole = isCreatorHome && !!user),
    // so RouteSkeleton must only render CreatorsSkeleton on / for logged-out visitors (!user) and on /create.
    assert.match(
      routeSkeletonTsx,
      /if \(path === '\/create' \|\| \(path === '\/' && !user\)\) return <L from=\{Creators\} to=\{\(x\) => <x\.CreatorsSkeleton \/>\} \/>;/,
    );
    assert.doesNotMatch(routeSkeletonTsx, /path === '\/' && !\(user\?\.creator \|\| user\?\.team\)/);

    // PlayShell links must not send signed-in non-makers to creator '/' (which redirects to /console).
    assert.doesNotMatch(
      mainTsx,
      /siteUrl\('creator',\s*user\??\.makes_games \|\| user\??\.creator \|\| user\??\.team \? '\/console' : '\/'\)/,
    );
    assert.match(
      mainTsx,
      /id:\s*'p-creator'[^}]*href:\s*siteUrl\('creator',\s*!user \? '\/' : isCreator \? '\/console' : '\/create'\)/,
    );
    assert.match(
      mainTsx,
      /href=\{siteUrl\('creator',\s*isCreator \? '\/console' : '\/create'\)\}/,
    );
    assert.match(
      mainTsx,
      /href=\{siteUrl\('creator',\s*user \? '\/create' : '\/'\)\}/,
    );
  });
});

describe('console upload link on the creator site', () => {
  // console-deploy.ts imports cloudflare: modules, so this reads the source.
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const deploy = readFileSync(resolve(root, 'src/console-deploy.ts'), 'utf8');
  const api = readApiSources(root);
  it('points the page at its own origin and the CLI at the play origin', () => {
    assert.match(deploy, /consoleUploadUrl\(env: Env, origin: string, u: User, p: Project, pageOrigin: string = origin\)/);
    assert.match(deploy, /base = `\$\{pageOrigin\}\/api\/upload\/\$\{t\}`/);
    assert.match(deploy, /cli = `\$\{origin\}\/api\/upload\/\$\{t\}`/);
    assert.match(deploy, /hearthcade-sync\.mjs \. "\$\{cli\}"/);
  });
  it('the upload-url route passes the request origin', () => {
    assert.match(api, /consoleUploadUrl\(c\.env, c\.get\('origin'\), u, p, c\.get\('reqOrigin'\)/);
  });
});

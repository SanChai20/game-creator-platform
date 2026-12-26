// Track 2 Smoke Module 1: 4-Host Reachability, Static Assets, Anti-Indexing Red Line,
// Security Headers (CSP/HSTS/nosniff/frame-ancestors), Admin Anti-Discovery, Auth Gates,
// Host-Only Cookie Isolation & Prod-Cookie-Shadow Regression Check.
import assert from 'node:assert/strict';
import {
  assertHostOnlyCookies,
  assertNoProdCookieDomain,
  assertNoSetCookie,
  assertRobotsNoindex,
  createSuiteRunner,
  hasFrameAncestors,
  isStrictRobotsDisallowAll,
  parseCsp,
} from './lib.mjs';

export const SUITE_NAME = 'hosts-seo';

export const HOSTS_SEO_CONTRACT = Object.freeze({
  suite: SUITE_NAME,
  requiredRobotsTag: 'noindex, nofollow',
  gscProbePath: '/google0123456789abcdef.html',
  missingSdkPath: '/sdk/nonexistent-smoke.js',
  unknownRoutePath: '/__smoke_nonexistent_page__',
  sdkPath: '/sdk/gcp.js',
  prodShadowCookie: '__Secure-gcp_session=fake_prod_token_should_never_leak; __Secure-gcp_ads=fake_prod_ads',
});

/** Extracts the first fingerprinted /assets/* script or stylesheet href/src from index HTML. */
export function extractAssetPath(html) {
  const m = String(html || '').match(/(?:src|href)=["'](\/assets\/[^"']+\.(?:js|css))["']/i);
  return m ? m[1] : null;
}

export async function runHostsSeo({ config, http, quiet = false }) {
  const r = createSuiteRunner(SUITE_NAME, { quiet });
  const { playOrigin, creatorOrigin, adminOrigin, pluginUiOrigin, gameSampleOrigin } = config;
  const allFourHosts = [
    { name: 'play', origin: playOrigin, entryPath: '/' },
    { name: 'creator', origin: creatorOrigin, entryPath: '/' },
    { name: 'admin', origin: adminOrigin, entryPath: '/' },
    { name: 'plugin-ui', origin: pluginUiOrigin, entryPath: '/plugin-ui/frame' },
  ];

  let playHtml = '';

  // 0. Admin-only Sandbox Entry Gate: anonymous unauthenticated GET / must be blocked with 302 (CF Access) or 403 (Worker gate)
  await r.check('admin-only entry gate: anonymous GET / is blocked (302 Cloudflare Access or 403 Worker gate) across Sandbox hosts', async () => {
    for (const host of allFourHosts) {
      const res = await http.get(`${host.origin}${host.entryPath}`, { anonymous: true, noRetry: true });
      if (res.status === 302) {
        const loc = String(res.header('location') || '');
        assert.match(loc, /^https:\/\/[a-z0-9.-]+\.cloudflareaccess\.com\//i, `anonymous ${host.name} 302 must redirect to Cloudflare Access, got "${loc}"`);
      } else {
        assert.equal(res.status, 403, `anonymous ${host.name} (${host.origin}${host.entryPath}) expected 403 or 302 to Cloudflare Access, got ${res.status}`);
        assertRobotsNoindex(res, `anonymous ${host.name}`);
      }
    }
  });

  // 1. All 4 hosts reachability + X-Robots-Tag + zero prod cookie leaks (authenticated via Sandbox gate header)
  for (const host of allFourHosts) {
    await r.check(`reachability & X-Robots-Tag: ${host.name} (${host.origin}${host.entryPath})`, async () => {
      const res = await http.get(`${host.origin}${host.entryPath}`);
      assert.equal(res.status, 200, `${host.name} expected 200, got ${res.status}`);
      assert.match(String(res.header('content-type') || ''), /text\/html/i, `${host.name} must return HTML`);
      assertRobotsNoindex(res, `${host.name} ${host.entryPath}`);
      assertNoProdCookieDomain(res.setCookies, `${host.name} ${host.entryPath}`);
      if (host.name === 'plugin-ui') {
        assertNoSetCookie(res, 'plugin-ui frame');
      } else {
        // HTML meta must enforce noindex/nofollow and suppress google-site-verification
        assert.match(res.text, /<meta\s+name=["']robots["'][^>]*noindex[^>]*nofollow/i, `${host.name} HTML missing noindex, nofollow meta`);
        assert.ok(!/google-site-verification/i.test(res.text), `${host.name} HTML must never include google-site-verification`);
      }
      if (host.name === 'play') playHtml = res.text;
    });
  }

  // Wildcard game-host probe (*--sandbox.hearthcade.app)
  await r.check(`game-host wildcard isolation: ${gameSampleOrigin}/`, async () => {
    const res = await http.get(`${gameSampleOrigin}/`);
    assert.ok(res.status === 404 || res.status === 200, `expected 404 (unregistered game) or 200, got ${res.status}`);
    assertRobotsNoindex(res, 'game-host probe');
    assertNoSetCookie(res, 'game-host probe');
  });

  // 2. Static assets, /sdk/gcp.js, and 404 no-store on stale /assets/nonexistent.js
  await r.check('static asset (/assets/*) served cleanly from Play', async () => {
    const assetPath = extractAssetPath(playHtml);
    assert.ok(assetPath, 'could not locate any /assets/*.{js,css} link in Play HTML');
    const res = await http.get(`${playOrigin}${assetPath}`);
    assert.equal(res.status, 200, `asset ${assetPath} expected 200, got ${res.status}`);
    assert.ok(!/text\/html/i.test(String(res.header('content-type') || '')), `asset ${assetPath} fell back to HTML`);
    assertNoSetCookie(res, `static asset ${assetPath}`);
    return assetPath;
  });

  await r.check('SDK module (/sdk/gcp.js) served with CORS + CORP', async () => {
    const res = await http.get(`${playOrigin}${HOSTS_SEO_CONTRACT.sdkPath}`);
    assert.equal(res.status, 200, `/sdk/gcp.js expected 200, got ${res.status}`);
    assert.match(String(res.header('content-type') || ''), /javascript/i, '/sdk/gcp.js must be JavaScript');
    assert.equal(res.header('access-control-allow-origin'), '*', '/sdk/gcp.js must allow CORS *');
    assert.equal(res.header('cross-origin-resource-policy'), 'cross-origin', '/sdk/gcp.js must set CORP cross-origin');
    assertRobotsNoindex(res, '/sdk/gcp.js');
  });

  await r.check(`missing SDK module (${HOSTS_SEO_CONTRACT.missingSdkPath}) returns 404 + CORS * + X-Robots-Tag: noindex, nofollow`, async () => {
    const res = await http.get(`${playOrigin}${HOSTS_SEO_CONTRACT.missingSdkPath}`);
    assert.equal(res.status, 404, `missing SDK expected 404, got ${res.status}`);
    assert.equal(res.header('access-control-allow-origin'), '*', 'missing SDK 404 must keep CORS *');
    assertRobotsNoindex(res, 'missing SDK 404');
  });

  await r.check(`unknown SPA route (${HOSTS_SEO_CONTRACT.unknownRoutePath}) returns 404 + Cache-Control: no-store + noindex`, async () => {
    const res = await http.get(`${playOrigin}${HOSTS_SEO_CONTRACT.unknownRoutePath}`);
    assert.equal(res.status, 404, `unknown SPA route expected 404, got ${res.status}`);
    assert.match(String(res.header('cache-control') || ''), /no-store/i, 'unknown SPA route 404 must include Cache-Control: no-store');
    assertRobotsNoindex(res, 'unknown SPA route 404');
  });

  // 3. Anti-indexing red line across ALL 4 hosts: /robots.txt, /sitemap.xml, /google*.html
  for (const host of allFourHosts) {
    await r.check(`anti-indexing /robots.txt Disallow: / on ${host.name}`, async () => {
      const res = await http.get(`${host.origin}/robots.txt`);
      assert.equal(res.status, 200, `${host.name}/robots.txt expected 200, got ${res.status}`);
      assert.match(String(res.header('content-type') || ''), /text\/plain/i, `${host.name}/robots.txt must be text/plain`);
      assert.ok(
        isStrictRobotsDisallowAll(res.text),
        `${host.name}/robots.txt must strictly be User-agent: * + Disallow: / with no Allow/Sitemap, got:\n${res.text.slice(0, 300)}`,
      );
      assertRobotsNoindex(res, `${host.name}/robots.txt`);
      if (host.name === 'plugin-ui') assertNoSetCookie(res, `${host.name}/robots.txt`);
    });
  }

  for (const host of allFourHosts) {
    await r.check(`anti-indexing /sitemap.xml returns 404 on ${host.name}`, async () => {
      const res = await http.get(`${host.origin}/sitemap.xml`);
      assert.equal(res.status, 404, `${host.name}/sitemap.xml expected 404, got ${res.status}`);
      assertRobotsNoindex(res, `${host.name}/sitemap.xml`);
    });
  }

  for (const host of allFourHosts.slice(0, 3)) {
    await r.check(`anti-indexing GSC probe (${HOSTS_SEO_CONTRACT.gscProbePath}) returns 404 on ${host.name}`, async () => {
      const res = await http.get(`${host.origin}${HOSTS_SEO_CONTRACT.gscProbePath}`);
      assert.equal(res.status, 404, `${host.name} GSC probe expected 404, got ${res.status}`);
      assertRobotsNoindex(res, `${host.name} GSC probe`);
    });
  }

  // 4. Security headers: CSP frame-ancestors, X-Frame-Options, X-Content-Type-Options, HSTS, Referrer-Policy
  await r.check('security headers on Admin (frame-ancestors none, DENY, nosniff, HSTS, no-store)', async () => {
    const res = await http.get(`${adminOrigin}/`);
    assert.equal(res.status, 200);
    assert.ok(hasFrameAncestors(res.headers, "'none'"), `Admin CSP must include frame-ancestors 'none', got "${res.header('content-security-policy')}"`);
    assert.equal(String(res.header('x-frame-options') || '').toUpperCase(), 'DENY', 'Admin X-Frame-Options must be DENY');
    assert.equal(String(res.header('x-content-type-options') || '').toLowerCase(), 'nosniff', 'Admin must send X-Content-Type-Options: nosniff');
    assert.equal(String(res.header('referrer-policy') || '').toLowerCase(), 'no-referrer', 'Admin must send Referrer-Policy: no-referrer');
    assert.match(String(res.header('cache-control') || ''), /no-store/i, 'Admin HTML must send Cache-Control: no-store');
    if (adminOrigin.startsWith('https://')) {
      assert.match(String(res.header('strict-transport-security') || ''), /max-age=\d+/i, 'Admin HTTPS must send HSTS');
    }
    assertRobotsNoindex(res, 'Admin security headers');
  });

  for (const [label, origin] of [['Play', playOrigin], ['Creator', creatorOrigin]]) {
    await r.check(`security headers on ${label} (frame-ancestors self, SAMEORIGIN, Origin-Agent-Cluster, nosniff/HSTS)`, async () => {
      const res = await http.get(`${origin}/`);
      assert.equal(res.status, 200);
      assert.ok(hasFrameAncestors(res.headers, "'self'"), `${label} CSP must include frame-ancestors 'self', got "${res.header('content-security-policy')}"`);
      assert.equal(String(res.header('x-frame-options') || '').toUpperCase(), 'SAMEORIGIN', `${label} X-Frame-Options must be SAMEORIGIN`);
      assert.equal(res.header('origin-agent-cluster'), '?1', `${label} must set Origin-Agent-Cluster: ?1`);
      const nosniff = res.header('x-content-type-options');
      if (nosniff !== null) {
        assert.equal(nosniff.toLowerCase(), 'nosniff', `${label} invalid X-Content-Type-Options: ${nosniff}`);
      }
      const hsts = res.header('strict-transport-security');
      if (hsts !== null && origin.startsWith('https://')) {
        assert.match(hsts, /max-age=\d+/i, `${label} invalid HSTS: ${hsts}`);
      }
      assertRobotsNoindex(res, `${label} security headers`);
    });
  }

  await r.check('security headers on Plugin UI (nosniff, no-referrer, CSP default-src/connect-src none)', async () => {
    const res = await http.get(`${pluginUiOrigin}/plugin-ui/frame`);
    assert.equal(res.status, 200);
    assert.equal(String(res.header('x-content-type-options') || '').toLowerCase(), 'nosniff');
    assert.equal(String(res.header('referrer-policy') || '').toLowerCase(), 'no-referrer');
    const csp = parseCsp(res.header('content-security-policy'));
    assert.ok((csp.get('default-src') || []).includes("'none'"), 'Plugin UI CSP missing default-src none');
    assert.ok((csp.get('connect-src') || []).includes("'none'"), 'Plugin UI CSP missing connect-src none');
    assertNoSetCookie(res, 'Plugin UI security headers');
  });

  // 5. Admin anti-discovery on Play and Creator
  for (const [label, origin] of [['Play', playOrigin], ['Creator', creatorOrigin]]) {
    await r.check(`admin anti-discovery: /api/admin/* returns 404 on ${label}`, async () => {
      for (const p of ['/api/admin/overview', '/api/v1/admin/overview']) {
        const res = await http.get(`${origin}${p}`);
        assert.equal(res.status, 404, `${label}${p} must return 404 (anti-discovery), got ${res.status}`);
        assertRobotsNoindex(res, `${label}${p}`);
      }
    });

    await r.check(`admin anti-discovery: /admin never redirects to Admin host on ${label}`, async () => {
      const res = await http.get(`${origin}/admin`);
      const loc = String(res.header('location') || '');
      assert.ok(
        !loc.toLowerCase().includes(new URL(adminOrigin).hostname.toLowerCase()),
        `${label}/admin disclosed admin origin via Location: ${loc}`,
      );
      assert.ok(res.status < 300 || res.status >= 400, `${label}/admin unexpectedly redirected (${res.status} -> ${loc})`);
    });
  }

  await r.check('Admin host blocks /mcp and /.well-known/* (404)', async () => {
    for (const p of ['/mcp', '/.well-known/oauth-authorization-server']) {
      const res = await http.get(`${adminOrigin}${p}`);
      assert.equal(res.status, 404, `Admin${p} expected 404, got ${res.status}`);
      assertRobotsNoindex(res, `Admin${p}`);
    }
  });

  // 6. Auth gates: 401 unauthenticated on /api/console/*, /api/admin/*, /t/env without PAYTEST_KEY
  await r.check('auth gate: unauthenticated /api/console/projects returns 401 on Creator', async () => {
    const res = await http.get(`${creatorOrigin}/api/console/projects`);
    assert.equal(res.status, 401, `expected 401 on /api/console/projects, got ${res.status}`);
    assertRobotsNoindex(res, 'Creator /api/console/projects');
  });

  await r.check('auth gate: unauthenticated /api/admin/overview returns 401 on Admin', async () => {
    const res = await http.get(`${adminOrigin}/api/admin/overview`);
    assert.equal(res.status, 401, `expected 401 on /api/admin/overview, got ${res.status}`);
    assertRobotsNoindex(res, 'Admin /api/admin/overview');
  });

  await r.check('auth gate: unauthenticated /t/env returns 401 without PAYTEST_KEY', async () => {
    const res = await http.get(`${playOrigin}/t/env`, { unauthenticated: true });
    assert.equal(res.status, 401, `expected 401 on /t/env without PAYTEST_KEY, got ${res.status}`);
    assertRobotsNoindex(res, 'Play /t/env unauthenticated');
  });

  await r.check('Play /api/config exposes only sandbox origins & USD currency (zero prod leaks)', async () => {
    const res = await http.get(`${playOrigin}/api/config`);
    assert.equal(res.status, 200, `/api/config expected 200, got ${res.status}`);
    assert.ok(res.json && typeof res.json === 'object', '/api/config must return JSON');
    const serialized = JSON.stringify(res.json);
    assert.ok(!/https?:\/\/(?:www\.|creator\.|admin\.)?hearthcade\.com(?:["/]|$)/i.test(serialized), `/api/config leaked prod origin: ${serialized.slice(0, 400)}`);
    if (res.json.currency !== undefined) {
      assert.equal(String(res.json.currency).toLowerCase(), 'usd', `/api/config currency must be usd, got ${JSON.stringify(res.json.currency)}`);
    }
    if (res.json.settings && typeof res.json.settings === 'object') {
      if (res.json.settings.currency !== undefined) {
        assert.equal(String(res.json.settings.currency).toLowerCase(), 'usd', `/api/config settings.currency must be usd, got ${JSON.stringify(res.json.settings.currency)}`);
      }
      assert.equal(res.json.settings.gbp_prices_confirmed, undefined, '/api/config must never expose legacy gbp_prices_confirmed');
      if ('usd_prices_confirmed' in res.json.settings) {
        assert.equal(typeof res.json.settings.usd_prices_confirmed, 'boolean', 'usd_prices_confirmed must be boolean');
      }
    }
    assertRobotsNoindex(res, 'Play /api/config');
  });

  // 7. Host-only cookie isolation + Prod-cookie-shadow injection check
  await r.check('prod-cookie-shadow guard: fake __Secure-gcp_session never authenticates, leaks, or crashes Sandbox', async () => {
    for (const [label, origin] of [['Play', playOrigin], ['Creator', creatorOrigin], ['Admin', adminOrigin]]) {
      const res = await http.get(`${origin}/api/me`, {
        headers: { cookie: HOSTS_SEO_CONTRACT.prodShadowCookie },
      });
      assert.equal(res.status, 200, `${label}/api/me with prod shadow cookie expected 200, got ${res.status}`);
      assert.equal(res.json?.user ?? null, null, `${label}/api/me authenticated from bogus prod cookie!`);
      assert.ok(!res.text.includes('fake_prod_token_should_never_leak'), `${label}/api/me echoed injected prod cookie`);
      assertNoProdCookieDomain(res.setCookies, `${label}/api/me prod shadow probe`);
      assertRobotsNoindex(res, `${label}/api/me prod shadow probe`);
    }
  });

  await r.check('host-only cookie isolation: POST /api/ads/choice refusal emits host-only __Host-gcp_ads (no Domain=)', async () => {
    const res = await http.post(`${playOrigin}/api/ads/choice`, {
      json: { allow: false },
      headers: { origin: playOrigin },
    });
    assert.equal(res.status, 200, `POST /api/ads/choice expected 200, got ${res.status}: ${res.text.slice(0, 200)}`);
    assertHostOnlyCookies(res.setCookies, 'POST /api/ads/choice');
    assertRobotsNoindex(res, 'POST /api/ads/choice');
  });

  return r.summary();
}

// Regression tests for:
// 1. Stripe Connect Direct Charges seller copy (creator is seller for games & build skills, never Horylo LLC).
// 2. Security headers on Play/Creator static `_headers` & Worker HTML responses while preserving Admin, /embed/*, and COOP/COEP.
// 3. Opt-in Cloudflare Turnstile site key exposure (/api/config), signup/login/copyright siteverify, and sandbox mock parity.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { d1, load } from './audit-harness.mjs';

const { default: worker } = await load('src/index.ts');

const CTX = { waitUntil(p) { Promise.resolve(p).catch(() => {}); }, passThroughOnException() {} };
const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

afterEach(() => {
  delete globalThis.__HC_STAGE__;
});

function mkEnv(DB, extra = {}) {
  const html = '<!doctype html><html lang="en"><head><title>HearthCade</title><meta name="description" content="desc"></head><body><div id="root"></div></body></html>';
  const sent = [];
  return {
    DB,
    SESSION_SECRET: 'test-session-secret-0123456789abcdef',
    EMAIL: { async send(m) { sent.push(m); return { messageId: 'm_' + sent.length }; } },
    _sent: sent,
    DEPLOY_DRIVER: 'shared',
    PUBLIC_ORIGIN: 'https://hearthcade.com',
    CREATOR_ORIGIN: 'https://creator.hearthcade.com',
    ADMIN_ORIGIN: 'https://admin.hearthcade.com',
    ASSETS: {
      async fetch() {
        return new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
      },
    },
    OAUTH_KV: {
      async get() { return null; },
      async put() {},
      async delete() {},
      async list() { return { keys: [], list_complete: true }; },
    },
    ...extra,
  };
}

// ---- 1. Seller copy (Stripe Connect Direct Charges) ------------------------------------------------------------------
test('paid game and build skill pages show the creator as seller, never OPERATOR.name (Horylo LLC)', () => {
  const gameTsx = read('web/src/pages/Game.tsx');
  assert.doesNotMatch(gameTsx, /\bOPERATOR\b/, 'Game.tsx must not reference OPERATOR');
  assert.match(gameTsx, /t\('Sold by \{seller\}\.',\s*'由 \{seller\} 销售。',\s*\{\s*seller:\s*g\.author/);

  const skillTsx = read('web/src/pages/CreatorStore.tsx');
  assert.doesNotMatch(skillTsx, /\bOPERATOR\b|Horylo LLC/, 'CreatorStore.tsx must not reference OPERATOR or Horylo LLC');
  assert.match(skillTsx, /t\('Sold by \{seller\}\.',\s*'由 \{seller\} 销售。',\s*\{\s*seller:\s*g\.by/);

  for (const rel of ['web/src/bundle-ui.tsx', 'web/src/gift-ui.tsx', 'web/src/pages/Gifts.tsx', 'web/src/buy-consent.tsx']) {
    const src = read(rel);
    assert.doesNotMatch(src, /OPERATOR\.name|Sold by Horylo|Horylo LLC/, `${rel} must not claim Horylo LLC sells creator items`);
  }
});

// ---- 2. Security headers (_headers + Worker HTML responses) ----------------------------------------------------------
function parseCsp(hdr) {
  const out = new Map();
  for (const part of String(hdr || '').split(';')) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    if (tokens.length) out.set(tokens[0].toLowerCase(), tokens.slice(1));
  }
  return out;
}

test('web/public/_headers and Worker HTML responses set nosniff, Referrer-Policy, and HTTPS HSTS without breaking Admin, /embed/*, or COOP/COEP', async () => {
  const headersFile = read('web/public/_headers');
  assert.match(headersFile, /\/\*\r?\n(?:[ \t]+.+\r?\n)*[ \t]+Origin-Agent-Cluster: \?1/);
  const cspHeaderMatch = headersFile.match(/\/\*\r?\n(?:[ \t]+.+\r?\n)*[ \t]+Content-Security-Policy:\s*([^\r\n]+)/);
  assert.ok(cspHeaderMatch, 'web/public/_headers /* must define Content-Security-Policy');
  const fileCsp = parseCsp(cspHeaderMatch[1]);
  assert.deepEqual(fileCsp.get('default-src'), ["'self'"]);
  assert.ok((fileCsp.get('script-src') || []).includes("'self'") && (fileCsp.get('script-src') || []).includes('https://challenges.cloudflare.com'));
  assert.ok((fileCsp.get('script-src') || []).includes("'wasm-unsafe-eval'"), '_headers keeps wasm-unsafe-eval for Creator upload worker');
  assert.ok(!(fileCsp.get('script-src') || []).includes("'unsafe-inline'"), '_headers script-src omits unsafe-inline');
  assert.deepEqual(fileCsp.get('object-src'), ["'none'"]);
  assert.deepEqual(fileCsp.get('base-uri'), ["'self'"]);
  assert.deepEqual(fileCsp.get('frame-ancestors'), ["'self'"]);
  assert.match(headersFile, /\/\*\r?\n(?:[ \t]+.+\r?\n)*[ \t]+X-Frame-Options: SAMEORIGIN/);
  assert.match(headersFile, /\/\*\r?\n(?:[ \t]+.+\r?\n)*[ \t]+X-Content-Type-Options: nosniff/);
  assert.match(headersFile, /\/\*\r?\n(?:[ \t]+.+\r?\n)*[ \t]+Referrer-Policy: strict-origin-when-cross-origin/);
  assert.match(headersFile, /\/\*\r?\n(?:[ \t]+.+\r?\n)*[ \t]+Strict-Transport-Security: max-age=31536000; includeSubDomains/);

  const DB = d1();
  DB.sql.exec(`
    INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u1', 'a@x.test', 'Ada', '', 'user', 'active', 1);
    INSERT INTO projects (id, owner_id, slug, title, status, live_version, live_isolation, tags, created_at, updated_at)
      VALUES ('p1', 'u1', 'iso-game', 'Iso Game', 'live', 1, 'require-corp', '["action"]', 1, 1);
  `);
  const env = mkEnv(DB);

  // Play & Creator HTTPS HTML
  for (const url of ['https://hearthcade.com/', 'https://creator.hearthcade.com/']) {
    const res = await worker.fetch(new Request(url), env, CTX);
    assert.equal(res.status, 200, url);
    assert.equal(res.headers.get('origin-agent-cluster'), '?1', url);
    const csp = parseCsp(res.headers.get('content-security-policy'));
    assert.deepEqual(csp.get('default-src'), ["'self'"], url);
    assert.ok((csp.get('script-src') || []).includes("'self'") && (csp.get('script-src') || []).includes('https://challenges.cloudflare.com'), url);
    assert.ok(!(csp.get('script-src') || []).includes("'unsafe-inline'"), `${url} script-src omits unsafe-inline`);
    assert.deepEqual(csp.get('object-src'), ["'none'"], url);
    assert.deepEqual(csp.get('base-uri'), ["'self'"], url);
    assert.deepEqual(csp.get('form-action'), ["'self'"], url);
    assert.deepEqual(csp.get('frame-ancestors'), ["'self'"], url);
    if (url.includes('creator.')) {
      assert.ok((csp.get('script-src') || []).includes("'wasm-unsafe-eval'"), 'creator keeps wasm-unsafe-eval');
      assert.ok((csp.get('script-src') || []).includes('https://norulo.com'), 'creator allows Norulo SDK script');
      assert.ok((csp.get('frame-src') || []).includes('https://*.norulo.com'), 'creator allows Norulo frame');
      assert.ok((csp.get('connect-src') || []).includes('https://norulo.com'), 'creator allows Norulo connect');
    } else {
      assert.ok(!(csp.get('script-src') || []).includes("'wasm-unsafe-eval'"), 'play omits wasm-unsafe-eval');
      assert.ok(!(res.headers.get('content-security-policy') || '').includes('norulo.com'), 'play omits norulo.com');
    }
    assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN', url);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff', url);
    assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin', url);
    assert.equal(res.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains', url);
  }

  // HTTP localhost omits HSTS while keeping nosniff & Referrer-Policy
  const localEnv = mkEnv(DB, { DEPLOY_DRIVER: 'local', PUBLIC_ORIGIN: undefined, CREATOR_ORIGIN: undefined, ADMIN_ORIGIN: undefined });
  const localRes = await worker.fetch(new Request('http://127.0.0.1:8787/'), localEnv, CTX);
  assert.equal(localRes.status, 200);
  assert.equal(localRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(localRes.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
  assert.equal(localRes.headers.get('strict-transport-security'), null, 'HTTP must not send HSTS');

  // Admin preserves stricter headers (DENY, frame-ancestors 'none', no-referrer, permissions-policy, no-store)
  const adminRes = await worker.fetch(new Request('https://admin.hearthcade.com/'), env, CTX);
  assert.equal(adminRes.status, 200);
  assert.equal(adminRes.headers.get('x-frame-options'), 'DENY');
  const adminCsp = parseCsp(adminRes.headers.get('content-security-policy'));
  assert.deepEqual(adminCsp.get('frame-ancestors'), ["'none'"]);
  assert.deepEqual(adminCsp.get('default-src'), ["'self'"]);
  assert.deepEqual(adminCsp.get('object-src'), ["'none'"]);
  assert.deepEqual(adminCsp.get('base-uri'), ["'self'"]);
  assert.deepEqual(adminCsp.get('form-action'), ["'self'"]);
  assert.ok(!(adminCsp.get('script-src') || []).includes("'unsafe-inline'"), 'admin script-src omits unsafe-inline');
  assert.ok(!(adminRes.headers.get('content-security-policy') || '').includes('norulo.com'), 'admin omits norulo.com');
  assert.ok(!(adminRes.headers.get('content-security-policy') || '').includes('hearthcade.app'), 'admin omits wildcard game frames');
  assert.equal(adminRes.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(adminRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(adminRes.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');
  assert.match(adminRes.headers.get('permissions-policy') || '', /camera=\(\)/);
  assert.equal(adminRes.headers.get('cache-control'), 'no-store');

  // /embed/:slug preserves frame-ancestors * and omits X-Frame-Options while adding nosniff/Referrer-Policy/HSTS
  const embedRes = await worker.fetch(new Request('https://hearthcade.com/embed/iso-game'), env, CTX);
  assert.equal(embedRes.status, 200);
  assert.match(embedRes.headers.get('content-security-policy') || '', /^frame-ancestors \*/);
  assert.equal(embedRes.headers.get('x-frame-options'), null, '/embed/* must remain embeddable');
  assert.equal(embedRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(embedRes.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
  assert.equal(embedRes.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');

  // Cross-origin isolated game page preserves COOP/COEP alongside new security headers
  const isoRes = await worker.fetch(new Request('https://hearthcade.com/g/iso-game'), env, CTX);
  assert.equal(isoRes.status, 200);
  assert.equal(isoRes.headers.get('cross-origin-opener-policy'), 'same-origin');
  assert.equal(isoRes.headers.get('cross-origin-embedder-policy'), 'require-corp');
  assert.equal(isoRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(isoRes.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
  assert.equal(isoRes.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');
});

// ---- 3. Opt-in Cloudflare Turnstile (/api/config, /api/auth/signup, /api/auth/login, sandbox mock) -------------------
test('Turnstile is opt-in: /api/config exposes turnstile_site_key only when set, and auth works unchanged when unset', async () => {
  const DB = d1();
  const env = mkEnv(DB);

  const cfgOff = await (await worker.fetch(new Request('https://hearthcade.com/api/config'), env, CTX)).json();
  assert.equal('turnstile_site_key' in cfgOff, false, 'omits turnstile_site_key when unset');

  // Signup & login succeed with no token when TURNSTILE_SECRET_KEY is unset
  const su = await worker.fetch(new Request('https://hearthcade.com/api/auth/signup', {
    method: 'POST',
    headers: { origin: 'https://hearthcade.com', 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.1' },
    body: JSON.stringify({ email: 'noturnstile@studio.test', name: 'PlayerOne', age_confirmed: true }),
  }), env, CTX);
  assert.equal(su.status, 200);

  const li = await worker.fetch(new Request('https://hearthcade.com/api/auth/login', {
    method: 'POST',
    headers: { origin: 'https://hearthcade.com', 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.2' },
    body: JSON.stringify({ email: 'noturnstile@studio.test' }),
  }), env, CTX);
  assert.equal(li.status, 200);

  // When TURNSTILE_SITE_KEY is configured, /api/config exposes it
  const cfgOn = await (await worker.fetch(
    new Request('https://hearthcade.com/api/config'),
    mkEnv(DB, { TURNSTILE_SITE_KEY: '0x4AAAAAA_sitekey' }),
    CTX,
  )).json();
  assert.equal(cfgOn.turnstile_site_key, '0x4AAAAAA_sitekey');
});

test('Turnstile enforces siteverify on /api/auth/signup and /api/auth/login when configured (prod fetch & sandbox mock)', async () => {
  const DB = d1();
  const env = mkEnv(DB, {
    TURNSTILE_SITE_KEY: '0x4AAAAAA_sitekey',
    TURNSTILE_SECRET_KEY: '0x4AAAAAA_secretkey',
  });

  const postAuth = (path, body, ip, targetEnv = env, extraHeaders = {}) =>
    worker.fetch(new Request(`https://hearthcade.com${path}`, {
      method: 'POST',
      headers: { origin: 'https://hearthcade.com', 'content-type': 'application/json', 'cf-connecting-ip': ip, ...extraHeaders },
      body: JSON.stringify(body),
    }), targetEnv, CTX);

  // Missing token -> 400 turnstile_required (and sends zero emails)
  const suMiss = await postAuth('/api/auth/signup', { email: 'a@studio.test', name: 'Alice', age_confirmed: true }, '198.51.100.10');
  assert.equal(suMiss.status, 400);
  assert.equal((await suMiss.json()).code, 'turnstile_required');

  const liMiss = await postAuth('/api/auth/login', { email: 'a@studio.test' }, '198.51.100.11');
  assert.equal(liMiss.status, 400);
  assert.equal((await liMiss.json()).code, 'turnstile_required');
  assert.equal(env._sent.length, 0);

  // Failed & successful prod siteverify via fetch
  let verifyOk = false;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url) === 'https://challenges.cloudflare.com/turnstile/v0/siteverify') {
      return Response.json({ success: verifyOk });
    }
    return new Response('unexpected', { status: 500 });
  };
  try {
    const suFail = await postAuth('/api/auth/signup', { email: 'a@studio.test', name: 'Alice', age_confirmed: true, turnstile_token: 'bad' }, '198.51.100.12');
    assert.equal(suFail.status, 403);
    assert.equal((await suFail.json()).code, 'turnstile_failed');

    const liFail = await postAuth('/api/auth/login', { email: 'a@studio.test', turnstile_token: 'bad' }, '198.51.100.13');
    assert.equal(liFail.status, 403);
    assert.equal((await liFail.json()).code, 'turnstile_failed');
    assert.equal(env._sent.length, 0);

    verifyOk = true;
    const suOk = await postAuth('/api/auth/signup', { email: 'a@studio.test', name: 'Alice', age_confirmed: true, turnstile_token: 'good' }, '198.51.100.14');
    assert.equal(suOk.status, 200);
    const liOk = await postAuth('/api/auth/login', { email: 'a@studio.test', turnstile_token: 'good' }, '198.51.100.15');
    assert.equal(liOk.status, 200);
    assert.equal(env._sent.length, 2);
  } finally {
    globalThis.fetch = origFetch;
  }

  // Sandbox stage uses mockSandboxTurnstileFetch without touching external fetch
  globalThis.__HC_STAGE__ = 'sandbox';
  const sbxEnv = mkEnv(DB, {
    PUBLIC_ORIGIN: 'https://sandbox.hearthcade.com',
    CREATOR_ORIGIN: 'https://creator-sandbox.hearthcade.com',
    ADMIN_ORIGIN: 'https://admin-sandbox.hearthcade.com',
    SANDBOX_CONTROL_TOKEN: 'sbx-ctrl-token-0123456789abcdef',
    TURNSTILE_SITE_KEY: '1x00000000000000000000AA',
    TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA',
  });
  const sbxCall = (path, body, fault) =>
    worker.fetch(new Request(`https://sandbox.hearthcade.com${path}`, {
      method: 'POST',
      headers: {
        origin: 'https://sandbox.hearthcade.com',
        'content-type': 'application/json',
        'cf-connecting-ip': '198.51.100.20',
        'x-sandbox-control-token': sbxEnv.SANDBOX_CONTROL_TOKEN,
        ...(fault ? { 'x-sandbox-fault': `turnstile:${fault}` } : {}),
      },
      body: JSON.stringify(body),
    }), sbxEnv, CTX);

  assert.equal((await sbxCall('/api/auth/signup', { email: 'sbx@studio.test', name: 'SbxUser', age_confirmed: true })).status, 400);
  assert.equal((await sbxCall('/api/auth/signup', { email: 'sbx@studio.test', name: 'SbxUser', age_confirmed: true, turnstile_token: '2xFAIL' })).status, 403);
  assert.equal((await sbxCall('/api/auth/login', { email: 'sbx@studio.test', turnstile_token: 'ok_tok' }, 'fail')).status, 403);
  assert.equal((await sbxCall('/api/auth/signup', { email: 'sbx@studio.test', name: 'SbxUser', age_confirmed: true, turnstile_token: 'ok_tok' })).status, 200);
  assert.equal((await sbxCall('/api/auth/login', { email: 'sbx@studio.test', turnstile_token: 'ok_tok' })).status, 200);
});

test('hc-d3-turnstile-fail-open-and-hostname: rejects cross-host Turnstile replay (403) and fails closed in prod when secret is set without site key', async () => {
  const DB = d1();
  const fullEnv = mkEnv(DB, {
    TURNSTILE_SITE_KEY: '0x4AAAAAA_sitekey',
    TURNSTILE_SECRET_KEY: '0x4AAAAAA_secretkey',
  });

  const postPlay = (path, body, ip, targetEnv = fullEnv) =>
    worker.fetch(new Request(`https://hearthcade.com${path}`, {
      method: 'POST',
      headers: { origin: 'https://hearthcade.com', 'content-type': 'application/json', 'cf-connecting-ip': ip },
      body: JSON.stringify(body),
    }), targetEnv, CTX);

  let siteverifyPayload = { success: true, hostname: 'evil.example' };
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url) === 'https://challenges.cloudflare.com/turnstile/v0/siteverify') {
      return Response.json(siteverifyPayload);
    }
    return new Response('unexpected', { status: 500 });
  };
  try {
    // 1. Cross-host replay (hostname: 'evil.example') rejected 403 turnstile_failed on signup, login, and copyright notices
    const evilSu = await postPlay('/api/auth/signup', { email: 'replay@studio.test', name: 'Replay', age_confirmed: true, turnstile_token: 'tok' }, '198.51.100.30');
    assert.equal(evilSu.status, 403);
    assert.equal((await evilSu.json()).code, 'turnstile_failed');

    const evilLi = await postPlay('/api/auth/login', { email: 'replay@studio.test', turnstile_token: 'tok' }, '198.51.100.31');
    assert.equal(evilLi.status, 403);
    assert.equal((await evilLi.json()).code, 'turnstile_failed');

    const evilDmca = await postPlay('/api/copyright/notices', {
      name: 'Holder', email: 'holder@x.test', address: '1 Main', game_url: 'https://hearthcade.com/g/x',
      work: 'My Game', reason: 'copy', good_faith: true, accurate: true, signature: 'Holder', turnstile_token: 'tok',
    }, '198.51.100.32');
    assert.equal(evilDmca.status, 403);
    assert.equal((await evilDmca.json()).code, 'turnstile_failed');
    assert.equal(fullEnv._sent.length, 0, 'cross-host replay must send zero emails');

    // 2. Matching hostname ('hearthcade.com') passes
    siteverifyPayload = { success: true, hostname: 'hearthcade.com' };
    const goodSu = await postPlay('/api/auth/signup', { email: 'okhost@studio.test', name: 'OkHost', age_confirmed: true, turnstile_token: 'tok' }, '198.51.100.33');
    assert.equal(goodSu.status, 200);

    // 3. Matching split site hostname ('creator.hearthcade.com') passes when request targets creator origin
    siteverifyPayload = { success: true, hostname: 'creator.hearthcade.com' };
    const goodCreator = await worker.fetch(new Request('https://creator.hearthcade.com/api/auth/login', {
      method: 'POST',
      headers: { origin: 'https://creator.hearthcade.com', 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.34' },
      body: JSON.stringify({ email: 'okhost@studio.test', turnstile_token: 'tok' }),
    }), fullEnv, CTX);
    assert.equal(goodCreator.status, 200);
  } finally {
    globalThis.fetch = origFetch;
  }

  // 4. Prod fail-closed (503 turnstile_misconfigured) when TURNSTILE_SECRET_KEY is set WITHOUT TURNSTILE_SITE_KEY
  const secretOnlyEnv = mkEnv(DB, { TURNSTILE_SECRET_KEY: '0x4AAAAAA_secretkey' });
  for (const stage of [undefined, 'production']) {
    if (stage === undefined) delete globalThis.__HC_STAGE__;
    else globalThis.__HC_STAGE__ = stage;
    const suMisconf = await postPlay('/api/auth/signup', { email: 'misconf@studio.test', name: 'Misconf', age_confirmed: true }, '198.51.100.40', secretOnlyEnv);
    assert.equal(suMisconf.status, 503, `prod requireSiteKey without site key must fail closed 503 on signup (stage=${stage}, got ${suMisconf.status})`);
    assert.equal((await suMisconf.json()).code, 'turnstile_misconfigured');
    const liMisconf = await postPlay('/api/auth/login', { email: 'misconf@studio.test' }, '198.51.100.41', secretOnlyEnv);
    assert.equal(liMisconf.status, 503, `prod requireSiteKey without site key must fail closed 503 on login (stage=${stage}, got ${liMisconf.status})`);
    assert.equal((await liMisconf.json()).code, 'turnstile_misconfigured');
  }
  assert.equal(secretOnlyEnv._sent.length, 0);

  // 5. Sandbox preserves requireSiteKey bypass when only TURNSTILE_SECRET_KEY is set (so DMCA fault probes don't break browser auth)
  globalThis.__HC_STAGE__ = 'sandbox';
  const sbxSecretOnly = mkEnv(DB, {
    PUBLIC_ORIGIN: 'https://sandbox.hearthcade.com',
    CREATOR_ORIGIN: 'https://creator-sandbox.hearthcade.com',
    ADMIN_ORIGIN: 'https://admin-sandbox.hearthcade.com',
    SANDBOX_CONTROL_TOKEN: 'sbx-ctrl-token-0123456789abcdef',
    TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA',
  });
  const sbxAuth = await worker.fetch(new Request('https://sandbox.hearthcade.com/api/auth/login', {
    method: 'POST',
    headers: {
      origin: 'https://sandbox.hearthcade.com',
      'content-type': 'application/json',
      'cf-connecting-ip': '198.51.100.42',
      'x-sandbox-control-token': sbxSecretOnly.SANDBOX_CONTROL_TOKEN,
    },
    body: JSON.stringify({ email: 'sbxprobe@studio.test' }),
  }), sbxSecretOnly, CTX);
  assert.equal(sbxAuth.status, 200);
});

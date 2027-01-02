// Regression tests for hc-d5-platform-missing-script-csp and hc-d5-player-postmessage-missing-origin-check:
//   1. Site-aware Platform CSP (Play / Creator / Admin / static /assets/*) + Norulo & 'wasm-unsafe-eval' isolation
//   2. Externalized /boot.js, /offline.js, /lab/boot.js (nonce + dynamic importmap), sw.js precache, & _headers parity
//   3. /authorize SSR pages emit per-request CSP nonce and omit form-action 'self' so 302 OAuth redirects work
//   4. player.tsx & test-bots.tsx enforce e.origin checks, narrow iframe[title="Game"], and never postMessage(..., '*')
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { transform } from 'esbuild';
import * as acorn from 'acorn';
import { parse as parseHtml } from 'parse5';
import { d1, load } from './audit-harness.mjs';

const { default: worker } = await load('src/index.ts');
const { sha256 } = await load('src/util.ts');

const CTX = { waitUntil(p) { Promise.resolve(p).catch(() => {}); }, passThroughOnException() {} };
const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const exists = (rel) => existsSync(new URL(`../${rel}`, import.meta.url));

afterEach(() => {
  delete globalThis.__HC_STAGE__;
});

function parseCsp(hdr) {
  const out = new Map();
  for (const part of String(hdr || '').split(';')) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    if (tokens.length) out.set(tokens[0].toLowerCase(), tokens.slice(1));
  }
  return out;
}

function collectHtmlElements(html) {
  const doc = parseHtml(html);
  const els = [];
  const walk = (node) => {
    if (node.tagName) els.push(node);
    for (const child of node.childNodes || []) walk(child);
  };
  walk(doc);
  return els;
}

function attrOf(el, name) {
  const a = (el.attrs || []).find((x) => x.name.toLowerCase() === name.toLowerCase());
  return a ? a.value : null;
}

function walkAst(node, fn) {
  if (!node || typeof node !== 'object') return;
  fn(node);
  for (const k of Object.keys(node)) {
    const v = node[k];
    if (Array.isArray(v)) {
      for (const item of v) walkAst(item, fn);
    } else if (v && typeof v === 'object' && typeof v.type === 'string') {
      walkAst(v, fn);
    }
  }
}

function mkEnv(DB, extra = {}) {
  const spaHtml = read('web/index.html');
  const offlineHtml = read('web/public/offline.html');
  const labHtml = read('web/public/lab/index.html');
  return {
    DB,
    SESSION_SECRET: 'test-session-secret-0123456789abcdef',
    DEPLOY_DRIVER: 'shared',
    PUBLIC_ORIGIN: 'https://hearthcade.com',
    CREATOR_ORIGIN: 'https://creator.hearthcade.com',
    ADMIN_ORIGIN: 'https://admin.hearthcade.com',
    GAME_HOST: 'hearthcade.app',
    ASSETS: {
      async fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === '/boot.js') return new Response(read('web/public/boot.js'), { status: 200, headers: { 'content-type': 'text/javascript; charset=utf-8' } });
        if (p === '/offline.js') return new Response(read('web/public/offline.js'), { status: 200, headers: { 'content-type': 'text/javascript; charset=utf-8' } });
        if (p === '/lab/boot.js') return new Response(read('web/public/lab/boot.js'), { status: 200, headers: { 'content-type': 'text/javascript; charset=utf-8' } });
        if (p === '/assets/upload-worker-test.js') return new Response('self.onmessage=()=>{};', { status: 200, headers: { 'content-type': 'text/javascript; charset=utf-8' } });
        if (p === '/offline' || p === '/offline.html') return new Response(offlineHtml, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
        if (p === '/lab' || p === '/lab/' || p === '/lab/index.html') return new Response(labHtml, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
        return new Response(spaHtml, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
      },
    },
    OAUTH_KV: {
      async get() { return null; },
      async put() {},
      async delete() {},
      async list() { return { keys: [], list_complete: true }; },
    },
    OAUTH_PROVIDER: {
      async parseAuthRequest() { return { clientId: 'cli_1', scope: ['games'] }; },
      async describeConsent() { return { clientName: 'TestAgent', clientDomain: 'agent.example', redirectHost: '127.0.0.1:19999', redirectIsLoopback: true }; },
      async beginConsent() { return { handle: 'h_consent_1', headers: new Headers() }; },
      async approveConsent() { return { request: { clientId: 'cli_1', scope: ['games'] }, headers: new Headers() }; },
      async lookupClient() { return { clientName: 'TestAgent' }; },
      async completeAuthorization() { return { redirectTo: 'http://127.0.0.1:19999/cb?code=auth123' }; },
      async denyConsent() { return { headers: new Headers({ Location: 'http://127.0.0.1:19999/cb?error=access_denied' }) }; },
    },
    ...extra,
  };
}

// ---- 1. Site-aware Platform CSP (Play / Creator / Admin / local / static assets) ------------------------------------
test('hc-d5-platform-missing-script-csp: enforces Play/Creator/Admin CSP isolation and static /assets/* wasm-unsafe-eval', async () => {
  const DB = d1();
  const env = mkEnv(DB);

  // Play
  const playRes = await worker.fetch(new Request('https://hearthcade.com/'), env, CTX);
  assert.equal(playRes.status, 200);
  const playRaw = playRes.headers.get('content-security-policy') || '';
  const playCsp = parseCsp(playRaw);
  assert.deepEqual(playCsp.get('default-src'), ["'self'"]);
  assert.ok((playCsp.get('script-src') || []).includes("'self'") && (playCsp.get('script-src') || []).includes('https://challenges.cloudflare.com'));
  assert.ok(!(playCsp.get('script-src') || []).includes("'unsafe-inline'"));
  assert.ok(!(playCsp.get('script-src') || []).includes("'wasm-unsafe-eval'"), 'Play HTML omits wasm-unsafe-eval');
  assert.ok(!playRaw.includes('norulo.com'), 'Play HTML must never allow norulo.com');
  assert.ok((playCsp.get('frame-src') || []).includes('https://*.hearthcade.app'));
  assert.deepEqual(playCsp.get('object-src'), ["'none'"]);
  assert.deepEqual(playCsp.get('base-uri'), ["'self'"]);
  assert.deepEqual(playCsp.get('form-action'), ["'self'"]);
  assert.deepEqual(playCsp.get('frame-ancestors'), ["'self'"]);

  // Creator
  const creatorRes = await worker.fetch(new Request('https://creator.hearthcade.com/'), env, CTX);
  assert.equal(creatorRes.status, 200);
  const creatorCsp = parseCsp(creatorRes.headers.get('content-security-policy'));
  assert.ok((creatorCsp.get('script-src') || []).includes("'wasm-unsafe-eval'"), 'Creator allows wasm-unsafe-eval for upload-worker');
  assert.ok(!(creatorCsp.get('script-src') || []).includes("'unsafe-inline'"));
  assert.ok((creatorCsp.get('script-src') || []).includes('https://norulo.com'));
  assert.ok((creatorCsp.get('frame-src') || []).includes('https://norulo.com') && (creatorCsp.get('frame-src') || []).includes('https://*.norulo.com'));
  assert.ok((creatorCsp.get('connect-src') || []).includes('https://norulo.com') && (creatorCsp.get('connect-src') || []).includes('https://*.norulo.com'));
  assert.deepEqual(creatorCsp.get('object-src'), ["'none'"]);
  assert.deepEqual(creatorCsp.get('base-uri'), ["'self'"]);
  assert.deepEqual(creatorCsp.get('frame-ancestors'), ["'self'"]);

  // Admin
  const adminRes = await worker.fetch(new Request('https://admin.hearthcade.com/'), env, CTX);
  assert.equal(adminRes.status, 200);
  const adminRaw = adminRes.headers.get('content-security-policy') || '';
  const adminCsp = parseCsp(adminRaw);
  assert.deepEqual(adminCsp.get('frame-ancestors'), ["'none'"]);
  assert.equal(adminRes.headers.get('x-frame-options'), 'DENY');
  assert.equal(adminRes.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(adminRes.headers.get('cache-control'), 'no-store');
  assert.ok(!adminRaw.includes('norulo.com'), 'Admin must never allow norulo.com');
  assert.ok(!adminRaw.includes('hearthcade.app'), 'Admin must never allow wildcard game frames');
  assert.ok(!(adminCsp.get('script-src') || []).includes("'unsafe-inline'"));
  assert.deepEqual(adminCsp.get('object-src'), ["'none'"]);
  assert.deepEqual(adminCsp.get('base-uri'), ["'self'"]);
  assert.deepEqual(adminCsp.get('form-action'), ["'self'"]);

  // Local HTTP dev allows ws: and loopback/local HTTP game frames without HSTS
  const localEnv = mkEnv(DB, { DEPLOY_DRIVER: 'local', PUBLIC_ORIGIN: undefined, CREATOR_ORIGIN: undefined, ADMIN_ORIGIN: undefined });
  const localRes = await worker.fetch(new Request('http://127.0.0.1:8787/'), localEnv, CTX);
  assert.equal(localRes.status, 200);
  const localCsp = parseCsp(localRes.headers.get('content-security-policy'));
  assert.ok((localCsp.get('connect-src') || []).includes('ws:'), 'local HTTP dev includes ws: in connect-src');
  assert.ok((localCsp.get('frame-src') || []).some((v) => v.includes('127.0.0.1') || v.includes('localhost')), 'local HTTP dev allows local frame-src');
  assert.equal(localRes.headers.get('strict-transport-security'), null);

  // Static worker asset /assets/upload-worker-test.js keeps 'wasm-unsafe-eval' in script-src
  for (const origin of ['https://creator.hearthcade.com', 'https://hearthcade.com']) {
    const assetRes = await worker.fetch(new Request(`${origin}/assets/upload-worker-test.js`), env, CTX);
    assert.equal(assetRes.status, 200);
    assert.equal(assetRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal(assetRes.headers.get('x-content-type-options'), 'nosniff');
    const assetCsp = parseCsp(assetRes.headers.get('content-security-policy'));
    assert.ok((assetCsp.get('script-src') || []).includes("'wasm-unsafe-eval'"), `${origin} /assets/* allows wasm-unsafe-eval`);
    assert.ok(!(assetCsp.get('script-src') || []).includes("'unsafe-inline'"));
  }
});

// ---- 2. Externalized /boot.js, /offline.js, /lab/boot.js, sw.js precache, /lab nonce+importmap, & _headers parity --
test('hc-d5-platform-missing-script-csp: externalizes all inline scripts, serves /boot.js & /offline.js, nonces /lab/index.html, and matches _headers', async () => {
  // Verify zero inline executable <script> tags and zero on* event attributes in HTML files
  for (const [file, expectedSrc] of [
    ['web/index.html', '/boot.js'],
    ['web/public/offline.html', '/offline.js'],
    ['web/public/lab/index.html', '/lab/boot.js'],
  ]) {
    const html = read(file);
    const els = collectHtmlElements(html);
    const scripts = els.filter((el) => el.tagName === 'script');
    assert.ok(scripts.some((s) => attrOf(s, 'src') === expectedSrc), `${file} loads ${expectedSrc}`);
    for (const s of scripts) {
      const src = attrOf(s, 'src');
      const typ = (attrOf(s, 'type') || '').toLowerCase();
      assert.ok(src || typ === 'application/ld+json', `${file} must have zero inline executable <script> tags`);
    }
    for (const el of els) {
      for (const a of el.attrs || []) {
        assert.ok(!/^on/i.test(a.name), `${file} must have zero inline event handler attributes (found ${a.name} on <${el.tagName}>)`);
      }
    }
  }

  assert.equal(exists('web/public/boot.js'), true);
  assert.equal(exists('web/public/offline.js'), true);
  assert.equal(exists('web/public/lab/boot.js'), true);

  // /lab/boot.js passes nonce from currentScript to dynamically injected <script type="importmap">
  const labBootJs = read('web/public/lab/boot.js');
  assert.match(labBootJs, /currentScript\?\.nonce|currentScript\.nonce/);
  assert.match(labBootJs, /map\.nonce\s*=/);

  // sw.js caches and refreshes /offline.js alongside /offline
  const swJs = read('web/public/sw.js');
  assert.match(swJs, /'\/offline\.js'|"\/offline\.js"/, 'sw.js install precache includes /offline.js');
  const swAst = acorn.parse(swJs, { ecmaVersion: 'latest', sourceType: 'module' });
  let refreshedRe = null;
  walkAst(swAst, (n) => {
    if (n.type === 'VariableDeclarator' && n.id?.name === 'REFRESHED' && n.init?.regex) {
      refreshedRe = new RegExp(n.init.regex.pattern, n.init.regex.flags);
    }
  });
  assert.ok(refreshedRe, 'sw.js defines REFRESHED RegExp');
  assert.equal(refreshedRe.test('/offline'), true, 'sw.js REFRESHED matches /offline');
  assert.equal(refreshedRe.test('/offline.js'), true, 'sw.js REFRESHED matches /offline.js');

  // _headers parity
  const headersFile = read('web/public/_headers');
  const hCspStr = headersFile.match(/\/\*\r?\n(?:[ \t]+.+\r?\n)*[ \t]+Content-Security-Policy:\s*([^\r\n]+)/)?.[1] || '';
  const hCsp = parseCsp(hCspStr);
  assert.deepEqual(hCsp.get('default-src'), ["'self'"]);
  assert.ok((hCsp.get('script-src') || []).includes("'self'") && (hCsp.get('script-src') || []).includes('https://challenges.cloudflare.com'));
  assert.ok((hCsp.get('script-src') || []).includes("'wasm-unsafe-eval'"));
  assert.ok(!(hCsp.get('script-src') || []).includes("'unsafe-inline'"));
  assert.deepEqual(hCsp.get('object-src'), ["'none'"]);
  assert.deepEqual(hCsp.get('base-uri'), ["'self'"]);
  assert.deepEqual(hCsp.get('frame-ancestors'), ["'self'"]);

  // Worker serves /boot.js, /offline.js, /lab/boot.js via STATIC_ASSET_CACHE across Play, Creator, Admin
  const DB = d1();
  const env = mkEnv(DB);
  for (const host of ['https://hearthcade.com', 'https://creator.hearthcade.com', 'https://admin.hearthcade.com']) {
    for (const path of ['/boot.js', '/offline.js', '/lab/boot.js']) {
      const res = await worker.fetch(new Request(`${host}${path}`), env, CTX);
      assert.equal(res.status, 200, `${host}${path}`);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff', `${host}${path}`);
      assert.equal(res.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains', `${host}${path}`);
      const csp = parseCsp(res.headers.get('content-security-policy'));
      assert.deepEqual(csp.get('object-src'), ["'none'"], `${host}${path}`);
      assert.deepEqual(csp.get('base-uri'), ["'self'"], `${host}${path}`);
      if (host.includes('admin.')) {
        assert.equal(res.headers.get('x-frame-options'), 'DENY');
        assert.deepEqual(csp.get('frame-ancestors'), ["'none'"]);
        assert.equal(res.headers.get('cache-control'), 'no-store');
      } else {
        assert.equal(res.headers.get('cache-control'), 'public, max-age=300', `${host}${path}`);
        assert.deepEqual(csp.get('frame-ancestors'), ["'self'"]);
      }
    }
  }

  // /offline serves 200 with full CSP and no inline scripts
  const offRes = await worker.fetch(new Request('https://hearthcade.com/offline'), env, CTX);
  assert.equal(offRes.status, 200);
  const offCsp = parseCsp(offRes.headers.get('content-security-policy'));
  assert.ok(!(offCsp.get('script-src') || []).includes("'unsafe-inline'"));
  assert.deepEqual(offCsp.get('object-src'), ["'none'"]);

  // /lab & /lab/index.html emit per-request CSP nonce and inject matching nonce onto <script src="/lab/boot.js">
  const lab1 = await worker.fetch(new Request('https://hearthcade.com/lab/index.html'), env, CTX);
  const lab2 = await worker.fetch(new Request('https://hearthcade.com/lab'), env, CTX);
  assert.equal(lab1.status, 200);
  assert.equal(lab2.status, 200);
  const nonceOf = (res) => {
    const csp = parseCsp(res.headers.get('content-security-policy'));
    assert.ok(!(csp.get('script-src') || []).includes("'unsafe-inline'"));
    const tok = (csp.get('script-src') || []).find((x) => x.startsWith("'nonce-") && x.endsWith("'"));
    assert.ok(tok, 'expected nonce token in /lab script-src');
    return tok.slice("'nonce-".length, -1);
  };
  const n1 = nonceOf(lab1), n2 = nonceOf(lab2);
  assert.notEqual(n1, n2, '/lab must emit a fresh nonce per request');
  for (const [res, n] of [[lab1, n1], [lab2, n2]]) {
    const html = await res.text();
    const bootTag = collectHtmlElements(html).find((el) => el.tagName === 'script' && attrOf(el, 'src') === '/lab/boot.js');
    assert.ok(bootTag, 'expected <script src="/lab/boot.js"> in /lab HTML');
    assert.equal(attrOf(bootTag, 'nonce'), n, '/lab/boot.js <script> nonce must match CSP header nonce');
  }
});

// ---- 3. /authorize SSR per-request nonce + omitting form-action 'self' for 302 redirect -----------------------------
test('hc-d5-platform-missing-script-csp: /authorize emits per-request nonces on all inline scripts and omits form-action for 302 redirect', async () => {
  const DB = d1();
  const env = mkEnv(DB);
  const t = Date.now();
  const sessTok = 'auth_csp_session_tok_0123456789abcdef';
  const sid = await sha256(sessTok);
  DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, totp_enabled_at, created_at) VALUES ('u_auth1', 'auth1@x.test', 'AuthOne', '', 'user', 'active', ?, ?)").run(t, t);
  DB.sql.prepare("INSERT INTO passkeys (id, user_id, public_key, alg, sign_count, name, created_at) VALUES ('pk_1', 'u_auth1', 'pk', -7, 0, 'Key', ?)").run(t);
  // 1) Unconfirmed session -> askFactor() renders inline passkey script
  DB.sql.prepare("INSERT INTO sessions (id, user_id, created_at, expires_at, mfa_at, site) VALUES (?, 'u_auth1', ?, ?, NULL, 'app')").run(sid, t, t + 3_600_000);

  const askRes = await worker.fetch(new Request('https://hearthcade.com/authorize?client_id=cli_1', {
    headers: { cookie: `__Host-gcp_session=${sessTok}` },
  }), env, CTX);
  assert.equal(askRes.status, 200);
  const askCsp = parseCsp(askRes.headers.get('content-security-policy'));
  assert.equal(askCsp.has('form-action'), false, '/authorize must omit form-action so 302 client redirects succeed');
  assert.deepEqual(askCsp.get('object-src'), ["'none'"]);
  assert.deepEqual(askCsp.get('base-uri'), ["'self'"]);
  assert.deepEqual(askCsp.get('frame-ancestors'), ["'self'"]);
  assert.ok(!(askCsp.get('script-src') || []).includes("'unsafe-inline'"));
  const askNonceTok = (askCsp.get('script-src') || []).find((x) => x.startsWith("'nonce-") && x.endsWith("'"));
  assert.ok(askNonceTok, '/authorize askFactor CSP includes script-src nonce');
  const askNonce = askNonceTok.slice("'nonce-".length, -1);
  const askScripts = collectHtmlElements(await askRes.text()).filter((el) => el.tagName === 'script');
  assert.ok(askScripts.length >= 2, 'askFactor renders theme + passkey scripts');
  for (const s of askScripts) assert.equal(attrOf(s, 'nonce'), askNonce, 'every <script> in askFactor carries CSP nonce');

  // 2) Confirmed session -> consentPage() renders theme + scope scripts with a fresh distinct nonce
  DB.sql.prepare('UPDATE sessions SET mfa_at = ? WHERE id = ?').run(t, sid);
  const consentRes = await worker.fetch(new Request('https://hearthcade.com/authorize?client_id=cli_1', {
    headers: { cookie: `__Host-gcp_session=${sessTok}` },
  }), env, CTX);
  assert.equal(consentRes.status, 200);
  const consentCsp = parseCsp(consentRes.headers.get('content-security-policy'));
  assert.equal(consentCsp.has('form-action'), false, '/authorize consentPage must omit form-action');
  assert.ok(!(consentCsp.get('script-src') || []).includes("'unsafe-inline'"));
  const consentNonceTok = (consentCsp.get('script-src') || []).find((x) => x.startsWith("'nonce-") && x.endsWith("'"));
  assert.ok(consentNonceTok, '/authorize consentPage CSP includes script-src nonce');
  const consentNonce = consentNonceTok.slice("'nonce-".length, -1);
  assert.notEqual(consentNonce, askNonce, '/authorize must generate a unique nonce per request');
  const consentScripts = collectHtmlElements(await consentRes.text()).filter((el) => el.tagName === 'script');
  assert.ok(consentScripts.length >= 2, 'consentPage renders theme + consent scripts');
  for (const s of consentScripts) assert.equal(attrOf(s, 'nonce'), consentNonce, 'every <script> in consentPage carries CSP nonce');

  // 3) POST approval returns 302 redirect to loopback client URI
  const form = new FormData();
  form.set('handle', 'h_consent_1');
  form.set('decision', 'approve');
  form.set('project_scope', 'all');
  const postRes = await worker.fetch(new Request('https://hearthcade.com/authorize?client_id=cli_1', {
    method: 'POST',
    headers: { origin: 'https://hearthcade.com', cookie: `__Host-gcp_session=${sessTok}` },
    body: form,
  }), env, CTX);
  assert.equal(postRes.status, 302);
  assert.equal(postRes.headers.get('location'), 'http://127.0.0.1:19999/cb?code=auth123');
});

// ---- 4. player.tsx & test-bots.tsx postMessage origin checks & no wildcard '*' ------------------------------------
test('hc-d5-player-postmessage-missing-origin-check: player.tsx and test-bots.tsx validate e.origin, narrow selector, and never postMessage(..., "*")', async () => {
  for (const rel of ['web/src/player.tsx', 'web/src/test-bots.tsx']) {
    const src = read(rel);
    const { code } = await transform(src, { loader: 'tsx', format: 'esm', target: 'es2022', jsx: 'automatic' });
    const ast = acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module' });
    const postMessages = [];
    walkAst(ast, (n) => {
      if (n.type === 'CallExpression' && n.callee?.type === 'MemberExpression' && n.callee.property?.name === 'postMessage') {
        postMessages.push(n);
        const targetArg = n.arguments[1];
        assert.ok(targetArg, `${rel}: postMessage must explicitly specify targetOrigin`);
        assert.ok(!(targetArg.type === 'Literal' && targetArg.value === '*'), `${rel}: postMessage must NEVER use wildcard '*'`);
      }
    });
    assert.ok(postMessages.length > 0, `${rel}: expected postMessage calls`);
  }

  // player.tsx checks e.origin on all inbound message listeners and validates http:/https: via frameTargetOrigin
  const playerSrc = read('web/src/player.tsx');
  const { code: playerJs } = await transform(playerSrc, { loader: 'tsx', format: 'esm', target: 'es2022', jsx: 'automatic' });
  const playerAst = acorn.parse(playerJs, { ecmaVersion: 'latest', sourceType: 'module' });
  const resolveHandlerSlice = (ast, code, arg) => {
    if (arg?.type !== 'Identifier') return code.slice(arg.start, arg.end);
    const defs = [];
    walkAst(ast, (d) => {
      if (d.type === 'VariableDeclarator' && d.id?.name === arg.name && d.init) defs.push(d.init);
      if (d.type === 'FunctionDeclaration' && d.id?.name === arg.name) defs.push(d);
    });
    assert.ok(defs.length > 0, `expected definition for message listener ${arg.name}`);
    return defs.map((d) => code.slice(d.start, d.end)).join('\n');
  };
  let messageListenerCount = 0;
  walkAst(playerAst, (n) => {
    if (
      n.type === 'CallExpression'
      && ((n.callee?.type === 'Identifier' && n.callee.name === 'addEventListener')
        || (n.callee?.type === 'MemberExpression' && n.callee.property?.name === 'addEventListener'))
      && n.arguments[0]?.type === 'Literal'
      && n.arguments[0].value === 'message'
    ) {
      messageListenerCount++;
      const fnSlice = resolveHandlerSlice(playerAst, playerJs, n.arguments[1]);
      assert.match(fnSlice, /\.origin\b/, 'every message listener in player.tsx must verify e.origin');
      assert.match(fnSlice, /\.source\b/, 'every message listener in player.tsx must verify e.source');
    }
  });
  assert.equal(messageListenerCount, 3, 'expected 3 inbound message listeners in player.tsx (capture, main SDK, watchdog)');

  // Extract frameTargetOrigin from player.tsx and verify behavior on valid/invalid URLs
  const fnMatch = playerSrc.match(/(?:export\s+)?function frameTargetOrigin\([^)]*\)[^{]*\{[\s\S]*?\n\}/);
  assert.ok(fnMatch, 'player.tsx defines pure frameTargetOrigin helper');
  const { code: helperJs } = await transform(fnMatch[0].startsWith('export') ? fnMatch[0] : `export ${fnMatch[0]}`, { loader: 'ts', format: 'esm', target: 'es2022' });
  const helperMod = await import(`data:text/javascript,${encodeURIComponent(helperJs)}`);
  globalThis.location ??= { href: 'https://hearthcade.com/g/demo' };
  assert.equal(helperMod.frameTargetOrigin('https://gcp-abc-live.hearthcade.app/~t/tok/'), 'https://gcp-abc-live.hearthcade.app');
  assert.equal(helperMod.frameTargetOrigin('http://127.0.0.1:8787/__game/abc/preview/'), 'http://127.0.0.1:8787');
  assert.equal(helperMod.frameTargetOrigin('/__game/abc/preview/'), new URL(globalThis.location.href).origin);
  for (const bad of ['javascript:alert(1)', 'data:text/html,<script>', 'about:blank', 'blob:https://hearthcade.com/1', '', null, undefined]) {
    assert.equal(helperMod.frameTargetOrigin(bad), null, `frameTargetOrigin must reject ${String(bad)}`);
  }

  // test-bots.tsx narrows selector to iframe[title="Game"] and verifies e.origin in friends_open listener
  const botsSrc = read('web/src/test-bots.tsx');
  const { code: botsJs } = await transform(botsSrc, { loader: 'tsx', format: 'esm', target: 'es2022', jsx: 'automatic' });
  assert.doesNotMatch(botsJs, /querySelectorAll\(\s*['"]iframe['"]\s*\)/, 'test-bots.tsx must not query all iframes (e.g. Norulo)');
  assert.match(botsJs, /querySelectorAll\(\s*['"]iframe\[title="Game"\]['"]\s*\)/, 'test-bots.tsx must narrow selector to iframe[title="Game"]');
  const botsAst = acorn.parse(botsJs, { ecmaVersion: 'latest', sourceType: 'module' });
  let botsMsgListeners = 0;
  walkAst(botsAst, (n) => {
    if (
      n.type === 'CallExpression'
      && ((n.callee?.type === 'Identifier' && n.callee.name === 'addEventListener')
        || (n.callee?.type === 'MemberExpression' && n.callee.property?.name === 'addEventListener'))
      && n.arguments[0]?.type === 'Literal'
      && n.arguments[0].value === 'message'
    ) {
      botsMsgListeners++;
      const fnSlice = resolveHandlerSlice(botsAst, botsJs, n.arguments[1]);
      assert.match(fnSlice, /\.origin\b/, 'test-bots.tsx message listener must verify e.origin');
      assert.match(fnSlice, /\.source\b/, 'test-bots.tsx message listener must verify e.source');
    }
  });
  assert.equal(botsMsgListeners, 1, 'expected 1 inbound message listener in test-bots.tsx');

  // web/public/sdk/gcp.js preserves parent.postMessage(..., '*') for custom/local embedding compatibility
  const gcpSdk = read('web/public/sdk/gcp.js');
  assert.match(gcpSdk, /parent\.postMessage\(/);
});

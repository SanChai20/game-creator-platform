// Shared runtime for HearthCade 1:1 Mirror Sandbox smoke tests.
// Self-contained (Node built-ins only): hard prod-host guard (exit code 2),
// proxy-aware HTTP client with bounded GET retries, signed control/fault helper,
// header/cookie/CSP assertions, and structured suite reporting.
import assert from 'node:assert/strict';

export const PROD_GUARD_EXIT_CODE = 2;
export const SKIP = Symbol('sandbox-smoke:skip');

export const SANDBOX_DEFAULTS = Object.freeze({
  playOrigin: 'https://sandbox.hearthcade.com',
  creatorOrigin: 'https://creator-sandbox.hearthcade.com',
  adminOrigin: 'https://admin-sandbox.hearthcade.com',
  gameHost: 'hearthcade.app',
  gameHostSuffix: '--sandbox',
  pluginUiOrigin: 'https://plugin-ui--sandbox.hearthcade.app',
  timeoutMs: 15_000,
  retries: 2,
});

export const CRON_LANES = Object.freeze([
  { lane: 'minute', cron: '* * * * *' },
  { lane: 'money', cron: '*/10 * * * *' },
  { lane: 'ai', cron: '4,14,24,34,44,54 * * * *' },
  { lane: 'analytics', cron: '7,17,27,37,47,57 * * * *' },
  { lane: 'daily', cron: '17 3 * * *' },
]);

export const FORBIDDEN_EXACT_HOSTS = Object.freeze([
  'hearthcade.com',
  'www.hearthcade.com',
  'creator.hearthcade.com',
  'admin.hearthcade.com',
  'hearthcade.app',
]);

export const FORBIDDEN_PROD_IDS = Object.freeze({
  d1Ids: Object.freeze([
    '111e0b7d-ed5f-4e81-97bd-8ba0444e54bf',
    '9515f845-fe1a-4f43-879a-e0ae9761fda1',
  ]),
  d1Names: Object.freeze(['gcp-db', 'gcp-staging-db']),
  kvIds: Object.freeze([
    'd573f7e6dbe34a35993fd1ac678687c0',
    '64f5549cd4be46db9a7d80f9cbb45be4',
  ]),
  r2Buckets: Object.freeze(['gcp-games', 'gcp-staging-games']),
});

const FORBIDDEN_UUID_SET = new Set([
  ...FORBIDDEN_PROD_IDS.d1Ids,
  ...FORBIDDEN_PROD_IDS.kvIds,
].map((x) => x.toLowerCase()));

const FORBIDDEN_RESOURCE_NAME_SET = new Set([
  ...FORBIDDEN_PROD_IDS.d1Names,
  ...FORBIDDEN_PROD_IDS.r2Buckets,
].map((x) => x.toLowerCase()));

const RESOURCE_ID_ENV_KEYS = Object.freeze([
  'D1_DATABASE_ID',
  'SANDBOX_D1_ID',
  'CF_D1_ID',
  'D1_DATABASE_NAME',
  'SANDBOX_D1_NAME',
  'OAUTH_KV_ID',
  'SANDBOX_KV_ID',
  'CF_KV_ID',
  'GAMES_BUCKET',
  'SANDBOX_R2_BUCKET',
  'R2_BUCKET',
]);

const SANDBOX_COM_RE = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?-)?sandbox\.hearthcade\.com$/;
const SANDBOX_APP_RE = /^[a-z0-9][a-z0-9-]*--sandbox\.hearthcade\.app$/;
const STAGING_HOST_RE = /(?:^|\.)gcp-staging(?:$|[.-])/i;
const PROD_WORKER_DEV_RE = /^(?:game-creator-platform|hearthcade-assistant)(?!-sandbox(?:[.-]|$))[^.]*\.[^.]+\.workers\.dev$/i;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export class ProdGuardError extends Error {
  constructor(message, target = '') {
    super(message);
    this.name = 'ProdGuardError';
    this.code = 'PROD_GUARD';
    this.exitCode = PROD_GUARD_EXIT_CODE;
    this.target = String(target || '');
  }
}

export function isLocalHostname(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/\.+$/, '');
  return LOCAL_HOSTS.has(h) || h.endsWith('.localhost');
}

/**
 * Evaluates whether a single URL is strictly safe for sandbox smoke execution.
 * Returns { ok: true, url, hostname } or { ok: false, reason, target }.
 */
export function checkSandboxUrl(raw, opts = {}) {
  const allowLocal = Boolean(opts.allowLocal);
  if (typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, reason: 'Target URL is empty or not a string.', target: String(raw ?? '') };
  }
  let u;
  try {
    u = new URL(raw.trim());
  } catch {
    return { ok: false, reason: `Target URL is not a valid URL: "${raw}"`, target: raw };
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    return { ok: false, reason: `Unsupported protocol "${u.protocol}" for target "${raw}"`, target: raw };
  }
  const host = u.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host) {
    return { ok: false, reason: `Target URL has no hostname: "${raw}"`, target: raw };
  }
  if (FORBIDDEN_EXACT_HOSTS.includes(host)) {
    return { ok: false, reason: `Refusing production host "${host}"`, target: raw };
  }
  if (STAGING_HOST_RE.test(host)) {
    return { ok: false, reason: `Refusing paytest/staging host "${host}" (gcp-staging* is forbidden)`, target: raw };
  }
  if (PROD_WORKER_DEV_RE.test(host)) {
    return { ok: false, reason: `Refusing production workers.dev host "${host}"`, target: raw };
  }
  if (host === 'hearthcade.com' || host.endsWith('.hearthcade.com')) {
    if (!SANDBOX_COM_RE.test(host)) {
      return {
        ok: false,
        reason: `Refusing non-sandbox hearthcade.com host "${host}" (allowed: sandbox.hearthcade.com, *-sandbox.hearthcade.com)`,
        target: raw,
      };
    }
    if (u.protocol !== 'https:') {
      return { ok: false, reason: `Sandbox hearthcade.com host "${host}" must use https:`, target: raw };
    }
    return { ok: true, url: u, hostname: host };
  }
  if (host === 'hearthcade.app' || host.endsWith('.hearthcade.app')) {
    if (!SANDBOX_APP_RE.test(host)) {
      return {
        ok: false,
        reason: `Refusing non-sandbox hearthcade.app host "${host}" (must match <label>--sandbox.hearthcade.app)`,
        target: raw,
      };
    }
    if (u.protocol !== 'https:') {
      return { ok: false, reason: `Sandbox hearthcade.app host "${host}" must use https:`, target: raw };
    }
    return { ok: true, url: u, hostname: host };
  }
  if (isLocalHostname(host)) {
    if (!allowLocal) {
      return {
        ok: false,
        reason: `Refusing local host "${host}" unless allowLocal / SANDBOX_ALLOW_LOCAL=1 is explicitly enabled`,
        target: raw,
      };
    }
    return { ok: true, url: u, hostname: host };
  }
  if (host.endsWith('.workers.dev') && /-sandbox\./i.test(host)) {
    if (u.protocol !== 'https:') {
      return { ok: false, reason: `Sandbox workers.dev host "${host}" must use https:`, target: raw };
    }
    return { ok: true, url: u, hostname: host };
  }
  return {
    ok: false,
    reason: `Refusing unrecognized non-sandbox host "${host}"`,
    target: raw,
  };
}

/** Throws ProdGuardError (exitCode = 2) if raw is a prod, staging, or non-sandbox URL. */
export function assertSandboxUrl(raw, opts = {}) {
  const res = checkSandboxUrl(raw, opts);
  if (!res.ok) {
    throw new ProdGuardError(`[PROD-GUARD] ${res.reason}`, res.target);
  }
  return res.url;
}

/**
 * Validates one or more sandbox origin URLs (strings, array of strings, or config object).
 * Throws ProdGuardError (exitCode = 2) immediately on any production/staging/invalid host.
 */
export function assertSandboxOrigins(input, opts = {}) {
  const urls = [];
  if (typeof input === 'string') {
    urls.push(input);
  } else if (Array.isArray(input)) {
    for (const item of input) urls.push(item);
  } else if (input && typeof input === 'object') {
    for (const key of ['playOrigin', 'creatorOrigin', 'adminOrigin', 'pluginUiOrigin', 'gameSampleOrigin', 'play', 'creator', 'admin', 'pluginUi', 'base']) {
      if (input[key] !== undefined && input[key] !== null && input[key] !== '') {
        urls.push(input[key]);
      }
    }
  }
  if (!urls.length) {
    throw new ProdGuardError('[PROD-GUARD] No sandbox origins supplied to assertSandboxOrigins().');
  }
  return urls.map((u) => assertSandboxUrl(u, opts));
}

/**
 * Guards against accidentally exporting live Stripe credentials or prod/staging resource IDs
 * into the sandbox smoke test environment.
 */
export function assertSandboxEnv(env = process.env) {
  const stripeKey = String(env.STRIPE_SECRET_KEY || '').trim();
  if (/^(?:sk|rk)_live_/i.test(stripeKey)) {
    throw new ProdGuardError('[PROD-GUARD] Refusing live Stripe key (sk_live_*/rk_live_*) in sandbox smoke environment.', 'STRIPE_SECRET_KEY');
  }
  for (const key of RESOURCE_ID_ENV_KEYS) {
    const val = String(env[key] || '').trim().toLowerCase();
    if (!val) continue;
    if (FORBIDDEN_UUID_SET.has(val) || FORBIDDEN_RESOURCE_NAME_SET.has(val)) {
      throw new ProdGuardError(`[PROD-GUARD] Refusing production/staging resource ID "${env[key]}" in ${key}.`, key);
    }
  }
  for (const [key, rawVal] of Object.entries(env || {})) {
    if (typeof rawVal !== 'string' || !rawVal) continue;
    const lower = rawVal.trim().toLowerCase();
    for (const forbiddenId of FORBIDDEN_UUID_SET) {
      if (lower.includes(forbiddenId)) {
        throw new ProdGuardError(`[PROD-GUARD] Refusing production/staging resource ID "${forbiddenId}" found in ${key}.`, key);
      }
    }
  }
  return true;
}

const trimSlash = (s) => String(s || '').trim().replace(/\/+$/, '');

export function parseCliArgs(argv = []) {
  const out = {
    selfTest: false,
    json: false,
    reportPath: '',
    strict: false,
    help: false,
    suites: [],
    overrides: {},
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Option "${a}" requires a value.`);
      return argv[++i];
    };
    if (a === '--self-test') out.selfTest = true;
    else if (a === '--json') out.json = true;
    else if (a.startsWith('--json=')) { out.json = true; out.reportPath = a.slice(7); }
    else if (a === '--report') out.reportPath = next();
    else if (a.startsWith('--report=')) out.reportPath = a.slice(9);
    else if (a === '--strict' || a === '--require-control') out.strict = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--suite' || a === '--only') out.suites.push(...next().split(',').map((s) => s.trim()).filter(Boolean));
    else if (a.startsWith('--suite=')) out.suites.push(...a.slice(8).split(',').map((s) => s.trim()).filter(Boolean));
    else if (a.startsWith('--only=')) out.suites.push(...a.slice(7).split(',').map((s) => s.trim()).filter(Boolean));
    else if (a === '--play') out.overrides.playOrigin = next();
    else if (a.startsWith('--play=')) out.overrides.playOrigin = a.slice(7);
    else if (a === '--creator') out.overrides.creatorOrigin = next();
    else if (a.startsWith('--creator=')) out.overrides.creatorOrigin = a.slice(10);
    else if (a === '--admin') out.overrides.adminOrigin = next();
    else if (a.startsWith('--admin=')) out.overrides.adminOrigin = a.slice(8);
    else if (a === '--plugin-ui') out.overrides.pluginUiOrigin = next();
    else if (a.startsWith('--plugin-ui=')) out.overrides.pluginUiOrigin = a.slice(12);
    else if (a === '--timeout') out.overrides.timeoutMs = Number(next());
    else if (a.startsWith('--timeout=')) out.overrides.timeoutMs = Number(a.slice(10));
    else if (a === '--retries') out.overrides.retries = Number(next());
    else if (a.startsWith('--retries=')) out.overrides.retries = Number(a.slice(10));
    else if (a.startsWith('-')) throw new Error(`Unknown option: ${a}`);
    else out.suites.push(a.trim());
  }
  return out;
}

export function resolveConfig(env = process.env, cli = {}) {
  const ov = cli.overrides || {};
  const gameHost = String(env.SANDBOX_GAME_HOST || SANDBOX_DEFAULTS.gameHost).trim().toLowerCase();
  const gameHostSuffix = String(env.SANDBOX_GAME_HOST_SUFFIX || SANDBOX_DEFAULTS.gameHostSuffix).trim();
  const playOrigin = trimSlash(ov.playOrigin || env.SANDBOX_PLAY_ORIGIN || env.SANDBOX_BASE || SANDBOX_DEFAULTS.playOrigin);
  const creatorOrigin = trimSlash(ov.creatorOrigin || env.SANDBOX_CREATOR_ORIGIN || SANDBOX_DEFAULTS.creatorOrigin);
  const adminOrigin = trimSlash(ov.adminOrigin || env.SANDBOX_ADMIN_ORIGIN || SANDBOX_DEFAULTS.adminOrigin);
  const pluginUiOrigin = trimSlash(
    ov.pluginUiOrigin || env.SANDBOX_PLUGIN_UI_ORIGIN || `https://plugin-ui${gameHostSuffix}.${gameHost}`,
  );
  const gameSampleOrigin = trimSlash(
    env.SANDBOX_GAME_SAMPLE_ORIGIN || `https://gcp-smokecheck-preview${gameHostSuffix}.${gameHost}`,
  );
  const allowLocal = env.SANDBOX_ALLOW_LOCAL === '1' || Boolean(ov.allowLocal);
  const timeoutRaw = ov.timeoutMs ?? Number(env.SANDBOX_SMOKE_TIMEOUT_MS);
  const retriesRaw = ov.retries ?? Number(env.SANDBOX_SMOKE_RETRIES);
  const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw >= 500 ? Math.floor(timeoutRaw) : SANDBOX_DEFAULTS.timeoutMs;
  const retries = Number.isFinite(retriesRaw) && retriesRaw >= 0 ? Math.min(5, Math.floor(retriesRaw)) : SANDBOX_DEFAULTS.retries;

  const config = {
    playOrigin,
    creatorOrigin,
    adminOrigin,
    gameHost,
    gameHostSuffix,
    pluginUiOrigin,
    gameSampleOrigin,
    controlToken: String(env.SANDBOX_CONTROL_TOKEN || '').trim(),
    paytestKey: String(env.PAYTEST_KEY || '').trim(),
    cfAccessClientId: String(env.CF_ACCESS_CLIENT_ID || '').trim(),
    cfAccessClientSecret: String(env.CF_ACCESS_CLIENT_SECRET || '').trim(),
    testMailToken: String(env.TEST_MAIL_TOKEN || '').trim(),
    stripeWebhookSecret: String(env.STRIPE_WEBHOOK_SECRET || '').trim(),
    stripeConnectWebhookSecret: String(env.STRIPE_CONNECT_WEBHOOK_SECRET || '').trim(),
    stripeAccountsWebhookSecret: String(env.STRIPE_ACCOUNTS_WEBHOOK_SECRET || '').trim(),
    timeoutMs,
    retries,
    allowLocal,
    strict: Boolean(cli.strict),
    proxyConfigured: Boolean(env.HTTPS_PROXY || env.HTTP_PROXY || env.https_proxy || env.http_proxy),
    nodeUseEnvProxy: env.NODE_USE_ENV_PROXY === '1',
  };

  assertSandboxEnv(env);
  assertSandboxOrigins(config, { allowLocal });
  return config;
}

// ---- HTTP client (prod-guarded, proxy-aware, bounded retries on idempotent GET/HEAD) ----
const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const RETRYABLE_STATUSES = new Set([502, 503, 504]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createHttpClient(config, fetchImpl = globalThis.fetch) {
  const allowLocal = Boolean(config?.allowLocal);
  const defaultTimeout = Number(config?.timeoutMs) || SANDBOX_DEFAULTS.timeoutMs;
  const defaultRetries = Number.isFinite(config?.retries) ? config.retries : SANDBOX_DEFAULTS.retries;

  async function request(url, opts = {}) {
    const target = String(url);
    assertSandboxUrl(target, { allowLocal });

    const method = String(opts.method || 'GET').toUpperCase();
    const timeoutMs = Number(opts.timeoutMs) || defaultTimeout;
    const headers = new Headers(opts.headers || {});
    if (!headers.has('user-agent')) headers.set('user-agent', 'hearthcade-sandbox-smoke/1.0');
    if (opts.anonymous !== true) {
      if (config?.cfAccessClientId && config?.cfAccessClientSecret) {
        if (!headers.has('cf-access-client-id')) headers.set('cf-access-client-id', config.cfAccessClientId);
        if (!headers.has('cf-access-client-secret')) headers.set('cf-access-client-secret', config.cfAccessClientSecret);
      }
      if (opts.unauthenticated !== true) {
        if (config?.controlToken) {
          if (!headers.has('x-sandbox-control-token') && !headers.has('x-sandbox-token') && !headers.has('authorization')) {
            headers.set('x-sandbox-control-token', config.controlToken);
          }
        } else if (config?.paytestKey && !headers.has('x-paytest-key')) {
          headers.set('x-paytest-key', config.paytestKey);
        }
      }
    }

    let body = opts.body;
    if (opts.json !== undefined) {
      if (!headers.has('content-type')) headers.set('content-type', 'application/json');
      body = JSON.stringify(opts.json);
    }

    const hasFaultHeader = headers.has('x-sandbox-fault');
    const canRetry = opts.noRetry !== true && !hasFaultHeader && IDEMPOTENT_METHODS.has(method);
    const maxAttempts = canRetry ? Math.max(1, (opts.retries ?? defaultRetries) + 1) : 1;

    let lastErr = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const started = Date.now();
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;
      try {
        const res = await fetchImpl(target, {
          method,
          headers,
          body: method === 'GET' || method === 'HEAD' ? undefined : body,
          redirect: opts.redirect || 'manual',
          signal,
        });
        const text = method === 'HEAD' ? '' : await res.text();
        let json = null;
        if (text) {
          try { json = JSON.parse(text); } catch { /* non-JSON body */ }
        }
        const setCookies = typeof res.headers.getSetCookie === 'function'
          ? res.headers.getSetCookie()
          : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : []);

        const wrapped = {
          url: target,
          method,
          status: res.status,
          ok: res.ok,
          headers: res.headers,
          setCookies,
          text,
          json,
          durationMs: Date.now() - started,
          header: (name) => res.headers.get(name),
        };
        if (canRetry && attempt + 1 < maxAttempts && RETRYABLE_STATUSES.has(res.status)) {
          await sleep(250 * 2 ** attempt + Math.floor(Math.random() * 120));
          continue;
        }
        return wrapped;
      } catch (err) {
        if (err instanceof ProdGuardError) throw err;
        lastErr = err;
        if (canRetry && attempt + 1 < maxAttempts) {
          await sleep(250 * 2 ** attempt + Math.floor(Math.random() * 120));
          continue;
        }
        throw err;
      }
    }
    throw lastErr || new Error(`Request failed: ${method} ${target}`);
  }

  return {
    request,
    get: (url, opts) => request(url, { ...opts, method: 'GET' }),
    head: (url, opts) => request(url, { ...opts, method: 'HEAD' }),
    post: (url, bodyOrOpts, opts) => {
      if (bodyOrOpts && typeof bodyOrOpts === 'object' && ('json' in bodyOrOpts || 'body' in bodyOrOpts || 'headers' in bodyOrOpts)) {
        return request(url, { ...bodyOrOpts, method: 'POST' });
      }
      return request(url, { ...(opts || {}), method: 'POST', json: bodyOrOpts });
    },
    put: (url, body, opts) => request(url, { ...(opts || {}), method: 'PUT', json: body }),
    del: (url, opts) => request(url, { ...opts, method: 'DELETE' }),
  };
}

/**
 * Simple cookie-jar session client bound to one sandbox origin (never shares cookies across origins).
 */
export function createOriginSession(http, origin) {
  const jar = new Map();
  const base = trimSlash(origin);

  const cookieHeader = () => [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');

  function absorbSetCookies(setCookies = []) {
    for (const raw of setCookies) {
      const [kv, ...attrs] = String(raw).split(';');
      const eq = kv.indexOf('=');
      if (eq <= 0) continue;
      const name = kv.slice(0, eq).trim();
      const value = kv.slice(eq + 1).trim();
      const maxAgeAttr = attrs.find((a) => /^max-age\s*=\s*0$/i.test(a.trim()));
      if (maxAgeAttr || value === '') jar.delete(name);
      else jar.set(name, value);
    }
  }

  async function call(method, path, opts = {}) {
    const headers = new Headers(opts.headers || {});
    if (!headers.has('origin')) headers.set('origin', base);
    const ck = cookieHeader();
    if (ck && !headers.has('cookie')) headers.set('cookie', ck);
    const res = await http.request(`${base}${path}`, { ...opts, method, headers });
    absorbSetCookies(res.setCookies);
    return res;
  }

  return {
    origin: base,
    jar,
    cookieHeader,
    get: (path, opts) => call('GET', path, opts),
    post: (path, json, opts) => call('POST', path, { ...(opts || {}), json }),
    put: (path, json, opts) => call('PUT', path, { ...(opts || {}), json }),
    del: (path, opts) => call('DELETE', path, opts),
  };
}

/**
 * Signed Sandbox Control & Fault-Injection client aligned with sandbox-matrix.md §5.1.
 */
export function createControlClient(http, config) {
  const token = String(config.controlToken || '').trim();
  const base = trimSlash(config.playOrigin);

  const accessHeaders = config?.cfAccessClientId && config?.cfAccessClientSecret
    ? { 'CF-Access-Client-Id': config.cfAccessClientId, 'CF-Access-Client-Secret': config.cfAccessClientSecret }
    : {};

  const authHeaders = (extra = {}) => ({
    ...accessHeaders,
    ...(token ? { authorization: `Bearer ${token}`, 'x-sandbox-token': token } : {}),
    ...extra,
  });

  const sandboxTokenHeaders = (extra = {}) => ({
    ...accessHeaders,
    ...(token ? { 'x-sandbox-token': token } : {}),
    ...extra,
  });

  const faultHeaders = (vendor, scenario, extra = {}) => ({
    ...accessHeaders,
    'x-sandbox-fault': `${vendor}:${scenario}`,
    ...(token ? { 'x-sandbox-token': token } : {}),
    ...extra,
  });

  async function health(opts = {}) {
    return http.get(`${base}/__sandbox/health`, {
      ...opts,
      headers: opts.unauthenticated ? {} : authHeaders(opts.headers),
    });
  }

  async function listFaults(opts = {}) {
    return http.get(`${base}/__sandbox/faults`, {
      ...opts,
      noRetry: true,
      headers: opts.unauthenticated ? {} : authHeaders(opts.headers),
    });
  }

  async function setFault(vendor, scenario, opts = {}) {
    const payload = {
      vendor,
      scenario,
      ...(opts.ttl_s != null ? { ttl_s: opts.ttl_s } : { ttl_s: 120 }),
      ...(opts.remaining != null ? { remaining: opts.remaining } : {}),
    };
    return http.post(`${base}/__sandbox/faults`, {
      json: payload,
      noRetry: true,
      unauthenticated: opts.unauthenticated,
      anonymous: opts.anonymous,
      headers: opts.unauthenticated ? {} : authHeaders(opts.headers),
    });
  }

  async function clearFault(vendor) {
    return http.del(`${base}/__sandbox/faults/${encodeURIComponent(vendor)}`, {
      noRetry: true,
      headers: authHeaders(),
    });
  }

  async function clearAllFaults(vendors = []) {
    const errors = [];
    // Attempt bulk delete first (if supported), then explicitly delete listed + known vendors.
    await http.del(`${base}/__sandbox/faults`, { noRetry: true, headers: authHeaders() }).catch(() => null);
    const listed = await listFaults().catch(() => null);
    const toDelete = new Set(vendors);
    if (listed?.ok && listed.json) {
      const f = listed.json.faults ?? listed.json.items ?? listed.json;
      if (Array.isArray(f)) {
        for (const row of f) {
          if (typeof row === 'string') toDelete.add(row);
          else if (row?.vendor) toDelete.add(String(row.vendor));
        }
      } else if (f && typeof f === 'object') {
        for (const k of Object.keys(f)) toDelete.add(k);
      }
    }
    for (const v of toDelete) {
      const r = await clearFault(v).catch((e) => ({ ok: false, status: 0, error: e }));
      if (r && !r.ok && r.status !== 404) {
        errors.push(`${v}: HTTP ${r.status}`);
      }
    }
    return { ok: errors.length === 0, errors };
  }

  async function withFault(vendor, scenario, fn, opts = {}) {
    const setRes = await setFault(vendor, scenario, opts);
    assert.ok(
      setRes.status === 200 || setRes.status === 201 || setRes.status === 204,
      `POST /__sandbox/faults (${vendor}:${scenario}) expected 200/201/204, got ${setRes.status}: ${setRes.text.slice(0, 240)}`,
    );
    try {
      return await fn(setRes);
    } finally {
      await clearFault(vendor).catch(() => null);
    }
  }

  async function getInbox(channel, params = {}) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return http.get(`${base}/__sandbox/inbox/${encodeURIComponent(channel)}${suffix}`, {
      noRetry: true,
      headers: authHeaders(),
    });
  }

  async function clearInbox(channel) {
    return http.del(`${base}/__sandbox/inbox/${encodeURIComponent(channel)}`, {
      noRetry: true,
      headers: authHeaders(),
    });
  }

  async function runCron(cron, opts = {}) {
    return http.post(`${base}/__sandbox/cron`, {
      json: { cron },
      noRetry: true,
      unauthenticated: opts.unauthenticated,
      anonymous: opts.anonymous,
      timeoutMs: opts.timeoutMs || Math.max(config.timeoutMs, 60_000),
      headers: opts.unauthenticated ? {} : authHeaders(opts.headers),
    });
  }

  async function getState(prefix = '') {
    const qs = prefix ? `?prefix=${encodeURIComponent(prefix)}` : '';
    return http.get(`${base}/__sandbox/state${qs}`, {
      noRetry: true,
      headers: authHeaders(),
    });
  }

  async function clearState(prefix = '', extra = {}) {
    const qs = prefix ? `?prefix=${encodeURIComponent(prefix)}` : '';
    const payload = {
      ...(prefix ? { prefix } : {}),
      ...(Array.isArray(extra?.user_ids) && extra.user_ids.length ? { user_ids: extra.user_ids } : {}),
      ...(Array.isArray(extra?.project_ids) && extra.project_ids.length ? { project_ids: extra.project_ids } : {}),
      ...(Array.isArray(extra?.emails) && extra.emails.length ? { emails: extra.emails } : {}),
    };
    return http.del(`${base}/__sandbox/state${qs}`, {
      ...(Object.keys(payload).length ? { json: payload } : {}),
      noRetry: true,
      headers: authHeaders(),
    });
  }

  return {
    hasToken: Boolean(token),
    authHeaders,
    sandboxTokenHeaders,
    faultHeaders,
    health,
    listFaults,
    setFault,
    clearFault,
    clearAllFaults,
    withFault,
    getInbox,
    clearInbox,
    runCron,
    getState,
    clearState,
  };
}

// ---- Header, CSP, Robots & Cookie assertion helpers -------------------------------------

function getHeaderValue(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return Array.isArray(v) ? v.join(', ') : String(v);
  }
  return null;
}

export function hasRobotsNoindex(headers) {
  const val = String(getHeaderValue(headers, 'x-robots-tag') || '').toLowerCase();
  const tokens = val.split(/[\s,;]+/).filter(Boolean);
  return tokens.includes('noindex') && tokens.includes('nofollow');
}

export function assertRobotsNoindex(res, label = '') {
  const tag = getHeaderValue(res.headers, 'x-robots-tag');
  assert.ok(
    hasRobotsNoindex(res.headers),
    `${label || res.url}: expected X-Robots-Tag containing "noindex, nofollow", got "${tag ?? '<missing>'}"`,
  );
}

export function parseCsp(cspHeader) {
  const map = new Map();
  for (const rawPart of String(cspHeader || '').split(';')) {
    const part = rawPart.trim();
    if (!part) continue;
    const tokens = part.split(/\s+/).filter(Boolean);
    const name = tokens.shift().toLowerCase();
    if (!map.has(name)) map.set(name, tokens);
  }
  return map;
}

export function hasFrameAncestors(headers, expectedToken) {
  const csp = parseCsp(getHeaderValue(headers, 'content-security-policy'));
  const vals = csp.get('frame-ancestors') || [];
  return vals.includes(expectedToken);
}

export function isStrictRobotsDisallowAll(body) {
  const lines = String(body || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/#.*$/, '').trim())
    .filter(Boolean);
  const hasUaAll = lines.some((l) => /^user-agent:\s*\*$/i.test(l));
  const hasDisallowAll = lines.some((l) => /^disallow:\s*\/$/i.test(l));
  const hasAllow = lines.some((l) => /^allow:/i.test(l));
  const hasSitemap = lines.some((l) => /^sitemap:/i.test(l));
  return hasUaAll && hasDisallowAll && !hasAllow && !hasSitemap;
}

export function assertNoProdCookieDomain(setCookies = [], label = '') {
  for (const sc of setCookies) {
    const raw = String(sc || '');
    const domainMatch = raw.match(/(?:^|;\s*)domain\s*=\s*([^;]+)/i);
    if (domainMatch) {
      const dom = domainMatch[1].trim().toLowerCase().replace(/^\./, '');
      assert.notEqual(dom, 'hearthcade.com', `${label}: Set-Cookie must NEVER scope to Domain=.hearthcade.com (${raw})`);
      assert.notEqual(dom, 'sandbox.hearthcade.com', `${label}: Set-Cookie must be host-only, not Domain=.sandbox.hearthcade.com (${raw})`);
    }
    const name = raw.split('=')[0].trim();
    assert.notEqual(name, '__Secure-gcp_session', `${label}: sandbox must never issue __Secure-gcp_session (${raw})`);
    assert.notEqual(name, '__Secure-gcp_ads', `${label}: sandbox must never issue __Secure-gcp_ads (${raw})`);
  }
}

export function assertHostOnlyCookies(setCookies = [], label = '') {
  assertNoProdCookieDomain(setCookies, label);
  for (const sc of setCookies) {
    const raw = String(sc || '');
    const name = raw.split('=')[0].trim();
    if (/^(?:__Host-|__Secure-)?gcp_(?:session|admin|guest|ads)$/.test(name)) {
      assert.ok(!/(?:^|;\s*)domain\s*=/i.test(raw), `${label}: cookie ${name} must be host-only (no Domain attribute): ${raw}`);
      assert.ok(name.startsWith('__Host-'), `${label}: HTTPS sandbox cookie must use __Host- prefix, got ${name}`);
      assert.ok(/(?:^|;\s*)secure(?:\s*;|$)/i.test(raw), `${label}: cookie ${name} must have Secure flag`);
      assert.ok(/(?:^|;\s*)path\s*=\s*\/(?:\s*;|$)/i.test(raw), `${label}: cookie ${name} must have Path=/`);
    }
  }
}

export function assertNoSetCookie(res, label = '') {
  const cookies = Array.isArray(res.setCookies)
    ? res.setCookies
    : (typeof res.headers?.getSetCookie === 'function' ? res.headers.getSetCookie() : []);
  assert.equal(
    cookies.length,
    0,
    `${label || res.url}: expected ZERO Set-Cookie headers, got ${JSON.stringify(cookies)}`,
  );
}

// ---- Suite runner -----------------------------------------------------------------------

export function createSuiteRunner(suiteName, opts = {}) {
  const quiet = Boolean(opts.quiet);
  const checks = [];
  const suiteStarted = Date.now();

  async function check(name, fn) {
    const t0 = Date.now();
    try {
      const result = await fn();
      const durationMs = Date.now() - t0;
      if (result === SKIP || (result && typeof result === 'object' && result.skip === true)) {
        const reason = typeof result === 'object' && result.reason ? result.reason : 'skipped';
        checks.push({ suite: suiteName, name, status: 'skip', durationMs, detail: reason });
        if (!quiet) console.log(`  - [${suiteName}] ${name} (skipped: ${reason})`);
        return { status: 'skip', reason };
      }
      const detail = typeof result === 'string' ? result : undefined;
      checks.push({ suite: suiteName, name, status: 'pass', durationMs, ...(detail ? { detail } : {}) });
      if (!quiet) console.log(`  ✓ [${suiteName}] ${name}${detail ? ` — ${detail}` : ''} (${durationMs}ms)`);
      return { status: 'pass', detail };
    } catch (err) {
      if (err instanceof ProdGuardError) throw err;
      const durationMs = Date.now() - t0;
      const msg = String(err?.message || err);
      checks.push({ suite: suiteName, name, status: 'fail', durationMs, error: msg });
      if (!quiet) console.error(`  ✗ [${suiteName}] ${name} (${durationMs}ms)\n      ${msg.split('\n').slice(0, 6).join('\n      ')}`);
      return { status: 'fail', error: msg };
    }
  }

  function summary() {
    const passed = checks.filter((c) => c.status === 'pass').length;
    const failed = checks.filter((c) => c.status === 'fail').length;
    const skipped = checks.filter((c) => c.status === 'skip').length;
    return {
      suite: suiteName,
      passed,
      failed,
      skipped,
      total: checks.length,
      durationMs: Date.now() - suiteStarted,
      checks,
    };
  }

  return { check, summary, checks };
}

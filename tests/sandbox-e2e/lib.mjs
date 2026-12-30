// Core harness for HearthCade persistent Sandbox End-to-End tests.
// Self-contained: hard prod-host guard (exit code 2), run-scoped resource naming (`sbx_e2e_<ts>_<rand>`),
// per-host cookie-jar HTTP client, `/__sandbox/*` control & fault client, WebSocket/crypto helpers,
// and mandatory `finally` cleanup ledger with zero-residue read-back verification.
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import dns from 'node:dns';
import net from 'node:net';

export const PROD_GUARD_EXIT_CODE = 2;
export const SKIP = Symbol('skip');

export const SANDBOX_DEFAULTS = Object.freeze({
  play: 'https://sandbox.hearthcade.com',
  creator: 'https://creator-sandbox.hearthcade.com',
  admin: 'https://admin-sandbox.hearthcade.com',
  gameHost: 'hearthcade.app',
  gameHostSuffix: '--sandbox',
  pluginUiOrigin: 'https://plugin-ui--sandbox.hearthcade.app',
});

export const ALLOWED_SANDBOX_COM_HOSTS = Object.freeze(new Set([
  'sandbox.hearthcade.com',
  'creator-sandbox.hearthcade.com',
  'admin-sandbox.hearthcade.com',
]));

export const FORBIDDEN_EXACT_HOSTS = Object.freeze(new Set([
  'hearthcade.com',
  'www.hearthcade.com',
  'creator.hearthcade.com',
  'admin.hearthcade.com',
  'hearthcade.app',
]));

export const FORBIDDEN_RESOURCE_IDS = Object.freeze([
  '111e0b7d-ed5f-4e81-97bd-8ba0444e54bf', // prod D1 gcp-db
  '9515f845-fe1a-4f43-879a-e0ae9761fda1', // paytest D1 gcp-staging-db
  'd573f7e6dbe34a35993fd1ac678687c0',     // prod KV gcp-oauth
  '64f5549cd4be46db9a7d80f9cbb45be4',     // paytest KV gcp-staging-oauth
]);

export const INBOX_CHANNELS = Object.freeze(['email', 'ads', 'push', 'norulo']);

export const ALL_FAULT_VENDORS = Object.freeze([
  'email',
  'norulo',
  'ads',
  'turnstile',
  'turn',
  'push',
  'desktop',
  'ai',
  'stripe',
]);

export const CRON_LANES = Object.freeze({
  minute: '* * * * *',
  money: '*/10 * * * *',
  ai: '4,14,24,34,44,54 * * * *',
  analytics: '7,17,27,37,47,57 * * * *',
  daily: '17 3 * * *',
});

export class ProdGuardError extends Error {
  constructor(message, detail = {}) {
    super(message);
    this.name = 'ProdGuardError';
    this.code = 'PROD_GUARD_VIOLATION';
    this.exitCode = PROD_GUARD_EXIT_CODE;
    this.detail = detail;
  }
}

export class CleanupVerificationError extends Error {
  constructor(message, residuals = {}) {
    super(message);
    this.name = 'CleanupVerificationError';
    this.code = 'CLEANUP_RESIDUE_DETECTED';
    this.residuals = residuals;
  }
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Pins DNS resolution to IPv4-first and disables Node.js Happy Eyeballs (`autoSelectFamily`)
 * so dual-stack hosts do not randomly alternate between IPv6 and IPv4 across TCP sockets mid-run,
 * which would change `cf-connecting-ip` and break IP-bound checks (login cooldown & Play <-> Creator handoff).
 */
export function pinStableIpFamily() {
  if (typeof dns.setDefaultResultOrder === 'function') dns.setDefaultResultOrder('ipv4first');
  if (typeof net.setDefaultAutoSelectFamily === 'function') net.setDefaultAutoSelectFamily(false);
}

const TRANSIENT_TRANSPORT_CODES = Object.freeze(new Set([
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'ECONNRESET',
  'EPIPE',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EAI_AGAIN',
]));

/**
 * Returns true ONLY for low-level transport/proxy socket drops (e.g. idle keep-alive
 * `UND_ERR_SOCKET: other side closed` through local HTTP proxies). Never matches
 * HTTP status errors, caller aborts/timeouts, or ProdGuardError.
 */
export function isTransientTransportError(err) {
  if (!err || err instanceof ProdGuardError) return false;
  if (err.name === 'AbortError' || err.name === 'TimeoutError') return false;
  let cur = err;
  for (let depth = 0; cur && depth < 5; depth++) {
    const code = typeof cur.code === 'string' ? cur.code : '';
    if (code && TRANSIENT_TRANSPORT_CODES.has(code)) return true;
    const msg = typeof cur.message === 'string' ? cur.message : '';
    if (/other side closed|socket hang up|UND_ERR_SOCKET|ECONNRESET|EPIPE/i.test(msg)) return true;
    cur = cur.cause;
  }
  return false;
}

/**
 * Executes fetch() + res.text() with bounded retry strictly on transient socket/proxy
 * transport drops. HTTP 4xx/5xx responses are NEVER retried.
 */
export async function fetchTextWithTransportRetry(url, init = {}, opts = {}) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 45_000;
  const maxRetries = opts.noRetry ? 0 : Math.max(0, Math.min(4, Number.isFinite(opts.maxRetries) ? opts.maxRetries : 2));
  const backoffMs = Number.isFinite(opts.backoffMs) && opts.backoffMs >= 0 ? opts.backoffMs : 250;
  const callerSignal = opts.signal;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
    try {
      const res = await fetchImpl(url, { ...init, signal });
      const text = await res.text();
      return { res, text };
    } catch (err) {
      if (callerSignal?.aborted || !isTransientTransportError(err) || attempt >= maxRetries) {
        throw err;
      }
      if (backoffMs > 0) await sleep(backoffMs * 2 ** attempt);
    }
  }
  throw new Error(`fetchTextWithTransportRetry exhausted for ${url}`);
}

const normHost = (host) => String(host || '').trim().toLowerCase().replace(/\.+$/, '');
const isLoopbackHost = (host) => host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';

/**
 * Validates a single origin/URL against the hard prod-host guard.
 * Refuses production hosts (`hearthcade.com`, `creator.`, `admin.`, `www.`),
 * non-`--sandbox` `.hearthcade.app` hosts (including multi-level labels), and `gcp-staging*`.
 */
export function validateSandboxOrigin(rawUrl, label = 'origin', opts = {}) {
  const allowLocalhost = opts.allowLocalhost === true;
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new ProdGuardError(`Refusing empty ${label}.`, { label, rawUrl });
  }
  let url;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    throw new ProdGuardError(`Refusing invalid ${label} URL: ${rawUrl}`, { label, rawUrl });
  }
  if (url.protocol !== 'https:' && !(allowLocalhost && url.protocol === 'http:' && isLoopbackHost(normHost(url.hostname)))) {
    throw new ProdGuardError(`Refusing non-HTTPS ${label}: ${rawUrl}`, { label, rawUrl });
  }
  const host = normHost(url.hostname);
  if (!host) {
    throw new ProdGuardError(`Refusing ${label} with empty hostname: ${rawUrl}`, { label, rawUrl });
  }
  if (FORBIDDEN_EXACT_HOSTS.has(host)) {
    throw new ProdGuardError(`PROD GUARD REFUSED ${label}: forbidden production host "${host}".`, { label, host, rawUrl });
  }
  if (host === 'gcp-staging' || host.startsWith('gcp-staging.') || host.startsWith('gcp-staging-') || host.includes('.gcp-staging')) {
    throw new ProdGuardError(`PROD GUARD REFUSED ${label}: forbidden paytest host "${host}" (gcp-staging*).`, { label, host, rawUrl });
  }
  if (host.endsWith('.hearthcade.com')) {
    if (!ALLOWED_SANDBOX_COM_HOSTS.has(host)) {
      throw new ProdGuardError(`PROD GUARD REFUSED ${label}: non-sandbox hearthcade.com host "${host}".`, { label, host, rawUrl });
    }
    return url.origin;
  }
  if (host.endsWith('.hearthcade.app')) {
    const labelPart = host.slice(0, -'.hearthcade.app'.length);
    if (!labelPart || labelPart.includes('.') || !labelPart.endsWith('--sandbox')) {
      throw new ProdGuardError(`PROD GUARD REFUSED ${label}: game host "${host}" must be single-level *--sandbox.hearthcade.app.`, { label, host, rawUrl });
    }
    return url.origin;
  }
  if (allowLocalhost && isLoopbackHost(host)) {
    return url.origin;
  }
  throw new ProdGuardError(`PROD GUARD REFUSED ${label}: unrecognized non-sandbox host "${host}".`, { label, host, rawUrl });
}

/**
 * Validates that no live credentials or production/paytest resource identifiers were passed in env.
 */
export function assertNoLiveSecretsOrIds(env = {}) {
  const stripeKey = String(env.STRIPE_SECRET_KEY || '').trim();
  if (/^(?:sk|rk)_live_/i.test(stripeKey)) {
    throw new ProdGuardError('PROD GUARD REFUSED: live STRIPE_SECRET_KEY detected.');
  }
  const joined = Object.entries(env)
    .filter(([k]) => /SANDBOX|DB|KV|R2|BUCKET|ORIGIN|HOST|URL|BASE/i.test(k))
    .map(([, v]) => String(v || ''))
    .join(' ');
  for (const id of FORBIDDEN_RESOURCE_IDS) {
    if (joined.includes(id)) {
      throw new ProdGuardError(`PROD GUARD REFUSED: forbidden prod/paytest Cloudflare resource ID "${id}" detected.`);
    }
  }
  if (/\bgcp-(?:staging-)?(?:db|games|oauth)\b/i.test(joined)) {
    throw new ProdGuardError('PROD GUARD REFUSED: forbidden prod/paytest resource name (gcp-db/gcp-games/gcp-staging-*) detected.');
  }
}

/**
 * Validates all sandbox target origins and host config; throws ProdGuardError (exitCode=2) on any violation.
 */
export function assertSandboxOrigins(config, opts = {}) {
  if (!config || typeof config !== 'object') {
    throw new ProdGuardError('PROD GUARD REFUSED: missing sandbox config object.');
  }
  const play = validateSandboxOrigin(config.play, 'play origin', opts);
  const creator = validateSandboxOrigin(config.creator, 'creator origin', opts);
  const admin = validateSandboxOrigin(config.admin, 'admin origin', opts);
  if (config.pluginUiOrigin) {
    validateSandboxOrigin(config.pluginUiOrigin, 'plugin-ui origin', opts);
  }
  const gameHost = normHost(config.gameHost || SANDBOX_DEFAULTS.gameHost);
  const suffix = String(config.gameHostSuffix ?? SANDBOX_DEFAULTS.gameHostSuffix).trim();
  if (!opts.allowLocalhost) {
    if (gameHost !== 'hearthcade.app') {
      throw new ProdGuardError(`PROD GUARD REFUSED: unexpected gameHost "${gameHost}" (expected "hearthcade.app").`);
    }
    if (suffix !== '--sandbox') {
      throw new ProdGuardError(`PROD GUARD REFUSED: gameHostSuffix must be "--sandbox", got "${suffix}".`);
    }
  } else if (gameHost.endsWith('hearthcade.app') && suffix !== '--sandbox') {
    throw new ProdGuardError(`PROD GUARD REFUSED: gameHostSuffix for hearthcade.app must be "--sandbox", got "${suffix}".`);
  }
  if (config.env) {
    assertNoLiveSecretsOrIds(config.env);
  }
  return {
    play,
    creator,
    admin,
    gameHost,
    gameHostSuffix: suffix,
    pluginUiOrigin: config.pluginUiOrigin
      ? validateSandboxOrigin(config.pluginUiOrigin, 'plugin-ui origin', opts)
      : `https://plugin-ui${suffix}.${gameHost}`,
  };
}

/**
 * Resolves Sandbox E2E configuration from environment variables and validates via `assertSandboxOrigins`.
 */
export function resolveSandboxConfig(env = process.env, opts = {}) {
  const raw = {
    play: env.SANDBOX_PLAY_ORIGIN || env.PLAY_ORIGIN || SANDBOX_DEFAULTS.play,
    creator: env.SANDBOX_CREATOR_ORIGIN || env.CREATOR_ORIGIN || SANDBOX_DEFAULTS.creator,
    admin: env.SANDBOX_ADMIN_ORIGIN || env.ADMIN_ORIGIN || SANDBOX_DEFAULTS.admin,
    gameHost: env.SANDBOX_GAME_HOST || SANDBOX_DEFAULTS.gameHost,
    gameHostSuffix: env.SANDBOX_GAME_HOST_SUFFIX ?? SANDBOX_DEFAULTS.gameHostSuffix,
    pluginUiOrigin: env.SANDBOX_PLUGIN_UI_ORIGIN || SANDBOX_DEFAULTS.pluginUiOrigin,
    env,
  };
  const verified = assertSandboxOrigins(raw, opts);
  return {
    ...verified,
    controlToken: String(env.SANDBOX_CONTROL_TOKEN || '').trim(),
    testMailToken: String(env.TEST_MAIL_TOKEN || '').trim(),
    paytestKey: String(env.PAYTEST_KEY || '').trim(),
    cfAccessClientId: String(env.CF_ACCESS_CLIENT_ID || '').trim(),
    cfAccessClientSecret: String(env.CF_ACCESS_CLIENT_SECRET || '').trim(),
    stripeWebhookSecret: String(env.STRIPE_WEBHOOK_SECRET || '').trim(),
    stripeConnectWebhookSecret: String(env.STRIPE_CONNECT_WEBHOOK_SECRET || '').trim(),
    stripeAccountsWebhookSecret: String(env.STRIPE_ACCOUNTS_WEBHOOK_SECRET || '').trim(),
    noruloSigningKey: String(env.NORULO_TOKEN_SIGNING_KEY || '').trim(),
    adminEmail: String(env.SANDBOX_ADMIN_EMAIL || env.ADMIN_EMAIL || '').trim(),
    allowLocalhost: opts.allowLocalhost === true,
  };
}

/**
 * Runs `assertSandboxOrigins`; on violation prints clear error and exits process with code 2.
 */
export function enforceSandboxOriginsOrExit(config, opts = {}) {
  try {
    return assertSandboxOrigins(config, opts);
  } catch (err) {
    const code = err instanceof ProdGuardError ? err.exitCode : PROD_GUARD_EXIT_CODE;
    console.error(`[sandbox-e2e] FATAL ${err.message}`);
    process.exit(code);
  }
}

// ----- Unique Run-Scoped Naming -------------------------------------------------------------------
export const RUN_ID_RE = /^sbx_e2e_\d{8,14}_[0-9a-f]{8}$/;
export const DISPLAY_NAME_MIN = 2;
export const DISPLAY_NAME_MAX = 16;
export const SLUG_MAX = 48;
export const ROOM_MAX = 40;

/**
 * Generates a unique run identity prefixed with `sbx_e2e_<ts>_<rand>` for all created accounts,
 * projects, slugs, KV keys, R2 paths, and rooms.
 * Display names are clamped to 2..16 characters to match `src/public-text.js` (`PROFILE_TEXT`),
 * while emails always retain the full `sbx_e2e_<ts>_<rand>` prefix for zero-residue cleanup.
 */
export function createRunIdentity(nowMs = Date.now(), randHex = randomBytes(4).toString('hex')) {
  const ts = Math.floor(nowMs / 1000);
  const rand = String(randHex).toLowerCase().replace(/[^0-9a-f]/g, '').padEnd(8, '0').slice(0, 8);
  const id = `sbx_e2e_${ts}_${rand}`;
  const slugPrefix = id.replace(/_/g, '-');
  const sanitize = (tag, sep = '_') => {
    const cleaned = String(tag || 'item')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, sep);
    return (sep ? cleaned.replace(new RegExp(`^\\${sep}+|\\${sep}+$`, 'g'), '') : cleaned).slice(0, 20) || 'item';
  };

  return Object.freeze({
    id,
    prefix: id,
    slugPrefix,
    createdAt: nowMs,
    email(tag = 'user', domain = 'sandbox-e2e.invalid') {
      return `${id}_${sanitize(tag, '_')}@${domain}`;
    },
    slug(tag = 'game') {
      return `${slugPrefix}-${sanitize(tag, '-')}`.slice(0, SLUG_MAX).replace(/-+$/, '');
    },
    projectTitle(tag = 'Game') {
      return `${id} ${String(tag).trim().slice(0, 32)}`.slice(0, 72);
    },
    displayName(tag = 'user') {
      const rolePart = sanitize(tag, '').slice(0, 6);
      return `Sbx${rand.slice(0, 6)}${rolePart}`.slice(0, DISPLAY_NAME_MAX);
    },
    kvKey(tag = 'key') {
      return `${id}:${sanitize(tag, '_')}`;
    },
    r2Key(tag = 'obj') {
      return `${id}/${sanitize(tag, '_')}`;
    },
    room(tag = 'lobby') {
      return `${slugPrefix}-${sanitize(tag, '-')}`.slice(0, ROOM_MAX).replace(/-+$/, '');
    },
    belongsToRun(value) {
      const s = String(value || '').toLowerCase();
      return s.includes(id) || s.includes(slugPrefix);
    },
  });
}

// ----- Per-Host Cookie-Jar HTTP Client ------------------------------------------------------------
function parseSetCookie(header) {
  const parts = String(header || '').split(';').map((p) => p.trim());
  const first = parts.shift() || '';
  const eq = first.indexOf('=');
  if (eq <= 0) return null;
  const name = first.slice(0, eq).trim();
  const value = first.slice(eq + 1).trim();
  const attrs = {};
  for (const p of parts) {
    const i = p.indexOf('=');
    if (i < 0) attrs[p.toLowerCase()] = true;
    else attrs[p.slice(0, i).trim().toLowerCase()] = p.slice(i + 1).trim();
  }
  return { name, value, attrs, raw: header };
}

/**
 * Multi-origin HTTP client with strict per-host cookie isolation (mirroring browser `__Host-` behavior),
 * hard prod-host validation on every single request, and optional fault/cookie injection.
 */
export function createHttpClient(defaultOrigin, opts = {}) {
  const allowLocalhost = opts.allowLocalhost === true;
  const controlToken = opts.controlToken || '';
  const paytestKey = opts.paytestKey || '';
  const cfAccessClientId = String(opts.cfAccessClientId ?? process.env.CF_ACCESS_CLIENT_ID ?? '').trim();
  const cfAccessClientSecret = String(opts.cfAccessClientSecret ?? process.env.CF_ACCESS_CLIENT_SECRET ?? '').trim();
  const baseOrigin = validateSandboxOrigin(defaultOrigin, 'client defaultOrigin', { allowLocalhost });
  /** @type {Map<string, Map<string, string>>} */
  const jars = new Map();
  const leakedDomainCookies = [];

  const jarFor = (host) => {
    const h = normHost(host);
    if (!jars.has(h)) jars.set(h, new Map());
    return jars.get(h);
  };

  function cookieHeaderFor(host, extraCookies) {
    const entries = [...jarFor(host).entries()].map(([k, v]) => `${k}=${v}`);
    if (Array.isArray(extraCookies)) {
      entries.push(...extraCookies.filter(Boolean));
    } else if (typeof extraCookies === 'string' && extraCookies.trim()) {
      entries.push(extraCookies.trim());
    }
    return entries.join('; ');
  }

  function storeSetCookies(host, setCookies) {
    const parsed = [];
    const jar = jarFor(host);
    for (const raw of setCookies) {
      const c = parseSetCookie(raw);
      if (!c) continue;
      parsed.push(c);
      if (c.attrs.domain && /(?:^|\.)hearthcade\.com$/i.test(String(c.attrs.domain))) {
        leakedDomainCookies.push({ host, raw, domain: c.attrs.domain });
      }
      const maxAge = c.attrs['max-age'] !== undefined ? Number(c.attrs['max-age']) : null;
      if (maxAge === 0 || c.value === '') {
        jar.delete(c.name);
      } else {
        jar.set(c.name, c.value);
      }
    }
    return parsed;
  }

  async function request(method, pathOrUrl, body = undefined, extra = {}) {
    const targetUrl = /^https?:\/\//i.test(pathOrUrl) ? pathOrUrl : `${extra.origin || baseOrigin}${pathOrUrl}`;
    validateSandboxOrigin(targetUrl, `${method} target`, { allowLocalhost });
    const parsedUrl = new URL(targetUrl);
    const host = normHost(parsedUrl.hostname);

    const headers = {};
    if (body !== undefined && !extra.raw) headers['content-type'] = 'application/json';
    if (extra.omitOrigin !== true) {
      headers.origin = extra.spoofOrigin ?? parsedUrl.origin;
    }
    const cookieStr = extra.rawCookieHeader !== undefined
      ? extra.rawCookieHeader
      : cookieHeaderFor(host, extra.extraCookies);
    if (cookieStr) headers.cookie = cookieStr;

    if (extra.anonymous !== true && cfAccessClientId && cfAccessClientSecret) {
      headers['CF-Access-Client-Id'] = cfAccessClientId;
      headers['CF-Access-Client-Secret'] = cfAccessClientSecret;
    }
    if (extra.fault && controlToken) {
      headers['x-sandbox-fault'] = extra.fault;
      headers['x-sandbox-token'] = controlToken;
    } else if (extra.withSandboxToken && controlToken) {
      headers['x-sandbox-token'] = controlToken;
    } else if (extra.anonymous !== true && extra.unauthenticated !== true) {
      if (controlToken) headers['x-sandbox-control-token'] = controlToken;
      else if (paytestKey) headers['x-paytest-key'] = paytestKey;
    }
    if (extra.headers) {
      for (const [k, v] of Object.entries(extra.headers)) {
        if (v === undefined || v === null) delete headers[k.toLowerCase()];
        else headers[k] = String(v);
      }
    }

    const fetchBody =
      body === undefined
        ? undefined
        : extra.raw || typeof body === 'string' || body instanceof Uint8Array
          ? body
          : JSON.stringify(body);

    const { res, text } = await fetchTextWithTransportRetry(
      targetUrl,
      {
        method,
        redirect: extra.redirect || 'manual',
        headers,
        body: fetchBody,
      },
      {
        timeoutMs: extra.timeoutMs || 45_000,
        signal: extra.signal,
        noRetry: extra.noRetry === true,
        maxRetries: extra.maxRetries,
        backoffMs: extra.backoffMs,
        fetchImpl: extra.fetchImpl,
      },
    );

    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    const parsedCookies = extra.ignoreSetCookie ? setCookies.map(parseSetCookie).filter(Boolean) : storeSetCookies(host, setCookies);
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-JSON */ }
    return {
      status: res.status,
      ok: res.ok,
      json,
      text,
      headers: res.headers,
      setCookies,
      parsedCookies,
      url: targetUrl,
    };
  }

  return {
    origin: baseOrigin,
    request,
    get: (p, x) => request('GET', p, undefined, x),
    head: (p, x) => request('HEAD', p, undefined, x),
    post: (p, b, x) => request('POST', p, b, x),
    put: (p, b, x) => request('PUT', p, b, x),
    patch: (p, b, x) => request('PATCH', p, b, x),
    del: (p, b, x) => request('DELETE', p, b, x),
    getCookie: (name, origin = baseOrigin) => jarFor(new URL(origin).hostname).get(name) || null,
    setCookie: (name, value, origin = baseOrigin) => jarFor(new URL(origin).hostname).set(name, value),
    cookieHeader: (origin = baseOrigin) => cookieHeaderFor(new URL(origin).hostname),
    clearCookies: (origin = baseOrigin) => jarFor(new URL(origin).hostname).clear(),
    getLeakedDomainCookies: () => [...leakedDomainCookies],
  };
}

// ----- Sandbox Control API Client (`/__sandbox/*`) ------------------------------------------------
export function createControlClient(config, run) {
  const playOrigin = validateSandboxOrigin(config.play, 'control playOrigin', { allowLocalhost: config.allowLocalhost });
  const token = config.controlToken || '';
  const accessHeaders = config.cfAccessClientId && config.cfAccessClientSecret
    ? { 'CF-Access-Client-Id': config.cfAccessClientId, 'CF-Access-Client-Secret': config.cfAccessClientSecret }
    : {};

  const authHeaders = (extra = {}) => ({
    ...accessHeaders,
    ...(token ? { authorization: `Bearer ${token}`, 'x-sandbox-token': token } : {}),
    origin: playOrigin,
    ...extra,
  });

  async function call(method, path, body = undefined, extra = {}) {
    const url = `${playOrigin}${path}`;
    validateSandboxOrigin(url, `control ${method} ${path}`, { allowLocalhost: config.allowLocalhost });
    const headers = authHeaders({
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(extra.headers || {}),
    });
    const { res, text } = await fetchTextWithTransportRetry(
      url,
      {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      },
      {
        timeoutMs: extra.timeoutMs || 60_000,
        signal: extra.signal,
        noRetry: extra.noRetry === true,
        maxRetries: extra.maxRetries,
        backoffMs: extra.backoffMs,
        fetchImpl: extra.fetchImpl,
      },
    );
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-JSON */ }
    return { status: res.status, ok: res.ok, json, text, headers: res.headers };
  }

  return {
    origin: playOrigin,
    hasToken: () => Boolean(token),
    faultHeaders(vendor, scenario) {
      return {
        ...accessHeaders,
        ...(token ? { 'x-sandbox-fault': `${vendor}:${scenario}`, 'x-sandbox-token': token } : {}),
      };
    },
    sandboxTokenHeaders() {
      return {
        ...accessHeaders,
        ...(token ? { 'x-sandbox-token': token } : {}),
      };
    },
    health: () => call('GET', '/__sandbox/health'),
    getInbox: (channel, query = {}) => {
      const qs = new URLSearchParams();
      if (query.to) qs.set('to', query.to);
      if (query.limit) qs.set('limit', String(query.limit));
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return call('GET', `/__sandbox/inbox/${encodeURIComponent(channel)}${suffix}`);
    },
    clearInbox: (channel) => call('DELETE', `/__sandbox/inbox/${encodeURIComponent(channel)}`),
    getFaults: () => call('GET', '/__sandbox/faults'),
    setFault: (vendor, scenario, opts = {}) =>
      call('POST', '/__sandbox/faults', {
        vendor,
        scenario,
        ...(opts.ttl_s !== undefined ? { ttl_s: opts.ttl_s } : { ttl_s: 60 }),
        ...(opts.remaining !== undefined ? { remaining: opts.remaining } : {}),
      }),
    clearFault: (vendor) =>
      vendor
        ? call('DELETE', `/__sandbox/faults/${encodeURIComponent(vendor)}`)
        : call('DELETE', '/__sandbox/faults'),
    runCron: (cron) => call('POST', '/__sandbox/cron', { cron }, { timeoutMs: 120_000 }),
    getState: (prefix = run?.prefix || '') =>
      call('GET', `/__sandbox/state?prefix=${encodeURIComponent(prefix)}`),
    deleteState: (prefix = run?.prefix || '', extra = {}) =>
      call('DELETE', `/__sandbox/state?prefix=${encodeURIComponent(prefix)}`, {
        prefix,
        ...(Array.isArray(extra.user_ids) && extra.user_ids.length ? { user_ids: extra.user_ids } : {}),
        ...(Array.isArray(extra.project_ids) && extra.project_ids.length ? { project_ids: extra.project_ids } : {}),
      }),
    async waitForEmail(to, regex, timeoutMs = 15_000) {
      const deadline = Date.now() + timeoutMs;
      let lastStatus = 0;
      let lastCount = 0;
      while (Date.now() < deadline) {
        const res = await this.getInbox('email', { to, limit: 25 });
        lastStatus = res.status;
        if (res.ok && Array.isArray(res.json?.items)) {
          lastCount = res.json.items.length;
          // Inbox is newest-first; scan in order so latest matching email wins.
          for (const item of res.json.items) {
            const hay = `${item.subject || ''}\n${item.text || ''}\n${item.html || ''}`;
            const m = hay.match(regex);
            if (m) return { item, match: m };
          }
        }
        await sleep(250);
      }
      throw new Error(`Timed out waiting for sandbox inbox email to ${to} matching ${regex} (last HTTP ${lastStatus}, items=${lastCount})`);
    },
  };
}

// ----- Mandatory `finally` Cleanup Ledger & Zero-Residue Read-Back Verification -------------------

/**
 * Pure planner producing the ordered cleanup steps for a ledger snapshot.
 * Used both by live cleanup execution and offline unit tests to verify invariants.
 */
export function planCleanupSteps(snapshot, runId) {
  const steps = [];
  for (const s of [...(snapshot.sockets || [])].reverse()) {
    steps.push({ kind: 'close_socket', label: s.label || 'ws' });
  }
  for (const h of [...(snapshot.custom || [])].reverse()) {
    steps.push({ kind: 'custom', label: h.label || 'custom' });
  }
  for (const sub of [...(snapshot.pushSubscriptions || [])].reverse()) {
    steps.push({ kind: 'unsubscribe_push', endpoint: sub.endpoint });
  }
  for (const sess of [...(snapshot.assistantSessions || [])].reverse()) {
    steps.push({ kind: 'delete_assistant_session', id: sess.id });
  }
  for (const proj of [...(snapshot.projects || [])].reverse()) {
    steps.push({ kind: 'offline_project', id: proj.id, slug: proj.slug });
    steps.push({ kind: 'delete_project', id: proj.id, slug: proj.slug });
  }
  for (const acct of [...(snapshot.accounts || [])].reverse()) {
    steps.push({ kind: 'delete_account', email: acct.email, userId: acct.userId || null });
  }
  for (const sess of [...(snapshot.sessions || [])].reverse()) {
    steps.push({ kind: 'logout_session', label: sess.label || 'session' });
  }
  steps.push({ kind: 'clear_faults', vendors: [...new Set([...(snapshot.faults || []), ...ALL_FAULT_VENDORS])] });
  steps.push({ kind: 'clear_inboxes', channels: [...INBOX_CHANNELS] });
  steps.push({ kind: 'delete_sandbox_state', prefix: runId });
  steps.push({ kind: 'verify_zero_residue', prefix: runId });
  return steps;
}

export function createCleanupLedger(run) {
  const state = {
    sockets: [],
    custom: [],
    pushSubscriptions: [],
    assistantSessions: [],
    projects: [],
    accounts: [],
    sessions: [],
    faults: new Set(),
  };

  return {
    runId: run.id,
    addSocket(ws, label = 'ws') {
      if (ws) state.sockets.push({ ws, label });
    },
    addCustom(label, fn) {
      if (typeof fn === 'function') state.custom.push({ label, fn });
    },
    addPushSubscription(client, endpoint) {
      if (client && endpoint) state.pushSubscriptions.push({ client, endpoint });
    },
    addAssistantSession(client, id, origin) {
      if (client && id) state.assistantSessions.push({ client, id, origin });
    },
    addProject(entry) {
      if (entry && entry.id && !state.projects.some((p) => p.id === entry.id)) {
        state.projects.push(entry);
      }
    },
    addAccount(entry) {
      if (entry && entry.email && !state.accounts.some((a) => a.email === entry.email)) {
        state.accounts.push(entry);
      }
    },
    addSession(client, label = 'session', origin = undefined) {
      if (client) state.sessions.push({ client, label, origin });
    },
    trackFault(vendor) {
      if (vendor) state.faults.add(String(vendor));
    },
    snapshot() {
      return {
        sockets: state.sockets.map(({ label }) => ({ label })),
        custom: state.custom.map(({ label }) => ({ label })),
        pushSubscriptions: state.pushSubscriptions.map(({ endpoint }) => ({ endpoint })),
        assistantSessions: state.assistantSessions.map(({ id, origin }) => ({ id, origin })),
        projects: state.projects.map(({ id, slug, title }) => ({ id, slug, title })),
        accounts: state.accounts.map(({ email, userId }) => ({ email, userId })),
        sessions: state.sessions.map(({ label, origin }) => ({ label, origin })),
        faults: [...state.faults],
      };
    },
    plan() {
      return planCleanupSteps(this.snapshot(), run.id);
    },

    /**
     * Mandatory `finally` cleanup: executes every teardown step defensively (never aborts early),
     * calls `DELETE /__sandbox/state?prefix=<runId>`, clears faults and inboxes, and returns a summary.
     */
    async executeCleanup(control) {
      const report = {
        runId: run.id,
        closedSockets: 0,
        unsubscribedPush: 0,
        deletedAssistantSessions: 0,
        deletedProjects: 0,
        deletedAccounts: 0,
        loggedOutSessions: 0,
        clearedFaults: false,
        clearedInboxes: [],
        stateDeleteResult: null,
        warnings: [],
      };
      const safe = async (label, fn) => {
        try {
          return await fn();
        } catch (err) {
          report.warnings.push(`${label}: ${err?.message || err}`);
          return null;
        }
      };

      // 1. Close all tracked WebSockets
      for (const { ws, label } of [...state.sockets].reverse()) {
        await safe(`close socket ${label}`, async () => {
          if (ws.readyState === 0 || ws.readyState === 1) ws.close(1000, 'sandbox-e2e cleanup');
          report.closedSockets++;
        });
      }

      // 2. Run custom hooks (LIFO)
      for (const { label, fn } of [...state.custom].reverse()) {
        await safe(`custom ${label}`, fn);
      }

      // 3. Unsubscribe push endpoints
      for (const { client, endpoint } of [...state.pushSubscriptions].reverse()) {
        await safe(`unsubscribe push ${endpoint}`, async () => {
          await client.post('/api/push/unsubscribe', { endpoint }, { withSandboxToken: true });
          report.unsubscribedPush++;
        });
      }

      // 4. Delete assistant sessions
      for (const { client, id, origin } of [...state.assistantSessions].reverse()) {
        await safe(`delete assistant session ${id}`, async () => {
          await client.del(`/api/assistant/sessions/${encodeURIComponent(id)}`, undefined, { origin, withSandboxToken: true });
          report.deletedAssistantSessions++;
        });
      }

      // 5. Take projects offline, then delete them via Console API
      for (const proj of [...state.projects].reverse()) {
        await safe(`offline project ${proj.id}`, async () => {
          if (proj.ownerClient) {
            await proj.ownerClient.post(`/api/console/projects/${encodeURIComponent(proj.id)}/offline`, {}, {
              origin: proj.origin,
              withSandboxToken: true,
            });
          }
        });
        await safe(`delete project ${proj.id}`, async () => {
          if (proj.ownerClient && proj.slug) {
            const r = await proj.ownerClient.post(`/api/console/projects/${encodeURIComponent(proj.id)}/delete`, { confirm: proj.slug }, {
              origin: proj.origin,
              withSandboxToken: true,
            });
            if (r.ok || r.status === 404) report.deletedProjects++;
          }
        });
      }

      // 6. Delete created accounts via Account API
      for (const acct of [...state.accounts].reverse()) {
        await safe(`delete account ${acct.email}`, async () => {
          if (!acct.client) return;
          if (acct.recoveryCodes?.length) {
            await acct.client.post('/api/account/2fa/disable', { code: acct.recoveryCodes[acct.recoveryCodes.length - 1] }, {
              origin: acct.origin,
              withSandboxToken: true,
            }).catch(() => {});
          }
          const r = await acct.client.post('/api/account/delete', {}, { origin: acct.origin, withSandboxToken: true });
          if (r.ok || r.status === 401) report.deletedAccounts++;
        });
      }

      // 7. Log out any remaining sessions
      for (const { client, label, origin } of [...state.sessions].reverse()) {
        await safe(`logout ${label}`, async () => {
          await client.post('/api/auth/logout', {}, { origin, withSandboxToken: true });
          report.loggedOutSessions++;
        });
      }

      // 8. Clear all sandbox faults and inboxes, then purge run-prefixed state in D1/KV/R2
      if (control && control.hasToken()) {
        await safe('clear all faults', async () => {
          await control.clearFault();
          for (const v of state.faults) {
            await control.clearFault(v).catch(() => {});
          }
          report.clearedFaults = true;
        });
        for (const ch of INBOX_CHANNELS) {
          await safe(`clear inbox ${ch}`, async () => {
            const r = await control.clearInbox(ch);
            if (r.ok) report.clearedInboxes.push(ch);
          });
        }
        const userIds = [...new Set(state.accounts.map((a) => a.userId).filter(Boolean))];
        const projectIds = [...new Set(state.projects.map((p) => p.id).filter(Boolean))];
        await safe(`DELETE /__sandbox/state?prefix=${run.id}`, async () => {
          const r = await control.deleteState(run.id, { user_ids: userIds, project_ids: projectIds });
          report.stateDeleteResult = { status: r.status, body: r.json };
        });
        if (run.slugPrefix !== run.id) {
          await safe(`DELETE /__sandbox/state?prefix=${run.slugPrefix}`, async () => {
            await control.deleteState(run.slugPrefix, { user_ids: userIds, project_ids: projectIds });
          });
        }
      }

      return report;
    },

    /**
     * Mandatory post-cleanup read-back verification.
     * Queries back faults, inboxes, `/__sandbox/state?prefix=<runId>`, deleted accounts (`/api/me`),
     * and deleted projects (`/api/games/:slug`) to assert ZERO residual accounts, projects, or faults remain.
     */
    async verifyZeroResidue(control, config) {
      const residuals = {
        faults: [],
        users: [],
        projects: [],
        sessions: [],
        inboxes: {},
        apiSessionsStillActive: [],
        apiProjectsStillVisible: [],
      };

      // 1. Read back via Sandbox Control API when available
      if (control && control.hasToken()) {
        const faultsRes = await control.getFaults();
        if (faultsRes.ok && faultsRes.json) {
          const active = Array.isArray(faultsRes.json.faults)
            ? faultsRes.json.faults
            : Array.isArray(faultsRes.json)
              ? faultsRes.json
              : typeof faultsRes.json.faults === 'object' && faultsRes.json.faults
                ? Object.entries(faultsRes.json.faults).map(([vendor, v]) => ({ vendor, ...v }))
                : [];
          residuals.faults.push(...active);
        } else if (faultsRes.status >= 500) {
          residuals.faults.push({ error: `GET /__sandbox/faults returned HTTP ${faultsRes.status}` });
        }

        const stateRes = await control.getState(run.id);
        if (stateRes.ok && stateRes.json) {
          const j = stateRes.json;
          const asList = (v) => (Array.isArray(v) ? v : typeof v === 'number' && v > 0 ? Array(v).fill('residual') : []);
          residuals.users.push(...asList(j.users));
          residuals.projects.push(...asList(j.projects));
          residuals.sessions.push(...asList(j.sessions));
          if (Array.isArray(j.faults) && j.faults.length) residuals.faults.push(...j.faults);
          else if (typeof j.faults === 'number' && j.faults > 0) residuals.faults.push({ count: j.faults });
          else if (j.faults && typeof j.faults === 'object' && Object.keys(j.faults).length) {
            residuals.faults.push(...Object.entries(j.faults).map(([vendor, val]) => ({ vendor, val })));
          }
          if (j.inboxes && typeof j.inboxes === 'object') {
            for (const [ch, val] of Object.entries(j.inboxes)) {
              const count = Array.isArray(val) ? val.length : typeof val === 'number' ? val : 0;
              if (count > 0) residuals.inboxes[ch] = Math.max(residuals.inboxes[ch] || 0, count);
            }
          }
        }

        for (const ch of INBOX_CHANNELS) {
          const ib = await control.getInbox(ch, { limit: 50 });
          if (ib.ok && Array.isArray(ib.json?.items)) {
            const matched = ib.json.items.filter((item) => run.belongsToRun(JSON.stringify(item)));
            if (matched.length) residuals.inboxes[ch] = matched.length;
          }
        }
      }

      // 2. Independently probe public/session APIs to verify deleted accounts & projects are gone
      for (const acct of state.accounts) {
        if (!acct.client) continue;
        const me = await acct.client.get('/api/me', { origin: acct.origin || config.play }).catch(() => null);
        if (me && me.ok && me.json?.user) {
          residuals.apiSessionsStillActive.push({ email: acct.email, userId: me.json.user.id });
        }
      }
      const probeClient = createHttpClient(config.play, {
        allowLocalhost: config.allowLocalhost,
        controlToken: config.controlToken,
        paytestKey: config.paytestKey,
      });
      for (const proj of state.projects) {
        if (!proj.slug) continue;
        const g = await probeClient.get(`/api/games/${encodeURIComponent(proj.slug)}`).catch(() => null);
        if (g && g.status !== 404) {
          residuals.apiProjectsStillVisible.push({ id: proj.id, slug: proj.slug, status: g.status });
        }
      }

      const inboxTotal = Object.values(residuals.inboxes).reduce((a, b) => a + b, 0);
      const total =
        residuals.faults.length +
        residuals.users.length +
        residuals.projects.length +
        residuals.sessions.length +
        inboxTotal +
        residuals.apiSessionsStillActive.length +
        residuals.apiProjectsStillVisible.length;

      if (total > 0) {
        throw new CleanupVerificationError(
          `Zero-residue cleanup assertion FAILED for run ${run.id}: ${JSON.stringify(residuals)}`,
          residuals,
        );
      }
      return { ok: true, runId: run.id, residuals };
    },
  };
}

// ----- Auth Helpers (Inbox OTP + TEST_MAIL_TOKEN fallback) ----------------------------------------

/**
 * Signs up a fresh run-scoped account on `origin` (defaults to Play origin), reading the verification
 * link from `GET /__sandbox/inbox/email` (or `r.test_token` if `TEST_MAIL_TOKEN` mode is used).
 * Registers the account in `ledger` immediately so `finally` always cleans it up.
 */
export async function signUpSandboxUser(ctx, tag, opts = {}) {
  const { config, run, control, ledger } = ctx;
  const origin = opts.origin || config.play;
  const useTestMailbox = opts.useTestMailbox ?? (!control.hasToken() && Boolean(config.testMailToken));
  const email = opts.email || run.email(tag, useTestMailbox ? 'example.com' : 'sandbox-e2e.invalid');
  const name = opts.name || run.displayName(tag);
  const client = opts.client || createHttpClient(origin, {
    allowLocalhost: config.allowLocalhost,
    controlToken: config.controlToken,
  });

  const headers = {
    ...(useTestMailbox && config.testMailToken ? { 'x-test-mail': config.testMailToken } : {}),
    ...(opts.headers || {}),
  };

  const r = await client.post(
    '/api/auth/signup',
    { email, name, age_confirmed: true },
    { origin, headers, withSandboxToken: opts.withSandboxToken !== false },
  );
  assert.equal(r.status, 200, `signup ${email} failed (${r.status}): ${r.text.slice(0, 300)}`);

  let verifyToken = r.json?.test_token || null;
  let inboxEmail = null;
  if (!verifyToken) {
    assert.ok(control.hasToken(), 'No test_token returned and SANDBOX_CONTROL_TOKEN is not set to read /__sandbox/inbox/email');
    const found = await control.waitForEmail(email, /\/verify\?token=([\w-]+)/);
    inboxEmail = found.item;
    verifyToken = found.match[1];
  }
  assert.ok(verifyToken, `No signup verification token retrieved for ${email}`);

  const confirm = await client.post(
    '/api/auth/signup/confirm',
    { token: verifyToken },
    { origin, withSandboxToken: opts.withSandboxToken !== false },
  );
  assert.equal(confirm.status, 200, `signup/confirm ${email} failed (${confirm.status}): ${confirm.text.slice(0, 300)}`);

  const me = await client.get('/api/me', { origin });
  assert.equal(me.status, 200, `GET /api/me failed (${me.status})`);
  assert.ok(me.json?.user?.id, `User missing from /api/me after signup confirm for ${email}`);

  const account = {
    email,
    name,
    userId: me.json.user.id,
    user: me.json.user,
    client,
    origin,
    verifyToken,
    inboxEmail,
    confirmResponse: confirm,
    recoveryCodes: [],
  };
  ledger.addAccount(account);
  ledger.addSession(client, `signup:${tag}`, origin);
  return account;
}

/**
 * Signs into an existing account via real email OTP code, reading the 6-digit code from `/__sandbox/inbox/email`
 * (or `test_code` when `TEST_MAIL_TOKEN` is active).
 */
export async function loginWithEmailOtp(ctx, email, opts = {}) {
  const { config, control, ledger } = ctx;
  const origin = opts.origin || config.play;
  const useTestMailbox = opts.useTestMailbox ?? (!control.hasToken() && Boolean(config.testMailToken) && /@example\.com$/i.test(email));
  const client = opts.client || createHttpClient(origin, {
    allowLocalhost: config.allowLocalhost,
    controlToken: config.controlToken,
  });
  const headers = {
    ...(useTestMailbox && config.testMailToken ? { 'x-test-mail': config.testMailToken } : {}),
    ...(opts.headers || {}),
  };

  const start = await client.post('/api/auth/login', { email }, {
    origin,
    headers,
    withSandboxToken: opts.withSandboxToken !== false,
  });
  assert.equal(start.status, 200, `login start for ${email} failed (${start.status}): ${start.text.slice(0, 300)}`);
  assert.ok(start.json?.challenge, 'login response missing challenge');

  let code = start.json?.test_code || null;
  if (!code) {
    assert.ok(control.hasToken(), 'No test_code returned and SANDBOX_CONTROL_TOKEN is not set');
    const found = await control.waitForEmail(email, /sign-in code is (\d{6})|\b(\d{6})\b/i);
    code = found.match[1] || found.match[2];
  }
  assert.match(String(code || ''), /^\d{6}$/, `Expected 6-digit login OTP for ${email}, got "${code}"`);

  if (opts.stopBeforeVerify) {
    return { client, challenge: start.json.challenge, code, start };
  }

  const verify = await client.post('/api/auth/login/verify', { challenge: start.json.challenge, code }, {
    origin,
    withSandboxToken: opts.withSandboxToken !== false,
  });
  ledger.addSession(client, `login:${email}`, origin);
  return { client, challenge: start.json.challenge, code, start, verify };
}

// ----- Crypto Helpers (TOTP RFC 6238, Webhooks, Norulo HS256 JWT, Web Push P-256) -----------------
const B32_ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function unbase32(str) {
  const clean = String(str || '').toUpperCase().replace(/[\s=-]/g, '');
  const out = [];
  let bits = 0;
  let value = 0;
  for (const ch of clean) {
    const idx = B32_ALPHA.indexOf(ch);
    if (idx < 0) throw new Error(`Invalid base32 character: ${ch}`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Uint8Array.from(out);
}

/** RFC 6238 TOTP (6 digits, 30s period, HMAC-SHA1) matching `src/two-factor.ts`. */
export function totpAtStep(secretBase32, step) {
  const secretBytes = typeof secretBase32 === 'string' ? unbase32(secretBase32) : secretBase32;
  const msg = Buffer.alloc(8);
  let x = step;
  for (let i = 7; i >= 0; i--) {
    msg[i] = x & 0xff;
    x = Math.floor(x / 256);
  }
  const hmac = createHmac('sha1', Buffer.from(secretBytes)).update(msg).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const bin = ((hmac[offset] & 0x7f) << 24) | (hmac[offset + 1] << 16) | (hmac[offset + 2] << 8) | hmac[offset + 3];
  return String(bin % 1_000_000).padStart(6, '0');
}

export function totpNow(secretBase32, offsetSteps = 0, nowMs = Date.now()) {
  const step = Math.floor(nowMs / 1000 / 30) + offsetSteps;
  return totpAtStep(secretBase32, step);
}

/**
 * Estimates `(serverTimeMs - localTimeMs)` from an HTTP response `Date` header.
 * Adds +500ms to account for HTTP `Date` 1-second truncation; returns `0` when absent/unparseable.
 */
export function estimateServerClockSkewMs(res, receivedAtMs = Date.now()) {
  const dateHeader = typeof res?.headers?.get === 'function'
    ? res.headers.get('date')
    : res?.headers?.date || res?.headers?.Date || null;
  if (!dateHeader) return 0;
  const parsed = Date.parse(String(dateHeader));
  if (!Number.isFinite(parsed)) return 0;
  return (parsed + 500) - receivedAtMs;
}

/**
 * Returns a 30-second TOTP step index aligned to the server clock (`nowFn() + skewMs`), waiting past
 * an imminent step rollover (`msIntoStep >= safeWindowCutoffMs`) so `baseStep - 1` cannot expire
 * mid-RTT against `WINDOW = 1`.
 */
export async function waitForSafeTotpBaseStep(skewMs = 0, opts = {}) {
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : Date.now;
  const sleepFn = typeof opts.sleepFn === 'function' ? opts.sleepFn : sleep;
  const safeWindowCutoffMs = Number.isFinite(opts.safeWindowCutoffMs) ? opts.safeWindowCutoffMs : 23_000;
  const marginMs = Number.isFinite(opts.marginMs) ? opts.marginMs : 1_500;
  const estNowMs = nowFn() + skewMs;
  const msIntoStep = ((estNowMs % 30_000) + 30_000) % 30_000;
  if (msIntoStep >= safeWindowCutoffMs) {
    await sleepFn((30_000 - msIntoStep) + marginMs);
  }
  return Math.floor((nowFn() + skewMs) / 30_000);
}

/** Stripe `Stripe-Signature` header (`t=<ts>,v1=<hex>`). */
export function signStripeWebhook(payload, secret, timestampSec = Math.floor(Date.now() / 1000)) {
  const sig = createHmac('sha256', String(secret)).update(`${timestampSec}.${payload}`).digest('hex');
  return `t=${timestampSec},v1=${sig}`;
}

/** Norulo HS256 JWT assertion for `POST /oauth/norulo`. */
export function signNoruloAssertion(claims, signingKey) {
  const b64uJson = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const head = b64uJson({ alg: 'HS256', typ: 'JWT' });
  const body = b64uJson(claims);
  const sig = createHmac('sha256', String(signingKey)).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

/** Generates a real P-256 ECDH PushSubscription payload accepted by `src/push-core.ts#readSubscription`. */
export async function makePushSubscription(endpoint) {
  const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  const p256dh = Buffer.from(rawPub).toString('base64url');
  const auth = randomBytes(16).toString('base64url');
  return { endpoint, keys: { p256dh, auth } };
}

/** PKCE S256 verifier + challenge pair. */
export function makePkce() {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

// ----- WebSocket & SSE Helpers --------------------------------------------------------------------
export function openWebSocket(url, opts = {}) {
  const httpEquivalent = url.replace(/^wss:/i, 'https:').replace(/^ws:/i, 'http:');
  validateSandboxOrigin(httpEquivalent, 'websocket URL', { allowLocalhost: opts.allowLocalhost === true });
  return new Promise((resolve, reject) => {
    const inbox = [];
    const ws = opts.headers ? new WebSocket(url, { headers: opts.headers }) : new WebSocket(url);
    const timer = setTimeout(() => {
      try { ws.close(); } catch { /* ignore */ }
      reject(new Error(`WebSocket open timed out: ${url}`));
    }, opts.timeoutMs || 15_000);
    const closed = new Promise((res) => {
      ws.addEventListener('close', (ev) => res({ code: ev.code, reason: ev.reason }));
    });
    ws.addEventListener('message', (ev) => {
      let data = ev.data;
      if (typeof data === 'string') {
        try { data = JSON.parse(data); } catch { /* plain text */ }
      }
      inbox.push(data);
    });
    ws.addEventListener('open', () => {
      clearTimeout(timer);
      if (opts.ledger) opts.ledger.addSocket(ws, opts.label || url);
      resolve({ ws, inbox, closed });
    });
    ws.addEventListener('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`WebSocket error on ${url}: ${err?.message || 'connection failed'}`));
    });
  });
}

export async function waitUntil(fn, label, timeoutMs = 10_000, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
    }
    await sleep(intervalMs);
  }
}

/** Parses an SSE response body into `[{ event, data, json }]`. */
export function parseSseEvents(text) {
  const events = [];
  const blocks = String(text || '').split(/\r?\n\r?\n/);
  for (const block of blocks) {
    if (!block.trim()) continue;
    let event = 'message';
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (!dataLines.length && event === 'message') continue;
    const data = dataLines.join('\n');
    let json = null;
    try { json = JSON.parse(data); } catch { /* plain text */ }
    events.push({ event, data, json });
  }
  return events;
}

// ----- Suite Execution Context --------------------------------------------------------------------
export function createSuiteContext({ config, run, control, ledger, suiteName }) {
  const results = [];
  async function check(name, fn) {
    const t0 = Date.now();
    try {
      const outcome = await fn();
      const ms = Date.now() - t0;
      if (outcome === SKIP || (outcome && outcome.skip === true)) {
        const reason = outcome && outcome.reason ? outcome.reason : 'skipped';
        results.push({ suite: suiteName, name, status: 'skip', ms, reason });
        console.log(`  - [${suiteName}] ${name} (SKIP: ${reason})`);
      } else {
        results.push({ suite: suiteName, name, status: 'pass', ms });
        console.log(`  ✓ [${suiteName}] ${name} (${ms}ms)`);
      }
    } catch (err) {
      const ms = Date.now() - t0;
      const message = String(err?.message || err);
      results.push({ suite: suiteName, name, status: 'fail', ms, error: message });
      console.error(`  ✗ [${suiteName}] ${name} (${ms}ms)\n      ${message.split('\n').slice(0, 6).join('\n      ').slice(0, 1000)}`);
    }
  }
  return { config, run, control, ledger, suiteName, check, results };
}

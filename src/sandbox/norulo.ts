// Cost-controlled opt-in real Norulo Sandbox bridge for HearthCade Sandbox (`__HC_STAGE__ === 'sandbox'`).
//
// Strict precedence (all fail closed; zero top-level side effects so esbuild strips this entire module from prod):
//   1. Explicit `norulo:*` sandbox fault (`X-Sandbox-Fault` or `/__sandbox/faults`) ALWAYS routes to deterministic mock.
//   2. Default (`sandbox_real_norulo_enabled !== 'true'` in D1 `settings`) ALWAYS uses `$0` mock (`/__sandbox/norulo-bench.js`).
//   3. Opt-in (`sandbox_real_norulo_enabled === 'true'`):
//      - Refuses production `https://api.norulo.com` fail-closed; requires a non-production sandbox Norulo API base
//        (default `https://sandbox-api.norulo.com`) and an explicit sandbox publishable key (`sandbox_norulo_bench_key`).
//      - Calls real `${apiBase}/v1/bench/sessions` and serves `/__sandbox/norulo-sdk-proxy.js` (patching Norulo Sandbox's
//        hardcoded production `API` constant in upstream `bench.js` until Norulo fixes it upstream).
import { AppError, bad, type Env } from '../env';

export const SANDBOX_REAL_NORULO_ENABLED_KEY = 'sandbox_real_norulo_enabled';
export const SANDBOX_NORULO_BENCH_KEY_SETTING = 'sandbox_norulo_bench_key';
export const SANDBOX_NORULO_API_BASE_SETTING = 'sandbox_norulo_api_base';
export const DEFAULT_SANDBOX_NORULO_API_BASE = 'https://sandbox-api.norulo.com';
export const SANDBOX_NORULO_SDK_PROXY_URL = '/__sandbox/norulo-sdk-proxy.js';

const D1_SSO_WB_PREFIX = '_sbx_sso_wb:';
const SSO_WB_TTL_MS = 24 * 60 * 60_000;

export const SANDBOX_NORULO_SETTING_DEFS = {
  sandbox_real_norulo_enabled: {
    v: false,
    type: 'bool',
    group: 'Sandbox Workbench',
    label: 'Connect Sandbox Workbench to real Norulo Sandbox (off: deterministic local mock)',
    public: false,
  },
  sandbox_norulo_bench_key: {
    v: '',
    type: 'string',
    group: 'Sandbox Workbench',
    label: 'Norulo Sandbox bench publishable key (pk_live_... or pk_test_...)',
    public: false,
  },
  sandbox_norulo_api_base: {
    v: DEFAULT_SANDBOX_NORULO_API_BASE,
    type: 'string',
    group: 'Sandbox Workbench',
    label: 'Norulo Sandbox API base origin (must be a non-production sandbox host)',
    public: false,
  },
} as const;

export interface SandboxRealNoruloConfig {
  enabled: boolean;
  benchKey: string;
  apiBase: string;
}

const FORBIDDEN_PROD_NORULO_HOSTS = new Set(['api.norulo.com', 'norulo.com', 'www.norulo.com']);

/** True only for an HTTPS non-production Norulo Sandbox API origin (never production `api.norulo.com`). */
export function isValidSandboxNoruloApiBase(raw: unknown): boolean {
  const s = String(raw || '').trim().replace(/\/+$/, '');
  if (!s) return false;
  let u: URL;
  try { u = new URL(s); } catch { return false; }
  if (u.protocol !== 'https:') return false;
  if (u.pathname && u.pathname !== '/') return false;
  if (u.search || u.hash || u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  if (FORBIDDEN_PROD_NORULO_HOSTS.has(host)) return false;
  return host === 'sandbox-api.norulo.com' || (host.includes('sandbox') && host.endsWith('.norulo.com'));
}

export function isValidNoruloPublishableKey(raw: unknown): boolean {
  const s = String(raw || '').trim();
  return /^pk_(?:live|test)_[A-Za-z0-9_-]{8,120}$/.test(s);
}

function parseBool(raw: unknown): boolean {
  if (raw === true) return true;
  if (typeof raw !== 'string') return false;
  const t = raw.trim();
  if (t === 'true') return true;
  try {
    const p = JSON.parse(t);
    return p === true || p === 'true';
  } catch {
    return false;
  }
}

function parseStr(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const t = raw.trim();
  if (!t) return '';
  if (t.startsWith('"') && t.endsWith('"')) {
    try {
      const p = JSON.parse(t);
      if (typeof p === 'string') return p.trim();
    } catch { /* ignore */ }
  }
  return t;
}

/** Reads fresh sandbox real-Norulo settings directly from D1 `settings` (fails closed to off). */
export async function readSandboxRealNoruloConfig(
  env: Partial<Pick<Env, 'DB'>>,
): Promise<SandboxRealNoruloConfig> {
  const fallback: SandboxRealNoruloConfig = {
    enabled: false,
    benchKey: '',
    apiBase: DEFAULT_SANDBOX_NORULO_API_BASE,
  };
  if (!env?.DB) return fallback;
  try {
    const rows = (
      await env.DB.prepare('SELECT key, value FROM settings WHERE key IN (?1, ?2, ?3)')
        .bind(SANDBOX_REAL_NORULO_ENABLED_KEY, SANDBOX_NORULO_BENCH_KEY_SETTING, SANDBOX_NORULO_API_BASE_SETTING)
        .all<{ key: string; value: string }>()
    ).results;
    let enabled = false;
    let benchKey = '';
    let apiBase = DEFAULT_SANDBOX_NORULO_API_BASE;
    for (const r of rows) {
      if (r.key === SANDBOX_REAL_NORULO_ENABLED_KEY) enabled = parseBool(r.value);
      else if (r.key === SANDBOX_NORULO_BENCH_KEY_SETTING) benchKey = parseStr(r.value);
      else if (r.key === SANDBOX_NORULO_API_BASE_SETTING) {
        const v = parseStr(r.value).replace(/\/+$/, '');
        if (v) apiBase = v;
      }
    }
    return { enabled, benchKey, apiBase };
  } catch {
    return fallback;
  }
}

/** Validates a sandbox real-Norulo patch without touching D1 (throws AppError 400 on invalid inputs). */
export function validateSandboxRealNoruloPatch(patch: {
  enabled?: unknown;
  bench_key?: unknown;
  api_base?: unknown;
}): { enabled?: boolean; benchKey?: string; apiBase?: string } {
  const out: { enabled?: boolean; benchKey?: string; apiBase?: string } = {};
  if (patch.enabled !== undefined) {
    const v = patch.enabled;
    if (v === true || v === 'true' || v === 1 || v === '1') out.enabled = true;
    else if (v === false || v === 'false' || v === 0 || v === '0') out.enabled = false;
    else throw bad('sandbox_real_norulo_enabled: must be true or false.');
  }
  if (patch.bench_key !== undefined) {
    const s = String(patch.bench_key ?? '').trim();
    if (s !== '' && !isValidNoruloPublishableKey(s)) {
      throw bad('sandbox_norulo_bench_key: must be empty or a valid Norulo publishable key (pk_live_... or pk_test_...).');
    }
    out.benchKey = s;
  }
  if (patch.api_base !== undefined) {
    const s = String(patch.api_base ?? '').trim().replace(/\/+$/, '') || DEFAULT_SANDBOX_NORULO_API_BASE;
    if (!isValidSandboxNoruloApiBase(s)) {
      throw bad('sandbox_norulo_api_base: must be an HTTPS non-production Norulo Sandbox origin (e.g. https://sandbox-api.norulo.com).');
    }
    out.apiBase = s;
  }
  return out;
}

/** Persists validated sandbox real-Norulo config in D1 `settings`. */
export async function setSandboxRealNoruloSettings(
  env: Partial<Pick<Env, 'DB'>>,
  patch: { enabled?: unknown; bench_key?: unknown; api_base?: unknown },
): Promise<SandboxRealNoruloConfig> {
  if (!env?.DB) throw new AppError(503, 'Database unavailable.', 'db_unavailable');
  const validated = validateSandboxRealNoruloPatch(patch);
  const stmts = [];
  const t = Date.now();
  const upsert = (key: string, val: unknown) =>
    env.DB!.prepare(
      'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
    ).bind(key, JSON.stringify(val), t);
  if (validated.enabled !== undefined) stmts.push(upsert(SANDBOX_REAL_NORULO_ENABLED_KEY, validated.enabled));
  if (validated.benchKey !== undefined) stmts.push(upsert(SANDBOX_NORULO_BENCH_KEY_SETTING, validated.benchKey));
  if (validated.apiBase !== undefined) stmts.push(upsert(SANDBOX_NORULO_API_BASE_SETTING, validated.apiBase));
  if (stmts.length) await env.DB.batch(stmts);
  return readSandboxRealNoruloConfig(env);
}

/** Augments `GET /api/admin/settings` with Sandbox-only Workbench settings. */
export async function augmentAdminNoruloSettingsView(
  env: Partial<Pick<Env, 'DB'>>,
  defs: Record<string, unknown>,
  values: Record<string, unknown>,
): Promise<{ defs: Record<string, unknown>; values: Record<string, unknown> }> {
  const cfg = await readSandboxRealNoruloConfig(env);
  return {
    defs: { ...defs, ...SANDBOX_NORULO_SETTING_DEFS },
    values: {
      ...values,
      [SANDBOX_REAL_NORULO_ENABLED_KEY]: cfg.enabled,
      [SANDBOX_NORULO_BENCH_KEY_SETTING]: cfg.benchKey,
      [SANDBOX_NORULO_API_BASE_SETTING]: cfg.apiBase,
    },
  };
}

/** Extracts and validates Sandbox-only Workbench keys from `PUT /api/admin/settings` without writing D1 yet. */
export function prepareAdminNoruloSettingsPatch(
  patch: Record<string, unknown>,
): { enabled?: boolean; benchKey?: string; apiBase?: string } {
  const raw: { enabled?: unknown; bench_key?: unknown; api_base?: unknown } = {};
  if (SANDBOX_REAL_NORULO_ENABLED_KEY in patch) {
    raw.enabled = patch[SANDBOX_REAL_NORULO_ENABLED_KEY];
    delete patch[SANDBOX_REAL_NORULO_ENABLED_KEY];
  }
  if (SANDBOX_NORULO_BENCH_KEY_SETTING in patch) {
    raw.bench_key = patch[SANDBOX_NORULO_BENCH_KEY_SETTING];
    delete patch[SANDBOX_NORULO_BENCH_KEY_SETTING];
  }
  if (SANDBOX_NORULO_API_BASE_SETTING in patch) {
    raw.api_base = patch[SANDBOX_NORULO_API_BASE_SETTING];
    delete patch[SANDBOX_NORULO_API_BASE_SETTING];
  }
  return validateSandboxRealNoruloPatch(raw);
}

/** Persists a pre-validated Sandbox Workbench patch after `putSettings` succeeds. */
export async function commitAdminNoruloSettingsPatch(
  env: Partial<Pick<Env, 'DB'>>,
  validated: { enabled?: boolean; benchKey?: string; apiBase?: string } | null,
): Promise<Record<string, unknown>> {
  const hasChange = validated && (validated.enabled !== undefined || validated.benchKey !== undefined || validated.apiBase !== undefined);
  const cfg = hasChange
    ? await setSandboxRealNoruloSettings(env, {
        enabled: validated.enabled,
        bench_key: validated.benchKey,
        api_base: validated.apiBase,
      })
    : await readSandboxRealNoruloConfig(env);
  return {
    [SANDBOX_REAL_NORULO_ENABLED_KEY]: cfg.enabled,
    [SANDBOX_NORULO_BENCH_KEY_SETTING]: cfg.benchKey,
    [SANDBOX_NORULO_API_BASE_SETTING]: cfg.apiBase,
  };
}

/**
 * Fetches upstream Norulo Sandbox `bench.js` (`${apiBase}/v1/bench.js`) and patches the hardcoded
 * `https://api.norulo.com/v1/bench/public/` constant to `${apiBase}/v1/bench/public/` when present,
 * working around Norulo Sandbox's `bench.js` origin bug without modifying production code.
 */
export async function fetchSandboxNoruloSdkProxy(
  env: Partial<Pick<Env, 'DB'>>,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<Response> {
  const cfg = await readSandboxRealNoruloConfig(env);
  const apiBase = isValidSandboxNoruloApiBase(cfg.apiBase) ? cfg.apiBase : DEFAULT_SANDBOX_NORULO_API_BASE;
  const upstreamUrl = `${apiBase}/v1/bench.js`;
  let res: Response;
  try {
    res = await fetchImpl(upstreamUrl, {
      headers: { accept: 'application/javascript, text/javascript, */*' },
      signal: AbortSignal.timeout(10_000),
    });
  } catch (e) {
    return new Response(`/* sandbox norulo sdk proxy error: ${String((e as Error)?.message || e).slice(0, 120)} */`, {
      status: 502,
      headers: { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow' },
    });
  }
  if (!res.ok) {
    return new Response(`/* sandbox norulo sdk proxy upstream ${res.status} */`, {
      status: 502,
      headers: { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow' },
    });
  }
  const rawJs = await res.text();
  const prodPublicPrefix = 'https://api.norulo.com/v1/bench/public/';
  const sbxPublicPrefix = `${apiBase}/v1/bench/public/`;
  const patched = rawJs.includes(prodPublicPrefix);
  const body = patched ? rawJs.replaceAll(prodPublicPrefix, sbxPublicPrefix) : rawJs;
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'application/javascript; charset=utf-8',
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex, nofollow',
      'x-sandbox-norulo-patch': patched ? 'api-origin-rewrite' : 'none',
    },
  });
}

// ---- Sandbox Access SSO workbench login tracking (for u_sbx_access_* admins without D1 `sessions` rows) -------------
export async function recordSandboxAccessWorkbenchLogin(
  env: Partial<Pick<Env, 'DB'>>,
  userId: string,
  at = Date.now(),
): Promise<void> {
  if (!env?.DB || !userId.startsWith('u_sbx_access_')) return;
  const expiresAt = at + SSO_WB_TTL_MS;
  await env.DB.prepare(
    'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  ).bind(D1_SSO_WB_PREFIX + userId, String(expiresAt), at).run();
}

export async function hasSandboxAccessWorkbenchLogin(
  env: Partial<Pick<Env, 'DB'>>,
  userId: string,
  gen: number,
  at = Date.now(),
): Promise<boolean> {
  if (!env?.DB || !userId.startsWith('u_sbx_access_')) return false;
  const [uRow, ssoRow] = await Promise.all([
    env.DB.prepare("SELECT 1 FROM users WHERE id = ?1 AND status = 'active' AND workbench_gen = ?2").bind(userId, gen).first(),
    env.DB.prepare('SELECT value FROM settings WHERE key = ?1').bind(D1_SSO_WB_PREFIX + userId).first<{ value: string }>(),
  ]);
  if (!uRow || !ssoRow) return false;
  const exp = Number(ssoRow.value || 0);
  return Number.isFinite(exp) && exp > at;
}

export async function clearSandboxAccessWorkbenchLogin(
  env: Partial<Pick<Env, 'DB'>>,
  userId: string,
): Promise<boolean> {
  if (!env?.DB || !userId.startsWith('u_sbx_access_')) return false;
  const r = await env.DB.prepare('DELETE FROM settings WHERE key = ?1').bind(D1_SSO_WB_PREFIX + userId).run().catch(() => null);
  return Boolean(r?.meta?.changes);
}

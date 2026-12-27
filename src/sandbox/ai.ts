// Cost-controlled opt-in real Workers AI gate for HearthCade Sandbox (`__HC_STAGE__ === 'sandbox'`).
//
// Strict precedence (all fail closed; zero top-level side effects so esbuild strips this entire module from prod):
//   1. Explicit `ai:*` sandbox fault (`X-Sandbox-Fault` or stateful `/__sandbox/faults`) ALWAYS intercepts first.
//   2. Background crons (`runInSandboxCronContext`) ALWAYS stay on deterministic `$0.00` mock even if opt-in is enabled.
//   3. Default (`sandbox_real_ai_enabled !== 'true'` in D1 `settings`) ALWAYS returns deterministic `$0.00` mock.
//   4. Opt-in (`sandbox_real_ai_enabled === 'true'`):
//      - Requires `env.AI` AND `env.AI_GATEWAY_ID` ending with `-sandbox` (fail closed otherwise).
//      - Enforces hard UTC-daily cap (`sandbox_real_ai_daily_limit`, default 25, clamped 0..200) in D1 before `env.AI.run`.
//      - Calls `env.AI.run(model, input, { gateway: { id: env.AI_GATEWAY_ID, ... } })` ONLY — ZERO direct un-gatewayed fallback.
import { AsyncLocalStorage } from 'node:async_hooks';
import { AppError, bad, type Env } from '../env';
import type { GatewayEnv } from '../ai-gateway';
import { takeSandboxFault } from './faults';
import { mockSandboxAiIntercept } from './mocks';

export const SANDBOX_REAL_AI_ENABLED_KEY = 'sandbox_real_ai_enabled';
export const SANDBOX_REAL_AI_LIMIT_KEY = 'sandbox_real_ai_daily_limit';
export const SANDBOX_REAL_AI_DEFAULT_DAILY_LIMIT = 25;
export const SANDBOX_REAL_AI_MAX_DAILY_LIMIT = 200;

const D1_REAL_AI_USED_PREFIX = '_sbx_real_ai_used:';

export const SANDBOX_SETTING_DEFS = {
  sandbox_real_ai_enabled: {
    v: false,
    type: 'bool',
    group: 'Sandbox AI',
    label: 'Allow opt-in real Workers AI calls through the sandbox AI Gateway (off: $0.00 deterministic mock)',
    public: false,
  },
  sandbox_real_ai_daily_limit: {
    v: SANDBOX_REAL_AI_DEFAULT_DAILY_LIMIT,
    type: 'int',
    group: 'Sandbox AI',
    label: `Maximum real Workers AI calls per UTC day in Sandbox (0 to ${SANDBOX_REAL_AI_MAX_DAILY_LIMIT})`,
    public: false,
  },
} as const;

export interface SandboxAiError extends Error {
  code?: string;
  status?: number;
  sandboxMock?: boolean;
  sandboxRealAi?: boolean;
}

let cronAls: AsyncLocalStorage<boolean> | null = null;
function getCronAls(): AsyncLocalStorage<boolean> {
  if (!cronAls) cronAls = new AsyncLocalStorage<boolean>();
  return cronAls;
}

/** Marks the async execution tree as a scheduled background cron (hard-blocks real AI in Sandbox). */
export function runInSandboxCronContext<T>(fn: () => T): T {
  return getCronAls().run(true, fn);
}

/** True while executing inside a scheduled background cron in Sandbox. */
export function isInSandboxCronContext(): boolean {
  return !!cronAls?.getStore();
}

/** True only for a dedicated Sandbox AI Gateway id ending in `-sandbox` (never production `hearthcade`). */
export function isValidSandboxAiGatewayId(id: unknown): boolean {
  const s = String(id || '').trim();
  return (
    s.length > '-sandbox'.length &&
    s.endsWith('-sandbox') &&
    s.toLowerCase() !== 'hearthcade' &&
    /^[a-z0-9][a-z0-9_-]*-sandbox$/i.test(s)
  );
}

export function utcDayKey(at = Date.now()): string {
  return new Date(at).toISOString().slice(0, 10);
}

export function utcDayStartMs(at = Date.now()): number {
  const d = new Date(at);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

export function parseSandboxRealAiEnabled(raw: unknown): boolean {
  if (raw === true) return true;
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (trimmed === 'true') return true;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed === true || parsed === 'true';
  } catch {
    return false;
  }
}

export function parseSandboxRealAiDailyLimit(raw: unknown): number {
  if (raw === undefined || raw === null) return SANDBOX_REAL_AI_DEFAULT_DAILY_LIMIT;
  let candidate: unknown = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return SANDBOX_REAL_AI_DEFAULT_DAILY_LIMIT;
    try {
      candidate = JSON.parse(trimmed);
    } catch {
      candidate = trimmed;
    }
  }
  const n =
    typeof candidate === 'number'
      ? candidate
      : typeof candidate === 'string' && candidate.trim() !== ''
        ? Number(candidate)
        : NaN;
  if (!Number.isFinite(n)) return SANDBOX_REAL_AI_DEFAULT_DAILY_LIMIT;
  return Math.max(0, Math.min(SANDBOX_REAL_AI_MAX_DAILY_LIMIT, Math.round(n)));
}

/** Reads fresh sandbox real-AI settings directly from D1 `settings` (no stale cache; fails closed to off). */
export async function readSandboxRealAiConfig(
  env: Partial<Pick<Env, 'DB'>>,
): Promise<{ enabled: boolean; dailyLimit: number }> {
  if (!env?.DB) return { enabled: false, dailyLimit: SANDBOX_REAL_AI_DEFAULT_DAILY_LIMIT };
  try {
    const rows = (
      await env.DB.prepare('SELECT key, value FROM settings WHERE key IN (?1, ?2)')
        .bind(SANDBOX_REAL_AI_ENABLED_KEY, SANDBOX_REAL_AI_LIMIT_KEY)
        .all<{ key: string; value: string }>()
    ).results;
    let enabled = false;
    let dailyLimit = SANDBOX_REAL_AI_DEFAULT_DAILY_LIMIT;
    for (const r of rows) {
      if (r.key === SANDBOX_REAL_AI_ENABLED_KEY) enabled = parseSandboxRealAiEnabled(r.value);
      else if (r.key === SANDBOX_REAL_AI_LIMIT_KEY) dailyLimit = parseSandboxRealAiDailyLimit(r.value);
    }
    return { enabled, dailyLimit };
  } catch {
    return { enabled: false, dailyLimit: SANDBOX_REAL_AI_DEFAULT_DAILY_LIMIT };
  }
}

/** Validates a sandbox real-AI patch without touching D1 (pure; throws AppError 400 on invalid values). */
export function validateSandboxRealAiPatch(patch: {
  enabled?: unknown;
  daily_limit?: unknown;
}): { enabled?: boolean; dailyLimit?: number } {
  const out: { enabled?: boolean; dailyLimit?: number } = {};
  if (patch.enabled !== undefined) {
    const v = patch.enabled;
    if (v === true || v === 'true' || v === 1 || v === '1') out.enabled = true;
    else if (v === false || v === 'false' || v === 0 || v === '0') out.enabled = false;
    else throw bad('sandbox_real_ai_enabled: must be true or false.');
  }
  if (patch.daily_limit !== undefined) {
    const raw = patch.daily_limit;
    const n = typeof raw === 'boolean' || raw === '' || raw === null ? NaN : Number(raw);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0 || n > SANDBOX_REAL_AI_MAX_DAILY_LIMIT) {
      throw bad(`sandbox_real_ai_daily_limit: must be a whole number from 0 to ${SANDBOX_REAL_AI_MAX_DAILY_LIMIT}.`);
    }
    out.dailyLimit = n;
  }
  return out;
}

/** Strictly validates and persists `sandbox_real_ai_enabled` / `sandbox_real_ai_daily_limit` in D1 `settings`. */
export async function setSandboxRealAiSettings(
  env: Partial<Pick<Env, 'DB'>>,
  patch: { enabled?: unknown; daily_limit?: unknown },
): Promise<{ enabled: boolean; dailyLimit: number }> {
  if (!env?.DB) throw new AppError(503, 'Database unavailable.', 'db_unavailable');
  const validated = validateSandboxRealAiPatch(patch);
  const stmts = [];
  const t = Date.now();

  if (validated.enabled !== undefined) {
    stmts.push(
      env.DB.prepare(
        'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
      ).bind(SANDBOX_REAL_AI_ENABLED_KEY, JSON.stringify(validated.enabled), t),
    );
  }
  if (validated.dailyLimit !== undefined) {
    stmts.push(
      env.DB.prepare(
        'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
      ).bind(SANDBOX_REAL_AI_LIMIT_KEY, JSON.stringify(validated.dailyLimit), t),
    );
  }

  if (stmts.length) await env.DB.batch(stmts);
  return readSandboxRealAiConfig(env);
}

/** Counts real `workers-ai` calls today (UTC) using both `ai_calls` and the atomic D1 reservation counter. */
export async function getSandboxRealAiUsedToday(
  env: Partial<Pick<Env, 'DB'>>,
  at = Date.now(),
): Promise<number> {
  if (!env?.DB) return 0;
  const dayStart = utcDayStartMs(at);
  const counterKey = D1_REAL_AI_USED_PREFIX + utcDayKey(at);
  const [callsRow, counterRow] = await Promise.all([
    env.DB.prepare("SELECT COUNT(*) AS n FROM ai_calls WHERE provider = 'workers-ai' AND at >= ?")
      .bind(dayStart)
      .first<{ n: number }>()
      .catch(() => null),
    env.DB.prepare('SELECT value FROM settings WHERE key = ?')
      .bind(counterKey)
      .first<{ value: string }>()
      .catch(() => null),
  ]);
  const loggedCount = Math.max(0, Number(callsRow?.n || 0));
  const reservedCount = Math.max(0, Number(counterRow?.value || 0) || 0);
  return Math.max(loggedCount, reservedCount);
}

async function reserveSandboxRealAiCall(
  env: Partial<Pick<Env, 'DB'>>,
  limit: number,
  at = Date.now(),
): Promise<{ ok: true; used: number } | { ok: false; used: number }> {
  if (!env?.DB || !(limit > 0)) {
    const used = env?.DB ? await getSandboxRealAiUsedToday(env, at).catch(() => limit) : 0;
    return { ok: false, used };
  }
  const dayStart = utcDayStartMs(at);
  const counterKey = D1_REAL_AI_USED_PREFIX + utcDayKey(at);
  try {
    const callsRow = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM ai_calls WHERE provider = 'workers-ai' AND at >= ?",
    )
      .bind(dayStart)
      .first<{ n: number }>();
    const loggedCount = Math.max(0, Number(callsRow?.n || 0));
    if (loggedCount >= limit) return { ok: false, used: loggedCount };

    const res = await env.DB.prepare(
      `INSERT INTO settings (key, value, updated_at)
       SELECT ?1, CAST(?2 + 1 AS TEXT), ?3 WHERE ?2 < ?4
       ON CONFLICT(key) DO UPDATE
       SET value = CAST(MAX(CAST(value AS INTEGER), ?2) + 1 AS TEXT), updated_at = excluded.updated_at
       WHERE MAX(CAST(value AS INTEGER), ?2) < ?4`,
    )
      .bind(counterKey, loggedCount, at, limit)
      .run();

    if (!res?.meta?.changes) {
      const used = await getSandboxRealAiUsedToday(env, at).catch(() => limit);
      return { ok: false, used };
    }
    const used = await getSandboxRealAiUsedToday(env, at).catch(() => loggedCount + 1);
    return { ok: true, used };
  } catch {
    return { ok: false, used: limit };
  }
}

function tagSandboxRealAiError(e: unknown): unknown {
  if (e && (typeof e === 'object' || typeof e === 'function')) {
    try {
      (e as SandboxAiError).sandboxRealAi = true;
      if ((e as SandboxAiError).sandboxRealAi === true) return e;
    } catch {
      /* frozen or non-extensible error: wrap below while preserving details */
    }
  }
  const msg =
    e instanceof Error
      ? e.message
      : typeof e === 'object' && e !== null && 'message' in e
        ? String((e as { message?: unknown }).message)
        : String(e);
  const wrapped: SandboxAiError = new Error(msg, { cause: e });
  if (e && typeof e === 'object') {
    const src = e as Record<string, unknown>;
    if (typeof src.name === 'string' && src.name) wrapped.name = src.name;
    if (typeof src.code === 'string') wrapped.code = src.code;
    if (typeof src.status === 'number') wrapped.status = src.status;
    if (typeof src.retryAfter === 'number') (wrapped as unknown as Record<string, unknown>).retryAfter = src.retryAfter;
    if (typeof src.retryAfterMs === 'number') (wrapped as unknown as Record<string, unknown>).retryAfterMs = src.retryAfterMs;
    if (src.headers !== undefined) (wrapped as unknown as Record<string, unknown>).headers = src.headers;
  }
  wrapped.sandboxRealAi = true;
  return wrapped;
}

/**
 * Executes a Workers AI call inside Sandbox with 4-level cost-control precedence:
 *   1. Active `ai:*` sandbox fault -> deterministic fault/mock.
 *   2. Scheduled cron context -> deterministic `$0.00` mock (real AI permanently OFF for crons).
 *   3. `sandbox_real_ai_enabled !== 'true'` -> deterministic `$0.00` mock (default).
 *   4. Opt-in real AI -> requires `env.AI` + `-sandbox` `AI_GATEWAY_ID` + D1 daily cap; strict gateway routing (ZERO direct fallback).
 */
export async function runSandboxAi(
  env: GatewayEnv & { AI?: Ai },
  model: string,
  input: unknown,
  metadata?: Record<string, string | number | boolean>,
): Promise<any> {
  // Precedence 1: Explicit `ai:*` sandbox fault ALWAYS wins.
  const activeFault = await takeSandboxFault(env, 'ai');
  if (activeFault !== null) {
    return (await mockSandboxAiIntercept(env, model, input, activeFault)).result;
  }

  // Precedence 2: Background crons NEVER invoke real AI in Sandbox.
  if (isInSandboxCronContext()) {
    return (await mockSandboxAiIntercept(env, model, input, null)).result;
  }

  // Precedence 3: Default `$0.00` deterministic mock unless explicitly opted in via D1 settings.
  const cfg = await readSandboxRealAiConfig(env);
  if (!cfg.enabled) {
    return (await mockSandboxAiIntercept(env, model, input, null)).result;
  }

  // Precedence 4a: Require `env.AI` AND `-sandbox` `AI_GATEWAY_ID` (fail closed).
  const gwId = String(env.AI_GATEWAY_ID || '').trim();
  if (!env.AI || !isValidSandboxAiGatewayId(gwId)) {
    const err: SandboxAiError = new Error(
      `sandbox_real_ai_misconfigured: Sandbox real AI requires env.AI and a -sandbox AI_GATEWAY_ID (got "${gwId || 'none'}").`,
    );
    err.code = 'sandbox_real_ai_misconfigured';
    err.status = 503;
    err.sandboxMock = true;
    throw err;
  }

  // Precedence 4b: Hard UTC-daily cap in D1 before any call to `env.AI.run`.
  const slot = await reserveSandboxRealAiCall(env, cfg.dailyLimit);
  if (!slot.ok) {
    const err: SandboxAiError = new Error(
      `sandbox_real_ai_cap_reached: Sandbox real AI daily limit reached (${slot.used}/${cfg.dailyLimit}).`,
    );
    err.code = 'sandbox_real_ai_cap_reached';
    err.status = 429;
    err.sandboxMock = true;
    throw err;
  }

  // Precedence 4c: Strict AI Gateway routing — ZERO direct un-gatewayed fallback in Sandbox.
  // Omit `skipCache: true` in Sandbox so `hearthcade-sandbox`'s 300s edge cache deduplicates repeated probes.
  let site = '';
  try {
    site = new URL(String(env.PUBLIC_ORIGIN || env.PLAY_ORIGIN || '')).hostname;
  } catch {
    /* no origin */
  }
  const meta = Object.fromEntries(
    Object.entries({ ...(metadata || {}), ...(site ? { site } : {}) })
      .filter(([, v]) => v !== '' && v != null)
      .slice(0, 5),
  );
  const gwOpts = {
    gateway: {
      id: gwId,
      ...(Object.keys(meta).length ? { metadata: meta } : {}),
    },
  };
  try {
    return await (env.AI as any).run(model, input, gwOpts);
  } catch (e) {
    throw tagSandboxRealAiError(e);
  }
}

/** True when a Sandbox AI error is terminal (cap reached or misconfigured) and fallback chains must stop immediately. */
export function isSandboxAiTerminalError(e: unknown): boolean {
  const code = (e as { code?: string })?.code;
  return code === 'sandbox_real_ai_cap_reached' || code === 'sandbox_real_ai_misconfigured';
}

/** True when assistant `aiFetch` must NOT retry `{ stream: false }` on a Sandbox error (real AI, terminal cap/config, or mock fault). */
export function shouldSkipAssistantStreamRetry(e: unknown): boolean {
  return (
    isSandboxAiTerminalError(e) ||
    Boolean((e as { sandboxRealAi?: boolean })?.sandboxRealAi) ||
    Boolean((e as { sandboxMock?: boolean })?.sandboxMock)
  );
}

/** Formats a terminal Sandbox AI error into an immediate HTTP JSON response for assistant `aiFetch`, or null otherwise. */
export function sandboxAssistantErrorResponse(e: unknown, message: string): Response | null {
  const code = (e as { code?: string })?.code;
  if (code === 'sandbox_real_ai_cap_reached') {
    return new Response(JSON.stringify({ error: { message: message.slice(0, 500), code } }), {
      status: 429,
      headers: { 'content-type': 'application/json' },
    });
  }
  if (code === 'sandbox_real_ai_misconfigured') {
    return new Response(JSON.stringify({ error: { message: message.slice(0, 500), code } }), {
      status: 503,
      headers: { 'content-type': 'application/json' },
    });
  }
  return null;
}

/** Augments `GET /api/admin/settings` with Sandbox-only AI settings (100% DCE-stripped from production). */
export async function augmentAdminSettingsView(
  env: Partial<Pick<Env, 'DB'>>,
  defs: Record<string, unknown>,
  values: Record<string, unknown>,
): Promise<{ defs: Record<string, unknown>; values: Record<string, unknown> }> {
  const sbxAi = await readSandboxRealAiConfig(env);
  return {
    defs: { ...defs, ...SANDBOX_SETTING_DEFS },
    values: {
      ...values,
      [SANDBOX_REAL_AI_ENABLED_KEY]: sbxAi.enabled,
      [SANDBOX_REAL_AI_LIMIT_KEY]: sbxAi.dailyLimit,
    },
  };
}

/** Extracts and validates Sandbox-only AI keys from a `PUT /api/admin/settings` patch without writing D1 yet. */
export function prepareAdminSettingsPatch(
  patch: Record<string, unknown>,
): { enabled?: boolean; dailyLimit?: number } {
  const raw: { enabled?: unknown; daily_limit?: unknown } = {};
  if (SANDBOX_REAL_AI_ENABLED_KEY in patch) {
    raw.enabled = patch[SANDBOX_REAL_AI_ENABLED_KEY];
    delete patch[SANDBOX_REAL_AI_ENABLED_KEY];
  }
  if (SANDBOX_REAL_AI_LIMIT_KEY in patch) {
    raw.daily_limit = patch[SANDBOX_REAL_AI_LIMIT_KEY];
    delete patch[SANDBOX_REAL_AI_LIMIT_KEY];
  }
  return validateSandboxRealAiPatch(raw);
}

/** Persists a pre-validated Sandbox-only AI patch after `putSettings` succeeds, returning current Sandbox AI values. */
export async function commitAdminSettingsPatch(
  env: Partial<Pick<Env, 'DB'>>,
  validated: { enabled?: boolean; dailyLimit?: number } | null,
): Promise<Record<string, unknown>> {
  const cfg =
    validated && (validated.enabled !== undefined || validated.dailyLimit !== undefined)
      ? await setSandboxRealAiSettings(env, { enabled: validated.enabled, daily_limit: validated.dailyLimit })
      : await readSandboxRealAiConfig(env);
  return {
    [SANDBOX_REAL_AI_ENABLED_KEY]: cfg.enabled,
    [SANDBOX_REAL_AI_LIMIT_KEY]: cfg.dailyLimit,
  };
}

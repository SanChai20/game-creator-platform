// Dual-channel deterministic fault injection + strongly consistent mock outbox (`sandbox_mock_outbox`).
// Zero D1 migrations required: uses D1 `settings` table under `_sbx_fault:*` / `_sbx_inbox:*` internal keys
// (ignored by `src/settings.ts` which scans `WHERE key >= 'a' AND key < '{'`) whenever `env.DB` is present,
// avoiding Cloudflare KV `list()` eventual-consistency lag across isolates. Falls back to KV/memory only when `env.DB` is omitted.
// Zero top-level side effects so esbuild completely dead-code-eliminates this module from production bundles.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Env } from '../env';
import { hasSandboxControlAuth } from './guards';

export type SandboxChannel = 'email' | 'ads' | 'push' | 'norulo';
export function sandboxChannels(): readonly SandboxChannel[] {
  return ['email', 'ads', 'push', 'norulo'];
}

export interface SandboxFaultSpec {
  vendor: string;
  scenario: string;
  remaining: number | null;
  set_at: number;
  ttl_s: number;
}

export interface SandboxInboxItem {
  id: string;
  channel: SandboxChannel;
  at: number;
  [key: string]: unknown;
}

type SandboxStoreEnv = Partial<Pick<Env, 'DB' | 'OAUTH_KV'>>;
type FaultMap = Map<string, string>;
interface SandboxRequestContext {
  faults: FaultMap;
  bypassRateLimit: boolean;
}

let alsInstance: AsyncLocalStorage<SandboxRequestContext> | null = null;
function getAls(): AsyncLocalStorage<SandboxRequestContext> {
  if (!alsInstance) alsInstance = new AsyncLocalStorage<SandboxRequestContext>();
  return alsInstance;
}

let memInbox: Map<SandboxChannel, SandboxInboxItem[]> | null = null;
function getMemInbox(): Map<SandboxChannel, SandboxInboxItem[]> {
  if (!memInbox) memInbox = new Map();
  return memInbox;
}

let partialCounters: Map<string, number> | null = null;

export function resetPartialCounters(vendor?: string): void {
  if (!partialCounters) return;
  if (!vendor) {
    partialCounters.clear();
    return;
  }
  const prefix = `${vendor.trim().toLowerCase()}:`;
  for (const k of partialCounters.keys()) {
    if (k === vendor.trim().toLowerCase() || k.startsWith(prefix)) partialCounters.delete(k);
  }
}

const KV_FAULT_PREFIX = 'sbx:fault:';
const KV_INBOX_PREFIX = (channel: SandboxChannel) => `sbx:inbox:${channel}:`;
const D1_FAULT_PREFIX = '_sbx_fault:';
const D1_FAULT_UPPER = '_sbx_fault;'; // ASCII ':' (58) -> ';' (59)
const D1_PARTIAL_PREFIX = '_sbx_partial:';
const D1_PARTIAL_UPPER = '_sbx_partial;';
const D1_INBOX_PREFIX = (channel: SandboxChannel) => `_sbx_inbox:${channel}:`;
const D1_INBOX_UPPER = (channel: SandboxChannel) => `_sbx_inbox:${channel};`;
const INBOX_TTL_S = 86400;
const INBOX_CAP = 200;

/** Atomically increments a partial-failure sequence counter in D1 `settings` (`_sbx_partial:<key>`) across isolates. */
export async function nextPartialCounter(env: SandboxStoreEnv, key: string): Promise<number> {
  if (env?.DB) {
    const dbKey = D1_PARTIAL_PREFIX + key;
    const row = await env.DB.prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?1, '1', ?2)
       ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT), updated_at = excluded.updated_at
       RETURNING CAST(value AS INTEGER) AS n`,
    ).bind(dbKey, Date.now()).first<{ n: number }>().catch(() => null);
    if (row && typeof row.n === 'number' && Number.isFinite(row.n)) return row.n;
  }
  if (!partialCounters) partialCounters = new Map();
  const next = (partialCounters.get(key) || 0) + 1;
  partialCounters.set(key, next);
  return next;
}

function isFaultExpired(spec: SandboxFaultSpec, nowMs: number): boolean {
  const ttlS = Number(spec.ttl_s) || 600;
  return (Number(spec.set_at) || 0) + ttlS * 1000 <= nowMs;
}

/** Parses `X-Sandbox-Fault: vendor:scenario[,vendor2:scenario2]` and rate-limit bypass when paired with valid `X-Sandbox-Token`. */
export function parseSandboxRequestContext(req: Request, env: Pick<Env, 'SANDBOX_CONTROL_TOKEN'>): SandboxRequestContext | null {
  if (!hasSandboxControlAuth(req, env)) return null;
  const map: FaultMap = new Map();
  const raw = req.headers.get('x-sandbox-fault');
  if (raw && raw.trim()) {
    for (const part of raw.split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const idx = trimmed.indexOf(':');
      if (idx <= 0 || idx === trimmed.length - 1) continue;
      const vendor = trimmed.slice(0, idx).trim().toLowerCase();
      const scenario = trimmed.slice(idx + 1).trim();
      if (/^[a-z0-9_-]{1,32}$/.test(vendor) && /^[a-z0-9_.:-]{1,64}$/i.test(scenario)) {
        map.set(vendor, scenario);
      }
    }
  }
  const bypassRateLimit = (req.headers.get('x-sandbox-rate-limit') || '').trim().toLowerCase() !== 'enforce';
  return { faults: map, bypassRateLimit };
}

/** Parses `X-Sandbox-Fault` header alone (kept for direct unit tests). */
export function parseRequestFaults(req: Request, env: Pick<Env, 'SANDBOX_CONTROL_TOKEN'>): FaultMap | null {
  const ctx = parseSandboxRequestContext(req, env);
  return ctx && ctx.faults.size ? ctx.faults : null;
}

/** Runs `fn` with per-request synchronous fault overrides and optional rate-limit bypass scoped via AsyncLocalStorage. */
export function runWithSandboxContext<T>(ctx: SandboxRequestContext | null, fn: () => T): T {
  if (!ctx) return fn();
  return getAls().run(ctx, fn);
}

/** Runs `fn` with per-request synchronous fault overrides scoped via AsyncLocalStorage. */
export function runWithSandboxFaults<T>(faults: FaultMap | null, fn: () => T): T {
  if (!faults || !faults.size) return fn();
  return getAls().run({ faults, bypassRateLimit: false }, fn);
}

/** True when the current request is an authenticated sandbox harness request with rate-limit bypass active. */
export function isSandboxRateLimitBypassed(): boolean {
  return !!alsInstance?.getStore()?.bypassRateLimit;
}

/** Reads a per-request synchronous fault for `vendor`, if active in the current async context. */
export function getRequestFault(vendor: string): string | null {
  const store = alsInstance?.getStore();
  return store ? (store.faults.get(vendor.toLowerCase()) ?? null) : null;
}

/**
 * Resolves the active fault scenario for `vendor`:
 * 1. Per-request `X-Sandbox-Fault` header (authorized via `X-Sandbox-Token`) takes priority.
 * 2. Stateful D1 fault (`settings` key `_sbx_fault:<vendor>`, or KV fallback when `env.DB` is absent).
 * Decrements `remaining` (and deletes when reaching 0) for stateful faults.
 */
export async function takeSandboxFault(env: SandboxStoreEnv, vendor: string): Promise<string | null> {
  const v = vendor.toLowerCase();
  const reqFault = getRequestFault(v);
  if (reqFault !== null) return reqFault;

  if (env?.DB) {
    const key = D1_FAULT_PREFIX + v;
    const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first<{ value: string }>().catch(() => null);
    if (!row?.value) return null;
    let spec: SandboxFaultSpec;
    try {
      spec = JSON.parse(row.value) as SandboxFaultSpec;
    } catch {
      return null;
    }
    if (!spec || typeof spec.scenario !== 'string' || !spec.scenario) return null;
    const nowMs = Date.now();
    if (isFaultExpired(spec, nowMs)) {
      await env.DB.prepare('DELETE FROM settings WHERE key = ?').bind(key).run().catch(() => {});
      return null;
    }
    if (typeof spec.remaining === 'number') {
      if (spec.remaining <= 1) {
        await env.DB.prepare('DELETE FROM settings WHERE key = ?').bind(key).run().catch(() => {});
      } else {
        const updated: SandboxFaultSpec = { ...spec, remaining: spec.remaining - 1 };
        await env.DB.prepare('UPDATE settings SET value = ?, updated_at = ? WHERE key = ?')
          .bind(JSON.stringify(updated), nowMs, key)
          .run()
          .catch(() => {});
      }
    }
    return spec.scenario;
  }

  if (!env?.OAUTH_KV) return null;
  const key = KV_FAULT_PREFIX + v;
  const raw = await env.OAUTH_KV.get(key).catch(() => null);
  if (!raw) return null;
  let spec: SandboxFaultSpec;
  try {
    spec = JSON.parse(raw) as SandboxFaultSpec;
  } catch {
    return null;
  }
  if (!spec || typeof spec.scenario !== 'string' || !spec.scenario) return null;
  if (isFaultExpired(spec, Date.now())) {
    await env.OAUTH_KV.delete(key).catch(() => {});
    return null;
  }
  if (typeof spec.remaining === 'number') {
    if (spec.remaining <= 1) {
      await env.OAUTH_KV.delete(key).catch(() => {});
    } else {
      const updated: SandboxFaultSpec = { ...spec, remaining: spec.remaining - 1 };
      const elapsedS = Math.floor((Date.now() - (spec.set_at || Date.now())) / 1000);
      const ttl = Math.max(60, (spec.ttl_s || 600) - elapsedS);
      await env.OAUTH_KV.put(key, JSON.stringify(updated), { expirationTtl: ttl }).catch(() => {});
    }
  }
  return spec.scenario;
}

export async function hasActiveSandboxFault(env: SandboxStoreEnv, vendor: string): Promise<boolean> {
  const v = vendor.trim().toLowerCase();
  if (getRequestFault(v)) return true;
  const nowMs = Date.now();
  if (env?.DB) {
    const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?')
      .bind(D1_FAULT_PREFIX + v).first<{ value: string }>().catch(() => null);
    if (!row?.value) return false;
    try {
      const spec = JSON.parse(row.value) as SandboxFaultSpec;
      return !!spec?.scenario && !isFaultExpired(spec, nowMs);
    } catch { return false; }
  }
  if (!env?.OAUTH_KV) return false;
  const raw = await env.OAUTH_KV.get(KV_FAULT_PREFIX + v).catch(() => null);
  if (!raw) return false;
  try {
    const spec = JSON.parse(raw) as SandboxFaultSpec;
    return !!spec?.scenario && !isFaultExpired(spec, nowMs);
  } catch { return false; }
}

export async function setSandboxFault(
  env: SandboxStoreEnv,
  input: { vendor: string; scenario: string; ttl_s?: number; remaining?: number | null },
): Promise<SandboxFaultSpec> {
  const vendor = input.vendor.trim().toLowerCase();
  const scenario = input.scenario.trim();
  const ttl_s = Math.max(60, Math.min(86400, Math.round(Number(input.ttl_s) || 600)));
  const remaining = input.remaining === undefined || input.remaining === null ? null : Math.max(1, Math.round(Number(input.remaining)));
  const spec: SandboxFaultSpec = { vendor, scenario, remaining, set_at: Date.now(), ttl_s };

  if (env?.DB) {
    const key = D1_FAULT_PREFIX + vendor;
    await env.DB.prepare(
      'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
    ).bind(key, JSON.stringify(spec), spec.set_at).run();
    // Reset any prior partial-batch counter for this vendor so each new fault sequence starts cleanly at 1.
    await env.DB.prepare('DELETE FROM settings WHERE key = ?1 OR (key >= ?2 AND key < ?3)')
      .bind(`${D1_PARTIAL_PREFIX}${vendor}`, `${D1_PARTIAL_PREFIX}${vendor}:`, `${D1_PARTIAL_PREFIX}${vendor};`)
      .run()
      .catch(() => {});
    resetPartialCounters(vendor);
    return spec;
  }
  if (env?.OAUTH_KV) {
    await env.OAUTH_KV.put(KV_FAULT_PREFIX + vendor, JSON.stringify(spec), { expirationTtl: ttl_s });
    resetPartialCounters(vendor);
  }
  return spec;
}

export async function listSandboxFaults(env: SandboxStoreEnv): Promise<SandboxFaultSpec[]> {
  const nowMs = Date.now();
  if (env?.DB) {
    const rows = (await env.DB.prepare('SELECT key, value FROM settings WHERE key >= ?1 AND key < ?2 ORDER BY key ASC')
      .bind(D1_FAULT_PREFIX, D1_FAULT_UPPER)
      .all<{ key: string; value: string }>()
      .catch(() => ({ results: [] as { key: string; value: string }[] }))).results;
    const out: SandboxFaultSpec[] = [];
    const expiredKeys: string[] = [];
    for (const r of rows) {
      try {
        const parsed = JSON.parse(r.value) as SandboxFaultSpec;
        if (!parsed?.vendor || !parsed?.scenario) continue;
        if (isFaultExpired(parsed, nowMs)) {
          expiredKeys.push(r.key);
          continue;
        }
        out.push(parsed);
      } catch { /* ignore */ }
    }
    if (expiredKeys.length) {
      await Promise.all(expiredKeys.map((k) => env.DB!.prepare('DELETE FROM settings WHERE key = ?').bind(k).run().catch(() => {})));
    }
    return out;
  }

  if (!env?.OAUTH_KV) return [];
  const listed = await env.OAUTH_KV.list({ prefix: KV_FAULT_PREFIX }).catch(() => ({ keys: [] as { name: string }[] }));
  const out: SandboxFaultSpec[] = [];
  for (const k of listed.keys) {
    const raw = await env.OAUTH_KV.get(k.name).catch(() => null);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as SandboxFaultSpec;
      if (parsed?.vendor && parsed?.scenario && !isFaultExpired(parsed, nowMs)) out.push(parsed);
    } catch { /* ignore */ }
  }
  return out;
}

export async function clearSandboxFaults(env: SandboxStoreEnv, vendor?: string): Promise<number> {
  if (env?.DB) {
    if (vendor) {
      const v = vendor.trim().toLowerCase();
      const r = await env.DB.prepare('DELETE FROM settings WHERE key = ?').bind(D1_FAULT_PREFIX + v).run().catch(() => null);
      await env.DB.prepare('DELETE FROM settings WHERE key = ?1 OR (key >= ?2 AND key < ?3)')
        .bind(`${D1_PARTIAL_PREFIX}${v}`, `${D1_PARTIAL_PREFIX}${v}:`, `${D1_PARTIAL_PREFIX}${v};`)
        .run()
        .catch(() => {});
      resetPartialCounters(v);
      return Number(r?.meta?.changes ?? 0);
    }
    const r = await env.DB.prepare('DELETE FROM settings WHERE key >= ?1 AND key < ?2').bind(D1_FAULT_PREFIX, D1_FAULT_UPPER).run().catch(() => null);
    await env.DB.prepare('DELETE FROM settings WHERE key >= ?1 AND key < ?2').bind(D1_PARTIAL_PREFIX, D1_PARTIAL_UPPER).run().catch(() => {});
    resetPartialCounters();
    return Number(r?.meta?.changes ?? 0);
  }

  if (!env?.OAUTH_KV) return 0;
  if (vendor) {
    const v = vendor.trim().toLowerCase();
    await env.OAUTH_KV.delete(KV_FAULT_PREFIX + v).catch(() => {});
    resetPartialCounters(v);
    return 1;
  }
  const listed = await env.OAUTH_KV.list({ prefix: KV_FAULT_PREFIX }).catch(() => ({ keys: [] as { name: string }[] }));
  await Promise.all(listed.keys.map((k) => env.OAUTH_KV!.delete(k.name).catch(() => {})));
  resetPartialCounters();
  return listed.keys.length;
}

/** Records one mock outbox/telemetry item to strongly consistent D1 `settings` (`_sbx_inbox:*`, capped to 200 items / 24h) or KV/memory fallback. */
export async function recordSandboxInbox(
  env: SandboxStoreEnv,
  channel: SandboxChannel,
  payload: Record<string, unknown>,
): Promise<SandboxInboxItem> {
  const at = Date.now();
  const rand = Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, '0')).join('');
  const id = `sbx_${channel}_${at.toString(36)}_${rand}`;
  const item: SandboxInboxItem = { id, channel, at, ...payload, _source: 'sandbox_mock_outbox' };

  if (env?.DB) {
    const low = D1_INBOX_PREFIX(channel);
    const high = D1_INBOX_UPPER(channel);
    const key = `${low}${String(at).padStart(13, '0')}_${rand}`;
    const cutoff = at - INBOX_TTL_S * 1000;
    await env.DB.prepare(
      'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
    ).bind(key, JSON.stringify(item), at).run().catch(() => {});
    await env.DB.prepare(
      `DELETE FROM settings WHERE key >= ?1 AND key < ?2 AND (updated_at < ?3 OR key NOT IN (
         SELECT key FROM settings WHERE key >= ?1 AND key < ?2 ORDER BY key DESC LIMIT ${INBOX_CAP}
       ))`,
    ).bind(low, high, cutoff).run().catch(() => {});
    return item;
  }

  const mem = getMemInbox();
  const list = mem.get(channel) || [];
  list.unshift(item);
  if (list.length > INBOX_CAP) list.length = INBOX_CAP;
  mem.set(channel, list);

  if (env?.OAUTH_KV) {
    const key = `${KV_INBOX_PREFIX(channel)}${String(at).padStart(13, '0')}_${rand}`;
    await env.OAUTH_KV.put(key, JSON.stringify(item), { expirationTtl: INBOX_TTL_S }).catch(() => {});
  }
  return item;
}

/** Reads recorded mock items for a channel (strongly consistent D1 when `env.DB` is present, newest first). */
export async function readSandboxInbox(
  env: SandboxStoreEnv,
  channel: SandboxChannel,
  opts: { to?: string; limit?: number } = {},
): Promise<SandboxInboxItem[]> {
  const limit = Math.max(1, Math.min(INBOX_CAP, Math.round(Number(opts.limit) || 50)));
  const toFilter = String(opts.to || '').trim().toLowerCase();

  let items: SandboxInboxItem[];
  if (env?.DB) {
    const low = D1_INBOX_PREFIX(channel);
    const high = D1_INBOX_UPPER(channel);
    const cutoff = Date.now() - INBOX_TTL_S * 1000;
    const rows = (await env.DB.prepare(
      `SELECT value FROM settings WHERE key >= ?1 AND key < ?2 AND updated_at >= ?3 ORDER BY key DESC LIMIT ${INBOX_CAP}`,
    ).bind(low, high, cutoff).all<{ value: string }>().catch(() => ({ results: [] as { value: string }[] }))).results;
    items = [];
    for (const r of rows) {
      try {
        const parsed = JSON.parse(r.value) as SandboxInboxItem;
        if (parsed?.id) items.push(parsed);
      } catch { /* ignore */ }
    }
  } else {
    const byId = new Map<string, SandboxInboxItem>();
    for (const item of getMemInbox().get(channel) || []) {
      byId.set(item.id, item);
    }
    if (env?.OAUTH_KV) {
      const listed = await env.OAUTH_KV.list({ prefix: KV_INBOX_PREFIX(channel), limit: 500 }).catch(() => ({ keys: [] as { name: string }[] }));
      const keys = [...listed.keys].sort((a, b) => b.name.localeCompare(a.name)).slice(0, INBOX_CAP);
      const values = await Promise.all(keys.map((k) => env.OAUTH_KV!.get(k.name).catch(() => null)));
      for (const raw of values) {
        if (!raw) continue;
        try {
          const parsed = JSON.parse(raw) as SandboxInboxItem;
          if (parsed?.id && !byId.has(parsed.id)) byId.set(parsed.id, parsed);
        } catch { /* ignore */ }
      }
    }
    items = [...byId.values()].sort((a, b) => (b.at || 0) - (a.at || 0));
  }

  if (toFilter) {
    items = items.filter((item) => {
      const to = String(item.to ?? item.endpoint ?? item.recipient ?? '').toLowerCase();
      return to === toFilter || to.includes(toFilter);
    });
  }
  return items.slice(0, limit);
}

/** Clears all recorded items for one channel (or all channels when omitted). */
export async function clearSandboxInbox(env: SandboxStoreEnv, channel?: SandboxChannel): Promise<number> {
  const channels = channel ? [channel] : [...sandboxChannels()];
  let cleared = 0;
  for (const ch of channels) {
    getMemInbox().delete(ch);
    if (env?.DB) {
      const r = await env.DB.prepare('DELETE FROM settings WHERE key >= ?1 AND key < ?2')
        .bind(D1_INBOX_PREFIX(ch), D1_INBOX_UPPER(ch))
        .run()
        .catch(() => null);
      cleared += Number(r?.meta?.changes ?? 0);
    } else if (env?.OAUTH_KV) {
      const listed = await env.OAUTH_KV.list({ prefix: KV_INBOX_PREFIX(ch), limit: 1000 }).catch(() => ({ keys: [] as { name: string }[] }));
      await Promise.all(listed.keys.map((k) => env.OAUTH_KV!.delete(k.name).catch(() => {})));
      cleared += listed.keys.length;
    }
  }
  return cleared;
}

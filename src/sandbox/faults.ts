// Dual-channel deterministic fault injection + KV-backed mock outbox (`sandbox_mock_outbox`).
// Zero D1 migrations required: uses OAUTH_KV under `sbx:*` prefixes with TTL.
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
export function nextPartialCounter(key: string): number {
  if (!partialCounters) partialCounters = new Map();
  const next = (partialCounters.get(key) || 0) + 1;
  partialCounters.set(key, next);
  return next;
}

export function resetPartialCounters(): void {
  if (partialCounters) partialCounters.clear();
}

const FAULT_PREFIX = 'sbx:fault:';
const INBOX_PREFIX = (channel: SandboxChannel) => `sbx:inbox:${channel}:`;
const INBOX_TTL_S = 86400;
const MEM_INBOX_CAP = 200;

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
 * 2. Stateful KV fault (`sbx:fault:<vendor>`) for Cron / async / webhook / multi-call sequences.
 * Decrements `remaining` (and deletes when reaching 0) for stateful faults.
 */
export async function takeSandboxFault(env: Partial<Pick<Env, 'OAUTH_KV'>>, vendor: string): Promise<string | null> {
  const v = vendor.toLowerCase();
  const reqFault = getRequestFault(v);
  if (reqFault !== null) return reqFault;
  if (!env?.OAUTH_KV) return null;
  const key = FAULT_PREFIX + v;
  const raw = await env.OAUTH_KV.get(key).catch(() => null);
  if (!raw) return null;
  let spec: SandboxFaultSpec;
  try {
    spec = JSON.parse(raw) as SandboxFaultSpec;
  } catch {
    return null;
  }
  if (!spec || typeof spec.scenario !== 'string' || !spec.scenario) return null;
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

export async function setSandboxFault(
  env: Pick<Env, 'OAUTH_KV'>,
  input: { vendor: string; scenario: string; ttl_s?: number; remaining?: number | null },
): Promise<SandboxFaultSpec> {
  const vendor = input.vendor.trim().toLowerCase();
  const scenario = input.scenario.trim();
  const ttl_s = Math.max(60, Math.min(86400, Math.round(Number(input.ttl_s) || 600)));
  const remaining = input.remaining === undefined || input.remaining === null ? null : Math.max(1, Math.round(Number(input.remaining)));
  const spec: SandboxFaultSpec = { vendor, scenario, remaining, set_at: Date.now(), ttl_s };
  await env.OAUTH_KV.put(FAULT_PREFIX + vendor, JSON.stringify(spec), { expirationTtl: ttl_s });
  return spec;
}

export async function listSandboxFaults(env: Pick<Env, 'OAUTH_KV'>): Promise<SandboxFaultSpec[]> {
  if (!env?.OAUTH_KV) return [];
  const listed = await env.OAUTH_KV.list({ prefix: FAULT_PREFIX }).catch(() => ({ keys: [] as { name: string }[] }));
  const out: SandboxFaultSpec[] = [];
  for (const k of listed.keys) {
    const raw = await env.OAUTH_KV.get(k.name).catch(() => null);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as SandboxFaultSpec;
      if (parsed?.vendor && parsed?.scenario) out.push(parsed);
    } catch { /* ignore */ }
  }
  return out;
}

export async function clearSandboxFaults(env: Pick<Env, 'OAUTH_KV'>, vendor?: string): Promise<number> {
  if (!env?.OAUTH_KV) return 0;
  if (vendor) {
    await env.OAUTH_KV.delete(FAULT_PREFIX + vendor.trim().toLowerCase()).catch(() => {});
    return 1;
  }
  const listed = await env.OAUTH_KV.list({ prefix: FAULT_PREFIX }).catch(() => ({ keys: [] as { name: string }[] }));
  await Promise.all(listed.keys.map((k) => env.OAUTH_KV.delete(k.name).catch(() => {})));
  resetPartialCounters();
  return listed.keys.length;
}

/** Records one mock outbox/telemetry item to KV (`sandbox_mock_outbox`, unique key per item -> zero hot-key 429s) + isolate ring cache. */
export async function recordSandboxInbox(
  env: Partial<Pick<Env, 'OAUTH_KV'>>,
  channel: SandboxChannel,
  payload: Record<string, unknown>,
): Promise<SandboxInboxItem> {
  const at = Date.now();
  const rand = Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, '0')).join('');
  const id = `sbx_${channel}_${at.toString(36)}_${rand}`;
  const item: SandboxInboxItem = { id, channel, at, ...payload, _source: 'sandbox_mock_outbox' };

  const mem = getMemInbox();
  const list = mem.get(channel) || [];
  list.unshift(item);
  if (list.length > MEM_INBOX_CAP) list.length = MEM_INBOX_CAP;
  mem.set(channel, list);

  if (env?.OAUTH_KV) {
    const key = `${INBOX_PREFIX(channel)}${String(at).padStart(13, '0')}_${rand}`;
    await env.OAUTH_KV.put(key, JSON.stringify(item), { expirationTtl: INBOX_TTL_S }).catch(() => {});
  }
  return item;
}

/** Reads recorded mock items for a channel (merges KV + local isolate cache for instant read-after-write, newest first). */
export async function readSandboxInbox(
  env: Partial<Pick<Env, 'OAUTH_KV'>>,
  channel: SandboxChannel,
  opts: { to?: string; limit?: number } = {},
): Promise<SandboxInboxItem[]> {
  const limit = Math.max(1, Math.min(200, Math.round(Number(opts.limit) || 50)));
  const toFilter = String(opts.to || '').trim().toLowerCase();
  const byId = new Map<string, SandboxInboxItem>();

  for (const item of getMemInbox().get(channel) || []) {
    byId.set(item.id, item);
  }

  if (env?.OAUTH_KV) {
    const listed = await env.OAUTH_KV.list({ prefix: INBOX_PREFIX(channel), limit: 500 }).catch(() => ({ keys: [] as { name: string }[] }));
    // Fetch newest keys first
    const keys = [...listed.keys].sort((a, b) => b.name.localeCompare(a.name)).slice(0, 200);
    const values = await Promise.all(keys.map((k) => env.OAUTH_KV!.get(k.name).catch(() => null)));
    for (const raw of values) {
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw) as SandboxInboxItem;
        if (parsed?.id && !byId.has(parsed.id)) byId.set(parsed.id, parsed);
      } catch { /* ignore */ }
    }
  }

  let items = [...byId.values()].sort((a, b) => (b.at || 0) - (a.at || 0));
  if (toFilter) {
    items = items.filter((item) => {
      const to = String(item.to ?? item.endpoint ?? item.recipient ?? '').toLowerCase();
      return to === toFilter || to.includes(toFilter);
    });
  }
  return items.slice(0, limit);
}

/** Clears all recorded items for one channel (or all channels when omitted). */
export async function clearSandboxInbox(env: Partial<Pick<Env, 'OAUTH_KV'>>, channel?: SandboxChannel): Promise<number> {
  const channels = channel ? [channel] : [...sandboxChannels()];
  let cleared = 0;
  for (const ch of channels) {
    getMemInbox().delete(ch);
    if (env?.OAUTH_KV) {
      const listed = await env.OAUTH_KV.list({ prefix: INBOX_PREFIX(ch), limit: 1000 }).catch(() => ({ keys: [] as { name: string }[] }));
      await Promise.all(listed.keys.map((k) => env.OAUTH_KV!.delete(k.name).catch(() => {})));
      cleared += listed.keys.length;
    }
  }
  return cleared;
}

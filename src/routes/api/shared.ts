// Shared HTTP adapter helpers, v1 envelope middleware & schema validation for src/routes/api/*.ts.
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { AppError, type Env } from '../../env';
import type { AppVariables, Ctx } from '../../auth';
// @ts-ignore plain JS module
import { describeError } from '../../error-catalog.js';
import { okEnvelope, toErrorEnvelope } from '../../contracts/errors';
import { SchemaValidationError, type Schema } from '../../contracts/schema';
import { readCapped, rid } from '../../util';

export type App = { Bindings: Env; Variables: AppVariables };

export function createRouter(): Hono<App> {
  return new Hono<App>();
}

/** Public, same for everyone: answered from this data centre's cache for a few seconds. */
export async function edgeCached(c: Ctx, seconds: number, make: () => Promise<Response>): Promise<Response> {
  const cache = (globalThis as any).caches?.default as Cache | undefined;
  const key = new Request(new URL(c.req.url).toString(), { method: 'GET' });
  const hit = cache && (await cache.match(key).catch(() => undefined));
  if (hit) return hit;
  const res = await make();
  if (cache && res.ok) {
    const copy = new Response(res.clone().body, res);
    copy.headers.set('cache-control', `public, max-age=${seconds}`);
    copy.headers.delete('set-cookie');
    try {
      c.executionCtx.waitUntil(cache.put(key, copy).catch(() => {}));
    } catch {
      /* no executionCtx in unit tests */
    }
  }
  return res;
}

/** Reads at most `max` bytes from a request body, throwing 413 `too_big` if exceeded. */
export async function bodyCapped(req: Request, max: number, tooBig: string): Promise<Uint8Array> {
  const b = await readCapped(req, max);
  if (!b) throw new AppError(413, tooBig, 'too_big');
  return b;
}

export async function parseBodySchema<T>(c: Ctx, schema: Schema<T>): Promise<T> {
  const raw = await c.req.json().catch(() => ({}));
  const parsed = schema.safeParse(raw);
  if (!parsed.ok) throw new SchemaValidationError(parsed.issues);
  return parsed.data;
}

export function parseQuerySchema<T>(c: Ctx, schema: Schema<T>): T {
  const raw = c.req.query();
  const parsed = schema.safeParse(raw);
  if (!parsed.ok) throw new SchemaValidationError(parsed.issues);
  return parsed.data;
}

function requestIdOf(c: Context<App>): string {
  return c.req.header('cf-ray') || c.req.header('x-request-id') || rid(12);
}

/** Formats any error thrown in a `/api/v1/*` route into `{ ok: false, error: { code, message, requestId, ... } }`. */
export function handleV1Error(e: unknown, c: Context<App>): Response {
  const requestId = requestIdOf(c);
  if (e instanceof SchemaValidationError) {
    const err = new AppError(400, e.message, 'validation_error');
    (err as AppError & { fields?: unknown }).fields = e.issues.map((i) => ({
      path: i.path,
      message: i.message,
      code: i.code,
    }));
    const out = toErrorEnvelope(err, { requestId, catalog: describeError(err.message) });
    return c.json(out.body, out.status as any);
  }
  if (e instanceof AppError) {
    const out = toErrorEnvelope(e, { requestId, catalog: describeError(e.message) });
    return c.json(out.body, out.status as any);
  }
  if (/D1 DB is overloaded|D1_ERROR: .*(overloaded|Too many requests)/i.test(String((e as Error)?.message || ''))) {
    c.header('retry-after', '1');
    const busy = new AppError(503, 'The platform is very busy right now. Try again in a moment.', 'busy');
    const out = toErrorEnvelope(busy, { requestId, catalog: { key: 'platform.busy', params: {} } });
    return c.json(out.body, 503);
  }
  console.error('unhandled v1', c.req.method, new URL(c.req.url).pathname, String((e as Error)?.message || e), (e as Error)?.stack);
  const out = toErrorEnvelope(e, { requestId });
  return c.json(out.body, 500);
}

/**
 * Middleware for `/api/v1/*`: wraps raw JSON responses into `{ ok: true, data }` (or `{ ok: false, error }`)
 * while passing through `/api/v1/openapi.json`, WebSocket upgrades, CSV streams, HTML, and 204/304 responses untouched.
 */
export const v1EnvelopeMiddleware: MiddlewareHandler<App> = async (c, next) => {
  await next();
  const res = c.res;
  if (!res) return;
  const path = new URL(c.req.url).pathname;
  if (path === '/api/v1/openapi.json' || res.status === 101 || res.status === 204 || res.status === 304) return;
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (!ct.includes('application/json')) return;
  let body: unknown;
  try {
    body = await res.clone().json();
  } catch {
    return;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    const h = new Headers(res.headers);
    h.delete('content-length');
    c.res = new Response(JSON.stringify(okEnvelope(body)), { status: res.status, headers: h });
    return;
  }
  const rec = body as Record<string, unknown>;
  const h = new Headers(res.headers);
  h.delete('content-length');
  if (res.status >= 400) {
    if (rec.ok === false && rec.error && typeof rec.error === 'object') return;
    const msg = typeof rec.error === 'string' ? rec.error : 'Request failed.';
    const code = typeof rec.code === 'string' ? rec.code : 'error';
    const cat = describeError(msg);
    const wrapped = {
      ok: false as const,
      error: {
        code,
        message: msg,
        requestId: requestIdOf(c),
        ...(typeof rec.hint === 'string' ? { hint: rec.hint } : {}),
        ...(cat ? { key: cat.key, params: cat.params } : {}),
      },
    };
    c.res = new Response(JSON.stringify(wrapped), { status: res.status, headers: h });
    return;
  }
  if (rec.ok === true && 'data' in rec) return;
  c.res = new Response(JSON.stringify(okEnvelope(rec)), { status: res.status, headers: h });
};

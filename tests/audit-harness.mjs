// Shared setup for the audit tests over the real routes and migrations (an in-memory SQLite database). From the Fable
// security audit of 2026-12-06 (tests/audit-2026-12-fable.mjs).
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';

export const REPO = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]+$/, '');
const repoUrl = (p) => pathToFileURL(join(REPO, p)).href;

const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register(repoUrl('tests/ts-hook.mjs'));
globalThis.Cloudflare ??= { compatibilityFlags: { global_fetch_strictly_public: true } };

export const load = (p) => import(repoUrl(p));

export function d1() {
  const sql = new DatabaseSync(':memory:');
  const dir = `${REPO}/migrations/`;
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) sql.exec(readFileSync(dir + f, 'utf8'));
  const stmt = (q, args = []) => ({
    bind: (...a) => stmt(q, a),
    first: async () => sql.prepare(q).get(...args) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...args) }),
    run: async () => { const r = sql.prepare(q).run(...args); return { meta: { changes: Number(r.changes) } }; },
  });
  return { prepare: (q) => stmt(q), batch: async (list) => { const out = []; for (const s of list) out.push(await s.run()); return out; }, sql };
}

/** A rate limit binding as Cloudflare's: `limit` calls per key in the window (never reset here: one test is one window). */
export function limiter(limit) {
  const seen = new Map();
  return { seen, limit: async ({ key }) => { const n = (seen.get(key) || 0) + 1; seen.set(key, n); return { success: n <= limit }; } };
}

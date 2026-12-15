// Security review of main @ 525e519 (2026-12-15, findings Z1..Z13). Each test reproduces one reported finding against
// main as it was and holds the fix. Real migrations, in-memory SQLite; Stripe and mail are stubbed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';
import { zipSync, strToU8 } from 'fflate';

const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);

export function d1() {
  const sql = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(f, dir), 'utf8'));
  const stmt = (q, args = []) => ({
    bind: (...a) => stmt(q, a),
    first: async () => sql.prepare(q).get(...args) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...args) }),
    run: async () => { const r = sql.prepare(q).run(...args); return { meta: { changes: Number(r.changes) } }; },
  });
  let chain = Promise.resolve();
  const one = async (list) => { sql.exec('BEGIN'); try { const out = []; for (const s of list) out.push(await s.run()); sql.exec('COMMIT'); return out; } catch (e) { sql.exec('ROLLBACK'); throw e; } };
  const batch = (list) => { const r = chain.then(() => one(list)); chain = r.catch(() => 0); return r; };
  return { prepare: (q) => stmt(q), batch, sql };
}
globalThis.fetch = async () => Response.json({});

// ---- Z1: zip entries with exactly the same raw name ----
/** A zip whose second entry's name is rewritten to the first one's, in both its local header and the directory. */
function dupeZip(big) {
  const z = zipSync({ 'aaaa.js': strToU8('x'.repeat(big)), 'bbbb.js': strToU8('y') }, { level: 9 });
  const b = Buffer.from(z);
  for (let i = b.indexOf('bbbb.js'); i >= 0; i = b.indexOf('bbbb.js', i + 1)) b.write('aaaa.js', i);
  return new Uint8Array(b);
}

test('Z1: a zip that lists one raw name twice is refused before anything is unpacked', async () => {
  const T = await import('../src/mcp/tools.ts');
  const env = { DB: d1() };
  let listed = false;
  const zip = dupeZip(200000);
  // the directory really has two entries with one name (the trick: the first is large, the last one small)
  const { unzipSync } = await import('fflate');
  const names = []; unzipSync(zip, { filter: (f) => { names.push([f.name, f.originalSize]); return false; } });
  assert.deepEqual(names, [['aaaa.js', 200000], ['aaaa.js', 1]]);
  await assert.rejects(T.importZip(env, { id: 'g1', slug: 'g' }, zip, false), (e) => { listed = true; return /more than once/.test(e.message); });
  assert.ok(listed);
});

test('Z1: each planned entry is unpacked once and at the size the storage check counted', () => {
  const T = readFileSync(new URL('../src/mcp/tools.ts', import.meta.url), 'utf8');
  const body = T.slice(T.indexOf('export async function importZip'), T.indexOf('const removed: string[] = []', T.indexOf('export async function importZip')));
  assert.match(body, /taken\.has\(f\.name\) \|\| f\.originalSize !== sizes\[f\.name\]/);
  assert.ok(body.indexOf('dupes.size') < body.indexOf('listFiles('), 'refused before the workspace is read');
});

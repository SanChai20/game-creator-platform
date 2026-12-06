// Audit 2026-12-06 (M-01, L-01, I-01 and the rest that need the platform's routes): over the real routes and migrations.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';
import { createHash } from 'node:crypto';

const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);
globalThis.Cloudflare ??= { compatibilityFlags: { global_fetch_strictly_public: true } };
const { acpApi } = await import('../src/acp.ts');
const { deviceApi } = await import('../src/routes/device.ts');
const { Hono } = await import('hono');

function d1() {
  const sql = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(f, dir), 'utf8'));
  const stmt = (q, args = []) => ({
    bind: (...a) => stmt(q, a),
    first: async () => sql.prepare(q).get(...args) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...args) }),
    run: async () => { const r = sql.prepare(q).run(...args); return { meta: { changes: Number(r.changes) } }; },
  });
  return { prepare: (q) => stmt(q), batch: async (list) => { const out = []; for (const s of list) out.push(await s.run()); return out; }, sql };
}

const SITES = { play: 'https://hearthcade.com', creator: 'https://creator.hearthcade.com', admin: 'https://admin.hearthcade.com', split: true, rootDomain: 'hearthcade.com' };
function world() {
  const DB = d1(), env = { DB, SESSION_SECRET: 'test-secret' }, t = Date.now(), q = (s, ...a) => DB.sql.prepare(s).run(...a);
  q("INSERT INTO users (id, email, name, pw_hash, status, created_at, creator_plan) VALUES ('u_c', 'c@x', 'Maker', '', 'active', 1, 'lifetime')");
  for (const id of ['g1', 'g2']) q("INSERT INTO projects (id, owner_id, slug, title, status, created_at, updated_at) VALUES (?, 'u_c', ?, ?, 'draft', 0, 0)", id, id, id);
  const login = createHash('sha256').update('tok').digest('hex');
  q('INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)', login, 'u_c', t, t + 86400_000);
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: 'u_c', name: 'Maker', role: 'user', creator: true });
    c.set('sites', SITES); c.set('origin', SITES.play); c.set('reqOrigin', new URL(c.req.url).origin);
    await next();
  });
  app.route('/acp', acpApi); app.route('/device', deviceApi);
  app.onError((e) => Response.json({ error: e.message, code: e.code }, { status: e.status || 500 }));
  const call = async (path, init = {}) => { const r = await app.request('https://creator.hearthcade.com' + path, { ...init, headers: { cookie: '__Secure-gcp_session=tok', 'content-type': 'application/json', ...(init.headers || {}) } }, env); return { status: r.status, body: await r.json().catch(() => null) }; };
  const pair = (code) => q("INSERT INTO acp_pairs (id, code, host, agent, created_at, expires_at) VALUES (?, ?, 'laptop', 'claude', ?, ?)", 'p_' + code, code.slice(0, 4) + '-' + code.slice(4), t, t + 600_000);
  const confirm = () => q('UPDATE sessions SET confirmed_at = ?', Date.now());
  return { DB, env, call, pair, confirm, q };
}
const post = (b) => ({ method: 'POST', body: JSON.stringify(b) });

test('M-01: approving a Workbench pairing needs a fresh confirmation; declining does not', async () => {
  const w = world();
  w.pair('ABCDEFGH'); w.pair('BCDEFGHJ');
  const r = await w.call('/acp/pair/ABCD-EFGH', post({ decision: 'approve', project_scope: 'all' }));
  assert.equal(r.status, 403); assert.equal(r.body.code, 'confirm_required');
  assert.equal(w.DB.sql.prepare("SELECT status FROM acp_pairs WHERE code = 'ABCD-EFGH'").get().status, 'pending');
  assert.equal((await w.call('/acp/pair/BCDE-FGHJ', post({ decision: 'deny' }))).status, 200);
  w.confirm();
  assert.equal((await w.call('/acp/pair/ABCD-EFGH', post({ decision: 'approve', project_scope: 'all' }))).status, 200);
  assert.equal(w.DB.sql.prepare("SELECT project_ids FROM acp_pairs WHERE code = 'ABCD-EFGH'").get().project_ids, null);
});

test('M-01: every game only when asked for by name; games listed without a scope are those games; none listed is refused', async () => {
  const w = world(); w.confirm();
  for (const c of ['CDEFGHJK', 'DEFGHJKL', 'EFGHJKLM']) w.pair(c);
  assert.equal((await w.call('/acp/pair/CDEF-GHJK', post({ decision: 'approve', project_ids: ['g1'] }))).status, 200);
  assert.equal(w.DB.sql.prepare("SELECT project_ids FROM acp_pairs WHERE code = 'CDEF-GHJK'").get().project_ids, '["g1"]');
  assert.equal((await w.call('/acp/pair/DEFG-HJKL', post({ decision: 'approve' }))).status, 400);
  assert.equal((await w.call('/acp/pair/DEFG-HJKL', post({ decision: 'approve', project_scope: 'selected', project_ids: [] }))).status, 400);
  assert.equal(w.DB.sql.prepare("SELECT status FROM acp_pairs WHERE code = 'DEFG-HJKL'").get().status, 'pending');
});

test('M-01: the device (MCP sign-in) approval follows the same scope rule', async () => {
  const w = world(); w.confirm();
  const t = Date.now();
  w.q("INSERT INTO device_codes (id, user_code, client_name, status, created_at, expires_at) VALUES ('d1', 'WXYZ2345', 'Agent', 'pending', ?, ?)", t, t + 600_000);
  const r = await w.call('/device/WXYZ-2345', post({ decision: 'approve' }));
  assert.equal(r.status, 400);
});

test('L-01: the Workbench WebSocket opens only from the Creator site', async () => {
  const w = world();
  for (const o of [SITES.play, SITES.admin, 'https://evil.example', 'https://g1.hearthcade.app']) {
    const r = await w.call('/acp/ws', { headers: { origin: o, upgrade: 'websocket' } });
    assert.equal(r.status, 403, o);
  }
  // from the Creator site it gets past the origin check (and here stops at the missing hub)
  assert.equal((await w.call('/acp/ws', { headers: { origin: SITES.creator, upgrade: 'websocket' } })).status, 501);
});

test('L-03: upload and download links end with the grant that asked for them', async () => {
  const { grantOfRequest, dropGrantLinks } = await import('../src/grant-links.ts');
  const { upload } = await import('../src/routes/upload.ts');
  const req = (auth) => new Request('https://x/mcp', { headers: auth ? { authorization: auth } : {} });
  assert.equal(grantOfRequest(req('Bearer u_1:gr_abc:s3cret')), 'gr_abc');
  assert.equal(grantOfRequest(req('Bearer nonsense')), null);
  assert.equal(grantOfRequest(req()), null);
  const w = world(), t = Date.now(), hash = (x) => createHash('sha256').update(x).digest('hex');
  w.q('INSERT INTO uploads (token_hash, project_id, user_id, expires_at, grant_id) VALUES (?, ?, ?, ?, ?)', hash('up-token'), 'g1', 'u_c', t + 600_000, 'gr_abc');
  w.q('INSERT INTO uploads (token_hash, project_id, user_id, expires_at, grant_id) VALUES (?, ?, ?, ?, ?)', hash('other-token'), 'g1', 'u_c', t + 600_000, 'gr_other');
  w.q('INSERT INTO downloads (token_hash, project_id, user_id, expires_at, grant_id) VALUES (?, ?, ?, ?, ?)', hash('down-token'), 'g1', 'u_c', t + 600_000, 'gr_abc');
  await dropGrantLinks(w.env, 'gr_abc');
  const app = new Hono().route('/api/upload', upload);
  app.onError((e) => Response.json({ error: e.message, code: e.code }, { status: e.status || 500 }));
  const put = await app.request('https://creator.hearthcade.com/api/upload/up-token?path=index.html', { method: 'PUT', body: 'x' }, w.env);
  assert.equal(put.status, 401);
  assert.equal(w.DB.sql.prepare('SELECT COUNT(*) AS n FROM downloads').get().n, 0);
  assert.equal(w.DB.sql.prepare('SELECT COUNT(*) AS n FROM uploads').get().n, 1, 'another grant\'s link is left alone');
});

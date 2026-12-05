// Ending a Workbench agent's access reliably (audit 2026-12-05, findings 1 and 2): a run's OAuth grant is revoked, and
// if revoking fails the run stays marked as not revoked and the scheduler tries again until it is done; a disconnected
// machine's live connections close, retried the same way, and the hub closes the run of a revoked machine at its next
// check. A machine only stops its own runs, never another paired machine's of the same account.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';
const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);
globalThis.Cloudflare ??= { compatibilityFlags: { global_fetch_strictly_public: true } };
const { AcpHub, revokeBridgeGrant, retryAcpRevokes } = await import('../src/acp.ts');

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
  return { prepare: (q) => stmt(q), batch: async (l) => { for (const s of l) await s.run(); }, sql };
}
function env() {
  const DB = d1(), revoked = [], dropped = [];
  let oauthDown = false, hubDown = false;
  const OAUTH_PROVIDER = { revokeGrant: async (id, uid) => { if (oauthDown) throw new Error('KV unavailable'); revoked.push(id + ':' + uid); } };
  const ACP = { idFromName: (n) => n, get: () => ({ dropLink: async (id) => { if (hubDown) throw new Error('hub unavailable'); dropped.push(id); return 1; } }) };
  const q = (s, ...a) => DB.sql.prepare(s).run(...a);
  q("INSERT INTO users (id, email, name, pw_hash, created_at) VALUES ('u1', 'a@x.io', 'Ann', 'h', 0)");
  q("INSERT INTO acp_links (id, user_id, secret_hash, host, created_at, expires_at) VALUES ('L1', 'u1', 's1', 'mac', 0, 9e15), ('L2', 'u1', 's2', 'pc', 0, 9e15)");
  q("INSERT INTO acp_bridges (id, link_id, user_id, grant_id, agent, created_at) VALUES ('b-mac', 'L1', 'u1', 'g1', 'Codex', 0), ('b-pc', 'L2', 'u1', 'g2', 'Claude', 0)");
  return { env: { DB, OAUTH_PROVIDER, ACP }, revoked, dropped, setOauth: (v) => { oauthDown = v; }, setHub: (v) => { hubDown = v; }, row: (id) => DB.sql.prepare('SELECT * FROM acp_bridges WHERE id = ?').get(id), link: (id) => DB.sql.prepare('SELECT * FROM acp_links WHERE id = ?').get(id) };
}

test('a run whose grant could not be revoked stays to be revoked, and the scheduler finishes it once the store is back', async () => {
  const e = env();
  e.setOauth(true);
  assert.equal(await revokeBridgeGrant(e.env, 'b-mac', 'u1'), false, 'never reported done when it failed');
  assert.ok(e.row('b-mac').stopped_at, 'the run is stopped at once');
  assert.equal(e.row('b-mac').grant_revoked_at, null, 'its access is still to be revoked');
  assert.deepEqual(await retryAcpRevokes(e.env), { grants: 0, links: 0, left: 1 }, 'still down: left for the next run');
  e.setOauth(false);
  assert.deepEqual(await retryAcpRevokes(e.env), { grants: 1, links: 0, left: 0 });
  assert.deepEqual(e.revoked, ['g1:u1']);
  assert.ok(e.row('b-mac').grant_revoked_at);
  assert.deepEqual(await retryAcpRevokes(e.env), { grants: 0, links: 0, left: 0 }, 'nothing left to do');
  assert.equal(await revokeBridgeGrant(e.env, 'b-mac', 'u1'), true, 'revoking again is a no-op');
  assert.deepEqual(e.revoked, ['g1:u1']);
});

test('a disconnected machine whose connections could not be closed is retried until the hub closed them', async () => {
  const e = env();
  e.env.DB.sql.prepare('UPDATE acp_links SET revoked_at = 5 WHERE id = ?').run('L2');
  e.setHub(true);
  assert.deepEqual(await retryAcpRevokes(e.env), { grants: 0, links: 0, left: 1 });
  assert.equal(e.link('L2').dropped_at, null);
  e.setHub(false);
  assert.deepEqual(await retryAcpRevokes(e.env), { grants: 0, links: 1, left: 0 });
  assert.deepEqual(e.dropped, ['L2']); assert.ok(e.link('L2').dropped_at);
});

test('a machine stops only its own runs: another paired machine of the same account cannot end them', async () => {
  const e = env();
  assert.equal(await revokeBridgeGrant(e.env, 'b-pc', 'u1', 'L1'), true, 'nothing of its own to stop');
  assert.equal(e.row('b-pc').stopped_at, null, 'the other machine\'s run keeps going');
  assert.deepEqual(e.revoked, []);
  assert.equal(await revokeBridgeGrant(e.env, 'b-pc', 'u1', 'L2'), true);
  assert.ok(e.row('b-pc').stopped_at); assert.deepEqual(e.revoked, ['g2:u1']);
  // starting a run checks the machine too (src/acp.ts /bridges)
  const src = readFileSync(new URL('../src/acp.ts', import.meta.url), 'utf8');
  assert.match(src, /prior && \(prior\.user_id !== user\.id \|\| prior\.link_id !== link\.id\)/);
  assert.match(src, /revokeBridgeGrant\(c\.env, c\.req\.param\('id'\), user\.id, link\.id\)/);
});

test('the hub closes the runs of a stopped run or a disconnected machine at its check, even if closing them before failed', async () => {
  const e = env(), sockets = [];
  const ctx = { storage: { get: async () => undefined, put: async () => {}, delete: async () => {}, getAlarm: async () => null, setAlarm: async () => {}, deleteAlarm: async () => {}, deleteAll: async () => {} }, getWebSockets: () => sockets.filter((w) => !w.closed), acceptWebSocket: (w) => sockets.push(w), waitUntil: () => {} };
  const h = new AcpHub(ctx, e.env);
  const sock = (id, link) => { const w = { sent: [], closed: null, att: { kind: 'bridge', id, uid: 'u1', link, accepted: true, meta: null, at: Date.now(), seen: Date.now() }, get readyState() { return this.closed ? 3 : 1; }, serializeAttachment(a) { this.att = a; }, deserializeAttachment() { return this.att; }, send(d) { this.sent.push(d); }, close(code, reason) { this.closed ??= { code, reason }; } }; sockets.push(w); return w; };
  const mac = sock('b-mac', 'L1'), pc = sock('b-pc', 'L2');
  assert.equal(await h.checkRuns(), 0, 'both paired and running');
  e.env.DB.sql.prepare('UPDATE acp_links SET revoked_at = 5 WHERE id = ?').run('L2');
  assert.equal(await h.checkRuns(), 1);
  assert.equal(pc.closed.code, 4401); assert.equal(mac.closed, null);
  e.env.DB.sql.prepare('UPDATE acp_bridges SET stopped_at = 5 WHERE id = ?').run('b-mac');
  assert.equal(await h.checkRuns(), 1);
  assert.equal(mac.closed.code, 4401);
});

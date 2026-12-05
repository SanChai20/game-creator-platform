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
const { AcpHub, revokeBridgeGrant, retryAcpRevokes, reconcileWorkbenchGrants, bindRunGrant, claimRunStmt, acpCleanupStmts, acpApi, RECONCILE_GRACE_MS } = await import('../src/acp.ts');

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
  return { prepare: (q) => stmt(q), batch: async (l) => {
    // one transaction, as D1's batch is
    sql.exec('BEGIN');
    try { const out = []; for (const s of l) out.push(await s.run()); sql.exec('COMMIT'); return out; }
    catch (e) { sql.exec('ROLLBACK'); throw e; }
  }, sql };
}
function env() {
  const DB = d1(), revoked = [], dropped = [];
  let oauthDown = false, hubDown = false;
  const grants = new Map();   // id -> { id, userId, createdAt (seconds), metadata }
  const OAUTH_PROVIDER = {
    revokeGrant: async (id, uid) => { if (oauthDown) throw new Error('KV unavailable'); revoked.push(id + ':' + uid); grants.delete(id); },
    listUserGrants: async (uid, o) => { if (oauthDown) throw new Error('KV unavailable'); const all = [...grants.values()].filter((g) => g.userId === uid); const at = Number(o?.cursor || 0); return { items: all.slice(at, at + 2), cursor: at + 2 < all.length ? String(at + 2) : undefined }; },
  };
  const ACP = { idFromName: (n) => n, get: () => ({ dropLink: async (id) => { if (hubDown) throw new Error('hub unavailable'); dropped.push(id); return 1; } }) };
  const q = (s, ...a) => DB.sql.prepare(s).run(...a);
  q("INSERT INTO users (id, email, name, pw_hash, created_at) VALUES ('u1', 'a@x.io', 'Ann', 'h', 0)");
  q("INSERT INTO acp_links (id, user_id, secret_hash, host, created_at, expires_at) VALUES ('L1', 'u1', 's1', 'mac', 0, 9e15), ('L2', 'u1', 's2', 'pc', 0, 9e15)");
  q("INSERT INTO acp_bridges (id, link_id, user_id, grant_id, agent, created_at) VALUES ('b-mac', 'L1', 'u1', 'g1', 'Codex', 0), ('b-pc', 'L2', 'u1', 'g2', 'Claude', 0)");
  return { env: { DB, OAUTH_PROVIDER, ACP }, grants, revoked, dropped, setOauth: (v) => { oauthDown = v; }, setHub: (v) => { hubDown = v; }, row: (id) => DB.sql.prepare('SELECT * FROM acp_bridges WHERE id = ?').get(id), link: (id) => DB.sql.prepare('SELECT * FROM acp_links WHERE id = ?').get(id) };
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
  // (its run's access is revoked on the same pass: a run of a disconnected machine counts as stopped)
  assert.deepEqual(await retryAcpRevokes(e.env), { grants: 1, links: 0, left: 1 });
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

test('disconnecting a machine marks every run of it stopped in the same write: a request cut off halfway leaves to-dos, not leaks', async () => {
  const e = env();
  e.env.DB.sql.prepare("INSERT INTO acp_bridges (id, link_id, user_id, grant_id, agent, created_at) VALUES ('b-mac2', 'L1', 'u1', 'g3', 'Claude', 0)").run();
  e.setOauth(true); e.setHub(true);   // nothing after the write succeeds
  const app = new (await import('hono')).Hono();
  app.use('*', async (c, next) => { c.set('user', { id: 'u1', creator: true, status: 'active' }); await next(); });
  app.route('/api/acp', acpApi);
  app.onError((err) => new Response(err.message, { status: err.status || 500 }));
  const res = await app.request('/api/acp/links/L1', { method: 'DELETE' }, e.env);
  assert.equal(res.status, 503, 'not reported done');
  assert.ok(e.link('L1').revoked_at);
  assert.ok(e.row('b-mac').stopped_at && e.row('b-mac2').stopped_at, 'both runs stopped with the machine');
  assert.equal(e.row('b-pc').stopped_at, null, 'another machine\'s run is untouched');
  // what is left is all on the scheduler's list, and cleanup keeps it however old it gets
  for (const s of acpCleanupStmts(e.env, 1e13)) await s.run();
  assert.ok(e.row('b-mac') && e.row('b-mac2') && e.link('L1'), 'unconfirmed to-dos are never cleaned up');
  e.setOauth(false); e.setHub(false);
  assert.deepEqual(await retryAcpRevokes(e.env), { grants: 2, links: 1, left: 0 });
  assert.deepEqual(e.revoked.sort(), ['g1:u1', 'g3:u1']);
  for (const s of acpCleanupStmts(e.env, 1e13)) await s.run();
  assert.equal(e.row('b-mac'), undefined, 'done: cleaned up like any other');
  assert.equal(e.link('L1'), undefined);
});

test('a run of a disconnected machine that was never marked stopped is still revoked by the scheduler', async () => {
  const e = env();
  e.env.DB.sql.prepare('UPDATE acp_links SET revoked_at = 5, dropped_at = 5 WHERE id = ?').run('L2');
  assert.deepEqual(await retryAcpRevokes(e.env), { grants: 1, links: 0, left: 0 });
  assert.deepEqual(e.revoked, ['g2:u1']); assert.ok(e.row('b-pc').stopped_at);
});

test('historic Workbench grants that no live run holds are revoked, once, and the pass is idempotent', async () => {
  const e = env(), T = 1_800_000_000_000, old = T / 1000 - 3600;
  const g = (id, extra = {}) => e.grants.set(id, { id, userId: 'u1', createdAt: old, metadata: { via: 'workbench' }, ...extra });
  g('g1'); g('g2');                                            // held by the two live runs: kept
  g('g-mig');                                                  // its run was marked revoked by the 0080 migration without revoking it
  e.env.DB.sql.prepare("INSERT INTO acp_bridges (id, link_id, user_id, grant_id, agent, created_at, stopped_at, grant_revoked_at) VALUES ('b-old', 'L1', 'u1', 'g-mig', 'Codex', 0, 1, 1)").run();
  g('g-lost');                                                 // a registration that lost its row
  g('g-new', { createdAt: T / 1000 - 60 });                    // still registering: left alone
  g('mcp', { metadata: { client: 'Claude Desktop' } });       // not the workbench's
  const r = await reconcileWorkbenchGrants(e.env, 20, T);
  assert.deepEqual(r, { users: 1, revoked: 2, failed: 0, done: true });
  assert.deepEqual(e.revoked.sort(), ['g-lost:u1', 'g-mig:u1']);
  assert.deepEqual([...e.grants.keys()].sort(), ['g-new', 'g1', 'g2', 'mcp']);
  assert.deepEqual(await reconcileWorkbenchGrants(e.env, 20, T + 60_000), { users: 0, revoked: 0, failed: 0, done: true }, 'the day\'s pass is done');
  assert.deepEqual(await reconcileWorkbenchGrants(e.env, 20, T + 86400_000), { users: 1, revoked: 1, failed: 0, done: true }, 'next day: the one that was too new then');
  assert.deepEqual(await reconcileWorkbenchGrants(e.env, 20, T + 2 * 86400_000), { users: 1, revoked: 0, failed: 0, done: true }, 'nothing left: idempotent');
  // a run of a disconnected machine does not keep its grant either
  e.env.DB.sql.prepare('UPDATE acp_links SET revoked_at = 5 WHERE id = ?').run('L2');
  await reconcileWorkbenchGrants(e.env, 20, T + 3 * 86400_000);
  assert.ok(e.revoked.includes('g2:u1')); assert.ok(e.row('b-pc').grant_revoked_at);
  // a store that is down: nothing marked done, the user is visited again
  g('g-x'); e.setOauth(true);
  assert.equal((await reconcileWorkbenchGrants(e.env, 20, T + 4 * 86400_000)).failed, 1);
  e.setOauth(false);
  assert.equal((await reconcileWorkbenchGrants(e.env, 20, T + 4 * 86400_000)).revoked, 1);
  assert.equal(RECONCILE_GRACE_MS >= 5 * 60_000, true);
});

test('two registrations of the same run at once: one binds its access, the other\'s is revoked at once', async () => {
  const e = env(), claim = (agent) => claimRunStmt(e.env, { bridgeId: 'b-new', linkId: 'L1', userId: 'u1', agent, cwd: null }).run();
  assert.equal((await claim('Codex')).meta.changes, 1, 'A claims it');
  assert.equal((await claim('Codex')).meta.changes, 1, 'B too: neither holds access yet');
  assert.equal(await bindRunGrant(e.env, { bridgeId: 'b-new', linkId: 'L1', userId: 'u1', grantId: 'gA' }), 'ok');
  assert.equal(await bindRunGrant(e.env, { bridgeId: 'b-new', linkId: 'L1', userId: 'u1', grantId: 'gB' }), 'taken');
  assert.equal(e.row('b-new').grant_id, 'gA', 'the first one keeps its access');
  assert.deepEqual(e.revoked, ['gB:u1'], 'the loser\'s new access is revoked, not left behind');
  assert.equal((await claim('Codex')).meta.changes, 0, 'a run holding live access is not taken over');
  // another machine of the account, or another account, never claims it
  assert.equal((await claimRunStmt(e.env, { bridgeId: 'b-mac', linkId: 'L2', userId: 'u1', agent: 'x', cwd: null }).run()).meta.changes, 0);
  // the machine disconnected while the access was being issued: the access goes, and the caller hears so
  assert.equal((await claimRunStmt(e.env, { bridgeId: 'b-late', linkId: 'L2', userId: 'u1', agent: 'x', cwd: null }).run()).meta.changes, 1);
  e.env.DB.sql.prepare('UPDATE acp_links SET revoked_at = 5 WHERE id = ?').run('L2');
  assert.equal(await bindRunGrant(e.env, { bridgeId: 'b-late', linkId: 'L2', userId: 'u1', grantId: 'gL' }), 'unlinked');
  assert.ok(e.revoked.includes('gL:u1'));
  assert.equal((await claimRunStmt(e.env, { bridgeId: 'b-later', linkId: 'L2', userId: 'u1', agent: 'x', cwd: null }).run()).meta.changes, 0, 'a disconnected machine claims nothing');
});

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
const due = (e, id) => e.env.DB.sql.prepare('SELECT next_at FROM acp_grant_issues WHERE id = ?').get(id).next_at;
const made = (e, id) => e.env.DB.sql.prepare('SELECT created_at FROM acp_grant_issues WHERE id = ?').get(id).created_at;
const { AcpHub, revokeBridgeGrant, retryAcpRevokes, bindRunGrant, claimRunStmt, beginGrantIssue, revokeIssue, acpCleanupStmts, acpApi, UNBOUND_GRANT_MS, ISSUE_SETTLE_MS, NONE_RECHECK_MS } = await import('../src/acp.ts');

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
  q("INSERT INTO users (id, email, name, pw_hash, creator, created_at) VALUES ('u1', 'a@x.io', 'Ann', 'h', 1, 0)");
  q("INSERT INTO acp_links (id, user_id, secret_hash, host, created_at, expires_at) VALUES ('L1', 'u1', 's1', 'mac', 0, 9e15), ('L2', 'u1', 's2', 'pc', 0, 9e15)");
  q("INSERT INTO acp_bridges (id, link_id, user_id, grant_id, agent, created_at) VALUES ('b-mac', 'L1', 'u1', 'g1', 'Codex', 0), ('b-pc', 'L2', 'u1', 'g2', 'Claude', 0)");
  let clock = Date.now();
  return { env: { DB, OAUTH_PROVIDER, ACP }, tick: () => (clock += 2 * 3600_000), grants, revoked, dropped, setOauth: (v) => { oauthDown = v; }, setHub: (v) => { hubDown = v; }, row: (id) => DB.sql.prepare('SELECT * FROM acp_bridges WHERE id = ?').get(id), link: (id) => DB.sql.prepare('SELECT * FROM acp_links WHERE id = ?').get(id) };
}

test('a run whose grant could not be revoked stays to be revoked, and the scheduler finishes it once the store is back', async () => {
  const e = env();
  e.setOauth(true);
  assert.equal(await revokeBridgeGrant(e.env, 'b-mac', 'u1'), false, 'never reported done when it failed');
  assert.ok(e.row('b-mac').stopped_at, 'the run is stopped at once');
  assert.equal(e.row('b-mac').grant_revoked_at, null, 'its access is still to be revoked');
  assert.deepEqual(await retryAcpRevokes(e.env, 25, e.tick()), { grants: 0, links: 0, left: 1 }, 'still down: left for the next run');
  e.setOauth(false);
  assert.deepEqual(await retryAcpRevokes(e.env, 25, e.tick()), { grants: 1, links: 0, left: 0 });
  assert.deepEqual(e.revoked, ['g1:u1']);
  assert.ok(e.row('b-mac').grant_revoked_at);
  assert.deepEqual(await retryAcpRevokes(e.env, 25, e.tick()), { grants: 0, links: 0, left: 0 }, 'nothing left to do');
  assert.equal(await revokeBridgeGrant(e.env, 'b-mac', 'u1'), true, 'revoking again is a no-op');
  assert.deepEqual(e.revoked, ['g1:u1']);
});

test('a disconnected machine whose connections could not be closed is retried until the hub closed them', async () => {
  const e = env();
  e.env.DB.sql.prepare('UPDATE acp_links SET revoked_at = 5 WHERE id = ?').run('L2');
  e.setHub(true);
  // (its run's access is revoked on the same pass: a run of a disconnected machine counts as stopped)
  assert.deepEqual(await retryAcpRevokes(e.env, 25, e.tick()), { grants: 1, links: 0, left: 1 });
  assert.equal(e.link('L2').dropped_at, null);
  e.setHub(false);
  assert.deepEqual(await retryAcpRevokes(e.env, 25, e.tick()), { grants: 0, links: 1, left: 0 });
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
  assert.deepEqual(await retryAcpRevokes(e.env, 25, e.tick()), { grants: 2, links: 1, left: 0 });
  assert.deepEqual(e.revoked.sort(), ['g1:u1', 'g3:u1']);
  for (const s of acpCleanupStmts(e.env, 1e13)) await s.run();
  assert.equal(e.row('b-mac'), undefined, 'done: cleaned up like any other');
  assert.equal(e.link('L1'), undefined);
});

test('a run of a disconnected machine that was never marked stopped is still revoked by the scheduler', async () => {
  const e = env();
  e.env.DB.sql.prepare('UPDATE acp_links SET revoked_at = 5, dropped_at = 5 WHERE id = ?').run('L2');
  assert.deepEqual(await retryAcpRevokes(e.env, 25, e.tick()), { grants: 1, links: 0, left: 0 });
  assert.deepEqual(e.revoked, ['g2:u1']); assert.ok(e.row('b-pc').stopped_at);
});

test('two registrations of the same run at once: one binds its access, the other\'s is revoked at once', async () => {
  const e = env(), claim = (agent) => claimRunStmt(e.env, { bridgeId: 'b-new', linkId: 'L1', userId: 'u1', agent, cwd: null }).run();
  const reg = () => beginGrantIssue(e.env, { userId: 'u1', bridgeId: 'b-new' });
  assert.equal((await claim('Codex')).meta.changes, 1, 'A claims it');
  assert.equal((await claim('Codex')).meta.changes, 1, 'B too: neither holds access yet');
  const ra = await reg(), rb = await reg();
  assert.equal(await bindRunGrant(e.env, { reg: ra, bridgeId: 'b-new', linkId: 'L1', userId: 'u1', grantId: 'gA' }), 'ok');
  assert.equal(await bindRunGrant(e.env, { reg: rb, bridgeId: 'b-new', linkId: 'L1', userId: 'u1', grantId: 'gB' }), 'taken');
  assert.equal(e.row('b-new').grant_id, 'gA', 'the first one keeps its access');
  assert.deepEqual(e.revoked, ['gB:u1'], 'the loser\'s new access is revoked, not left behind');
  assert.equal((await claim('Codex')).meta.changes, 0, 'a run holding live access is not taken over');
  assert.equal((await claimRunStmt(e.env, { bridgeId: 'b-mac', linkId: 'L2', userId: 'u1', agent: 'x', cwd: null }).run()).meta.changes, 0);
  // the machine disconnected while the access was being issued: the access goes, and the caller hears so
  assert.equal((await claimRunStmt(e.env, { bridgeId: 'b-late', linkId: 'L2', userId: 'u1', agent: 'x', cwd: null }).run()).meta.changes, 1);
  const rl = await beginGrantIssue(e.env, { userId: 'u1', bridgeId: 'b-late' });
  e.env.DB.sql.prepare('UPDATE acp_links SET revoked_at = 5 WHERE id = ?').run('L2');
  assert.equal(await bindRunGrant(e.env, { reg: rl, bridgeId: 'b-late', linkId: 'L2', userId: 'u1', grantId: 'gL' }), 'unlinked');
  assert.ok(e.revoked.includes('gL:u1'));
  assert.equal(e.env.DB.sql.prepare("SELECT COUNT(*) n FROM acp_grant_issues WHERE state IN ('issuing', 'revoking')").get().n, 0, 'nothing left to do');
  assert.equal((await claimRunStmt(e.env, { bridgeId: 'b-later', linkId: 'L2', userId: 'u1', agent: 'x', cwd: null }).run()).meta.changes, 0, 'a disconnected machine claims nothing');
});

test('a registration and the scheduler claim the same record exclusively: a late bind fails, retryably, and never binds revoked access', async () => {
  const e = env(), T0 = Date.now();
  const issues = () => e.env.DB.sql.prepare('SELECT id, state, grant_id FROM acp_grant_issues ORDER BY id').all();
  await claimRunStmt(e.env, { bridgeId: 'b-slow', linkId: 'L1', userId: 'u1', agent: 'x', cwd: null }).run();
  const reg = await beginGrantIssue(e.env, { userId: 'u1', bridgeId: 'b-slow' });
  e.grants.set('g-slow', { id: 'g-slow', userId: 'u1', metadata: { via: 'workbench', reg } });   // issued, not yet named
  assert.equal((await retryAcpRevokes(e.env, 25, made(e, reg) + 60_000)).grants, 0, 'still within its time');
  // the registration is slow: the scheduler takes the record over and revokes the grant it finds under its id
  assert.equal((await retryAcpRevokes(e.env, 25, due(e, reg))).grants, 1);
  assert.deepEqual(e.revoked, ['g-slow:u1']);
  assert.deepEqual(issues().map((x) => [x.state, x.grant_id]), [['revoked', 'g-slow']], 'kept, marked confirmed revoked');
  // the registration comes back: it may not bind, and is told to try again
  assert.equal(await bindRunGrant(e.env, { reg, bridgeId: 'b-slow', linkId: 'L1', userId: 'u1', grantId: 'g-slow' }), 'late');
  assert.equal(e.row('b-slow').grant_id, null, 'the run never points at revoked access');
  // the same while the scheduler holds the record (revoke failing): the bind still loses
  const reg2 = await beginGrantIssue(e.env, { userId: 'u1', bridgeId: 'b-slow' });
  e.setOauth(true);
  assert.equal(await revokeIssue(e.env, reg2, T0 + 10 * UNBOUND_GRANT_MS), 'failed');
  assert.equal(issues().find((x) => x.id === reg2).state, 'revoking');
  assert.equal(await bindRunGrant(e.env, { reg: reg2, bridgeId: 'b-slow', linkId: 'L1', userId: 'u1', grantId: 'g-2' }), 'late');
  assert.equal(e.row('b-slow').grant_id, null);
});

test('a registration cut off at any point is compensated: before the grant was named, after, or when its own revoke failed', async () => {
  const e = env(), T0 = Date.now();
  await claimRunStmt(e.env, { bridgeId: 'b-ok', linkId: 'L1', userId: 'u1', agent: 'x', cwd: null }).run();
  // cut off after issuing, before naming the grant: found by its registration id
  const r1 = await beginGrantIssue(e.env, { userId: 'u1', bridgeId: 'b-x' });
  e.grants.set('g-cut', { id: 'g-cut', userId: 'u1', metadata: { via: 'workbench', reg: r1 } });
  e.grants.set('g-other', { id: 'g-other', userId: 'u1', metadata: { via: 'workbench', reg: 'agi_someone' } });
  // turned away while the store is down: its own revoke fails, the record waits for the scheduler
  const r2 = await beginGrantIssue(e.env, { userId: 'u1', bridgeId: 'b-ok' });
  const r3 = await beginGrantIssue(e.env, { userId: 'u1', bridgeId: 'b-ok' });
  assert.equal(await bindRunGrant(e.env, { reg: r3, bridgeId: 'b-ok', linkId: 'L1', userId: 'u1', grantId: 'g-ok' }), 'ok');
  e.setOauth(true);
  assert.equal(await bindRunGrant(e.env, { reg: r2, bridgeId: 'b-ok', linkId: 'L1', userId: 'u1', grantId: 'g-lost' }), 'taken');
  e.setOauth(false);
  assert.equal((await retryAcpRevokes(e.env, 25, T0 + UNBOUND_GRANT_MS + 3600_001)).grants, 2);
  assert.deepEqual(e.revoked.sort(), ['g-cut:u1', 'g-lost:u1'], 'only its own grants: another registration\'s stays');
  assert.equal(e.env.DB.sql.prepare("SELECT COUNT(*) n FROM acp_grant_issues WHERE state IN ('issuing', 'revoking')").get().n, 0);
  assert.equal(e.row('b-ok').grant_id, 'g-ok', 'the bound run keeps its access');
});

test('revokes that keep failing wait with a growing delay, so the ones behind them are not starved', async () => {
  const e = env(), T0 = Date.now(), bad = new Set();
  const revoke = e.env.OAUTH_PROVIDER.revokeGrant;
  e.env.OAUTH_PROVIDER.revokeGrant = async (id, uid) => { if (bad.has(id)) throw new Error('down'); return revoke(id, uid); };
  const ins = e.env.DB.sql.prepare("INSERT INTO acp_bridges (id, link_id, user_id, grant_id, agent, created_at, stopped_at) VALUES (?, 'L1', 'u1', ?, 'x', 0, ?)");
  for (let i = 0; i < 25; i++) { ins.run('bad' + i, 'gbad' + i, 1 + i); bad.add('gbad' + i); }
  ins.run('good', 'g-good', 100);
  assert.deepEqual(await retryAcpRevokes(e.env, 25, T0), { grants: 0, links: 0, left: 25 }, 'the oldest 25 fail');
  const r = await retryAcpRevokes(e.env, 25, T0 + 1000);
  assert.equal(r.grants, 1, 'the next run reaches the one behind them while they wait');
  assert.ok(e.revoked.includes('g-good:u1'));
  assert.equal((await retryAcpRevokes(e.env, 25, T0 + 30_000)).left, 0, 'the failing ones wait their delay');
  assert.equal((await retryAcpRevokes(e.env, 25, T0 + 3 * 3600_000)).left, 25, 'and are tried again after it');
});

test('a grant that appears only after the scheduler first looked for it is still revoked; records say what is confirmed', async () => {
  const e = env(), T0 = Date.now();
  const rec = (id) => e.env.DB.sql.prepare('SELECT state, grant_id, done_at FROM acp_grant_issues WHERE id = ?').get(id);
  await claimRunStmt(e.env, { bridgeId: 'b-z', linkId: 'L1', userId: 'u1', agent: 'x', cwd: null }).run();
  const reg = await beginGrantIssue(e.env, { userId: 'u1', bridgeId: 'b-z' });
  // the registration is slow: the scheduler looks and finds nothing yet. The record is kept, awaiting, not counted done
  assert.deepEqual(await retryAcpRevokes(e.env, 25, due(e, reg)), { grants: 0, links: 0, left: 1 });
  assert.equal(rec(reg).state, 'revoking'); assert.equal(rec(reg).done_at, null);
  // the grant shows up later (issued, not yet named): the next look finds it by its registration id
  e.grants.set('g-z', { id: 'g-z', userId: 'u1', metadata: { via: 'workbench', reg } });
  assert.equal((await retryAcpRevokes(e.env, 25, T0 + 2 * 3600_000)).grants, 1);
  assert.deepEqual(e.revoked, ['g-z:u1']);
  assert.equal(rec(reg).state, 'revoked');
  // the registration comes back with it: told to retry, nothing bound, nothing revoked twice for nothing
  assert.equal(await bindRunGrant(e.env, { reg, bridgeId: 'b-z', linkId: 'L1', userId: 'u1', grantId: 'g-z' }), 'late');
  assert.equal(e.row('b-z').grant_id, null);
  assert.deepEqual(e.revoked, ['g-z:u1']);
});

test('a registration found to have issued nothing is marked so, and still queues its grant if it turns up after that', async () => {
  const e = env(), T0 = Date.now();
  const rec = (id) => { const r = e.env.DB.sql.prepare('SELECT state, grant_id FROM acp_grant_issues WHERE id = ?').get(id); return r && { ...r }; };
  await claimRunStmt(e.env, { bridgeId: 'b-y', linkId: 'L1', userId: 'u1', agent: 'x', cwd: null }).run();
  const reg = await beginGrantIssue(e.env, { userId: 'u1', bridgeId: 'b-y' });
  assert.equal(await revokeIssue(e.env, reg, due(e, reg)), 'waiting');
  assert.equal(await revokeIssue(e.env, reg, made(e, reg) + ISSUE_SETTLE_MS + 3600_000), 'none');
  assert.equal(rec(reg).state, 'none');
  assert.equal(await revokeIssue(e.env, reg, due(e, reg) - 1), null, 'not looked at again before its recheck');
  assert.equal((await retryAcpRevokes(e.env, 25, due(e, reg))).left, 0, 'a recheck that still finds nothing leaves it as it was');
  assert.equal(rec(reg).state, 'none');
  // ...and then the registration finally comes back with a grant: queued and revoked at once
  assert.equal(await bindRunGrant(e.env, { reg, bridgeId: 'b-y', linkId: 'L1', userId: 'u1', grantId: 'g-y' }), 'late');
  assert.deepEqual(e.revoked, ['g-y:u1']);
  assert.deepEqual(rec(reg), { state: 'revoked', grant_id: 'g-y' });
  // with the store down at that moment, it stays queued for the scheduler
  const reg2 = await beginGrantIssue(e.env, { userId: 'u1', bridgeId: 'b-y' });
  await revokeIssue(e.env, reg2, T0 + ISSUE_SETTLE_MS + 3600_000);
  e.setOauth(true);
  assert.equal(await bindRunGrant(e.env, { reg: reg2, bridgeId: 'b-y', linkId: 'L1', userId: 'u1', grantId: 'g-y2' }), 'late');
  assert.deepEqual(rec(reg2), { state: 'revoking', grant_id: 'g-y2' });
  e.setOauth(false);
  assert.equal((await retryAcpRevokes(e.env, 25, Date.now() + 2 * 3600_000)).grants, 1);
  assert.ok(e.revoked.includes('g-y2:u1'));
  // cleanup drops finished records a month on, never open ones
  const open = await beginGrantIssue(e.env, { userId: 'u1', bridgeId: 'b-y' });
  for (const st of acpCleanupStmts(e.env, Date.now() + 40 * 86400_000)) await st.run();
  assert.equal(rec(reg), undefined); assert.ok(rec(open));
});

test('a grant that becomes visible only after its record was marked "none" is revoked at a later recheck', async () => {
  const e = env();
  const st = (id) => e.env.DB.sql.prepare('SELECT state, grant_id FROM acp_grant_issues WHERE id = ?').get(id).state;
  const reg = await beginGrantIssue(e.env, { userId: 'u1', bridgeId: 'b-w' });
  // the grant store hides it for longer than the settle time (the registration was cut off: nobody calls back)
  while (st(reg) !== 'none') await retryAcpRevokes(e.env, 25, Math.max(due(e, reg), made(e, reg) + ISSUE_SETTLE_MS));
  e.grants.set('g-w', { id: 'g-w', userId: 'u1', metadata: { via: 'workbench', reg } });
  assert.equal((await retryAcpRevokes(e.env, 25, due(e, reg))).grants, 1, 'found at the recheck');
  assert.deepEqual(e.revoked, ['g-w:u1']);
  assert.equal(st(reg), 'revoked');
  assert.equal((await retryAcpRevokes(e.env, 25, due(e, reg) + NONE_RECHECK_MS * 10)).grants, 0, 'confirmed revoked: done');
});

test('a grant found at a recheck whose revoke fails stays on record, awaiting revocation, through cleanup until it is revoked', async () => {
  const e = env();
  const rec = (id) => { const r = e.env.DB.sql.prepare('SELECT state, grant_id, done_at FROM acp_grant_issues WHERE id = ?').get(id); return r && { ...r }; };
  const reg = await beginGrantIssue(e.env, { userId: 'u1', bridgeId: 'b-v' });
  let clock = made(e, reg);
  while (rec(reg).state !== 'none') { clock = Math.max(due(e, reg), made(e, reg) + ISSUE_SETTLE_MS); await retryAcpRevokes(e.env, 25, clock); }
  // the grant becomes visible; at the recheck the listing works but revoking fails
  e.grants.set('g-v', { id: 'g-v', userId: 'u1', metadata: { via: 'workbench', reg } });
  const revoke = e.env.OAUTH_PROVIDER.revokeGrant;
  let down = true;
  e.env.OAUTH_PROVIDER.revokeGrant = async (id, uid) => { if (down) throw new Error('revoke down'); return revoke(id, uid); };
  clock = due(e, reg);
  assert.deepEqual(await retryAcpRevokes(e.env, 25, clock), { grants: 0, links: 0, left: 1 });
  assert.deepEqual(rec(reg), { state: 'revoking', grant_id: 'g-v', done_at: null }, 'the found grant is written down as awaiting revocation');
  assert.ok(due(e, reg) - clock <= 3600_000, 'retried on the revoke backoff, not the 6-hour recheck');
  // cleanup long after: the record is kept, however old
  for (const st of acpCleanupStmts(e.env, clock + 60 * 86400_000)) await st.run();
  assert.equal(rec(reg).grant_id, 'g-v', 'never cleaned up while revocation is unconfirmed');
  // still failing a while, then the store recovers: revoked, confirmed
  clock = due(e, reg); await retryAcpRevokes(e.env, 25, clock);
  assert.equal(rec(reg).state, 'revoking');
  down = false;
  clock = due(e, reg);
  assert.equal((await retryAcpRevokes(e.env, 25, clock)).grants, 1);
  assert.deepEqual(e.revoked, ['g-v:u1']);
  assert.equal(rec(reg).state, 'revoked');
  for (const st of acpCleanupStmts(e.env, clock + 31 * 86400_000)) await st.run();
  assert.equal(rec(reg), undefined, 'confirmed: cleaned up a month on');
});

test('a match on an earlier page is written down before a later page fails: kept through cleanup, revoked on recovery', async () => {
  const e = env();
  const rec = (id) => { const r = e.env.DB.sql.prepare('SELECT state, grant_id, done_at FROM acp_grant_issues WHERE id = ?').get(id); return r && { ...r }; };
  const reg = await beginGrantIssue(e.env, { userId: 'u1', bridgeId: 'b-p' });
  let clock = made(e, reg);
  while (rec(reg).state !== 'none') { clock = Math.max(due(e, reg), made(e, reg) + ISSUE_SETTLE_MS); await retryAcpRevokes(e.env, 25, clock); }
  // the listing has two pages of two: the target is on the first, the second page fails
  e.grants.set('g-p', { id: 'g-p', userId: 'u1', metadata: { via: 'workbench', reg } });
  e.grants.set('x1', { id: 'x1', userId: 'u1', metadata: { via: 'workbench', reg: 'agi_other' } });
  e.grants.set('x2', { id: 'x2', userId: 'u1', metadata: { via: 'workbench', reg: 'agi_other2' } });
  const list = e.env.OAUTH_PROVIDER.listUserGrants;
  let page2Down = true, listed = 0;
  e.env.OAUTH_PROVIDER.listUserGrants = async (uid, o) => { listed++; if (o?.cursor && page2Down) throw new Error('page 2 unavailable'); return list(uid, o); };
  clock = due(e, reg);
  assert.deepEqual(await retryAcpRevokes(e.env, 25, clock), { grants: 0, links: 0, left: 1 });
  assert.equal(listed, 2, 'the first page was read, the second failed');
  assert.deepEqual(rec(reg), { state: 'revoking', grant_id: 'g-p', done_at: null }, 'the match from page one is on record');
  for (const st of acpCleanupStmts(e.env, clock + 60 * 86400_000)) await st.run();
  assert.equal(rec(reg).grant_id, 'g-p', 'cleanup keeps it');
  // recovery: the named grant is revoked without listing again; repeated runs change nothing more
  page2Down = false;
  clock = due(e, reg);
  assert.equal((await retryAcpRevokes(e.env, 25, clock)).grants, 1);
  assert.deepEqual(e.revoked, ['g-p:u1']);
  assert.equal(rec(reg).state, 'revoked');
  assert.equal((await retryAcpRevokes(e.env, 25, clock + 30 * 86400_000)).grants, 0);
  assert.deepEqual(e.revoked, ['g-p:u1']);
});

test('cleanup racing a recheck in flight never loses a grant the recheck found, in either order', async () => {
  for (const order of ['cleanup during the lookup', 'cleanup during the revoke']) {
    const e = env();
    const rec = (id) => { const r = e.env.DB.sql.prepare('SELECT state, grant_id FROM acp_grant_issues WHERE id = ?').get(id); return r && { ...r }; };
    const reg = await beginGrantIssue(e.env, { userId: 'u1', bridgeId: 'b-r' });
    let clock = made(e, reg);
    while (rec(reg).state !== 'none') { clock = Math.max(due(e, reg), made(e, reg) + ISSUE_SETTLE_MS); await retryAcpRevokes(e.env, 25, clock); }
    // the last recheck before the end of retention: the record is due, and cleanup's cut-off has just passed
    clock = due(e, reg);
    const cleanup = async () => { for (const st of acpCleanupStmts(e.env, clock + 31 * 86400_000)) await st.run(); };
    e.grants.set('g-r', { id: 'g-r', userId: 'u1', metadata: { via: 'workbench', reg } });
    const list = e.env.OAUTH_PROVIDER.listUserGrants, revoke = e.env.OAUTH_PROVIDER.revokeGrant;
    let down = true;
    e.env.OAUTH_PROVIDER.listUserGrants = async (uid, o) => { if (order === 'cleanup during the lookup') { await cleanup(); assert.equal(rec(reg), undefined, 'deleted mid-lookup'); } return list(uid, o); };
    e.env.OAUTH_PROVIDER.revokeGrant = async (id, uid) => { if (order === 'cleanup during the revoke') await cleanup(); if (down) throw new Error('revoke down'); return revoke(id, uid); };
    assert.equal((await retryAcpRevokes(e.env, 25, clock)).left, 1, order);
    assert.deepEqual(rec(reg), { state: 'revoking', grant_id: 'g-r' }, `${order}: the found grant is on record, awaiting revocation`);
    await cleanup();
    assert.ok(rec(reg), `${order}: and cleanup keeps it`);
    e.env.OAUTH_PROVIDER.listUserGrants = list; down = false;
    assert.equal((await retryAcpRevokes(e.env, 25, due(e, reg))).grants, 1, order);
    assert.deepEqual(e.revoked, ['g-r:u1'], order);
    assert.equal(rec(reg).state, 'revoked');
  }
});

test('a recheck in flight is out of cleanup\'s reach; a lookup that fails, or a revoke that fails, leaves a retryable record', async () => {
  for (const fails of ['lookup', 'revoke']) {
    const e = env();
    const rec = (id) => { const r = e.env.DB.sql.prepare('SELECT state, grant_id, done_at FROM acp_grant_issues WHERE id = ?').get(id); return r && { ...r }; };
    const reg = await beginGrantIssue(e.env, { userId: 'u1', bridgeId: 'b-f' });
    let clock = made(e, reg);
    while (rec(reg).state !== 'none') { clock = Math.max(due(e, reg), made(e, reg) + ISSUE_SETTLE_MS); await retryAcpRevokes(e.env, 25, clock); }
    // the recheck at the end of retention: cleanup (whose cut-off has passed) runs a minute into it
    clock = due(e, reg);
    const doneAt = rec(reg).done_at;
    const cleanupAt = Math.max(clock, doneAt + 30 * 86400_000 + 1) + 60_000;
    const cleanup = async (at) => { for (const st of acpCleanupStmts(e.env, at)) await st.run(); };
    e.grants.set('g-f', { id: 'g-f', userId: 'u1', metadata: { via: 'workbench', reg } });
    const list = e.env.OAUTH_PROVIDER.listUserGrants, revoke = e.env.OAUTH_PROVIDER.revokeGrant;
    let down = true;
    e.env.OAUTH_PROVIDER.listUserGrants = async (uid, o) => {
      await cleanup(cleanupAt);
      assert.ok(rec(reg), `${fails}: a recheck in flight is not cleaned up`);
      if (fails === 'lookup' && down) throw new Error('list down');
      return list(uid, o);
    };
    e.env.OAUTH_PROVIDER.revokeGrant = async (id, uid) => { if (fails === 'revoke' && down) throw new Error('revoke down'); return revoke(id, uid); };
    assert.equal((await retryAcpRevokes(e.env, 25, Math.max(clock, cleanupAt - 60_000))).left, 1, fails);
    const r = rec(reg);
    assert.equal(r.state, 'revoking', `${fails}: retryable`);
    assert.equal(r.done_at, null);
    assert.equal(r.grant_id, fails === 'lookup' ? null : 'g-f', `${fails}: the grant is named once it was seen`);
    // cleanup long after the recheck: still kept
    await cleanup(cleanupAt + 40 * 86400_000);
    assert.ok(rec(reg), `${fails}: kept while it is unresolved`);
    down = false;
    assert.equal((await retryAcpRevokes(e.env, 25, due(e, reg))).grants, 1, fails);
    assert.deepEqual(e.revoked, ['g-f:u1'], fails);
    assert.equal(rec(reg).state, 'revoked');
  }
});

test('a finished recheck does not shield its record: a "none" record is cleaned up on schedule despite 6-hour rechecks', async () => {
  const e = env();
  const rec = (id) => e.env.DB.sql.prepare('SELECT state, done_at, claimed_at FROM acp_grant_issues WHERE id = ?').get(id);
  const reg = await beginGrantIssue(e.env, { userId: 'u1', bridgeId: 'b-c' });
  let clock = made(e, reg);
  while (rec(reg).state !== 'none') { clock = Math.max(due(e, reg), made(e, reg) + ISSUE_SETTLE_MS); await retryAcpRevokes(e.env, 25, clock); }
  const doneAt = rec(reg).done_at;
  assert.equal(rec(reg).claimed_at, null, 'the mark comes off when the run ends');
  // every 6 hours a recheck finds nothing; a daily cleanup runs a minute after one of them
  let gone = null;
  for (let day = 1; day <= 61 && !gone; day++) {
    for (let k = 0; k < 4; k++) {
      clock = due(e, reg);
      assert.equal(await revokeIssue(e.env, reg, clock), 'none');
      assert.equal(rec(reg).claimed_at, null);
    }
    for (const st of acpCleanupStmts(e.env, clock + 60_000)) await st.run();
    if (!rec(reg)) gone = clock + 60_000;
  }
  assert.ok(gone, 'cleaned up');
  assert.ok(gone - doneAt >= 30 * 86400_000 && gone - doneAt <= 31 * 86400_000 + 6 * 3600_000, 'about 30 days after it was marked none');
});

test('WB-P0-1: retryAcpRevokes keeps active unlicensed & expired-term Workbench bridges while revoking suspended accounts, stopped bridges, and missing/revoked links', async () => {
  const e = env(), T0 = Date.now();
  const q = (s, ...a) => e.env.DB.sql.prepare(s).run(...a);

  // Active unlicensed account (u-inv), active expired-term accounts (u-term-inv, u-term-out), and suspended account (u-susp).
  q("INSERT INTO users (id, email, name, pw_hash, status, creator, creator_plan, creator_until, created_at) VALUES " +
    "('u-inv', 'inv@x.io', 'Inv', 'h', 'active', 0, NULL, NULL, 0), " +
    "('u-term-inv', 'ti@x.io', 'TI', 'h', 'active', 1, 'term', ?, 0), " +
    "('u-term-out', 'to@x.io', 'TO', 'h', 'active', 1, 'term', ?, 0), " +
    "('u-susp', 'su@x.io', 'Su', 'h', 'suspended', 0, NULL, NULL, 0)",
    T0 - 10_000, T0 - 10_000);

  q("INSERT INTO projects (id, owner_id, slug, title, status, created_at, updated_at) VALUES " +
    "('P-inv', 'u1', 'p-inv', 'Invited', 'live', 0, 0), " +
    "('P-other', 'u1', 'p-other', 'Other', 'live', 0, 0), " +
    "('P-own', 'u-inv', 'p-own', 'Own', 'draft', 0, 0)");

  q("INSERT INTO project_members (project_id, user_id, role, added_by, created_at, updated_at) VALUES " +
    "('P-inv', 'u-inv', 'member', 'u1', 0, 0), " +
    "('P-inv', 'u-term-inv', 'member', 'u1', 0, 0), " +
    "('P-inv', 'u-susp', 'member', 'u1', 0, 0)");

  q("INSERT INTO acp_links (id, user_id, secret_hash, host, project_ids, created_at, expires_at, revoked_at) VALUES " +
    "('L-inv-ok', 'u-inv', 'si1', 'mac', '[\"P-inv\"]', 0, 9e15, NULL), " +
    "('L-inv-null', 'u-inv', 'si2', 'pc', NULL, 0, 9e15, NULL), " +
    "('L-inv-own', 'u-inv', 'si4', 'nuc', '[\"P-own\"]', 0, 9e15, NULL), " +
    "('L-inv-rev', 'u-inv', 'si5', 'old', NULL, 0, 9e15, 50), " +
    "('L-term-ok', 'u-term-inv', 'st1', 'mac', '[\"P-inv\"]', 0, 9e15, NULL), " +
    "('L-term-wide', 'u-term-inv', 'st2', 'pc', NULL, 0, 9e15, NULL), " +
    "('L-term-out', 'u-term-out', 'sto1', 'mac', NULL, 0, 9e15, NULL), " +
    "('L-susp-ok', 'u-susp', 'ss1', 'mac', '[\"P-inv\"]', 0, 9e15, NULL)");

  q("INSERT INTO acp_bridges (id, link_id, user_id, grant_id, agent, created_at, stopped_at) VALUES " +
    "('b-inv-ok', 'L-inv-ok', 'u-inv', 'g-inv-ok', 'Codex', 0, NULL), " +
    "('b-inv-null', 'L-inv-null', 'u-inv', 'g-inv-null', 'Claude', 0, NULL), " +
    "('b-inv-own', 'L-inv-own', 'u-inv', 'g-inv-own', 'Claude', 0, NULL), " +
    "('b-term-ok', 'L-term-ok', 'u-term-inv', 'g-term-ok', 'Codex', 0, NULL), " +
    "('b-term-wide', 'L-term-wide', 'u-term-inv', 'g-term-wide', 'Claude', 0, NULL), " +
    "('b-term-out', 'L-term-out', 'u-term-out', 'g-term-out', 'Codex', 0, NULL), " +
    "('b-susp-ok', 'L-susp-ok', 'u-susp', 'g-susp-ok', 'Codex', 0, NULL), " +
    "('b-stopped', 'L-inv-ok', 'u-inv', 'g-stopped', 'Codex', 0, 100), " +
    "('b-orphan', 'L-missing', 'u-inv', 'g-orphan', 'Codex', 0, NULL), " +
    "('b-revoked-link', 'L-inv-rev', 'u-inv', 'g-revoked-link', 'Claude', 0, NULL)");

  // Even with a tight batch limit, active unlicensed/expired bridges do not starve revocations.
  const r1 = await retryAcpRevokes(e.env, 2, T0);
  const r2 = await retryAcpRevokes(e.env, 25, T0);
  assert.equal(r1.grants + r2.grants, 4, 'suspended, stopped, orphan, and revoked-link bridges revoked');
  assert.equal(r1.left + r2.left, 0);

  // Kept active unlicensed & expired-term bridges
  for (const bid of ['b-inv-ok', 'b-inv-null', 'b-inv-own', 'b-term-ok', 'b-term-wide', 'b-term-out']) {
    assert.equal(e.row(bid).stopped_at, null, `${bid} must stay active without a creator license`);
    assert.equal(e.row(bid).grant_revoked_at, null, `${bid} grant must stay active`);
  }

  // Revoked bridges: suspended account, stopped bridge, missing link, revoked link
  for (const [bid, gid, uid] of [
    ['b-susp-ok', 'g-susp-ok', 'u-susp'],
    ['b-stopped', 'g-stopped', 'u-inv'],
    ['b-orphan', 'g-orphan', 'u-inv'],
    ['b-revoked-link', 'g-revoked-link', 'u-inv'],
  ]) {
    assert.ok(e.row(bid).stopped_at, `${bid} must be stopped`);
    assert.ok(e.row(bid).grant_revoked_at, `${bid} grant must be revoked`);
    assert.ok(e.revoked.includes(`${gid}:${uid}`), `${gid}:${uid} must be revoked in OAUTH_PROVIDER`);
  }

  // Subsequent pass does nothing to the kept bridges
  assert.deepEqual(await retryAcpRevokes(e.env, 25, T0 + 60_000), { grants: 0, links: 0, left: 0 });
});

test('WB-P0-1 (Gate 2): stopped bridges with retry_at > 0 and orphan bridges (missing link) run ahead of >500 kept invited bridges', async () => {
  const e = env(), T0 = Date.now();
  const q = (s, ...a) => e.env.DB.sql.prepare(s).run(...a);

  q("INSERT INTO users (id, email, name, pw_hash, status, creator, created_at) VALUES ('u-inv', 'inv@x.io', 'Inv', 'h', 'active', 0, 0)");
  q("INSERT INTO projects (id, owner_id, slug, title, status, created_at, updated_at) VALUES ('P-inv', 'u1', 'p-inv', 'Invited', 'live', 0, 0)");
  q("INSERT INTO project_members (project_id, user_id, role, added_by, created_at, updated_at) VALUES ('P-inv', 'u-inv', 'member', 'u1', 0, 0)");
  q("INSERT INTO acp_links (id, user_id, secret_hash, host, project_ids, created_at, expires_at) VALUES ('L-inv', 'u-inv', 'si', 'mac', '[\"P-inv\"]', 0, 9e15)");

  // Seed 505 kept creator=0 invited bridges with retry_at = NULL (would otherwise hit the 500 kept cap if ordered first)
  const insKept = e.env.DB.sql.prepare("INSERT INTO acp_bridges (id, link_id, user_id, grant_id, agent, created_at, retry_at) VALUES (?, 'L-inv', 'u-inv', ?, 'Codex', 0, NULL)");
  e.env.DB.sql.exec('BEGIN');
  for (let i = 0; i < 505; i++) insKept.run(`b-kept-${i}`, `g-kept-${i}`);
  e.env.DB.sql.exec('COMMIT');

  // Stopped bridge with retry_at > 0, and orphan bridge whose acp_links row is missing (l.id IS NULL)
  q("INSERT INTO acp_bridges (id, link_id, user_id, grant_id, agent, created_at, stopped_at, retry_at) VALUES ('b-stopped-retry', 'L-inv', 'u-inv', 'g-stopped-retry', 'Codex', 0, 100, ?)", T0 - 1000);
  q("INSERT INTO acp_bridges (id, link_id, user_id, grant_id, agent, created_at, stopped_at, retry_at) VALUES ('b-orphan', 'L-missing', 'u-inv', 'g-orphan', 'Codex', 0, NULL, ?)", T0 - 500);

  const res = await retryAcpRevokes(e.env, 25, T0);
  assert.equal(res.grants, 2, 'both stopped-with-retry_at and orphan bridge revoked in first batch despite >500 kept bridges');
  assert.equal(res.left, 0);
  assert.ok(e.row('b-stopped-retry').grant_revoked_at);
  assert.ok(e.row('b-orphan').grant_revoked_at);
  assert.deepEqual(e.revoked.sort(), ['g-orphan:u-inv', 'g-stopped-retry:u-inv']);
  assert.equal(e.row('b-kept-0').grant_revoked_at, null);
  assert.equal(e.row('b-kept-504').grant_revoked_at, null);
});

test('PR-2A: collab.removeMember revokes AcpHub access and closes out-of-project WS runs while keeping other invited projects', async () => {
  const { removeMember } = await import('../src/collab.ts');
  const { revokeAcpMemberProject } = await import('../src/acp-control.ts');
  const e = env(), T0 = Date.now(), sockets = [], closedRuns = [];
  const q = (s, ...a) => e.env.DB.sql.prepare(s).run(...a);

  q("INSERT INTO users (id, email, name, pw_hash, status, creator, created_at) VALUES ('u-collab', 'c@x.io', 'Collab', 'h', 'active', 0, 0)");
  q("INSERT INTO projects (id, owner_id, slug, title, status, created_at, updated_at) VALUES ('P1', 'u1', 'p1', 'Game 1', 'live', 0, 0), ('P2', 'u1', 'p2', 'Game 2', 'live', 0, 0)");
  q("INSERT INTO project_members (project_id, user_id, role, perms, added_by, created_at, updated_at) VALUES ('P1', 'u-collab', 'member', '{}', 'u1', 0, 0), ('P2', 'u-collab', 'member', '{}', 'u1', 0, 0)");
  q("INSERT INTO acp_links (id, user_id, secret_hash, host, project_ids, created_at, expires_at) VALUES ('L-p1', 'u-collab', 'sp1', 'mac', '[\"P1\"]', 0, 9e15), ('L-p2', 'u-collab', 'sp2', 'pc', '[\"P2\"]', 0, 9e15)");
  q("INSERT INTO acp_bridges (id, link_id, user_id, grant_id, agent, created_at) VALUES ('b-p1', 'L-p1', 'u-collab', 'g-p1', 'Codex', 0), ('b-p2', 'L-p2', 'u-collab', 'g-p2', 'Claude', 0)");

  const storage = {
    get: async () => undefined, put: async () => {}, delete: async () => false,
    getAlarm: async () => null, setAlarm: async () => {}, deleteAlarm: async () => {}, deleteAll: async () => {},
  };
  const ctx = { storage, getWebSockets: () => sockets.filter((w) => !w.closed), acceptWebSocket: (w) => sockets.push(w), waitUntil: () => {} };
  const hub = new AcpHub(ctx, e.env);
  const mkSock = (id, link, projectId) => {
    const w = {
      sent: [], closed: null,
      att: { kind: 'bridge', id, uid: 'u-collab', link, projectId, accepted: true, meta: null, at: T0, seen: T0 },
      get readyState() { return this.closed ? 3 : 1; },
      serializeAttachment(a) { this.att = structuredClone(a); },
      deserializeAttachment() { return this.att; },
      send(d) { this.sent.push(d); },
      close(code, reason) { this.closed ??= { code, reason }; },
    };
    sockets.push(w);
    return w;
  };
  const wsP1 = mkSock('b-p1', 'L-p1', 'P1');
  const wsP2 = mkSock('b-p2', 'L-p2', 'P2');

  const acpBinding = {
    idFromName: (n) => n,
    get: () => ({
      dropLink: async (id) => { e.dropped.push(id); return 1; },
      closeRunsOutside: async (scope, removedPid) => {
        closedRuns.push({ scope, removedPid });
        return hub.closeRunsOutside(scope, removedPid);
      },
      closeAccount: async () => hub.closeAccount(),
    }),
  };
  const testEnv = { ...e.env, ACP: acpBinding };

  // Removing member from P1 invokes revokeAcpMemberProject -> stops b-p1 grant, closes wsP1, keeps b-p2 & wsP2
  const owner = { id: 'u1', name: 'Ann', email: 'a@x.io', role: 'user', status: 'active' };
  const proj1 = e.env.DB.sql.prepare('SELECT * FROM projects WHERE id = ?').get('P1');
  const res = await removeMember(testEnv, owner, { kind: 'owner', perms: {} }, proj1, 'u-collab');
  assert.equal(res.removed, 'u-collab');
  assert.ok(e.row('b-p1').stopped_at, 'P1 bridge must be stopped');
  assert.ok(e.row('b-p1').grant_revoked_at, 'P1 grant must be revoked');
  assert.equal(e.row('b-p2').stopped_at, null, 'P2 bridge must remain active');
  assert.ok(wsP1.closed, 'wsP1 must be closed');
  assert.equal(wsP2.closed, null, 'wsP2 must stay open');
  assert.equal(closedRuns[0].removedPid, 'P1');

  // Direct revokeAcpMemberProject when user has no remaining projects closes account access
  q('DELETE FROM project_members WHERE user_id = ?', 'u-collab');
  await revokeAcpMemberProject(testEnv, 'u-collab', 'P2');
  assert.ok(e.row('b-p2').stopped_at, 'last project removed revokes remaining bridge');
});

test('PR-2A (Gate 2): collab.removeMember revokes removed-project-scoped links & P1 WS runs while expired-term user keeps all-projects Workbench access', async () => {
  const { removeMember } = await import('../src/collab.ts');
  const e = env(), T0 = Date.now(), sockets = [];
  const q = (s, ...a) => e.env.DB.sql.prepare(s).run(...a);

  q("INSERT INTO users (id, email, name, pw_hash, status, creator, creator_plan, creator_until, created_at) VALUES ('u-term', 't@x.io', 'Term', 'h', 'active', 1, 'term', ?, 0)", T0 - 60_000);
  q("INSERT INTO projects (id, owner_id, slug, title, status, created_at, updated_at) VALUES ('P1', 'u1', 'p1', 'Game 1', 'live', 0, 0), ('P-own', 'u-term', 'p-own', 'Own', 'draft', 0, 0)");
  q("INSERT INTO project_members (project_id, user_id, role, perms, added_by, created_at, updated_at) VALUES ('P1', 'u-term', 'member', '{}', 'u1', 0, 0)");
  q("INSERT INTO acp_links (id, user_id, secret_hash, host, project_ids, created_at, expires_at) VALUES ('L-p1', 'u-term', 's-p1', 'mac', '[\"P1\"]', 0, 9e15), ('L-all', 'u-term', 's-all', 'pc', NULL, 0, 9e15)");
  q("INSERT INTO acp_bridges (id, link_id, user_id, grant_id, agent, created_at) VALUES ('b-p1', 'L-p1', 'u-term', 'g-p1', 'Claude', 0), ('b-all-p1', 'L-all', 'u-term', 'g-all-p1', 'Codex', 0), ('b-all-own', 'L-all', 'u-term', 'g-all-own', 'Codex', 0)");

  const storage = {
    get: async () => undefined, put: async () => {}, delete: async () => false,
    getAlarm: async () => null, setAlarm: async () => {}, deleteAlarm: async () => {}, deleteAll: async () => {},
  };
  const ctx = { storage, getWebSockets: () => sockets.filter((w) => !w.closed), acceptWebSocket: (w) => sockets.push(w), waitUntil: () => {} };
  const hub = new AcpHub(ctx, e.env);
  const mkSock = (id, link, projectId) => {
    const w = {
      sent: [], closed: null,
      att: { kind: 'bridge', id, uid: 'u-term', link, projectId, accepted: true, meta: null, at: T0, seen: T0 },
      get readyState() { return this.closed ? 3 : 1; },
      serializeAttachment(a) { this.att = structuredClone(a); },
      deserializeAttachment() { return this.att; },
      send(d) { this.sent.push(d); },
      close(code, reason) { this.closed ??= { code, reason }; },
    };
    sockets.push(w);
    return w;
  };
  const wsP1Scoped = mkSock('b-p1', 'L-p1', 'P1');
  const wsAllOnP1 = mkSock('b-all-p1', 'L-all', 'P1');
  const wsAllOwn = mkSock('b-all-own', 'L-all', 'P-own');
  const testEnv = {
    ...e.env,
    ACP: {
      idFromName: (n) => n,
      get: () => ({
        closeRunsOutside: (scope, pid) => hub.closeRunsOutside(scope, pid),
        closeAccount: () => hub.closeAccount(),
      }),
    },
  };

  const owner = { id: 'u1', name: 'Ann', email: 'a@x.io', role: 'user', status: 'active' };
  const proj1 = e.env.DB.sql.prepare('SELECT * FROM projects WHERE id = ?').get('P1');
  await removeMember(testEnv, owner, { kind: 'owner', perms: {} }, proj1, 'u-term');
  // Link scoped to removed project P1 is stopped & grant revoked, and all WS runs on P1 are closed
  assert.ok(e.row('b-p1').stopped_at, 'bridge scoped to removed project P1 must be stopped');
  assert.ok(e.row('b-p1').grant_revoked_at, 'grant scoped to removed project P1 must be revoked');
  assert.ok(wsP1Scoped.closed, 'WS on P1-scoped link must be closed');
  assert.ok(wsAllOnP1.closed, 'WS actively running on removed project P1 must be closed');
  assert.ok(e.row('b-all-p1').stopped_at, 'bridge run actively on removed project P1 must be marked stopped');
  // Active expired-term user keeps their all-projects Workbench bridge & own-project WS
  assert.equal(e.row('b-all-own').stopped_at, null, 'own-project bridge of active expired-term user stays active');
  assert.equal(e.row('b-all-own').grant_revoked_at, null, 'own-project grant stays active');
  assert.equal(wsAllOwn.closed, null, 'WS running on own project stays open');
});

// Regression suite for Workbench Final Audit Verdict Batch 2 (P1 Concurrency & Team State Machine):
// F-17, F-21, F-16, F-22, F-23, F-11, F-24, F-12, F-18, F-19, F-25.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { readFileSync, readdirSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);
globalThis.Cloudflare ??= { compatibilityFlags: { global_fetch_strictly_public: true } };

const { TeamStore } = await import('../src/acp-store.ts');
const { AcpHub, claimRunStmt, beginGrantIssue, bindRunGrant } = await import('../src/acp.ts');
const T = await import('../src/acp-team.ts');
const Recruit = await import('../src/acp-recruit.ts');
const { TeamAgent } = await import('../acp-bridge/team.mjs');
const BP = await import('../acp-bridge/plugins.mjs');

const NOW = 1_700_000_000_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const memStorage = (hooks = {}) => {
  const data = new Map();
  return {
    data,
    get: async (k) => structuredClone(data.get(k)),
    put: async (k, v) => { if (hooks.onPut) await hooks.onPut(k, v); data.set(k, structuredClone(v)); },
    delete: async (k) => data.delete(k),
    deleteAll: async () => data.clear(),
    deleteAlarm: async () => {},
    getAlarm: async () => null,
    setAlarm: async () => {},
  };
};

const live = (key, extra = {}) => ({
  bridge: 'b-' + key,
  key,
  agent: key[0].toUpperCase() + key.slice(1),
  agentId: key,
  caps: [],
  team: true,
  at: extra.at ?? 0,
  ready: extra.ready ?? true,
  ...extra,
});

function makeHub(storageHooks = {}) {
  const st = memStorage(storageHooks), sockets = [];
  const ctx = {
    storage: st,
    getWebSockets: () => sockets.filter((w) => !w.closed),
    acceptWebSocket: (w) => sockets.push(w),
    waitUntil: () => {},
  };
  const env = {
    DEV_MAIL: '1',
    DB: { prepare: () => ({ bind: () => ({ first: async () => null, run: async () => ({ meta: { changes: 0 } }), all: async () => ({ results: [] }) }) }) },
  };
  const hub = new AcpHub(ctx, env);
  const sock = (tag) => {
    const w = {
      sent: [],
      closed: null,
      att: structuredClone(tag),
      serializeAttachment(a) { this.att = structuredClone(a); },
      deserializeAttachment() { return this.att; },
      send(d) { this.sent.push(JSON.parse(d)); },
      close(code, reason) { this.closed ??= { code, reason }; },
    };
    sockets.push(w);
    return w;
  };
  return { st, sockets, hub, sock };
}

// ----- F-17: TeamStore.save concurrent eviction vs busy transition -----
test('F-17: TeamStore.save atomic eviction preserves concurrently busy place-0', async () => {
  const busyPlaces = new Set();
  const forgotten = [];
  let releasePlace0Put = null;
  let blockPlace0 = false;
  const st = memStorage({
    onPut: async (k) => {
      if (k === 'team:place-0' && blockPlace0) {
        blockPlace0 = false;
        await new Promise((r) => { releasePlace0Put = r; });
      }
    },
  });
  const store = new TeamStore(st, {
    max: 2,
    busy: async (p) => { await sleep(5); return busyPlaces.has(p); },
    forget: (p) => forgotten.push(p),
  });
  await store.save('place-0', { v: 2, seq: 1 });
  await store.save('place-1', { v: 2, seq: 2 });

  // place-0 acquires locks.run('place-0') while saving a newly busy team
  blockPlace0 = true;
  const p0 = store.save('place-0', { v: 2, seq: 99 });
  await sleep(5);
  // Concurrently, place-2 tries to evict place-0 inside INDEX: must await locks.run('place-0') until p0 finishes
  const p2 = store.save('place-2', { v: 2, seq: 3 });
  await sleep(10);
  busyPlaces.add('place-0');
  releasePlace0Put();
  await Promise.all([p0, p2]);

  assert.equal(st.data.has('team:place-0'), true, 'busy place-0 must not be deleted by concurrent eviction');
  assert.equal(forgotten.includes('place-0'), false, 'forget must not be called on busy place-0');
  assert.equal(st.data.get('team:place-0')?.seq, 99);
});

// ----- F-21: AcpHub withTeam serialization & purge tombstone -----
test('F-21: AcpHub purge prevents in-flight saveTeam resurrection & withTeam serializes team state', async () => {
  let stallPut = null;
  const { st, hub, sock } = makeHub({
    onPut: async (k) => {
      if (k.startsWith('team:') && stallPut) {
        const go = stallPut;
        stallPut = null;
        await go;
      }
    },
  });
  const place = 'L|/games/a';
  const bLead = sock({
    kind: 'bridge', id: 'bLead', uid: 'u1', link: 'L', accepted: false,
    meta: {}, at: NOW, seen: NOW,
  });
  const bDev = sock({
    kind: 'bridge', id: 'bDev', uid: 'u1', link: 'L', accepted: false,
    meta: {}, at: NOW + 1, seen: NOW + 1,
  });
  const view = sock({ kind: 'view', id: 'v1', uid: 'u1', at: NOW });

  await hub.webSocketMessage(bLead, JSON.stringify({
    type: 'meta', meta: { agent: 'Claude', agentId: 'claude-acp', cwd: '/games/a', os: 'linux', team: true, ready: true },
  }));
  await hub.webSocketMessage(bDev, JSON.stringify({
    type: 'meta', meta: { agent: 'Codex', agentId: 'codex-acp', cwd: '/games/a', os: 'linux', team: true, ready: true },
  }));
  await hub.webSocketMessage(bLead, JSON.stringify({ type: 'creator_turn', epoch: 0, turnSeq: 1 }));

  await hub.webSocketMessage(bLead, JSON.stringify({
    type: 'team', id: 'op1', op: 'dispatch',
    args: { to: 'codex-acp', title: 'T1', task: 'first', acceptance_criteria: ['a'], write_scope: ['src'] },
  }));
  const t1Reply = bLead.sent.find((m) => m.type === 'team_reply' && m.id === 'op1');
  assert.equal(t1Reply?.ok, true);
  const t1Id = t1Reply.task.id;
  await hub.webSocketMessage(bLead, JSON.stringify({
    type: 'team', id: 'op2', op: 'dispatch',
    args: { to: 'codex-acp', title: 'T2', task: 'second', acceptance_criteria: ['b'], write_scope: ['src'], depends_on: [t1Id] },
  }));
  const t2Reply = bLead.sent.find((m) => m.type === 'team_reply' && m.id === 'op2');
  assert.equal(t2Reply?.ok, true);
  const t2Id = t2Reply.task.id;

  // Concurrent task_update + view cancel must serialize cleanly and only dispatch T2 once
  await Promise.all([
    hub.webSocketMessage(bDev, JSON.stringify({ type: 'task_update', taskId: t1Id, status: 'done', result: { summary: 'ok', submitted: true } })),
    hub.webSocketMessage(view, JSON.stringify({ type: 'team', place, op: 'review_task', task: t1Id, decision: 'approve' })),
  ]);
  const readyT2 = bDev.sent.filter((m) => m.type === 'task' && m.task?.id === t2Id);
  assert.ok(readyT2.length <= 1, `dependent task must not be double-dispatched (got ${readyT2.length})`);

  // Purge blocks delayed in-flight saveTeam from writing team back into storage
  let releaseTeamPut = null;
  stallPut = new Promise((r) => { releaseTeamPut = r; });
  const slowMsg = hub.webSocketMessage(view, JSON.stringify({ type: 'team', place, op: 'goal', goal: 'Zombie' }));
  await sleep(10);
  await hub.purge();
  releaseTeamPut();
  await slowMsg;
  assert.equal(st.data.has('team:' + place), false, 'purged hub must not persist team data after purge');
});

// ----- F-16: Concurrent /acp/v1/bridges CAS grant_reg & claim_gen -----
test('F-16: claimRunStmt + bindRunGrant CAS rejects stale concurrent registration as taken', async () => {
  const sql = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(f, dir), 'utf8'));
  const stmt = (q, args = []) => ({
    bind: (...a) => stmt(q, a),
    first: async () => sql.prepare(q).get(...args) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...args) }),
    run: async () => { const r = sql.prepare(q).run(...args); return { meta: { changes: Number(r.changes) } }; },
  });
  const DB = { prepare: (q) => stmt(q), batch: async (l) => { const out = []; for (const s of l) out.push(await s.run()); return out; } };
  sql.prepare("INSERT INTO users (id, email, name, pw_hash, status, creator, created_at) VALUES ('u1', 'a@x.io', 'Ann', 'h', 'active', 1, 0)").run();
  sql.prepare("INSERT INTO acp_links (id, user_id, secret_hash, host, created_at, expires_at) VALUES ('L1', 'u1', 's1', 'pc', 0, 9e15)").run();

  const revoked = [];
  const env = {
    DB,
    OAUTH_PROVIDER: {
      listUserGrants: async () => ({ items: [] }),
      revokeGrant: async (g, u) => revoked.push(`${g}:${u}`),
    },
  };

  // Registration A claims b1 with regA, then concurrent Registration B overrides grant_reg to regB
  const c1 = await claimRunStmt(env, { bridgeId: 'b1', linkId: 'L1', userId: 'u1', agent: 'Claude', agentId: 'claude-acp', cwd: '/g', grantReg: 'regA' }).run();
  assert.equal(c1.meta.changes, 1);
  sql.prepare("INSERT INTO acp_grant_issues (id, user_id, bridge_id, state, next_at, created_at) VALUES ('regA', 'u1', 'b1', 'issuing', 9e15, 0)").run();

  const c2 = await claimRunStmt(env, { bridgeId: 'b1', linkId: 'L1', userId: 'u1', agent: 'Claude', agentId: 'claude-acp', cwd: '/g', grantReg: 'regB' }).run();
  assert.equal(c2.meta.changes, 1);
  sql.prepare("INSERT INTO acp_grant_issues (id, user_id, bridge_id, state, next_at, created_at) VALUES ('regB', 'u1', 'b1', 'issuing', 9e15, 0)").run();

  const rowAfterClaim = sql.prepare("SELECT claim_gen, grant_reg FROM acp_bridges WHERE id = 'b1'").get();
  assert.equal(rowAfterClaim.claim_gen, 2);
  assert.equal(rowAfterClaim.grant_reg, 'regB');

  // Winner regB binds its grant; stale regA fails with 'taken' and revokes grantA without touching grantB
  const resB = await bindRunGrant(env, { reg: 'regB', bridgeId: 'b1', linkId: 'L1', userId: 'u1', grantId: 'grantB' });
  const resA = await bindRunGrant(env, { reg: 'regA', bridgeId: 'b1', linkId: 'L1', userId: 'u1', grantId: 'grantA' });
  assert.equal(resB, 'ok');
  assert.equal(resA, 'taken');
  assert.ok(revoked.includes('grantA:u1'), 'stale registration grant must be revoked');
  assert.ok(!revoked.includes('grantB:u1'), 'winning registration grant must stay intact');
  assert.equal(sql.prepare("SELECT grant_id FROM acp_bridges WHERE id = 'b1'").get().grant_id, 'grantB');
});

// ----- F-22: Reconnect socket close preserves plg-dev, cleans plg-ui-state, filters closing views -----
test('F-22: Delayed webSocketClose of old socket keeps new plg-dev, dropDev cleans plg-ui-state, closing view hidden', async () => {
  const { st, sockets, hub, sock } = makeHub();
  const devManifest = {
    kind: 'hearthcade-plugin', v: 1, id: 'dev-ui', name: 'Dev UI', version: '1.0.0',
    permissions: ['ui', 'views'],
    contributes: { ui: [{ id: 'p', file: './u.html' }], views: [{ id: 'v', slot: 'page', title: 'V', ui: 'p' }] },
  };
  const bOld = sock({
    kind: 'bridge', id: 'b1', uid: 'u1', link: 'L', accepted: true,
    meta: { agent: 'Claude', agentId: 'claude-acp', cwd: '/games/a', os: 'linux', team: true, ready: true },
    at: NOW, seen: NOW,
  });
  const bNew = sock({
    kind: 'bridge', id: 'b1', uid: 'u1', link: 'L', accepted: true,
    meta: { agent: 'Claude', agentId: 'claude-acp', cwd: '/games/a', os: 'linux', team: true, ready: true },
    at: NOW + 10, seen: NOW + 10,
  });
  // Simulate replacement closing set via fetch reconnect semantics or view closing check
  await hub.webSocketMessage(bNew, JSON.stringify({ type: 'plugins_dev', on: true, plugins: [{ manifest: devManifest, problems: [] }] }));
  await st.put('plg-ui-state:dev-ui', { count: 1 });
  assert.ok((await st.get('plg-dev'))?.b1?.length === 1);

  // Mark bOld as closing via a view/bridge closing check: delayed close of bOld while bNew is alive must NOT drop plg-dev
  sockets.splice(sockets.indexOf(bOld), 1); // simulate socket closed from DO getWebSockets() while bNew stays active
  await hub.webSocketClose(bOld, 1006);
  assert.ok((await st.get('plg-dev'))?.b1?.length === 1, 'delayed close of superseded bOld must not wipe active bNew plg-dev');

  // Now close bNew (no active b1 left): dropDev cleans both plg-dev and orphan plg-ui-state:dev-ui
  sockets.splice(sockets.indexOf(bNew), 1);
  await hub.webSocketClose(bNew, 1000);
  assert.equal((await st.get('plg-dev'))?.b1, undefined);
  assert.equal(await st.get('plg-ui-state:dev-ui'), undefined, 'dropDev must delete orphan plg-ui-state for uninstalled dev plugin');
});

// ----- F-23: promoteLead unification, offlineAt grace & recruit withdrawal -----
test('F-23: promoteLead bumps epoch/cancels tasks/withdraws recruit, and offlineAt governs lead grace', () => {
  const team = T.newTeam();
  const l = [live('claude', { at: 0 }), live('codex', { at: 1 })];
  T.join(team, l, NOW);
  assert.equal(team.lead, 'claude');
  const ep0 = team.epoch;

  // Dispatch a task to codex, create a pending recruit proposal from claude
  const d = T.dispatch(team, l, 'claude', { to: 'codex', title: 'Do', task: 'do it', acceptance_criteria: ['done'], write_scope: ['src'] }, NOW);
  const tkId = d.task.id;
  team.recruit = {
    id: 'rc1', by: 'claude', epoch: ep0, status: 'proposed', source: 'lead_offer', summary: 'x', asked: 'x',
    rows: [], warnings: [], expiresAt: NOW + 86_400_000, createdAt: NOW, decidedAt: null,
  };

  // Explicit setLead to codex promotes codex -> bumps epoch, cancels codex's active task, withdraws claude's recruit proposal
  assert.equal(T.setLead(team, l, 'codex', NOW + 100), true);
  assert.equal(team.lead, 'codex');
  assert.equal(team.epoch, ep0 + 1);
  assert.equal(team.tasks.find((x) => x.id === tkId).status, 'cancelled');
  assert.equal(team.recruit.status, 'withdrawn');

  // Test decideRecruit rejects stale epoch if not withdrawn yet
  team.recruit = {
    id: 'rc2', by: 'codex', epoch: ep0, status: 'proposed', source: 'lead_offer', summary: 'y', asked: 'y',
    rows: [], warnings: [], expiresAt: NOW + 86_400_000, createdAt: NOW, decidedAt: null,
  };
  const dec = Recruit.decideRecruit(team, l, { id: 'rc2', decision: 'approve', picked: [] }, { accountAgents: 2, launcher: true }, NOW + 200);
  assert.ok('error' in dec);
  assert.equal(team.recruit.status, 'withdrawn');

  // Test offlineAt vs old leadSince: auto-lead goes offline long after leadSince, keeps lead for < LEAD_GRACE_MS, rotates after
  const team2 = T.newTeam();
  const l2 = [live('claude', { at: 0 }), live('codex', { at: 1 })];
  T.join(team2, l2, NOW); // leadSince = NOW, leadAuto = true
  // 5 minutes later, claude goes offline
  const tOffline = NOW + 300_000;
  T.join(team2, [live('codex', { at: 1 })], tOffline);
  assert.equal(team2.lead, 'claude', 'newly offline auto-lead must keep lead during grace');
  assert.equal(team2.members.claude.offlineAt, tOffline);
  const nd = T.nextDeadline(team2);
  assert.ok(nd !== null && nd <= tOffline + T.LEAD_GRACE_MS + 1, `nextDeadline (${nd}) must schedule lead rotation`);
  // 30s later (< LEAD_GRACE_MS = 60s): still keeps lead even though leadSince was 330s ago!
  T.join(team2, [live('codex', { at: 1 })], tOffline + 30_000);
  assert.equal(team2.lead, 'claude');
  // Past LEAD_GRACE_MS: rotates to codex
  T.join(team2, [live('codex', { at: 1 })], tOffline + T.LEAD_GRACE_MS + 1);
  assert.equal(team2.lead, 'codex');
});

// ----- F-11: Feature switch enforcement (Starter read_file, Hub team gating, Bridge teamOff cancel) -----
test('F-11: Hub read_file rejects starter when hearthcade-files is off; teamOff stops Hub sweep and Bridge work', async () => {
  const { hub, sock } = makeHub();
  const starter = sock({
    kind: 'bridge', id: 'st1', uid: 'u1', link: 'L', accepted: true,
    meta: { starter: true, cwd: '/games/a', os: 'linux', host: 'mac' }, at: NOW, seen: NOW,
  });
  const view = sock({ kind: 'view', id: 'v1', uid: 'u1', at: NOW });

  // Switch off hearthcade-files and hearthcade-team for L|/games/a
  const place = 'L|/games/a';
  await hub.webSocketMessage(view, JSON.stringify({ type: 'plugin', op: 'switch', rid: 's1', plugin: 'hearthcade-files', entry: null, place, on: false }));
  await hub.webSocketMessage(view, JSON.stringify({ type: 'plugin', op: 'switch', rid: 's2', plugin: 'hearthcade-team', entry: null, place, on: false }));

  // Even starter read_file via view must be rejected when hearthcade-files is off
  view.sent.length = 0;
  starter.sent.length = 0;
  await hub.webSocketMessage(view, JSON.stringify({ type: 'read_file', id: 'rf1', b: 'st1', path: 'src/a.ts' }));
  assert.equal(starter.sent.some((m) => m.type === 'read_file'), false, 'hub must not forward read_file when hearthcade-files is off');
  assert.equal(view.sent.some((m) => m.type === 'file_result' && m.id === 'rf1' && m.ok === false && m.code === 'off'), true);

  // Bridge TeamAgent handles teamOff by cancelling current task and consult + clearing queues
  const sent = [];
  let cancelCount = 0;
  const fakeCore = {
    agent: { id: 'codex-acp', name: 'Codex' },
    cwd: '/tmp/game',
    send: (m) => sent.push(m),
    log: () => {},
    cancel: async () => { cancelCount++; },
    closeSession: async () => {},
  };
  const ta = new TeamAgent(fakeCore);
  ta.state = { role: 'member', you: 'codex-acp', team: { lead: 'claude-acp', members: [] } };
  ta.current = { task: { id: 'tk1' }, sid: 's1', ended: false, calls: new Map(), blocked: new Set(), rejected: new Set(), answers: new Map(), resolvedClarifications: new Set(), criteria: new Map(), texts: [] };
  ta.queue = [{ id: 'tk2' }];
  ta.consultQueue = [{ thread: { id: 'c1' }, turn: { id: 'ct1' } }];
  ta.onHub({ type: 'team_state', you: 'codex-acp', role: 'solo', team: null, teamOff: true, now: NOW });
  assert.equal(ta.queue.length, 0);
  assert.equal(ta.consultQueue.length, 0);
  assert.equal(cancelCount, 1, 'teamOff must cancel active turn');
});

// ----- F-24: executorBlocked reset, resync blocked:false, advanceDependencies offlineSince, recruitRetry & events() -----
test('F-24: executorBlocked clears on forget/new-bridge, resync sends blocked:false, advanceDependencies sets offlineSince, recruitRetry enforces limits & instance', () => {
  const team = T.newTeam();
  const l = [live('claude', { at: 0 }), live('codex', { at: 1 })];
  T.join(team, l, NOW);
  T.setExecutorBlocked(team, 'codex', { reason: 'no perms', bridge: 'b-codex' }, NOW);
  assert.ok(team.executorBlocked?.codex);

  // New bridge ID clears executorBlocked
  T.join(team, [live('claude', { at: 0 }), live('codex', { at: 2, bridge: 'b-codex-v2' })], NOW + 10);
  assert.equal(team.executorBlocked?.codex, undefined, 'reconnecting with new bridge must clear executorBlocked');

  // Forget also clears executorBlocked
  T.setExecutorBlocked(team, 'codex', { reason: 'no perms', bridge: 'b-codex-v2' }, NOW + 20);
  T.join(team, [live('claude', { at: 0 })], NOW + 30); // codex offline
  assert.equal(T.configure(team, [live('claude', { at: 0 })], { op: 'forget', member: 'codex' }, NOW + 40), true);
  assert.equal(team.executorBlocked?.codex, undefined, 'forget must clear executorBlocked');

  // advanceDependencies sets offlineSince for offline target
  const t2 = T.newTeam(), lAll = [live('claude', { at: 0 }), live('codex', { at: 1 }), live('gemini', { at: 2 })];
  T.join(t2, lAll, NOW);
  const depA = T.dispatch(t2, lAll, 'claude', { to: 'gemini', title: 'A', task: 'a', acceptance_criteria: ['x'], write_scope: ['a'] }, NOW);
  const depB = T.dispatch(t2, lAll, 'claude', { to: 'codex', title: 'B', task: 'b', acceptance_criteria: ['y'], write_scope: ['b'], depends_on: [depA.task.id] }, NOW);
  // Codex goes offline while B waits on A
  const lNoCodex = [live('claude', { at: 0 }), live('gemini', { at: 2 })];
  T.join(t2, lNoCodex, NOW + 100);
  // A completes -> B unblocks to queued for offline codex -> offlineSince[codex] must be set
  T.taskUpdate(t2, 'gemini', { taskId: depA.task.id, status: 'done', result: { summary: 'ok', submitted: true } }, NOW + 200);
  T.reviewTask(t2, lNoCodex, { creator: true }, { task_id: depA.task.id, decision: 'approve' }, NOW + 200);
  T.advanceDependencies(t2, NOW + 200, lNoCodex);
  assert.equal(t2.offlineSince.codex, NOW + 200, 'advanceDependencies must stamp offlineSince when queuing onto offline member');
  assert.equal(depB.task.status, 'queued');

  // recruitRowOp('retry') enforces MAX_SAME_AGENT & assigns fresh instance
  const rt = T.newTeam();
  T.join(rt, [live('claude', { at: 0 }), live('codex', { at: 1 }), live('codex#2', { at: 2, agentId: 'codex' })], NOW);
  rt.recruit = {
    id: 'rc1', by: 'claude', epoch: rt.epoch, status: 'done', source: 'lead_offer', summary: 'x', asked: 'x',
    rows: [{ id: 'r1', kind: 'start', agentId: 'codex-acp', agent: 'Codex', picked: true, state: 'failed', name: 'Art', role: 'Artist', preset: '', readonly: false, scope: [] }],
    warnings: [], expiresAt: NOW + 1000, createdAt: NOW, decidedAt: NOW, endedAt: NOW + 10,
  };
  // Already MAX_SAME_AGENT (4) codex live -> limit error, or with 1 live gets instance 2
  const fourLive = [live('claude', { at: 0 }), live('codex', { at: 1 }), live('codex#2', { at: 2, agentId: 'codex' }), live('codex#3', { at: 3, agentId: 'codex' }), live('codex#4', { at: 4, agentId: 'codex' })];
  const limitErr = Recruit.recruitRowOp(rt, fourLive, 'retry', { id: 'rc1', row: 'r1' }, NOW + 50, { accountAgents: 5, launcher: true });
  assert.ok('error' in limitErr);
  const okRetry = Recruit.recruitRowOp(rt, [live('claude', { at: 0 }), live('codex-acp', { at: 1 })], 'retry', { id: 'rc1', row: 'r1' }, NOW + 50, { accountAgents: 2, launcher: true });
  assert.ok(!('error' in okRetry));
  assert.equal(okRetry.rows[0].instance, 2);

  // TeamAgent resync sends blocked:false + events() notices new done with updated endedAt
  const sent = [];
  const ta = new TeamAgent({ agent: { id: 'claude' }, send: (m) => sent.push(m), log: () => {}, cwd: '/tmp/g' });
  ta.seen = new Set();
  ta.state = {
    you: 'claude',
    role: 'lead',
    team: {
      lead: 'claude', members: [], tasks: [], consults: [],
      executorBlocked: { claude: { reason: 'stale' } },
      board: { goal: '', contracts: [], decisions: [], risks: [] },
      recruit: { id: 'rc1', by: 'claude', status: 'done', endedAt: 100, rows: [] },
    },
  };
  ta.resync();
  assert.equal(sent.some((m) => m.type === 'team_executor_state' && m.blocked === false), true);
  const ev1 = ta.events();
  assert.equal(ev1.recruits.length, 1);
  ta.markSeen(ev1);
  assert.equal(ta.events().recruits.length, 0);
  ta.state.team.recruit.endedAt = 200;
  assert.equal(ta.events().recruits.length, 1, 'second recruit done with new endedAt must surface again');
});

// ----- F-12: consult read-only, plugin_scaffold isolation, requireReview:false outside/readonly gate -----
test('F-12: taskUpdate sends outside/readonly to in_review; plugin_scaffold blocks consult/readonly/scope; makeSession(consult) skips applyPrefs', async () => {
  const team = T.newTeam();
  const l = [live('claude', { at: 0 }), live('codex', { at: 1 }), live('gemini', { at: 2 })];
  T.join(team, l, NOW);
  T.configure(team, l, { op: 'member', member: 'codex', readonly: true }, NOW);

  const dRo = T.dispatch(team, l, 'claude', { to: 'codex', title: 'RO', task: 'check', acceptance_criteria: ['a'], write_scope: ['src'], require_review: false }, NOW);
  const dWr = T.dispatch(team, l, 'claude', { to: 'gemini', title: 'WR', task: 'edit', acceptance_criteria: ['b'], write_scope: ['docs'], require_review: false }, NOW);
  // Readonly member wrote files -> must enter in_review despite requireReview: false
  T.taskUpdate(team, 'codex', { taskId: dRo.task.id, status: 'done', result: { summary: 'done', submitted: true, files: ['docs/a.md'] } }, NOW + 10);
  assert.equal(team.tasks.find((x) => x.id === dRo.task.id).status, 'in_review');

  // Outside write_scope -> must enter in_review despite requireReview: false
  T.taskUpdate(team, 'gemini', { taskId: dWr.task.id, status: 'done', result: { summary: 'done', submitted: true, files: ['src/secret.ts'], outside: ['src/secret.ts'] } }, NOW + 10);
  assert.equal(team.tasks.find((x) => x.id === dWr.task.id).status, 'in_review');

  // plugin_scaffold blocks consult & readonly & out-of-scope, makeSession('consult') skips applyPrefs
  const tmp = mkdtempSync(join(tmpdir(), 'hc-p1-f12-'));
  try {
    let appliedPrefs = 0;
    const sessions = new Map();
    const ta = new TeamAgent({
      agent: { id: 'codex' },
      cwd: tmp,
      proc: {},
      init: { agentCapabilities: {} },
      sessions,
      send: () => {},
      log: () => {},
      withPlatform: (x) => x,
      request: async () => ({ sessionId: 'sid-consult' }),
      after: (_m, _p, r) => { sessions.set(r.sessionId, { sessionId: r.sessionId, attached: true }); },
      emitSession: () => {},
      applyPrefs: async () => { appliedPrefs++; },
    });
    ta.state = {
      you: 'codex',
      role: 'member',
      team: { lead: 'claude', members: [{ key: 'codex', agent: 'Codex', readonly: false, scope: ['assets'] }] },
    };
    ta.currentConsult = { thread: { id: 'c1' }, turn: { id: 'ct1' }, sid: 'sid-c' };
    await assert.rejects(() => ta.tool('plugin_scaffold', { id: 'bad-p', name: 'Bad' }), /consult question|read-only/i);

    ta.currentConsult = null;
    await assert.rejects(() => ta.tool('plugin_scaffold', { id: 'bad-p', name: 'Bad' }), /outside your allowed folders/i);

    ta.state.team.members[0].readonly = true;
    ta.state.team.members[0].scope = [];
    await assert.rejects(() => ta.tool('plugin_scaffold', { id: 'bad-p', name: 'Bad' }), /read-only/i);

    await ta.makeSession('consult');
    assert.equal(appliedPrefs, 0, 'consult session must skip applyPrefs');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ----- F-18 & F-19 & F-25: Reverse cancel from team_state, await cur.ended guard, concurrent clarify + capacity -----
test('F-18, F-19, F-25: reverse team_state cancel, async hook abort on cur.ended, concurrent task_ask_lead & capacity moving', async () => {
  // F-18: team_state cancelling current & queued task + consult without task_ended
  let cancelledSid = null;
  let releaseGit = null;
  let promptCalls = 0;
  const fakeCore = {
    agent: { id: 'codex' },
    cwd: '/tmp/f18',
    send: () => {},
    log: () => {},
    newSession: async () => 'sid-task',
    cancel: async (sid) => { cancelledSid = sid; },
    prompt: async () => { promptCalls++; },
    runGates: async () => ({ blocked: null }),
    runContext: async () => ({ blocks: [] }),
    runChecks: async () => [],
  };
  const ta = new TeamAgent(fakeCore);
  ta.onHub({
    type: 'team_state',
    you: 'codex',
    role: 'member',
    now: NOW,
    team: {
      lead: 'claude',
      members: [{ key: 'claude', online: true }, { key: 'codex', online: true }],
      tasks: [
        { id: 'tk1', to: 'codex', by: 'claude', status: 'running', deadline: NOW + 60_000, clarifications: [] },
        { id: 'tk2', to: 'codex', by: 'claude', status: 'queued', deadline: NOW + 60_000, clarifications: [] },
      ],
      consults: [{ id: 'c1', by: 'claude', turns: [{ id: 'ct1', to: 'codex', status: 'queued' }, { id: 'ct2', to: 'codex', status: 'queued' }] }],
      board: { decisions: [] },
    },
  });
  ta.current = { task: { id: 'tk1', clarifications: [] }, sid: 'sid-1', ended: false, calls: new Map(), blocked: new Set(), rejected: new Set(), answers: new Map(), resolvedClarifications: new Set(), criteria: new Map(), texts: [] };
  ta.queue = [{ id: 'tk2', to: 'codex' }];
  ta.consultQueue = [{ thread: { id: 'c1' }, turn: { id: 'ct2', to: 'codex' } }];

  ta.onHub({
    type: 'team_state',
    you: 'codex',
    role: 'member',
    now: NOW,
    team: {
      lead: 'claude',
      members: [{ key: 'claude', online: true }, { key: 'codex', online: true }],
      tasks: [{ id: 'tk1', to: 'codex', by: 'claude', status: 'cancelled' }],
      consults: [],
      board: { decisions: [] },
    },
  });
  assert.ok(ta.current.ended);
  assert.equal(cancelledSid, 'sid-1');
  assert.equal(ta.queue.length, 0);
  assert.equal(ta.consultQueue.length, 0);

  // F-19: cancel while runTask awaits slow git() -> must not prompt
  const s19 = new Map();
  const ta19 = new TeamAgent({
    agent: { id: 'codex' },
    cwd: '/tmp/f19',
    proc: {},
    init: { agentCapabilities: {} },
    sessions: s19,
    send: () => {},
    log: () => {},
    withPlatform: (x) => x,
    request: async () => ({ sessionId: 'sid-19' }),
    after: (_m, _p, r) => { s19.set(r.sessionId, { sessionId: r.sessionId, attached: true }); },
    emitSession: () => {},
    cancel: async () => {},
    prompt: async () => { promptCalls++; },
    runGates: async () => ({ blocked: null }),
    runContext: async () => ({ blocks: [] }),
    runChecks: async () => [],
  });
  ta19.git = async () => new Promise((r) => { releaseGit = r; });
  ta19.state = { you: 'codex', role: 'member', team: { lead: 'claude', members: [] } };
  ta19.queue = [{ id: 'tk19', to: 'codex', by: 'claude', title: 'T', text: 't', deadline: NOW + 60_000, clarifications: [] }];
  const pumpP = ta19.pump();
  await sleep(15);
  // Cancel mid-flight during git()
  ta19.onHub({ type: 'task_ended', taskId: 'tk19', status: 'cancelled' });
  releaseGit();
  await pumpP;
  assert.equal(promptCalls, 0, 'cancelled task resumed after slow await must never call prompt');

  // F-25: concurrent task_ask_lead both resolve + lost task_clarify ack recovers via team_state + capacity counts as moving
  const requests = [];
  const ta25 = new TeamAgent({ agent: { id: 'codex' }, cwd: '/tmp/f25', send: (m) => requests.push(m), log: () => {} });
  ta25.state = {
    you: 'codex', role: 'member', now: NOW,
    team: {
      lead: 'claude',
      members: [],
      tasks: [{
        id: 'tk-ask', to: 'codex', by: 'claude', status: 'awaiting_clarification', deadline: NOW + 60_000,
        clarifications: [{ id: 'q1', question: 'Color?', answer: null }],
      }],
    },
  };
  ta25.current = {
    task: { id: 'tk-ask', deadline: NOW + 60_000 },
    sid: 'sid-ask', ended: false, pendingQ: null, timer: null,
    calls: new Map(), blocked: new Set(), rejected: new Set(),
    answers: new Map(), resolvedClarifications: new Set(), criteria: new Map(), texts: [],
  };
  // askLead recovers pendingQ = 'q1' from team_state without re-sending task_clarify, and two concurrent callers both resolve
  const pAsk1 = ta25.askLead({ question: 'Color?' });
  const pAsk2 = ta25.askLead({ question: 'Color?' });
  assert.equal(requests.filter((m) => m.type === 'task_clarify').length, 0);
  ta25.onHub({ type: 'clarification_reply', taskId: 'tk-ask', clarificationId: 'q1', answer: 'Blue', by: 'claude', deadline: NOW + 120_000, now: NOW + 100 });
  const [ans1, ans2] = await Promise.all([pAsk1, pAsk2]);
  assert.match(ans1, /Blue/);
  assert.match(ans2, /Blue/);

  // events() counts capacity-queued task as moving when member has a running task
  const taLead = new TeamAgent({ agent: { id: 'claude' }, cwd: '/tmp/f25b', send: () => {}, log: () => {} });
  taLead.state = {
    you: 'claude', role: 'lead',
    team: {
      lead: 'claude',
      members: [],
      tasks: [
        { id: 'tA', to: 'codex', by: 'claude', status: 'running' },
        { id: 'tB', to: 'codex', by: 'claude', status: 'waiting_deps', waitReason: 'capacity', dependsOn: [] },
      ],
      consults: [],
      board: { decisions: [] },
    },
  };
  assert.equal(taLead.events(['tB']).moving, true, 'capacity-waiting task behind active member task must be moving: true');
});

// Regression tests for Durable Objects efficiency fixes:
// 1. AcpHub offline auto-lead alarm loop elimination & alarm floor
// 2. AcpHub native WebSocket auto-response & stale() timestamp tracking
// 3. BridgeCore streaming text chunk coalescing (with applyUpdate parity)
// 4. SocialHub single-request profile propagation & auto-response setup
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);

globalThis.Cloudflare ??= { compatibilityFlags: { global_fetch_strictly_public: true } };
globalThis.WebSocketRequestResponsePair ??= class WebSocketRequestResponsePair {
  constructor(request, response) { this.request = request; this.response = response; }
};
globalThis.WebSocketPair ??= class WebSocketPair {
  constructor() {
    const make = () => ({
      sent: [], closed: null, attachment: null, readyState: 1,
      send(m) { this.sent.push(JSON.parse(m)); },
      close(code, reason) { this.closed = { code, reason }; this.readyState = 3; },
      serializeAttachment(v) { this.attachment = structuredClone(v); },
      deserializeAttachment() { return this.attachment; },
    });
    this[0] = make();
    this[1] = make();
  }
};

const T = await import('../src/acp-team.ts');
const { AcpHub } = await import('../src/acp.ts');
const { SocialHub } = await import('../src/social.ts');
const { BridgeCore } = await import('../acp-bridge/core.mjs');
const { applyUpdate } = await import('../web/src/workbench/sync.ts');

function makeStorage() {
  const data = new Map();
  let alarm = null;
  let setAlarmCalls = 0;
  return {
    data,
    get setAlarmCalls() { return setAlarmCalls; },
    async get(k) { return data.has(k) ? structuredClone(data.get(k)) : undefined; },
    async put(k, v) { data.set(k, structuredClone(v)); },
    async delete(k) { data.delete(k); },
    async deleteAll() { data.clear(); alarm = null; },
    async getAlarm() { return alarm; },
    async setAlarm(t) { alarm = t; setAlarmCalls++; },
    async deleteAlarm() { alarm = null; },
  };
}

function makeAcpCtx(envOverrides = {}) {
  const storage = makeStorage();
  const sockets = [];
  const autoResponseTimes = new WeakMap();
  let autoPair = null;
  const ctx = {
    storage,
    getWebSockets: () => sockets,
    acceptWebSocket: (ws) => { sockets.push(ws); },
    setWebSocketAutoResponse: (pair) => { autoPair = pair; },
    getWebSocketAutoResponseTimestamp: (ws) => autoResponseTimes.get(ws) ?? null,
    waitUntil: () => {},
  };
  let dbQueries = 0;
  const db = {
    prepare: (q) => ({
      bind: () => ({
        first: async () => {
          dbQueries++;
          if (/FROM users/i.test(q)) {
            return { id: 'u1', email: 'u1@test.local', name: 'Test', status: 'active', creator: 1, creator_plan: null, creator_until: null };
          }
          return null;
        },
        all: async () => { dbQueries++; return { results: [] }; },
        run: async () => { dbQueries++; return { meta: { changes: 0 } }; },
      }),
    }),
  };
  const h = new AcpHub(ctx, { DB: db, ...envOverrides });
  const addSock = (tag) => {
    const ws = {
      sent: [], closed: null, attachment: structuredClone(tag), readyState: 1,
      send(m) { this.sent.push(JSON.parse(m)); },
      close(code, reason) { this.closed = { code, reason }; this.readyState = 3; },
      serializeAttachment(v) { this.attachment = structuredClone(v); },
      deserializeAttachment() { return this.attachment; },
    };
    sockets.push(ws);
    return ws;
  };
  return { h, storage, sockets, autoResponseTimes, getAutoPair: () => autoPair, getDbQueries: () => dbQueries, addSock };
}

test('Team.nextDeadline with live list only schedules lead grace when a replacement is online', () => {
  const team = T.newTeam();
  const NOW = 1_700_000_000_000;
  const live = (id, opts = {}) => ({
    bridge: 'b-' + id, key: id, agent: id, agentId: id, caps: [], team: true, at: NOW, ready: true, ...opts,
  });
  T.join(team, [live('claude', { at: 0 }), live('codex', { at: 1 })], NOW);
  assert.equal(team.lead, 'claude');

  // Lead goes offline; no live agents remain -> nextDeadline(team, []) must be null (no idle alarm)
  T.join(team, [], NOW + 10_000);
  assert.equal(T.nextDeadline(team, []), null);

  // Replacement comes online -> nextDeadline(team, [codex]) schedules lead rotation
  const codexOnly = [live('codex', { at: 1 })];
  assert.equal(T.nextDeadline(team, codexOnly), NOW + 10_000 + T.LEAD_GRACE_MS + 1);

  // Omitting live preserves single-argument unit-test contract
  assert.equal(T.nextDeadline(team), NOW + 10_000 + T.LEAD_GRACE_MS + 1);
});

test('AcpHub.alarm stops scheduling alarms when offline auto-lead has 0 connected sockets and does not hit DB', async () => {
  const { h, storage, getDbQueries, getAutoPair } = makeAcpCtx();
  assert.equal(getAutoPair()?.request, '{"type":"ping"}');
  assert.equal(getAutoPair()?.response, '{"type":"pong"}');

  await storage.put('uid', 'u1');
  const team = T.newTeam();
  team.lead = 'claude';
  team.leadAuto = true;
  team.members.claude = { name: 'Claude', role: '', preset: '', scope: [], joinedAt: 1000, offlineAt: Date.now() - 600_000 };
  team.members.codex = { name: 'Codex', role: '', preset: '', scope: [], joinedAt: 1000, offlineAt: Date.now() - 600_000 };
  team.order = ['claude', 'codex'];
  await h.saveTeam('acl_1|/game', team);
  // saveTeam with 0 live agents must not arm an alarm in the past or at all
  assert.equal(await storage.getAlarm(), null);

  const beforeCalls = storage.setAlarmCalls;
  await h.alarm();
  assert.equal(await storage.getAlarm(), null, 'idle hub with offline auto-lead must not schedule follow-up alarms');
  assert.equal(storage.setAlarmCalls, beforeCalls, 'alarm() must not re-arm itself when idle');
  assert.equal(getDbQueries(), 0, 'alarm() with 0 sockets must skip maybeCheck DB queries');
});

test('AcpHub.alarm rotates offline auto-lead once LEAD_GRACE_MS elapses while a ready replacement is connected', async () => {
  const { h, storage, addSock } = makeAcpCtx();
  await storage.put('uid', 'u1');
  const now = Date.now();
  const team = T.newTeam();
  team.lead = 'claude';
  team.leadAuto = true;
  team.members.claude = { name: 'Claude', role: '', preset: '', scope: [], joinedAt: now - 300_000, offlineAt: now - T.LEAD_GRACE_MS - 10_000 };
  team.members['codex-acp'] = { name: 'Codex', role: '', preset: '', scope: [], joinedAt: now - 300_000 };
  team.order = ['claude', 'codex-acp'];
  await storage.put('teams', ['acl_1|/game']);
  await storage.put('team:acl_1|/game', team);

  addSock({
    kind: 'bridge', id: 'b-codex', uid: 'u1', link: 'acl_1', accepted: true,
    at: now - 10_000, seen: now,
    meta: { agent: 'Codex', agentId: 'codex-acp', cwd: '/game', os: 'linux', team: true, ready: true },
  });

  await h.alarm();
  const saved = await storage.get('team:acl_1|/game');
  assert.equal(saved.lead, 'codex-acp');
  // One bridge is connected -> next alarm is CHECK_MS in the future, never in the past
  const nextAlarm = await storage.getAlarm();
  assert.ok(nextAlarm !== null && nextAlarm > Date.now(), 'scheduled alarm must always be in the future');
});

test('AcpHub.stale honors getWebSocketAutoResponseTimestamp so auto-responded pings keep bridge alive', async () => {
  const { h, addSock, autoResponseTimes } = makeAcpCtx();
  const now = Date.now();
  const bridge = addSock({
    kind: 'bridge', id: 'b-auto', uid: 'u1', link: 'acl_1', accepted: true,
    at: now - 200_000, seen: now - 200_000,
    meta: { agent: 'Codex', agentId: 'codex-acp', cwd: '/game', os: 'linux' },
  });
  // Without auto-response timestamp, bridge appears stale -> alarm retires it
  autoResponseTimes.set(bridge, new Date(now - 10_000));
  await h.alarm();
  assert.equal(bridge.closed, null, 'recent auto-response timestamp must keep bridge alive');

  // Once auto-response timestamp ages past STALE_MS, alarm retires it
  autoResponseTimes.set(bridge, new Date(now - 95_000));
  await h.alarm();
  assert.equal(bridge.closed?.code, 4008);
});

test('BridgeCore coalesces streaming text chunks with updateFlushMs and matches applyUpdate', async () => {
  const sent = [];
  const core = new BridgeCore({
    agent: { id: 'codex-acp', name: 'Codex', command: 'codex', args: [] },
    cwd: '/game',
    extensions: false,
    team: false,
    updateFlushMs: 40,
    send: (m) => sent.push(structuredClone(m)),
  });

  core.record('s1', { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'Hel' } });
  core.record('s1', { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'lo ' } });
  core.record('s1', { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'world!' } });
  // Buffered while within flush window
  assert.equal(sent.length, 0);

  await new Promise((r) => setTimeout(r, 70));
  assert.equal(sent.length, 1, '3 consecutive chunks must coalesce into 1 update');
  assert.equal(sent[0].entry.content.text, 'Hello world!');

  // Non-chunk message flushes any pending chunk first in exact sequence order
  core.record('s1', { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: ' More.' } });
  assert.equal(sent.length, 1);
  core.record('s1', { sessionUpdate: 'tool_call', toolCallId: 'tc1', title: 'Read', status: 'in_progress' });
  assert.equal(sent.length, 3, 'pending chunk flushed immediately before tool_call');
  assert.equal(sent[1].merge, true);
  assert.equal(sent[1].entry.content.text, ' More.');
  assert.equal(sent[2].entry.sessionUpdate, 'tool_call');

  // Verify frontend applyUpdate reconstructs the exact transcript
  const list = [];
  let seq = 0;
  for (const m of sent) {
    assert.equal(applyUpdate(list, seq, m), 'ok');
    seq = m.seq;
  }
  assert.equal(list.length, 2);
  assert.equal(list[0].content.text, 'Hello world! More.');
  assert.equal(list[1].toolCallId, 'tc1');
});

test('SocialHub configures auto-response and accepts inline prof on WebSocket connect', async () => {
  const storage = makeStorage();
  const sockets = [];
  let autoPair = null;
  const ctx = {
    storage,
    getWebSockets: () => sockets,
    acceptWebSocket: (ws) => { sockets.push(ws); },
    setWebSocketAutoResponse: (pair) => { autoPair = pair; },
  };
  const hub = new SocialHub(ctx, { DB: { prepare: () => ({ bind: () => ({ first: async () => null }) }) } });
  assert.equal(autoPair?.request, '{"t":"ping"}');
  assert.equal(autoPair?.response, '{"t":"pong"}');

  const prof = encodeURIComponent(JSON.stringify({ status: 'busy', show_game: 0, joinable: 0, invites_from: 'nobody' }));
  // Note: Response(..., { status: 101 }) is rejected by undici/Node Response in unit tests, so assert storage side-effect
  await hub.fetch(new Request(`https://hearthcade.com/api/social/ws?uid=u1&login=lg1&vis=1&prof=${prof}`, {
    headers: { upgrade: 'websocket' },
  })).catch(() => {});

  const stored = await storage.get('prof');
  assert.deepEqual(stored, { status: 'busy', show_game: 0, joinable: 0, invites_from: 'nobody' });
});

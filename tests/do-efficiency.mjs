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

test('AcpHub: compact WS attachment stays <512B with 30 local plugins and reassembles chunked WS frames', async () => {
  const { h, addSock } = makeAcpCtx();
  const b = addSock({ kind: 'bridge', id: 'b1', uid: 'u1', link: 'L1', at: Date.now(), seen: Date.now(), meta: { agent: 'Claude', agentId: 'claude-acp', cwd: '/g', host: 'mac', os: 'linux', team: true, ready: true } });
  const plugins = Array.from({ length: 30 }, (_, i) => ({
    manifest: { kind: 'hearthcade-plugin', v: 1, id: `big-plg-${i}`, name: `Plugin ${i}`, version: '1.0.0', contributes: { commands: [{ id: 'c', prompt: 'hello' }] } },
    confirmed: ['commands c'],
  }));
  await h.webSocketMessage(b, JSON.stringify({ type: 'plugins_local', plugins }));
  const rawAtt = b.deserializeAttachment();
  assert.ok(Buffer.byteLength(JSON.stringify(rawAtt), 'utf8') < 512, 'attachment must remain <512B');
  assert.equal(rawAtt.meta, undefined, 'meta is stored out-of-band in AcpStore, not attachment');

  // Chunked WS RPC reassembly on AcpHub
  const view = addSock({ kind: 'view', id: 'v1', uid: 'u1', at: Date.now() });
  const bigPrompt = 'p'.repeat(600_000);
  const full = JSON.stringify({
    type: 'plugin', op: 'check', rid: 'chk-chunk',
    manifest: { kind: 'hearthcade-plugin', v: 1, id: 'chunked-ok', name: 'Chunked', version: '1.0.0', contributes: { commands: [{ id: 'c', prompt: 'ok' }] } },
    extraPad: bigPrompt,
  });
  const half = Math.floor(full.length / 2);
  const cid = 'c-hub-1';
  await h.webSocketMessage(view, JSON.stringify({ type: 'chunk_start', chunkId: cid, totalChunks: 2, totalBytes: Buffer.byteLength(full, 'utf8') }));
  await h.webSocketMessage(view, JSON.stringify({ type: 'chunk_part', chunkId: cid, index: 0, data: full.slice(0, half) }));
  await h.webSocketMessage(view, JSON.stringify({ type: 'chunk_part', chunkId: cid, index: 1, data: full.slice(half) }));
  await h.webSocketMessage(view, JSON.stringify({ type: 'chunk_end', chunkId: cid }));
  const reply = view.sent.find((x) => x.type === 'plugin_reply' && x.rid === 'chk-chunk');
  assert.equal(reply?.ok, true, 'reassembled chunked WS message must reach plugin handler');
});

test('AcpHub (Gate 2): accepts 24 MiB (<32 MiB) bridge frames from splitWsPayload', async () => {
  const { h, addSock } = makeAcpCtx();
  const { splitWsPayload } = await import('../acp-bridge/ws-chunk.mjs');

  const b = addSock({ kind: 'bridge', id: 'b1', uid: 'u1', link: 'L1', accepted: true, at: Date.now(), seen: Date.now() });
  const rawViewFrames = [];
  const v = addSock({ kind: 'view', id: 'v1', uid: 'u1', at: Date.now() });
  v.send = (d) => { rawViewFrames.push(d); };

  const big24 = JSON.stringify({ type: 'rpc_result', id: '24m', result: { text: 'a'.repeat(24 * 1024 * 1024) } });
  const packed24 = splitWsPayload(big24);
  for (const frame of packed24.frames) await h.webSocketMessage(b, frame);
  assert.equal(b.sent.find((x) => x.type === 'error'), undefined, '24 MiB bridge message must not fail with Invalid chunk metadata');
  assert.ok(rawViewFrames.length > 0, '24 MiB bridge message must be forwarded to views');
});

test('AcpHub (Gate 2): outbound splitFrames keeps every serialized chunk_part frame <=512 KiB', async () => {
  const { h, addSock } = makeAcpCtx();
  const { MAX_CHUNK_BYTES } = await import('../src/acp.ts');

  const b = addSock({ kind: 'bridge', id: 'b1', uid: 'u1', link: 'L1', accepted: true, at: Date.now(), seen: Date.now() });
  const rawViewFrames = [];
  const v = addSock({ kind: 'view', id: 'v1', uid: 'u1', at: Date.now() });
  v.send = (d) => { rawViewFrames.push(d); };

  const escaped = JSON.stringify({ type: 'rpc_result', id: 'esc', result: { text: '"'.repeat(600_000) } });
  await h.webSocketMessage(b, escaped);
  const maxFrameBytes = Math.max(...rawViewFrames.map((f) => Buffer.byteLength(f, 'utf8')));
  assert.ok(maxFrameBytes <= MAX_CHUNK_BYTES, `outbound WS frame ${maxFrameBytes} bytes exceeds ${MAX_CHUNK_BYTES} byte limit`);
});

test('AcpHub (Gate 2): enforces MAX_VIEW_MSG (16 MiB) by UTF-8 bytes rather than UTF-16 length', async () => {
  const { h, addSock } = makeAcpCtx();
  const v2 = addSock({ kind: 'view', id: 'v2', uid: 'u1', at: Date.now() });
  const bigCjk = JSON.stringify({
    type: 'plugin', op: 'check', rid: 'cjk-over',
    manifest: { kind: 'hearthcade-plugin', v: 1, id: 'p', name: 'P', version: '1.0.0', contributes: { commands: [{ id: 'c', prompt: 'ok' }] } },
    pad: '游'.repeat(10_000_000),
  });
  await h.webSocketMessage(v2, bigCjk);
  assert.equal(v2.sent.find((x) => x.type === 'plugin_reply' && x.rid === 'cjk-over'), undefined, 'view payload >16 MiB UTF-8 must be rejected');
  assert.ok(v2.sent.some((x) => x.type === 'error'), 'oversize UTF-8 view payload must return error');
});

test('Workbench store (Gate 2): sendRaw measures UTF-8 bytes rather than UTF-16 length', async () => {
  const { readFileSync } = await import('node:fs');
  const storeSrc = readFileSync(new URL('../web/src/workbench/store.ts', import.meta.url), 'utf8');
  const sendRawMatch = storeSrc.match(/function sendRaw\(msg: string\)[\s\S]*?\n\}/);
  assert.ok(sendRawMatch && !/const totalBytes = msg\.length\b/.test(sendRawMatch[0]), 'store.ts sendRaw must compute UTF-8 byte length, not UTF-16 msg.length');
});

// Regression checks for prompt delivery acknowledgment and stale/offline failure handling
// (src/acp.ts AcpHub forwarding, web/src/workbench/store.ts sendPrompt + ping watchdog,
// web/src/pages/Workbench.tsx Composer + Conversation, web/src/workbench/team.tsx SteppingIn).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);
globalThis.Cloudflare ??= { compatibilityFlags: { global_fetch_strictly_public: true } };
const { AcpHub } = await import('../src/acp.ts');

function makeHub() {
  const data = new Map();
  const st = {
    async get(k) { return data.has(k) ? structuredClone(data.get(k)) : undefined; },
    async put(k, v) { data.set(k, structuredClone(v)); },
    async delete(k) { return data.delete(k); },
    async getAlarm() { return data.get('\0alarm') ?? null; },
    async setAlarm(t) { data.set('\0alarm', t); },
    async deleteAlarm() { data.delete('\0alarm'); },
    async deleteAll() { data.clear(); },
  };
  const sockets = [];
  const ctx = {
    storage: st,
    getWebSockets: () => sockets.filter((w) => !w.closed),
    acceptWebSocket: (w) => sockets.push(w),
    waitUntil: () => {},
  };
  const DB = { prepare: () => ({ bind: () => ({ first: async () => null, run: async () => {}, all: async () => ({ results: [] }) }) }) };
  const h = new AcpHub(ctx, { DB, OAUTH_KV: { list: async () => ({ keys: [], list_complete: true }), delete: async () => {} } });
  const socket = (tag, opts = {}) => {
    const w = {
      sent: [], closed: null, att: structuredClone(tag),
      get readyState() { return opts.readyState ?? (this.closed ? WebSocket.CLOSED : WebSocket.OPEN); },
      serializeAttachment(a) { this.att = structuredClone(a); },
      deserializeAttachment() { return this.att; },
      send(d) {
        if (opts.throwSend) throw new Error('broken pipe');
        this.sent.push(JSON.parse(d));
      },
      close(code, reason) { this.closed ??= { code, reason }; },
    };
    sockets.push(w);
    return w;
  };
  return { h, socket };
}

test('AcpHub fails fast with rpc_result and retires stale or dead bridge sockets instead of dropping prompts', async () => {
  const { h, socket } = makeHub();
  const now = Date.now();
  const staleBridge = socket({
    kind: 'bridge', id: 'b-stale', uid: 'u1', link: 'L1', accepted: true,
    at: now - 200_000, seen: now - 100_000, meta: { cwd: '/g', os: 'linux' },
  });
  const brokenBridge = socket({
    kind: 'bridge', id: 'b-broken', uid: 'u1', link: 'L1', accepted: true,
    at: now, seen: now, meta: { cwd: '/g2', os: 'linux' },
  }, { throwSend: true });
  const healthyBridge = socket({
    kind: 'bridge', id: 'b-ok', uid: 'u1', link: 'L1', accepted: true,
    at: now, seen: now, meta: { cwd: '/g3', os: 'linux' },
  });
  const view = socket({ kind: 'view', id: 'v1', uid: 'u1', at: now });

  // 1. Stale bridge (> 90s without ping)
  await h.webSocketMessage(view, JSON.stringify({
    type: 'rpc', b: 'b-stale', id: 'q1', method: 'session/prompt',
    params: { sessionId: 's1', prompt: [{ type: 'text', text: 'hi' }] },
  }));
  assert.equal(staleBridge.sent.length, 0, 'nothing forwarded to stale bridge');
  assert.equal(staleBridge.closed?.code, 4008, 'stale bridge retired');
  const r1 = view.sent.find((m) => m.type === 'rpc_result' && m.id === 'q1');
  assert.ok(r1 && r1.b === 'b-stale' && r1.error?.code === -32000, 'view gets immediate error for stale bridge');

  // 2. Socket whose send() throws
  await h.webSocketMessage(view, JSON.stringify({
    type: 'rpc', b: 'b-broken', id: 'q2', method: 'session/prompt',
    params: { sessionId: 's1', prompt: [{ type: 'text', text: 'hi' }] },
  }));
  assert.equal(brokenBridge.closed?.code, 4008, 'broken bridge retired');
  const r2 = view.sent.find((m) => m.type === 'rpc_result' && m.id === 'q2');
  assert.ok(r2 && r2.b === 'b-broken' && r2.error?.code === -32000, 'view gets immediate error when send fails');

  // 3. Healthy bridge forwards normally
  await h.webSocketMessage(view, JSON.stringify({
    type: 'rpc', b: 'b-ok', id: 'q3', method: 'session/prompt',
    params: { sessionId: 's1', prompt: [{ type: 'text', text: 'hi' }] },
  }));
  assert.equal(healthyBridge.closed, null);
  assert.equal(healthyBridge.sent.length, 1);
  assert.equal(healthyBridge.sent[0].method, 'session/prompt');
  assert.equal(healthyBridge.sent[0].from, 'v1');
  assert.equal(view.sent.some((m) => m.type === 'rpc_result' && m.id === 'q3'), false);
});

test('frontend waits for terminal confirmation before clearing input and fails dead sockets cleanly', () => {
  const store = readFileSync(new URL('../web/src/workbench/store.ts', import.meta.url), 'utf8');
  const page = readFileSync(new URL('../web/src/pages/Workbench.tsx', import.meta.url), 'utf8');
  const team = readFileSync(new URL('../web/src/workbench/team.tsx', import.meta.url), 'utf8');

  assert.match(store, /export const PROMPT_ACK_MS = 12_000;/);
  assert.match(store, /export function sendPrompt\(/);
  assert.match(store, /const NEW_SESSION_TIMEOUT_MS = 25_000;/);
  assert.match(store, /pongTimer = window\.setTimeout\(/);
  assert.match(store, /confirmPromptAck\(id, m\.session\.sessionId\)/);
  assert.match(store, /m\.entry\?\.sessionUpdate === 'user_message_chunk'.*confirmPromptAck\(id, m\.sessionId\)/);

  assert.match(page, /const sendHold = offline \?/);
  assert.match(page, /sendPrompt\(b\.info\.id, id,/);
  assert.match(page, /await accepted;/);
  // Composer keeps text/imgs/docs until `await onSend(blocks)` resolves true
  const submitStart = page.indexOf('const submit = async () => {');
  const submitEnd = page.indexOf('const key = (e: KeyboardEvent', submitStart);
  const submitBlock = page.slice(submitStart, submitEnd);
  assert.ok(submitBlock.includes('const ok = await onSend(blocks);'));
  assert.ok(submitBlock.indexOf('if (ok && mountedRef.current)') > submitBlock.indexOf('await onSend(blocks)'));

  assert.match(team, /if \(await onSend\(v\)\) setText\(''\);/);
});

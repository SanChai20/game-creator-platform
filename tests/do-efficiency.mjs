// Regression tests for Durable Objects efficiency fixes: SocialHub single-request profile propagation & auto-response setup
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

const { SocialHub } = await import('../src/social.ts');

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

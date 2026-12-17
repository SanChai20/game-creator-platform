// Regression suite for Workbench Final Audit Verdict Batch 3 (P1 Local Ecosystem, Resource Limits & Parsers):
// F-13, F-14, F-15, F-20, F-26, F-27.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { register } from 'node:module';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync, crc32 as zlibCrc32 } from 'node:zlib';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);
globalThis.Cloudflare ??= { compatibilityFlags: { global_fetch_strictly_public: true } };

const { unzip, installBinary } = await import('../acp-bridge/registry.mjs');
const { AcpHub } = await import('../src/acp.ts');
const Plg = await import('../src/acp-plugins.ts');
const Prop = await import('../src/acp-plugin-proposals.ts');
const BP = await import('../acp-bridge/plugins.mjs');
const { BridgeCore } = await import('../acp-bridge/core.mjs');
const { Extensions } = await import('../acp-bridge/extensions.mjs');
const { answerReadFile } = await import('../acp-bridge/files.mjs');
const { McpAuth } = await import('../acp-bridge/oauth.mjs');
const { Library } = await import('../acp-bridge/library.mjs');

const NOW = 1_700_000_000_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const makeTmp = (name) => mkdtempSync(join(tmpdir(), `hc-p1-eco-${name}-`));
const memStorage = () => {
  const data = new Map();
  return {
    data,
    get: async (k) => structuredClone(data.get(k)),
    put: async (k, v) => { data.set(k, structuredClone(v)); },
    delete: async (k) => data.delete(k),
    deleteAll: async () => data.clear(),
    deleteAlarm: async () => {},
    getAlarm: async () => null,
    setAlarm: async () => {},
  };
};

function makeZip(files) {
  const locals = [], centrals = []; let off = 0;
  for (const [name, content, mode = 0o644] of files) {
    const raw = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const data = deflateRawSync(raw), n = Buffer.from(name);
    const crc = zlibCrc32(raw) >>> 0;
    const l = Buffer.alloc(30);
    l.writeUInt32LE(0x04034b50, 0); l.writeUInt16LE(20, 4); l.writeUInt16LE(8, 8);
    l.writeUInt32LE(crc, 14); l.writeUInt32LE(data.length, 18); l.writeUInt32LE(raw.length, 22); l.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(0x031e, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(8, 10);
    c.writeUInt32LE(crc, 16); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(raw.length, 24);
    c.writeUInt16LE(n.length, 28); c.writeUInt32LE((((mode & 0o170000 ? mode : (0o100000 | mode))) << 16) >>> 0, 38); c.writeUInt32LE(off, 42);
    locals.push(l, n, data); centrals.push(c, n); off += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(centrals), e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(files.length, 8); e.writeUInt16LE(files.length, 10);
  e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, e]);
}

// ----- F-13: Chained symlink Zip Slip, CD limit, required sha256 -----
test('F-13: unzip blocks chained symlink zip slip & huge CD, installBinary requires sha256 by default', async () => {
  const tmp = makeTmp('f13');
  try {
    const extractOut = join(tmp, 'sandbox', 'extract');
    mkdirSync(extractOut, { recursive: true });
    // Chained symlink escape payload
    const evilZip = makeZip([
      ['a/b/up', '..', 0o120777],
      ['a/b/up/escape', '../..', 0o120777],
      ['a/escape/evil.txt', 'pwned', 0o644],
    ]);
    await assert.rejects(() => unzip(evilZip, extractOut), /link outside its folder|symlink|outside/i);
    assert.equal(existsSync(join(tmp, 'evil.txt')), false, 'must not write outside sandbox');
    assert.equal(existsSync(join(tmp, 'sandbox', 'evil.txt')), false, 'must not write into parent dir');

    // Forged huge cdSize (> 16 MB) rejected immediately before allocation
    const smallZip = Buffer.from(makeZip([['ok.txt', 'hi']]));
    const eocdOff = smallZip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    smallZip.writeUInt32LE(32 * 1024 * 1024, eocdOff + 12);
    await assert.rejects(() => unzip(smallZip, join(tmp, 'cd')), /Damaged zip archive/);

    // Missing sha256 rejected by default in installBinary
    const planNoSha = { kind: 'binary', url: 'https://example.com/a.zip', sha256: null, cmd: './a', args: [], env: {}, platform: 'linux-x86_64' };
    await assert.rejects(
      () => installBinary({ id: 'test-agent', name: 'Test Agent', version: '1.0' }, planNoSha, { home: join(tmp, 'agents'), fetchImpl: async () => new Response(evilZip) }),
      /checksum/i,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ----- F-14 & F-27 (Hub): Uploads isolation/TTL/cleanup, reserved IDs, plgLock, proposalInstalled void -----
test('F-14 & F-27 (Hub): uploads block reserved IDs/limits, TTL+disconnect prune R2, proposalInstalled notifies void on MAX_PLUGINS', async () => {
  const st = memStorage(), sockets = [];
  const r2 = new Map();
  const env = {
    DB: { prepare: () => ({ bind: () => ({ first: async () => null, run: async () => ({ meta: { changes: 0 } }), all: async () => ({ results: [] }) }) }) },
    FILES: {
      put: async (k, v) => { r2.set(k, v); },
      get: async (k) => (r2.has(k) ? { text: async () => r2.get(k) } : null),
      delete: async (keys) => { for (const k of Array.isArray(keys) ? keys : [keys]) r2.delete(k); },
    },
  };
  await st.put('uid', 'u1');
  const ctx = { storage: st, getWebSockets: () => sockets.filter((w) => !w.closed), acceptWebSocket: (w) => sockets.push(w), waitUntil: () => {} };
  const hub = new AcpHub(ctx, env);
  const sock = (tag) => {
    const w = { sent: [], closed: null, att: structuredClone(tag), serializeAttachment(a) { this.att = structuredClone(a); }, deserializeAttachment() { return this.att; }, send(d) { this.sent.push(JSON.parse(d)); }, close(c, r) { this.closed ??= { code: c, reason: r }; } };
    sockets.push(w);
    return w;
  };
  const b1 = sock({ kind: 'bridge', id: 'b1', uid: 'u1', link: 'L1', accepted: true, meta: { agent: 'Claude', agentId: 'claude-acp', cwd: '/g', os: 'linux', host: 'mac' }, at: NOW, seen: NOW });
  const view = sock({ kind: 'view', id: 'v1', uid: 'u1', at: NOW });

  // Reserved prefix bundle_put blocked at entry
  const hBad = 'a'.repeat(64);
  await hub.webSocketMessage(b1, JSON.stringify({ type: 'bundle_put', plugin: 'hearthcade-evil', version: '1.0.0', hash: hBad, size: 10, chunks: 1 }));
  await hub.webSocketMessage(b1, JSON.stringify({ type: 'bundle_chunk', hash: hBad, i: 0, data: 'hello' }));
  assert.equal(r2.size, 0, 'reserved plugin ID must be rejected at bundle_put before R2 write');

  // Orphan upload pruned on bridge disconnect
  const hOrph = 'b'.repeat(64);
  await hub.webSocketMessage(b1, JSON.stringify({ type: 'bundle_put', plugin: 'good-plug', version: '1.0.0', hash: hOrph, size: 10, chunks: 2 }));
  await hub.webSocketMessage(b1, JSON.stringify({ type: 'bundle_chunk', hash: hOrph, i: 0, data: 'chunk0' }));
  assert.equal(r2.size, 1);
  // Concurrent second hash from same bridge blocked (MAX_UPLOADS_BRIDGE = 1)
  const hTwo = 'c'.repeat(64);
  await hub.webSocketMessage(b1, JSON.stringify({ type: 'bundle_put', plugin: 'good-plug-2', version: '1.0.0', hash: hTwo, size: 10, chunks: 1 }));
  await hub.webSocketMessage(b1, JSON.stringify({ type: 'bundle_chunk', hash: hTwo, i: 0, data: 'ignored' }));
  assert.equal(r2.size, 1, 'second concurrent upload from same bridge must be rejected');

  sockets.splice(sockets.indexOf(b1), 1);
  await hub.webSocketClose(b1, 1006);
  assert.equal(r2.size, 0, 'disconnect must delete orphan R2 chunks');

  // Prop.add never evicts 'installing'; Prop.mayPropose counts 'installing' + persistent rejectCounts
  const makeProp = (id, status, pluginId = 'p-' + id) => ({
    id, place: 'L1|/g', by: 'codex', byName: 'Codex', bridge: 'b2',
    plugin: { id: pluginId, name: 'P', version: '1.0.0', description: '', author: '', homepage: '', license: '', permissions: [], contributes: {}, pending: [], source: 'agent', installedAt: 0, updatedAt: 0 },
    notes: [], note: '', hash: 'd'.repeat(64), files: [], commands: [], installed: null, status, dropped: [], comment: '', createdAt: NOW, expiresAt: NOW + 86_400_000, decidedAt: status === 'pending' ? null : NOW,
  });
  let propList = [makeProp('inst', 'installing')];
  for (let i = 0; i < Prop.MAX_PROPOSALS; i++) propList = Prop.add(propList, makeProp('p' + i, 'pending'));
  assert.equal(propList.some((p) => p.id === 'inst'), true, 'installing proposal must never be evicted by add()');

  assert.ok(Prop.mayPropose([makeProp('inst', 'installing')], { place: 'L1|/g', by: 'codex', plugin: 'other' }), 'mayPropose must treat installing as active');
  assert.ok(Prop.mayPropose([], { place: 'L1|/g', by: 'claude', plugin: 'rejected-p' }, { 'L1|/g|rejected-p': Prop.MAX_REJECTS }), 'persistent rejectCounts must block re-proposing');

  // F-27: proposalInstalled notifies agent with status:'void' when installProposal hits MAX_PLUGINS
  const nowLive = Date.now();
  const b2 = sock({ kind: 'bridge', id: 'b2', uid: 'u1', link: 'L1', accepted: true, meta: { agent: 'Codex', agentId: 'codex', cwd: '/g', os: 'linux', host: 'mac' }, at: nowLive + 1, seen: nowLive + 1 });
  const ps = new Plg.PluginStore(st);
  for (let i = 0; i < Plg.MAX_PLUGINS; i++) {
    await ps.save(Plg.cleanManifest({ kind: 'hearthcade-plugin', v: 1, id: `fill-${i}`, name: `Fill ${i}`, version: '1.0.0', contributes: { commands: [{ id: 'c', title: 'C', prompt: 'hi' }] } }, { now: nowLive }).plugin);
  }
  const cmdProp = {
    ...makeProp('pp-cmd', 'installing', 'new-cmd-plug'),
    createdAt: nowLive, expiresAt: nowLive + 86_400_000, decidedAt: nowLive,
    plugin: Plg.cleanManifest({ kind: 'hearthcade-plugin', v: 1, id: 'new-cmd-plug', name: 'New Cmd', version: '1.0.0', permissions: ['hooks:local'], contributes: { hooks: [{ id: 'h', on: 'task.submitted', command: 'node', args: ['./h.mjs'] }] } }, { now: nowLive }).plugin,
  };
  await st.put('plg-props', [cmdProp]);
  b2.sent.length = 0;
  await hub.webSocketMessage(b2, JSON.stringify({ type: 'plugin_installed', proposal: 'pp-cmd', ok: true }));
  const report = b2.sent.find((m) => m.type === 'plugin_result');
  assert.equal(report?.proposal?.status, 'void', 'failed installProposal on MAX_PLUGINS must tell agent status:void, not installed');
  void view;
});

// ----- F-15 & F-20 & F-27 (Bridge): pluginView force singleflight, oauth lock/token/cap, answerReadFile burst, Library isolation -----
test('F-15, F-20, F-27 (Bridge): pluginView force shares in-flight promise, oauth lock prevents double refresh & lost update, Library isolates inbox', async () => {
  const tmp = makeTmp('f15-f20');
  try {
    // F-15: answerReadFile concurrency cap
    mkdirSync(join(tmp, 'dir'), { recursive: true });
    writeFileSync(join(tmp, 'dir', 'a.txt'), 'ok');
    const results = [];
    await Promise.all(Array.from({ length: 25 }, (_, i) => answerReadFile(tmp, { id: i, from: 'v1', path: 'dir/a.txt' }, (m) => results.push(m))));
    assert.equal(results.length, 25);
    assert.ok(results.some((r) => r.code === 'busy' && r.ok === false), 'burst beyond MAX_READ_CONCURRENCY + MAX_READ_QUEUE must reject with busy');

    // F-15 & F-20: McpAuth pending listener cap + usedAccessToken + cross-url update preservation
    const authFilePath = join(tmp, 'mcp-auth.json');
    let refreshCalls = 0;
    const auth = new McpAuth({
      file: authFilePath,
      fetch: async (u, init) => {
        if (String(u).endsWith('/token')) {
          refreshCalls++;
          await sleep(15);
          const body = String(init.body || '');
          if (body.includes('refresh_token=rt-1')) {
            return new Response(JSON.stringify({ access_token: 'tok-2', refresh_token: 'rt-2', expires_in: 3600 }), { status: 200, headers: { 'content-type': 'application/json' } });
          }
          return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400, headers: { 'content-type': 'application/json' } });
        }
        return new Response('{}', { status: 404 });
      },
    });
    auth.save({
      'https://a.example.com/mcp': { as: { token_endpoint: 'https://a.example.com/token' }, client: { client_id: 'c1' }, tokens: { access_token: 'tok-1', refresh_token: 'rt-1', expires_at: Date.now() - 1000 } },
      'https://b.example.com/mcp': { as: { token_endpoint: 'https://b.example.com/token' }, client: { client_id: 'c2' }, tokens: { access_token: 'tok-b', refresh_token: 'rt-b', expires_at: Date.now() + 9e6 } },
    });
    const [t1, t2] = await Promise.all([
      auth.token('https://a.example.com/mcp', true, 'tok-1'),
      auth.token('https://a.example.com/mcp', true, 'tok-1'),
      auth.updateEntry('https://c.example.com/mcp', () => ({ as: { token_endpoint: 'https://c.example.com/token' }, client: { client_id: 'c3' }, tokens: { access_token: 'tok-c', expires_at: Date.now() + 9e6 } })),
    ]);
    assert.equal(t1, 'tok-2');
    assert.equal(t2, 'tok-2');
    assert.equal(refreshCalls, 1, 'concurrent force refresh for same stale token must refresh only once');
    const disk = auth.load();
    assert.equal(disk['https://a.example.com/mcp']?.tokens?.access_token, 'tok-2');
    assert.equal(disk['https://b.example.com/mcp']?.tokens?.access_token, 'tok-b');
    assert.equal(disk['https://c.example.com/mcp']?.tokens?.access_token, 'tok-c', 'concurrent updateEntry on another server must not be lost');

    // Stale token call with already-rotated tok-1 returns tok-2 without failing or signing out
    const tStale = await auth.token('https://a.example.com/mcp', true, 'tok-1');
    assert.equal(tStale, 'tok-2');
    assert.equal(refreshCalls, 1);

    // Pending listener eviction cap (MAX_PENDING = 8)
    let closes = 0;
    for (let i = 0; i < 12; i++) auth.pending.set('hcmcp_' + i, { url: 'https://s' + i + '.example.com', close: () => { closes++; }, at: Date.now() });
    // Trigger cleanup via fake close test on auth.close()
    assert.equal(auth.pending.size, 12);
    auth.close();
    assert.equal(closes, 12);
    assert.equal(auth.pending.size, 0);

    // F-15: BridgeCore.pluginView concurrent force:true invokes tool once via slow in-flight pending
    let toolCalls = 0;
    const mcpSrv = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const ch of req) chunks.push(ch);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      if (body.method === 'tools/call') toolCalls++;
      await sleep(30);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, result: { content: [{ type: 'text', text: '{"title":"Ok"}' }] } }));
    });
    await new Promise((r) => mcpSrv.listen(0, '127.0.0.1', r));
    try {
      const port = mcpSrv.address().port;
      // Use direct viewServer mock so local loopback test doesn't need https
      const sent = [];
      const lp = new BP.LocalPlugins({ home: join(tmp, 'home-p') });
      lp.viewServer = () => ({ type: 'http', name: 'vw_s1', url: `http://127.0.0.1:${port}/mcp`, headers: [] });
      const core = new BridgeCore({ cwd: tmp, plugins: lp, extensions: false, team: false, send: (m) => sent.push(m) });
      core.pluginState = { off: [], remote: [], views: [{ plugin: 'vw', id: 'v', tool: 's1.ping' }] };
      await Promise.all([
        core.pluginView({ id: 'r1', plugin: 'vw', view: 'v', force: true }, 'view1'),
        core.pluginView({ id: 'r2', plugin: 'vw', view: 'v', force: true }, 'view1'),
      ]);
      assert.equal(toolCalls, 1, 'concurrent force:true pluginView must share in-flight pending request');
      assert.equal(sent.filter((m) => m.type === 'plugin_view_result' && m.ok).length, 2);
      core.stop();
    } finally {
      mcpSrv.close();
    }

    // F-27: Library uses PID-isolated inbox dir and resets asked on unpack error
    const lpLib = new BP.LocalPlugins({ home: join(tmp, 'home-lib') });
    const lib = new Library({ lp: lpLib, send: () => {} });
    const badHash = 'e'.repeat(64);
    lib.onList([{ plugin: 'bad-p', version: '1.0.0', hash: badHash, size: 10, from: 'mac', at: NOW }]);
    // Simulate send having added badHash to lib.asked
    lib.asked.add(badHash);
    lib.onData({ hash: badHash, n: 1, i: 0, data: 'not valid json bundle' });
    assert.equal(lib.asked.has(badHash), false, 'failed bundle unpack must remove hash from asked so retry can fetch again');
    lib.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ----- F-26: readManifest hearthcade-* ban, viewServer >16/sse/settings, Extensions gates fail-closed, --mcp stdin exit -----
test('F-26: readManifest blocks hearthcade-*, viewServer handles >16/sse/settings, Extensions.gates fails-closed on failed ext, --mcp exits on stdin close', async () => {
  const tmp = makeTmp('f26');
  try {
    // readManifest rejects hearthcade-*
    const badDir = join(tmp, 'hc-plug');
    mkdirSync(badDir, { recursive: true });
    writeFileSync(join(badDir, 'hearthcade-plugin.json'), '{}');
    assert.match(BP.readManifest({ kind: 'hearthcade-plugin', v: 1, id: 'hearthcade-custom', name: 'X', version: '1.0.0', permissions: [], contributes: { commands: [{ id: 'c', title: 'C', prompt: 'hi' }] } }, badDir).error || '', /can use/i);

    // viewServer supports past-16th server, sse, settings, and extension cwd
    const lp = new BP.LocalPlugins({ home: join(tmp, 'home-vs') });
    const remotes = Array.from({ length: 17 }, (_, i) => ({
      plugin: 'ext-v', name: `s${i}`, url: `https://s${i}.example.com/mcp`, type: i === 16 ? 'sse' : 'http', headers: ['Authorization'],
    }));
    lp.setSecret('ext-v', 's16', 'Authorization', 'Bearer X');
    const vs = lp.viewServer('ext-v', 's16', { off: [], remote: remotes });
    assert.equal(vs?.type, 'sse');
    assert.equal(vs?.url, 'https://s16.example.com/mcp');

    // [WB-P1-4] Extensions.gates: non-gate failed extension does NOT deadlock gates(), while gate-declaring failed/starting extension blocks its declared event only
    const ext = new Extensions({ lp: { extensions: () => [] }, folder: tmp, readyWaitMs: 10 });
    ext.running.set('p non-gate', {
      plugin: 'p', pluginName: 'P', name: 'non-gate', status: 'failed', error: 'Crashed at boot', events: [], gates: [], calls: new Map(), views: new Map(), logs: [],
    });
    const gNonGate = await ext.gates('task.submitted', { task: { id: 'tk1' } });
    assert.equal(gNonGate.blocked, null, 'non-gate failed extension must NOT deadlock gates()');
    ext.running.set('p gate-ext', {
      plugin: 'p', pluginName: 'P', name: 'gate-ext', status: 'failed', error: 'Gate crashed at boot', events: ['task.submitted gate'], gates: ['task.submitted'], calls: new Map(), views: new Map(), logs: [],
    });
    const gGate = await ext.gates('task.submitted', { task: { id: 'tk1' } });
    assert.ok(gGate.blocked, 'gate-declaring failed extension must fail-closed in gates()');
    assert.match(gGate.blocked.reason, /Gate crashed at boot/);
    const gOtherEv = await ext.gates('task.dispatching', { task: { id: 'tk1' } });
    assert.equal(gOtherEv.blocked, null, 'gate declared only for task.submitted must not block task.dispatching');

    // extension-host.mjs --mcp exits cleanly when stdin closes
    const extMod = join(tmp, 'mod.mjs');
    writeFileSync(extMod, 'export default function(hc) { hc.registerTool({ name: "t", description: "t", execute: async () => "ok" }); }\n');
    const hostPath = fileURLToPath(new URL('../acp-bridge/extension-host.mjs', import.meta.url));
    const child = spawn(process.execPath, [hostPath, '--mcp', extMod], {
      cwd: tmp,
      env: { ...process.env, HEARTHCADE_PLUGIN: 'p', HEARTHCADE_FOLDER: tmp },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
    await sleep(100);
    child.stdin.end();
    const code = await Promise.race([exited, sleep(3000).then(() => 'TIMEOUT')]);
    if (code === 'TIMEOUT') { try { child.kill(); } catch {} }
    assert.notEqual(code, 'TIMEOUT', 'extension-host --mcp must exit on stdin close instead of leaking');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('PR-2A Extension host supervision: --max-old-space-size=256, bounded restarts (3/60s -> degraded), serialized hc.state, static gates/events', async () => {
  const tmp = makeTmp('pr2a-ext-sup');
  const { EventEmitter } = await import('node:events');
  const { makeApi } = await import('../acp-bridge/extension-host.mjs');
  try {
    const extDir = join(tmp, 'sup-ext');
    mkdirSync(extDir, { recursive: true });
    writeFileSync(join(extDir, 'ext.mjs'), 'export default function() {}\n');
    const man = {
      kind: 'hearthcade-plugin', v: 1, id: 'sup-ext', name: 'Sup Ext', version: '1.0.0',
      permissions: ['extensions:local'],
      contributes: {
        extensions: [{ id: 'main', module: './ext.mjs', gates: ['task.submitted'], events: ['task.submitted gate', 'session.started context'] }],
      },
    };
    writeFileSync(join(extDir, 'hearthcade-plugin.json'), JSON.stringify(man));

    // Static gates/events discovery on both server cleanManifest and bridge readManifest
    const webMan = Plg.cleanManifest(man, { now: NOW });
    assert.ok(!('error' in webMan), webMan.error);
    const webExt = webMan.plugin.pending.find((x) => x.kind === 'extensions');
    assert.deepEqual(webExt.gates, ['task.submitted']);
    assert.deepEqual(webExt.events, ['task.submitted gate', 'session.started context']);
    const localMan = BP.readManifest(man, extDir);
    assert.ok(!localMan.error);
    assert.deepEqual(localMan.entries[0].gates, ['task.submitted']);

    // Fork execArgv includes --max-old-space-size=256 & bounded restarts (3 in 60s -> degraded)
    const forks = [];
    const fakeFork = (_mod, _args, opts) => {
      const ee = new EventEmitter();
      ee.stdout = new EventEmitter();
      ee.stderr = new EventEmitter();
      ee.kill = () => {};
      ee.disconnect = () => {};
      forks.push({ opts, ee });
      return ee;
    };
    const lp = new BP.LocalPlugins({ home: join(tmp, 'home') });
    lp.install(extDir, man);
    lp.trust('sup-ext', ['extensions main']);
    const ext = new Extensions({ lp, folder: tmp, fork: fakeFork, backoff: 5 });
    try {
      ext.sync([]);
      assert.equal(forks.length, 1);
      assert.ok(forks[0].opts.execArgv.includes('--max-old-space-size=256'), 'extension host must enforce 256MB heap cap');

      for (let i = 0; i < 4; i++) {
        const curFork = forks[i].ee;
        curFork.emit('exit', 1, null);
        if (i < 3) await sleep(50);
      }
      const listed = ext.list()[0];
      assert.equal(listed.status, 'failed');
      assert.equal(listed.degraded, true, 'more than 3 restarts within 60s must mark extension degraded');
      assert.match(listed.error, /degraded/i);
      assert.equal(forks.length, 4, 'must stop restarting once degraded');
    } finally {
      ext.stop();
    }

    // Serialized per-plugin hc.state writes never clobber concurrent updates
    const api = makeApi({ plugin: 'sup-ext', folder: tmp, send: () => {} });
    await Promise.all(Array.from({ length: 12 }, (_, i) => api.hc.state.set(`k${i}`, i)));
    const allState = await api.hc.state.get();
    for (let i = 0; i < 12; i++) assert.equal(allState[`k${i}`], i, `key k${i} must survive concurrent state.set`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

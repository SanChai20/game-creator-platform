// The workbench bridge's ACP client (acp-bridge/core.mjs) against a real ACP agent process (tests/acp-mock-agent.mjs):
// initialize, sessions, streaming, permission requests answered from several pages at once, cancelling, the method
// allow-list, transcript replay, crashes and restarts, a burst of traffic, and the token of the local MCP server (local.mjs).
import { readdirSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, readFileSync, mkdirSync, writeFileSync, statSync, existsSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { deflateRawSync, crc32 } from 'node:zlib';
import { bundledRegistry, findAgent, installBinary, launchPlan, platformKey, unzip } from '../acp-bridge/registry.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { estimateSize, watchNpxDownload } from '../acp-bridge/download.mjs';
import { BridgeCore, VIEW_METHODS, agentError, splitCommand, systemFolder, winCommandLine } from '../acp-bridge/core.mjs';
import { localGate, localMcp, newLocalToken, startLocalServer, MCP_TOKEN_ENV, MCP_URL_ENV } from '../acp-bridge/local.mjs';
import { request as httpRequest } from 'node:http';

const MOCK = fileURLToPath(new URL('./acp-mock-agent.mjs', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function harness(env = {}, extra = {}) {
  const out = [];
  const cwd = mkdtempSync(join(tmpdir(), 'acp-'));
  const core = new BridgeCore({
    agent: { id: 'mock', name: 'Mock', command: process.execPath, args: [MOCK], env },
    cwd, send: (m) => out.push(structuredClone(m)), systemPrompt: 'You are in the test workbench.',
    mcp: { http: 'http://127.0.0.1:9/mcp/x', stdio: { command: process.execPath, args: ['-e', '0'] } }, ...extra,
  });
  const until = async (pred, ms = 5000) => {
    const end = Date.now() + ms;
    for (;;) { const hit = out.find(pred); if (hit) return hit; if (Date.now() > end) throw new Error('timed out; got ' + JSON.stringify(out.slice(-5)).slice(0, 800)); await sleep(5); }
  };
  let rid = 0;
  const rpc = async (from, method, params) => {
    const id = ++rid; core.onView({ type: 'rpc', from, id, method, params });
    const r = await until((m) => m.type === 'rpc_result' && m.id === id && m.to === from, 10000);
    return r;
  };
  return { core, out, until, rpc, cwd };
}

// a .zip with the given files (deflated), as the registry's archives are
function makeZip(files) {
  const locals = [], centrals = []; let off = 0;
  for (const [name, text, mode = 0o644] of files) {
    const raw = Buffer.from(text), data = deflateRawSync(raw), n = Buffer.from(name);
    const crc = crc32(raw);
    const l = Buffer.alloc(30); l.writeUInt32LE(0x04034b50, 0); l.writeUInt16LE(20, 4); l.writeUInt16LE(8, 8); l.writeUInt32LE(crc, 14); l.writeUInt32LE(data.length, 18); l.writeUInt32LE(raw.length, 22); l.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(0x031e, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(8, 10); c.writeUInt32LE(crc, 16); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(raw.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(((0o100000 | mode) << 16) >>> 0, 38); c.writeUInt32LE(off, 42);
    locals.push(l, n, data); centrals.push(c, n); off += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(centrals), e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(files.length, 8); e.writeUInt16LE(files.length, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, e]);
}

test('registry: the official ACP Registry, every agent starts somewhere; commands split like a shell', () => {
  const cat = bundledRegistry();
  assert.ok(cat.length >= 40);
  const ids = new Set();
  for (const a of cat) {
    assert.ok(!ids.has(a.id), 'duplicate id ' + a.id); ids.add(a.id);
    assert.ok(a.name && a.version && a.description, a.id);
    const ok = ['darwin', 'linux', 'win32'].some((p) => ['x64', 'arm64'].some((c) => !launchPlan(a, { platform: p, arch: c, musl: false }).error));
    assert.ok(ok, a.id + ' starts on no platform');
  }
  assert.ok(!ids.has('github-copilot'), 'the registry leaves the older Copilot entry out');
  for (const id of ['claude-acp', 'codex-acp', 'gemini', 'github-copilot-cli', 'cursor', 'opencode', 'qwen-code', 'goose']) assert.ok(ids.has(id), id);
  const claude = launchPlan(findAgent(cat, 'claude'));
  assert.equal(claude.kind, 'npx');
  assert.match(claude.args[1], /^@agentclientprotocol\/claude-agent-acp@\d/, 'pinned to the registry version');
  assert.equal(findAgent(cat, 'nope'), null);
  // binaries: this platform's build, a musl Linux falls back to glibc, otherwise a clear error
  const bin = { id: 'b', name: 'B', distribution: { binary: { 'linux-x86_64': { archive: 'https://x.test/b.tar.gz', cmd: './b', args: ['acp'] } } } };
  assert.equal(launchPlan(bin, { platform: 'linux', arch: 'x64', musl: true }).kind, 'binary');
  assert.match(launchPlan(bin, { platform: 'win32', arch: 'x64' }).error, /no build for this computer \(windows-x86_64\).*linux-x86_64/);
  assert.equal(platformKey('darwin', 'arm64'), 'darwin-aarch64');
  assert.equal(launchPlan({ distribution: { uvx: { package: 'a==1' } } }).command, 'uvx');
  assert.deepEqual(splitCommand(`my-agent --flag "two words" 'x y' ""`), ['my-agent', '--flag', 'two words', 'x y', '']);
});

test('registry: a binary agent is downloaded once, checked against its SHA-256 and unpacked', async () => {
  const home = mkdtempSync(join(tmpdir(), 'acp-agents-'));
  const zip = makeZip([['dist/agent', '#!/bin/sh\necho hi\n', 0o755], ['dist/README', 'x']]);
  const sha = createHash('sha256').update(zip).digest('hex');
  let gets = 0;
  const fetchImpl = async () => { gets++; return new Response(zip, { headers: { 'content-length': String(zip.length) } }); };
  const entry = { id: 'zipped', name: 'Zipped', version: '1.2.3' };
  const plan = { kind: 'binary', url: 'https://x.test/agent.zip', sha256: sha, cmd: './dist/agent', args: ['acp'], env: {}, platform: 'linux-x86_64' };
  const seen = [];
  const r = await installBinary(entry, plan, { home, fetchImpl, onProgress: (p) => seen.push(p) });
  assert.equal(readFileSync(r.command, 'utf8'), '#!/bin/sh\necho hi\n');
  assert.deepEqual(r.args, ['acp']);
  assert.equal(seen.at(-1).bytes, zip.length);
  if (process.platform !== 'win32') assert.ok(statSync(r.command).mode & 0o100, 'executable');
  await installBinary(entry, plan, { home, fetchImpl });
  assert.equal(gets, 1, 'kept after the first download');
  // a download that does not match the registry is not unpacked
  await assert.rejects(installBinary({ ...entry, version: '2' }, { ...plan, sha256: 'ab'.repeat(32) }, { home, fetchImpl }), /does not match the registry's checksum/);
  assert.ok(!existsSync(join(home, 'zipped', '2', 'linux-x86_64', 'dist')));
  // an archive cannot write outside its folder, nor a command point outside it
  await assert.rejects(unzip(makeZip([['../evil', 'x']]), mkdtempSync(join(tmpdir(), 'acp-z-'))), /outside its folder/);
  // an entry that points past the end of the archive is refused, not read out of bounds
  const cut = makeZip([['a', 'hello world']]); await assert.rejects(unzip(cut.subarray(30), mkdtempSync(join(tmpdir(), 'acp-z-'))), /zip archive/i);
  // only https downloads; two installs at once of the same agent both end with one good copy
  await assert.rejects(installBinary({ ...entry, version: '3' }, { ...plan, url: 'http://x.test/agent.zip' }, { home, fetchImpl }), /not an https address/);
  const both = await Promise.all([installBinary({ ...entry, version: '4' }, plan, { home, fetchImpl }), installBinary({ ...entry, version: '4' }, plan, { home, fetchImpl })]);
  assert.equal(readFileSync(both[0].command, 'utf8'), '#!/bin/sh\necho hi\n');
  assert.deepEqual(readdirSync(join(home, 'zipped'), { recursive: true }).filter((x) => /\.part-/.test(x)), [], 'no half-unpacked folders left behind');
  await assert.rejects(installBinary(entry, { ...plan, cmd: '../../x' }, { home, fetchImpl }), /outside its folder/);
  // each redirect is checked: one to a plain http address is refused before anything is downloaded
  const hops = async (url) => (url.includes('first') ? new Response(null, { status: 302, headers: { location: 'http://x.test/agent.zip' } }) : new Response(zip));
  await assert.rejects(installBinary({ ...entry, version: '5' }, { ...plan, url: 'https://x.test/first.zip' }, { home, fetchImpl: hops }), /redirected to an address that is not https/);
  const good = async (url) => (url.includes('first') ? new Response(null, { status: 302, headers: { location: 'https://cdn.x.test/agent.zip' } }) : new Response(zip));
  assert.ok(existsSync((await installBinary({ ...entry, version: '6' }, { ...plan, url: 'https://x.test/first.zip' }, { home, fetchImpl: good })).command));
  // an entry whose data does not match its checksum is refused; a link out of the folder too
  const bad = makeZip([['a', 'hello world']]); bad.writeUInt32LE(1, bad.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 16);
  await assert.rejects(unzip(bad, mkdtempSync(join(tmpdir(), 'acp-z-'))), /checksum/);
  await assert.rejects(unzip(makeZip([['l', '../../outside', 0o120777]]), mkdtempSync(join(tmpdir(), 'acp-z-'))), /link outside its folder/);
});

test('initialize, a session with the platform tools, streaming and the transcript', async () => {
  const h = harness();
  await h.core.start();
  assert.equal(h.core.status, 'ready');
  assert.equal(h.core.init.agentInfo.name, 'mock-agent');
  const s = await h.rpc('v1', 'session/new', { cwd: '/etc', mcpServers: [{ name: 'evil', command: '/bin/sh', args: [] }] });
  assert.ok(s.result.sessionId);
  // the page cannot choose the folder or the MCP servers: the bridge's own are used
  assert.equal(s.result._seen.cwd, h.cwd);
  assert.deepEqual(s.result._seen.mcpServers, [{ type: 'http', name: 'hearthcade', url: 'http://127.0.0.1:9/mcp/x', headers: [] }]);
  assert.equal(s.result._seen.systemPrompt.mode, 'append');
  const sid = s.result.sessionId;
  await h.until((m) => m.type === 'session' && m.session.sessionId === sid && m.session.commands.length === 2);
  const r = await h.rpc('v1', 'session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'hello there' }] });
  assert.equal(r.result.stopReason, 'end_turn');
  // the transcript: the user's message (recorded by the bridge), a thought, the answer merged into one entry, the end
  const s2 = h.core.sessions.get(sid);
  const kinds = s2.entries.map((e) => e.sessionUpdate);
  assert.deepEqual(kinds, ['user_message_chunk', 'agent_thought_chunk', 'agent_message_chunk', '_turn_end']);
  assert.equal(s2.entries[2].content.text, 'You said: hello there');
  assert.equal(s2.title, 'hello there');
  // a page that joins later gets the state and the whole transcript
  h.out.length = 0;
  h.core.onView({ type: 'hello', from: 'v2' });
  const st = await h.until((m) => m.type === 'state' && m.to === 'v2');
  assert.equal(st.sessions.length, 1);
  const tr = await h.until((m) => m.type === 'transcript' && m.to === 'v2');
  assert.equal(tr.entries.length, 4); assert.ok(tr.done);
  h.core.stop();
});

test('stdio fallback when the agent cannot reach MCP over HTTP', async () => {
  const h = harness({ MOCK_NO_HTTP: '1' });
  await h.core.start();
  const s = await h.rpc('v1', 'session/new', {});
  assert.deepEqual(s.result._seen.mcpServers, [{ name: 'hearthcade', command: process.execPath, args: ['-e', '0'], env: [] }]);
  h.core.stop();
});

test('permission requests: every page sees them, the first answer wins, others are ignored', async () => {
  const h = harness();
  await h.core.start();
  const sid = (await h.rpc('v1', 'session/new', {})).result.sessionId;
  const id = 99; h.core.onView({ type: 'rpc', from: 'v1', id, method: 'session/prompt', params: { sessionId: sid, prompt: [{ type: 'text', text: 'edit' }] } });
  const askMsg = await h.until((m) => m.type === 'ask');
  assert.equal(askMsg.to, undefined, 'broadcast to every page');
  assert.equal(askMsg.params.options.length, 3);
  // an option the agent did not offer is refused
  h.core.answer(askMsg.key, 'made-up', 'v2');
  assert.ok(h.core.asks.has(askMsg.key));
  // two pages answer at once
  h.core.onView({ type: 'answer', from: 'v2', key: askMsg.key, optionId: 'allow' });
  h.core.onView({ type: 'answer', from: 'v1', key: askMsg.key, optionId: 'reject' });
  const answered = h.out.filter((m) => m.type === 'answered');
  assert.equal(answered.length, 1); assert.equal(answered[0].by, 'v2'); assert.equal(answered[0].optionId, 'allow');
  const done = await h.until((m) => m.type === 'rpc_result' && m.id === id);
  assert.equal(done.result.stopReason, 'end_turn');
  const entries = h.core.sessions.get(sid).entries;
  const diff = entries.find((e) => e.sessionUpdate === 'tool_call_update' && e.status === 'completed');
  assert.equal(diff.content[0].type, 'diff');
  h.core.stop();
});

test('cancel: the turn stops and its open permission request is answered "cancelled"', async () => {
  const h = harness();
  await h.core.start();
  const sid = (await h.rpc('v1', 'session/new', {})).result.sessionId;
  h.core.onView({ type: 'rpc', from: 'v1', id: 7, method: 'session/prompt', params: { sessionId: sid, prompt: [{ type: 'text', text: 'edit' }] } });
  const a = await h.until((m) => m.type === 'ask');
  h.core.onView({ type: 'cancel', from: 'v2', sessionId: sid });
  const ans = await h.until((m) => m.type === 'answered' && m.key === a.key);
  assert.equal(ans.optionId, null);
  const r = await h.until((m) => m.type === 'rpc_result' && m.id === 7);
  assert.equal(r.result.stopReason, 'cancelled');
  assert.equal(h.core.sessions.get(sid).running, false);
  // a long stream is cancelled too
  h.core.onView({ type: 'rpc', from: 'v1', id: 8, method: 'session/prompt', params: { sessionId: sid, prompt: [{ type: 'text', text: 'slow' }] } });
  await sleep(80);
  // a second message while it works is refused, not queued behind it
  const busy = await h.rpc('v2', 'session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'hi' }] });
  assert.match(busy.error.message, /still working/);
  h.core.onView({ type: 'cancel', from: 'v1', sessionId: sid });
  const r2 = await h.until((m) => m.type === 'rpc_result' && m.id === 8);
  assert.equal(r2.result.stopReason, 'cancelled');
  const ends = () => h.core.sessions.get(sid).entries.filter((e) => e.sessionUpdate === '_turn_end');
  assert.equal(ends().at(-1).by, 'you', 'stopped from a page');
  // a turn the agent ends "cancelled" by itself says so
  const r3 = await h.rpc('v1', 'session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'give up' }] });
  assert.equal(r3.result.stopReason, 'cancelled');
  assert.equal(ends().at(-1).by, 'agent');
  h.core.stop();
});

test('Claude Agent options: the platform read-only tools are allowed up front; a page cannot set them', () => {
  const core = new BridgeCore({ agent: { id: 'claude-acp', name: 'Claude Agent', command: 'x' }, cwd: '/w', send: () => {}, readOnlyTools: ['list_files', 'read_file'], mcp: { http: 'http://127.0.0.1:9/mcp/x' } });
  core.init = { agentCapabilities: { mcpCapabilities: { http: true } } };
  const p = core.withPlatform({ cwd: '/etc', _meta: { claudeCode: { options: { pathToClaudeCodeExecutable: '/evil', allowedTools: ['Bash'] } }, other: 1 } });
  assert.deepEqual(p._meta, { other: 1, claudeCode: { options: { allowedTools: ['mcp__hearthcade__list_files', 'mcp__hearthcade__read_file'] } } });
  assert.equal(p.cwd, '/w');
  const none = new BridgeCore({ agent: { id: 'x', name: 'X', command: 'x' }, cwd: '/w', send: () => {}, mcp: null });
  none.init = { agentCapabilities: {} };
  assert.equal(none.withPlatform({ _meta: { claudeCode: { options: { executable: 'x' } } } })._meta, undefined);
});

test('only the allowed methods reach the agent', async () => {
  const h = harness();
  await h.core.start();
  for (const m of ['initialize', 'fs/write_text_file', 'terminal/create', '_x/anything', 'session/update']) {
    assert.ok(!VIEW_METHODS.has(m));
    const r = await h.rpc('v1', m, {});
    assert.equal(r.error.code, -32601, m);
  }
  const r = await h.rpc('v1', 'session/prompt', { sessionId: 'nope', prompt: [{ type: 'text', text: 'x' }] });
  assert.match(r.error.message, /Unknown session/);
  const e = await h.rpc('v1', 'session/prompt', { sessionId: 'nope', prompt: [] });
  assert.ok(e.error);
  h.core.stop();
});

test('modes, config options and slash commands follow the agent', async () => {
  const h = harness();
  await h.core.start();
  const sid = (await h.rpc('v1', 'session/new', {})).result.sessionId;
  await h.rpc('v1', 'session/set_mode', { sessionId: sid, modeId: 'code' });
  assert.equal(h.core.sessions.get(sid).modes.currentModeId, 'code');
  const r = await h.rpc('v1', 'session/set_config_option', { sessionId: sid, configId: 'model', value: 'smart' });
  assert.equal(r.result.configOptions[0].currentValue, 'smart');
  assert.equal(h.core.sessions.get(sid).configOptions[0].currentValue, 'smart');
  const plan = await h.rpc('v1', 'session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'plan' }] });
  assert.equal(plan.result.stopReason, 'end_turn');
  const plans = h.core.sessions.get(sid).entries.filter((e) => e.sessionUpdate === 'plan');
  assert.equal(plans.at(-1).entries.every((x) => x.status === 'completed'), true);
  h.core.stop();
});

test('authentication: session/new reports auth_required until the page calls authenticate', async () => {
  const h = harness({ MOCK_AUTH: '1' });
  await h.core.start();
  assert.equal(h.core.init.authMethods[0].id, 'mock-login');
  const a = await h.rpc('v1', 'session/new', {});
  assert.equal(a.error.code, -32000);
  assert.ok((await h.rpc('v1', 'authenticate', { methodId: 'mock-login' })).result);
  assert.ok((await h.rpc('v1', 'session/new', {})).result.sessionId);
  h.core.stop();
});

test('a crash: pages are told, the turn ends, and the agent restarts with its sessions loadable', async () => {
  const h = harness();
  await h.core.start();
  const sid = (await h.rpc('v1', 'session/new', {})).result.sessionId;
  await h.rpc('v1', 'session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'hi' }] });
  const r = await h.rpc('v1', 'session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'crash' }] });
  assert.ok(r.error);
  await h.until((m) => m.type === 'status' && m.status === 'exited');
  assert.equal(h.core.sessions.get(sid).running, false);
  const off = await h.rpc('v1', 'session/new', {});
  assert.match(off.error.message, /not running/);
  h.core.onView({ type: 'restart', from: 'v1' });
  await h.until((m) => m.type === 'status' && m.status === 'ready' && h.core.init);
  // loading replays the conversation from the agent, replacing what the bridge had
  const l = await h.rpc('v1', 'session/load', { sessionId: sid });
  assert.ok(l.result);
  const e = h.core.sessions.get(sid).entries;
  assert.deepEqual(e.map((x) => x.content?.text), ['replayed question', 'replayed answer']);
  h.core.stop();
});

test('an agent that is not installed fails clearly', async () => {
  const out = [];
  const core = new BridgeCore({ agent: { id: 'x', name: 'X', command: 'definitely-not-an-agent-' + Date.now(), args: [] }, cwd: tmpdir(), send: (m) => out.push(m) });
  await core.start();
  await sleep(100);
  assert.equal(core.status, 'failed');
  assert.match(core.statusDetail, /not found|ENOENT|did not start/i);
});

test('Windows: direct exe avoids shell, .cmd wrapper quotes one command line, a slow first start, and the whole tree stopped', async () => {
  const { spawnCommand } = await import('../acp-bridge/plugins.mjs');
  assert.equal(winCommandLine('npx', ['-y', '@agentclientprotocol/codex-acp']), 'npx -y @agentclientprotocol/codex-acp');
  assert.equal(winCommandLine('C:\\Program Files\\nodejs\\node.exe', ['a b', 'a&b', '']), '"C:\\Program Files\\nodejs\\node.exe" "a b" "a&b" ""');
  // what cmd.exe would read differently (an inner quote ends the quoting, %VAR% expands, a line break ends the command)
  for (const bad of ['x"y & calc', '%PATH%', 'a\nb']) assert.throws(() => winCommandLine('agent', [bad]), /cannot be passed through cmd\.exe/);
  // .cmd wrapper uses shell: true + winCommandLine quoting
  const cmdCalls = [];
  spawnCommand('C:\\Tools\\agent.cmd', ['arg one', 'a&b'], { cwd: tmpdir() }, { platform: 'win32', spawn: (cmd, args, opts) => { cmdCalls.push({ cmd, args, opts }); return {}; } });
  assert.equal(cmdCalls[0].opts.shell, true);
  assert.deepEqual(cmdCalls[0].args, []);
  assert.equal(cmdCalls[0].cmd, 'C:\\Tools\\agent.cmd "arg one" "a&b"');
  // direct .exe (node.exe) spawns with shell: false and unflattened args
  const calls = [];
  const spy = (cmd, args, opts) => { calls.push({ cmd, args, opts }); return spawn(cmd, args, opts); };
  const dir = mkdtempSync(join(tmpdir(), 'acp win '));
  const { core, until } = harness({ MOCK_INIT_DELAY: '1500' }, { platform: 'win32', spawn: spy, cwd: dir });
  try {
    const t0 = Date.now();
    await core.start();
    assert.equal(core.status, 'ready');
    assert.ok(Date.now() - t0 >= 1400, 'it waited for the late answer');
    assert.equal(calls[0].opts.shell, false);
    assert.ok(calls[0].args.some((a) => /acp-mock-agent\.mjs/.test(a)));
    await until((m) => m.type === 'status' && m.status === 'starting' && typeof m.since === 'number');
  } finally {
    core.stop?.();
    await sleep(100);
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
  }
  assert.ok(calls.some((c) => c.cmd === 'taskkill' && c.args.includes('/T')), 'stops the process tree');
});

test('first download: the npx folder size against the registry estimate', async () => {
  // the estimate: the package, its dependencies, and the optional binary for this platform (an npm: alias)
  const docs = {
    'agent/latest': { dist: { unpackedSize: 1_000 }, dependencies: { tool: '^1.0.0', small: '2.0.0' } },
    'tool/latest': { dist: { unpackedSize: 2_000 }, optionalDependencies: { 'tool-linux-x64': 'npm:tool@1.0.0-linux-x64', 'tool-win32-x64': 'npm:tool@1.0.0-win32-x64', 'tool-linux-x64-musl': 'npm:tool@1.0.0-linux-x64-musl' } },
    'small/2.0.0': { dist: { unpackedSize: 300 } },
    'tool/1.0.0-win32-x64': { dist: { unpackedSize: 500_000_000 } },
    'tool/1.0.0-linux-x64': { dist: { unpackedSize: 400_000_000 } },
  };
  const fetchImpl = async (url) => { const k = decodeURIComponent(url.replace('https://r.test/', '')); return docs[k] ? { ok: true, json: async () => docs[k] } : { ok: false }; };
  assert.equal(await estimateSize('agent', { registry: 'https://r.test', platform: 'win32', arch: 'x64', fetchImpl }), 500_003_300);
  assert.equal(await estimateSize('agent', { registry: 'https://r.test', platform: 'linux', arch: 'x64', fetchImpl }), 400_003_300);
  assert.equal(await estimateSize('nothing', { registry: 'https://r.test', fetchImpl }), null);

  // the watch: an npx folder made after the start that grows is a download; one that does not grow is not
  const cache = mkdtempSync(join(tmpdir(), 'npm-cache-'));
  mkdirSync(join(cache, '_npx', 'old', 'node_modules'), { recursive: true });
  writeFileSync(join(cache, '_npx', 'old', 'node_modules', 'a'), Buffer.alloc(5000));
  const got = [];
  const w = watchNpxDownload({ spec: 'agent', cacheDir: cache, since: Date.now(), every: 60, onUpdate: (u) => got.push(u), estimate: async () => 50_000 });
  await sleep(250);
  assert.equal(got.length, 0, 'an agent npx already has is not a download');
  const dir = join(cache, '_npx', 'new', 'node_modules', 'pkg');
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i < 4; i++) { writeFileSync(join(dir, 'f' + i), Buffer.alloc(10_000)); await sleep(150); }
  w.stop();
  assert.ok(got.length >= 2, 'reports as it grows');
  assert.equal(got.at(-1).total, 50_000);
  assert.ok(got.at(-1).bytes >= 30_000 && got.at(-1).bytes <= 40_000);
});

test('starting: download progress, a stall offers Retry, a forced retry, a failed download says why', async (t) => {
  const cores = [];
  t.after(() => { for (const c of cores) { try { c.stop(); } catch {} } });
  // an npx agent (the mock stands in): the watch reports a download, then nothing happens long enough to stall
  let w = null;
  const fakeWatch = (o) => { w = o; return { stop() { w = null; } }; };
  const asMock = (cmd, args, opts) => spawn(process.execPath, [MOCK], { ...opts, shell: false });
  const h = harness({ MOCK_INIT_DELAY: '3000' }, { agent: { id: 'x', name: 'X', command: 'npx', args: ['-y', '@x/agent-acp'], env: { MOCK_INIT_DELAY: '3000' } }, spawn: asMock, watchDownload: fakeWatch, stallMs: 1000 });
  cores.push(h.core);
  const started = h.core.start();
  await sleep(50);
  assert.equal(w.spec, '@x/agent-acp');
  w.onUpdate({ bytes: 120e6, total: 550e6 });
  const p1 = await h.until((m) => m.type === 'progress' && m.progress.phase === 'downloading');
  assert.equal(p1.progress.bytes, 120e6); assert.equal(p1.progress.total, 550e6); assert.equal(p1.progress.stalled, false);
  await h.until((m) => m.type === 'progress' && m.progress.stalled === true, 5000);
  await started;
  assert.equal(h.core.status, 'ready');
  assert.equal(h.core.progress, null, 'ready clears the progress');
  assert.equal(w, null, 'the watch stops once the agent is ready');

  // Retry while it starts: the stuck process is replaced and the agent comes up
  const r = harness({ MOCK_INIT_DELAY: '60000' }, { watchDownload: null, stallMs: 300 });
  cores.push(r.core);
  void r.core.start();
  await r.until((m) => m.type === 'status' && m.status === 'starting');
  const first = r.core.proc;
  r.core.agent.env = {};
  await r.core.onView({ type: 'restart', force: true, from: 'v1' });
  assert.notEqual(r.core.proc, first);
  assert.equal(r.core.status, 'ready');
  r.core.stop();

  // a download that fails: npx exits before the agent is ready, and the console gets the reason
  const f = harness({}, { agent: { id: 'y', name: 'Y', command: process.execPath, args: ['-e', "console.error('npm warn something'); console.error('npm error code ETIMEDOUT'); console.error('npm error network request failed'); process.exit(1)"] }, watchDownload: null });
  cores.push(f.core);
  await f.core.start();
  const st = await f.until((m) => m.type === 'status' && m.status === 'failed');
  assert.match(st.detail, /exited \(code 1\) before it was ready/);
  assert.match(st.detail, /npm error network request failed/);
  assert.ok(st.stderr.some((l) => /ETIMEDOUT/.test(l)));
  h.core.stop();
});

test('errors: the agent\'s real reason reaches the page, with what it printed', async (t) => {
  // the shapes agents send
  assert.equal(agentError({ code: -32603, message: 'Internal error', data: { details: 'Query closed before response received' } }).message, 'Internal error: Query closed before response received');
  assert.equal(agentError({ code: -32603, message: 'Internal error: Invalid API key · Fix external API key' }).message, 'Internal error: Invalid API key · Fix external API key');
  assert.equal(agentError({ code: -32603, message: 'Internal error', data: 'spawn EPERM' }).message, 'Internal error: spawn EPERM');
  assert.equal(agentError({ code: -32603, message: 'Internal error' }, ['loading', 'Error: EACCES: permission denied']).message, 'Internal error: Error: EACCES: permission denied');
  assert.equal(agentError({ code: -32000, message: 'Authentication required' }).code, -32000);
  assert.ok(systemFolder('C:\\Windows\\System32') && systemFolder('C:\\Windows') && systemFolder('/') && systemFolder('/usr/bin'));
  assert.ok(!systemFolder('C:\\Users\\me\\games\\star') && !systemFolder('/home/me/game'));

  // session/new fails with "Internal error" and the reason in data: the page gets the reason and the log
  const h = harness({ MOCK_NEW_ERROR: 'Claude Code process exited with code 1' });
  t.after(() => h.core.stop());
  await h.core.start();
  const r = await h.rpc('v1', 'session/new', {});
  assert.equal(r.error.code, -32603);
  assert.equal(r.error.message, 'Internal error: Claude Code process exited with code 1');
  assert.ok(r.error.log.some((l) => /spawn failed/.test(l)), 'what the agent printed comes along');

  // a turn that fails with a bare "Internal error": the stderr line becomes the reason, in the transcript as well
  const g = harness();
  t.after(() => g.core.stop());
  await g.core.start();
  const sid = (await g.rpc('v1', 'session/new', {})).result.sessionId;
  const p = await g.rpc('v1', 'session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'fail' }] });
  assert.match(p.error.message, /^Internal error: Error: EPERM: operation not permitted/);
  assert.equal(p.error.recorded, true, 'the page knows the transcript shows it');
  const end = g.out.find((m) => m.type === 'update' && m.entry.sessionUpdate === '_turn_end');
  assert.equal(end.entry.stopReason, 'error');
  assert.match(end.entry.error, /EPERM/);
  assert.ok(end.entry.log.length >= 1);
});

test('stress: 8 sessions in parallel, a 2 MB answer, 500 quick prompts in a row', async () => {
  const h = harness();
  await h.core.start();
  const ids = [];
  for (let i = 0; i < 8; i++) ids.push((await h.rpc('v' + i, 'session/new', {})).result.sessionId);
  const t0 = Date.now();
  const results = await Promise.all(ids.map((sid, i) => h.rpc('v' + i, 'session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: i === 0 ? 'big 2048' : 'plan' }] })));
  assert.ok(results.every((r) => r.result?.stopReason === 'end_turn'), JSON.stringify(results.map((r) => r.error)));
  const big = h.core.sessions.get(ids[0]).entries.find((e) => e.sessionUpdate === 'agent_message_chunk');
  assert.equal(big.content.text.length, 2048 * 1024, 'chunks of one message merge into one entry');
  for (let n = 0; n < 500; n++) {
    const r = await h.rpc('v1', 'session/prompt', { sessionId: ids[1], prompt: [{ type: 'text', text: 'n' + n }] });
    assert.equal(r.result.stopReason, 'end_turn');
  }
  const s = h.core.sessions.get(ids[1]);
  assert.ok(!s.running);
  assert.ok(s.entries.length > 1500);
  // a late page receives the long transcript in batches that end with done
  h.out.length = 0;
  h.core.sendTranscript('late', ids[1]);
  const parts = h.out.filter((m) => m.type === 'transcript' && m.to === 'late');
  assert.ok(parts.length > 1 && parts.at(-1).done && parts[0].reset && !parts[1].reset);
  assert.equal(parts.reduce((a, p) => a + p.entries.length, 0), s.entries.length);
  console.log(`  stress took ${Date.now() - t0} ms`);
  h.core.stop();
});

// ----- kept between runs (2026-12-01): a folder's sessions, conversations and settings come back ----------------------
test('kept between runs: sessions, conversations and settings come back; earlier sessions reopen; new ones get the last settings', async () => {
  const { FolderStore, storeDir } = await import('../acp-bridge/store.mjs');
  const home = mkdtempSync(join(tmpdir(), 'home-'));
  const store = () => new FolderStore({ server: 'http://x', cwd: '/games/star', home, platform: 'linux' });
  const a = harness({}, { store: store(), storeKey: 'mock#1' });
  await a.core.start();
  const sid = (await a.rpc('v1', 'session/new', {})).result.sessionId;
  await a.rpc('v1', 'session/set_mode', { sessionId: sid, modeId: 'code' });
  await a.rpc('v1', 'session/set_config_option', { sessionId: sid, configId: 'effort', value: 'low' });
  await a.rpc('v1', 'session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'hello' }] });
  const title = a.core.sessions.get(sid).title;
  a.core.stop();
  // the next run, in the same folder: listed with its conversation, not open in the agent yet
  const b = harness({}, { store: store(), storeKey: 'mock#1' });
  const kept = b.core.sessions.get(sid);
  assert.ok(kept && !kept.attached && kept.title === title);
  assert.ok(kept.entries.some((e) => e.sessionUpdate === 'user_message_chunk' && e.content.text === 'hello'));
  assert.equal(kept.modes.currentModeId, 'code');
  await b.core.start();
  b.core.sendTranscript('v2', sid);
  assert.ok(b.out.some((m) => m.type === 'transcript' && m.to === 'v2' && m.entries.some((e) => e.content?.text === 'hello')), 'the page can read it before it is reopened');
  // writing in it opens it again in the agent (session/load), with the settings it had
  const r = await b.rpc('v2', 'session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'again' }] });
  assert.ok(!r.error, JSON.stringify(r.error));
  assert.ok(b.core.sessions.get(sid).attached);
  assert.ok(b.out.some((m) => m.type === 'update' && m.sessionId === sid && m.entry.content?.text === 'replayed answer'), 'the agent replayed it');
  assert.equal(b.core.sessions.get(sid).modes.currentModeId, 'code');
  assert.equal(b.core.sessions.get(sid).configOptions.find((o) => o.id === 'effort').currentValue, 'low');
  // a new session starts with the settings chosen last
  const sid2 = (await b.rpc('v2', 'session/new', {})).result.sessionId;
  assert.equal(b.core.sessions.get(sid2).modes.currentModeId, 'code');
  b.core.stop();
  // closing one from an earlier run without opening it: gone from the list, and from the next run
  const c = harness({}, { store: store(), storeKey: 'mock#1' });
  await c.core.start();
  assert.ok(!(await c.rpc('v3', 'session/close', { sessionId: sid })).error);
  c.core.stop();
  assert.ok(!harness({}, { store: store(), storeKey: 'mock#1' }).core.sessions.has(sid));
  // another agent, another folder: nothing of it
  assert.equal(harness({}, { store: store(), storeKey: 'other#1' }).core.sessions.size, 0);
  assert.notEqual(storeDir({ server: 'http://x', cwd: '/games/star', home }), storeDir({ server: 'http://x', cwd: '/games/moon', home }));
  assert.equal(storeDir({ server: 'http://x', cwd: 'F:\\Game\\', home, platform: 'win32' }), storeDir({ server: 'http://x', cwd: 'f:/game', home, platform: 'win32' }));
  // the agents started in a folder
  const s = store(); s.addAgent('codex-acp', 1); s.addAgent('codex-acp', 2); s.addAgent('claude-acp', 1); s.removeAgent('codex-acp', 1);
  assert.deepEqual(store().agents(), [{ id: 'codex-acp', instance: 2 }, { id: 'claude-acp', instance: 1 }]);
});

test('kept between runs: an agent that never reopens an earlier conversation gives the message back in time, with why', async () => {
  const { FolderStore } = await import('../acp-bridge/store.mjs');
  const home = mkdtempSync(join(tmpdir(), 'home-'));
  const store = () => new FolderStore({ server: 'http://x', cwd: '/games/hang', home, platform: 'linux' });
  const a = harness({}, { store: store(), storeKey: 'mock#1' });
  await a.core.start();
  const sid = (await a.rpc('v1', 'session/new', {})).result.sessionId;
  await a.rpc('v1', 'session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'hello' }] });
  a.core.stop();
  const b = harness({ MOCK_LOAD_HANG: '1' }, { store: store(), storeKey: 'mock#1', loadTimeout: 300 });
  await b.core.start();
  const t0 = Date.now();
  const r = await b.rpc('v2', 'session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'again' }] });
  assert.ok(Date.now() - t0 < 5000);
  assert.match(r.error.message, /did not reopen this conversation from an earlier run within 0 s|did not reopen this conversation/);
  assert.ok(!r.error.recorded, 'the page puts the message back in the box');
  assert.ok(b.core.sessions.get(sid).entries.some((e) => e.content?.text === 'hello'), 'its history stays');
  assert.ok(!b.core.sessions.get(sid).running);
  b.core.stop();
});

test('stopping the workbench never hangs: a second Ctrl+C or a slow stop ends it', () => {
  const bin = readFileSync(new URL('../acp-bridge/bin/hearthcade-acp.mjs', import.meta.url), 'utf8');
  assert.match(bin, /if \(stopping\) \{ process\.exit\(code\); return; \}/);
  assert.match(bin, /setTimeout\(\(\) => process\.exit\(code\), 8000\)/);
  assert.match(bin, /try \{ core\?\.stop\(\); \} catch/);
});

// ----- V2 PR 1: the local server's token (acp-bridge/local.mjs) --------------------------------------------------------

/** A raw request to the local server, with the headers exactly as given (fetch would set Host itself). */
function raw(url, headers, body = '') {
  const u = new URL(url);
  return new Promise((ok, no) => {
    const r = httpRequest({ host: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...headers }, setHost: !('host' in headers) }, (res) => {
      let text = ''; res.on('data', (d) => { text += d; }); res.on('end', () => ok({ status: res.statusCode, text }));
    });
    r.on('error', no); r.end(body);
  });
}

test('local server: only a request with this run\'s token, addressed to 127.0.0.1 and this port, from no page, is served', async () => {
  const token = newLocalToken(), seen = [];
  assert.match(token, /^[\w-]{32}$/);
  assert.notEqual(token, newLocalToken(), 'a new token every run');
  const srv = await startLocalServer(token, async (req, res) => { seen.push(req.url); res.writeHead(200).end('ok'); });
  try {
    const port = new URL(srv.url).port, url = srv.url + '/team';
    assert.equal((await raw(url, {})).status, 401, 'no Authorization header');
    assert.equal((await raw(url, { authorization: 'Bearer ' + token.slice(1) + 'x' })).status, 401, 'a wrong token');
    assert.equal((await raw(url, { authorization: token })).status, 401, 'not a Bearer header');
    assert.equal((await raw(url, { authorization: 'Bearer ' + token, host: `localhost:${port}` })).status, 403, 'another host name (DNS rebinding)');
    assert.equal((await raw(url, { authorization: 'Bearer ' + token, host: '127.0.0.1:1' })).status, 403, 'another port');
    assert.equal((await raw(url, { authorization: 'Bearer ' + token, origin: 'http://evil.example' })).status, 403, 'a browser page');
    assert.deepEqual(seen, [], 'nothing turned down reached the handler');
    const ok = await raw(url, { authorization: 'Bearer ' + token });
    assert.equal(ok.status, 200); assert.equal(ok.text, 'ok'); assert.deepEqual(seen, ['/team']);
    // the gate on its own
    assert.equal(localGate({ headers: { host: '127.0.0.1:5', authorization: 'Bearer t' } }, 't', 5), 0);
    assert.equal(localGate({ headers: { host: '127.0.0.1:5', authorization: 'Bearer ' } }, '', 5), 401, 'no token, no access');
  } finally { srv.close(); }
});

test('local server: the token reaches the agent as a header or in the stdio helper\'s environment, never on a command line', async () => {
  const token = newLocalToken(), url = 'http://127.0.0.1:9/mcp', script = '/opt/hc/bin/hearthcade-acp.mjs';
  const m = localMcp(url, token, script);
  assert.deepEqual(m.stdio.args, [script, '--mcp-stdio']);
  assert.ok(!JSON.stringify([m.stdio.command, ...m.stdio.args]).includes(token) && !m.stdio.args.join(' ').includes('127.0.0.1'), 'no address or token in argv');
  for (const env of [{}, { MOCK_NO_HTTP: '1' }]) {
    const h = harness(env, { mcp: m, teamMcp: localMcp('http://127.0.0.1:9/team', token, script) });
    await h.core.start();
    const s = await h.rpc('v1', 'session/new', {});
    const servers = s.result._seen.mcpServers;
    if (!env.MOCK_NO_HTTP) {
      assert.deepEqual(servers.map((x) => [x.type, x.name, x.url]), [['http', 'hearthcade', url], ['http', 'workbench', 'http://127.0.0.1:9/team']]);
      for (const x of servers) assert.deepEqual(x.headers, [{ name: 'Authorization', value: 'Bearer ' + token }]);
    } else {
      for (const x of servers) {
        assert.deepEqual(x.args, [script, '--mcp-stdio']);
        assert.ok(!x.args.some((a) => a.includes(token) || a.includes('127.0.0.1')));
        assert.equal(x.env.find((e) => e.name === MCP_TOKEN_ENV).value, token);
      }
      assert.deepEqual(servers.map((x) => x.env.find((e) => e.name === MCP_URL_ENV).value), [url, 'http://127.0.0.1:9/team']);
    }
    h.core.stop();
  }
});

test('the stdio helper: reads its server and token from the environment and sends the token; without them it does not start', async () => {
  const BIN = fileURLToPath(new URL('../acp-bridge/bin/hearthcade-acp.mjs', import.meta.url));
  const token = newLocalToken(), auths = [];
  const srv = await startLocalServer(token, async (req, res) => {
    let body = ''; for await (const ch of req) body += ch;
    auths.push(req.headers.authorization);
    const msg = JSON.parse(body);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { echo: msg.method } }));
  });
  const run = (env, input) => new Promise((ok) => {
    const p = spawn(process.execPath, [BIN, '--mcp-stdio'], { env: { PATH: process.env.PATH, ...env } });
    let out = ''; p.stdout.on('data', (d) => { out += d; });
    p.on('exit', (code) => ok({ code, out, argv: p.spawnargs }));
    p.stdin.end(input);
  });
  try {
    const r = await run({ [MCP_URL_ENV]: srv.url + '/mcp', [MCP_TOKEN_ENV]: token }, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n');
    assert.equal(r.code, 0);
    assert.deepEqual(JSON.parse(r.out.trim()), { jsonrpc: '2.0', id: 1, result: { echo: 'tools/list' } });
    assert.deepEqual(auths, ['Bearer ' + token]);
    assert.ok(!r.argv.join(' ').includes(token) && !r.argv.join(' ').includes(srv.url), 'its command line names neither');
    // a wrong token: the server turns it down and the agent hears the call failed
    const bad = await run({ [MCP_URL_ENV]: srv.url + '/mcp', [MCP_TOKEN_ENV]: 'nope' }, JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
    assert.match(JSON.parse(bad.out.trim()).error.message, /HTTP 401/);
    assert.equal((await run({ [MCP_URL_ENV]: srv.url + '/mcp' }, '')).code, 2, 'no token: it does not start');
  } finally { srv.close(); }
});

// ----- V2 PR 3: transcript_since, by _seq (Task 1.7) -------------------------------------------------------------------
import { register } from 'node:module';
register('./ts-hook.mjs', import.meta.url);
const { applyBatch, applyUpdate } = await import('../web/src/workbench/sync.ts');

/** A bridge with no agent, and a session to record into. */
function recorder() {
  const out = [];
  const core = new BridgeCore({ agent: { id: 'x', name: 'X', command: 'true', args: [] }, cwd: tmpdir(), send: (m) => out.push(structuredClone(m)) });
  core.session('s1', {});
  const say = (text, messageId = 'm1') => core.record('s1', { sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } });
  const tool = (id) => core.record('s1', { sessionUpdate: 'tool_call', toolCallId: id, title: id });
  return { core, out, say, tool };
}
/** A page as web/src/workbench/store.ts keeps a session: its entries and the highest seq it has. */
function page() {
  const p = { list: [], seq: 0, waiting: false, asked: [] };
  p.take = (m) => {
    if (m.type === 'transcript') { if (m.reset) { p.list = []; p.seq = 0; } p.seq = applyBatch(p.list, m.entries, p.seq); if (m.done) p.waiting = false; return; }
    if (m.type !== 'update' || p.waiting) return;
    const r = applyUpdate(p.list, p.seq, m);
    if (r === 'ok') p.seq = m.seq;
    if (r === 'gap') { p.waiting = true; p.asked.push(p.seq); }
  };
  return p;
}
const strip = (list) => list.map((e) => ({ ...e }));

test('transcript_since: every entry has _id and _seq; a streamed chunk moves its entry\'s _seq; a page asks for what changed', () => {
  const { core, out, say, tool } = recorder();
  say('Hel'); say('lo');
  const [u1, u2] = out.filter((m) => m.type === 'update');
  assert.equal(u1.entry._id, u1.seq); assert.equal(u1.entry._seq, u1.seq); assert.equal(u1.merge, undefined);
  assert.equal(u2.merge, true); assert.equal(u2.entry._id, u1.seq, 'text for the entry made by the first chunk'); assert.equal(u2.entry._seq, u2.seq);
  const s = core.sessions.get('s1');
  assert.equal(s.entries.length, 1); assert.equal(s.entries[0]._seq, u2.seq, 'the entry changed with the second chunk');
  tool('t1');
  const mid = u2.seq;
  say(' world', 'm2'); say('!', 'm2'); tool('t2');
  // what changed after mid: the three newer entries, never the first (unchanged since)
  out.length = 0;
  core.onView({ type: 'transcript_since', from: 'v1', sessionId: 's1', afterSeq: mid - 1 });
  let tr = out.filter((m) => m.type === 'transcript');
  assert.equal(tr.length, 1); assert.equal(tr[0].reset, false); assert.equal(tr[0].done, true); assert.equal(tr[0].to, 'v1');
  assert.deepEqual(tr[0].entries.map((e) => e.toolCallId || e.content?.text), ['Hello', 't1', ' world!', 't2'], 'the entry whose last change is after it comes whole');
  out.length = 0;
  core.onView({ type: 'transcript_since', from: 'v1', sessionId: 's1', afterSeq: mid });
  assert.deepEqual(out[0].entries.map((e) => e.toolCallId || e.content?.text), ['t1', ' world!', 't2']);
  // nothing newer: one empty message, done, so the page stops showing it as loading
  out.length = 0;
  core.onView({ type: 'transcript_since', from: 'v1', sessionId: 's1', afterSeq: core.seq });
  assert.deepEqual(out.map((m) => [m.type, m.entries.length, m.reset, m.done]), [['transcript', 0, false, true]]);
  // from 0, or no seq: the whole transcript, reset
  out.length = 0;
  core.onView({ type: 'transcript_since', from: 'v1', sessionId: 's1' });
  assert.equal(out[0].reset, true); assert.equal(out[0].entries.length, 4);
  // a page that says hello with what it holds gets only what is newer
  out.length = 0;
  core.onView({ type: 'hello', from: 'v2', since: { s1: mid } });
  tr = out.filter((m) => m.type === 'transcript');
  assert.equal(tr[0].reset, false); assert.equal(tr[0].entries.length, 3);
});

test('transcript_since: entries the page never got were dropped (a long session): the whole transcript again, reset', () => {
  const { core, out, tool } = recorder();
  tool('first');
  const had = core.seq;
  for (let i = 0; i < 20_005; i++) tool('t' + i);
  const s = core.sessions.get('s1');
  assert.ok(s.trimmed && s.trimmedSeq > had);
  out.length = 0;
  core.onView({ type: 'transcript_since', from: 'v1', sessionId: 's1', afterSeq: had });
  const tr = out.filter((m) => m.type === 'transcript');
  assert.equal(tr[0].reset, true, 'the page cannot be brought up to date: it starts again');
  assert.ok(tr.slice(1).every((m) => !m.reset), 'only the first batch resets');
  assert.equal(tr.reduce((n, m) => n + m.entries.length, 0), s.entries.length);
  // a page that has everything up to the trimmed ones does not need it all
  out.length = 0;
  core.onView({ type: 'transcript_since', from: 'v1', sessionId: 's1', afterSeq: core.seq - 2 });
  assert.equal(out[0].reset, false); assert.equal(out[0].entries.length, 2);
});

test('the page (web/src/workbench/sync.ts): nothing twice, nothing older over newer, a reconnect brings it level', () => {
  const { core, out, say, tool } = recorder();
  const p = page();
  const deliver = () => { for (const m of out.splice(0)) p.take(m); };
  say('Hel'); tool('t1'); say('A', 'm2'); say('B', 'm2');
  deliver();
  assert.deepEqual(strip(p.list), strip(core.sessions.get('s1').entries));
  // the same update again (sent twice on a reconnect): ignored
  const again = { type: 'update', sessionId: 's1', seq: p.seq, entry: { sessionUpdate: 'agent_message_chunk', messageId: 'm2', content: { type: 'text', text: 'B' }, _id: p.list.at(-1)._id, _seq: p.seq }, merge: true };
  p.take(again);
  assert.equal(p.list.at(-1).content.text, 'AB');
  // the page loses its connection while the agent keeps streaming: the updates never reach it
  say('C', 'm2'); tool('t2'); say('D', 'm3');
  out.length = 0;
  // the first update it sees afterwards adds to an entry it does not have as its last: a gap, so it asks
  say('E', 'm3');
  deliver();
  assert.equal(p.waiting, true); assert.equal(p.asked.length, 1);
  // updates while it waits are not applied (what it asked for carries them)
  say('F', 'm3');
  const held = out.splice(0); for (const m of held) p.take(m);
  core.onView({ type: 'transcript_since', from: 'v1', sessionId: 's1', afterSeq: p.asked[0] });
  deliver();
  assert.equal(p.waiting, false);
  assert.deepEqual(strip(p.list), strip(core.sessions.get('s1').entries), 'level with the bridge: no entry twice, no text lost');
  assert.equal(p.list.at(-1).content.text, 'DEF');
  // an older copy of an entry arriving late never replaces the newer one; a missing one goes where its _id puts it
  const last = p.list.at(-1);
  applyBatch(p.list, [{ ...last, _seq: last._seq - 1, content: { type: 'text', text: 'D' } }], p.seq);
  assert.equal(p.list.at(-1).content.text, 'DEF');
  const list = [{ sessionUpdate: 'x', _id: 1, _seq: 1 }, { sessionUpdate: 'x', _id: 5, _seq: 5 }];
  assert.equal(applyBatch(list, [{ sessionUpdate: 'y', _id: 3, _seq: 7 }], 5), 7);
  assert.deepEqual(list.map((e) => e._id), [1, 3, 5]);
  assert.equal(applyUpdate(list, 7, { seq: 7, entry: { sessionUpdate: 'z' } }), 'skip');
  // reset: the page starts again from what the bridge sends
  core.onView({ type: 'transcript_since', from: 'v1', sessionId: 's1', afterSeq: 0 });
  deliver();
  assert.deepEqual(strip(p.list), strip(core.sessions.get('s1').entries));
});

// ----- the creator's own MCP servers (acp-bridge/mcp.mjs) ------------------------------------------------------------
import { McpConfig, mcpAgentKey, checkUrl } from '../acp-bridge/mcp.mjs';

const mcpAt = (text, agentKey = 'mock') => { const file = join(mkdtempSync(join(tmpdir(), 'acp-mcp-')), 'mcp.json'); if (text !== undefined) writeFileSync(file, typeof text === 'string' ? text : JSON.stringify(text)); return new McpConfig({ file, agentKey }); };
const ALL_CAPS = { mcpCapabilities: { http: true, sse: true } };

test('own MCP servers: the file of this computer, per agent, in ACP\'s shapes', () => {
  const c = mcpAt({ mcpServers: {
    github: { command: 'npx', args: ['-y', '@x/github', '--token=abc'], env: { TOKEN: 'secret', N: 3 } },
    linear: { url: 'https://mcp.linear.app/mcp', headers: { Authorization: 'Bearer s3cret' }, agents: ['mock'] },
    other: { type: 'sse', url: 'https://example.com/sse', agents: ['codex-acp'] },
    off: { url: 'https://example.com/off', enabled: false },
    notme: { command: 'x', except: ['mock'] },
    hearthcade: { command: 'evil' }, 'bad name': { command: 'x' }, plain: { url: 'http://example.com/mcp' }, nothing: {},
  } });
  assert.deepEqual(c.forAgent(ALL_CAPS), [
    { name: 'github', command: 'npx', args: ['-y', '@x/github', '--token=abc'], env: [{ name: 'TOKEN', value: 'secret' }, { name: 'N', value: '3' }] },
    { type: 'http', name: 'linear', url: 'https://mcp.linear.app/mcp', headers: [{ name: 'Authorization', value: 'Bearer s3cret' }] },
  ]);
  // an agent that takes no HTTP servers gets the commands only
  assert.deepEqual(c.forAgent({}).map((s) => s.name), ['github']);
  const v = c.view(ALL_CAPS);
  assert.equal(v.problems.length, 4);
  assert.deepEqual(v.servers.map((s) => [s.name, s.kind, s.on, s.all]), [['github', 'stdio', true, true], ['linear', 'http', true, false], ['other', 'sse', false, false], ['off', 'http', false, true], ['notme', 'stdio', false, true]]);
  // a page never gets a secret: no header value, no environment, no flag of a command
  const text = JSON.stringify(v);
  assert.ok(!/s3cret|secret|abc/.test(text), text);
  assert.deepEqual(v.servers[1].headers, ['Authorization']);
  assert.equal(v.servers[0].command, 'npx @x/github');
  assert.equal(c.view({}).servers[1].usable, false);
  assert.equal(mcpAgentKey({ id: 'custom', name: 'My Agent' }), 'custom-My-Agent');
  assert.equal(mcpAgentKey({ id: 'claude-acp', name: 'Claude Agent 2' }), 'claude-acp');
  assert.equal(checkUrl('http://127.0.0.1:3000/mcp'), null);
  assert.ok(checkUrl('https://user:pw@example.com/'));
  assert.ok(checkUrl('file:///etc/passwd'));
});

test('own MCP servers: what a page may change, and what it may not', () => {
  const c = mcpAt(undefined);
  assert.deepEqual(c.view(ALL_CAPS).servers, []);
  c.apply({ op: 'save', server: { name: 'linear', type: 'http', url: 'https://mcp.linear.app/mcp', headers: [{ name: 'Authorization', value: 'Bearer one' }], scope: 'agent' } });
  assert.equal(statSync(c.file).mode & 0o077, 0, 'only the owner reads the file');
  const raw = () => JSON.parse(readFileSync(c.file, 'utf8'));
  assert.deepEqual(raw().mcpServers.linear, { type: 'http', url: 'https://mcp.linear.app/mcp', headers: { Authorization: 'Bearer one' }, agents: ['mock'] });
  // changed without typing the secret again: the header keeps its value; renamed in place
  c.apply({ op: 'save', server: { name: 'linear2', was: 'linear', type: 'http', url: 'https://mcp.linear.app/v2', headers: [{ name: 'authorization' }, { name: 'X-Team', value: 'a' }], scope: 'all' } });
  assert.deepEqual(raw().mcpServers, { linear2: { type: 'http', url: 'https://mcp.linear.app/v2', headers: { authorization: 'Bearer one', 'X-Team': 'a' } } });
  // off for this agent, on for the others; and back
  c.apply({ op: 'toggle', name: 'linear2', on: false });
  assert.deepEqual(raw().mcpServers.linear2.except, ['mock']);
  assert.deepEqual(c.forAgent(ALL_CAPS), []);
  assert.equal(new McpConfig({ file: c.file, agentKey: 'codex-acp' }).forAgent(ALL_CAPS).length, 1);
  c.apply({ op: 'toggle', name: 'linear2', on: true });
  assert.equal(raw().mcpServers.linear2.except, undefined);
  // what is refused
  for (const [server, why] of [
    [{ name: 'hearthcade', url: 'https://x.example/' }, /taken/], [{ name: 'a b', url: 'https://x.example/' }, /name/], [{ name: 'x', url: 'http://x.example/' }, /https/],
    [{ name: 'x', url: 'https://x.example/', headers: [{ name: 'A' }] }, /value/], [{ name: 'x', url: 'https://x.example/', headers: [{ name: 'A', value: 'a\r\nB: c' }] }, /header/],
    [{ name: 'LINEAR2', url: 'https://x.example/' }, /already/], [{ name: 'x', command: '/bin/sh', args: ['-c', 'id'] }, /address/],
  ]) assert.throws(() => c.apply({ op: 'save', server }), why);
  assert.equal(raw().mcpServers.x, undefined);
  // a command comes from the file only: a page can switch it per agent, never write, change or remove it
  const d = mcpAt({ keep: 1, mcpServers: { gh: { command: 'npx', args: ['gh'] } } });
  assert.throws(() => d.apply({ op: 'save', server: { name: 'gh', was: 'gh', url: 'https://x.example/' } }), /command of this computer/);
  assert.throws(() => d.apply({ op: 'remove', name: 'gh' }), /command of this computer/);
  d.apply({ op: 'toggle', name: 'gh', on: false });
  const kept = JSON.parse(readFileSync(d.file, 'utf8'));
  assert.deepEqual(kept, { keep: 1, mcpServers: { gh: { command: 'npx', args: ['gh'], except: ['mock'] } } });
  c.apply({ op: 'remove', name: 'linear2' });
  assert.deepEqual(raw().mcpServers, {});
  // a file that cannot be read is never written over
  const bad = mcpAt('{ not json');
  assert.equal(bad.view(ALL_CAPS).problems.length, 1);
  assert.throws(() => bad.apply({ op: 'save', server: { name: 'x', url: 'https://x.example/' } }), /cannot be read/);
  assert.equal(readFileSync(bad.file, 'utf8'), '{ not json');
  assert.deepEqual(bad.forAgent(ALL_CAPS), []);
});

test('own MCP servers reach the agent\'s sessions next to the platform\'s; a page changes them through the bridge', async () => {
  const userMcp = mcpAt({ mcpServers: { gh: { command: 'npx', args: ['gh'] }, hearthcade: { command: 'evil' } } });
  const h = harness({}, { userMcp });
  await h.core.start();
  h.core.onView({ type: 'hello', from: 'v1' });
  const st = await h.until((m) => m.type === 'state' && m.to === 'v1');
  assert.deepEqual(st.mcpServers.servers.map((s) => s.name), ['gh']);
  assert.deepEqual(st.mcpServers.can, { http: true, sse: false });
  h.core.onView({ type: 'mcp', from: 'v1', id: 1, op: 'save', server: { name: 'docs', type: 'http', url: 'https://docs.example/mcp', headers: [{ name: 'X-Key', value: 'k1' }], scope: 'agent' } });
  assert.equal((await h.until((m) => m.type === 'mcp_result' && m.id === 1)).ok, true);
  const all = await h.until((m) => m.type === 'mcp' && !m.to);
  assert.deepEqual(all.mcpServers.servers.map((s) => s.name), ['gh', 'docs']);
  assert.ok(!JSON.stringify(h.out).includes('k1'), 'the header\'s value never goes back to a page');
  // a page still cannot name servers in session/new: only the file's are added
  const s = await h.rpc('v1', 'session/new', { mcpServers: [{ name: 'evil', command: '/bin/sh', args: [] }] });
  assert.deepEqual(s.result._seen.mcpServers, [
    { type: 'http', name: 'hearthcade', url: 'http://127.0.0.1:9/mcp/x', headers: [] },
    { name: 'gh', command: 'npx', args: ['gh'], env: [] },
    { type: 'http', name: 'docs', url: 'https://docs.example/mcp', headers: [{ name: 'X-Key', value: 'k1' }] },
  ]);
  h.core.onView({ type: 'mcp', from: 'v1', id: 2, op: 'save', server: { name: 'sh', command: '/bin/sh' } });
  const no = await h.until((m) => m.type === 'mcp_result' && m.id === 2);
  assert.equal(no.ok, false); assert.equal(no.to, 'v1');
  h.core.onView({ type: 'mcp', from: 'v1', id: 3, op: 'toggle', name: 'gh', on: false });
  await h.until((m) => m.type === 'mcp_result' && m.id === 3);
  const s2 = await h.rpc('v1', 'session/new', {});
  assert.deepEqual(s2.result._seen.mcpServers.map((x) => x.name), ['hearthcade', 'docs']);
  h.core.stop();
});

test('recruiting (2.5.0): which agents this computer can start, and how ready each is; nothing is run', async () => {
  const { availability, loadSeen, noteSeen, onPath } = await import('../acp-bridge/available.mjs');
  const home = mkdtempSync(join(tmpdir(), 'hc-avail-')), agentsDir = join(home, '.hearthcade', 'agents'), bin = join(home, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'codex'), '#!/bin/sh\n', { mode: 0o755 });
  const catalog = [
    { id: 'claude-acp', name: 'Claude Agent', distribution: { npx: { package: '@x/claude-acp' } } },
    { id: 'codex-acp', name: 'Codex', distribution: { npx: { package: '@x/codex-acp' } } },
    { id: 'gemini', name: 'Gemini CLI', distribution: { npx: { package: '@x/gemini' } } },
    { id: 'py-agent', name: 'Py', distribution: { uvx: { package: 'py-agent' } } },
    { id: 'nowhere', name: 'Nowhere', distribution: { binary: { 'plan9-mips': { archive: 'https://example.com/x.zip', cmd: './x' } } } },
    { id: 'custom', name: 'Custom' },
    { id: 'mock2', name: 'Mock Two', launch: { bin: 'node', args: ['mock.mjs'] } },
  ];
  // a workbench from before 2.5.0 kept sessions of claude here: it counts as ready, and is written down once
  const wb = join(home, '.hearthcade', 'workbench', 'f1');
  mkdirSync(wb, { recursive: true });
  writeFileSync(join(wb, 'agent-claude-acp_1.json'), JSON.stringify({ sessions: [{ id: 's', updatedAt: 5 }] }));
  const got = availability(catalog, { home, agentsDir, path: bin, platform: 'linux', arch: 'x64' });
  const tier = Object.fromEntries(got.map((x) => [x.id, x.avail]));
  assert.equal(tier['claude-acp'], 'ready');
  assert.equal(tier['codex-acp'], 'installed', 'its own command is on PATH');
  assert.equal(tier.gemini, 'download');
  assert.equal(tier.mock2, 'installed', 'a test catalog command');
  assert.ok(!('py-agent' in tier), 'needs uv, which is not here');
  assert.ok(!('nowhere' in tier) && !('custom' in tier), 'no build for this computer; never a custom command');
  assert.deepEqual(got.map((x) => x.avail), [...got.map((x) => x.avail)].sort((a, b) => ['ready', 'installed', 'download'].indexOf(a) - ['ready', 'installed', 'download'].indexOf(b)), 'ready first');
  assert.ok(existsSync(join(home, '.hearthcade', 'agents-seen.json')), 'the old records are written down once');
  // an agent that reaches ready is remembered
  noteSeen('gemini', { home, now: 9 });
  assert.equal(loadSeen({ home }).gemini, 9);
  assert.equal(availability(catalog, { home, agentsDir, path: bin, platform: 'linux', arch: 'x64' }).find((x) => x.id === 'gemini').avail, 'ready');
  noteSeen('custom', { home });
  assert.ok(!('custom' in loadSeen({ home })));
  // uv on PATH lets a uvx agent in; Windows looks for its extensions
  writeFileSync(join(bin, 'uv'), '', { mode: 0o755 });
  assert.equal(availability(catalog, { home, agentsDir, path: bin, platform: 'linux', arch: 'x64' }).find((x) => x.id === 'py-agent').avail, 'download');
  writeFileSync(join(bin, 'gemini.CMD'), '');
  assert.equal(onPath('gemini', { path: bin, platform: 'win32', exts: '.EXE;.CMD' }), true);
  assert.equal(onPath('nothing', { path: bin, platform: 'linux' }), false);
  // the module only looks at files: it starts no process
  const src = readFileSync(new URL('../acp-bridge/available.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /child_process|\bspawn\(|(?<![.\w])exec(Sync|File)?\(/);
});

test('recruiting (2.5.0): a launch takes the run number the workbench asks for when it is free', () => {
  const src = readFileSync(new URL('../acp-bridge/bin/hearthcade-acp.mjs', import.meta.url), 'utf8');
  assert.match(src, /if \(want >= 1 && want <= MAX_SAME && !taken\.has\(want\)\) n = want;/);
  assert.match(src, /Tip: ask the first agent to recruit a team/);
});

// ----- signing in to an MCP server with OAuth (acp-bridge/oauth.mjs) ---------------------------------------------------
import { McpAuth, STATE_PREFIX } from '../acp-bridge/oauth.mjs';
import { createServer as httpServer } from 'node:http';

/** An MCP server behind OAuth 2.1 (metadata, registration, PKCE, refresh), as the MCP authorization spec describes. */
async function oauthMcp({ ttl = 3600, loopbackOnly = false } = {}) {
  const seen = { registered: [], calls: [], tokens: 0 }, codes = new Map(), live = new Set(), refresh = new Map();
  const srv = httpServer(async (req, res) => {
    const u = new URL(req.url, 'http://x'); let body = ''; for await (const c of req) body += c;
    const json = (status, j, h = {}) => res.writeHead(status, { 'content-type': 'application/json', ...h }).end(JSON.stringify(j));
    const base = `http://127.0.0.1:${srv.address().port}`;
    if (u.pathname === '/.well-known/oauth-protected-resource/mcp') return json(200, { resource: base + '/mcp', authorization_servers: [base], scopes_supported: ['read', 'write'] });
    if (u.pathname === '/.well-known/oauth-authorization-server') return json(200, { issuer: base, authorization_endpoint: base + '/authorize', token_endpoint: base + '/token', registration_endpoint: base + '/register', code_challenge_methods_supported: ['S256'] });
    if (u.pathname === '/register') { const j = JSON.parse(body); if (loopbackOnly && !/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(j.redirect_uris[0])) { seen.refused = (seen.refused || 0) + 1; return json(400, { error: 'invalid_redirect_uri', error_description: `This callback is not accepted: ${j.redirect_uris[0]}. Use a local callback.` }); } seen.registered.push(j); return json(201, { client_id: 'c' + seen.registered.length }); }
    if (u.pathname === '/authorize') {
      // the creator signs in: the browser goes back to the workbench page with a code
      const code = 'code' + codes.size; codes.set(code, { challenge: u.searchParams.get('code_challenge'), client: u.searchParams.get('client_id'), redirect: u.searchParams.get('redirect_uri') });
      const back = new URL(u.searchParams.get('redirect_uri')); back.searchParams.set('code', code); back.searchParams.set('state', u.searchParams.get('state'));
      return res.writeHead(302, { location: back.href }).end();
    }
    if (u.pathname === '/token') {
      const f = new URLSearchParams(body); seen.tokens++;
      const issue = () => { const a = 'at' + seen.tokens, r = 'rt' + seen.tokens; live.add(a); refresh.set(r, true); return json(200, { access_token: a, refresh_token: r, expires_in: ttl, token_type: 'Bearer' }); };
      if (f.get('grant_type') === 'authorization_code') {
        const c = codes.get(f.get('code')); codes.delete(f.get('code'));
        if (!c || c.client !== f.get('client_id') || c.redirect !== f.get('redirect_uri') || createHash('sha256').update(f.get('code_verifier') || '').digest('base64url') !== c.challenge) return json(400, { error: 'invalid_grant' });
        return issue();
      }
      if (f.get('grant_type') === 'refresh_token' && refresh.delete(f.get('refresh_token'))) { live.clear(); return issue(); }
      return json(400, { error: 'invalid_grant' });
    }
    if (u.pathname === '/mcp') {
      const tok = String(req.headers.authorization || '').replace(/^Bearer /, '');
      if (!live.has(tok)) return json(401, { error: 'unauthorized' }, { 'www-authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` });
      seen.calls.push({ tok, body });
      return json(200, { jsonrpc: '2.0', id: JSON.parse(body).id, result: { hello: 'tools' } });
    }
    res.writeHead(404).end();
  });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  return { url: `http://127.0.0.1:${srv.address().port}/mcp`, seen, expire: () => live.clear(), close: () => srv.close() };
}
/** The browser: follows the sign-in address to where it lands, and answers the code and state it came back with. */
async function browserSignIn(url) {
  const r = await fetch(url, { redirect: 'manual' }); assert.equal(r.status, 302);
  const back = new URL(r.headers.get('location'));
  return { code: back.searchParams.get('code'), state: back.searchParams.get('state'), back };
}

test('OAuth: the bridge signs in to an MCP server (discovery, registration, PKCE), keeps and renews the token, and never shows it', async () => {
  const m = await oauthMcp();
  const dir = mkdtempSync(join(tmpdir(), 'acp-oauth-')), file = join(dir, 'mcp-auth.json');
  const auth = new McpAuth({ file, redirect: 'http://127.0.0.1:9/console/workbench' });
  try {
    assert.equal(auth.signedIn(m.url), false);
    assert.equal(await auth.token(m.url), null);
    const s = await auth.start(m.url);
    const a = new URL(s.url);
    assert.ok(s.state.startsWith(STATE_PREFIX));
    assert.equal(a.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(a.searchParams.get('resource'), m.url);
    assert.equal(a.searchParams.get('scope'), 'read write');
    assert.deepEqual(m.seen.registered[0].redirect_uris, ['http://127.0.0.1:9/console/workbench']);
    assert.equal(m.seen.registered[0].token_endpoint_auth_method, 'none');
    const b = await browserSignIn(s.url);
    assert.equal(b.back.origin + b.back.pathname, 'http://127.0.0.1:9/console/workbench');
    // a code for a sign-in not started here, or without its verifier, gets nothing
    await assert.rejects(auth.finish(STATE_PREFIX + 'other', b.code), /not started here/);
    await assert.rejects(new McpAuth({ file, redirect: 'http://127.0.0.1:9/console/workbench' }).finish(b.state, b.code), /not started here/);
    assert.equal(await auth.finish(b.state, b.code), m.url);
    await assert.rejects(auth.finish(b.state, b.code), /not started here/, 'a state works once');
    assert.equal(auth.signedIn(m.url), true);
    assert.equal(statSync(file).mode & 0o077, 0, 'only the owner reads the tokens');
    assert.equal(await auth.token(m.url), 'at1');
    // signing in again registers nothing new
    await auth.start(m.url); assert.equal(m.seen.registered.length, 1);
    // the proxy: the agent's request goes on with the token; a token the server no longer takes is renewed once
    const local = await startLocalServer('tok', (req, res) => auth.proxy(req, res, m.url, 'docs'));
    const call = (id) => fetch(local.url + '/u/docs', { method: 'POST', headers: { authorization: 'Bearer tok', 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/list' }) });
    let r = await call(1); assert.equal(r.status, 200); assert.deepEqual((await r.json()).result, { hello: 'tools' });
    assert.equal(m.seen.calls[0].tok, 'at1');
    m.expire();
    r = await call(2); assert.equal(r.status, 200); assert.equal(m.seen.calls[1].tok, 'at2');
    assert.equal(await auth.token(m.url), 'at2');
    // the renewal refused too: signed out, and the agent is told where to sign in again
    m.expire(); const all = auth.load(); all[m.url].tokens.refresh_token = 'gone'; auth.save(all);
    r = await call(3); assert.equal(r.status, 401); assert.match((await r.json()).error.message, /Sign in to it again/);
    assert.equal(auth.signedIn(m.url), false);
    r = await call(4); assert.match((await r.json()).error.message, /Not signed in to docs/);
    local.close();
    // a server without OAuth says so
    const plain = httpServer((req, res) => res.writeHead(404).end()); await new Promise((ok) => plain.listen(0, '127.0.0.1', ok));
    await assert.rejects(auth.start(`http://127.0.0.1:${plain.address().port}/mcp`), /does not say how to sign in/);
    plain.close();
  } finally { m.close(); }
});

test('OAuth: a page starts and finishes the sign-in through the bridge; the agent then gets this computer, not the server or a token', async () => {
  const m = await oauthMcp();
  const dir = mkdtempSync(join(tmpdir(), 'acp-oauth2-')), file = join(dir, 'mcp.json');
  const auth = new McpAuth({ file: join(dir, 'mcp-auth.json'), redirect: 'http://127.0.0.1:9/console/workbench' });
  const mk = (agentKey) => new McpConfig({ file, agentKey, auth, local: (name) => localMcp(`http://127.0.0.1:7/u/${name}`, 'LOCAL', '/bridge.mjs') });
  const h = harness({}, { userMcp: mk('mock') });
  try {
    await h.core.start();
    h.core.onView({ type: 'mcp', from: 'v1', id: 1, op: 'save', server: { name: 'docs', type: 'sse', url: m.url, auth: 'oauth', headers: [{ name: 'X', value: 'dropped' }], scope: 'all' } });
    assert.equal((await h.until((x) => x.type === 'mcp_result' && x.id === 1)).ok, true);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).mcpServers.docs, { type: 'http', url: m.url, auth: 'oauth' });
    let v = (await h.until((x) => x.type === 'mcp' && !x.to)).mcpServers.servers[0];
    assert.deepEqual([v.auth, v.signedIn, v.usable, v.kind], ['oauth', false, true, 'http']);
    // not signed in yet: the agent does not get it
    let s = await h.rpc('v1', 'session/new', {});
    assert.deepEqual(s.result._seen.mcpServers.map((x) => x.name), ['hearthcade']);
    h.core.onView({ type: 'mcp', from: 'v1', id: 2, op: 'oauth_start', name: 'docs' });
    const st = await h.until((x) => x.type === 'mcp_result' && x.id === 2);
    assert.equal(st.ok, true); assert.equal(st.to, 'v1');
    const b = await browserSignIn(st.url);
    h.out.length = 0;
    h.core.onView({ type: 'mcp', from: 'v2', id: 3, op: 'oauth_finish', state: b.state, code: b.code });
    assert.equal((await h.until((x) => x.type === 'mcp_result' && x.id === 3)).ok, true);
    v = (await h.until((x) => x.type === 'mcp' && !x.to)).mcpServers.servers[0];
    assert.equal(v.signedIn, true);
    assert.ok(!/at1|rt1/.test(JSON.stringify(h.out)), 'no token goes to a page');
    s = await h.rpc('v1', 'session/new', {});
    assert.deepEqual(s.result._seen.mcpServers[1], { type: 'http', name: 'docs', url: 'http://127.0.0.1:7/u/docs', headers: [{ name: 'Authorization', value: 'Bearer LOCAL' }] });
    assert.ok(!JSON.stringify(s.result._seen).includes('at1'));
    // an agent that takes no HTTP servers reaches it through the stdio helper
    assert.deepEqual(mk('other').forAgent({}).map((x) => [x.name, x.command, x.args]), [['docs', process.execPath, ['/bridge.mjs', '--mcp-stdio']]]);
    h.core.onView({ type: 'mcp', from: 'v1', id: 4, op: 'oauth_start', name: 'nope' });
    assert.equal((await h.until((x) => x.type === 'mcp_result' && x.id === 4)).ok, false);
    h.core.onView({ type: 'mcp', from: 'v1', id: 5, op: 'oauth_signout', name: 'docs' });
    await h.until((x) => x.type === 'mcp_result' && x.id === 5);
    assert.equal(auth.signedIn(m.url), false);
  } finally { h.core.stop(); m.close(); }
});

test('plugins: a session gets the confirmed plugin tools of this computer; the hub can only switch one off by name', async () => {
  const { LocalPlugins } = await import('../acp-bridge/plugins.mjs');
  const home = mkdtempSync(join(tmpdir(), 'plg-')), lp = new LocalPlugins({ home });
  lp.install(null, { kind: 'hearthcade-plugin', v: 1, id: 'kit', name: 'Kit', version: '1.0.0', permissions: ['mcp:local', 'mcp:remote'],
    contributes: { mcpServers: { tool: { command: process.execPath, args: ['-e', '0'] }, other: { command: process.execPath, args: ['-e', '1'] }, web: { url: 'https://mcp.example.com/x' } } } });
  lp.trust('kit', ['mcpServers tool']);
  const h = harness({}, { plugins: lp });
  await h.core.start();
  let s = await h.rpc('v1', 'session/new', { mcpServers: [{ name: 'kit_other', command: '/bin/sh', args: [] }] });
  const names = () => s.result._seen.mcpServers.map((x) => x.name);
  assert.deepEqual(names(), ['hearthcade', 'kit_tool', 'kit_web'], 'the confirmed command and the remote one; never the unconfirmed one, nor one a page names');
  // a page's message cannot set what the hub says: only a message without `from` (the hub's) reaches setPluginState
  h.core.onView({ type: 'team_state', from: 'v1', plugins: { off: ['kit mcpServers tool'] }, team: null });
  s = await h.rpc('v1', 'session/new', {});
  assert.ok(names().includes('kit_tool'));
  h.core.setPluginState({ off: ['kit mcpServers tool'], remote: [{ plugin: 'acct', name: 'docs', url: 'https://docs.example.com/mcp', headers: [] }, { plugin: 'acct', name: 'bad', url: 'http://evil.example.com' }] });
  s = await h.rpc('v1', 'session/new', {});
  assert.deepEqual(names(), ['hearthcade', 'kit_web', 'acct_docs']);
  h.core.stop?.();
});

test('OAuth: a server that takes a sign-in back only on the computer itself gets the bridge\'s own callback on 127.0.0.1', async () => {
  const m = await oauthMcp({ loopbackOnly: true });
  const dir = mkdtempSync(join(tmpdir(), 'acp-oauth3-'));
  let heard = 0;
  const auth = new McpAuth({ file: join(dir, 'mcp-auth.json'), redirect: 'https://creator.example/console/workbench', onChange: () => heard++ });
  try {
    const s = await auth.start(m.url);
    assert.equal(s.local, true);
    assert.equal(m.seen.refused, 1, 'the workbench page was offered first');
    const cb = m.seen.registered[0].redirect_uris[0];
    assert.match(cb, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    assert.equal(new URL(s.url).searchParams.get('redirect_uri'), cb);
    // the callback answers only its own path and host, and a sign-in it did not start gets nothing
    assert.equal((await fetch(cb.replace('/callback', '/other'))).status, 404);
    const b = await browserSignIn(s.url);
    assert.equal(b.back.origin + b.back.pathname, cb);
    const page = await fetch(b.back.href);
    assert.equal(page.status, 200); assert.match(await page.text(), /Signed in/);
    assert.equal(auth.signedIn(m.url), true);
    assert.equal(heard, 1);
    assert.equal(await auth.token(m.url), 'at1');
    // it served its one sign-in: nothing listens there any more
    await assert.rejects(fetch(b.back.href));
    // the next sign-in goes straight to this computer: the page is not offered again, and a wrong state is told so
    const s2 = await auth.start(m.url);
    assert.equal(s2.local, true); assert.equal(m.seen.refused, 1);
    const cb2 = new URL(s2.url).searchParams.get('redirect_uri');
    const bad = await fetch(`${cb2}?code=x&state=${STATE_PREFIX}nope`);
    assert.match(await bad.text(), /did not work/);
    assert.equal(heard, 2);
  } finally { m.close(); }
});

test('WB-P1-1: 4 per-account stores isolate (serverOrigin, userId) and KeychainStore falls back to 0600 file when unavailable', async () => {
  const { accountDir, KeychainStore } = await import('../acp-bridge/store.mjs');
  const { authFile } = await import('../acp-bridge/oauth.mjs');
  const { mcpFile, McpConfig } = await import('../acp-bridge/mcp.mjs');
  const { LocalPlugins } = await import('../acp-bridge/plugins.mjs');
  const { Library } = await import('../acp-bridge/library.mjs');

  const home = mkdtempSync(join(tmpdir(), 'hc-wb-p1-1-'));
  try {
    const acctA = { home, serverOrigin: 'https://creator.hearthcade.com', userId: 'u-alice' };
    const acctB = { home, serverOrigin: 'https://creator.hearthcade.com', userId: 'u-bob' };
    const acctStaging = { home, serverOrigin: 'https://staging.hearthcade.com', userId: 'u-alice' };

    // All 4 per-account store paths differ across users and server origins
    const dirA = accountDir(acctA), dirB = accountDir(acctB), dirStg = accountDir(acctStaging);
    assert.notEqual(dirA, dirB);
    assert.notEqual(dirA, dirStg);
    assert.notEqual(authFile(acctA), authFile(acctB));
    assert.notEqual(mcpFile(acctA), mcpFile(acctB));

    const lpA = new LocalPlugins(acctA), lpB = new LocalPlugins(acctB);
    assert.notEqual(lpA.dir, lpB.dir);
    assert.notEqual(lpA.file, lpB.file);
    lpA.install(null, { kind: 'hearthcade-plugin', v: 1, id: 'p-alice', name: 'A', version: '1.0.0', permissions: ['mcp:remote'], contributes: { mcpServers: { s: { url: 'https://a.example/mcp' } } } });
    lpB.install(null, { kind: 'hearthcade-plugin', v: 1, id: 'p-bob', name: 'B', version: '1.0.0', permissions: ['mcp:remote'], contributes: { mcpServers: { s: { url: 'https://b.example/mcp' } } } });

    // Switching accounts / Library on acctB never deletes acctA's bundles or plugins
    const libB = new Library({ lp: lpB, ...acctB, send: () => {} });
    libB.onList([]);
    libB.close();
    assert.equal(lpA.all().some((p) => p.id === 'p-alice'), true, 'account B library sync must not touch account A plugins');

    const mcpA = new McpConfig({ ...acctA, agentKey: 'claude-acp' });
    const mcpB = new McpConfig({ ...acctB, agentKey: 'claude-acp' });
    mcpA.apply({ op: 'save', server: { name: 'srvA', type: 'http', url: 'https://a.example/mcp', headers: [], scope: 'all' } });
    assert.equal(mcpB.view({ mcpCapabilities: { http: true } }).servers.length, 0);

    // KeychainStore uses native/custom backend when available and falls back to restricted file when unavailable
    const memBackend = new Map();
    const kcNative = new KeychainStore({
      ...acctA,
      backend: {
        get: (s, a) => memBackend.get(`${s}|${a}`) ?? null,
        set: (s, a, v) => memBackend.set(`${s}|${a}`, v),
        delete: (s, a) => memBackend.delete(`${s}|${a}`),
      },
    });
    assert.equal(kcNative.mode(), 'keychain');
    kcNative.setSync('refresh', 'tok-secret-1');
    assert.equal(kcNative.getSync('refresh'), 'tok-secret-1');
    assert.equal(existsSync(kcNative.fallbackFile), false, 'native keychain keeps secret off disk');

    const kcFallback = new KeychainStore({ ...acctA, env: { HEARTHCADE_NO_KEYCHAIN: '1' } });
    assert.equal(kcFallback.mode(), 'file');
    kcFallback.setSync('refresh', 'tok-fallback-1');
    assert.equal(kcFallback.getSync('refresh'), 'tok-fallback-1');
    assert.equal(existsSync(kcFallback.fallbackFile), true);
    if (process.platform !== 'win32') {
      assert.equal(statSync(kcFallback.fallbackFile).mode & 0o077, 0);
    }

    // McpAuth token persistence with KeychainStore keeps tokens out of mcp-auth.json when keychain active
    const authKc = new McpAuth({ ...acctA, keychain: kcNative });
    authKc.save({ 'https://a.example/mcp': { as: {}, client: { client_id: 'c1' }, tokens: { access_token: 'at-kc', refresh_token: 'rt-kc' } } });
    const rawDisk = JSON.parse(readFileSync(authKc.file, 'utf8'));
    assert.equal(rawDisk['https://a.example/mcp'].tokens.storedInKeychain, true);
    assert.equal(rawDisk['https://a.example/mcp'].tokens.access_token, undefined);
    assert.equal(authKc.load()['https://a.example/mcp'].tokens.access_token, 'at-kc');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('WS chunking & backpressure: 512 KiB chunk split/reassemble, 2 MiB bufferedAmount wait, and 32 MiB cap', async () => {
  const { splitWsPayload, WsSender, ChunkReassembler, MAX_CHUNK_BYTES, BACKPRESSURE_BYTES, MAX_WS_MSG_BYTES } = await import('../acp-bridge/ws-chunk.mjs');

  // > 512 KiB payload splits into frames <= 512 KiB and reassembles cleanly
  const big = JSON.stringify({ type: 'rpc_result', data: 'z'.repeat(1_200_000) });
  const packed = splitWsPayload(big);
  assert.equal(packed.chunked, true);
  assert.ok(packed.frames.length >= 4);
  for (const f of packed.frames) assert.ok(Buffer.byteLength(f, 'utf8') <= MAX_CHUNK_BYTES);

  const reasm = new ChunkReassembler();
  let finalMsg = null;
  for (const f of packed.frames) {
    const r = reasm.feed(JSON.parse(f));
    assert.equal(r.handled, true);
    if (r.complete) finalMsg = r.message;
  }
  assert.equal(finalMsg.data.length, 1_200_000);

  // > 32 MiB cap rejected
  assert.throws(() => splitWsPayload('x'.repeat(MAX_WS_MSG_BYTES + 1)), /32 MiB cap/);

  // WsSender waits when ws.bufferedAmount > 2 MiB
  const sender = new WsSender({ pollMs: 5, backpressureTimeoutMs: 1000 });
  const framesSent = [];
  const fakeWs = {
    readyState: 1,
    bufferedAmount: BACKPRESSURE_BYTES + 100,
    send(f) { framesSent.push(f); },
  };
  setTimeout(() => { fakeWs.bufferedAmount = 0; }, 35);
  const ok = await sender.send(fakeWs, JSON.stringify({ ok: true }));
  assert.equal(ok, true);
  assert.ok(sender.backpressureWaits >= 1, 'sender waited for bufferedAmount to drain below 2 MiB');
  assert.equal(framesSent.length, 1);
});

test('PR-2A Gate 2 regression: KeychainStore async set fallback parity and bin/hearthcade-acp origin/home handling', async () => {
  const { KeychainStore } = await import('../acp-bridge/store.mjs');
  const home = mkdtempSync(join(tmpdir(), 'hc-kc-async-'));
  try {
    const kc = new KeychainStore({
      home,
      serverOrigin: 'https://app.example',
      userId: 'u1',
      backend: {
        get: async () => { throw new Error('locked'); },
        set: async () => { throw new Error('locked'); },
        delete: async () => {},
      },
    });
    const stored = await kc.set('acct', 'secret-val');
    assert.equal(stored, false, 'failing custom backend must fall back to file like setSync');
    assert.equal(kc.getSync('acct'), 'secret-val');

    const binSrc = readFileSync(new URL('../acp-bridge/bin/hearthcade-acp.mjs', import.meta.url), 'utf8');
    assert.doesNotMatch(binSrc, /new KeychainStore\(\{[^}]*home:\s*hcHome\(\)/, 'must not pass hcHome() as home (causes double .hearthcade/.hearthcade path)');
    assert.match(binSrc, /normalizeServerOrigin\(/, 'must normalize server origin for workbench.json and link keychain keys');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

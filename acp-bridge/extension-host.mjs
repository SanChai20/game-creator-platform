#!/usr/bin/env node
// The process a plugin's extension module runs in (design 13.3): never the bridge's own, so a module that crashes or
// hangs takes nothing else down. Two ways to start it:
//
//   node extension-host.mjs <module>          started by the bridge (child_process.fork): it answers the bridge's
//                                             events and commands over the IPC channel and pushes views
//   node extension-host.mjs --mcp <module>    started by an agent as one of its MCP servers: it serves the tools the
//                                             module registered, over MCP on standard input and output
//
// The module is an ES module whose default export (or `activate`) is called with `hc`:
//
//   export default function (hc) {
//     hc.on('task.submitted', async (e) => (e.task.files.some((f) => f.endsWith('.psd')) ? { block: 'No .psd files.' } : undefined), { kind: 'gate' });
//     hc.on('task.approved', (e) => ({ ok: true, output: 'Logged.' }));          // check (the default): { ok, output }
//     hc.on('session.started', () => 'Sprites are 32x32.');                       // context (the default here): a string
//     hc.registerTool({ name: 'palette', description: '…', parameters: { type: 'object', properties: {} }, execute: async (args) => 'text or { content, _meta }' });
//     hc.registerCommand({ name: 'sprite', title: 'New sprite', description: '…', run: async (input) => 'text for the message box' });
//     hc.setView('palette', { title: 'Palette', fields: [{ label: 'Colours', value: '16' }] });
//     await hc.state.set('count', 1); await hc.state.get('count');
//   }
//
// What it may return is what hooks may do (design 12.6): report, stop a step with a reason, add text, draw a card, put
// text in the message box. It runs with the creator's own rights on this computer, as every confirmed command does.
import { pathToFileURL } from 'node:url';
import { readFileSync, writeFileSync, mkdirSync, renameSync, lstatSync } from 'node:fs';
import { join, dirname, isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';
import { readFolderFile } from './files.mjs';
import { contentHash } from './plugins.mjs';

export const STATE_MAX = 64 * 1024, MAX_TOOLS = 20, MAX_COMMANDS = 20, MAX_VIEWS = 10;
/** The events an extension may listen to and the kinds each takes (plugins.mjs HOOK_KINDS has the same). */
export const EVENT_KINDS = {
  'session.started': ['context'], 'task.dispatching': ['gate', 'context'], 'task.submitted': ['check', 'gate'],
  'task.approved': ['check'], 'task.failed': ['check'], 'turn.ended': ['check'],
};
/** The kind a handler has when `hc.on` names none: context where the event takes no check, else check. */
export const defaultKind = (event) => (EVENT_KINDS[event]?.includes('check') ? 'check' : EVENT_KINDS[event]?.[0]);
const NAME = /^[A-Za-z0-9_-]{1,64}$/;

/** The settings the bridge passed (HEARTHCADE_SETTINGS), or none. */
export function readSettings(env = process.env) {
  try { const v = JSON.parse(env.HEARTHCADE_SETTINGS || '{}'); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { return {}; }
}
const stateQueues = new Map();
function serializeStateOp(plugin, fn) {
  const k = String(plugin || 'plugin');
  const prev = stateQueues.get(k) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  stateQueues.set(k, next.catch(() => {}));
  return next;
}

/** The `hc` a module gets. `send` reports to whoever started this process; `folder` is the game folder. */
export function makeApi({ plugin, folder, send, settings = readSettings() }) {
  const handlers = new Map(), tools = new Map(), commands = new Map(), views = new Map();
  const stateFile = join(folder || process.cwd(), '.hearthcade', 'plugin-state', `${plugin}.json`);
  const readState = () => { try { return JSON.parse(readFileSync(stateFile, 'utf8')) || {}; } catch { return {}; } };
  const log = (level) => (...a) => send({ type: 'log', level, text: a.map((x) => (typeof x === 'string' ? x : (() => { try { return JSON.stringify(x); } catch { return String(x); } })())).join(' ').slice(0, 2000) });
  const resolveWorkspaceRel = (relPath) => {
    const p = String(relPath ?? '').trim();
    if (p === '' || p === '.' || p === './') return '';
    if (/[\0\r\n]/.test(p) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(p) || isAbsolute(p) || /^[a-z]:/i.test(p)) {
      throw new Error('Only paths inside the project folder are allowed (no "..", NUL, or absolute paths).');
    }
    return p;
  };
  const hc = {
    plugin, folder,
    /** The plugin's settings (design 14.3): the account's values, and its secret ones set on this computer. Read only;
     *  a change starts the module again with the new values. */
    settings: Object.freeze({ ...settings }),
    on(event, fn, o = {}) {
      const kind = o?.kind ?? defaultKind(event);
      if (!EVENT_KINDS[event]) throw new Error(`hc.on: no event "${event}". The events: ${Object.keys(EVENT_KINDS).join(', ')}.`);
      if (!EVENT_KINDS[event].includes(kind)) throw new Error(`hc.on: "${kind}" handlers do not run on ${event} (it takes ${EVENT_KINDS[event].join(', ')}).`);
      if (typeof fn !== 'function') throw new Error('hc.on needs a function.');
      const k = `${event} ${kind}`;
      if (!handlers.has(k)) handlers.set(k, []);
      handlers.get(k).push(fn);
    },
    registerTool(t) {
      if (!t || !NAME.test(String(t.name)) || typeof t.execute !== 'function') throw new Error('registerTool needs a name (letters, digits, _ and -) and an execute function.');
      if (tools.size >= MAX_TOOLS && !tools.has(t.name)) throw new Error(`At most ${MAX_TOOLS} tools.`);
      tools.set(t.name, { name: t.name, description: String(t.description || '').slice(0, 1000), inputSchema: t.parameters && typeof t.parameters === 'object' ? t.parameters : { type: 'object', properties: {} }, execute: t.execute });
    },
    registerCommand(c) {
      if (!c || !NAME.test(String(c.name)) || typeof c.run !== 'function') throw new Error('registerCommand needs a name (letters, digits, _ and -) and a run function.');
      if (commands.size >= MAX_COMMANDS && !commands.has(c.name)) throw new Error(`At most ${MAX_COMMANDS} commands.`);
      commands.set(c.name, { name: c.name, title: String(c.title || c.name).slice(0, 60), description: String(c.description || '').slice(0, 160), run: c.run });
      send({ type: 'commands', commands: [...commands.values()].map(({ run, ...x }) => x) });
    },
    setView(id, card) {
      if (!NAME.test(String(id))) return;
      if (!views.has(id) && views.size >= MAX_VIEWS) return;
      views.set(id, card ?? null);
      send({ type: 'view', id, card: card ?? null });
    },
    files: {
      async read(relPath = '') {
        const cleanPath = resolveWorkspaceRel(relPath);
        return readFolderFile(folder || process.cwd(), cleanPath, { forPluginUi: true });
      },
      async list(relPath = '') {
        const cleanPath = resolveWorkspaceRel(relPath);
        const r = await readFolderFile(folder || process.cwd(), cleanPath, { forPluginUi: true });
        if (r.kind !== 'dir') throw new Error('That path is not a folder.');
        return r;
      },
    },
    state: {
      async get(key) {
        return serializeStateOp(plugin, async () => {
          const s = readState();
          return key === undefined ? s : s[key];
        });
      },
      async set(key, value) {
        return serializeStateOp(plugin, async () => {
          const s = readState();
          if (value === undefined) delete s[key]; else s[key] = value;
          const text = JSON.stringify(s);
          if (text.length > STATE_MAX) throw new Error(`The plugin's state would pass ${STATE_MAX / 1024} KB.`);
          mkdirSync(dirname(stateFile), { recursive: true, mode: 0o700 });
          const tmp = `${stateFile}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
          writeFileSync(tmp, text, { mode: 0o600 }); renameSync(tmp, stateFile);
        });
      },
    },
    log: log('info'),
  };
  return { hc, handlers, tools, commands, views, log };
}

/** Runs the handlers of one event as `kind` asks: a gate's first { block }, context's strings, a check's { ok, output }. */
export async function dispatch(handlers, event, kind, payload) {
  const list = handlers.get(`${event} ${kind}`) || [];
  if (kind === 'gate') {
    for (const fn of list) { const r = await fn(payload); if (r && typeof r === 'object' && r.block) return { block: String(r.block).slice(0, 2000) }; }
    return { block: null };
  }
  if (kind === 'context') {
    const out = [];
    for (const fn of list) { const r = await fn(payload); if (typeof r === 'string' && r.trim()) out.push(r.slice(0, 4000)); }
    return { context: out.join('\n\n').slice(0, 4000) };
  }
  const checks = [];
  for (const fn of list) { const r = await fn(payload); if (r && typeof r === 'object' && typeof r.ok === 'boolean') checks.push({ ok: r.ok, output: String(r.output || '').slice(0, 2000) }); }
  return { checks };
}

async function load(module, api) {
  if (lstatSync(module).isSymbolicLink()) throw new Error('Extension module is a symbolic link.');
  const expectedDigest = String(process.env.HEARTHCADE_EXT_DIGEST || '').trim();
  if (expectedDigest) {
    const actual = contentHash(readFileSync(module));
    if (actual !== expectedDigest) throw new Error('Extension module changed after verification (digest mismatch).');
  }
  const m = await import(pathToFileURL(module).href);
  const activate = typeof m.default === 'function' ? m.default : typeof m.activate === 'function' ? m.activate : null;
  if (!activate) throw new Error('The module exports no function: export default function (hc) { … }.');
  await activate(api.hc);
}

const toolResult = (r) => (r && typeof r === 'object' && Array.isArray(r.content) ? r : { content: [{ type: 'text', text: typeof r === 'string' ? r : JSON.stringify(r ?? null) }] });

async function main(argv) {
  const mcp = argv[0] === '--mcp', module = mcp ? argv[1] : argv[0];
  const plugin = process.env.HEARTHCADE_PLUGIN || 'plugin', folder = process.env.HEARTHCADE_FOLDER || process.cwd();
  if (mcp) {
    // standard output is the MCP channel: what the module prints goes to standard error
    const err = (...a) => process.stderr.write(a.join(' ') + '\n');
    console.log = console.info = console.warn = console.error = err;
    const api = makeApi({ plugin, folder, send: () => {} });
    let failed = null;
    try { await load(module, api); } catch (e) { failed = String(e?.message || e); err(`The extension did not load: ${failed}`); }
    const out = (m) => process.stdout.write(JSON.stringify(m) + '\n');
    const rl = createInterface({ input: process.stdin });
    rl.on('close', () => process.exit(0));
    process.stdin.on('end', () => process.exit(0));
    rl.on('line', async (line) => {
      let m; try { m = JSON.parse(line); } catch { return; }
      if (m.id === undefined) return;
      const ok = (result) => out({ jsonrpc: '2.0', id: m.id, result }), bad = (message) => out({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message } });
      if (m.method === 'initialize') return ok({ protocolVersion: m.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: plugin, version: '1' } });
      if (m.method === 'ping') return ok({});
      if (m.method === 'tools/list') return ok({ tools: [...api.tools.values()].map(({ execute, ...t }) => t) });
      if (m.method === 'tools/call') {
        const t = api.tools.get(m.params?.name);
        if (!t) return bad(failed ? `The extension did not load: ${failed}` : `Unknown tool ${m.params?.name}`);
        try { return ok(toolResult(await t.execute(m.params?.arguments || {}))); }
        catch (e) { return ok({ content: [{ type: 'text', text: String(e?.message || e).slice(0, 2000) }], isError: true }); }
      }
      bad(`Unknown method ${m.method}`);
    });
    return;
  }
  // started by the bridge: everything over the IPC channel
  const send = (m) => { try { process.send?.(m); } catch { /* the bridge is gone */ } };
  const api = makeApi({ plugin, folder, send });
  for (const k of ['log', 'info', 'warn', 'error']) console[k] = api.log(k === 'log' ? 'info' : k);
  let crashing = false;
  const onFatal = (kind, e) => {
    const text = String(e?.stack || e?.message || e).slice(0, 2000);
    send({ type: 'log', level: 'error', text: `[${kind}] ${text}` });
    send({ type: 'crashed', error: text });
    if (!crashing) {
      crashing = true;
      setTimeout(() => process.exit(1), 25).unref?.();
    }
  };
  process.on('uncaughtException', (e) => onFatal('uncaughtException', e));
  process.on('unhandledRejection', (e) => onFatal('unhandledRejection', e));
  process.on('disconnect', () => process.exit(0));
  process.on('message', async (m) => {
    if (!m || typeof m !== 'object' || m.id === undefined) return;
    try {
      if (m.method === 'event') return send({ id: m.id, result: await dispatch(api.handlers, m.params?.event, m.params?.kind, m.params?.payload) });
      if (m.method === 'command') {
        const c = api.commands.get(m.params?.name);
        if (!c) throw new Error(`Unknown command ${m.params?.name}`);
        const r = await c.run(String(m.params?.input || ''));
        return send({ id: m.id, result: { text: typeof r === 'string' ? r.slice(0, 4000) : '' } });
      }
      if (m.method === 'tools/list') {
        return send({ id: m.id, result: { tools: [...api.tools.values()].map(({ execute, ...t }) => t) } });
      }
      if (m.method === 'tools/call') {
        const t = api.tools.get(m.params?.name);
        if (!t) throw new Error(`Unknown tool ${m.params?.name}`);
        return send({ id: m.id, result: toolResult(await t.execute(m.params?.arguments || {})) });
      }
      throw new Error(`Unknown method ${m.method}`);
    } catch (e) { send({ id: m.id, error: String(e?.message || e).slice(0, 2000) }); }
  });
  try {
    await load(module, api);
    send({ type: 'ready', tools: [...api.tools.keys()], commands: [...api.commands.values()].map(({ run, ...x }) => x), events: [...api.handlers.keys()] });
  } catch (e) { send({ type: 'failed', error: String(e?.stack || e?.message || e).slice(0, 2000) }); process.exit(1); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main(process.argv.slice(2));

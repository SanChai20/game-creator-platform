// The creator's own MCP servers, given to the agents of this computer next to HearthCade's.
//
// ACP hands an agent its MCP servers when a session is made or opened again (`mcpServers` of session/new, session/load
// and session/resume): a command the agent starts (stdio, which every agent takes), or an address it calls (http and
// sse, when the agent's `mcpCapabilities` say so). Like Zed, which keeps its `context_servers` in the editor's settings
// and passes them on to each external agent, the workbench keeps them in one file on this computer and passes them on:
//
//   ~/.hearthcade/mcp.json
//   { "mcpServers": {
//       "github":  { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"], "env": { "GITHUB_TOKEN": "…" } },
//       "linear":  { "url": "https://mcp.linear.app/mcp", "headers": { "Authorization": "Bearer …" }, "agents": ["claude-acp"] },
//       "old":     { "type": "sse", "url": "https://example.com/sse", "enabled": false },
//       "notion":  { "url": "https://mcp.notion.com/mcp", "auth": "oauth" } } }
//
// The shape is the one Claude Code, Cursor and Zed read, with two more keys: "agents" (the agents that get the server;
// left out: every agent) and "except" (agents that do not, when it is for every agent). An agent is named by its id in
// the ACP Registry ("claude-acp", "codex-acp"), or "custom-<name>" for one started by its command.
//
// What a workbench page may do (BridgeCore.mcpOp): add, change and remove the servers reached by an address, and choose
// which agent uses which server. A server that is a command is written in the file by hand, on this computer: a page
// never makes this computer run a command of its choosing (the same rule as for the agents themselves). A page never
// A server with "auth": "oauth" is signed in to by the bridge (oauth.mjs), from the page; the agent then reaches it
// through this computer's local server, which adds the token. A page never
// gets a secret back either: it sees the names of a server's headers, never their values or a command's environment.
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { accountDir, normalizeServerOrigin } from './store.mjs';

/** The names of the servers the bridge itself gives every agent. */
export const RESERVED = new Set(['hearthcade', 'workbench']);
export const MAX_SERVERS = 24, MAX_HEADERS = 12;
const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const HEADER = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,80}$/;
const MAX_VALUE = 4000, MAX_URL = 2000;

export const mcpFile = (opts) => join(accountDir(opts), 'mcp.json');
/** The name an agent goes by in the file: its registry id, or "custom-<name>" for one started by its command. */
export const mcpAgentKey = (agent) => (agent?.id === 'custom' ? 'custom-' + String(agent.name || '').trim().replace(/\s+/g, '-').slice(0, 60) : String(agent?.id || 'agent'));

const fail = (message) => Object.assign(new Error(message), { mcp: true });
const strings = (x) => (Array.isArray(x) ? x.filter((s) => typeof s === 'string') : []);

/** An address an agent may call: https anywhere, plain http only on this computer (a token would travel in the open). */
export function checkUrl(url) {
  if (typeof url !== 'string' || !url.trim() || url.length > MAX_URL) return 'Enter the server\'s address (https://…).';
  let u; try { u = new URL(url.trim()); } catch { return 'That is not a web address.'; }
  if (u.username || u.password) return 'Put the sign-in in a header, not in the address.';
  if (u.protocol === 'https:') return null;
  if (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) return null;
  return 'The address must start with https:// (http:// only for a server on this computer).';
}

/** Headers as ACP takes them, from the file's { name: value } (or a list of { name, value }). */
function headersOf(x) {
  const pairs = Array.isArray(x) ? x.map((h) => [h?.name, h?.value]) : x && typeof x === 'object' ? Object.entries(x) : [];
  const out = [];
  for (const [name, value] of pairs) {
    if (typeof name !== 'string' || !HEADER.test(name) || typeof value !== 'string' || value.length > MAX_VALUE || /[\r\n]/.test(value)) return null;
    out.push({ name, value });
  }
  return out.length > MAX_HEADERS ? null : out;
}

/** One entry of the file as a server, or why it cannot be used. */
function parse(name, x) {
  if (!NAME.test(name)) return { problem: `"${String(name).slice(0, 40)}": a name is letters, digits, - and _ (40 at most).` };
  if (RESERVED.has(name.toLowerCase())) return { problem: `"${name}": this name is taken by the workbench's own tools.` };
  if (!x || typeof x !== 'object' || Array.isArray(x)) return { problem: `"${name}": not a server.` };
  const who = { agents: Array.isArray(x.agents) ? strings(x.agents) : null, except: strings(x.except), enabled: x.enabled !== false && x.disabled !== true };
  if (typeof x.command === 'string' && x.command.trim()) {
    const env = Array.isArray(x.env) ? x.env.filter((e) => e && typeof e.name === 'string' && typeof e.value === 'string').map((e) => ({ name: e.name, value: e.value }))
      : x.env && typeof x.env === 'object' ? Object.entries(x.env).filter(([, v]) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean').map(([n, v]) => ({ name: n, value: String(v) })) : [];
    return { server: { name, kind: 'stdio', command: x.command.trim(), args: strings(x.args), env, ...who } };
  }
  const bad = checkUrl(x.url);
  if (bad) return { problem: `"${name}": ${typeof x.url === 'string' ? bad : 'it needs a "command" or a "url".'}` };
  const headers = headersOf(x.headers);
  if (!headers) return { problem: `"${name}": its headers cannot be used.` };
  const oauth = x.auth === 'oauth';
  return { server: { name, kind: x.type === 'sse' && !oauth ? 'sse' : 'http', url: x.url.trim(), headers: oauth ? [] : headers, ...(oauth ? { auth: 'oauth', clientId: typeof x.oauth?.client_id === 'string' ? x.oauth.client_id : null } : {}), ...who } };
}

const uses = (s, key) => s.enabled && (s.agents ? s.agents.includes(key) : !s.except.includes(key));

/** The file, and what one agent gets of it. `file` is for tests. */
export class McpConfig {
  constructor(o = {}) {
    this.serverOrigin = normalizeServerOrigin(o.serverOrigin ?? o.server ?? '');
    this.userId = String(o.userId || '').trim();
    this.file = o.file || mcpFile({ home: o.home, serverOrigin: this.serverOrigin, userId: this.userId });
    this.key = o.agentKey || 'agent';
    this.auth = o.auth || null;      // McpAuth (oauth.mjs): the sign-ins of the servers with "auth": "oauth"
    this.local = o.local || null;    // (name) => { http, headers, stdio }: how an agent reaches such a server here (local.mjs)
  }

  /** { raw, servers, problems }: raw is the file as written (kept whole when it is written back), null when unreadable. */
  read() {
    if (!existsSync(this.file)) return { raw: {}, servers: [], problems: [] };
    let raw;
    try { raw = JSON.parse(readFileSync(this.file, 'utf8')); } catch (e) { return { raw: null, servers: [], problems: [`The file is not valid JSON (${String(e?.message || e).slice(0, 120)}).`] }; }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { raw: null, servers: [], problems: ['The file must hold one JSON object with "mcpServers".'] };
    const list = raw.mcpServers && typeof raw.mcpServers === 'object' && !Array.isArray(raw.mcpServers) ? raw.mcpServers : {};
    const servers = [], problems = [];
    for (const [name, x] of Object.entries(list)) {
      if (servers.length >= MAX_SERVERS) { problems.push(`Only the first ${MAX_SERVERS} servers are used.`); break; }
      const p = parse(name, x);
      if (p.server) servers.push(p.server); else problems.push(p.problem);
    }
    return { raw, servers, problems: problems.slice(0, 8) };
  }

  /** Whether this agent can use a server: every agent starts a command; an address needs the agent to say so. */
  usable(s, caps) { return s.kind === 'stdio' || (s.auth === 'oauth' ? !!(this.auth && this.local) : !!caps?.mcpCapabilities?.[s.kind]); }
  signedIn(s) { try { return !!this.auth?.signedIn(s.url); } catch { return false; } }

  /** The servers of this agent's sessions, as ACP's `mcpServers` takes them. */
  forAgent(caps) {
    return this.read().servers.filter((s) => uses(s, this.key) && this.usable(s, caps) && (s.auth !== 'oauth' || this.signedIn(s))).map((s) => {
      if (s.kind === 'stdio') return { name: s.name, command: s.command, args: s.args, env: s.env };
      if (s.auth !== 'oauth') return { type: s.kind, name: s.name, url: s.url, headers: s.headers };
      // signed in to here: the agent calls this computer, over HTTP when it can, else through the stdio helper
      const m = this.local(s.name);
      return caps?.mcpCapabilities?.http ? { type: 'http', name: s.name, url: m.http, headers: m.headers || [] } : { name: s.name, command: m.stdio.command, args: m.stdio.args, env: m.stdio.env || [] };
    });
  }

  /** What a page sees: no header value, no environment, and of a command only its first words. */
  view(caps) {
    const { servers, problems } = this.read();
    return {
      file: this.file, agent: this.key, problems, can: { http: !!caps?.mcpCapabilities?.http, sse: !!caps?.mcpCapabilities?.sse },
      servers: servers.map((s) => ({
        name: s.name, kind: s.kind, on: uses(s, this.key), all: !s.agents, enabled: s.enabled, usable: this.usable(s, caps),
        ...(s.kind === 'stdio' ? { command: [s.command.split(/[\\/]/).pop(), ...s.args.filter((a) => !/^-/.test(a)).slice(0, 1)].join(' ').slice(0, 120) }
          : { url: s.url, headers: s.headers.map((h) => h.name), ...(s.auth === 'oauth' ? { auth: 'oauth', signedIn: this.signedIn(s) } : {}) }),
      })),
    };
  }

  write(raw) {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = this.file + '.' + process.pid + '.' + Math.random().toString(36).slice(2, 8) + '.tmp';
    writeFileSync(tmp, JSON.stringify(raw, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  /** The server a page names for a sign-in: one of the file's, with "auth": "oauth". */
  oauthServer(name) {
    const s = this.read().servers.find((x) => x.name === name);
    if (!s || s.auth !== 'oauth') throw fail('That server does not sign in with OAuth.');
    if (!this.auth) throw fail('This workbench cannot sign in to servers.');
    return s;
  }

  /**
   * A page's change: { op: 'save', server: { name, was?, type, url, headers: [{ name, value? }], scope: 'agent' | 'all' } },
   * { op: 'remove', name } or { op: 'toggle', name, on }. Throws (with .mcp) what the page is told.
   */
  apply(m) {
    const { raw, servers } = this.read();
    if (!raw) throw fail(`${this.file} cannot be read. Fix or remove it on this computer first.`);
    const list = raw.mcpServers && typeof raw.mcpServers === 'object' && !Array.isArray(raw.mcpServers) ? raw.mcpServers : (raw.mcpServers = {});
    const find = (name) => servers.find((s) => s.name === name);
    if (m.op === 'toggle') {
      const s = find(String(m.name || ''));
      if (!s) throw fail('That server is not in the list any more.');
      const e = list[s.name], on = !!m.on;
      // turned on for one agent: a server switched off for every agent stays off for the others
      if (on && !s.enabled) { delete e.enabled; delete e.disabled; e.agents = [this.key]; delete e.except; }
      else if (s.agents) { e.agents = on ? [...new Set([...s.agents, this.key])] : s.agents.filter((k) => k !== this.key); }
      else { const ex = on ? s.except.filter((k) => k !== this.key) : [...new Set([...s.except, this.key])]; if (ex.length) e.except = ex; else delete e.except; }
      this.write(raw); return;
    }
    if (m.op === 'remove') {
      const s = find(String(m.name || ''));
      if (!s) return;
      if (s.kind === 'stdio') throw fail(`"${s.name}" is a command of this computer: remove it in ${this.file}.`);
      delete list[s.name]; this.write(raw);
      if (s.auth === 'oauth' && !servers.some((o) => o !== s && o.url === s.url)) try { this.auth?.signOut(s.url); } catch { /* nothing kept */ }
      return;
    }
    if (m.op !== 'save') throw fail('Unknown change.');
    const x = m.server && typeof m.server === 'object' ? m.server : {};
    const name = String(x.name || '').trim(), was = typeof x.was === 'string' && x.was ? x.was : null;
    if (!NAME.test(name)) throw fail('A name is letters, digits, - and _ (40 at most).');
    if (RESERVED.has(name.toLowerCase())) throw fail('This name is taken by the workbench\'s own tools.');
    const old = was ? find(was) : null;
    if (was && !old) throw fail('That server is not in the list any more.');
    if (old?.kind === 'stdio') throw fail(`"${old.name}" is a command of this computer: change it in ${this.file}.`);
    if (name !== was && Object.keys(list).some((k) => k.toLowerCase() === name.toLowerCase())) throw fail(`There is a server named "${name}" already.`);
    if (!old && Object.keys(list).length >= MAX_SERVERS) throw fail(`Up to ${MAX_SERVERS} servers.`);
    const bad = checkUrl(x.url);
    if (bad) throw fail(bad);
    const oauth = x.auth === 'oauth';
    let sameOrigin = false;
    if (old?.url) { try { sameOrigin = new URL(String(x.url).trim()).origin === new URL(old.url).origin; } catch { /* different */ } }
    // a header the page left blank keeps the value it had only when the origin did not change
    const given = Array.isArray(x.headers) ? x.headers.filter((h) => h && typeof h.name === 'string' && h.name.trim()) : [];
    const pairs = given.map((h) => {
      const n = h.name.trim(), kept = sameOrigin ? old?.headers.find((o) => o.name.toLowerCase() === n.toLowerCase()) : null;
      return { name: n, value: typeof h.value === 'string' && h.value !== '' ? h.value : kept ? kept.value : null };
    });
    if (!oauth && pairs.some((h) => h.value === null)) throw fail('Every header needs a value.');
    if (new Set(pairs.map((h) => h.name.toLowerCase())).size !== pairs.length) throw fail('Two headers have the same name.');
    const headers = oauth ? [] : headersOf(pairs);
    if (!headers) throw fail(`A header's name or value cannot be used (${MAX_HEADERS} headers at most, one line each).`);
    const e = old ? { ...list[was] } : {};
    delete e.command; delete e.args; delete e.env;
    e.type = x.type === 'sse' && !oauth ? 'sse' : 'http'; e.url = String(x.url).trim();
    if (oauth) e.auth = 'oauth'; else { delete e.auth; delete e.oauth; }
    if (headers.length) e.headers = Object.fromEntries(headers.map((h) => [h.name, h.value])); else delete e.headers;
    if (x.scope === 'all') { delete e.agents; delete e.except; delete e.enabled; delete e.disabled; }
    else if (!old || !old.agents || !old.enabled) { e.agents = [this.key]; delete e.except; delete e.enabled; delete e.disabled; }
    else e.agents = [...new Set([...old.agents, this.key])];
    if (was && was !== name) {
      // keeps its place in the file
      raw.mcpServers = Object.fromEntries(Object.entries(list).map(([k, v]) => (k === was ? [name, e] : [k, v])));
    } else list[name] = e;
    this.write(raw);
  }
}

#!/usr/bin/env node
// HearthCade workbench bridge: connects an Agent Client Protocol (ACP) agent on this machine to the HearthCade console.
//
//   curl -fsSL <site>/acp/start.sh | sh                 (Windows: irm <site>/acp/start.ps1 | iex) the usual way: sets
//                                                        up Node.js if needed, then runs this with no agent, and the
//                                                        creator picks and starts agents in the workbench page
//   npx -y <site>/acp/hearthcade-acp.tgz                 the same, with Node.js 22+ already installed
//   npx -y <site>/acp/hearthcade-acp.tgz claude          start Claude Agent here and open it in the console
//   npx -y <site>/acp/hearthcade-acp.tgz codex --cwd ~/games/star-keeper
//   npx -y <site>/acp/hearthcade-acp.tgz -- my-agent --acp   any other ACP agent, by its command
//   … list                                                    the agents it knows
//   … logout                                                  forget this machine's connection
//
// What it does: starts the agent in this folder, speaks ACP with it, and relays the conversation to the workbench in your
// console over an encrypted WebSocket to the site. The agent works on this machine with its own tools and asks you (in
// the console) before it acts, the way it would in an editor. It also gets the HearthCade tools (MCP) for your account,
// through a local proxy that holds the access token, so the token never reaches the agent or its logs.
import { readFileSync, writeFileSync, mkdirSync, existsSync, unlinkSync, statSync, realpathSync, renameSync } from 'node:fs';
import { hostname, platform, release } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { BridgeCore, FILES_OFF, splitCommand, systemFolder } from '../core.mjs';
import { FolderStore, KeychainStore, hcHome, normalizeServerOrigin } from '../store.mjs';
import { MCP_TOKEN_ENV, MCP_URL_ENV, localMcp, newLocalToken, startLocalServer } from '../local.mjs';
import { findAgent, installBinary, launchPlan, loadRegistry } from '../registry.mjs';
import { answerReadFile } from '../files.mjs';
import { McpConfig, mcpAgentKey } from '../mcp.mjs';
import { LocalPlugins, killProcessTree, pluginCli } from '../plugins.mjs';
import { McpAuth } from '../oauth.mjs';
import { ChunkReassembler, WsSender } from '../ws-chunk.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = JSON.parse(readFileSync(join(HERE, '..', 'package.json'), 'utf8'));
const DEFAULT_SERVER = PKG.hearthcade?.server || 'https://hearthcade.com';
/** How many runs of one agent can work in one folder (each is its own member of the team). */
const MAX_SAME = 4;
/** The exit code of an agent stopped from the console: its starter then does not start it again next time (B-03). */
const EXIT_QUIT = 42;
const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code, s) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
const bold = (s) => c(1, s), dim = (s) => c(2, s), red = (s) => c(31, s), green = (s) => c(32, s), accent = (s) => c(35, s), yellow = (s) => c(33, s);
const say = (...a) => console.log(...a);
const die = (msg, code = 1) => { console.error(red('✗ ') + msg); process.exit(code); };

// ----- the internal MCP stdio mode: an agent that cannot reach MCP over HTTP runs this as a stdio server ------------
if (process.argv[2] === '--mcp-stdio') await mcpStdio();

const major = Number(process.versions.node.split('.')[0]);
if (major < 22 || typeof WebSocket !== 'function') die(`Node.js 22 or newer is needed (this is ${process.version}). Get it at https://nodejs.org`);

// ----- arguments -------------------------------------------------------------------------------------------------------
const argv = process.argv.slice(2);
const dash = argv.indexOf('--');
const custom = dash >= 0 ? argv.slice(dash + 1) : null;
const args = dash >= 0 ? argv.slice(0, dash) : argv;
const opt = (name) => { const i = args.indexOf(name); if (i < 0) return null; const v = args[i + 1]; args.splice(i, 2); return v ?? ''; };
const flag = (name) => { const i = args.indexOf(name); if (i < 0) return false; args.splice(i, 1); return true; };
if (flag('--help') || flag('-h')) { help(); process.exit(0); }
if (flag('--version') || flag('-v')) { say(PKG.version); process.exit(0); }
const server = normalizeServerOrigin(opt('--server') || process.env.HEARTHCADE_SERVER || DEFAULT_SERVER) || DEFAULT_SERVER;
const userArg = opt('--user');
const cwdArg = opt('--cwd');
const fresh = flag('--new') || /^(1|true|yes)$/i.test(String(process.env.HEARTHCADE_NEW || ''));
const verbose = flag('--verbose');
// an agent outside the list, set by the one-line installers (a command line cannot carry arguments through "| iex")
const envCommand = String(process.env.HEARTHCADE_AGENT_COMMAND || '').trim();
const nameArg = opt('--name') || (envCommand ? process.env.HEARTHCADE_AGENT_NAME || null : null);
// started by another bridge from the console ("Add an agent"): it stops with that bridge and never pairs on its own
const child = flag('--child');
// a second (third…) run of the same agent in the same folder, started from the console: its own member of the team
const instance = Math.max(1, Math.min(MAX_SAME, Math.floor(Number(opt('--instance'))) || 1));
const cmd = args[0] || '';
const customCmd = custom && custom.length ? custom : !cmd && envCommand ? [envCommand] : null;
// no agent named: the workbench page picks and starts them here (launch below); this one runs none itself
const starter = !cmd && !customCmd;

// plugins installed on this computer: the only place a plugin's commands come from, each confirmed here (plugins.mjs)
if (cmd === 'plugin') process.exit(await pluginCli(args.slice(1), { say, ...(userArg ? { serverOrigin: server, userId: userArg } : {}) }));

// the agents of the ACP Registry, as the site serves it now (HEARTHCADE_ACP_AGENTS: another file, for the tests)
const CATALOG = await loadRegistry(server);
if (cmd === 'list') { listAgents(); process.exit(0); }
// ----- this machine's connection to the site (tokens stored in OS keychain with 0600 fallback) -------------------------
const CRED_FILE = join(hcHome(), 'workbench.json');
const credKeychain = new KeychainStore({ service: 'hearthcade-workbench', serverOrigin: server, fallbackFile: join(hcHome(), 'credentials.json') });
function rawCreds() { try { return JSON.parse(readFileSync(CRED_FILE, 'utf8')); } catch { return {}; } }
function writeCredFile(all) {
  mkdirSync(dirname(CRED_FILE), { recursive: true, mode: 0o700 });
  const tmp = CRED_FILE + '.' + process.pid + '.' + Math.random().toString(36).slice(2, 8) + '.tmp';
  writeFileSync(tmp, JSON.stringify(all, null, 1), { mode: 0o600 });
  renameSync(tmp, CRED_FILE);
}
function creds() {
  const all = rawCreds();
  const entry = all[server];
  if (entry && !entry.secret) {
    const k = credKeychain.getSync(`link:${server}`);
    if (k) return { ...all, [server]: { ...entry, secret: k } };
  }
  return all;
}
function saveCred(v) {
  const all = rawCreds();
  const meta = { link: v.link, ...(v.userId ? { userId: v.userId } : {}) };
  if (credKeychain.mode() !== 'file' && v.secret) {
    try { credKeychain.setSync(`link:${server}`, v.secret); all[server] = meta; }
    catch { all[server] = { ...meta, secret: v.secret }; }
  } else {
    if (v.secret) try { credKeychain.setSync(`link:${server}`, v.secret); } catch { /* ignore */ }
    all[server] = { ...meta, ...(credKeychain.mode() === 'file' ? {} : { secret: v.secret }) };
    if (!credKeychain.getSync(`link:${server}`) && v.secret) all[server].secret = v.secret;
  }
  writeCredFile(all);
}
function forget() {
  try { credKeychain.deleteSync(`link:${server}`); } catch { /* ignore */ }
  const all = rawCreds(); delete all[server];
  try { if (Object.keys(all).length) writeCredFile(all); else if (existsSync(CRED_FILE)) unlinkSync(CRED_FILE); } catch { /* fine */ }
}
if (cmd === 'logout') { forget(); say(green('✓ ') + `This machine is no longer connected to ${server}.`); process.exit(0); }

// Preliminary plugin lookup for CLI validation before pairing/connect; refined once accountId is confirmed by the hub.
const savedCred = creds()[server];
const hintUserId = userArg || savedCred?.userId || '';
const prePlugins = new LocalPlugins(hintUserId ? { serverOrigin: server, userId: hintUserId } : {});
const fallbackPlugins = hintUserId ? new LocalPlugins() : prePlugins;
let agent = null;
if (customCmd) {
  const parts = (customCmd.length === 1 ? splitCommand(customCmd[0]) : customCmd).filter((x) => typeof x === 'string');
  if (!parts.length || !parts[0].trim()) die('The agent\'s command is empty. Pass it after --, for example: -- my-agent --acp');
  agent = { id: 'custom', name: (nameArg && nameArg.trim().slice(0, 60)) || (cmd && cmd !== 'custom' ? cmd : parts[0].split(/[\\/]/).pop()), command: parts[0], args: parts.slice(1) };
} else if (!starter && cmd.startsWith('plugin:')) {
  // a plugin's agent (plugins.mjs): only one confirmed in this computer's terminal, as it was confirmed
  const pa = prePlugins.agents().find((x) => x.id === cmd) || fallbackPlugins.agents().find((x) => x.id === cmd);
  if (!pa) die(`"${cmd}" is not a confirmed plugin agent on this computer. Run "plugin list" to see the plugins here.`);
  agent = pluginAgent(pa);
} else if (!starter) {
  const e = findAgent(CATALOG, cmd);
  if (!e) die(`Unknown agent "${cmd}". Run with "list" to see the agents of the ACP Registry, or start any ACP agent with: -- <its command>`);
  agent = agentFrom(e);
  if (agent.error) die(agent.error);
}
// a second run of the same agent in this folder is "Codex 2"
if (agent && instance > 1) agent.name = `${agent.name} ${instance}`;
let cwd;
try { cwd = realpathSync(resolve(cwdArg || process.cwd())); if (!statSync(cwd).isDirectory()) throw new Error(); } catch { die(`Not a folder: ${cwdArg}`); }
// what this folder's workbench kept from its earlier runs on this computer (the agents started in it, their sessions and
// settings): store.mjs, under ~/.hearthcade, never in the folder itself
const store = new FolderStore({ server, cwd });

const UA = `hearthcade-acp/${PKG.version} (${platform()} ${release()}; node ${process.versions.node})`;
async function call(path, body, secret, { tries = 6, timeout = 90_000, soft = false } = {}) {
  let r;
  for (let attempt = 1; ; attempt++) {
    try { r = await fetch(server + path, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': UA, ...(secret ? { authorization: `Bearer ${secret}` } : {}) }, body: JSON.stringify(body || {}), signal: AbortSignal.timeout(timeout) }); break; }
    catch (e) {
      if (attempt >= tries && soft) throw e;
      if (attempt >= tries) die(`Cannot reach ${server} (${e?.cause?.code || e?.cause?.message || e?.message || e}). Check the internet connection on this computer and run the command again.`);
      await sleep(1000 * attempt);
    }
  }
  let j = null; try { j = await r.json(); } catch { /* not json */ }
  return { status: r.status, json: j || {} };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// before the run is set up, a failure ends it with its reason; after that, one stray failure (a socket, a file) is
// reported and the agents keep working (B-02)
process.on('unhandledRejection', (e) => { if (!booted) die(String(e?.message || e)); else console.error(red('! ') + String(e?.message || e)); });
const host = hostname().replace(/\.local$/, '').slice(0, 60);

async function pair() {
  const r = await call('/acp/v1/pair', { host, agent: agent ? agent.name : 'Workbench', cwd, os: platform() });
  if (r.status !== 200) die(r.json.error || `The site answered ${r.status}.`);
  const { code, poll, url, interval = 3, expires_in = 900 } = r.json;
  say('');
  say(`  ${bold('Connect this machine to HearthCade')}`);
  say(`  Open ${accent(url)}`);
  say(`  and check that the code is ${bold(code)}.`);
  say('');
  openBrowser(url);
  const end = Date.now() + expires_in * 1000;
  let every = Math.max(1, Number(interval) || 3);
  while (Date.now() < end) {
    await sleep(every * 1000);
    const t = await call('/acp/v1/pair/token', { poll });
    if (t.json.error === 'slow_down' || t.status === 429) { every = Math.min(30, every + 2); continue; }
    if (t.status === 200 && t.json.secret) { saveCred({ link: t.json.link, secret: t.json.secret, userId: t.json.user_id || t.json.userId || t.json.email || t.json.user || t.json.link || '' }); say(green('✓ ') + `Connected as ${bold(t.json.user || 'you')}${t.json.email ? ` (${t.json.email})` : ''}. This machine stays connected until you remove it in the console or run "logout".`); return t.json.secret; }
    if (t.json.error === 'access_denied') die('The request was declined in the console.');
    if (t.json.error === 'expired_token') break;
  }
  die('The code expired. Run the command again.');
}

function openBrowser(url) {
  if (process.env.HEARTHCADE_NO_BROWSER || !process.stdout.isTTY) return;
  // only a web address, and never through a shell: on Windows "cmd /c start" would read an & in it as another command
  let u; try { u = new URL(String(url)); } catch { return; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return;
  const [cmd, ...a] = platform() === 'darwin' ? ['open', u.href] : platform() === 'win32' ? ['rundll32', 'url.dll,FileProtocolHandler', u.href] : ['xdg-open', u.href];
  try { const p = spawn(cmd, a, { stdio: 'ignore', detached: true, shell: false }); p.on('error', () => {}); p.unref(); } catch { /* print only */ }
}

// ----- start ------------------------------------------------------------------------------------------------------------
if (fresh) forget();
// one workbench per folder on this computer: found here, before it connects (and before it starts the folder's agents
// again), so the site never has to turn it away; a lock left by a run that was killed is not in the way
if (starter) {
  const other = store.lockHolder();
  if (other) die(`The workbench is already running in ${cwd} on this computer (process ${other}). Use that one, or stop it (Ctrl+C in its terminal) and run this again.`);
  store.lock();
  setInterval(() => store.lock(), 20_000).unref();
  process.on('exit', () => store.unlock());
}
// started by a starter: it stops when the starter does (its stdin closes). Before this run is set up, it just exits.
var booted = false;
if (child) { const gone = () => (booted ? shutdown(0) : process.exit(0)); process.stdin.on('end', gone); process.stdin.on('error', gone); process.stdin.resume(); }
let secret = creds()[server]?.secret || (child ? die('This computer is not connected any more. Run the command again in a terminal.') : await pair());
const bridgeId = randomUUID();
// a starter runs no agent, so it asks for no access to HearthCade's tools: each agent it starts gets its own
const startBody = () => (starter ? { bridge: bridgeId, starter: true, agent: 'Workbench', host, cwd, os: platform(), version: PKG.version } : { bridge: bridgeId, agent: agent.name, agent_id: agent.id, host, cwd, os: platform(), version: PKG.version });
let started = await call('/acp/v1/bridges', startBody(), secret);
// 503: the site is busy or this start took too long and its access was withdrawn; starting again is safe
for (let i = 0; started.status === 503 && i < 3; i++) { await new Promise((r) => setTimeout(r, 2000 * (i + 1))); started = await call('/acp/v1/bridges', startBody(), secret); }
if (started.status === 401) { if (child) die('This computer was disconnected in the console.'); forget(); secret = await pair(); started = await call('/acp/v1/bridges', startBody(), secret); }
if (started.status !== 200) die(started.json.error || `The site answered ${started.status}.`);
const S = started.json;   // { ws, user, user_id, workbench, mcp: { url, access_token, refresh_token, client_id, token_endpoint, expires_in }, system_prompt, scope }
const accountId = String(S.user_id || S.userId || S.email || S.user || savedCred?.userId || savedCred?.link || '');
const localPlugins = accountId ? new LocalPlugins({ serverOrigin: server, userId: accountId }) : fallbackPlugins;

// The local MCP proxy: the agent talks to 127.0.0.1, the proxy adds the access token and refreshes it when it expires.
// The "workbench" tools (acp-bridge/team.mjs) for working with the other agents in this folder are served there too.
// Only this run's agent can call either: the server asks for this run's own token (local.mjs).
const mcpState = S.mcp ? { ...S.mcp, expiresAt: Date.now() + (S.mcp.expires_in || 3600) * 1000 } : null;
const localToken = newLocalToken();
let core = null;
// a starter runs no agent, so it serves no tools (P-07)
const local = starter ? null : (await startLocalServer(localToken, handleLocal)).url;
const proxyUrl = local && mcpState ? local + '/mcp' : null, teamUrl = local ? local + '/team' : null;

async function refreshToken() {
  const form = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: mcpState.refresh_token, client_id: mcpState.client_id });
  const r = await fetch(mcpState.token_endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': UA }, body: form, signal: AbortSignal.timeout(30_000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(j.error_description || 'refresh refused');
  mcpState.access_token = j.access_token; if (j.refresh_token) mcpState.refresh_token = j.refresh_token;
  mcpState.expiresAt = Date.now() + (j.expires_in || 3600) * 1000;
}
let refreshing = null;
const fresher = (failedAccessToken = null) => {
  if (failedAccessToken && mcpState.access_token !== failedAccessToken) return Promise.resolve();
  return (refreshing ||= refreshToken().finally(() => { refreshing = null; }));
};

/** A request to the local server that passed its gate (local.mjs): the HearthCade tools or the workbench tools. */
async function handleLocal(req, res) {
  const path = (req.url || '').split('?')[0];
  if (path === '/team') { await teamServer(req, res); return; }
  // one of the creator's own servers that signs in with OAuth: passed on with its token (oauth.mjs)
  if (path.startsWith('/u/')) {
    let s = null; try { s = userMcp.oauthServer(decodeURIComponent(path.slice(3))); } catch { /* not one */ }
    if (!s) { res.writeHead(404).end(); return; }
    await userMcp.auth.proxy(req, res, s.url, s.name); return;
  }
  if (path !== '/mcp' || !mcpState) { res.writeHead(404).end(); return; }
  // a bounded body (files go by upload URLs)
  const chunks = []; let size = 0;
  for await (const ch of req) { size += ch.length; if (size > 32 * 1024 * 1024) { res.writeHead(413).end(); return; } chunks.push(ch); }
  const body = chunks.length ? Buffer.concat(chunks) : undefined;
  let rid = null; try { const j = body && JSON.parse(body.toString('utf8')); if (j && !Array.isArray(j) && (typeof j.id === 'string' || typeof j.id === 'number')) rid = j.id; } catch { /* not JSON */ }
  const pass = {};
  for (const h of ['content-type', 'accept', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id']) if (req.headers[h]) pass[h] = String(req.headers[h]);
  const ac = new AbortController();
  const onClose = () => { if (!res.writableEnded) ac.abort(); };
  res.on('close', onClose);
  const go = () => fetch(mcpState.url, { method: req.method, headers: { ...pass, 'user-agent': `${UA} via ${agent?.name || 'workbench'}`, authorization: `Bearer ${mcpState.access_token}` }, body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body, signal: ac.signal });
  try {
    if (Date.now() > mcpState.expiresAt - 60_000) await fresher().catch(() => {});
    const usedTok = mcpState.access_token;
    let r = await go();
    if (r.status === 401) {
      try { await r.body?.cancel(); } catch { /* read */ }
      await fresher(usedTok);
      r = await go();
    }
    const out = {};
    r.headers.forEach((v, k) => { if (!['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(k)) out[k] = v; });
    res.writeHead(r.status, out);
    if (r.body) for await (const ch of r.body) res.write(ch);
    res.end();
  } catch (e) {
    // the answer had begun: it can only be cut off, so the agent sees it failed rather than a half answer
    if (ac.signal.aborted || res.headersSent) { res.destroy(); return; }
    res.writeHead(502, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: rid, error: { code: -32603, message: `HearthCade is not reachable: ${e?.message || e}` } }));
  } finally { res.off('close', onClose); }
}

/** The "workbench" MCP server: Streamable HTTP, answering each POST with JSON (no event stream). */
async function teamServer(req, res) {
  if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }).end(); return; }
  const chunks = []; let size = 0;
  for await (const ch of req) { size += ch.length; if (size > 1_000_000) { res.writeHead(413).end(); return; } chunks.push(ch); }
  let msg; try { msg = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })); return; }
  const out = core?.team ? await core.team.mcp(msg) : { jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32603, message: 'Not ready.' } };
  if (!out) { res.writeHead(202).end(); return; }
  res.writeHead(200, { 'content-type': 'application/json', ...(msg?.method === 'initialize' ? { 'mcp-session-id': randomUUID() } : {}) }).end(JSON.stringify(out));
}

// ----- the agent and the relay ------------------------------------------------------------------------------------------
let ws = null, wsOpen = false;
const wsSender = new WsSender();
// what must reach the hub even when the connection is down for a moment: kept and sent once it is back (a member's
// task reports are kept by the team itself and sent again then, see TeamAgent.resync)
const KEEP = new Set(['intervened', 'creator_turn']);
let outbox = [];
const queueKeep = (m) => { if (KEEP.has(m.type)) { outbox.push(m); if (outbox.length > 50) outbox.shift(); } };
const sendWs = (m) => {
  if (wsOpen && admitted && ws) {
    const sock = ws;
    wsSender.send(sock, m, {
      canSend: () => wsOpen && admitted && ws === sock,
      onDrop: () => queueKeep(m),
    }).catch(() => queueKeep(m));
  } else {
    queueKeep(m);
  }
  // the hub lets the lead hand tasks only to an agent that has started: tell it when that changes, once this connection
  // was let in (before that, the meta sent when it opened is the one the hub is deciding on)
  if (m.type === 'status' && wsOpen && admitted && readyOf() !== metaReady) sendMeta();
};
const readyOf = () => (core ? core.status === 'ready' : undefined);
let metaReady;
function sendMeta() {
  metaReady = readyOf();
  // takeover: this starter holds the folder's lock, and the agents it starts are its own, so a run of the same kind the
  // site still lists here is one that ended without saying so (killed, or the computer restarted): it is let go
  try { ws.send(JSON.stringify({ type: 'meta', meta: starter ? { host, cwd, os: platform(), version: PKG.version, startedAt, launch: true, starter: true, takeover: true } : { agent: agent.name, agentId: agent.id, host, cwd, os: platform(), version: PKG.version, startedAt, launch: !child, child, team: true, ready: metaReady, ...(instance > 1 ? { instance } : {}), ...(child ? { takeover: true } : {}) } })); } catch { /* reconnecting */ }
}
// the creator's own MCP servers (~/.hearthcade/accounts/<origin>__<user>/mcp.json); a second run of an agent shares the first one's. Those that
// sign in with OAuth are reached through the local server, and the browser comes back to the workbench page
const userMcp = starter ? null : new McpConfig({
  agentKey: mcpAgentKey(customCmd ? agent : { id: agent.id }),
  serverOrigin: server,
  userId: accountId,
  ...(process.env.HEARTHCADE_MCP_FILE ? { file: process.env.HEARTHCADE_MCP_FILE } : {}),
  auth: new McpAuth({ redirect: S.workbench, platformOrigin: server, serverOrigin: server, userId: accountId, userAgent: UA, onChange: () => core?.send({ type: 'mcp', mcpServers: core.mcpView() }), ...(process.env.HEARTHCADE_MCP_FILE ? { file: process.env.HEARTHCADE_MCP_FILE.replace(/\.json$/, '') + '-auth.json' } : {}) }),
  local: (name) => localMcp(`${local}/u/${encodeURIComponent(name)}`, localToken, fileURLToPath(import.meta.url)),
});
if (!starter) {
  const todo = localPlugins.unconfirmed();
  if (todo.length) say(yellow('! ') + `${todo.length} plugin command${todo.length === 1 ? ' is' : 's are'} not confirmed on this computer, so ${todo.length === 1 ? 'it does' : 'they do'} not run. Run "plugin trust <id>" to see ${todo.length === 1 ? 'it' : 'them'}: ${[...new Set(todo.map((x) => x.plugin))].join(', ')}.`);
}
if (!starter) core = new BridgeCore({
  plugins: localPlugins,
  agent, cwd, systemPrompt: S.system_prompt || '', readOnlyTools: Array.isArray(S.read_only_tools) ? S.read_only_tools.filter((n) => /^[\w-]{1,64}$/.test(n)) : [],
  mcp: proxyUrl ? localMcp(proxyUrl, localToken, fileURLToPath(import.meta.url)) : null,
  teamMcp: localMcp(teamUrl, localToken, fileURLToPath(import.meta.url)),
  userMcp,
  clientInfo: { name: 'hearthcade-workbench', title: 'HearthCade Workbench', version: PKG.version },
  store, storeKey: agent.id === 'custom' ? 'custom-' + agent.name : `${agent.id}#${instance}`,
  send: sendWs,
  // updateFlushMs coalesces rapid streaming text chunks into ~75ms batches to reduce WebSocket DO relay requests.
  updateFlushMs: 75,
  // recruiting: the lead's team_candidates reads the catalog, and each agent that starts is remembered as one that works here
  team: { catalog: () => CATALOG }, noteSeen: true,
  log: (who, line) => { if (who === 'agent' && !verbose) return; say(dim(`${who === 'agent' ? agent.name : 'bridge'} │ `) + line); },
});

const accountLabel = S.user && S.email ? `${S.user} (${S.email})` : (S.email || S.user || '');
say('');
say(`  ${bold('HearthCade workbench')} ${dim('v' + PKG.version)}`);
if (accountLabel) say(`  ${dim('account  ')} ${accountLabel}`);
if (agent) say(`  ${dim('agent ')} ${agent.name}${agent.version ? dim(' v' + agent.version) : ''} ${dim('(' + (agent.command ? [agent.command, ...agent.args].join(' ') : 'its build for this computer, downloaded once') + ')')}`);
say(`  ${dim(starter ? 'workspace' : 'folder')} ${cwd}${starter ? dim('  (this folder: every agent you start from the page works here)') : ''}`);
if (agent) say(`  ${dim('tools ')} ${proxyUrl ? 'HearthCade MCP' + (S.scope ? dim(' · ' + S.scope) : '') : 'none'}`);
say(`  ${dim('open  ')} ${accent(S.workbench)}`);
say('');
if (systemFolder(cwd)) {
  say(yellow('! ') + `The agent will work in ${bold(cwd)}, a system folder. A terminal opened as administrator starts here.`);
  say(`  Press Ctrl+C, open a terminal in your game's folder (or pass --cwd <folder>), and run the command again.`);
  say('');
}

let attempt = 0, stopping = false, accepted = false, full = false;
/** The workbench let the current connection in (accepted is whether it ever did, for what the terminal says). */
let admitted = false;
let starterFeaturesOff = [];
const PING_EVERY_MS = 40_000;
const NO_REPLY_MS = 3 * PING_EVERY_MS;
function connect() {
  // Node's WebSocket fires only "error", never "close", when the connection cannot open (server down or restarting),
  // so both handlers lead here and each socket schedules its retry once.
  const sock = new WebSocket(S.ws, { headers: { authorization: `Bearer ${secret}`, 'user-agent': UA } });
  let retried = false, quiet;
  const active = () => ws === sock && !retried && !stopping;
  const retry = (code, reason = '') => {
    // a socket this run already replaced (it reconnected) has nothing more to say (B-01)
    if (!active()) return;
    retried = true;
    clearInterval(heartbeat);
    clearTimeout(quiet);
    const was = wsOpen; wsOpen = false; admitted = false;
    if (code === 4419) { say(yellow('! ') + 'Replaced by a newer run in this folder. This one stops.'); shutdown(0); return; }
    if (code === 4430) { say(red('✗ ') + `${reason || 'This account cannot use the workbench now.'} Run the command again once it can.`); shutdown(1); return; }
    if (code === 4409 && starter) { say(red('✗ ') + `The workbench is already running in ${cwd} on this computer. Use that one, or run this in another folder.`); shutdown(1); return; }
    if (code === 4409) { say(red('✗ ') + `${agent.name} is already running in ${cwd} on this computer. Only one ${agent.name} can work in a folder: use that one, or run this in another folder.`); shutdown(1); return; }
    if (code === 4410) { say(red('✗ ') + 'This run of the bridge has ended. Run the command again to start it.'); shutdown(1); return; }
    if (code === 4401 || code === 4403) { forget(); say(red('✗ ') + 'This machine was disconnected in the console. Run the command again to connect it.'); shutdown(1); return; }
    // trying again would only be turned away again (or push out the run that took this one's place)
    if (code === 4029 && accepted) {
      // a run that was in already (it lost its connection and came back while the workbench was full): it waits for a
      // place rather than stopping an agent that may be working
      if (!full) say(dim('bridge │ ') + yellow(`${reason || 'Too many agents are connected at once.'} Waiting for one to stop…`));
      full = true; setTimeout(connect, 30_000 + Math.random() * 5_000); return;
    }
    if (code === 4029) { say(red('✗ ') + `${reason || 'Too many agents are connected to your workbench at once.'} Stop one you no longer need (in the console or in its terminal), then run this again.`); shutdown(1); return; }
    if (code === 4000) { say(red('✗ ') + 'The workbench refused this connection. Run the command again; if it keeps happening, run it with --new.'); shutdown(1); return; }
    const wait = Math.min(30_000, 500 * 2 ** attempt++) + Math.random() * 500;
    if (was || attempt === 1) say(dim('bridge │ ') + `Lost the connection to the console; reconnecting…`);
    setTimeout(connect, wait);
  };
  // An idle proxy or sleeping machine can leave a socket looking open long after messages stopped arriving.
  const reconnect = () => {
    if (!active()) return;
    retry(0);
    try { sock.close(4008, 'No reply from the workbench'); } catch { /* already closing */ }
  };
  const heard = () => {
    clearTimeout(quiet);
    quiet = setTimeout(reconnect, NO_REPLY_MS).unref();
  };
  ws = sock;
  const wsReassembler = new ChunkReassembler();
  const heartbeat = setInterval(() => {
    if (!active() || sock.readyState !== WebSocket.OPEN) return;
    try { sock.send('{"type":"ping"}'); } catch { reconnect(); }
  }, PING_EVERY_MS).unref();
  heard();
  sock.onopen = () => {
    if (!active()) return;
    heard();
    wsOpen = true; attempt = 0; admitted = false;
    // only the meta now: the rest waits until the workbench let this run in (P-07)
    sendMeta();
  };
  sock.onmessage = (ev) => {
    if (!active()) return;
    let m; try { m = JSON.parse(String(ev.data)); } catch { return; }
    const chunked = wsReassembler.feed(m);
    if (chunked.handled) {
      if (!chunked.complete) return;
      m = chunked.message;
    }
    if (!m || typeof m.type !== 'string') return;
    heard();
    if (m.type === 'ping' || m.type === 'pong') return;
    // the workbench let this run in (there was room for it): only now does its agent start
    if (m.type === 'accepted') {
      const asWho = accountLabel ? ` as ${bold(accountLabel)}` : '';
      if (full) say(dim('bridge │ ') + 'Back in the workbench.');
      else if (!accepted) say(green('✓ ') + (starter
      ? `Connected${asWho}. Pick an agent in the workbench page (${S.workbench}) to start it in ${cwd}. Leave this running while you work; press Ctrl+C to stop.`
      : `Connected to the console${asWho}. Leave this running while you work; press Ctrl+C to stop.`));
      if (!accepted && !child && !full) say(dim('  Tip: ask the first agent to recruit a team for what you want to build.'));
      // a folder's workbench starts again the agents that were working in it when it last stopped
      if (starter && !accepted) for (const a of store.agents()) launch({ agentId: a.id, instance: a.instance, restore: true });
      accepted = true; admitted = true; full = false;
      // the agent started or stopped while the workbench was deciding: the hub hears it now
      if (core && readyOf() !== metaReady) sendMeta();
      const pendingOutbox = outbox.splice(0, outbox.length);
      for (const k of pendingOutbox) {
        wsSender.send(sock, k, {
          canSend: () => wsOpen && admitted && ws === sock,
          onDrop: () => queueKeep(k),
        }).catch(() => queueKeep(k));
      }
      if (core) { core.send({ ...core.state(), unsolicited: true }); core.team?.sendCaps(true); core.team?.resync(); core.sendPlugins(); }
      // a folder's starter tells which plugin agents it can start
      else if (starter) { try { sendWs({ type: 'plugins_local', plugins: localPlugins.report() }); } catch { /* unreadable: none */ } }
      startAgent(); return;
    }
    if (m.type === 'starter_plugins') { if (!core) starterFeaturesOff = Array.isArray(m.featuresOff) ? m.featuresOff : []; return; }
    if (m.type === 'view_open') { if (verbose) say(dim('bridge │ a console page joined')); return; }
    if (m.type === 'view_close') return;
    // what the console confirmed of the plugins agents wrote (plugin, folder hash, entry names): never a command
    if (m.type === 'plugin_confirmed') { localPlugins.setConsole(m.list); if (core?.pluginStateSeen) core.extHost()?.sync(); return; }
    // the creator installed an agent's plugin that runs commands: copy the draft from this folder if it still has the
    // hash they saw, and say so. The message names the draft and the hash only
    if (m.type === 'plugin_install') {
      let error = null;
      try { localPlugins.installDraft(cwd, String(m.plugin || ''), String(m.hash || ''), m.from); say(green('✓ ') + `Installed the plugin "${m.plugin}" an agent wrote, as the creator confirmed in the console.`); }
      catch (e) { error = String(e?.message || e).slice(0, 300); say(yellow('! ') + `Did not install the plugin "${m.plugin}": ${error}`); }
      sendWs({ type: 'plugin_installed', proposal: m.proposal ?? null, ok: !error, ...(error ? { error } : {}) });
      if (!error) { if (core) core.sendPlugins(); else sendWs({ type: 'plugins_local', plugins: localPlugins.report() }); }
      return;
    }
    if (m.type === 'launch') { launch(m); return; }
    if (m.type === 'quit') { if (child) { say(dim('bridge │ ') + 'Stopped from the console.'); shutdown(EXIT_QUIT); } return; }
    // a page opens a file the agent named: read from this folder only (files.mjs); a starter serves it too
    // ...unless the Files plugin is off in this folder (plugins stage 6): then the page is served no file here
    if (m.type === 'read_file') {
      if (!core && starterFeaturesOff.includes('files')) { sendWs({ type: 'file_result', to: m.from, id: m.id ?? null, ok: false, code: 'off', error: FILES_OFF }); return; }
      if (core?.featureOff('files')) { sendWs({ type: 'file_result', to: m.from, id: m.id ?? null, ok: false, code: 'off', error: FILES_OFF }); return; }
      answerReadFile(cwd, m, sendWs).catch(() => {}); return;
    }
    if (!core) return;   // a starter has no agent to talk to
    if (m.type === 'rpc' && m.method === 'session/prompt') say(dim('bridge │ ') + 'Message from the console');
    core.onView(m).catch((e) => say(dim('bridge │ ') + red(String(e?.message || e))));
  };
  sock.onclose = (ev) => retry(ev.code, String(ev.reason || ''));
  // an error on an open socket is followed by "close" (which may carry 4401); one that never opened gets no "close"
  sock.onerror = () => {
    if (!active() || sock.readyState === WebSocket.OPEN) return;
    // ask over plain HTTP why: 401/403 means this machine was disconnected; anything else (or no answer) is temporary
    fetch(S.ws.replace(/^ws/, 'http'), { headers: { authorization: `Bearer ${secret}`, 'user-agent': UA }, signal: AbortSignal.timeout(30_000) })
      .then((r) => retry(r.status === 401 || r.status === 403 ? 4401 : r.status === 410 ? 4410 : 0), () => retry(0));
  };
}
const startedAt = Date.now();
connect();
booted = true;
// the first run of an npx or uvx agent downloads it first, silently: say so, so a long wait does not look stuck
const slow = core && setInterval(() => {
  if (core.status !== 'starting') { clearInterval(slow); return; }
  const sec = Math.round((Date.now() - core.startedAt) / 1000), took = sec >= 60 ? `${Math.floor(sec / 60)} min ${sec % 60} s` : `${sec} s`;
  const p = core.progress || {}, mb = (n) => Math.round(n / 1e6);
  if (p.phase === 'downloading') say(dim('bridge │ ') + `First-time setup: downloading ${agent.name}, ${mb(p.bytes)} MB${p.total ? ` of about ${mb(p.total)} MB` : ''} (${took}).`);
  else say(dim('bridge │ ') + `Still starting ${agent.name} (${took}). The first run downloads it, which can take several minutes for a large agent.`);
  if (p.stalled) say(dim('bridge │ ') + yellow('Nothing has changed for 5 minutes. If it stays stuck, press Retry in the console or Ctrl+C and run the command again.'));
}, 20_000);
slow?.unref();
// The agent starts once the workbench has let this run in, so an agent that would be turned away (too many connected)
// never starts (the site and this bridge ship together, so the site always says it).
let agentStarted = false;
function startAgent() {
  if (agentStarted || !core) return; agentStarted = true;
  core.start().then(() => {
  clearInterval(slow);
  if (core.status === 'ready') say(green('✓ ') + `${core.init?.agentInfo?.title || core.init?.agentInfo?.name || agent.name} is ready.`);
  else {
    say(red('✗ ') + core.statusDetail);
    if (core.status === 'failed' && agent.command === 'uvx' && /not found/i.test(core.statusDetail)) say(`  ${agent.name} runs with uv. Install uv first: https://docs.astral.sh/uv/getting-started/installation/`);
    else if (core.status === 'failed' && agent.website && /not found/i.test(core.statusDetail)) say(`  Install ${agent.name} first: ${agent.website}`);
  }
  });
}

// ----- more agents in this folder, started from the console ("Add an agent") ----------------------------------------
// Each one is this same program run again for a known agent, as a child process: it connects on its own, so it shows
// up in the console as its own agent, and it stops when this one stops. One of each agent per folder; only agents from
// the catalog (a page cannot make this computer run a command of its choosing).
const children = new Map();   // "agent id#n" → child process (n: which run of that agent in this folder)
const LAUNCH_FAIL_MS = 60_000;   // a child that stops with an error this soon after it was started did not start
function launch(m) {
  // an agent started again because it ran here last time (restore) answers no page: its trouble goes to this terminal
  const reply = (ok, error) => { if (m.restore) { if (!ok) say(yellow('! ') + `Could not start ${m.agentId} again: ${error}`); return; } sendWs({ type: 'launch_result', to: m.from, id: m.id ?? null, agentId: m.agentId ?? null, ok, ...(error ? { error } : {}) }); };
  if (child) return reply(false, 'Start other agents from the first agent in this folder.');
  const want0 = String(m.agentId || '');
  // a plugin's agent starts only as this computer's terminal confirmed it: the page names it, never its command
  const pa = want0.startsWith('plugin:') ? localPlugins.agents().find((x) => x.id === want0) : null;
  if (want0.startsWith('plugin:') && !pa) return reply(false, 'That plugin agent is not confirmed on this computer. Run "plugin trust" in its terminal first.');
  const e = pa ? { id: pa.id, name: pa.name } : findAgent(CATALOG, want0);
  if (!e) return reply(false, 'Unknown agent. Agents outside the list start from a terminal.');
  // the same agent again is its own member: the first free number from 1 (this bridge's own agent holds its number)
  const taken = new Set([...children.keys()].filter((k) => k.split('#')[0] === e.id).map((k) => Number(k.split('#')[1])));
  if (agent?.id === e.id) taken.add(instance);
  // and the runs the hub knows of here: one started in another terminal holds its number too
  for (const k of Array.isArray(m.taken) ? m.taken : []) if (Number.isInteger(k)) taken.add(k);
  // the same number as last time when it comes back, so it is the same member with the same sessions; and the number the
  // workbench asked for when it recruits (2.5.0), so a new member never takes over one the creator set up
  let n = 1; while (taken.has(n)) n++;
  const want = Math.floor(Number(m.instance));
  if (want >= 1 && want <= MAX_SAME && !taken.has(want)) n = want;
  if (n > MAX_SAME) return reply(false, `Up to ${MAX_SAME} of ${e.name} can work in one folder.`);
  const slot = `${e.id}#${n}`;
  const label = `${e.name}${n > 1 ? ' ' + n : ''}`, tag = dim(`[${label}] `), began = Date.now();
  const rejectStart = (err) => {
    const why = String(err?.message || err).slice(0, 300);
    if (!m.restore) say(red('✗ ') + `Could not start ${label}: ${why}`);
    reply(false, why);
  };
  let p;
  try {
    const plan = pa ? {} : launchPlan(e);
    if (plan.error) return reply(false, plan.error);
    p = spawn(process.execPath, [fileURLToPath(import.meta.url), e.id, '--cwd', cwd, '--server', server, ...(accountId ? ['--user', accountId] : []), '--child', ...(n > 1 ? ['--instance', String(n)] : []), ...(verbose ? ['--verbose'] : [])], { cwd, env: { ...process.env, HEARTHCADE_NO_BROWSER: '1' }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  } catch (err) { rejectStart(err); return; }
  children.set(slot, p);
  let spawned = false;
  let lastLine = '';   // what it said last, for the page when it did not start
  const pipe = (stream, to) => { let buf = ''; stream.setEncoding('utf8'); stream.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1); if (l.trim()) { lastLine = l; to(tag + l); } } }); };
  pipe(p.stdout, (l) => console.log(l)); pipe(p.stderr, (l) => console.error(l));
  p.stdin.on('error', () => {});
  // A child that fails after spawning (a sign-in that no longer works, no network) tells the page why.
  const failed = (why) => sendWs({ type: 'launch_failed', agentId: e.id, error: `${label} did not start: ${why}`.slice(0, 300) });
  const plain = (l) => l.replace(/\x1b\[[0-9;]*m/g, '').replace(/^\s*[✗!]\s*/, '').trim();
  p.once('spawn', () => {
    spawned = true;
    if (stopping) return;
    reply(true);
    say(dim('bridge │ ') + (m.restore ? `Starting ${label} again (it was working here last time).` : `Starting ${label} here, from the console.`));
    try { store.addAgent(e.id, n); } catch (err) { say(yellow('! ') + `Could not remember ${label}: ${err?.message || err}`); }
  });
  p.on('error', (err) => {
    if (children.get(slot) === p) children.delete(slot);
    if (stopping) return;
    if (!spawned) { rejectStart(err); return; }
    say(red('✗ ') + `Could not start ${label}: ${err.message}`);
    failed(err.message);
  });
  // "close", not "exit": its last lines are read by then
  p.on('close', (code) => {
    if (children.get(slot) === p) children.delete(slot);
    if (!spawned || stopping) return;
    const quit = code === EXIT_QUIT, quick = !!code && !quit && Date.now() - began < LAUNCH_FAIL_MS;
    // stopped from the console, or a new start that did not start: the next run does not start it again. Any other end
    // (the computer restarting, the terminal closed, an agent from last time that could not start this once) keeps it.
    if (quit || (quick && !m.restore)) store.removeAgent(e.id, n);
    say(dim('bridge │ ') + `${label} stopped${code && !quit ? ` (code ${code})` : ''}.`);
    if (quick) failed(plain(lastLine) || `it stopped (code ${code}). The terminal running the workbench shows why.`);
  });
}

async function shutdown(code = 0) {
  // a second Ctrl+C, or a stop that takes too long, ends it at once: stopping never hangs the terminal
  if (stopping) { process.exit(code); return; }
  stopping = true;
  setTimeout(() => process.exit(code), 8000).unref?.();
  try { userMcp?.auth?.close?.(); } catch { /* ignore */ }
  for (const p of children.values()) { try { p.stdin.end(); } catch { /* gone */ } }
  try {
    if (core?.ext?.stopAndWait) { core.closed = true; clearInterval(core.devTimer); core.library?.close?.(); await core.ext.stopAndWait(1500); core.ext = null; }
  } catch (e) { say(dim('bridge │ ') + `Stopping: ${e?.message || e}`); }
  try { core?.stop(); } catch (e) { say(dim('bridge │ ') + `Stopping: ${e?.message || e}`); }
  for (const p of children.values()) { try { killProcessTree(p); } catch { /* gone */ } }
  try { ws?.close(1000, 'bye'); } catch { /* fine */ }
  // one quick try: Ctrl+C without a network should not hang (the site retires a run that never said it stopped)
  await call(`/acp/v1/bridges/${bridgeId}/stop`, {}, secret, { tries: 1, timeout: 5000, soft: true }).catch(() => {});
  process.exit(code);
}
process.on('SIGINT', () => { say(''); say('Stopping…'); shutdown(0); });
process.on('SIGTERM', () => shutdown(0));

// ----- helpers ------------------------------------------------------------------------------------------------------------
function help() {
  say(`${bold('hearthcade-acp')} ${PKG.version}: use your own coding agent in the HearthCade console (Agent Client Protocol).

  hearthcade-acp [--cwd <folder>]               start the workbench here; pick and start agents in the page
  hearthcade-acp <agent> [--cwd <folder>]       start a known agent (see "list")
  hearthcade-acp [--name <name>] -- <command…>   start any ACP agent by its command
  hearthcade-acp list                            the agents it knows
  hearthcade-acp logout                          forget this machine's connection
  More agents in the same folder start from the console: Add an agent.
  options: --server <url>  --new (connect again)  --verbose (show the agent's log)`);
}
function listAgents() {
  for (const a of CATALOG) { const l = launchPlan(a); say(`  ${bold(a.id.padEnd(20))} ${(a.name + ' ' + dim('v' + a.version)).padEnd(28)} ${dim(l.error ? 'not available here' : l.kind === 'binary' ? 'downloads ' + l.platform + ' build' : [l.command, ...l.args].join(' '))}`); }
  say(dim(`\n  The ACP Registry (agentclientprotocol.com/registry). Any other ACP agent: hearthcade-acp -- <its command>`));
}

/** The agent to start, from its registry entry: a command, or a binary to fetch first. */
/** A confirmed plugin agent as this bridge runs it. */
function pluginAgent(pa) {
  return { id: pa.id, name: pa.name, command: pa.run.command, args: pa.run.args, env: Object.fromEntries(pa.run.env.map((x) => [x.name, x.value])) };
}
function agentFrom(e) {
  const plan = launchPlan(e);
  if (plan.error) return { error: plan.error };
  const base = { id: e.id, name: e.name, version: e.version, website: e.website || e.repository };
  if (plan.kind !== 'binary') return { ...base, command: plan.command, args: plan.args, env: plan.env };
  return { ...base, command: null, args: [], prepare: (onProgress) => installBinary(e, plan, { onProgress }) };
}

async function mcpStdio() {
  // newline-delimited JSON-RPC on stdin/stdout ↔ Streamable HTTP on the local server. The address and the token come in
  // the environment the agent started this with (local.mjs); the token is dropped from it at once
  const url = process.env[MCP_URL_ENV], token = process.env[MCP_TOKEN_ENV];
  delete process.env[MCP_TOKEN_ENV];
  if (!url || !token) process.exit(2);
  let session = null, buf = '', pending = 0, ended = false;
  const out = (m) => process.stdout.write(JSON.stringify(m) + '\n');
  // stdin closed: the answers still on their way are written first, then it exits (B-13)
  const done = () => { if (ended && !pending) process.stdout.write('', () => process.exit(0)); };
  const handle = async (line) => { pending++; try { await handle1(line); } finally { pending--; done(); } };
  const handle1 = async (line) => {
    let msg; try { msg = JSON.parse(line); } catch { return; }
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer ' + token, ...(session ? { 'mcp-session-id': session } : {}) }, body: line });
      session = r.headers.get('mcp-session-id') || session;
      if (r.status === 202 || r.status === 204) return;
      const type = r.headers.get('content-type') || '';
      if (type.includes('text/event-stream')) {
        const text = await r.text();
        for (const block of text.split(/\r?\n\r?\n/)) { const data = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n'); if (data) { try { out(JSON.parse(data)); } catch { /* skip */ } } }
      } else {
        const j = await r.json().catch(() => null);
        if (Array.isArray(j)) j.forEach(out); else if (j) out(j);
        else if (msg.id !== undefined) out({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: `HTTP ${r.status}` } });
      }
    } catch (e) { if (msg.id !== undefined) out({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: String(e?.message || e) } }); }
  };
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (l) void handle(l); } });
  process.stdin.on('end', () => { ended = true; done(); setTimeout(() => process.exit(0), 120_000).unref(); });
  await new Promise(() => {});
}

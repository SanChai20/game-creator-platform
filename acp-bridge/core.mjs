// The ACP client that runs on the creator's machine.
//
// HearthCade's workbench is an Agent Client Protocol (ACP) client whose screen is a page of the console and whose body is
// this bridge. The bridge starts the creator's own agent (Claude Agent, Codex, Gemini CLI, Copilot, OpenCode, …) as a
// subprocess, speaks ACP v1 to it over stdio (newline-delimited JSON-RPC 2.0), and relays the conversation to every
// console page the creator has open, through the platform's relay. It owns everything that must happen once per agent
// process: `initialize`, the id space of requests, the transcript of each session, and the answers to the agent's own
// requests. Pages are views: any number can watch, and the first answer to a permission request wins.
//
// The protocol between views and the bridge (all JSON, one object per WebSocket message):
//   view → bridge   { type: 'hello', since? }                  the full state, then each session's transcript (since:
//                                                              { sessionId: seq } the page holds: only what is newer)
//                   { type: 'transcript_since', sessionId, afterSeq }  a session's entries changed after afterSeq
//                   { type: 'rpc', id, method, params }       an ACP request (only the methods in VIEW_METHODS)
//                   { type: 'cancel', sessionId }              session/cancel, and every open permission request of it
//                   { type: 'answer', key, optionId | null }   the answer to a permission request (null: cancelled)
//                   { type: 'restart' }                        start the agent again (after it exited)
//                   { type: 'mcp', id, op, … }                 the creator's own MCP servers for this agent (mcp.mjs):
//                                                              list | save | remove | toggle | oauth_start |
//                                                              oauth_finish | oauth_signout
//   bridge → views  { type: 'state', … }                       agent, capabilities, sessions, open requests
//                   { type: 'rpc_result', id, result | error } sent only to the view that asked
//                   { type: 'mcp_result', id, ok, error? } to the view that asked, and { type: 'mcp', mcpServers } to all
//                   { type: 'update', sessionId, seq, entry, merge? }  one transcript entry, or (merge) text to add to
//                                                              the entry entry._id; seq is the bridge's, one up each time
//                   { type: 'transcript', sessionId, entries, reset, done }  entries, in order; reset: the page drops what
//                                                              it has first. Each entry has _id (made) and _seq (last
//                                                              changed): a page keeps an entry by _id, newest _seq wins
//                   { type: 'ask', key, sessionId, params } / { type: 'answered', key, optionId, by }
//                   { type: 'session', session }                a session's summary changed
//                   { type: 'status', status, detail }          starting | ready | exited | failed
// Every message from a view carries `from` (its connection id, set by the relay, never by the page).
import { spawn as nodeSpawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { watchNpxDownload } from './download.mjs';
import { TeamAgent, TEAM_SERVER, TEAM_TOOL_NAMES } from './team.mjs';
import { RESERVED as MCP_RESERVED } from './mcp.mjs';
import { noteSeen } from './available.mjs';
import { HookCircuitBreaker, isEntryAllowed, readDraft, runChecks, runGates, runContext, spawnCommand, verifyEntryIntegrity, winCommandLine } from './plugins.mjs';
import { Extensions } from './extensions.mjs';
import { Library } from './library.mjs';
import { callTool, cardOfResult } from './views.mjs';
import { contextBlocks } from './team.mjs';

export { winCommandLine };

const PUBLISHING_DEFAULT_BRIEFING = (() => {
  try {
    const raw = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'plugin-example.json'), 'utf8'));
    return String(raw?.contributes?.briefing?.text?.en || '').trim();
  } catch { return ''; }
})();
const PUBLISHING_LINE_PREFIXES = ['Before publishing,', 'HearthCade hosts web games only'];

export const INIT_TIMEOUT = 60 * 60_000;
/** While starting, no new bytes and no output for this long: the console says it looks stuck and offers Retry. */
export const STALL_MS = 300_000;
export const PROTOCOL_VERSION = 1;
/** What a page may ask the agent to do. Everything else (fs, terminals, raw initialize) is refused. */
export const VIEW_METHODS = new Set(['session/new', 'session/load', 'session/resume', 'session/prompt', 'session/set_mode', 'session/set_config_option', 'session/set_model', 'session/list', 'session/close', 'authenticate', 'logout']);
const CHUNKS = new Set(['agent_message_chunk', 'agent_thought_chunk', 'user_message_chunk']);
/** The size each transcript entry was counted at (record), so trimming takes off exactly what was added. */
const sizes = new WeakMap();
const MAX_ENTRIES = 20000, MAX_CHARS = 24_000_000, MAX_LINE = 64 * 1024 * 1024;
const TRANSCRIPT_BATCH = 400;
/** The line of the hub's system prompt about HearthCade's game tools: left out while the Games plugin is off. */
export const GAMES_LINE = 'The "hearthcade" MCP server';
/** What the page hears when it asks for a file while the Files plugin is off in this folder. */
export const FILES_OFF = 'The Files plugin is off in this folder: the workbench does not open files from it.';
/** How often development mode looks for changed plugin files. */
const DEV_POLL_MS = 1500;

/** One agent subprocess and the ACP client state around it. */
export class BridgeCore {
  constructor(o) {
    this.agent = o.agent;                 // { id, name, command, args, env? }
    this.cwd = o.cwd;
    this.mcp = o.mcp || null;             // { http: url, headers } and/or { stdio: { command, args, env } }: the platform's tools
    this.teamMcp = o.teamMcp || null;     // the same shape: the "workbench" tools this bridge serves (team.mjs)
    this.plugins = o.plugins || null;     // the plugins of this computer (plugins.mjs, LocalPlugins)
    this.noExtensions = o.extensions === false;   // tests: no extension module is started
    this.bridgeInstanceId = o.bridgeInstanceId || randomUUID();
    this.hookBreaker = o.hookBreaker || new HookCircuitBreaker(this.bridgeInstanceId);
    this.lazyStart = o.lazyStart ?? (typeof o.agent?.id === 'string' && o.agent.id.startsWith('plugin:'));
    this.readyTimeoutMs = o.readyTimeoutMs ?? 15_000;
    this.deferred = false;
    this.publishingEnabled = o.publishingEnabled ?? true;
    this.platformBriefing = o.platformBriefing || PUBLISHING_DEFAULT_BRIEFING;
    this.pluginState = { off: [], enabled: null, remote: [], views: [], settings: {}, featuresOff: [] };   // from the hub: entries switched off/enabled for this agent, the account's remote tools
    this.userMcp = o.userMcp || null;     // the creator's own MCP servers on this computer (mcp.mjs, McpConfig)
    this.systemPrompt = o.systemPrompt || '';
    // how long an agent may take to open a conversation from an earlier run again before the message is given back
    this.loadTimeout = o.loadTimeout ?? 60_000;
    this.updateFlushMs = Number(o.updateFlushMs) > 0 ? Number(o.updateFlushMs) : 0;
    this._sendRaw = o.send;
    this._pendingUpdate = null;
    this._updateTimer = null;
    this.send = (msg) => { this.flushUpdate(); this._sendRaw(msg); };   // (msg) => void, to the relay
    this.log = o.log || (() => {});
    this.spawn = o.spawn || nodeSpawn;
    this.platform = o.platform || process.platform;
    this.watchDownload = o.watchDownload === undefined ? watchNpxDownload : o.watchDownload;   // null: no download watch
    this.stallMs = o.stallMs || STALL_MS;
    this.readOnlyTools = o.readOnlyTools || [];   // platform tools that only read (names on the hearthcade MCP server)
    this.stopAsked = new Map();          // sessionId → when a page asked to stop its turn
    this.progress = null;                 // while starting: { phase, bytes, total, line, stalled }
    this.clientInfo = o.clientInfo || { name: 'hearthcade-workbench', title: 'HearthCade Workbench', version: '2.1.0' };
    this.status = 'idle'; this.statusDetail = '';
    this.init = null;                     // the agent's initialize result
    this.sessions = new Map();            // sessionId → session
    this.pending = new Map();             // our request id → { resolve, reject, view?, viewId? }
    this.asks = new Map();                // key → { agentId, sessionId, params, at }
    this.activePrompts = new Map();       // sessionId → { execId, rpcId, abandon }
    this.abandonedRpcs = new Map();       // rpcId → { sid, execId }
    this.isolatedSessions = new Map();    // sessionId → { execId, reason }
    this.nextId = 1; this.nextAsk = 1; this.nextExec = 1; this.seq = 0;
    this.stderr = []; this.stderrTotal = 0;
    this.proc = null; this.buf = '';
    this.lastStopConfirmed = true;
    this.closed = false;
    this.seenHome = o.noteSeen ? (typeof o.noteSeen === 'string' ? o.noteSeen : '') : undefined;   // where agents-seen.json lives ('' : the home folder); off in the tests
    this.team = o.team === false ? null : new TeamAgent(this, o.team && typeof o.team === 'object' ? o.team : {});   // working with the other agents in this folder
    // what this agent kept on this computer from earlier runs in this folder (store.mjs): its sessions come back
    // listed with their conversations, and are reopened (session/load) when the creator writes in one again
    this.store = o.store || null; this.storeKey = o.storeKey || (this.agent ? this.agent.id : 'agent');
    this.prefs = {};                      // the settings chosen last: { modeId, modelId, config: { id: value } }
    if (this.store) this.restore(this.store.load(this.storeKey));
  }

  // ----- kept between runs -------------------------------------------------------------------------
  restore(saved) {
    this.prefs = saved.prefs || {};
    for (const x of saved.sessions) {
      if (!x || typeof x.sessionId !== 'string' || this.sessions.has(x.sessionId)) continue;
      const entries = Array.isArray(x.entries) ? x.entries : [];
      this.sessions.set(x.sessionId, { sessionId: x.sessionId, title: String(x.title || ''), cwd: this.cwd, createdAt: x.createdAt || Date.now(), updatedAt: x.updatedAt || Date.now(), running: false, attached: false, stopReason: null,
        modes: x.modes || null, configOptions: x.configOptions || null, models: x.models || null, commands: [], usage: x.usage || null, entries, chars: entries.reduce((n, e) => n + JSON.stringify(e).length, 0),
        ...(x.team ? { team: true } : {}), ...(x.consult ? { consult: true } : {}), ...(x.trimmed ? { trimmed: true, trimmedSeq: Number(x.trimmedSeq) || 0 } : {}), earlier: true });
      for (const e of entries) { if (!e || typeof e !== 'object') continue; e._id ??= e._seq; if (e._seq > this.seq) this.seq = e._seq; sizes.set(e, JSON.stringify(e).length); }
    }
    if (this.team && saved.taskSid && this.sessions.has(saved.taskSid)) this.team.sid = saved.taskSid;
    if (this.team && saved.leadSid && this.sessions.has(saved.leadSid)) this.team.leadSid = saved.leadSid;
    if (this.team && saved.consultSid && this.sessions.has(saved.consultSid)) this.team.consultSid = saved.consultSid;
  }
  /** Keeps the sessions and settings on this computer (a moment later, or now when the bridge stops). */
  persist(now = false) {
    this.store?.save(this.storeKey, () => ({ sessions: [...this.sessions.values()], prefs: this.prefs, taskSid: this.team?.sid || null, leadSid: this.team?.leadSid || null, consultSid: this.team?.consultSid || null }), now);
  }
  /** The settings a session has now, as set_mode / set_model / set_config_option take them. */
  static settingsOf(s) {
    const config = {};
    for (const o of Array.isArray(s?.configOptions) ? s.configOptions : []) if (o && typeof o.id === 'string' && o.currentValue !== undefined) config[o.id] = o.currentValue;
    return { modeId: s?.modes?.currentModeId, modelId: s?.models?.currentModelId, config };
  }
  /** Sets a session to these settings where it differs and the agent offers them; what the agent turns down stays. */
  async applySettings(sid, want, force = false) {
    const s = this.sessions.get(sid);
    if (!s || !want) return;
    // settings put back (a session reopened, a new one given the last choice) are not a new choice: prefs stay as they are
    const ask = async (method, params) => { try { const r = await this.request(method, { sessionId: sid, ...params }); this.after(method, { sessionId: sid, ...params }, r, { keepPrefs: true }); } catch { /* not offered any more */ } };
    for (const [id, value] of Object.entries(want.config || {})) {
      const o = (this.sessions.get(sid)?.configOptions || []).find((x) => x?.id === id);
      if (o && (force || o.currentValue !== value)) await ask('session/set_config_option', { configId: id, value });
    }
    if (want.modelId && s.models && (force || s.models.currentModelId !== want.modelId) && (s.models.availableModels || []).some((m) => m?.modelId === want.modelId)) await ask('session/set_model', { modelId: want.modelId });
    if (want.modeId && s.modes && (force || s.modes.currentModeId !== want.modeId) && (s.modes.availableModes || []).some((m) => m?.id === want.modeId)) await ask('session/set_mode', { modeId: want.modeId });
  }
  /**
   * A session from an earlier run of the agent (or from before it restarted): the agent opens it again (session/load),
   * with the settings it had. Throws when the agent cannot.
   */
  async reopen(sid) {
    const s = this.sessions.get(sid);
    if (!s || s.attached) return;
    if (!this.init?.agentCapabilities?.loadSession) throw Object.assign(new Error(`This conversation is from an earlier run, and ${this.agent?.name || 'this agent'} cannot reopen one. Its history stays here: start a new session to go on.`), { rpc: { code: -32603, message: `This conversation is from an earlier run, and ${this.agent?.name || 'this agent'} cannot reopen one. Its history stays here: start a new session to go on.` } });
    const want = BridgeCore.settingsOf(s);
    s.reopening ||= (async () => {
      const keep = { entries: s.entries, chars: s.chars };
      s.entries = []; s.chars = 0;
      this.send({ type: 'transcript', sessionId: sid, entries: [], reset: true, done: true });   // the agent replays it
      try {
        this.log('bridge', `Opening a conversation from an earlier run again (${this.agent?.name || 'the agent'} replays it first)…`);
        let r;
        try { r = await this.request('session/load', this.withPlatform({ sessionId: sid }), this.loadTimeout); }
        catch (e) {
          if (!/timed out/.test(String(e?.message))) throw e;
          const message = `${this.agent?.name || 'The agent'} did not reopen this conversation from an earlier run within ${Math.round(this.loadTimeout / 1000)} s. Its history stays here: start a new session to go on.`;
          this.log('bridge', message);
          throw Object.assign(new Error(message), { rpc: { code: -32603, message } });
        }
        this.after('session/load', { sessionId: sid }, r);
        // an agent that opens it without replaying it: the conversation kept here stays
        if (!s.entries.length && keep.entries.length) { s.entries = keep.entries; s.chars = keep.chars; this.sendTranscript(null, sid); }
      } catch (e) {
        s.entries = keep.entries; s.chars = keep.chars; this.sendTranscript(null, sid);
        throw e;
      }
      delete s.earlier;
      // what it was set to before (an agent that opens a session may not keep its settings): set again
      await this.applySettings(sid, want, true);
    })().finally(() => { delete s.reopening; });
    return s.reopening;
  }
  /** Each new session starts with the settings chosen last. */
  async applyPrefs(sid) { if (Object.keys(this.prefs).length) await this.applySettings(sid, this.prefs); }

  // ----- the agent process -------------------------------------------------------------------------
  async start() {
    if (this.lazyStart && !this.proc && !this._startingNow) {
      this.deferred = true;
      this.startedAt = Date.now();
      this.progress = null;
      this.setStatus('ready', 'Ready (starts on first use)');
      return;
    }
    return this.startNow();
  }
  async ensureStarted() {
    if (this.proc && this.init) return;
    if (this._startingNow) return this._startingNow;
    this.deferred = false;
    this._startingNow = this.startNow({ waitReady: true }).finally(() => { this._startingNow = null; });
    return this._startingNow;
  }
  async startNow({ waitReady = false } = {}) {
    this.startedAt = Date.now();
    this.progress = { phase: 'starting', bytes: 0, total: null, line: '', stalled: false };
    // an agent the registry ships as a binary: download, check and unpack it first (once per version)
    if (this.agent.prepare && !this.agent.command) {
      const gen = Symbol('prepare'); this.preparing = gen;
      this.setStatus('starting', `Downloading ${this.agent.name}`);
      try {
        const got = await this.agent.prepare(({ bytes, total }) => { if (this.preparing === gen && this.status === 'starting') this.bumpProgress({ phase: 'downloading', bytes, total }); });
        if (this.preparing !== gen || this.closed) return;
        Object.assign(this.agent, { command: got.command, args: got.args || [], env: { ...(this.agent.env || {}), ...(got.env || {}) } });
      } catch (e) {
        if (this.preparing === gen) { this.failAll(e); this.setStatus('failed', String(e?.message || e)); }
        return;
      } finally { if (this.preparing === gen) this.preparing = null; }
      this.progress = { phase: 'starting', bytes: 0, total: null, line: '', stalled: false };
    }
    if (typeof this.agent?.id === 'string' && this.agent.id.startsWith('plugin:') && this.plugins?.agents) {
      const pa = this.plugins.agents().find((x) => x.id === this.agent.id);
      if (!pa) {
        const err = new Error(`"${this.agent.id}" is not a confirmed plugin agent on this computer.`);
        this.failAll(err); this.setStatus('failed', err.message);
        if (waitReady) throw err;
        return;
      }
      const integ = verifyEntryIntegrity(pa.dir, pa.entry);
      if (!integ.ok) {
        const err = new Error(`Plugin agent integrity check failed: ${integ.reason}`);
        this.failAll(err); this.setStatus('failed', err.message);
        if (waitReady) throw err;
        return;
      }
    }
    this.setStatus('starting', `${this.agent.command} ${(this.agent.args || []).join(' ')}`.trim());
    let proc;
    try {
      const env = { ...process.env, ...(this.agent.env || {}) };
      // Windows: avoid cmd.exe shell when resolving a direct .exe/Node binary; only fall back to hardened winCommandLine for .cmd/.bat shims.
      proc = spawnCommand(this.agent.command, this.agent.args || [], { cwd: this.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }, { platform: this.platform, spawn: this.spawn });
    } catch (e) { this.failAll(e); this.setStatus('failed', String(e?.message || e)); if (waitReady) throw e; return; }
    this.proc = proc; this.buf = '';
    const gen = proc;
    this.watchStart(gen);
    proc.on('error', (e) => { if (this.proc !== gen) return; this.setStatus('failed', e.code === 'ENOENT' ? `Command not found: ${this.agent.command}` : String(e.message || e)); this.failAll(e); });
    proc.on('exit', (code, signal) => {
      if (this.proc !== gen) return;
      this.proc = null;
      this.activePrompts.clear();
      this.abandonedRpcs.clear();
      this.isolatedSessions.clear();
      this.failAll(new Error('The agent exited.'));
      this.dropAsks();
      this.team?.onProcessRestarted?.(true);
      for (const s of this.sessions.values()) if (s.running) { s.running = false; this.emitSession(s); }
      if (this.closed || this.status === 'failed') return;
      if (this.status === 'starting') {
        // it ended before it was ready: a failed download or install, a missing command, a crash at start
        const why = [...this.stderr].reverse().find((l) => /\b(err|error|fail|failed|not found|not recognized|denied|ETIMEDOUT|ECONN\w*|ENOTFOUND|E\d{3})\b/i.test(l)) || this.stderr[this.stderr.length - 1];
        const missingWin = this.platform === 'win32' && (code === 1 || code === 9009) && isMissingWinCommand(this.agent.command);
        this.setStatus('failed', missingWin
          ? `Command not found: ${this.agent.command}`
          : `${signal ? `It was stopped by ${signal}` : `It exited (code ${code})`} before it was ready.${why ? ' ' + why.trim().slice(0, 300) : ''}`);
      } else this.setStatus('exited', signal ? `Stopped by ${signal}` : `Exit code ${code}`);
    });
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (d) => this.onStdout(d, gen));
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (d) => {
      for (const line of String(d).split(/\r?\n/)) if (line.trim()) { this.stderr.push(line.slice(0, 2000)); this.stderrTotal++; this.log('agent', line); if (this.proc === gen && this.status === 'starting') this.bumpProgress({ line: line.trim().slice(0, 300) }); }
      if (this.stderr.length > 200) this.stderr.splice(0, this.stderr.length - 200);
    });
    proc.stdin.on('error', () => {});
    const initTimeout = waitReady ? this.readyTimeoutMs : INIT_TIMEOUT;
    try {
      const r = await this.request('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        // The agent works in the creator's folder with its own tools; the console is a window onto it. So no client
        // file system or terminals: the agent's file edits and commands stay on the machine, under its own permissions.
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: this.clientInfo,
        // No short limit: the first run of an npx or uvx agent downloads it before it can answer, and some are large
        // (Codex brings a ~550 MB binary on Windows). While the process lives, it is still starting.
      }, initTimeout);
      if (r?.protocolVersion !== PROTOCOL_VERSION) {
        const err = new Error(`The agent speaks ACP version ${r?.protocolVersion}; the workbench speaks version ${PROTOCOL_VERSION}.`);
        this.setStatus('failed', err.message);
        this.kill();
        if (waitReady) throw err;
        return;
      }
      this.init = r;
      this.setStatus('ready', '');
      // remembered as an agent that works on this computer: a lead recruiting ranks it "ready" (available.mjs)
      if (this.seenHome !== undefined) noteSeen(this.agent?.id, { home: this.seenHome || undefined });
      this.team?.sendCaps();
      this.team?.onReady();
    } catch (e) {
      const msg = /timed out/i.test(String(e?.message || e)) && waitReady
        ? `The agent did not finish its readiness handshake within ${Math.round(initTimeout / 1000)}s.`
        : `The agent did not start: ${e?.message || e}`;
      if (this.proc === gen) { this.setStatus('failed', msg); this.kill(); }
      if (waitReady) throw new Error(msg);
    }
  }

  // ----- while starting: the first download, its log, and stalls ---------------------------------------------------
  watchStart(gen) {
    this.endWatch();
    let lastChange = Date.now();
    const npx = this.agent.command === 'npx' ? (this.agent.args || []).find((a) => !String(a).startsWith('-')) : null;
    if (npx && this.watchDownload) {
      this.watch = this.watchDownload({
        spec: npx, since: this.startedAt,
        onUpdate: ({ bytes, total }) => { if (this.proc === gen && this.status === 'starting') this.bumpProgress({ phase: 'downloading', bytes, total }); },
      });
    }
    this.onChange = () => { lastChange = Date.now(); };
    this.stallTimer = setInterval(() => {
      if (this.proc !== gen || this.status !== 'starting' || !this.progress) return;
      const stalled = Date.now() - lastChange > this.stallMs;
      if (stalled !== this.progress.stalled) this.bumpProgress({ stalled }, true);
    }, Math.min(5000, this.stallMs / 2));
    this.stallTimer.unref?.();
  }
  endWatch() {
    this.watch?.stop(); this.watch = null;
    clearInterval(this.stallTimer); this.stallTimer = null;
    clearTimeout(this.progressTimer); this.progressTimer = null;
  }
  bumpProgress(patch, quiet = false) {
    if (!this.progress) return;
    Object.assign(this.progress, patch);
    if (!quiet) { this.progress.stalled = false; this.onChange?.(); }
    // at most a few messages a second, whatever the agent prints
    if (this.progressTimer) return;
    this.progressTimer = setTimeout(() => {
      this.progressTimer = null;
      if (this.status === 'starting' && this.progress) this.send({ type: 'progress', progress: this.progress, stderr: this.stderr.slice(-40) });
    }, 400);
    this.progressTimer.unref?.();
  }

  /** Permission requests no one can answer any more (the agent stopped, or the session closed): the pages drop them. */
  dropAsks(sessionId = null) {
    for (const key of [...this.asks.keys()]) if (!sessionId || this.asks.get(key).sessionId === sessionId) { this.asks.delete(key); this.send({ type: 'answered', key, optionId: null, by: null }); }
  }

  /** Whether a human-operated session shares this agent process (so team recovery must not kill it automatically). */
  hasHumanSessions() {
    for (const s of this.sessions.values()) if (!s.team && (s.attached || s.running)) return true;
    if (this.team?.intervening?.size) return true;
    return false;
  }

  /** Stops the running agent process and waits until it is confirmed exited (or timeoutMs elapses). */
  async stopAndWait(timeoutMs = 3000) {
    const p = this.proc;
    if (!p) { this.lastStopConfirmed = true; return true; }
    let settled = false;
    const done = new Promise((resolve) => {
      const finish = (ok) => { if (!settled) { settled = true; clearTimeout(timer); resolve(ok); } };
      const timer = setTimeout(() => finish(false), timeoutMs);
      timer.unref?.();
      if (p.exitCode !== null && p.exitCode !== undefined) return finish(true);
      if (typeof p.once === 'function') {
        p.once('exit', () => finish(true));
        p.once('close', () => finish(true));
      } else {
        finish(true);
      }
    });
    this.kill();
    let ok = await done;
    if (!ok && this.platform !== 'win32') {
      try { p.kill('SIGKILL'); } catch { /* gone */ }
      ok = p.exitCode !== null && p.exitCode !== undefined;
    }
    this.lastStopConfirmed = ok;
    return ok;
  }

  kill() {
    const p = this.proc; this.proc = null;
    if (!p) return;
    // on Windows the process is cmd.exe; the agent under it (and what the agent started) only stops with its tree
    if (this.platform === 'win32' && p.pid) { try { this.spawn('taskkill', ['/pid', String(p.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on?.('error', () => {}); } catch { /* gone */ } }
    try { p.kill(); } catch { /* gone */ }
  }
  stop() { this.closed = true; this.flushUpdate(); clearInterval(this.devTimer); this.library?.close?.(); this.ext?.stop(); this.endWatch(); this.kill(); this.team?.onExit('The workbench stopped.'); this.persist(true); }
  /** Start again; with force, also when the agent is still running (a start that looks stuck). */
  async restart(force = false) {
    // two presses of Retry (or two pages) start it once (B-13)
    if (this.restarting) return this.restarting;
    this.restarting = this.restart1(force).finally(() => { this.restarting = null; });
    return this.restarting;
  }
  async restart1(force) {
    if (this.proc && !force) return;
    // stopAndWait lets go of the process first and confirms it exited before any new task starts
    if (this.proc) {
      this.endWatch();
      const stopped = await this.stopAndWait(3000);
      this.activePrompts.clear();
      this.abandonedRpcs.clear();
      this.isolatedSessions.clear();
      this.failAll(new Error('Restarted.'));
      this.dropAsks();
      this.team?.onProcessRestarted?.(stopped);
    }
    this.init = null; this.stderr = []; this.deferred = false;
    // the sessions stay listed: an agent that can load sessions picks them up again (session/load)
    for (const s of this.sessions.values()) { s.attached = false; s.running = false; this.emitSession(s); }
    await this.startNow({ waitReady: this.lazyStart });
  }

  onStdout(d, gen) {
    if (this.proc !== gen) return;
    this.buf += d;
    if (this.buf.length > MAX_LINE) { this.log('bridge', 'The agent sent a line over 64 MB; dropped.'); this.buf = ''; return; }
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim(); this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let msg; try { msg = JSON.parse(line); } catch { this.log('agent', line.slice(0, 500)); continue; }   // agents that print to stdout by mistake
      try { this.onAgent(msg); } catch (e) { this.log('bridge', `Could not handle a message from the agent: ${e?.message || e}`); }
    }
  }

  write(msg) {
    if (!this.proc) throw new Error('The agent is not running.');
    this.proc.stdin.write(JSON.stringify(msg) + '\n');
  }

  _request(method, params, timeout = 0) {
    const id = this.nextId++;
    const promise = new Promise((resolve, reject) => {
      let timer = null;
      if (timeout) timer = setTimeout(() => { if (this.pending.delete(id)) reject(new Error(`${method} timed out`)); }, timeout);
      this.pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); }, method, params, mark: this.stderrTotal });
      try { this.write({ jsonrpc: '2.0', id, method, params }); } catch (e) { this.pending.delete(id); clearTimeout(timer); reject(e); }
    });
    return { id, promise };
  }
  request(method, params, timeout = 0) { return this._request(method, params, timeout).promise; }

  /** Abandons an unresponsive session/prompt after its cancel grace period: isolates late callbacks and asks. */
  abandonPrompt(sid, reason = 'The agent did not stop after cancel.') {
    const active = this.activePrompts.get(sid);
    if (!active) return null;
    active.abandon(reason);
    return { execId: active.execId, rpcId: active.rpcId };
  }

  failAll(e) {
    for (const [id, p] of this.pending) { this.pending.delete(id); p.reject(e); }
    // a member's question to its lead waits on this agent's turn: it ends with it
    this.team?.onExit(`The agent stopped (${String(e?.message || e).slice(0, 120)}).`);
  }

  onAgent(msg) {
    if (msg.id !== undefined && msg.id !== null && !msg.method) {          // a response to one of ours
      const ab = this.abandonedRpcs.get(msg.id);
      if (ab) {
        this.abandonedRpcs.delete(msg.id);
        if (this.isolatedSessions.get(ab.sid)?.execId === ab.execId) this.isolatedSessions.delete(ab.sid);
        this.log('bridge', `Ignored late response from cancelled execution ${ab.execId}.`);
        this.team?.onAbandonedSettled?.(ab.sid, ab.execId);
        return;
      }
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) {
        // what the agent printed while it handled this request often says more than the error ("Internal error")
        // (stderr is another pipe: give its last lines a moment to arrive)
        setTimeout(() => {
          const n = Math.min(40, this.stderrTotal - p.mark);
          const err = agentError(msg.error, n > 0 ? this.stderr.slice(-n) : []);
          p.reject(Object.assign(new Error(err.message), { rpc: err }));
        }, 150);
      }
      else p.resolve(msg.result ?? null);
      return;
    }
    if (msg.method && msg.id !== undefined && msg.id !== null) return this.onAgentRequest(msg);
    if (msg.method === 'session/update') return this.onUpdate(msg.params || {});
    // other notifications are ignored, as the protocol asks
  }

  onAgentRequest(msg) {
    const reply = (result, error) => { try { this.write(error ? { jsonrpc: '2.0', id: msg.id, error } : { jsonrpc: '2.0', id: msg.id, result }); } catch { /* gone */ } };
    if (msg.method === 'session/request_permission') {
      const params = msg.params || {};
      // an execution that ignored cancel is isolated: every late permission request is refused without asking the creator
      if (params.sessionId && this.isolatedSessions.has(params.sessionId)) {
        const opts = Array.isArray(params.options) ? params.options : [];
        const no = opts.find((o) => o.kind === 'reject_once') || opts.find((o) => String(o.kind).startsWith('reject'));
        reply({ outcome: no ? { outcome: 'selected', optionId: no.optionId } : { outcome: 'cancelled' } });
        return;
      }
      // during a team task, a write outside the member's folders is turned down without asking
      const no = this.team?.filterAsk(params);
      if (no && !no.warn) {
        if (params.toolCall?.toolCallId) this.record(params.sessionId, { sessionUpdate: 'tool_call_update', ...params.toolCall });
        this.record(params.sessionId, { sessionUpdate: '_notice', text: no.note });
        // the agent's own "reject" when it offers one; else the ask is cancelled, never allowed (S-03)
        reply({ outcome: no.optionId ? { outcome: 'selected', optionId: no.optionId } : { outcome: 'cancelled' } });
        return;
      }
      const key = 'a' + this.nextAsk++;
      this.asks.set(key, { agentId: msg.id, sessionId: params.sessionId, params, at: Date.now(), reply });
      // the tool call it is about shows up in the transcript as well, with its title and content
      if (params.toolCall?.toolCallId) this.record(params.sessionId, { sessionUpdate: 'tool_call_update', ...params.toolCall });
      // a member limited to folders runs a command that looks like it writes: the creator decides, warned (Task 1.3)
      this.send({ type: 'ask', key, sessionId: params.sessionId, params, ...(no?.warn ? { warning: no.warn } : {}) });
      return;
    }
    // fs/*, terminal/*, elicitation and anything newer: not offered in initialize, so refused
    reply(undefined, { code: -32601, message: `Method not supported by the HearthCade workbench: ${msg.method}` });
  }

  // ----- sessions and transcripts ----------------------------------------------------------------
  session(id, init) {
    let s = this.sessions.get(id);
    if (!s) {
      s = { sessionId: id, title: '', cwd: this.cwd, createdAt: Date.now(), updatedAt: Date.now(), running: false, attached: true, stopReason: null,
        modes: null, configOptions: null, models: null, commands: [], usage: null, entries: [], chars: 0, ...init };
      this.sessions.set(id, s);
    }
    return s;
  }

  summary(s) {
    const { entries, chars, reopening, ...rest } = s; void entries; void chars; void reopening;
    return rest;
  }

  emitSession(s) { this.send({ type: 'session', session: this.summary(s) }); this.persist(); }

  onUpdate(params) {
    const id = params.sessionId, u = params.update;
    if (!id || !u || typeof u.sessionUpdate !== 'string') return;
    if (this.isolatedSessions.has(id)) return;
    const s = this.session(id);
    let meta = false;
    switch (u.sessionUpdate) {
      case 'current_mode_update': if (s.modes) { s.modes = { ...s.modes, currentModeId: u.currentModeId }; meta = true; } break;
      case 'config_option_update': s.configOptions = u.configOptions || null; meta = true; break;
      case 'available_commands_update': s.commands = Array.isArray(u.availableCommands) ? u.availableCommands : []; meta = true; break;
      case 'session_info_update': if (typeof u.title === 'string') { s.title = u.title.slice(0, 200); meta = true; } break;
      // cost is the session's running total: an update without one keeps the last (a task takes its part of it: team.mjs taskMetrics)
      case 'usage_update': s.usage = { used: u.used, size: u.size, cost: u.cost || s.usage?.cost || null }; meta = true; break;
    }
    if (meta) { s.updatedAt = Date.now(); this.emitSession(s); }
    // commands, config and usage are state, not conversation
    if (u.sessionUpdate === 'available_commands_update' || u.sessionUpdate === 'config_option_update' || u.sessionUpdate === 'usage_update' || u.sessionUpdate === 'session_info_update') return;
    this.record(id, u);
  }

  /** Flushes any buffered streaming transcript chunk before non-chunk messages or bridge shutdown. */
  flushUpdate() {
    if (this._updateTimer) { clearTimeout(this._updateTimer); this._updateTimer = null; }
    const u = this._pendingUpdate;
    if (!u) return;
    this._pendingUpdate = null;
    this._sendRaw(u);
  }

  /** Coalesces rapid consecutive text chunks into a single update frame when `updateFlushMs` > 0. */
  _emitUpdate(msg) {
    if (!this.updateFlushMs) { this._sendRaw(msg); return; }
    const isStreamChunk = CHUNKS.has(msg.entry.sessionUpdate) && msg.entry.content?.type === 'text' && !msg.entry._final;
    const p = this._pendingUpdate;
    if (isStreamChunk && msg.merge && p && p.sessionId === msg.sessionId && p.entry._id === msg.entry._id && p.entry.sessionUpdate === msg.entry.sessionUpdate && p.entry.content?.type === 'text') {
      p.entry.content.text += msg.entry.content.text;
      p.seq = msg.seq;
      p.entry._seq = msg.seq;
      return;
    }
    this.flushUpdate();
    if (isStreamChunk) {
      this._pendingUpdate = { ...msg, entry: { ...msg.entry, content: { ...msg.entry.content } } };
      this._updateTimer = setTimeout(() => this.flushUpdate(), this.updateFlushMs);
      this._updateTimer.unref?.();
    } else {
      this._sendRaw(msg);
    }
  }

  /** Adds an entry to a session's transcript and sends it to every view. Text chunks of one message are merged. */
  record(sessionId, entry) {
    const s = this.session(sessionId);
    const seq = ++this.seq;
    const last = s.entries[s.entries.length - 1];
    let id = seq, merge = false;
    if (last && CHUNKS.has(entry.sessionUpdate) && last.sessionUpdate === entry.sessionUpdate && entry.content?.type === 'text' && last.content?.type === 'text'
        && (last.messageId ?? null) === (entry.messageId ?? null) && !last._final) {
      last.content = { ...last.content, text: last.content.text + entry.content.text };
      // the entry changed now: a page that asks for what changed since an earlier seq gets it whole (Task 1.7)
      last._seq = seq; id = last._id; merge = true;
      // counted as it is stored (escapes included), and the same amount comes off when the entry is dropped
      const n = JSON.stringify(entry.content.text).length - 2;
      sizes.set(last, (sizes.get(last) || 0) + n); s.chars += n;
    } else {
      const e = { ...entry, _id: seq, _seq: seq }, n = JSON.stringify(e).length;
      s.entries.push(e); sizes.set(e, n); s.chars += n;
    }
    // keep a transcript bounded: drop the oldest entries (the page says the start was trimmed); a page that missed one
    // of them gets the whole transcript again (trimmedSeq)
    while (s.entries.length > MAX_ENTRIES || s.chars > MAX_CHARS) {
      const gone = s.entries.shift(); if (!gone) break;
      s.chars = Math.max(0, s.chars - (sizes.get(gone) ?? JSON.stringify(gone).length)); s.trimmed = true;
      s.trimmedSeq = Math.max(s.trimmedSeq || 0, gone._seq || 0);
    }
    s.updatedAt = Date.now();
    this._emitUpdate({ type: 'update', sessionId, seq, entry: { ...entry, _id: id, _seq: seq }, ...(merge ? { merge: true } : {}) });
    this.persist();
    this.team?.onRecord(sessionId, entry);
  }

  // ----- the views -------------------------------------------------------------------------------
  state() {
    return {
      type: 'state', status: this.status, detail: this.statusDetail, since: this.startedAt || null, progress: this.progress,
      agent: { id: this.agent.id, name: this.agent.name, command: [this.agent.command, ...(this.agent.args || [])].join(' ') },
      cwd: this.cwd, init: this.init, stderr: this.stderr.slice(-40), mcp: !!this.mcp,
      deferred: !!this.deferred,
      publishing: !!this.publishingEnabled,
      featuresOff: this.pluginState.featuresOff || [],
      ...(this.userMcp ? { mcpServers: this.mcpView() } : {}),
      ...(this.ext ? { extensions: this.ext.list() } : {}),
      circuitBreakers: this.hookBreaker.status(),
      devMode: !!this.devMode, ...(this.library ? { library: this.library.pending() } : {}),
      sessions: [...this.sessions.values()].map((s) => this.summary(s)),
      asks: [...this.asks].map(([key, a]) => ({ key, sessionId: a.sessionId, params: a.params })),
    };
  }

  setStatus(status, detail) {
    this.status = status; this.statusDetail = detail || '';
    if (status !== 'starting') { this.endWatch(); if (status === 'ready') this.progress = null; }
    this.send({ type: 'status', status, detail: this.statusDetail, since: this.startedAt || null, progress: this.progress, init: this.init, stderr: status === 'failed' || status === 'exited' ? this.stderr.slice(-40) : undefined });
  }

  /** A session's whole transcript: the page drops what it had (reset). */
  sendTranscript(to, sessionId) { return this.sendTranscriptSince(to, sessionId, 0); }
  /**
   * What changed in a session after `afterSeq` (Task 1.7): the entries made or changed since, in order. When the page
   * cannot have the rest (it asks from 0, or entries it never got were dropped to keep the transcript bounded), the whole
   * transcript, with reset. Always at least one message, the last one done.
   */
  sendTranscriptSince(to, sessionId, afterSeq) {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    const after = Number.isFinite(afterSeq) && afterSeq > 0 ? afterSeq : 0;
    const reset = !after || (s.trimmedSeq || 0) > after;
    const all = reset ? s.entries : s.entries.filter((e) => e._seq > after);
    if (!all.length) return this.send({ type: 'transcript', to, sessionId, entries: [], reset, done: true, trimmed: !!s.trimmed });
    for (let i = 0; i < all.length; i += TRANSCRIPT_BATCH) {
      const part = all.slice(i, i + TRANSCRIPT_BATCH);
      this.send({ type: 'transcript', to, sessionId, entries: part, reset: reset && i === 0, done: i + TRANSCRIPT_BATCH >= all.length, trimmed: !!s.trimmed });
    }
  }

  /** A message from a view, through the relay. */
  async onView(m) {
    const from = m.from;
    if (!m || typeof m.type !== 'string') return;
    switch (m.type) {
      // the account's plugin library (library.mjs): only the hub sends these
      case 'bundles': if (!from) this.lib()?.onList(m.list); return;
      case 'bundle_data': if (!from) this.lib()?.onData(m); return;
      // the creator answers the library's card for this computer, on a page
      case 'bundle_confirm': case 'bundle_decline': return this.bundleAnswer(m, from);
      case 'team_state': case 'team_reply': case 'task': case 'task_cancel': case 'consult': case 'consult_cancel': case 'clarification_reply': case 'plugin_result':
        // only the hub sends these (it never forwards them from a page, and a page's message always carries `from`)
        if (!from) {
          if (m.type === 'team_state') this.setPluginState(m.plugins, m.platformBriefing);
          this.team?.onHub(m);
        }
        return;
      case 'hello': {
        // a page that reconnects says what it holds of each session: it gets only what is newer
        const since = m.since && typeof m.since === 'object' ? m.since : {};
        this.send({ ...this.state(), to: from, ...(typeof m.helloId === 'string' ? { helloId: m.helloId } : {}) });
        for (const s of this.sessions.values()) this.sendTranscriptSince(from, s.sessionId, Number(since[s.sessionId]) || 0);
        return;
      }
      case 'transcript_since': return this.sendTranscriptSince(from, String(m.sessionId || ''), Number(m.afterSeq) || 0);
      case 'restart': return this.restart(!!m.force);
      case 'cancel': return this.cancel(String(m.sessionId || ''));
      case 'abort_run': return this.abortRun(m.reason);
      case 'answer': return this.answer(String(m.key || ''), m.optionId ?? null, from);
      case 'rpc': return this.rpc(m, from);
      // the creator is looking at this session: as the lead, reports wake it there (Task 1.4)
      case 'focus_session': this.team?.focusSession(String(m.sessionId || '')); return;
      case 'mcp': return this.mcpOp(m, from);
      case 'plugin_view': return this.pluginView(m, from);
      case 'plugin_command': return this.pluginCommand(m, from);
      case 'plugin_ui': return this.pluginUi(m, from);
      case 'plugin_ui_call': return this.pluginUiCall(m, from);
      // development mode: only from a page (a message the hub sends on its own has no `from`), the creator's switch
      case 'dev_mode': if (from) this.setDevMode(m.on === true); return;
      // the creator asks to keep a plugin in development for every folder: proposed as an agent proposes it, by id only
      case 'plugin_promote': if (from) return this.promoteDev(m, from); return;
    }
  }

  // ----- plugins (plugins.mjs) ------------------------------------------------------------------------------------------
  /** What the hub says of plugins for this agent: names switched off, and the account's remote tools (addresses only). */
  setPluginState(x, topPlatformBriefing) {
    const off = Array.isArray(x?.off) ? x.off.filter((k) => typeof k === 'string' && k.length < 200) : [];
    const enabled = Array.isArray(x?.enabled) ? x.enabled.filter((k) => typeof k === 'string' && k.length < 200) : null;
    const remote = Array.isArray(x?.remote) ? x.remote.filter((r) => r && typeof r === 'object').slice(0, 16) : [];
    const views = Array.isArray(x?.views) ? x.views.filter((v) => v && typeof v.plugin === 'string' && typeof v.id === 'string' && (typeof v.tool === 'string' || typeof v.extension === 'string' || typeof v.ui === 'string')).slice(0, 40) : [];
    // the account's values for the settings of the plugins on here (never a secret one: those are this computer's)
    const settings = {};
    if (x?.settings && typeof x.settings === 'object') for (const [id, v] of Object.entries(x.settings).slice(0, 60)) if (v && typeof v === 'object' && !Array.isArray(v)) settings[id] = Object.fromEntries(Object.entries(v).filter(([, y]) => ['boolean', 'number', 'string'].includes(typeof y)).slice(0, 20));
    const featuresOff = Array.isArray(x?.featuresOff) ? x.featuresOff.filter((f) => typeof f === 'string' && /^[a-z-]{1,32}$/.test(f)).slice(0, 32) : [];
    const rawBriefing = topPlatformBriefing !== undefined ? topPlatformBriefing : x?.platformBriefing;
    const prevBriefing = this.platformBriefing;
    if (Array.isArray(rawBriefing)) {
      this.platformBriefing = rawBriefing.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim()).join('\n');
    } else if (typeof rawBriefing === 'string') {
      this.platformBriefing = rawBriefing;
    }
    if (this.platformBriefing) {
      this._seenBriefingLines ??= new Set();
      for (const line of this.platformBriefing.split('\n')) if (line) this._seenBriefingLines.add(line);
    }
    const prevOff = new Set(this.pluginState.off || []);
    const prevEnabled = Array.isArray(this.pluginState.enabled) ? new Set(this.pluginState.enabled) : null;
    const nextPublishing = typeof x?.publishing === 'boolean'
      ? x.publishing
      : !featuresOff.includes('publishing') && !off.includes('hearthcade-publishing') && (enabled === null || enabled.includes('hearthcade-publishing') || enabled.some((k) => k.startsWith('hearthcade-publishing ')));
    const pubChanged = nextPublishing !== this.publishingEnabled || this.platformBriefing !== prevBriefing || JSON.stringify(featuresOff) !== JSON.stringify(this.pluginState.featuresOff || []);
    const changed = !this.pluginStateSeen
      || JSON.stringify(off) !== JSON.stringify(this.pluginState.off)
      || JSON.stringify(enabled) !== JSON.stringify(this.pluginState.enabled ?? null)
      || JSON.stringify(settings) !== JSON.stringify(this.pluginState.settings || {})
      || pubChanged;
    // Manual re-enable: only clear circuit breaker pause when an entry transitions from disabled -> enabled.
    if (this.pluginStateSeen) {
      const resetSwitch = (k) => {
        const parts = String(k || '').split(' ');
        const pluginId = parts[0];
        if (!pluginId) return;
        const name = parts.length >= 3 ? parts.slice(2).join(' ') : undefined;
        this.hookBreaker.reset({ pluginId, ...(name ? { name } : {}) });
      };
      for (const k of prevOff) {
        if (!off.includes(k) && (!enabled || enabled.includes(k))) resetSwitch(k);
      }
      if (enabled) {
        for (const k of enabled) {
          if (!off.includes(k) && (prevOff.has(k) || (prevEnabled && !prevEnabled.has(k)))) resetSwitch(k);
        }
      }
    }
    this.pluginState = { off, enabled, remote, views, settings, featuresOff };
    this.publishingEnabled = nextPublishing;
    this.pluginStateSeen = true;
    // the extension modules start once the hub said what is switched off/enabled here, and follow each change of it
    if (changed) {
      this.extHost()?.sync({ off, enabled });
      if (pubChanged) {
        this.send({ type: 'plugin_capabilities', publishing: this.publishingEnabled, featuresOff, off, enabled });
        this.team?.sendCaps?.(true);
      }
    }
  }
  /**
   * Development mode (design 13.4), for this folder and this session only: the plugins in <folder>/.hearthcade/plugins/
   * run as they are, and a change reloads them within DEV_POLL_MS. Off when the creator turns it off or the bridge stops;
   * never kept on disk.
   */
  setDevMode(on) {
    if (!this.plugins || this.closed || on === !!this.devMode) return this.sendDevState();
    this.devMode = on;
    this.plugins.setDev?.(on ? this.cwd : null);
    clearInterval(this.devTimer); this.devTimer = null;
    this.log('bridge', on ? `Development mode is on: the plugins in ${this.cwd}/.hearthcade/plugins run as they are until it is turned off or this bridge stops.` : 'Development mode is off.');
    if (on) {
      this.devStampNow = this.plugins.devStamp();
      this.devTimer = setInterval(() => { const st = this.plugins.devStamp(); if (st !== this.devStampNow) { if (this.ext?.busy?.()) return; this.devStampNow = st; void this.reloadDev(); } }, DEV_POLL_MS);
      this.devTimer.unref?.();
    }
    void this.reloadDev();
  }
  /** Loads the development plugins again: the extensions follow, the hub and the pages hear. Returns how each is. */
  async reloadDev() {
    this.extHost()?.sync({ off: this.pluginState.off, enabled: this.pluginState.enabled });
    this.sendDevState();
    const ext = this.ext;
    // give a changed extension a moment to start, so the answer says whether it runs
    for (let i = 0; i < 40 && ext?.list().some((x) => x.status === 'starting'); i++) await new Promise((r) => setTimeout(r, 100));
    return (this.devMode ? this.plugins.devPlugins() : []).map((m) => ({ id: m.id, version: m.version, error: m.error, problems: m.problems, extensions: (ext?.list() || []).filter((x) => x.plugin === m.id) }));
  }
  /** Tells the hub (which shows the folder's plugins on the page, for this folder only) and the pages. */
  sendDevState() {
    if (!this.plugins) return;
    let report = [];
    try { report = this.devMode ? this.plugins.devReport() : []; } catch (e) { this.log('bridge', `The plugins in development could not be read: ${e?.message || e}`); }
    this.send({ type: 'plugins_dev', on: !!this.devMode, plugins: report });
  }
  /** The account's plugin library on this computer (library.mjs), made when first needed. */
  lib() {
    if (!this.plugins || this.closed || this.noExtensions) return null;
    this.library ??= new Library({
      lp: this.plugins, send: (m) => this.send(m), log: (t) => this.log('bridge', t),
      onChange: () => this.send({ type: 'library', pending: this.library.pending() }),
    });
    return this.library;
  }
  async bundleAnswer(m, from) {
    const reply = (ok, more) => this.send({ type: 'bundle_result', to: from, id: m.id ?? null, ok, ...more });
    if (!from || !this.library) return reply(false, { error: 'Nothing waits on this computer.' });
    try {
      if (m.type === 'bundle_decline') this.library.decline(String(m.plugin || ''), String(m.hash || ''));
      else { const p = this.library.confirm(String(m.plugin || ''), String(m.hash || '')); this.log('bridge', `Installed the plugin "${p.name}" ${p.version} from the account, as confirmed on the page.`); this.sendPlugins(); }
      reply(true);
    } catch (e) { reply(false, { error: String(e?.message || e).slice(0, 300) }); }
  }
  /** The extension modules of this computer's plugins (extensions.mjs), made when first needed. */
  /** Whether a feature of the workbench is switched off here (its official plugin), as the hub said. */
  featureOff(f) { return !!this.pluginState.featuresOff?.includes(f); }
  /** A plugin's settings as its hooks, tool servers and extension modules get them (plugins.mjs settingsFor). */
  pluginSettingsOf = (id) => { try { return this.plugins?.settingsFor ? this.plugins.settingsFor(id, this.pluginState.settings) : {}; } catch { return {}; } };
  extHost() {
    if (!this.plugins || this.closed || this.noExtensions) return null;
    this.ext ??= new Extensions({
      lp: this.plugins, folder: this.cwd, log: (t) => this.log('bridge', t), settings: this.pluginSettingsOf,
      bridgeInstanceId: this.bridgeInstanceId, breaker: this.hookBreaker,
      onChange: () => this.send({ type: 'extensions', extensions: this.ext.list(), circuitBreakers: this.hookBreaker.status() }),
      onBreakerChange: (breakers) => this.send({ type: 'plugin_circuit_breakers', breakers }),
      onView: (plugin, view, card) => { this.viewCache?.delete(`${plugin}.${view}`); this.send({ type: 'plugin_view_push', plugin, view }); },
    });
    return this.ext;
  }
  /** A page runs a command an extension registered (hc.registerCommand), by plugin and name: the text it returns goes in
   *  that page's message box, to read and send. */
  /**
   * A plugin in development (.hearthcade/plugins/<id>/ of this folder) runs only in this folder. The creator asks, from the
   * page, to have it everywhere: the bridge reads it and proposes it, as plugin_propose does (the page names the id only,
   * never what runs). The creator then installs it on the proposal card: installed on this computer it is on in every
   * folder, and once its commands are confirmed here it goes to the account's library for the other computers.
   */
  async promoteDev(m, from) {
    const reply = (ok, more) => this.send({ type: 'plugin_promote_result', to: from, id: m.id ?? null, ok, ...more });
    if (!this.plugins || !this.team) return reply(false, { error: 'This agent cannot propose plugins (update the workbench on this computer).' });
    const d = readDraft(this.cwd, String(m.plugin || ''), { from: 'dev' });
    if (d.error) return reply(false, { error: String(d.error).slice(0, 300) });
    try {
      const r = await this.team.hub('plugin_propose', { manifest: d.manifest, note: 'You asked to install this plugin in development for every folder and computer.', hash: d.hash, files: d.files, commands: d.commands, from: d.from, at: d.at });
      reply(true, { proposal: r?.proposal?.id ?? null });
    } catch (e) { reply(false, { error: String(e?.message || e).slice(0, 300) }); }
  }
  async pluginCommand(m, from) {
    const reply = (ok, more) => this.send({ type: 'plugin_command_result', to: from, id: m.id ?? null, ok, ...more });
    if (!this.ext) return reply(false, { error: 'No extension runs here.' });
    try { reply(true, { text: await this.ext.command(String(m.plugin || ''), String(m.name || ''), m.input) }); }
    catch (e) { reply(false, { error: String(e?.message || e).slice(0, 300) }); }
  }
  /** Tells the hub which plugins this computer has and which of their commands were confirmed here: no command leaves. */
  /** The plugins' check hooks for an event, with what is switched off for this agent (plugins.mjs runChecks). */
  async runChecks(event, payload) {
    const a = await runChecks(this.plugins, event, payload, { off: this.pluginState.off, enabled: this.pluginState.enabled, settings: this.pluginSettingsOf, breaker: this.hookBreaker, bridgeInstanceId: this.bridgeInstanceId });
    return this.ext ? [...a, ...(await this.ext.checks(event, { folder: this.cwd, ...payload }))] : a;
  }
  /** Its gate and context hooks (design 12.5): a gate may stop a step, context adds labelled text. A paused hook is said
   *  in the bridge's log, which the console shows. */
  async runGates(event, payload) {
    const r = await runGates(this.plugins, event, { folder: this.cwd, ...payload }, { off: this.pluginState.off, enabled: this.pluginState.enabled, settings: this.pluginSettingsOf, breaker: this.hookBreaker, bridgeInstanceId: this.bridgeInstanceId });
    // then the extensions' gates (extensions.mjs), unless a hook stopped the step already
    if (!r.blocked && this.ext) { const x = await this.ext.gates(event, { folder: this.cwd, ...payload }); r.blocked = x.blocked; r.ran.push(...x.ran); }
    for (const n of r.notes) this.log('bridge', n);
    if (this.hookBreaker.status().some((b) => b.paused)) this.send({ type: 'plugin_circuit_breakers', breakers: this.hookBreaker.status() });
    return r;
  }
  async runContext(event, payload) {
    const r = await runContext(this.plugins, event, { folder: this.cwd, ...payload }, { off: this.pluginState.off, enabled: this.pluginState.enabled, settings: this.pluginSettingsOf, breaker: this.hookBreaker, bridgeInstanceId: this.bridgeInstanceId });
    if (this.ext) r.blocks.push(...(await this.ext.context(event, { folder: this.cwd, ...payload })).blocks);
    for (const n of r.notes) this.log('bridge', n);
    return r;
  }

  sendPlugins() {
    if (!this.plugins) return;
    // a plugin installed or confirmed here since: its extensions start (or stop) now
    if (this.pluginStateSeen) this.extHost()?.sync();
    if (this.devMode) this.sendDevState();
    try { this.send({ type: 'plugins_local', plugins: this.plugins.report() }); } catch (e) { this.log('bridge', `The plugins of this computer could not be read: ${e?.message || e}`); }
  }

  /**
   * A page asks for a plugin view (views.mjs): by plugin and view id only. The tool is the one the hub listed for that
   * view (switched on here); it is called on one of the plugin's own servers, as agents get them. One call at a time
   * per view, and a view asked again within 10 s gets the last answer.
   */
  async pluginView(m, from) {
    const reply = (ok, more) => this.send({ type: 'plugin_view_result', to: from, id: m.id ?? null, ok, ...more });
    const v = (this.pluginState.views || []).find((x) => x.plugin === m.plugin && x.id === m.view);
    if (!v || !this.plugins) return reply(false, { error: 'This view is not on here.' });
    // a view an extension draws: what it set last (hc.setView); it tells the pages when that changes
    if (v.extension) {
      const card = this.ext?.view(v.plugin, v.id);
      if (card !== undefined) return reply(true, { card });
      const x = this.ext?.list().find((e) => e.plugin === v.plugin && e.name === v.extension);
      return x?.status === 'running' ? reply(true, { card: null }) : reply(false, { error: x?.status === 'failed' ? `Its extension failed: ${x.error}`.slice(0, 300) : x ? 'Its extension is starting.' : 'Its extension is not on this computer, or not confirmed here yet.' });
    }
    const key = `${v.plugin}.${v.id}`, now = Date.now();
    this.viewCache ??= new Map();
    const hit = this.viewCache.get(key);
    if (hit?.pending) {
      try { return reply(true, { card: await hit.pending }); }
      catch (e) { return reply(false, { error: String(e?.message || e).slice(0, 300) }); }
    }
    if (hit && !m.force && now - hit.at < 10_000) return reply(true, { card: hit.card });
    const [server, tool] = v.tool.split('.');
    if (!isEntryAllowed(v.plugin, 'mcpServers', server, { off: this.pluginState.off, enabled: this.pluginState.enabled })) {
      return reply(false, { error: 'Its tool server is switched off here.' });
    }
    let spec;
    try {
      spec = this.plugins.viewServer(v.plugin, server, { off: this.pluginState.off, enabled: this.pluginState.enabled, remote: this.pluginState.remote, settings: this.pluginSettingsOf, folder: this.cwd });
    } catch (e) {
      return reply(false, { error: String(e?.message || e).slice(0, 300) });
    }
    const callView = async () => {
      if (!spec && this.ext?.hasTools?.(v.plugin, server)) {
        const res = await this.ext.callTool(v.plugin, server, tool, {});
        return cardOfResult(res, '');
      }
      if (!spec) throw new Error('Its tool server is not on this computer, or not confirmed here yet.');
      const res = await callTool(spec.url ? spec : { ...spec, env: [...(spec.env || []), { name: 'HEARTHCADE_FOLDER', value: String(this.cwd || '') }] }, tool, {});
      return cardOfResult(res, '');
    };
    const pending = callView();
    this.viewCache.set(key, { pending, at: now });
    try {
      const card = await pending;
      if (this.viewCache.get(key)?.pending === pending) this.viewCache.set(key, { card, at: Date.now() });
      reply(true, { card });
    } catch (e) {
      if (this.viewCache.get(key)?.pending === pending) this.viewCache.delete(key);
      reply(false, { error: String(e?.message || e).slice(0, 300) });
    }
  }

  /**
   * A page asks for a plugin's own page (a view drawn by a "ui" entry), by plugin and view id only: the HTML of the file
   * confirmed on this computer, which the page runs in an isolated pane (a sandboxed frame on another site, with no
   * network and no account). Nothing is run here.
   */
  pluginUi(m, from) {
    const reply = (ok, more) => this.send({ type: 'plugin_ui_result', to: from, id: m.id ?? null, ok, ...more });
    const v = (this.pluginState.views || []).find((x) => x.plugin === m.plugin && x.id === m.view && typeof x.ui === 'string');
    if (!v || !this.plugins) return reply(false, { error: 'This page is not on here.' });
    if (!isEntryAllowed(v.plugin, 'ui', v.ui, { off: this.pluginState.off, enabled: this.pluginState.enabled })) return reply(false, { error: 'This page is switched off here.' });
    const r = this.plugins.uiPage(v.plugin, v.ui);
    return r.error ? reply(false, { error: r.error }) : reply(true, { html: r.html, hash: r.hash, reads: r.reads, connect: r.connect || [] });
  }

  /**
   * A plugin's page calls one of its own plugin's tools (hc.call): "<server>.<tool>", a tool server or an extension of
   * that same plugin, confirmed and on here, as a view's tool is called. Only while the plugin has a page on here; the
   * arguments are a JSON object of at most 16 KB; four calls at a time per plugin. The answer is the tool's text and
   * structured content.
   */
  async pluginUiCall(m, from) {
    const reply = (ok, more) => this.send({ type: 'plugin_ui_call_result', to: from, id: m.id ?? null, ok, ...more });
    const v = (this.pluginState.views || []).find((x) => x.plugin === m.plugin && x.id === m.view && typeof x.ui === 'string');
    if (!v || !this.plugins) return reply(false, { error: 'This page is not on here.' });
    if (!isEntryAllowed(v.plugin, 'ui', v.ui, { off: this.pluginState.off, enabled: this.pluginState.enabled })) return reply(false, { error: 'This page is switched off here.' });
    const uiCheck = this.plugins.uiPage(v.plugin, v.ui);
    if (uiCheck.error) return reply(false, { error: uiCheck.error });
    const tool = String(m.tool || '');
    if (!/^[a-z0-9][a-z0-9_-]{0,39}\.[A-Za-z0-9_-]{1,64}$/.test(tool)) return reply(false, { error: 'Name a tool of this plugin as "<server>.<tool>".' });
    const args = m.args && typeof m.args === 'object' && !Array.isArray(m.args) ? m.args : {};
    if (JSON.stringify(args).length > 16_384) return reply(false, { error: 'The arguments are larger than 16 KB.' });
    this.uiCalls ??= new Map();
    const n = this.uiCalls.get(v.plugin) || 0;
    if (n >= 4) return reply(false, { error: 'Four calls of this plugin are running: wait for one to finish.' });
    const [server, name] = tool.split('.');
    const useExtTool = this.ext?.hasTools?.(v.plugin, server) && isEntryAllowed(v.plugin, 'extensions', server, { off: this.pluginState.off, enabled: this.pluginState.enabled });
    let spec = null;
    if (!useExtTool) {
      try {
        spec = this.plugins.viewServer(v.plugin, server, { off: this.pluginState.off, enabled: this.pluginState.enabled, remote: this.pluginState.remote, settings: this.pluginSettingsOf, folder: this.cwd });
      } catch (e) {
        return reply(false, { error: String(e?.message || e).slice(0, 300) });
      }
      if (!spec) return reply(false, { error: `"${server}" is not a tool server of this plugin that is on and confirmed on this computer.` });
    }
    this.uiCalls.set(v.plugin, n + 1);
    try {
      const r = useExtTool
        ? await this.ext.callTool(v.plugin, server, name, args)
        : await callTool(spec.url ? spec : { ...spec, env: [...(spec.env || []), { name: 'HEARTHCADE_FOLDER', value: String(this.cwd || '') }] }, name, args);
      const text = (Array.isArray(r?.content) ? r.content : []).filter((c) => c?.type === 'text').map((c) => String(c.text)).join('\n').slice(0, 65_536);
      let data = r?.structuredContent ?? null;
      if (data !== null && JSON.stringify(data).length > 65_536) data = null;
      reply(!r?.isError, r?.isError ? { error: text.slice(0, 300) || 'The tool failed.' } : { text, data });
    } catch (e) { reply(false, { error: String(e?.message || e).slice(0, 300) }); }
    finally { this.uiCalls.set(v.plugin, (this.uiCalls.get(v.plugin) || 1) - 1); }
  }

  // ----- the creator's own MCP servers (mcp.mjs) ----------------------------------------------------------------------
  mcpView() { try { return this.userMcp.view(this.init?.agentCapabilities); } catch (e) { return { file: this.userMcp.file, agent: this.userMcp.key, servers: [], can: {}, problems: [String(e?.message || e).slice(0, 200)] }; } }
  /** A page lists them, or changes them: the change is kept in the file and every page hears the new list. Sessions get
   *  their servers when they are made or opened again, so a change reaches the next session. */
  async mcpOp(m, from) {
    const reply = (ok, error, more) => this.send({ type: 'mcp_result', to: from, id: m.id ?? null, ok, ...(error ? { error } : {}), ...(more || {}) });
    if (!this.userMcp) return reply(false, 'This agent takes no MCP servers from the workbench.');
    if (this.featureOff('mcp')) return reply(false, 'The MCP plugin is off in this folder: the workbench does not manage MCP servers here.');
    // signing in to a server that asks for OAuth (oauth.mjs): the bridge starts it and answers with the address to
    // open; the page brings back the code the browser returned with
    if (m.op === 'oauth_start' || m.op === 'oauth_finish' || m.op === 'oauth_signout') {
      try {
        if (m.op === 'oauth_start') { const s = this.userMcp.oauthServer(String(m.name || '')); const r = await this.userMcp.auth.start(s.url, s.clientId); return reply(true, null, { url: r.url, state: r.state, ...(r.local ? { local: true } : {}) }); }
        if (m.op === 'oauth_finish') { if (!this.userMcp.auth) throw Object.assign(new Error('This workbench cannot sign in to servers.'), { mcp: true }); await this.userMcp.auth.finish(String(m.state || ''), m.code); }
        else this.userMcp.auth.signOut(this.userMcp.oauthServer(String(m.name || '')).url);
      } catch (e) { return reply(false, e?.mcp ? e.message : `The sign-in did not work (${String(e?.cause?.code || e?.message || e).slice(0, 160)}).`); }
      this.send({ type: 'mcp', mcpServers: this.mcpView() });
      return reply(true);
    }
    if (m.op !== 'list') {
      try { this.userMcp.apply(m); }
      catch (e) { return reply(false, e?.mcp ? e.message : `The MCP servers could not be saved on this computer (${String(e?.code || e?.message || e).slice(0, 120)}).`); }
    }
    this.send({ type: 'mcp', mcpServers: this.mcpView(), ...(m.op === 'list' ? { to: from } : {}) });
    reply(true);
  }

  answer(key, optionId, by) {
    const a = this.asks.get(key);
    if (!a) return;                     // someone else answered first
    const opts = Array.isArray(a.params?.options) ? a.params.options : [];
    if (optionId !== null && !opts.some((o) => o.optionId === optionId)) return;   // only an option the agent offered
    this.asks.delete(key);
    a.reply({ outcome: optionId === null ? { outcome: 'cancelled' } : { outcome: 'selected', optionId } });
    // turned down: what the tool call would have written is not counted as written
    const kind = optionId === null ? 'reject' : String(opts.find((o) => o.optionId === optionId)?.kind || '');
    if (kind.startsWith('reject')) this.team?.onRejected(a.sessionId, a.params?.toolCall?.toolCallId);
    this.send({ type: 'answered', key, optionId, by: by || null });
  }

  cancel(sessionId) {
    if (!sessionId) return;
    if (sessionId === '*') {
      const sids = new Set([...this.activePrompts.keys()]);
      for (const s of this.sessions.values()) if (s.running) sids.add(s.sessionId);
      for (const a of this.asks.values()) if (a.sessionId) sids.add(a.sessionId);
      for (const sid of sids) {
        this.stopAsked.set(sid, Date.now());
        try { this.write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: sid } }); } catch { /* not running */ }
        this.dropAsks(sid);
      }
      for (const key of [...this.asks.keys()]) this.answer(key, null, null);
      return;
    }
    this.stopAsked.set(sessionId, Date.now());
    try { this.write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } }); } catch { /* not running */ }
    // the protocol: every open permission request of the turn is answered "cancelled"
    for (const [key, a] of this.asks) if (a.sessionId === sessionId) this.answer(key, null, null);
  }
  abortRun(reason = 'Run aborted by workbench') {
    const why = String(reason || 'Run aborted by workbench').slice(0, 300);
    this.cancel('*');
    for (const [, p] of [...this.activePrompts.entries()]) {
      try { p.abandon(why); } catch { /* ignore */ }
    }
    this.send({ type: 'run_aborted', reason: why });
  }

  withPlatform(params) {
    const p = { ...(params || {}) };
    // the session works in the folder the bridge was started in: a page cannot point the agent elsewhere
    p.cwd = this.cwd;
    const servers = [];
    const caps = this.init?.agentCapabilities || {};
    // the local server's token goes in a header or the stdio helper's environment, never on a command line (local.mjs)
    const add = (name, m) => {
      if (m?.http && caps.mcpCapabilities?.http) servers.push({ type: 'http', name, url: m.http, headers: m.headers || [] });
      else if (m?.stdio) servers.push({ name, command: m.stdio.command, args: m.stdio.args, env: m.stdio.env || [] });
    };
    // HearthCade's game tools: only while the Games plugin is on in this folder (plugins stage 7)
    if (!this.featureOff('games')) add('hearthcade', this.mcp);
    add(TEAM_SERVER, this.teamMcp);
    // the creator's own, from this computer's file: never under a name of the two above, and one broken file never
    // stops a session from starting
    if (this.userMcp && !this.featureOff('mcp')) try { for (const x of this.userMcp.forAgent(caps)) if (!MCP_RESERVED.has(x.name.toLowerCase())) servers.push(x); } catch (e) { this.log('bridge', `The MCP servers of ${this.userMcp.file} were left out: ${e?.message || e}`); }
    // the plugins' tools: confirmed commands of this computer and the account's remote servers, under their plugin's
    // prefix; never a name taken already, and never past the most an agent gets
    if (this.plugins) try {
      for (const x of this.plugins.mcpServers({ off: this.pluginState.off, enabled: this.pluginState.enabled, remote: this.pluginState.remote, caps, folder: this.cwd, hasTools: (p, n) => !!this.ext?.hasTools(p, n), settings: this.pluginSettingsOf })) {
        if (servers.length >= 24) break;
        if (!MCP_RESERVED.has(x.name.toLowerCase()) && !servers.some((y) => y.name.toLowerCase() === x.name.toLowerCase())) servers.push(x);
      }
    } catch (e) { this.log('bridge', `The plugins' tools were left out: ${e?.message || e}`); }
    p.mcpServers = servers;
    let lines = (this.systemPrompt || '').split('\n');
    if (this.featureOff('games')) lines = lines.filter((l) => !l.startsWith(GAMES_LINE));
    if (!this.publishingEnabled) {
      lines = lines.filter((l) => !PUBLISHING_LINE_PREFIXES.some((pre) => l.startsWith(pre)) && (!this.platformBriefing || !this.platformBriefing.split('\n').includes(l)) && !this._seenBriefingLines?.has(l));
    } else if (this.platformBriefing) {
      const joined = lines.join('\n');
      if (!joined.includes(this.platformBriefing.split('\n')[0])) lines.push(this.platformBriefing);
    }
    const sp = lines.filter((l, i, arr) => l !== '' || (i > 0 && i < arr.length - 1)).join('\n');
    if (sp && caps.sessionCapabilities?.systemPrompt) p.systemPrompt = { mode: 'append', content: [{ type: 'text', text: sp }] };
    else delete p.systemPrompt;
    delete p.additionalDirectories;
    // Claude Agent (claude-agent-acp) reads its SDK options from _meta.claudeCode: a page cannot set them, and the
    // platform's read-only tools are allowed up front, so Claude's Auto mode never turns down reading the creator's own
    // games. The other agents ignore this _meta, as ACP asks of them.
    const meta = p._meta && typeof p._meta === 'object' ? { ...p._meta } : {};
    delete meta.claudeCode;
    const allowed = [...(this.mcp ? this.readOnlyTools.map((n) => `mcp__hearthcade__${n}`) : []), ...(this.teamMcp ? TEAM_TOOL_NAMES.map((n) => `mcp__${TEAM_SERVER}__${n}`) : [])];
    if (servers.length && allowed.length) meta.claudeCode = { options: { allowedTools: allowed } };
    if (Object.keys(meta).length) p._meta = meta; else delete p._meta;
    return p;
  }

  async rpc(m, from) {
    const id = m.id, method = String(m.method || '');
    const done = (result, error) => this.send({ type: 'rpc_result', to: from, id, ...(error ? { error } : { result }) });
    if (!VIEW_METHODS.has(method)) return done(undefined, { code: -32601, message: `Not allowed from the workbench: ${method}` });
    if (this.deferred && (!this.proc || !this.init)) {
      try { await this.ensureStarted(); }
      catch (e) { return done(undefined, { code: -32603, message: String(e?.message || e) }); }
    }
    if (!this.proc || !this.init) return done(undefined, { code: -32603, message: 'The agent is not running.' });
    let params = m.params && typeof m.params === 'object' ? m.params : {};
    const sid = typeof params.sessionId === 'string' ? params.sessionId : '';
    if (method === 'session/new' || method === 'session/load' || method === 'session/resume') params = this.withPlatform(params);
    if (method === 'session/load') {
      if (!this.init.agentCapabilities?.loadSession) return done(undefined, { code: -32601, message: 'This agent cannot load sessions.' });
      const s = this.sessions.get(sid);
      if (s) {
        // the agent replays it; if it cannot, the conversation kept here comes back (B-09)
        const keep = { entries: s.entries, chars: s.chars };
        s.entries = []; s.chars = 0; this.send({ type: 'transcript', sessionId: sid, entries: [], reset: true, done: true });
        try {
          const result = await this.request(method, params);
          this.after(method, params, result);
          if (!s.entries.length && keep.entries.length) { s.entries = keep.entries; s.chars = keep.chars; this.sendTranscript(null, sid); }
          delete s.earlier;
          return done(result);
        } catch (e) {
          s.entries = keep.entries; s.chars = keep.chars; this.sendTranscript(null, sid);
          return done(undefined, { ...(e?.rpc || { code: -32603, message: String(e?.message || e), log: this.stderr.slice(-12) }) });
        }
      }
    }
    // closing one from an earlier run that the agent never opened again: only this list has it
    if (method === 'session/close' && this.sessions.get(sid) && !this.sessions.get(sid).attached) { this.after(method, params, {}); return done({}); }
    // a session from an earlier run: the agent opens it again first
    if (sid && method !== 'session/load' && method !== 'session/close' && this.sessions.get(sid) && !this.sessions.get(sid).attached) {
      try { await this.reopen(sid); } catch (e) { return done(undefined, { ...(e?.rpc || { code: -32603, message: String(e?.message || e) }), log: this.stderr.slice(-12) }); }
    }
    if (method === 'session/prompt') {
      const s = this.sessions.get(sid);
      if (!s) return done(undefined, { code: -32602, message: 'Unknown session.' });
      if (s.running) return done(undefined, { code: -32603, message: 'The agent is still working on the last message. Stop it or wait.' });
      const prompt = Array.isArray(params.prompt) ? params.prompt : [];
      if (!prompt.length) return done(undefined, { code: -32602, message: 'Empty message.' });
      const intervene = params._intervene === true;
      const why = this.team?.mayPrompt(sid, intervene);
      if (why) return done(undefined, { code: -32603, message: why, ...(this.team?.role === 'member' ? { readOnly: true } : { waitMembers: true }) });
      const { _intervene, prompt: _p, sessionId: _s, ...rest } = params; void _intervene; void _p; void _s;
      const r = await this.prompt(sid, prompt, this.team ? this.team.beforePrompt(sid, prompt, { intervene }) : prompt, { by: from, intervene, params: rest });
      if (r.error) return done(undefined, { ...(r.error.rpc || { code: -32603, message: String(r.error.message || r.error), log: this.stderr.slice(-12) }), recorded: true });
      return done(r.result);
    }
    try {
      const result = await this.request(method, params);
      this.after(method, params, result);
      if (method === 'session/new' && result?.sessionId) await this.applyPrefs(result.sessionId);
      done(result);
    } catch (e) {
      done(undefined, { ...(e?.rpc || { code: -32603, message: String(e?.message || e), log: this.stderr.slice(-12) }) });
    }
  }

  /**
   * One turn: `record` is what every view shows as the message (with who sent it), `send` what the agent reads (the
   * team briefing or a task's framing around it). Resolves when the turn ends: { result, stopReason } or { error }.
   */
  async prompt(sid, record, send, o = {}) {
    const s = this.sessions.get(sid);
    if (!s) return { error: new Error('Unknown session.'), stopReason: 'error' };
    if (s.running) return { error: new Error('The agent is still working on the last message.'), stopReason: 'error' };
    this.stopAsked.delete(sid);
    // the agent does not echo a live prompt back, so the bridge records it for every view
    for (const block of record) this.record(sid, { sessionUpdate: 'user_message_chunk', content: block, _by: o.by ?? null, _final: true, ...(o.task ? { _task: o.task } : {}), ...(o.consult ? { _consult: o.consult } : {}), ...(o.reports ? { _reports: o.reports } : {}), ...(o.patrol ? { _patrol: o.patrol } : {}), ...(o.intervene ? { _intervene: true } : {}) });
    if (!s.title) {
      const first = record.find((b) => b?.type === 'text' && String(b.text || '').trim());
      if (first) s.title = String(first.text).replace(/[*_`#>~]+/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
      else if (record.some((b) => b?.type === 'image')) s.title = 'Image';
    }
    const execId = 'ex' + this.nextExec++;
    s.running = true; s.stopReason = null; s.updatedAt = Date.now(); this.emitSession(s);
    // the creator's answers to this agent's plugin proposals go with its next turn, as the workbench's word
    const reports = this.team?.takePluginReports?.();
    if (reports) send = [{ type: 'text', text: reports }, ...send];
    // a session's first turn: the plugins' session.started context hooks add their text, labelled as theirs
    if (!s.contextDone && this.plugins) {
      s.contextDone = true;
      try { const c = await this.runContext('session.started', { sessionId: sid }); if (c.blocks.length) send = [...send, { type: 'text', text: contextBlocks(c.blocks, 'session.started') }]; }
      catch (e) { this.log('bridge', `The plugins' context for this session was left out: ${e?.message || e}`); }
    }
    const { id: rpcId, promise } = this._request('session/prompt', { ...(o.params || {}), sessionId: sid, prompt: send });
    let abandoned = false;
    let settleAbandon;
    const race = new Promise((resolve) => { settleAbandon = resolve; });
    this.activePrompts.set(sid, {
      execId,
      rpcId,
      abandon: (reason) => {
        if (abandoned) return false;
        abandoned = true;
        this.activePrompts.delete(sid);
        this.pending.delete(rpcId);
        this.abandonedRpcs.set(rpcId, { sid, execId });
        this.isolatedSessions.set(sid, { execId, reason });
        this.dropAsks(sid);
        if (this.sessions.get(sid) === s) {
          s.running = false; s.stopReason = 'unresponsive';
          this.record(sid, { sessionUpdate: '_turn_end', stopReason: 'unresponsive', error: reason });
          this.emitSession(s);
        }
        settleAbandon({ error: Object.assign(new Error(reason), { unresponsive: true }), stopReason: 'unresponsive', unresponsive: true, execId });
        return true;
      },
    });
    try {
      const out = await Promise.race([
        promise.then((result) => ({ ok: true, result }), (error) => ({ ok: false, error })),
        race.then((ab) => ({ abandoned: true, ab })),
      ]);
      if (out.abandoned) return out.ab;
      this.activePrompts.delete(sid);
      if (out.ok) {
        this.after('session/prompt', { sessionId: sid }, out.result);
        return { result: out.result, stopReason: s.stopReason };
      }
      const e = out.error;
      if (this.sessions.get(sid) === s) {
        s.running = false; s.stopReason = 'error';
        this.record(sid, { sessionUpdate: '_turn_end', stopReason: 'error', error: e?.rpc?.message || String(e?.message || e), code: e?.rpc?.code ?? null, log: e?.rpc?.log || this.stderr.slice(-12) });
        this.emitSession(s);
      }
      this.team?.onTurnEnd(sid, 'error', e);
      return { error: e, stopReason: 'error' };
    } finally {
      if (this.activePrompts.get(sid)?.execId === execId) this.activePrompts.delete(sid);
    }
  }

  after(method, params, result, o = {}) {
    if (method === 'session/new' || method === 'session/load' || method === 'session/resume') {
      const id = method === 'session/new' ? result?.sessionId : params.sessionId;
      if (!id) return;
      const s = this.session(id, method === 'session/new' ? {} : {});
      s.attached = true;
      if (result?.modes) s.modes = result.modes;
      if (result?.configOptions) s.configOptions = result.configOptions;
      if (result?.models) s.models = result.models;
      this.emitSession(s);
    } else if (method === 'session/prompt') {
      const s = this.sessions.get(params.sessionId);
      if (!s) return;
      s.running = false; s.stopReason = result?.stopReason || 'end_turn';
      // "cancelled" with no stop from a page: the agent ended the turn itself (Claude's Auto mode turning a tool down)
      const by = s.stopReason === 'cancelled' ? (this.stopAsked.has(s.sessionId) ? 'you' : 'agent') : undefined;
      this.stopAsked.delete(s.sessionId);
      this.record(s.sessionId, { sessionUpdate: '_turn_end', stopReason: s.stopReason, usage: result?.usage || null, ...(by ? { by } : {}) });
      this.emitSession(s);
      this.team?.onTurnEnd(s.sessionId, s.stopReason, null);
      // turn.ended checks: a note in the conversation, nothing else
      if (this.plugins) {
        const sid = s.sessionId, stop = s.stopReason;
        void this.runChecks('turn.ended', { folder: this.cwd, sessionId: sid, stopReason: stop }).then((cs) => {
          for (const c of cs) this.record(sid, { sessionUpdate: '_notice', text: `Plugin check ${c.pluginName || c.plugin} / ${c.name}: ${c.ok ? 'passed' : 'did not pass'}${c.output ? ` — ${c.output.slice(0, 600)}` : ''}` });
        }).catch(() => {});
      }
    } else if (method === 'session/set_mode') {
      const s = this.sessions.get(params.sessionId);
      if (!o.keepPrefs) this.prefs = { ...this.prefs, modeId: params.modeId };
      if (s?.modes) { s.modes = { ...s.modes, currentModeId: params.modeId }; this.emitSession(s); }
    } else if (method === 'session/set_config_option') {
      if (!o.keepPrefs) this.prefs = { ...this.prefs, config: { ...(this.prefs.config || {}), [params.configId]: params.value } };
      const s = this.sessions.get(params.sessionId);
      if (s && Array.isArray(result?.configOptions)) { s.configOptions = result.configOptions; this.emitSession(s); }
    } else if (method === 'session/set_model') {
      const s = this.sessions.get(params.sessionId);
      if (!o.keepPrefs) this.prefs = { ...this.prefs, modelId: params.modelId };
      if (s?.models) { s.models = { ...s.models, currentModelId: params.modelId }; this.emitSession(s); }
    } else if (method === 'session/close') {
      const s = this.sessions.get(params.sessionId);
      if (s) { this.sessions.delete(s.sessionId); this.dropAsks(s.sessionId); this.send({ type: 'session_closed', sessionId: s.sessionId }); this.persist(); }
    }
  }
}

/**
 * An agent's JSON-RPC error with its real reason in the message. Agents built on the ACP SDK answer an unexpected
 * exception with "Internal error" and put the exception's text in `data.details`; the console shows `message`, so the
 * details move into it. `log` is what the agent printed on stderr while it handled the request.
 */
export function agentError(e, log = []) {
  const code = typeof e?.code === 'number' ? e.code : -32603;
  let message = String(e?.message || 'Agent error').trim();
  const d = e?.data;
  let detail = typeof d === 'string' ? d : d && typeof d === 'object' ? (typeof d.details === 'string' ? d.details : typeof d.message === 'string' ? d.message : typeof d.error === 'string' ? d.error : Object.keys(d).length ? JSON.stringify(d) : '') : '';
  detail = detail.trim().slice(0, 1500);
  if (detail && !message.includes(detail)) message = `${message.replace(/[.:]\s*$/, '')}: ${detail}`;
  // nothing more than "Internal error": the last error-looking line the agent printed is the best reason there is
  if (/^internal error\.?$/i.test(message)) {
    const why = [...log].reverse().find((l) => /\b(err|error|fail|failed|denied|EPERM|EACCES|ENOENT|exception|invalid|unauthori[sz]ed|forbidden)\b/i.test(l));
    if (why) message = `${message}: ${why.trim().slice(0, 500)}`;
  }
  return { code, message, ...(d !== undefined ? { data: d } : {}), log: log.slice(-20) };
}

/** Folders an agent should not work in: a terminal opened as administrator on Windows starts in System32. */
export function systemFolder(cwd) {
  const p = String(cwd || '').replace(/[\\/]+$/, '');
  return /^[a-z]:\\windows(\\|$)/i.test(p) || /^[a-z]:\\program files/i.test(p) || /^[a-z]:$/i.test(p) || p === '' || /^\/(bin|sbin|usr|etc|System|Library|private\/var|proc|dev)(\/|$)/.test(p);
}

function isMissingWinCommand(command) {
  const cmd = String(command || '').trim();
  if (!cmd) return true;
  if (/[\\/]/.test(cmd)) return !existsSync(cmd);
  try { return spawnSync('where.exe', [cmd], { windowsHide: true }).status === 1; } catch { return false; }
}

export function splitCommand(s) {
  const out = []; let cur = '', q = null, any = false;
  for (const ch of String(s)) {
    if (q) { if (ch === q) q = null; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { q = ch; any = true; continue; }
    if (/\s/.test(ch)) { if (cur || any) out.push(cur); cur = ''; any = false; continue; }
    cur += ch;
  }
  if (cur || any) out.push(cur);
  return out;
}


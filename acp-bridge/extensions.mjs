// Extension modules of this computer's plugins (design 13): each confirmed one runs in a process of its own
// (extension-host.mjs, started with child_process.fork), never in the bridge's, and talks to the bridge over the IPC
// channel only. The bridge sends it the team's events by name with their data; it answers what hooks may answer (a
// check's report, a gate's reason, context text), sets its views and registers commands. It is restarted when it
// stops, at most RESTARTS times (with a growing wait), and then shown as failed.
//
// Nothing here comes from the web: the list of what runs is LocalPlugins.extensions(), the modules confirmed on this
// computer with the hash they have now. The hub and the page only switch one off by name (`off`), ask for a view by
// plugin and view id, and ask to run a command by plugin and command name.
import { fork as nodeFork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import { EXTENSION_HOST, HookCircuitBreaker, PAUSE_AFTER, extensionPermissionArgs, killProcessTree, safeChildEnv, verifyEntryIntegrity } from './plugins.mjs';

export const RESTARTS = 3, RESTART_WINDOW_MS = 60_000, LOG_LINES = 200;
/** How long each kind of call may take before it counts as not finished. */
export const TIMEOUT = { gate: 30_000, context: 10_000, check: 60_000, command: 20_000, ready: 15_000, tool: 20_000 };
const GATE_REASON_MAX = 2000, CONTEXT_MAX = 4000, CHECK_OUTPUT_MAX = 2000;
const MAX_EXT_CALLS = 16, MAX_CMD_CALLS = 4;

const declaresGate = (x, event) =>
  (Array.isArray(x.gates) && (x.gates.includes(event) || x.gates.includes(`${event} gate`)))
  || (Array.isArray(x.events) && x.events.includes(`${event} gate`));

export class Extensions {
  /**
   * `lp`: LocalPlugins. `folder`: the game folder (HEARTHCADE_FOLDER). `log(text)`: the bridge's log. `onChange()`: an
   * extension's state, commands or a view changed (the pages are told). `fork`: for tests.
   */
  constructor({ lp, folder, log = () => {}, onChange = () => {}, onView = () => {}, onBreakerChange = () => {}, fork = nodeFork, backoff = 1000, readyWaitMs = 5000, settings = () => ({}), bridgeInstanceId = randomUUID(), breaker = null }) {
    this.settings = settings;
    this.lp = lp; this.folder = folder || ''; this.log = log; this.onChange = onChange; this.onView = onView; this.onBreakerChange = onBreakerChange; this.fork = fork; this.backoff = backoff;
    this.readyWaitMs = readyWaitMs;
    this.bridgeInstanceId = bridgeInstanceId;
    this.breaker = breaker || new HookCircuitBreaker(this.bridgeInstanceId);
    this.running = new Map();   // "<plugin> <name>" → extension
    this.off = [];
    this.enabled = null;
    this.seq = 0;
    this.closed = false;
  }
  busy() { return [...this.running.values()].some((x) => x.calls.size > 0); }

  /** Starts the confirmed extensions not switched off, stops the others, and restarts one whose files changed. */
  sync(offOrOpts = this.off) {
    if (this.closed || !this.lp) return;
    const opts = Array.isArray(offOrOpts) ? { off: offOrOpts, enabled: this.enabled } : (offOrOpts || {});
    this.off = Array.isArray(opts.off) ? opts.off : [];
    this.enabled = Array.isArray(opts.enabled) ? opts.enabled : opts.enabled === null ? null : this.enabled;
    let want = [];
    try { want = this.lp.extensions({ off: this.off, enabled: this.enabled }); } catch (e) { this.log(`The plugins' extensions could not be read: ${e?.message || e}`); }
    const keys = new Set(want.map((w) => `${w.plugin} ${w.name}`));
    for (const [k, x] of this.running) if (!keys.has(k)) this.stopOne(x, true);
    for (const w of want) {
      // its settings as it gets them (hc.settings): a change starts it again with the new ones
      const k = `${w.plugin} ${w.name}`, cur = this.running.get(k), settings = JSON.stringify(this.settings(w.plugin) || {});
      if (cur && cur.hash === w.hash && cur.settings === settings) continue;
      if (cur) {
        if (cur.hash !== w.hash) this.breaker.resetPlugin(w.plugin);
        this.stopOne(cur, true);
      }
      this.startOne({ ...w, key: k, settings, restarts: 0, restartTimes: [], degraded: false, logs: [], views: new Map(), commands: [], tools: [], events: [], gates: Array.isArray(w.gates) ? w.gates : [], status: 'starting', error: '', calls: new Map() });
    }
  }

  startOne(x) {
    if (this.closed) return;
    this.running.set(x.key, x);
    x.status = 'starting'; x.error = ''; x.degraded = false; x.stopping = false;
    try {
      if (!x.dir || !x.module) throw new Error('Missing extension path.');
      if (lstatSync(x.dir).isSymbolicLink() || lstatSync(x.module).isSymbolicLink()) {
        return this.failed(x, 'Extension module or folder is a link.');
      }
      const realDir = realpathSync(x.dir), realMod = realpathSync(x.module);
      const rel = relative(realDir, realMod);
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
        return this.failed(x, 'Extension module points outside its plugin folder.');
      }
    } catch (e) {
      return this.failed(x, `Extension module cannot be checked: ${e?.message || e}`);
    }
    const integ = verifyEntryIntegrity(x.dir, x);
    if (!integ.ok) return this.failed(x, integ.reason);
    const extDigest = integ.fileDigests?.[x.module] || x.fileDigests?.[x.module] || '';
    let child;
    try {
      const permArgs = extensionPermissionArgs({ read: [x.dir, this.folder], write: [x.dir, this.folder] });
      const execArgv = ['--max-old-space-size=256', ...permArgs];
      child = this.fork(EXTENSION_HOST, [x.module], {
        cwd: this.folder || x.dir, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], serialization: 'json', windowsHide: true,
        execArgv,
        env: safeChildEnv({
          HEARTHCADE_PLUGIN: x.plugin,
          HEARTHCADE_FOLDER: this.folder,
          HEARTHCADE_SETTINGS: x.settings || '{}',
          ...(extDigest ? { HEARTHCADE_EXT_DIGEST: extDigest } : {}),
        }),
      });
    } catch (e) { return this.failed(x, `It could not start: ${e?.message || e}`); }
    x.child = child;
    const line = (level) => (d) => { for (const l of String(d).split(/\r?\n/)) if (l.trim()) this.addLog(x, level, l); };
    child.stdout?.on('data', line('info')); child.stderr?.on('data', line('error'));
    x.readyTimer = setTimeout(() => { if (x.status === 'starting') { this.addLog(x, 'error', `It did not start within ${TIMEOUT.ready / 1000} s.`); try { child.kill(); } catch { /* gone */ } } }, TIMEOUT.ready);
    x.readyTimer.unref?.();
    child.on('message', (m) => this.onMessage(x, m));
    child.on('error', (e) => this.addLog(x, 'error', `It could not start: ${e?.message || e}`));
    child.on('exit', (code, signal) => this.onExit(x, child, code, signal));
  }

  onMessage(x, m) {
    if (!m || typeof m !== 'object') return;
    if (m.id !== undefined && x.calls.has(m.id)) { const c = x.calls.get(m.id); x.calls.delete(m.id); clearTimeout(c.timer); return m.error !== undefined ? c.reject(new Error(String(m.error))) : c.resolve(m.result); }
    switch (m.type) {
      case 'ready':
        clearTimeout(x.readyTimer);
        x.status = 'running'; x.degraded = false; x.restarts = x.restarts || 0;
        x.tools = Array.isArray(m.tools) ? m.tools.map(String).slice(0, 20) : [];
        x.events = Array.isArray(m.events) ? m.events.map(String).slice(0, 40) : [];
        x.commands = cleanCommands(m.commands);
        this.addLog(x, 'info', `Started${x.tools.length ? `, ${x.tools.length} tools` : ''}${x.commands.length ? `, ${x.commands.length} commands` : ''}${x.events.length ? `, listens to ${x.events.join(', ')}` : ''}.`);
        return this.onChange();
      case 'failed': clearTimeout(x.readyTimer); x.loadError = String(m.error || '').slice(0, 2000); this.addLog(x, 'error', `It did not load: ${x.loadError}`); return;
      case 'crashed': clearTimeout(x.readyTimer); x.loadError = String(m.error || '').slice(0, 2000); this.addLog(x, 'error', `Crashed: ${x.loadError}`); this.onChange(); return;
      case 'log': return this.addLog(x, ['info', 'warn', 'error'].includes(m.level) ? m.level : 'info', String(m.text || ''));
      case 'commands': x.commands = cleanCommands(m.commands); if (x.status === 'running') this.onChange(); return;
      case 'view': {
        const id = String(m.id || '');
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return;
        if (!x.views.has(id) && x.views.size >= 10) return;
        x.views.set(id, m.card ?? null);
        return this.onView(x.plugin, id, m.card ?? null);
      }
    }
  }

  onExit(x, child, code, signal) {
    if (x.child !== child) return;
    clearTimeout(x.readyTimer);
    x.child = null;
    for (const c of x.calls.values()) { clearTimeout(c.timer); c.reject(new Error('The extension stopped.')); }
    x.calls.clear();
    if (x.stopping || this.closed) return;
    const why = x.loadError ? `It did not load: ${x.loadError.split('\n')[0]}` : `It stopped (${signal || `exit code ${code}`}).`;
    const now = Date.now();
    x.restartTimes = (x.restartTimes || []).filter((t) => now - t < RESTART_WINDOW_MS);
    if (x.restartTimes.length >= RESTARTS) {
      x.restarts = x.restartTimes.length;
      x.degraded = true;
      return this.failed(x, `${why} It stopped ${RESTARTS + 1} times within 60 s and is marked degraded until the bridge starts again.`);
    }
    const wait = this.backoff * 2 ** x.restartTimes.length;
    x.restartTimes.push(now);
    x.restarts = x.restartTimes.length;
    x.status = 'starting';
    this.addLog(x, 'warn', `${why} Starting it again in ${Math.round(wait / 1000)} s.`);
    this.onChange();
    x.restartTimer = setTimeout(() => { if (this.running.get(x.key) === x && !x.stopping) { x.loadError = ''; this.startOne(x); } }, wait);
    x.restartTimer.unref?.();
  }

  failed(x, error) {
    x.status = 'failed'; x.error = error.slice(0, 2000); x.child = null;
    this.addLog(x, 'error', x.error);
    this.log(`The extension "${x.name}" of the plugin "${x.pluginName}" failed: ${x.error}`);
    this.onChange();
  }

  stopOne(x, drop) {
    x.stopping = true;
    clearTimeout(x.readyTimer); clearTimeout(x.restartTimer);
    for (const c of x.calls.values()) { clearTimeout(c.timer); c.reject(new Error('The extension stopped.')); }
    x.calls.clear();
    try { x.child?.disconnect?.(); } catch { /* gone */ }
    const c = x.child;
    if (c) {
      x.stopTimer = setTimeout(() => { killProcessTree(c); }, 2000);
      x.stopTimer.unref?.();
    }
    if (drop) { this.running.delete(x.key); for (const id of x.views.keys()) this.onView(x.plugin, id, null); this.onChange(); }
  }

  /** Stops them all (the bridge is closing). */
  stop() { this.closed = true; for (const x of this.running.values()) this.stopOne(x, false); this.running.clear(); }
  async stopAndWait(ms = 2000) {
    this.closed = true;
    const xs = [...this.running.values()];
    const waiters = xs.map((x) => {
      const c = x.child;
      this.stopOne(x, false);
      if (!c || c.exitCode !== null || c.signalCode !== null) return Promise.resolve();
      return new Promise((resolve) => {
        const done = () => { clearTimeout(x.stopTimer); clearTimeout(waitTimer); resolve(); };
        c.once?.('exit', done);
        const waitTimer = setTimeout(() => { c.off?.('exit', done); killProcessTree(c); resolve(); }, ms);
        waitTimer.unref?.();
      });
    });
    this.running.clear();
    await Promise.all(waiters);
  }

  addLog(x, level, text) {
    x.logs.push({ at: Date.now(), level, text: String(text).replace(/\x1b\[[0-9;]*m/g, '').slice(0, 2000) });
    if (x.logs.length > LOG_LINES) x.logs.splice(0, x.logs.length - LOG_LINES);
  }

  call(x, method, params, ms) {
    return new Promise((resolve, reject) => {
      if (!x.child || x.status !== 'running') return reject(new Error('The extension is not running.'));
      if (x.calls.size >= MAX_EXT_CALLS) return reject(new Error('The extension is busy with too many requests.'));
      const id = ++this.seq;
      const timer = setTimeout(() => { x.calls.delete(id); reject(Object.assign(new Error(`It did not answer within ${ms / 1000} s.`), { timeout: true })); }, ms);
      x.calls.set(id, { resolve, reject, timer });
      try { x.child.send({ id, method, params }); } catch (e) { clearTimeout(timer); x.calls.delete(id); reject(e); }
    });
  }
  /** The running extensions that listen to an event as a kind. */
  listening(event, kind) { return [...this.running.values()].filter((x) => x.status === 'running' && x.events.includes(`${event} ${kind}`)); }

  /** Gates: the first that stops the step. Only blocks for failed/starting extensions that declare a gate for `event`,
   *  and fails CLOSED if an extension gate's circuit breaker has tripped. { blocked, ran, notes }. */
  async gates(event, payload) {
    const deadline = Date.now() + this.readyWaitMs;
    while (!this.closed && Date.now() < deadline && [...this.running.values()].some((x) => x.status === 'starting' && declaresGate(x, event))) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const down = [...this.running.values()].find((x) => (x.status === 'failed' || x.status === 'starting') && declaresGate(x, event));
    if (down) {
      const reason = down.error || (down.status === 'starting' ? `The extension "${down.name}" did not finish starting yet.` : `The extension "${down.name}" failed.`);
      return { blocked: { plugin: down.plugin, pluginName: down.pluginName, name: down.name, reason: String(reason).slice(0, GATE_REASON_MAX) }, ran: [{ plugin: down.plugin, name: down.name, ok: false }], notes: [] };
    }
    const out = { blocked: null, ran: [], notes: [] };
    for (const x of this.listening(event, 'gate')) {
      const sig = `${x.hash || x.key}:${event}:gate`;
      if (this.breaker.isTripped(x.plugin, sig)) {
        const st = this.breaker.get(x.plugin, sig);
        const reason = `The extension gate "${x.name}" of plugin "${x.pluginName}" is paused after ${PAUSE_AFTER} consecutive failures (${st?.lastError || 'did not answer'}). Re-enable or update the plugin to reset.`;
        out.ran.push({ plugin: x.plugin, name: x.name, ok: false, circuitBroken: true });
        out.blocked = { plugin: x.plugin, pluginName: x.pluginName, name: x.name, reason: reason.slice(0, GATE_REASON_MAX), circuitBroken: true };
        break;
      }
      let r, finished = true, errMsg = '';
      try { r = await this.call(x, 'event', { event, kind: 'gate', payload }, TIMEOUT.gate); }
      catch (e) {
        finished = false;
        errMsg = e?.message || String(e);
        r = { block: `The extension "${x.name}" did not answer: ${errMsg}` };
        this.addLog(x, 'error', `Gate on ${event}: ${errMsg}`);
      }
      const rec = this.breaker.record({ plugin: x.plugin, pluginName: x.pluginName, name: x.name, event, kind: 'gate', hookSig: sig }, finished, errMsg);
      if (rec.note) { out.notes.push(rec.note); this.onBreakerChange(this.breaker.status()); }
      const block = r && typeof r.block === 'string' && r.block.trim() ? r.block.slice(0, GATE_REASON_MAX) : null;
      out.ran.push({ plugin: x.plugin, name: x.name, ok: !block });
      if (block) { out.blocked = { plugin: x.plugin, pluginName: x.pluginName, name: x.name, reason: block }; break; }
    }
    return out;
  }
  /** Context: what each says, labelled with its plugin. { blocks, notes }, as plugins.mjs runContext. */
  async context(event, payload) {
    const out = { blocks: [], notes: [] };
    for (const x of this.listening(event, 'context')) {
      const sig = `${x.hash || x.key}:${event}:context`;
      if (this.breaker.isTripped(x.plugin, sig)) continue;
      try {
        const r = await this.call(x, 'event', { event, kind: 'context', payload }, TIMEOUT.context);
        this.breaker.record({ plugin: x.plugin, pluginName: x.pluginName, name: x.name, event, kind: 'context', hookSig: sig }, true);
        const text = typeof r?.context === 'string' ? r.context.slice(0, CONTEXT_MAX) : '';
        if (text.trim()) out.blocks.push({ plugin: x.plugin, pluginName: x.pluginName, name: x.name, text });
      } catch (e) {
        const msg = e?.message || String(e);
        this.addLog(x, 'error', `Context on ${event}: ${msg}`);
        const rec = this.breaker.record({ plugin: x.plugin, pluginName: x.pluginName, name: x.name, event, kind: 'context', hookSig: sig }, false, msg);
        if (rec.note) { out.notes.push(rec.note); this.onBreakerChange(this.breaker.status()); }
      }
    }
    return out;
  }
  /** Checks: each report, as plugins.mjs runChecks. One that does not answer did not pass; tripped circuits fail closed. */
  async checks(event, payload) {
    const out = [];
    for (const x of this.listening(event, 'check')) {
      const sig = `${x.hash || x.key}:${event}:check`;
      if (this.breaker.isTripped(x.plugin, sig)) {
        const st = this.breaker.get(x.plugin, sig);
        out.push({
          plugin: x.plugin, pluginName: x.pluginName, name: x.name, event,
          ok: false,
          output: `Paused after ${PAUSE_AFTER} consecutive failures (${st?.lastError || 'did not answer'}). Re-enable or update the plugin to reset.`,
          ms: 0, finished: false, circuitBroken: true,
        });
        continue;
      }
      const began = Date.now();
      try {
        const r = await this.call(x, 'event', { event, kind: 'check', payload }, TIMEOUT.check);
        this.breaker.record({ plugin: x.plugin, pluginName: x.pluginName, name: x.name, event, kind: 'check', hookSig: sig }, true);
        for (const c of (Array.isArray(r?.checks) ? r.checks : []).slice(0, 5)) out.push({ plugin: x.plugin, pluginName: x.pluginName, name: x.name, event, ok: c.ok === true, output: String(c.output || '').slice(0, CHECK_OUTPUT_MAX), ms: Date.now() - began, finished: true });
      } catch (e) {
        const msg = e?.message || String(e);
        this.addLog(x, 'error', `Check on ${event}: ${msg}`);
        const rec = this.breaker.record({ plugin: x.plugin, pluginName: x.pluginName, name: x.name, event, kind: 'check', hookSig: sig }, false, msg);
        if (rec.note) this.onBreakerChange(this.breaker.status());
        out.push({ plugin: x.plugin, pluginName: x.pluginName, name: x.name, event, ok: false, output: `The extension did not answer: ${msg}`, ms: Date.now() - began, finished: false });
      }
    }
    return out;
  }

  /** Calls a tool registered on a running single-instance extension host over IPC. */
  async callTool(plugin, name, toolName, args = {}) {
    const x = name ? this.running.get(`${plugin} ${name}`) : [...this.running.values()].find((y) => y.plugin === plugin && y.tools.includes(toolName));
    if (!x || x.status !== 'running' || !x.tools.includes(toolName)) return null;
    return this.call(x, 'tools/call', { name: toolName, arguments: args || {} }, TIMEOUT.tool);
  }

  /** A page runs one of an extension's commands: the text it returns goes in the message box. */
  async command(plugin, name, input) {
    const x = [...this.running.values()].find((y) => y.plugin === plugin && y.status === 'running' && y.commands.some((c) => c.name === name));
    if (!x) throw new Error('That command is not on here.');
    if ((x.cmdCalls || 0) >= MAX_CMD_CALLS) throw new Error('That command is already running too many times at once.');
    x.cmdCalls = (x.cmdCalls || 0) + 1;
    try {
      const r = await this.call(x, 'command', { name, input: String(input || '').slice(0, 4000) }, TIMEOUT.command);
      return typeof r?.text === 'string' ? r.text.slice(0, 4000) : '';
    } finally {
      x.cmdCalls = Math.max(0, (x.cmdCalls || 1) - 1);
    }
  }
  /** What an extension set for a view (hc.setView), or undefined when none of them did. */
  view(plugin, id) {
    for (const x of this.running.values()) if (x.plugin === plugin && x.views.has(id)) return x.views.get(id);
    return undefined;
  }
  /** Whether a confirmed extension registers tools (it is offered to agents as a tool server only then). */
  hasTools(plugin, name) { const x = this.running.get(`${plugin} ${name}`); return !!x && x.tools.length > 0; }
  circuitBreakers() { return this.breaker.status(); }
  /** What the pages are told: each extension's state, its commands, and (for the console) its last log lines. */
  list() {
    return [...this.running.values()].map((x) => ({ plugin: x.plugin, pluginName: x.pluginName, name: x.name, status: x.status, degraded: !!x.degraded, error: x.error, restarts: x.restarts, tools: x.tools, commands: x.commands, events: x.events, gates: x.gates || [] }));
  }
  logs(plugin, name, n = 50) {
    return [...this.running.values()].filter((x) => x.plugin === plugin && (!name || x.name === name)).flatMap((x) => x.logs.slice(-n).map((l) => ({ ...l, name: x.name })));
  }
}

function cleanCommands(raw) {
  return (Array.isArray(raw) ? raw : []).filter((c) => c && /^[A-Za-z0-9_-]{1,64}$/.test(String(c.name))).slice(0, 20)
    .map((c) => ({ name: String(c.name), title: String(c.title || c.name).slice(0, 60), description: String(c.description || '').slice(0, 160) }));
}

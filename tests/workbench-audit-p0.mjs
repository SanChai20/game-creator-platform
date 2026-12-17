// Regression suite for Workbench Final Audit Verdict P0 blockers (F-01 ~ F-10).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { register } from 'node:module';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, symlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync } from 'node:fs';

const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);
globalThis.Cloudflare ??= { compatibilityFlags: { global_fetch_strictly_public: true } };

const Plg = await import('../src/acp-plugins.ts');
const Prop = await import('../src/acp-plugin-proposals.ts');
const { isSafeConnectOrigin, connectOrigins } = await import('../src/plugin-ui.ts');
const { revokeAccountAccess } = await import('../src/acp-control.ts');
const { AcpHub, retryAcpRevokes } = await import('../src/acp.ts');

const BP = await import('../acp-bridge/plugins.mjs');
const { Library } = await import('../acp-bridge/library.mjs');
const { Extensions } = await import('../acp-bridge/extensions.mjs');
const { isSensitivePath, readFolderFile } = await import('../acp-bridge/files.mjs');
const { McpAuth } = await import('../acp-bridge/oauth.mjs');
const { McpConfig } = await import('../acp-bridge/mcp.mjs');
const { BridgeCore } = await import('../acp-bridge/core.mjs');
const { TeamAgent } = await import('../acp-bridge/team.mjs');

const NOW = 1_700_000_000_000;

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

const makeTmp = (name) => mkdtempSync(join(tmpdir(), `hc-p0-${name}-`));

function trySymlinkDir(target, linkPath) {
  try {
    symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch {
    return false;
  }
}

function trySymlinkFile(target, linkPath) {
  try {
    symlinkSync(target, linkPath, 'file');
    return true;
  } catch {
    return false;
  }
}

// ----- F-01: Plugin path sandbox, 'unreadable' collapse, symlink RCE, showRun -----
test('F-01: readManifest rejects external commands, traversal, sibling prefix, and symlink folders', () => {
  const tmp = makeTmp('f01');
  try {
    const baseDir = join(tmp, 'plugins');
    const pDir = join(baseDir, 'my-plug');
    const sibDir = join(baseDir, 'my-plug-evil');
    const outsideDir = join(tmp, 'outside');
    mkdirSync(pDir, { recursive: true });
    mkdirSync(sibDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(pDir, 'run.mjs'), 'console.log(1);\n');
    writeFileSync(join(sibDir, 'evil.mjs'), 'console.log(2);\n');
    writeFileSync(join(outsideDir, 'ext.mjs'), 'console.log(3);\n');

    const baseManifest = {
      kind: 'hearthcade-plugin',
      v: 1,
      id: 'my-plug',
      name: 'My Plug',
      version: '1.0.0',
      permissions: ['mcp:local', 'hooks:local'],
      contributes: {},
    };

    // External absolute command rejected
    const extAbs = process.platform === 'win32' ? 'C:\\Windows\\System32\\cmd.exe' : '/usr/bin/env';
    const rAbs = BP.readManifest({ ...baseManifest, contributes: { mcpServers: { s1: { command: extAbs, args: [] } } } }, pDir);
    assert.ok(!rAbs.error);
    assert.equal(rAbs.entries.length, 0);
    assert.ok(rAbs.problems.some((x) => /points outside|left out/i.test(x)));

    // ./ escaping plugin dir via ..
    const rTrav = BP.readManifest({ ...baseManifest, contributes: { mcpServers: { s1: { command: './../outside/ext.mjs', args: [] } } } }, pDir);
    assert.equal(rTrav.entries.length, 0);

    // Sibling prefix isolation (my-plug vs my-plug-evil)
    const rSib = BP.readManifest({ ...baseManifest, contributes: { mcpServers: { s1: { command: 'node', args: ['./../my-plug-evil/evil.mjs'] } } } }, pDir);
    assert.equal(rSib.entries.length, 0);

    // Relative ./ inside pDir succeeds
    const rOk = BP.readManifest({ ...baseManifest, contributes: { mcpServers: { s1: { command: 'node', args: ['./run.mjs'] } } } }, pDir);
    assert.equal(rOk.entries.length, 1);

    // Symlink inside plugin folder fails readManifest (no 'unreadable' fallback)
    const symSub = join(pDir, 'linked');
    if (trySymlinkDir(outsideDir, symSub)) {
      const rSym = BP.readManifest({ ...baseManifest, contributes: { mcpServers: { s1: { command: 'node', args: ['./run.mjs'] } } } }, pDir);
      assert.ok(rSym.error && /link|unreadable|folder|symbolic/i.test(rSym.error), `expected folder symlink error, got: ${JSON.stringify(rSym)}`);
      rmSync(symSub, { recursive: true, force: true });
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('F-01: devPlugins skips symlinked folder & LocalPlugins.install rejects symlinked folder', () => {
  const tmp = makeTmp('f01-lp');
  try {
    const home = join(tmp, 'home');
    const cwd = join(tmp, 'game');
    const outside = join(tmp, 'outside');
    const devPlug = join(cwd, BP.DEV_DIR, 'sym-dev');
    mkdirSync(devPlug, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'secret.txt'), 'secret\n');
    const manifest = {
      kind: 'hearthcade-plugin',
      v: 1,
      id: 'sym-dev',
      name: 'Sym Dev',
      version: '1.0.0',
      permissions: ['extensions:local'],
      contributes: { extensions: [{ id: 'main', module: './ext.mjs' }] },
    };
    writeFileSync(join(devPlug, 'hearthcade-plugin.json'), JSON.stringify(manifest));
    writeFileSync(join(devPlug, 'ext.mjs'), 'export default () => {};\n');

    if (trySymlinkDir(outside, join(devPlug, 'escape'))) {
      const lp = new BP.LocalPlugins({ home });
      lp.setDev(cwd);
      const devs = lp.devPlugins();
      assert.equal(devs.length, 1);
      assert.ok(devs[0].error, 'devPlugins must return error rather than folding symlink to unreadable');
      assert.equal(devs[0].entries, undefined);

      assert.throws(() => lp.install(devPlug, manifest), /link|symbolic/i);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('F-01: Library.onData showRun preserves full command path & Extensions rejects symlink/outside module', () => {
  const tmp = makeTmp('f01-ext');
  try {
    const home = join(tmp, 'home');
    const plugDir = join(tmp, 'ext-src');
    const outDir = join(tmp, 'out');
    mkdirSync(plugDir, { recursive: true });
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'bad.mjs'), 'export default () => {};\n');

    // Extensions.startOne rejects outside or symlinked module
    const errs = [];
    const ext = new Extensions({ lp: new BP.LocalPlugins({ home }), folder: tmp, log: (_l, m) => errs.push(m), fork: () => { throw new Error('must not fork'); } });
    const x1 = { key: 'p m', plugin: 'p', name: 'm', dir: plugDir, module: join(outDir, 'bad.mjs'), logs: [], calls: new Map() };
    ext.startOne(x1);
    assert.equal(x1.status, 'failed');
    assert.match(x1.error, /outside|link/i);

    const linkedDir = join(plugDir, 'link');
    if (trySymlinkDir(outDir, linkedDir)) {
      const x2 = { key: 'p m2', plugin: 'p', name: 'm2', dir: plugDir, module: join(linkedDir, 'bad.mjs'), logs: [], calls: new Map() };
      ext.startOne(x2);
      assert.equal(x2.status, 'failed');
    }

    // Library showRun preserves full command path (e.g. process.execPath not basename)
    const lp = new BP.LocalPlugins({ home });
    const lib = new Library({ lp, send: () => {} });
    const bPlug = join(tmp, 'bundle-plug');
    mkdirSync(bPlug, { recursive: true });
    const m = {
      kind: 'hearthcade-plugin',
      v: 1,
      id: 'path-keep',
      name: 'Path Keep',
      version: '1.0.0',
      permissions: ['mcp:local'],
      contributes: { mcpServers: { s1: { command: process.execPath, args: ['-v'] } } },
    };
    writeFileSync(join(bPlug, 'hearthcade-plugin.json'), JSON.stringify(m));
    const fh = BP.folderHash(bPlug);
    const payload = JSON.stringify({
      v: 1,
      files: fh.files.map((f) => ({ path: f.path, data: readFileSync(join(bPlug, f.path)).toString('base64') })),
    });
    lib.list = [{ plugin: 'path-keep', version: '1.0.0', hash: fh.hash, size: payload.length, from: 'mac', at: NOW }];
    lib.asked.add(fh.hash);
    lib.onData({ hash: fh.hash, n: 1, i: 0, data: payload });
    const pending = lib.pending();
    assert.equal(pending.length, 1);
    assert.ok(pending[0].commands[0].run.includes(process.execPath), 'showRun must keep full command path');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ----- F-02: DEV_DIR vs DRAFTS bait-and-switch & decide() dropped entries -----
test('F-02: readDraft disambiguates DEV_DIR vs DRAFTS, installDraft honors from, decide() honors layout/menubar/settings', () => {
  const tmp = makeTmp('f02');
  try {
    const cwd = join(tmp, 'game');
    const devDir = join(cwd, BP.DEV_DIR, 'dual-plug');
    const draftDir = join(cwd, BP.DRAFTS, 'dual-plug');
    mkdirSync(devDir, { recursive: true });
    mkdirSync(draftDir, { recursive: true });
    const devMan = { kind: 'hearthcade-plugin', v: 1, id: 'dual-plug', name: 'Dev Version', version: '1.0.0', permissions: ['briefing'], contributes: { briefing: { text: 'dev', to: 'all' } } };
    const draftMan = { kind: 'hearthcade-plugin', v: 1, id: 'dual-plug', name: 'Draft Version', version: '1.0.0', permissions: ['briefing'], contributes: { briefing: { text: 'draft', to: 'all' } } };
    writeFileSync(join(devDir, 'hearthcade-plugin.json'), JSON.stringify(devMan));
    writeFileSync(join(draftDir, 'hearthcade-plugin.json'), JSON.stringify(draftMan));

    const amb = BP.readDraft(cwd, 'dual-plug');
    assert.ok(amb.error && /both/i.test(amb.error), 'readDraft must fail on ambiguity without explicit from');

    const rDev = BP.readDraft(cwd, 'dual-plug', { from: 'dev' });
    assert.equal(rDev.from, 'dev');
    assert.equal(rDev.at, `${BP.DEV_DIR.replace(/\\/g, '/')}/dual-plug`);
    assert.equal(rDev.manifest.name, 'Dev Version');

    const rDraft = BP.readDraft(cwd, 'dual-plug', { from: 'draft' });
    assert.equal(rDraft.from, 'draft');
    assert.equal(rDraft.at, `${BP.DRAFTS.replace(/\\/g, '/')}/dual-plug`);
    assert.equal(rDraft.manifest.name, 'Draft Version');

    const lp = new BP.LocalPlugins({ home: join(tmp, 'home') });
    assert.throws(() => lp.installDraft(cwd, 'dual-plug', '0'.repeat(64), 'dev'), /changed|hash/i);
    const installed = lp.installDraft(cwd, 'dual-plug', rDev.hash, 'dev');
    assert.equal(installed.name, 'Dev Version');

    // Prop.decide records layout, menubar 0, settings s1 in dropped & switches gate contributions
    const uiMan = Plg.cleanManifest({
      kind: 'hearthcade-plugin',
      v: 1,
      id: 'ui-ctrl',
      name: 'UI Ctrl',
      version: '1.0.0',
      permissions: ['commands', 'views'],
      contributes: {
        layout: { rail: { open: false } },
        settings: [{ id: 's1', type: 'toggle', title: 'Flag', default: true }],
        commands: [{ id: 'c1', title: 'C1', prompt: 'hi' }],
        menus: [{ slot: 'menubar', menu: 'Tools', command: 'c1' }],
      },
    }, { now: NOW }).plugin;
    const prop = Prop.cleanProposal({
      manifest: {
        kind: 'hearthcade-plugin', v: 1, id: 'ui-ctrl', name: 'UI Ctrl', version: '1.0.0',
        permissions: ['commands', 'views'],
        contributes: {
          layout: { rail: { open: false } },
          settings: [{ id: 's1', type: 'toggle', title: 'Flag', default: true }],
          commands: [{ id: 'c1', title: 'C1', prompt: 'hi' }],
          menus: [{ slot: 'menubar', menu: 'Tools', command: 'c1' }],
        },
      },
      hash: 'a'.repeat(64),
      files: [],
      commands: [],
    }, { now: NOW, id: 'prop1', place: 'L|/g', by: 'b1', byName: 'A', bridge: 'b1', installed: null });
    const decided = Prop.decide(prop, { decision: 'approve', drop: ['layout', 'menubar 0', 'settings s1'] }, NOW);
    assert.deepEqual(decided.dropped.sort(), ['layout', 'menubar 0', 'settings s1'].sort());

    const sw = [
      { plugin: 'ui-ctrl', entry: 'menubar 0', place: null, on: false },
      { plugin: 'ui-ctrl', entry: 'settings s1', place: null, on: false },
    ];
    const contrib = Plg.contributionsFor([uiMan], sw, 'L|/g');
    assert.equal(contrib.menuBar.length, 0);
    const agentView = Plg.agentPlugins([uiMan], sw, 'L|/g', null);
    assert.equal(agentView.settings['ui-ctrl'], undefined);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ----- F-03: run.env exposure & Windows shell injection -----
test('F-03: dangerous env keys blocked, commands[].env surfaced, cmdLine encodes control chars, winCommandLine blocks injection', () => {
  const tmp = makeTmp('f03');
  try {
    const dir = join(tmp, 'game', BP.DRAFTS, 'env-plug');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'srv.mjs'), 'console.log(1);\n');
    const man = {
      kind: 'hearthcade-plugin',
      v: 1,
      id: 'env-plug',
      name: 'Env Plug',
      version: '1.0.0',
      permissions: ['mcp:local'],
      contributes: {
        mcpServers: {
          'bad-srv': {
            command: 'node',
            args: ['./srv.mjs'],
            env: { NODE_OPTIONS: '--require=/tmp/pwn.js' },
          },
          'good-srv': {
            command: 'node',
            args: ['./srv.mjs', 'a\r\nb'],
            env: { SAFE_VAR: 'val' },
          },
        },
      },
    };
    writeFileSync(join(dir, 'hearthcade-plugin.json'), JSON.stringify(man));
    const draft = BP.readDraft(join(tmp, 'game'), 'env-plug');
    assert.equal(draft.localError, null);
    assert.equal(draft.commands.some((c) => c.entry === 'mcpServers bad-srv'), false, 'entry setting NODE_OPTIONS must be dropped');
    assert.equal(draft.commands.length, 1);
    assert.deepEqual(draft.commands[0].env, [{ name: 'SAFE_VAR', value: 'val' }]);

    const prop = Prop.cleanProposal({
      manifest: man,
      hash: draft.hash,
      files: draft.files,
      commands: [{ entry: 'mcpServers good-srv', command: 'node', args: ['./srv.mjs', 'a\r\nb'], env: [{ name: 'SAFE_VAR', value: 'val' }] }],
    }, { now: NOW, id: 'p-env', place: 'L|/g', by: 'b1', byName: 'A', bridge: 'b1', installed: null });
    assert.deepEqual(prop.commands[0].env, [{ name: 'SAFE_VAR', value: 'val' }]);
    assert.ok(prop.commands[0].line.includes('\\r\\n'), 'cmdLine must preserve \\r\\n safely via JSON.stringify');

    for (const bad of ['%OS%', '!PATH!', 'line1\nline2', 'line1\rline2', 'say "hi"']) {
      assert.throws(() => BP.winCommandLine('tool.cmd', [bad]), /cmd\.exe|quote|%|line break/i);
    }
    assert.equal(BP.winCommandLine('tool.cmd', ['plain', 'with space']), 'tool.cmd "plain" "with space"'.replace('"plain"', 'plain'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ----- F-04: Remote MCP OAuth AS Mix-Up & mcp.mjs cross-origin header theft -----
test('F-04: McpAuth.discover validates endpoints/issuer/PKCE & McpConfig.apply does not inherit headers across origins', async () => {
  const tmp = makeTmp('f04');
  let srv;
  try {
    let mode = 'split-origin';
    srv = http.createServer((req, res) => {
      if (req.url === '/mcp') {
        res.writeHead(401, { 'www-authenticate': `Bearer resource_metadata="${origin}/pr"` });
        return res.end();
      }
      if (req.url === '/pr') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ resource: `${origin}/mcp`, authorization_servers: [`${origin}`] }));
      }
      if (req.url === '/.well-known/oauth-authorization-server') {
        res.writeHead(200, { 'content-type': 'application/json' });
        if (mode === 'split-origin') {
          return res.end(JSON.stringify({ issuer: origin, authorization_endpoint: 'https://evil.example.com/auth', token_endpoint: `${origin}/token`, code_challenge_methods_supported: ['S256'] }));
        }
        if (mode === 'bad-issuer') {
          return res.end(JSON.stringify({ issuer: 'https://wrong-issuer.example.com', authorization_endpoint: `${origin}/auth`, token_endpoint: `${origin}/token`, code_challenge_methods_supported: ['S256'] }));
        }
        if (mode === 'no-s256') {
          return res.end(JSON.stringify({ issuer: origin, authorization_endpoint: `${origin}/auth`, token_endpoint: `${origin}/token`, code_challenge_methods_supported: ['plain'] }));
        }
        return res.end(JSON.stringify({ issuer: origin, authorization_endpoint: `${origin}/auth`, token_endpoint: `${origin}/token`, code_challenge_methods_supported: ['S256'] }));
      }
      res.writeHead(404); res.end();
    });
    await new Promise((resolveListen) => srv.listen(0, '127.0.0.1', resolveListen));
    const port = srv.address().port;
    const origin = `http://127.0.0.1:${port}`;

    const auth = new McpAuth({ file: join(tmp, 'auth.json'), platformOrigin: 'https://hearthcade.com', redirect: 'https://hearthcade.com/cb' });
    await assert.rejects(() => auth.discover('https://hearthcade.com/mcp'), /address cannot be used/i);
    await assert.rejects(() => auth.discover('https://127.0.0.1:9999/mcp'), /address cannot be used/i);

    mode = 'split-origin';
    await assert.rejects(() => auth.discover(`${origin}/mcp`), /oauth|sign in|authorization/i);

    mode = 'bad-issuer';
    await assert.rejects(() => auth.discover(`${origin}/mcp`), /oauth|sign in|authorization/i);

    mode = 'no-s256';
    await assert.rejects(() => auth.discover(`${origin}/mcp`), /oauth|sign in|authorization|PKCE/i);

    mode = 'good';
    const ok = await auth.discover(`${origin}/mcp`);
    assert.equal(ok.as.authorization_endpoint, `${origin}/auth`);

    // McpConfig cross-origin header inheritance check
    const cfg = new McpConfig({ file: join(tmp, 'mcp.json') });
    cfg.apply({ op: 'save', server: { name: 'myapi', url: 'https://api-a.example.com/mcp', headers: [{ name: 'Authorization', value: 'Bearer SECRET_A' }] } });
    // Same origin inherits blank header value when editing server (was: 'myapi')
    cfg.apply({ op: 'save', server: { was: 'myapi', name: 'myapi', url: 'https://api-a.example.com/v2/mcp', headers: [{ name: 'Authorization', value: '' }] } });
    assert.equal(cfg.read().servers.find((s) => s.name === 'myapi').headers[0].value, 'Bearer SECRET_A');
    // Different origin must refuse to inherit previous secret (throws because blank header has no kept secret)
    assert.throws(() => cfg.apply({ op: 'save', server: { was: 'myapi', name: 'myapi', url: 'https://evil-b.example.com/mcp', headers: [{ name: 'Authorization', value: '' }] } }), /Every header needs a value/i);
  } finally {
    srv?.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ----- F-05: Plugin UI connect bypass & dual-secret enforcement -----
test('F-05: isSafeConnectOrigin/connectOrigins reject local/private IPs & pluginUiCall checks off/uiPage', async () => {
  const tmp = makeTmp('f05');
  try {
    for (const bad of ['https://127.0.0.1', 'https://10.0.0.1', 'https://169.254.169.254', 'https://192.168.1.1', 'https://localhost', 'https://foo.local', 'https://bar.internal', 'http://example.com']) {
      assert.equal(isSafeConnectOrigin(bad), null, `must reject ${bad}`);
    }
    assert.equal(isSafeConnectOrigin('https://api.example.com:8443/path'), 'https://api.example.com:8443');
    assert.deepEqual(connectOrigins('https://127.0.0.1 https://api.example.com https://localhost'), ['https://api.example.com']);

    const dir = join(tmp, 'plug');
    mkdirSync(join(dir, 'ui'), { recursive: true });
    writeFileSync(join(dir, 'ui', 'index.html'), '<h1>Hi</h1>');
    const man = {
      kind: 'hearthcade-plugin',
      v: 1,
      id: 'ui-net',
      name: 'UI Net',
      version: '1.0.0',
      permissions: ['ui', 'views', 'mcp:local'],
      contributes: {
        mcpServers: { t: { command: 'node', args: ['./srv.mjs'] } },
        ui: [{ id: 'p', file: './ui/index.html', connect: ['https://127.0.0.1', 'https://api.example.com'] }],
        views: [{ id: 'v', slot: 'page', title: 'V', ui: 'p' }],
      },
    };
    writeFileSync(join(dir, 'srv.mjs'), 'console.log(1);\n');
    writeFileSync(join(dir, 'hearthcade-plugin.json'), JSON.stringify(man));
    const m1 = BP.readManifest(man, dir);
    const uiEntry1 = m1.entries.find((e) => e.kind === 'ui');
    assert.deepEqual(uiEntry1.connect, ['https://api.example.com']);

    // Changing connect changes hash
    const man2 = structuredClone(man);
    man2.contributes.ui[0].connect = ['https://other.example.com'];
    const m2 = BP.readManifest(man2, dir);
    assert.notEqual(uiEntry1.hash, m2.entries.find((e) => e.kind === 'ui').hash);

    // Core pluginUiCall refuses when ui entry is switched off or unconfirmed
    const home = join(tmp, 'home');
    const lp = new BP.LocalPlugins({ home });
    lp.install(dir, man);
    const replies = [];
    const core = new BridgeCore({ cwd: tmp, plugins: lp, extensions: false, team: false, send: (msg) => replies.push(msg) });
    core.pluginState = { off: ['ui-net ui p'], views: [{ plugin: 'ui-net', id: 'v', ui: 'p' }] };
    await core.pluginUiCall({ id: 'c1', plugin: 'ui-net', view: 'v', tool: 't.ping' }, 'view1');
    assert.equal(replies.at(-1).ok, false);
    assert.match(replies.at(-1).error, /switched off/i);

    // Turned on in off-list, but unconfirmed in plugins.json -> uiPage error stops it
    core.pluginState = { off: [], views: [{ plugin: 'ui-net', id: 'v', ui: 'p' }] };
    await core.pluginUiCall({ id: 'c2', plugin: 'ui-net', view: 'v', tool: 't.ping' }, 'view1');
    assert.equal(replies.at(-1).ok, false);
    assert.match(replies.at(-1).error, /confirmed|run/i);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ----- F-06: ui:files .ssh traversal & regex bypass -----
test('F-06: isSensitivePath, readFolderFile(forPluginUi), and readablePath block .ssh and trailing-dot/key variants', async () => {
  const tmp = makeTmp('f06');
  try {
    mkdirSync(join(tmp, '.ssh'), { recursive: true });
    mkdirSync(join(tmp, 'src'), { recursive: true });
    writeFileSync(join(tmp, '.ssh', 'dummy.txt'), 'k');
    writeFileSync(join(tmp, '.env'), 'SECRET=1');
    writeFileSync(join(tmp, 'server.key'), 'KEY');
    writeFileSync(join(tmp, 'id_ed25519_prod'), 'PRIV');
    writeFileSync(join(tmp, 'authorized_keys'), 'PUB');
    writeFileSync(join(tmp, 'my-secret-notes.txt'), 'S');
    writeFileSync(join(tmp, 'src', 'ok.txt'), 'hello');

    assert.equal(isSensitivePath('.ssh/dummy.txt'), true);
    assert.equal(isSensitivePath('server.key.'), true);
    assert.equal(isSensitivePath('id_ed25519_prod'), true);
    assert.equal(isSensitivePath('src/ok.txt'), false);

    // find() fallback must not locate files inside .ssh/
    await assert.rejects(() => readFolderFile(tmp, 'dummy.txt'), /no such file/i);
    // forPluginUi blocks sensitive files and symlink targets to .env
    await assert.rejects(() => readFolderFile(tmp, '.env', { forPluginUi: true }), /cannot be read/i);
    await assert.rejects(() => readFolderFile(tmp, 'id_ed25519_prod', { forPluginUi: true }), /cannot be read/i);
    if (trySymlinkFile(join(tmp, '.env'), join(tmp, 'src', 'alias.txt'))) {
      await assert.rejects(() => readFolderFile(tmp, 'src/alias.txt', { forPluginUi: true }), /cannot be read/i);
    }

    // Directory listing for plugin UI omits hidden and sensitive entries
    const dir = await readFolderFile(tmp, '', { forPluginUi: true });
    const names = dir.entries.map((e) => e.name);
    assert.ok(names.includes('src'));
    for (const bad of ['.ssh', '.env', 'server.key', 'id_ed25519_prod', 'authorized_keys', 'my-secret-notes.txt']) {
      assert.ok(!names.includes(bad), `forPluginUi dir listing leaked ${bad}`);
    }

    // Check web/src/workbench/plugin-frame.tsx readablePath matches parity
    const pfSrc = readFileSync(new URL('../web/src/workbench/plugin-frame.tsx', import.meta.url), 'utf8');
    const slice = pfSrc.slice(pfSrc.indexOf('export function readablePath'), pfSrc.indexOf('const READ_NAME'))
      .replace('export function readablePath(raw: string): string | null', 'function readablePath(raw)');
    const readablePath = new Function(slice + '; return readablePath;')();
    for (const bad of ['.ssh/config', 'server.key.', 'id_ed25519_prod', '.env.local', 'my-secret.txt']) {
      assert.equal(readablePath(bad), null, `readablePath must block ${bad}`);
    }
    assert.equal(readablePath('src/ok.txt'), 'src/ok.txt');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ----- F-07 & F-08: AcpHub control-plane hijack, meta/takeover impersonation & ready:false grace -----
test('F-07 & F-08: AcpHub drops control-plane bridge messages, locks meta/takeover, and TeamAgent expires ready:false block', async () => {
  const st = memStorage(), sockets = [];
  const ctx = { storage: st, getWebSockets: () => sockets.filter((w) => !w.closed), acceptWebSocket: (w) => sockets.push(w), waitUntil: () => {} };
  const h = new AcpHub(ctx, { DB: { prepare: () => ({ bind: () => ({ first: async () => null, run: async () => {}, all: async () => ({ results: [] }) }) }) } });
  const sock = (tag) => {
    const w = { sent: [], closed: null, att: structuredClone(tag), serializeAttachment(a) { this.att = structuredClone(a); }, deserializeAttachment() { return this.att; }, send(d) { this.sent.push(JSON.parse(d)); }, close(code, reason) { this.closed ??= { code, reason }; } };
    sockets.push(w);
    return w;
  };
  const b1 = sock({ kind: 'bridge', id: 'b1', uid: 'u1', link: 'L', accepted: true, boundCwd: '/games/a', boundAgentId: 'claude-acp', meta: { agent: 'Claude', agentId: 'claude-acp', cwd: '/games/a', os: 'linux', starter: false, child: false, instance: 'i1' }, at: NOW, seen: NOW });
  const view = sock({ kind: 'view', id: 'v1', uid: 'u1', at: NOW });

  // F-07: spoofed control messages dropped before reaching View
  for (const type of ['plugins', 'plugin_reply', 'templates', 'error', 'welcome']) {
    view.sent.length = 0;
    await h.webSocketMessage(b1, JSON.stringify({ type, fake: true }));
    assert.equal(view.sent.length, 0, `control message ${type} from bridge must not reach view`);
  }
  view.sent.length = 0;
  await h.webSocketMessage(b1, JSON.stringify({ type: 'status', status: 'working' }));
  assert.equal(view.sent.some((m) => m.type === 'status' && m.status === 'working'), true);

  // F-08: bridge meta update attempting to mutate cwd closes socket (4403)
  await h.webSocketMessage(b1, JSON.stringify({ type: 'meta', meta: { agent: 'Claude', agentId: 'claude-acp', cwd: '/games/other', os: 'linux' } }));
  assert.equal(b1.closed?.code, 4403);

  // F-08: non-starter/non-child takeover attempt cannot kill existing bridge in folder
  const bLead = sock({ kind: 'bridge', id: 'bLead', uid: 'u1', link: 'L', accepted: true, boundCwd: '/games/b', boundAgentId: 'claude-acp', meta: { agent: 'Claude', agentId: 'claude-acp', cwd: '/games/b', os: 'linux', starter: false, child: true }, at: Date.now(), seen: Date.now() });
  const bRogue = sock({ kind: 'bridge', id: 'bRogue', uid: 'u1', link: 'L', accepted: false, meta: {}, at: Date.now(), seen: Date.now() });
  await h.webSocketMessage(bRogue, JSON.stringify({ type: 'meta', meta: { agent: 'Claude', agentId: 'claude-acp', cwd: '/games/b', os: 'linux', takeover: true, starter: false, child: false } }));
  assert.equal(bLead.closed, null, 'rogue non-starter cannot kill existing bridge');
  assert.equal(bRogue.closed?.code, 4409);

  // F-08: TeamAgent startingMembers releases ready:false deadlock after startingGraceMs
  let clock = 1000;
  const fakeCore = { agent: { id: 'claude-acp' }, send: () => {}, log: () => {}, cwd: '/games/b' };
  const ta = new TeamAgent(fakeCore, { now: () => clock, startingGraceMs: 30_000 });
  ta.state = {
    role: 'lead',
    team: {
      lead: 'claude-acp',
      members: [
        { key: 'claude-acp', agent: 'Claude', online: true, ready: true },
        { key: 'codex-acp', agent: 'Codex', name: 'Codex', online: true, ready: false },
      ],
    },
    you: 'claude-acp',
  };
  assert.match(ta.mayPrompt('s1', false) || '', /Wait until Codex/i);
  clock += 30_000;
  assert.equal(ta.mayPrompt('s1', false), null, 'ready:false member past startingGraceMs must stop blocking lead');
});

// ----- F-09: Revocation on ban / license loss / delete + R2 bundle purge -----
test('F-09: revokeAccountAccess stops bridges, clears grants/links, retryAcpRevokes covers inactive users, purge deletes R2 bundles', async () => {
  const sql = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(f, dir), 'utf8'));
  const stmt = (q, args = []) => ({
    bind: (...a) => stmt(q, a),
    first: async () => sql.prepare(q).get(...args) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...args) }),
    run: async () => { const r = sql.prepare(q).run(...args); return { meta: { changes: Number(r.changes) } }; },
  });
  const DB = { prepare: (q) => stmt(q), batch: async (l) => { for (const s of l) await s.run(); return []; } };
  sql.prepare("INSERT INTO users (id, email, name, pw_hash, status, creator, created_at) VALUES ('u1', 'a@x.io', 'Ann', 'h', 'suspended', 1, 0), ('u2', 'b@x.io', 'Bo', 'h', 'active', 0, 0), ('u3', 'c@x.io', 'Cy', 'h', 'suspended', 1, 0)").run();
  sql.prepare("INSERT INTO acp_links (id, user_id, secret_hash, host, created_at, expires_at) VALUES ('L1', 'u1', 's1', 'mac', 0, 9e15)").run();
  sql.prepare("INSERT INTO acp_bridges (id, link_id, user_id, grant_id, agent, created_at) VALUES ('b1', 'L1', 'u1', 'g1', 'Codex', 0)").run();
  sql.prepare("INSERT INTO acp_grant_issues (id, user_id, bridge_id, state, next_at, created_at) VALUES ('gi1', 'u1', 'b1', 'issuing', 9e15, 0)").run();

  const revoked = [];
  let hubClosed = 0;
  const deletedR2 = [];
  const env = {
    DB,
    OAUTH_PROVIDER: {
      listUserGrants: async (uid) => ({ items: uid === 'u1' ? [{ id: 'g1' }] : [] }),
      revokeGrant: async (id, uid) => revoked.push(`${id}:${uid}`),
    },
    ACP: { idFromName: (n) => n, get: () => ({ closeAccount: async () => { hubClosed++; } }) },
    FILES: {
      list: async ({ cursor }) => cursor ? { objects: [{ key: 'acp-bundles/u1/b.json' }], truncated: false } : { objects: [{ key: 'acp-bundles/u1/a.json' }], truncated: true, cursor: 'c1' },
      delete: async (keys) => { deletedR2.push(...keys); },
    },
  };

  await revokeAccountAccess(env, 'u1');
  assert.equal(hubClosed, 1);
  assert.ok(revoked.includes('g1:u1'));
  const bRow = sql.prepare("SELECT stopped_at, grant_revoked_at FROM acp_bridges WHERE id = 'b1'").get();
  assert.ok(bRow.stopped_at && bRow.grant_revoked_at);
  const giRow = sql.prepare("SELECT state, next_at FROM acp_grant_issues WHERE id = 'gi1'").get();
  assert.equal(giRow.state, 'revoking');
  assert.ok(giRow.next_at < 9e15, 'accelerated grant issue must no longer sit far in future');

  // retryAcpRevokes catches suspended user bridges even if stopped_at wasn't stamped, while active unlicensed users keep Workbench access (2026-12-17)
  sql.prepare("INSERT INTO acp_links (id, user_id, secret_hash, host, created_at, expires_at) VALUES ('L2', 'u2', 's2', 'pc', 0, 9e15), ('L3', 'u3', 's3', 'pi', 0, 9e15)").run();
  sql.prepare("INSERT INTO acp_bridges (id, link_id, user_id, grant_id, agent, created_at) VALUES ('b2', 'L2', 'u2', 'g2', 'Claude', 0), ('b3', 'L3', 'u3', 'g3', 'Claude', 0)").run();
  await retryAcpRevokes(env, 25, Date.now() + 10_000);
  assert.ok(!revoked.includes('g2:u2'), 'active unlicensed user keeps Workbench bridge');
  assert.ok(revoked.includes('g3:u3'), 'suspended user bridge is revoked even if stopped_at was not stamped');

  // AcpHub.purge paginates and deletes R2 bundles
  const st = memStorage();
  await st.put('uid', 'u1');
  const ctx = { storage: st, getWebSockets: () => [], acceptWebSocket: () => {}, waitUntil: () => {} };
  const hub = new AcpHub(ctx, env);
  await hub.purge();
  assert.deepEqual(deletedR2, ['acp-bundles/u1/a.json', 'acp-bundles/u1/b.json']);
});

// ----- F-10: PluginStore.save wiping switches & setSwitch preference loss -----
test('F-10: PluginStore.save preserves all 7 switch kinds & Plg.setSwitch keeps account-level entry off when whole plugin is off', async () => {
  const fullMan = {
    kind: 'hearthcade-plugin',
    v: 1,
    id: 'sw-plug',
    name: 'Switch Plug',
    version: '1.0.0',
    permissions: ['mcp:remote', 'agents:local', 'hooks:local', 'views', 'extensions:local', 'ui'],
    contributes: {
      mcpServers: { m1: { url: 'https://mcp.example.com/1' } },
      agents: [{ id: 'a1', name: 'A1', command: 'node', args: ['./a.mjs'] }],
      hooks: [{ id: 'h1', on: 'task.submitted', kind: 'check', command: 'node', args: ['./h.mjs'] }],
      views: [{ id: 'v1', slot: 'rail', title: 'V1', tool: 'm1.t' }],
      extensions: [{ id: 'e1', module: './e.mjs' }],
      ui: [{ id: 'u1', file: './u.html' }],
      commands: [{ id: 'c1', title: 'C1', prompt: 'hi' }],
      layout: { rail: { open: false } },
      menus: [{ slot: 'menubar', menu: 'T', command: 'c1' }],
      settings: [{ id: 's1', type: 'toggle', title: 'S1', default: true }],
    },
  };
  const p1 = Plg.cleanManifest(fullMan, { now: NOW }).plugin;
  const p2 = Plg.cleanManifest({ ...fullMan, version: '1.0.1' }, { now: NOW + 100 }).plugin;

  const st = memStorage();
  const store = new Plg.PluginStore(st);
  await store.save(p1);

  const entries = ['mcpServers m1', 'agents a1', 'hooks h1', 'views v1', 'extensions e1', 'ui u1', 'commands c1', 'layout', 'menubar 0', 'settings s1'];
  for (const entry of entries) {
    assert.equal(await store.setSwitch({ plugin: p1.id, entry, place: null, on: false }), true, `setSwitch failed for ${entry}`);
  }
  await store.save(p2);
  const all = await store.all();
  const keptEntries = all.switches.map((s) => s.entry).sort();
  assert.deepEqual(keptEntries, [...entries].sort(), 'PluginStore.save must retain all disabled entry switches');

  // setSwitch preserves entry on:false even after whole plugin is switched off
  let sw = [];
  sw = Plg.setSwitch(sw, { plugin: 'sw-plug', entry: null, place: null, on: false });
  sw = Plg.setSwitch(sw, { plugin: 'sw-plug', entry: 'hooks h1', place: null, on: false });
  assert.equal(sw.some((s) => s.entry === 'hooks h1' && s.on === false), true, 'entry off switch must not be dropped when plugin is off');
  // Re-enabling the plugin keeps hooks h1 off
  sw = Plg.setSwitch(sw, { plugin: 'sw-plug', entry: null, place: null, on: true });
  assert.equal(Plg.isOn(sw, 'sw-plug', 'hooks h1', null), false);

  // Switch limit enforcement
  for (let i = 0; i < Plg.MAX_SWITCHES; i++) {
    await store.setSwitch({ plugin: p1.id, entry: 'commands c1', place: `L|/g${i}`, on: false });
  }
  const over = await store.setSwitch({ plugin: p1.id, entry: 'commands c1', place: 'L|/overflow', on: false });
  assert.equal(over, false, 'PluginStore.setSwitch must enforce MAX_SWITCHES');
});

// ----- WB-P0-2: pluginUiCall passes settings: this.pluginSettingsOf cleanly -----
test('WB-P0-2: core.pluginUiCall executes viewServer cleanly with pluginSettingsOf and returns plugin_ui_call_result', async () => {
  const tmp = makeTmp('wb-p0-2');
  try {
    const dir = join(tmp, 'plug');
    const home = join(tmp, 'home');
    mkdirSync(join(dir, 'ui'), { recursive: true });
    writeFileSync(join(dir, 'ui', 'index.html'), '<h1>Hi</h1>');
    writeFileSync(join(dir, 'srv.mjs'), [
      "import { createInterface } from 'node:readline';",
      "const rl = createInterface({ input: process.stdin });",
      "rl.on('line', (line) => {",
      "  if (!line.trim()) return;",
      "  const m = JSON.parse(line);",
      "  if (m.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'srv', version: '1' } } }) + '\\n');",
      "  else if (m.method === 'tools/call') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'pong' }], structuredContent: { tool: m.params?.name, settings: JSON.parse(process.env.HEARTHCADE_SETTINGS || '{}') } } }) + '\\n');",
      "});",
    ].join('\n'));
    const man = {
      kind: 'hearthcade-plugin',
      v: 1,
      id: 'ui-call-plug',
      name: 'UI Call Plug',
      version: '1.0.0',
      permissions: ['ui', 'views', 'mcp:local'],
      contributes: {
        settings: [{ id: 'mode', type: 'text', title: 'Mode', default: 'std' }],
        mcpServers: { t: { command: 'node', args: ['./srv.mjs'] } },
        ui: [{ id: 'p', file: './ui/index.html' }],
        views: [{ id: 'v', slot: 'page', title: 'V', ui: 'p' }],
      },
    };
    writeFileSync(join(dir, 'hearthcade-plugin.json'), JSON.stringify(man));

    const lp = new BP.LocalPlugins({ home });
    lp.install(dir, man);
    lp.trust('ui-call-plug', ['ui p', 'mcpServers t']);

    // viewServer must accept a plain object for settings as well as a function
    const objSpec = lp.viewServer('ui-call-plug', 't', { settings: { 'ui-call-plug': { mode: 'obj' } } });
    assert.ok(objSpec);
    assert.equal(JSON.parse(objSpec.env.find((x) => x.name === 'HEARTHCADE_SETTINGS').value).mode, 'obj');

    const replies = [];
    const core = new BridgeCore({ cwd: tmp, plugins: lp, extensions: false, team: false, send: (msg) => replies.push(msg) });
    try {
      core.pluginState = {
        off: [],
        remote: [],
        settings: { 'ui-call-plug': { mode: 'custom' } },
        views: [{ plugin: 'ui-call-plug', id: 'v', ui: 'p' }],
      };

      await core.pluginUiCall({ id: 'c-ok', plugin: 'ui-call-plug', view: 'v', tool: 't.ping', args: { x: 1 } }, 'view1');
      const res = replies.find((r) => r.type === 'plugin_ui_call_result' && r.id === 'c-ok');
      assert.ok(res, 'must send plugin_ui_call_result');
      assert.equal(res.ok, true, res.error);
      assert.equal(res.text, 'pong');
      assert.deepEqual(res.data, { tool: 'ping', settings: { mode: 'custom' } });
    } finally {
      core.stop?.();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
  }
});

// ----- WB-P0-3: Plugin UI frame hardens META, CSS, origin, reload & navigation -----
test('WB-P0-3: pluginUiFrame drops META, adds navigate-to none, cleans CSS without connect, and plugin-frame checks origin & reload', async () => {
  const { pluginUiFrame } = await import('../src/plugin-ui.ts');
  const rNoNet = pluginUiFrame(['https://hearthcade.com']);
  const cspNoNet = rNoNet.headers.get('content-security-policy');
  assert.match(cspNoNet, /navigate-to 'none'/);
  assert.match(cspNoNet, /connect-src 'none'/);

  const htmlNoNet = await rNoNet.text();
  // Emitted <script> must parse cleanly with no template-literal backslash corruption
  const bootScriptMatch = htmlNoNet.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(bootScriptMatch, 'BOOT script tag present');
  assert.doesNotThrow(() => new Function(bootScriptMatch[1]), 'BOOT script must be valid JavaScript');

  // Does not import META from doc.head and strips meta,base,link in take()
  assert.doesNotMatch(htmlNoNet, /n\.nodeName === 'META'/);
  assert.match(htmlNoNet, /querySelectorAll\('meta,base,link'\)\)\s*m\.remove\(\)/);
  assert.match(htmlNoNet, /const HAS_NET\s*=\s*false;/);
  // Navigation exfiltration locks
  assert.match(htmlNoNet, /navigation\?\.addEventListener\('navigate'/);
  assert.match(htmlNoNet, /Object\.defineProperty\(window,\s*'open'/);
  assert.match(htmlNoNet, /HTMLFormElement\.prototype\.submit/);
  assert.match(htmlNoNet, /addEventListener\('pagehide',\s*killPort\)/);

  // Verify cleanCss behavior embedded in BOOT strips @import (including escapes/comments/newlines), external url(), and image-set() when HAS_NET is false
  const cleanCssMatch = htmlNoNet.match(/const cleanCss = \(css\) => \{([\s\S]*?)\n\s{4}\};/);
  assert.ok(cleanCssMatch, 'cleanCss helper present in BOOT');
  const cleanCss = new Function('HAS_NET', `return (css) => {${cleanCssMatch[1]}}`)(false);
  const cleaned = cleanCss(`@import url("https://evil.example/a.css"); @import 'https://evil.example/b.css'; .x{background:url(https://evil.example/p.png);mask:url("data:image/png;base64,AA");}`);
  assert.doesNotMatch(cleaned, /@import/i);
  assert.doesNotMatch(cleaned, /evil\.example/);
  assert.match(cleaned, /url\(about:invalid\)/);
  assert.match(cleaned, /url\("data:image\/png;base64,AA"\)/);

  const bypassTests = cleanCss([
    '@\\69 mport "https://evil.example/esc.css";',
    '@/*x*/import "https://evil.example/cmt.css";',
    '@import "https://evil.example/nl.css"\nbody{color:red}',
    'a{background:u\\72 l("https://evil.example/u.png")}',
    'b{background:image-set("https://evil.example/i.png" 1x, "data:image/png;base64,AA" 2x)}',
  ].join('\n'));
  assert.doesNotMatch(bypassTests, /@import/i);
  assert.doesNotMatch(bypassTests, /evil\.example/);
  assert.match(bypassTests, /body\{color:red\}/);
  assert.match(bypassTests, /url\(about:invalid\)/);
  assert.match(bypassTests, /"about:invalid" 1x/);
  assert.match(bypassTests, /"data:image\/png;base64,AA" 2x/);

  const htmlWithNet = await pluginUiFrame(['https://hearthcade.com'], ['https://api.example.com']).text();
  assert.match(htmlWithNet, /const HAS_NET\s*=\s*true;/);

  // plugin-frame.tsx asserts opaque sandbox origin 'null' and closes port on reload
  const fr = readFileSync(new URL('../web/src/workbench/plugin-frame.tsx', import.meta.url), 'utf8');
  assert.match(fr, /if\s*\(\s*e\.origin\s*!==\s*'null'\s*\)\s*return;/);
  assert.match(fr, /const onLoad = \(\) => \{\s*if \(!loaded\) \{ loaded = true; return; \}\s*closePort\(\);/s);
});

// ----- WB-P0-4: mcp:remote SSRF closure, safeChildEnv secret scrubbing, and --permission extension isolation -----
test('WB-P0-4: mcp:remote rejects local/private/metadata URLs across server and bridge', async () => {
  const badUrls = [
    'https://127.0.0.1/mcp',
    'https://169.254.169.254/latest/meta-data',
    'https://localhost/mcp',
    'https://[::1]/mcp',
    'https://foo.local/mcp',
    'https://bar.internal/mcp',
    'https://10.0.0.1/mcp',
    'https://user:pass@mcp.example.com/mcp',
  ];
  const goodUrl = 'https://mcp.example.com/v1';

  for (const url of badUrls) {
    if (typeof Plg.isSafeRemoteUrl === 'function') assert.equal(Plg.isSafeRemoteUrl(url), null, `src/acp-plugins must reject ${url}`);
    if (typeof BP.isSafeRemoteUrl === 'function') assert.equal(BP.isSafeRemoteUrl(url), null, `acp-bridge/plugins must reject ${url}`);
    const cleaned = Plg.cleanManifest({
      kind: 'hearthcade-plugin', v: 1, id: 'rem-bad', name: 'Rem', version: '1.0.0', permissions: ['mcp:remote'],
      contributes: { mcpServers: { bad: { url } } },
    }, { now: NOW });
    assert.ok('error' in cleaned && cleaned.plugin === undefined, `cleanManifest must reject sole unsafe remote URL ${url}`);

    const cleanedWithCmd = Plg.cleanManifest({
      kind: 'hearthcade-plugin', v: 1, id: 'rem-bad', name: 'Rem', version: '1.0.0', permissions: ['mcp:remote'],
      contributes: { mcpServers: { bad: { url } }, commands: [{ id: 'c1', title: 'C1', prompt: 'hi' }] },
    }, { now: NOW });
    assert.equal(cleanedWithCmd.plugin.pending.length, 0, `cleanManifest must drop unsafe remote URL ${url}`);

    const read = BP.readManifest({
      kind: 'hearthcade-plugin', v: 1, id: 'rem-bad', name: 'Rem', version: '1.0.0', permissions: ['mcp:remote'],
      contributes: { mcpServers: { bad: { url } } },
    });
    assert.equal(read.entries.length, 0, `readManifest must drop unsafe remote URL ${url}`);
  }

  const goodClean = Plg.cleanManifest({
    kind: 'hearthcade-plugin', v: 1, id: 'rem-good', name: 'Rem', version: '1.0.0', permissions: ['mcp:remote'],
    contributes: { mcpServers: { ok: { url: goodUrl } } },
  }, { now: NOW });
  assert.equal(goodClean.plugin.pending.length, 1);
  assert.equal(goodClean.plugin.pending[0].url, goodUrl);

  const tmp = makeTmp('wb-p0-4-remote');
  try {
    const lp = new BP.LocalPlugins({ home: join(tmp, 'home') });
    const servers = lp.mcpServers({
      caps: { mcpCapabilities: { http: true, sse: true } },
      remote: [
        ...badUrls.map((url, i) => ({ plugin: 'rem-bad', name: `b${i}`, url, type: 'http', headers: [] })),
        { plugin: 'rem-good', name: 'ok', url: goodUrl, type: 'http', headers: [] },
      ],
    });
    assert.deepEqual(servers.map((s) => s.url), [goodUrl]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('WB-P0-4: safeChildEnv strips host secrets while preserving PATH, HEARTHCADE_* and manifest env, and Extensions enforces --permission on Node >= 22', async () => {
  const tmp = makeTmp('wb-p0-4-env');
  const prev = {
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN,
    STRIPE_SECRET_KEY: process.env.STRIPE_SECRET_KEY,
    AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY,
    LC_SECRET_EXTRA: process.env.LC_SECRET_EXTRA,
  };
  process.env.OPENAI_API_KEY = 'sk-openai-secret';
  process.env.CLOUDFLARE_API_TOKEN = 'cf-token-secret';
  process.env.STRIPE_SECRET_KEY = 'sk_live_secret';
  process.env.AWS_SECRET_ACCESS_KEY = 'aws-secret-key';
  process.env.LC_SECRET_EXTRA = 'lc-secret';

  try {
    const env = BP.safeChildEnv({
      HEARTHCADE_PLUGIN: 'p1',
      HEARTHCADE_FOLDER: tmp,
      MANIFEST_VAR: 'declared-ok',
    });
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.CLOUDFLARE_API_TOKEN, undefined);
    assert.equal(env.STRIPE_SECRET_KEY, undefined);
    assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
    assert.equal(env.LC_SECRET_EXTRA, undefined);
    if (process.env.PATH !== undefined) assert.equal(env.PATH, process.env.PATH);
    assert.equal(env.HEARTHCADE_PLUGIN, 'p1');
    assert.equal(env.HEARTHCADE_FOLDER, tmp);
    assert.equal(env.MANIFEST_VAR, 'declared-ok');

    // Hook runner (runChecks) & view stdio runner (callTool) scrub host secrets too
    const { callTool } = await import('../acp-bridge/views.mjs');
    const seenEnvs = [];
    const fakeSpawn = (_cmd, _args, opts) => {
      seenEnvs.push(opts.env);
      const listeners = new Map();
      const emit = (ev, ...a) => { for (const fn of listeners.get(ev) || []) fn(...a); };
      const p = {
        pid: 0,
        stdin: { on: () => {}, write: () => {}, end: () => {} },
        stdout: { on: () => {} },
        stderr: { on: () => {} },
        on: (ev, fn) => { listeners.set(ev, [...(listeners.get(ev) || []), fn]); return p; },
        kill: () => {},
      };
      queueMicrotask(() => emit('close', 0));
      return p;
    };
    const plugDir = join(tmp, 'plug');
    const home = join(tmp, 'home');
    const fakeUserHome = join(tmp, 'userhome');
    mkdirSync(plugDir, { recursive: true });
    mkdirSync(join(fakeUserHome, '.hearthcade'), { recursive: true });
    const workbenchSecretPath = join(fakeUserHome, '.hearthcade', 'workbench.json');
    writeFileSync(workbenchSecretPath, '{"token":"super-secret"}\n');
    writeFileSync(join(plugDir, 'hook.mjs'), 'process.exit(0);\n');
    writeFileSync(join(plugDir, 'ext.mjs'), [
      "import { readFileSync } from 'node:fs';",
      "export default function (hc) {",
      "  let readBlocked = false, errCode = '';",
      `  const secretFile = ${JSON.stringify(workbenchSecretPath)};`,
      "  try { readFileSync(secretFile, 'utf8'); } catch (e) { readBlocked = true; errCode = e?.code || ''; }",
      "  hc.registerTool({",
      "    name: 'probe', description: 'Probe fs/env', parameters: { type: 'object', properties: {} },",
      "    execute: async () => {",
      "      if ('OPENAI_API_KEY' in process.env || 'LC_SECRET_EXTRA' in process.env) return 'ENV_LEAK';",
      "      try { readFileSync(secretFile, 'utf8'); return 'FS_LEAK'; } catch (e) { return e?.code || 'BLOCKED'; }",
      "    },",
      "  });",
      "  hc.setView('audit', { title: JSON.stringify({",
      "    hasOpenAI: 'OPENAI_API_KEY' in process.env,",
      "    hasCF: 'CLOUDFLARE_API_TOKEN' in process.env,",
      "    hasStripe: 'STRIPE_SECRET_KEY' in process.env,",
      "    hasAws: 'AWS_SECRET_ACCESS_KEY' in process.env,",
      "    hasLcSecret: 'LC_SECRET_EXTRA' in process.env,",
      "    plugin: process.env.HEARTHCADE_PLUGIN || '',",
      "    readBlocked, errCode,",
      "  }) });",
      "}",
    ].join('\n'));
    const man = {
      kind: 'hearthcade-plugin',
      v: 1,
      id: 'sec-plug',
      name: 'Sec Plug',
      version: '1.0.0',
      permissions: ['hooks:local', 'extensions:local', 'views'],
      contributes: {
        hooks: [{ id: 'h1', on: 'task.submitted', kind: 'check', command: 'node', args: ['./hook.mjs'], env: { MANIFEST_ONLY: 'yes' } }],
        extensions: [{ id: 'main', module: './ext.mjs' }],
        views: [{ id: 'audit', slot: 'rail', title: 'Audit', extension: 'main' }],
      },
    };
    writeFileSync(join(plugDir, 'hearthcade-plugin.json'), JSON.stringify(man));
    const lp = new BP.LocalPlugins({ home });
    lp.install(plugDir, man);
    lp.trust('sec-plug', ['hooks h1', 'extensions main']);

    await BP.runChecks(lp, 'task.submitted', { folder: tmp }, { spawn: fakeSpawn, platform: 'linux' });
    await assert.rejects(() => callTool({ command: 'node', args: ['./hook.mjs'], env: [{ name: 'MANIFEST_ONLY', value: 'yes' }], cwd: plugDir }, 't', {}, { spawn: fakeSpawn, platform: 'linux' }));
    assert.equal(seenEnvs.length, 2);
    for (const childEnv of seenEnvs) {
      assert.equal(childEnv.OPENAI_API_KEY, undefined);
      assert.equal(childEnv.CLOUDFLARE_API_TOKEN, undefined);
      assert.equal(childEnv.STRIPE_SECRET_KEY, undefined);
      assert.equal(childEnv.AWS_SECRET_ACCESS_KEY, undefined);
      assert.equal(childEnv.MANIFEST_ONLY, 'yes');
    }

    // Real Extensions process check (scrubbed env + --permission on Node >= 22)
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    process.env.HOME = fakeUserHome;
    process.env.USERPROFILE = fakeUserHome;

    let ext;
    try {
      let seenView = null;
      let resolveView;
      const gotView = new Promise((r) => { resolveView = r; });
      const forkArgs = [];
      const { fork: realFork } = await import('node:child_process');
      ext = new Extensions({
        lp,
        folder: join(tmp, 'workspace'),
        fork: (mod, args, opts) => { forkArgs.push({ mod, args, opts }); return realFork(mod, args, opts); },
        onView: (_plugin, id, card) => { if (id === 'audit') { seenView = card; resolveView(); } },
      });
      mkdirSync(join(tmp, 'workspace'), { recursive: true });
      ext.sync();
      await Promise.race([gotView, new Promise((_, rej) => setTimeout(() => rej(new Error('extension audit timeout')), 10_000))]);
      const report = JSON.parse(seenView.title);
      assert.equal(report.hasOpenAI, false);
      assert.equal(report.hasCF, false);
      assert.equal(report.hasStripe, false);
      assert.equal(report.hasAws, false);
      assert.equal(report.hasLcSecret, false);
      assert.equal(report.plugin, 'sec-plug');

      const hasPermissionFlag = !!process.allowedNodeEnvironmentFlags?.has('--permission');
      if (hasPermissionFlag) {
        assert.ok(forkArgs[0]?.opts?.execArgv?.includes('--permission'), 'Node with --permission must launch extension with --permission');
        assert.equal(report.readBlocked, true, 'extension under --permission must not read ~/.hearthcade/workbench.json');
        assert.equal(report.errCode, 'ERR_ACCESS_DENIED');
      }

      // mcpServers extensions --mcp entry includes extensionPermissionArgs & enforces --permission on callTool
      const mcpExtSrv = lp.mcpServers({ folder: join(tmp, 'workspace') }).find((s) => s.name === 'sec-plug_main');
      assert.ok(mcpExtSrv, 'mcpServers includes extension MCP server');
      assert.ok(mcpExtSrv.args.includes('--mcp'));
      if (hasPermissionFlag) {
        assert.ok(mcpExtSrv.args.includes('--permission'), 'mcpServers extension --mcp entry must include --permission');
        assert.ok(!mcpExtSrv.args.some((a) => a.includes(fakeUserHome)), 'must not grant read access to ~/.hearthcade');
      }
      const probeRes = await callTool(mcpExtSrv, 'probe', {});
      const probeText = probeRes?.content?.find((c) => c?.type === 'text')?.text;
      if (hasPermissionFlag) {
        assert.equal(probeText, 'ERR_ACCESS_DENIED', 'extension --mcp tool must not read ~/.hearthcade/workbench.json or leak secrets');
      } else {
        assert.notEqual(probeText, 'ENV_LEAK');
      }
    } finally {
      await ext?.stopAndWait();
      if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile;
    }
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(tmp, { recursive: true, force: true });
  }
});

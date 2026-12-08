// Regression suite for Workbench Final Audit Verdict Batch 4 (P2: F-29 ~ F-36).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);
globalThis.Cloudflare ??= { compatibilityFlags: { global_fetch_strictly_public: true } };

const PC = await import('../src/acp-plugin-core.ts');
const Plg = await import('../src/acp-plugins.ts');
const Tpl = await import('../src/acp-templates.ts');
const Team = await import('../src/acp-team.ts');
const { AcpHub } = await import('../src/acp.ts');
const { isGrantRevoked } = await import('../src/grant-links.ts');
const { Hono } = await import('hono');
const { AppError } = await import('../src/env.ts');
const { upload, download } = await import('../src/routes/upload.ts');
const { sha256 } = await import('../src/util.ts');
const WebStore = await import('../web/src/workbench/store.ts');

const StoreMjs = await import('../acp-bridge/store.mjs');
const BP = await import('../acp-bridge/plugins.mjs');
const { Library } = await import('../acp-bridge/library.mjs');
const { mcpFile } = await import('../acp-bridge/mcp.mjs');
const { authFile } = await import('../acp-bridge/oauth.mjs');
const { agentsHome } = await import('../acp-bridge/registry.mjs');
const { loadSeen } = await import('../acp-bridge/available.mjs');
const { BridgeCore } = await import('../acp-bridge/core.mjs');
const { TeamAgent, TAGS, checkSubmit } = await import('../acp-bridge/team.mjs');

const NOW = 1_700_000_000_000;
const makeTmp = (name) => mkdtempSync(join(tmpdir(), `hc-p2-${name}-`));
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

function makeD1() {
  const sql = new DatabaseSync(':memory:');
  const dir = new URL('../migrations', import.meta.url);
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL('../migrations/' + f, import.meta.url), 'utf8'));
  }
  const stmt = (q, vals = []) => ({
    bind: (...a) => stmt(q, a),
    first: async () => sql.prepare(q).get(...vals) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...vals) }),
    run: async () => { const r = sql.prepare(q).run(...vals); return { meta: { changes: Number(r.changes) } }; },
  });
  return { sql, prepare: (q) => stmt(q), batch: async (list) => list.map((s) => s.run()) };
}

test('F-29: dev plugin takes priority in agentPlugins, ui_state, and setting; localPlugins keeps working', async () => {
  const installed = Plg.cleanManifest({
    kind: 'hearthcade-plugin', v: 1, id: 'foo', name: 'Foo 1', version: '1.0.0',
    permissions: ['views', 'ui'],
    contributes: {
      ui: [{ id: 'p1', file: './ui/old.html' }],
      views: [{ id: 'v1', slot: 'rail', title: 'V1', ui: 'p1' }],
      settings: [{ id: 'old_only', type: 'text', title: 'Old', default: 'a' }],
    },
  }, { now: NOW, source: 'local' }).plugin;
  const dev = {
    ...Plg.cleanManifest({
      kind: 'hearthcade-plugin', v: 1, id: 'foo', name: 'Foo 2 Dev', version: '2.0.0',
      permissions: ['views', 'ui'],
      contributes: {
        ui: [{ id: 'p2', file: './ui/new.html' }],
        views: [{ id: 'v1', slot: 'rail', title: 'V1', ui: 'p2' }],
        settings: [{ id: 'dev_only', type: 'text', title: 'Dev', default: 'b' }],
      },
    }, { now: NOW, source: 'dev' }).plugin,
    devPlace: 'L1|/proj',
  };
  const ap = PC.agentPlugins([installed, dev], [], 'L1|/proj', null);
  assert.deepEqual(ap.views, [{ plugin: 'foo', id: 'v1', tool: '', ui: 'p2' }]);

  const st = memStorage();
  const sockets = [];
  const socket = (tag) => {
    const w = {
      sent: [], closed: null, att: structuredClone(tag),
      serializeAttachment(a) { this.att = structuredClone(a); },
      deserializeAttachment() { return this.att; },
      send(d) { this.sent.push(JSON.parse(d)); },
      close(code) { this.closed ??= { code }; },
    };
    sockets.push(w);
    return w;
  };
  const hub = new AcpHub({
    storage: st,
    getWebSockets: () => sockets.filter((w) => !w.closed),
    acceptWebSocket: (w) => sockets.push(w),
    waitUntil: () => {},
  }, { DB: makeD1() });

  const bDev = socket({ kind: 'bridge', id: 'b1', uid: 'u1', link: 'L1', meta: { cwd: '/proj', agentId: 'claude-acp', host: 'h' }, at: NOW });
  const view = socket({ kind: 'view', id: 'v1', uid: 'u1', at: NOW });
  await st.put('plg-dev', { b1: [dev] });

  // setting op prefers dev setting in place even if installed v1 does not define dev_only
  await hub.webSocketMessage(view, JSON.stringify({ type: 'plugin', op: 'setting', rid: 's1', plugin: 'foo', id: 'dev_only', value: 'hello', place: 'L1|/proj' }));
  assert.equal(view.sent.find((m) => m.rid === 's1')?.ok, true);

  // ui_state works when only dev copy defines a ui page (or overrides installed copy)
  await st.put('plg-dev', { b1: [{ ...dev, id: 'bar', devPlace: 'L1|/proj' }] });
  hub.plgCache = null;
  await hub.webSocketMessage(view, JSON.stringify({ type: 'plugin', op: 'ui_state', rid: 'u1', plugin: 'bar', value: { step: 2 }, place: 'L1|/proj' }));
  assert.equal(view.sent.find((m) => m.rid === 'u1')?.ok, true);

  // localPlugins still saves persistent local 'bar' even when transient dev 'bar' is active
  await hub.webSocketMessage(bDev, JSON.stringify({
    type: 'plugins_local',
    plugins: [{ manifest: { kind: 'hearthcade-plugin', v: 1, id: 'bar', name: 'Bar Local', version: '1.0.0', permissions: [], contributes: { commands: [{ id: 'c', title: 'C', prompt: 'hi' }] } }, confirmed: [] }],
  }));
  const plgMsg = view.sent.filter((m) => m.type === 'plugins').at(-1);
  assert.ok(plgMsg.plugins.some((p) => p.id === 'bar' && p.source === 'local'));
});

test('F-30: HEARTHCADE_HOME unifies all bridge paths, start.ps1 unpacks atomically, tgz served no-cache', async () => {
  const custom = makeTmp('hchome');
  const prev = process.env.HEARTHCADE_HOME;
  const prevAgents = process.env.HEARTHCADE_AGENTS_DIR;
  try {
    process.env.HEARTHCADE_HOME = custom;
    delete process.env.HEARTHCADE_AGENTS_DIR;
    assert.equal(StoreMjs.hcHome(), custom);
    assert.equal(BP.pluginsDir(), join(custom, 'plugins'));
    assert.equal(BP.trustFile(), join(custom, 'plugins.json'));
    assert.equal(mcpFile(), join(custom, 'mcp.json'));
    assert.equal(authFile(), join(custom, 'mcp-auth.json'));
    assert.equal(agentsHome(), join(custom, 'agents'));
    assert.ok(StoreMjs.storeDir({ server: 'https://x', cwd: '/p' }).startsWith(join(custom, 'workbench')));
    mkdirSync(custom, { recursive: true });
    writeFileSync(join(custom, 'agents-seen.json'), JSON.stringify({ 'claude-acp': 42 }));
    assert.deepEqual(loadSeen(), { 'claude-acp': 42 });
    const lp = new BP.LocalPlugins({});
    const lib = new Library({ lp, send: () => {} });
    assert.equal(lib.inbox, join(custom, 'plugin-inbox'));
    lib.close();

    const bin = readFileSync(new URL('../acp-bridge/bin/hearthcade-acp.mjs', import.meta.url), 'utf8');
    assert.match(bin, /CRED_FILE\s*=\s*join\(hcHome\(\),\s*'workbench\.json'\)/);
  } finally {
    if (prev === undefined) delete process.env.HEARTHCADE_HOME; else process.env.HEARTHCADE_HOME = prev;
    if (prevAgents === undefined) delete process.env.HEARTHCADE_AGENTS_DIR; else process.env.HEARTHCADE_AGENTS_DIR = prevAgents;
    rmSync(custom, { recursive: true, force: true });
  }

  const ps1 = readFileSync(new URL('../acp-bridge/install/start.ps1', import.meta.url), 'utf8');
  assert.match(ps1, /\$part\s*=\s*"\$b\.part\.\$PID"/);
  assert.match(ps1, /Move-Item -LiteralPath \$part -Destination \$b -Force/);
  assert.match(ps1, /finally\s*\{[\s\S]*Remove-Item -LiteralPath \$tgz/);
  const idx = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  assert.match(idx, /app\.get\('\/acp\/:file\{hearthcade-acp-\[0-9\.\]\+\\\\\.tgz\}'[\s\S]{1,400}'cache-control': 'no-cache'/);
});

test('F-31: frontend timers, reqRef, BOOT hc-ready retry, useLayoutEffect/clearFrameSource, and wantReady guards', async () => {
  const pluginsTsx = readFileSync(new URL('../web/src/workbench/plugins.tsx', import.meta.url), 'utf8');
  assert.match(pluginsTsx, /const reqRef = useRef\(0\)/);
  assert.match(pluginsTsx, /if \(reqRef\.current === req\) setState/);
  assert.match(pluginsTsx, /addEventListener\('pointercancel', up\)/);
  assert.match(pluginsTsx, /const dragCleanup = useRef<\(\(\) => void\) \| null>\(null\)/);
  assert.match(pluginsTsx, /removeEventListener\('resize', onResize\)/);
  assert.match(pluginsTsx, /<PluginFrame key=\{`\$\{b\}\|\$\{v\.key\}`\}/);

  const pluginUiTs = readFileSync(new URL('../src/plugin-ui.ts', import.meta.url), 'utf8');
  assert.match(pluginUiTs, /clearInterval\(retry\)/);
  assert.match(pluginUiTs, /retry = setInterval\(/);

  const frameTsx = readFileSync(new URL('../web/src/workbench/plugin-frame.tsx', import.meta.url), 'utf8');
  assert.match(frameTsx, /export function clearFrameSource/);
  assert.match(frameTsx, /useLayoutEffect\(\(\) => \{/);
  assert.match(frameTsx, /const p = port; port = null; p\?\.close\(\);/);

  const wbTsx = readFileSync(new URL('../web/src/pages/Workbench.tsx', import.meta.url), 'utf8');
  assert.match(wbTsx, /clearFrameSource\(b\.info\.id\)/);
  assert.match(wbTsx, /removeEventListener\('resize', onResize\)/);
  assert.match(wbTsx, /<PluginFrame key=\{`\$\{b\.info\.id\}\|\$\{pv\.key\}`\}/);

  const storeTs = readFileSync(new URL('../web/src/workbench/store.ts', import.meta.url), 'utf8');
  assert.match(storeTs, /function settlePending/);
  assert.match(storeTs, /let [^;]*connGen = 0/);
  assert.match(storeTs, /if \(!ws && conn !== 'unavailable'\)/);
  assert.match(storeTs, /b\.askedId = helloId/);
  assert.match(storeTs, /clearTimeout\(b\.restoringTimer\)/);
  assert.equal((storeTs.match(/setTimeout\(\(\) => \{ if \(pending\.delete\(/g) || []).length, 0, 'all request timeouts cleared via settlePending');

  const mcpTsx = readFileSync(new URL('../web/src/workbench/mcp.tsx', import.meta.url), 'utf8');
  assert.match(mcpTsx, /wantReady/);
  assert.match(mcpTsx, /timedOut/);

  // Verify BridgeCore includes helloId in reply to hello
  const sent = [];
  const core = new BridgeCore({ agent: { id: 'a', name: 'A', command: 'x' }, cwd: '/tmp', send: (m) => sent.push(m) });
  core.onView({ type: 'hello', from: 'v1', helloId: 'h42' });
  const stMsg = sent.find((x) => x.type === 'state');
  assert.equal(stMsg?.helloId, 'h42');
});

test('F-32: unframe strips all TAGS, cleanTemplate/placeRuns normalize aliases, storeDir matches folderKey', () => {
  for (const tag of ['workbench_team', 'creator_note', 'member_report', 'team_news', 'consult_report', 'clarification_request', 'answer', 'recruit_report', 'plugin_guidance', 'plugin_check', 'plugin_report', 'plugin_context', 'handoff']) {
    const out = WebStore.unframe(`<${tag} id="1">secret ${tag}</${tag}>\nhello world`);
    assert.equal(out, 'hello world', tag);
  }
  assert.equal(WebStore.unframe('<task id="tk1">do work</task>'), 'do work');
  assert.equal(WebStore.unframe('<consult id="c1">advise</consult>'), 'advise');
  const att = '<attached_file name="a.txt">\nhi\n</attached_file>\nquestion';
  assert.equal(WebStore.unframe(att), att, 'attached_file preserved for DocChip rendering');
  assert.ok(TAGS.length >= 16);

  const tpl = Tpl.cleanTemplate({
    name: 'Aliases',
    lead: 'claude',
    members: [
      { key: 'claude', name: 'Lead', role: 'lead' },
      { key: 'codex#2', name: 'Coder', role: 'code' },
    ],
  }, { id: 'tp1', now: NOW });
  assert.equal(tpl.lead, 'claude-acp');
  assert.deepEqual(tpl.members.map((m) => m.key), ['claude-acp', 'codex-acp#2']);
  const placed = Tpl.placeRuns(tpl.members, [{ key: 'claude-acp', agent: 'Claude' }, { key: 'codex-acp', agent: 'Codex' }]);
  assert.deepEqual([...placed.entries()], [['claude-acp', 'claude-acp'], ['codex-acp#2', 'codex-acp']]);

  const home = makeTmp('storedir');
  try {
    for (const cwd of ['C:\\', 'c:/', 'C:////', 'F:\\Games\\\\Star']) {
      const wantKey = StoreMjs.normalizeStorePath(cwd, 'win32');
      assert.equal(wantKey, Team.folderKey(cwd, 'win32'));
      const d1 = StoreMjs.storeDir({ server: 'https://hc', cwd, platform: 'win32', home });
      const d2 = StoreMjs.storeDir({ server: 'https://hc', cwd: Team.folderKey(cwd, 'win32'), platform: 'win32', home });
      assert.equal(d1, d2);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('F-33: intervened caps per-member and total entries and preserves real decisions', () => {
  const { team, l } = {
    team: Team.newTeam(),
    l: [
      { key: 'claude-acp', agentId: 'claude-acp', agent: 'Claude', bridge: 'b1', team: true, status: 'ready' },
      { key: 'codex-acp', agentId: 'codex-acp', agent: 'Codex', bridge: 'b2', team: true, status: 'ready' },
      { key: 'gemini', agentId: 'gemini', agent: 'Gemini', bridge: 'b3', team: true, status: 'ready' },
    ],
  };
  Team.join(team, l, NOW);
  Team.setLead(team, l, 'claude-acp', NOW);
  for (let i = 0; i < 20; i++) Team.board(team, 'claude-acp', { decision: `real-${i}` }, NOW + i);
  for (let i = 0; i < 30; i++) Team.intervened(team, l, 'codex-acp', `did ${i}`, ['a.js'], NOW + 100 + i, `fix a.js ${i}`);
  for (let i = 0; i < 20; i++) Team.intervened(team, l, 'gemini', `gem ${i}`, ['b.js'], NOW + 200 + i, `fix b.js ${i}`);

  const realKept = team.board.decisions.filter((d) => d.kind === 'decision').map((d) => d.text);
  assert.equal(realKept.length, 20, 'all 20 real decisions survive');
  const ivs = team.board.decisions.filter((d) => d.kind === 'intervention');
  assert.ok(ivs.length <= Team.MAX_INTERVENTIONS);
  assert.ok(ivs.filter((d) => d.by === 'codex-acp').length <= Team.MAX_INTERVENTIONS_PER_MEMBER);
  assert.ok(ivs.some((d) => d.text.includes('[creator asked: fix a.js')));
});

test('F-34: sanitization boundaries for required_criteria, cleanLimits, cleanCard, cleanColors, cleanSetting, readManifest, plugin_propose', () => {
  // required_criteria prioritized and 300 chars kept
  const { team } = { team: Team.newTeam() };
  const l = [
    { key: 'claude-acp', agentId: 'claude-acp', agent: 'Claude', bridge: 'b1', team: true, status: 'ready' },
    { key: 'codex-acp', agentId: 'codex-acp', agent: 'Codex', bridge: 'b2', team: true, status: 'ready' },
  ];
  Team.join(team, l, NOW);
  Team.setLead(team, l, 'claude-acp', NOW);
  const longReq = 'R'.repeat(280);
  const res = Team.dispatch(team, l, 'claude-acp', {
    to: 'codex-acp',
    task: 'Build it',
    acceptance_criteria: Array.from({ length: 12 }, (_, i) => `opt-${i}`),
    required_criteria: [longReq],
  }, NOW);
  assert.ok(!('error' in res));
  assert.equal(res.task.acceptanceCriteria[0], longReq);
  const cleanedCrit = Team.cleanCriteria([{ criterion: longReq, met: true, note: 'ok' }]);
  assert.equal(cleanedCrit[0].criterion.length, 280);
  const sub = checkSubmit({ status: 'done', summary: 'done', files: [], criteria_check: [{ criterion: longReq, met: true, note: 'ok' }] });
  assert.equal(sub.criteria[0].criterion.length, 280);

  // cleanLimits ignores null / empty string / boolean
  assert.deepEqual(Team.cleanLimits({ timeoutMin: null, maxRework: '', maxConsults: false, maxRounds: '10' }), { ...Team.DEFAULT_LIMITS, maxRounds: 10 });

  // cleanCard ignores null / empty string / boolean progress
  assert.equal(PC.cleanCard({ title: 'S', progress: null }).progress, null);
  assert.equal(PC.cleanCard({ title: 'S', progress: '' }).progress, null);
  assert.equal(PC.cleanCard({ title: 'S', progress: false }).progress, null);
  assert.equal(PC.cleanCard({ title: 'S', progress: '0.5' }).progress, 0.5);

  // cleanColors drops unreadable background tokens
  assert.equal(PC.cleanColors({ surface: '#111111' }), null);
  assert.equal(PC.cleanColors({ nightSurface: '#ffffff' }), null);
  assert.equal(PC.cleanColors({ surface: '#111111', text: '#ffffff', nightSurface: '#ffffff', nightText: '#000000' }).surface, '#111111');

  // cleanManifest setting fallback when max < 0
  const m = Plg.cleanManifest({
    kind: 'hearthcade-plugin', v: 1, id: 'neg-max', name: 'Neg', version: '1.0.0', permissions: [],
    contributes: { settings: [{ id: 'n', type: 'number', title: 'N', max: -5 }] },
  });
  assert.ok(!('error' in m));
  assert.equal(m.plugin.contributes.settings[0].default, -5);

  // Bridge readManifest validates url before mcp:remote and deduplicates duplicate eids
  const badUrlNoPerm = BP.readManifest({
    kind: 'hearthcade-plugin', v: 1, id: 'mcp-test', name: 'MCP', version: '1.0.0', permissions: [],
    contributes: { mcpServers: [{ id: 's1', url: 'http://insecure.example/mcp' }] },
  }, makeTmp('empty-unused'));
  assert.ok(!badUrlNoPerm.error && badUrlNoPerm.problems.some((x) => /neither a command nor an https/.test(x)));

  const dupManifest = BP.readManifest({
    kind: 'hearthcade-plugin', v: 1, id: 'dup-test', name: 'Dup', version: '1.0.0', permissions: ['mcp:remote'],
    contributes: { mcpServers: [{ id: 's1', url: 'https://a.example/mcp' }, { id: 's1', url: 'https://b.example/mcp' }] },
  }, makeTmp('empty-unused2'));
  assert.equal(dupManifest.entries.length, 1);
  assert.ok(dupManifest.problems.some((x) => /Duplicate mcpServers "s1"/.test(x)));

  // plugin_propose refuses d.localError drafts
  const teamJs = readFileSync(new URL('../acp-bridge/team.mjs', import.meta.url), 'utf8');
  assert.match(teamJs, /if \(d\.localError\) throw new Error\(`Not valid: \$\{d\.localError\}`\)/);
});

test('F-35: panel feature copy in FEATURE_TEXT and PLUGIN_GUIDE; Go there exits CenterPage and opens env', () => {
  const pluginsTsx = readFileSync(new URL('../web/src/workbench/plugins.tsx', import.meta.url), 'utf8');
  const ftBlock = pluginsTsx.match(/export const FEATURE_TEXT = \(\):[\s\S]*?\n\}\);/)?.[0] || '';
  for (const f of PC.FEATURES) {
    assert.ok(new RegExp(`\\b${f}:\\s*\\[`).test(ftBlock), `FEATURE_TEXT missing ${f}`);
    assert.ok(BP.PLUGIN_GUIDE.includes(`"${f}"`), `PLUGIN_GUIDE missing "${f}"`);
  }
  assert.match(pluginsTsx, /go !== 'env' \|\| panelOn/);
  const wbTsx = readFileSync(new URL('../web/src/pages/Workbench.tsx', import.meta.url), 'utf8');
  assert.match(wbTsx, /else if \(to === 'slash'\) \{ setPage\(null\); setDrawer\(false\); \}/);
  assert.match(wbTsx, /else if \(to === 'env'\) \{[\s\S]*?setPage\(null\);/);
  assert.match(wbTsx, /setFolds\('env', false\);/);
});

test('F-36: isGrantRevoked & upload/download endpoints block presigned links of revoked/stopped grants', async () => {
  const db = makeD1();
  const env = { DB: db };
  db.sql.prepare("INSERT INTO users (id, email, name, pw_hash, status, creator, created_at) VALUES ('u1', 'u@x.com', 'U1', 'pw', 'active', 1, 0)").run();
  db.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, description, status, created_at, updated_at) VALUES ('p1', 'u1', 'p1', 'P1', '', 'draft', 0, 0)").run();
  db.sql.prepare("INSERT INTO acp_links (id, user_id, secret_hash, host, created_at, expires_at) VALUES ('L1', 'u1', 'h', 'pc', 0, 9999999999999)").run();
  db.sql.prepare("INSERT INTO acp_links (id, user_id, secret_hash, host, created_at, expires_at, revoked_at) VALUES ('L2', 'u1', 'h2', 'pc2', 0, 9999999999999, 100)").run();
  db.sql.prepare("INSERT INTO acp_bridges (id, user_id, link_id, grant_id, created_at, stopped_at) VALUES ('b-ok', 'u1', 'L1', 'g-ok', 0, NULL)").run();
  db.sql.prepare("INSERT INTO acp_bridges (id, user_id, link_id, grant_id, created_at, stopped_at) VALUES ('b-stop', 'u1', 'L1', 'g-stop', 0, 100)").run();
  db.sql.prepare("INSERT INTO acp_bridges (id, user_id, link_id, grant_id, created_at, stopped_at) VALUES ('b-unlinked', 'u1', 'L2', 'g-unlink', 0, NULL)").run();
  db.sql.prepare("INSERT INTO acp_grant_issues (id, user_id, bridge_id, state, grant_id, next_at, created_at) VALUES ('gi1', 'u1', 'b-ok', 'revoking', 'g-iss', 0, 0)").run();

  assert.equal(await isGrantRevoked(env, 'g-ok'), false);
  assert.equal(await isGrantRevoked(env, 'g-stop'), true);
  assert.equal(await isGrantRevoked(env, 'g-unlink'), true);
  assert.equal(await isGrantRevoked(env, 'g-iss'), true);

  // Presigned upload & download rows left over due to KV eventual consistency are rejected & deleted
  const upTok = 'up-secret-tok';
  const dlTok = 'dl-secret-tok';
  db.sql.prepare('INSERT INTO uploads (token_hash, project_id, user_id, expires_at, grant_id) VALUES (?, ?, ?, ?, ?)').run(await sha256(upTok), 'p1', 'u1', Date.now() + 60_000, 'g-stop');
  db.sql.prepare('INSERT INTO downloads (token_hash, project_id, user_id, expires_at, grant_id) VALUES (?, ?, ?, ?, ?)').run(await sha256(dlTok), 'p1', 'u1', Date.now() + 60_000, 'g-stop');

  const app = new Hono();
  app.onError((e, c) => (e instanceof AppError ? c.json({ error: e.message, code: e.code }, e.status) : c.text(String(e), 500)));
  app.route('/api/upload', upload);
  app.route('/api/download', download);

  const upRes = await app.fetch(new Request(`https://hearthcade.com/api/upload/${upTok}/plan`, { method: 'POST', body: '{}' }), env);
  assert.equal(upRes.status, 401);
  assert.equal(db.sql.prepare("SELECT COUNT(*) n FROM uploads WHERE grant_id = 'g-stop'").get().n, 0);

  const dlRes = await app.fetch(new Request(`https://hearthcade.com/api/download/${dlTok}`, { method: 'GET' }), env);
  assert.equal(dlRes.status, 401);
  assert.equal(db.sql.prepare("SELECT COUNT(*) n FROM downloads WHERE grant_id = 'g-stop'").get().n, 0);
});

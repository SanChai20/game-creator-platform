// Regression & acceptance tests for AcpHub DO SQLite storage (src/acp-store.ts):
// 1. One-shot lazy KV -> SQLite migration (settings, switches, plugins, pending_uploads, ui_state, deletion of legacy KV)
// 2. >128 KiB plugin manifests stored & retrieved intact from SQLite `acp_plugins`
// 3. `pending_uploads` persistence across DO restart / reload + TTL expiry queries
// 4. `(plugin_id, place)` `ui_state` scope isolation (direct AcpStore + AcpHub WS op + uiStateScopeKey)
// 5. `MAX_SWITCHES = 400` pruning preserving installed/recent/active keys
// 6. Transparent KV-only fallback when `storage.sql` is absent
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);

globalThis.Cloudflare ??= { compatibilityFlags: { global_fetch_strictly_public: true } };

const { createAcpStore, SQLITE_MIGRATED_KEY, PENDING_UPLOAD_TTL_MS } = await import('../src/acp-store.ts');
const P = await import('../src/acp-plugins.ts');
const { AcpHub } = await import('../src/acp.ts');
const { normalizeUiPlace, uiStateScopeKey, UI_STATE_PLACES } = await import('../src/plugin-ui.ts');

/** Creates a DO storage mock backed by node:sqlite `DatabaseSync` + in-memory KV map. */
function makeSqliteStorage(seedKv = {}, db = new DatabaseSync(':memory:')) {
  const kv = new Map(Object.entries(seedKv).map(([k, v]) => [k, structuredClone(v)]));
  const sql = {
    exec(query, ...bindings) {
      const trimmed = String(query).trim();
      if (bindings.length === 0 && trimmed.split(';').filter((s) => s.trim()).length > 1) {
        db.exec(trimmed);
        const rows = [];
        return { toArray: () => rows, [Symbol.iterator]: () => rows.values() };
      }
      const stmt = db.prepare(trimmed);
      if (/^\s*(?:SELECT|PRAGMA|WITH)\b/i.test(trimmed)) {
        const rows = stmt.all(...bindings);
        return { toArray: () => rows, [Symbol.iterator]: () => rows.values() };
      }
      stmt.run(...bindings);
      const rows = [];
      return { toArray: () => rows, [Symbol.iterator]: () => rows.values() };
    },
  };
  return {
    db,
    kvMap: kv,
    storage: {
      sql,
      async get(k) { return kv.has(k) ? structuredClone(kv.get(k)) : undefined; },
      async put(k, v) { kv.set(k, structuredClone(v)); },
      async delete(k) { return kv.delete(k); },
      async list(opts) {
        const out = new Map();
        for (const [k, v] of kv) {
          if (!opts?.prefix || k.startsWith(opts.prefix)) out.set(k, structuredClone(v));
        }
        return out;
      },
      // as on a SQLite-backed Durable Object: the whole database goes, tables included
      async deleteAll() {
        kv.clear();
        for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()) db.exec(`DROP TABLE IF EXISTS "${name}"`);
      },
      transactionSync(fn) {
        db.exec('BEGIN IMMEDIATE');
        try {
          const res = fn();
          db.exec('COMMIT');
          return res;
        } catch (e) {
          try { db.exec('ROLLBACK'); } catch { /* ignore */ }
          throw e;
        }
      },
    },
  };
}

function makeKvOnlyStorage(seedKv = {}) {
  const kv = new Map(Object.entries(seedKv).map(([k, v]) => [k, structuredClone(v)]));
  return {
    kvMap: kv,
    storage: {
      async get(k) { return kv.has(k) ? structuredClone(kv.get(k)) : undefined; },
      async put(k, v) { kv.set(k, structuredClone(v)); },
      async delete(k) { return kv.delete(k); },
      async list(opts) {
        const out = new Map();
        for (const [k, v] of kv) {
          if (!opts?.prefix || k.startsWith(opts.prefix)) out.set(k, structuredClone(v));
        }
        return out;
      },
      async deleteAll() { kv.clear(); },
    },
  };
}

test('AcpStore SQLite: lazy one-shot KV -> SQLite migration preserves all state and deletes legacy KV keys', async () => {
  const pluginA = P.cleanManifest({
    kind: 'hearthcade-plugin', v: 1, id: 'alpha-tools', name: 'Alpha', version: '1.0.0',
    permissions: ['ui', 'views'],
    contributes: {
      ui: [{ id: 'board', file: './ui/board.html' }],
      views: [{ id: 'board', slot: 'page', ui: 'board' }],
      settings: [{ id: 'grid', type: 'number', title: 'Grid', default: 16 }],
    },
  }, { now: 1000 }).plugin;

  const { db, kvMap, storage } = makeSqliteStorage({
    uid: 'user-42',
    teams: ['L|/game-a'],
    'team:L|/game-a': { v: 2, lead: 'claude-acp', order: ['claude-acp'], members: {} },
    tpls: ['tp1'],
    'tpl:tp1': { id: 'tp1', name: 'Duo', lead: 'claude-acp', members: [] },
    plgs: ['alpha-tools'],
    'plg:alpha-tools': pluginA,
    'plg-on': [{ plugin: 'alpha-tools', entry: null, place: null, on: false }],
    'plg-settings': { 'alpha-tools': { grid: 64 } },
    'plg-prefs': { theme: 'hearthcade-themes dusk' },
    'plg-ui-state:alpha-tools': { opened: 7 },
    'plg-ui-state:alpha-tools:modal': { tab: 'preview' },
    'plg-bundles': { 'alpha-tools': { plugin: 'alpha-tools', version: '1.0.0', hash: 'a'.repeat(64), size: 120, chunks: 1, from: 'mac', at: 1000 } },
    'plg-confirm': [{ plugin: 'alpha-tools', link: 'L', hash: 'a'.repeat(64), entries: ['ui board'], by: 'claude', at: 1000 }],
    'unrelated-key': 'keep-me',
  });

  const store = createAcpStore(storage);
  assert.equal(store.isSqlite, true);
  assert.equal(await store.getMeta('uid'), 'user-42');
  assert.deepEqual(await store.kv.get('teams'), ['L|/game-a']);
  assert.equal((await store.kv.get('team:L|/game-a')).lead, 'claude-acp');
  assert.deepEqual(await store.kv.get('tpls'), ['tp1']);
  assert.deepEqual(await store.pluginKv.get('plgs'), ['alpha-tools']);
  assert.equal((await store.pluginKv.get('plg:alpha-tools')).id, 'alpha-tools');
  assert.deepEqual(await store.getPluginSettings('alpha-tools'), { grid: 64 });
  assert.deepEqual(await store.getUiState('alpha-tools', 'panel'), { opened: 7 });
  assert.deepEqual(await store.getUiState('alpha-tools', 'modal'), { tab: 'preview' });
  assert.equal((await store.kv.get('plg-prefs')).theme, 'hearthcade-themes dusk');

  // Legacy migrated KV keys are deleted; unrelated KV key remains; migration flag is set
  assert.equal(kvMap.has('uid'), false);
  assert.equal(kvMap.has('plg:alpha-tools'), false);
  assert.equal(kvMap.has('plg-settings'), false);
  assert.equal(kvMap.has('plg-ui-state:alpha-tools'), false);
  assert.equal(kvMap.get('unrelated-key'), 'keep-me');
  assert.equal(db.prepare('SELECT value FROM kv_meta WHERE key = ?').get(SQLITE_MIGRATED_KEY).value, '1');
  assert.equal(db.prepare('SELECT enabled FROM acp_plugins WHERE id = ?').get('alpha-tools').enabled, 0);

  // One-shot guard: putting a legacy key after migration does not re-trigger migration on a new store instance
  await storage.put('uid', 'should-not-overwrite');
  const reloaded = createAcpStore(storage);
  assert.equal(await reloaded.getMeta('uid'), 'user-42');
});

test('AcpStore SQLite: >128 KiB plugin manifests stored & retrieved intact in acp_plugins (no 128 KiB KV cap)', async () => {
  const { db, kvMap, storage } = makeSqliteStorage();
  const store = createAcpStore(storage);

  // Build a valid plugin with > 150 KiB manifest JSON (e.g., 30 max-size commands & briefing & descriptions)
  const bigPrompt = 'x'.repeat(3900);
  const commands = Array.from({ length: 30 }, (_, i) => ({
    id: `cmd-${i}`,
    title: { en: `Cmd ${i}`, zh: `命令 ${i}`, 'zh-TW': `命令 ${i}`, ja: `コマンド ${i}`, ko: `명령 ${i}`, es: `Comando ${i}` },
    description: { en: 'd'.repeat(150), zh: '描'.repeat(70) },
    prompt: `${i}:${bigPrompt}`,
  }));
  const roles = Array.from({ length: 20 }, (_, i) => ({
    id: `role-${i}`,
    name: { en: `Role ${i}` },
    role: { en: 'r'.repeat(750), zh: '角'.repeat(350) },
  }));
  const r = P.cleanManifest({
    kind: 'hearthcade-plugin', v: 1, id: 'mega-studio', name: 'Mega Studio', version: '2.0.0',
    permissions: ['briefing'],
    contributes: { commands, roles, briefing: { text: { en: 'b'.repeat(1900), zh: '简'.repeat(900) }, to: 'all' } },
  }, { now: 2000 });
  assert.ok(!('error' in r), r.error);
  const bytes = Buffer.byteLength(JSON.stringify(r.plugin), 'utf8');
  assert.ok(bytes > 128 * 1024, `expected manifest > 128 KiB, got ${bytes} bytes`);

  const ps = new P.PluginStore(store.pluginKv);
  const saved = await ps.save(r.plugin);
  assert.ok(!('error' in saved));

  const row = db.prepare('SELECT size_bytes, trust, enabled FROM acp_plugins WHERE id = ?').get('mega-studio');
  assert.ok(row.size_bytes > 128 * 1024);
  assert.equal(row.trust, 'web');
  assert.equal(row.enabled, 1);
  assert.equal(kvMap.has('plg:mega-studio'), false, 'stored in acp_plugins, not KV');

  // Toggle enabled via switches syncs acp_plugins.enabled
  await ps.setSwitch({ plugin: 'mega-studio', entry: null, place: null, on: false });
  assert.equal(db.prepare('SELECT enabled FROM acp_plugins WHERE id = ?').get('mega-studio').enabled, 0);

  // Re-open store against the same SQLite DB and retrieve full >128 KiB manifest
  const store2 = createAcpStore(makeSqliteStorage({}, db).storage);
  const loaded = await new P.PluginStore(store2.pluginKv).get('mega-studio');
  assert.equal(loaded.contributes.commands.length, 30);
  assert.equal(loaded.contributes.commands[29].prompt, `29:${bigPrompt}`);
});

test('AcpStore SQLite: pending_uploads survive DO restart and respect expiry queries', async () => {
  const { db, storage } = makeSqliteStorage();
  const store1 = createAcpStore(storage);
  const now = 1_700_000_000_000;
  await store1.upsertPendingUpload({
    upload_id: 'b1:' + 'a'.repeat(64),
    session_id: 'b1',
    project_id: 'sprite-kit',
    path: 'sprite-kit@1.0.0',
    total_bytes: 2048,
    received_bytes: 1024,
    chunks_json: JSON.stringify({ plugin: 'sprite-kit', version: '1.0.0', chunks: 2, from: 'mac', hash: 'a'.repeat(64), got: [0] }),
    created_at: now,
    expires_at: now + PENDING_UPLOAD_TTL_MS,
  });

  // Simulate DO hibernation/restart with a fresh store instance over the same DatabaseSync
  const store2 = createAcpStore(makeSqliteStorage({}, db).storage);
  const got = await store2.getPendingUpload('b1:' + 'a'.repeat(64));
  assert.equal(got.received_bytes, 1024);
  assert.deepEqual(JSON.parse(got.chunks_json).got, [0]);
  assert.equal((await store2.listBridgePendingUploads('b1')).length, 1);
  assert.equal((await store2.listExpiredPendingUploads(now + 1000)).length, 0);
  assert.equal((await store2.listExpiredPendingUploads(now + PENDING_UPLOAD_TTL_MS)).length, 1);
  assert.equal(await store2.deletePendingUpload('b1:' + 'a'.repeat(64)), true);
  assert.equal(await store2.getPendingUpload('b1:' + 'a'.repeat(64)), null);
});

test('AcpStore & AcpHub SQLite: (plugin_id, place) ui_state isolation across panel, modal, drawer, tab, and declared view ids', async () => {
  assert.deepEqual([...UI_STATE_PLACES], ['panel', 'modal', 'drawer', 'tab']);
  assert.equal(uiStateScopeKey('my-ui', 'modal'), 'plg-ui-state:my-ui:modal');
  assert.equal(normalizeUiPlace('side', ['custom-view']), 'drawer');
  assert.equal(normalizeUiPlace('page', ['custom-view']), 'tab');
  assert.equal(normalizeUiPlace('custom-view', ['custom-view']), 'custom-view');
  assert.equal(normalizeUiPlace('evil-unknown', ['custom-view']), null);

  const { db, storage } = makeSqliteStorage();
  const sockets = [];
  const ctx = {
    storage,
    getWebSockets: () => sockets.filter((w) => !w.closed),
    acceptWebSocket: (w) => sockets.push(w),
    waitUntil: () => {},
  };
  const h = new AcpHub(ctx, { DB: { prepare: () => ({ bind: () => ({ first: async () => null, all: async () => ({ results: [] }), run: async () => ({ meta: { changes: 0 } }) }) }) } });
  const sock = (tag) => {
    const w = {
      sent: [], closed: null, att: structuredClone(tag), readyState: 1,
      serializeAttachment(a) { this.att = structuredClone(a); },
      deserializeAttachment() { return this.att; },
      send(d) { this.sent.push(JSON.parse(d)); },
      close(code) { this.closed ??= { code }; this.readyState = 3; },
    };
    sockets.push(w);
    return w;
  };
  const view = sock({ kind: 'view', id: 'v1', uid: 'u1', at: Date.now() });
  const ask = async (m) => { view.sent.length = 0; await h.webSocketMessage(view, JSON.stringify(m)); return view.sent.find((x) => x.type === 'plugin_reply'); };

  const installRes = await ask({
    type: 'plugin', op: 'install', rid: 'i1',
    manifest: {
      kind: 'hearthcade-plugin', v: 1, id: 'multi-pane', name: 'Multi Pane', version: '1.0.0',
      permissions: ['ui', 'views'],
      contributes: {
        ui: [{ id: 'p', file: './ui/p.html' }],
        views: [{ id: 'custom-board', slot: 'page', ui: 'p' }],
      },
    },
  });
  assert.equal(installRes.ok, true);

  assert.equal((await ask({ type: 'plugin', op: 'ui_state', rid: 's1', plugin: 'multi-pane', uiPlace: 'panel', value: { zoom: 1 } })).ok, true);
  assert.equal((await ask({ type: 'plugin', op: 'ui_state', rid: 's2', plugin: 'multi-pane', uiPlace: 'modal', value: { zoom: 2 } })).ok, true);
  assert.equal((await ask({ type: 'plugin', op: 'ui_state', rid: 's3', plugin: 'multi-pane', uiPlace: 'drawer', value: { zoom: 3 } })).ok, true);
  assert.equal((await ask({ type: 'plugin', op: 'ui_state', rid: 's4', plugin: 'multi-pane', uiPlace: 'custom-board', value: { zoom: 4 } })).ok, true);
  assert.equal((await ask({ type: 'plugin', op: 'ui_state', rid: 'bad', plugin: 'multi-pane', uiPlace: 'not-a-place', value: { zoom: 5 } })).ok, false);

  assert.deepEqual((await ask({ type: 'plugin', op: 'ui_state', rid: 'g1', plugin: 'multi-pane', uiPlace: 'panel' })).value, { zoom: 1 });
  assert.deepEqual((await ask({ type: 'plugin', op: 'ui_state', rid: 'g2', plugin: 'multi-pane', uiPlace: 'modal' })).value, { zoom: 2 });
  assert.deepEqual((await ask({ type: 'plugin', op: 'ui_state', rid: 'g3', plugin: 'multi-pane', uiPlace: 'drawer' })).value, { zoom: 3 });
  assert.deepEqual((await ask({ type: 'plugin', op: 'ui_state', rid: 'g4', plugin: 'multi-pane', uiPlace: 'custom-board' })).value, { zoom: 4 });

  // Verify SQLite rows are scoped separately by (plugin_id, scope_key)
  const rows = db.prepare("SELECT scope_key, data_json FROM acp_plugin_settings WHERE plugin_id = 'multi-pane' ORDER BY scope_key").all();
  assert.deepEqual(rows.map((r) => [r.scope_key, JSON.parse(r.data_json).zoom]), [
    ['ui_state:custom-board', 4],
    ['ui_state:drawer', 3],
    ['ui_state:modal', 2],
    ['ui_state:panel', 1],
  ]);

  // Deleting one place leaves others intact; uninstalling removes all
  await ask({ type: 'plugin', op: 'ui_state', rid: 'del', plugin: 'multi-pane', uiPlace: 'modal', value: null });
  assert.equal((await ask({ type: 'plugin', op: 'ui_state', rid: 'g2b', plugin: 'multi-pane', uiPlace: 'modal' })).value, null);
  assert.deepEqual((await ask({ type: 'plugin', op: 'ui_state', rid: 'g1b', plugin: 'multi-pane', uiPlace: 'panel' })).value, { zoom: 1 });
});

test('PluginStore: MAX_SWITCHES = 400 prunes stale switches for uninstalled plugins, removed entries, and inactive places while preserving active ones', async () => {
  const { storage } = makeSqliteStorage();
  const store = createAcpStore(storage);
  const ps = new P.PluginStore(store.pluginKv);

  const pActive = P.cleanManifest({
    kind: 'hearthcade-plugin', v: 1, id: 'keep-me', name: 'Keep', version: '1.0.0',
    contributes: { commands: [{ id: 'run', prompt: 'run' }, { id: 'lint', prompt: 'lint' }] },
  }, { now: 1 }).plugin;
  await ps.save(pActive);

  // Seed 400 switches: 398 stale switches + 2 active switches
  const stale = Array.from({ length: 398 }, (_, i) => ({
    plugin: 'keep-me',
    entry: 'commands run',
    place: `L|/dead-folder-${i}`,
    on: false,
  }));
  // Also include an entry from an uninstalled plugin & a removed entry
  stale[0] = { plugin: 'ghost-plugin', entry: null, place: 'L|/active-folder', on: false };
  stale[1] = { plugin: 'keep-me', entry: 'commands removed-cmd', place: 'L|/active-folder', on: false };
  const activeSwitches = [
    { plugin: 'keep-me', entry: 'commands run', place: 'L|/active-folder', on: false },
    { plugin: 'keep-me', entry: null, place: null, on: false },
  ];
  await store.pluginKv.put('plg-on', [...stale, ...activeSwitches]);

  // Adding a 401st switch triggers pruning against activePlaces = {'L|/active-folder'}
  const ok = await ps.setSwitch(
    { plugin: 'keep-me', entry: 'commands lint', place: 'L|/active-folder', on: false },
    new Set(['L|/active-folder']),
  );
  assert.equal(ok, true);
  const { switches } = await ps.all();
  assert.ok(switches.length <= P.MAX_SWITCHES);
  assert.equal(switches.length, 3, 'all 398 stale switches pruned; 3 active/account switches preserved');
  assert.ok(switches.some((s) => s.plugin === 'keep-me' && s.place === 'L|/active-folder' && s.entry === 'commands run'));
  assert.ok(switches.some((s) => s.plugin === 'keep-me' && s.place === 'L|/active-folder' && s.entry === 'commands lint'));
  assert.ok(switches.some((s) => s.plugin === 'keep-me' && s.place === null && s.entry === null));
});

test('AcpStore KV fallback: implements identical AcpStore contract when storage.sql is absent', async () => {
  const { storage } = makeKvOnlyStorage();
  const store = createAcpStore(storage);
  assert.equal(store.isSqlite, false);
  await store.setPluginSettings('p1', { strict: true });
  assert.deepEqual(await store.getPluginSettings('p1'), { strict: true });
  await store.setUiState('p1', 'modal', { open: true });
  await store.setUiState('p1', 'drawer', { open: false });
  assert.deepEqual(await store.getUiState('p1', 'modal'), { open: true });
  assert.deepEqual(await store.getUiState('p1', 'drawer'), { open: false });
  await store.upsertPendingUpload({
    upload_id: 'u1', session_id: 'b1', project_id: 'p1', path: 'p1@1',
    total_bytes: 10, received_bytes: 5, chunks_json: '{}', created_at: 1, expires_at: 100,
  });
  assert.equal((await store.getPendingUpload('u1')).received_bytes, 5);
  assert.equal((await store.listExpiredPendingUploads(100)).length, 1);
  assert.equal(await store.deletePendingUpload('u1'), true);
});

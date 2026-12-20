// A plugin's panels never cover or replace the workbench's own (2026-12-19): hc.openPage only from a page or drawer,
// never over Plugins / MCP / devices, only a view that is on; the drawer and the workbench's side panels are one at a
// time; sections a plugin's layout hides are named in the rail with a way back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const frame = read('web/src/workbench/plugin-frame.tsx');
const plugins = read('web/src/workbench/plugins.tsx');
const bench = read('web/src/pages/Workbench.tsx');

test('hc.openPage: only a page or drawer frame asks, marked as a frame', () => {
  const line = frame.split('\n').find((l) => l.includes("x.type === 'open'"));
  assert.ok(line, 'the open message is handled');
  assert.match(line, /cNow\.v\.slot === 'page' \|\| cNow\.v\.slot === 'side'/);
  assert.match(line, /openPage\([^)]*, 'frame'\)/);
});

test('a frame never replaces the workbench\'s own pages, and opens only a view that is on here', () => {
  assert.match(plugins, /export const openPage = \(p: WbPage \| null, from: PageFrom = 'user'\)/);
  const i = bench.indexOf('useOpenPage((p, from) =>');
  assert.ok(i > 0, 'Bench reads who asked');
  const body = bench.slice(i, i + 500);
  assert.match(body, /from === 'frame'/);
  assert.match(body, /page && !page\.startsWith\('view:'\)/);
  assert.match(body, /\[\.\.\.pageViews, \.\.\.sideViews\]\.some/);
});

test('the drawer and the workbench side panels are one at a time', () => {
  assert.match(plugins, /export function useDrawerOpened/);
  assert.match(bench, /useDrawerOpened\(\(\) => \{ setTeamSet\(null\); setTplAt\(null\); setAddFolder\(false\); setAdding\(false\); \}\)/);
  assert.match(bench, /if \(teamSet \|\| tplAt \|\| addFolder \|\| adding\) openDrawer\(null\)/);
});

test('sections a plugin layout hides are named in the rail with Show', () => {
  assert.match(bench, /const OWN_SECTIONS = \['board', 'team', 'plan', 'env'\] as const/);
  assert.match(bench, /wb-rail-hidden/);
  // Show is for this folder in this browser: never an account-wide layout made from one folder's plugin layout
  assert.match(bench, /saveWsLay\(\{ railShown: /);
  assert.doesNotMatch(bench, /setAccountLayout\(/);
  assert.match(bench, /hidden=\{hiddenHere\(id\) \|\| undefined\}/);
});

// ----- edges (2026-12-19, second pass) -----
import { register } from 'node:module';
register('./ts-hook.mjs', import.meta.url);
const P = await import('../src/acp-plugins.ts');
const C = await import('../src/acp-plugin-core.ts');
const manifest = (contributes, permissions = []) => ({ kind: 'hearthcade-plugin', v: 1, id: 'edge-probe', name: 'Edge', version: '0.1.0', permissions, contributes });
const menuOf = (menu) => { const r = P.cleanManifest(manifest({ commands: [{ id: 'go', title: 'Go', prompt: 'hi' }], menus: [{ slot: 'menubar', menu, command: 'go' }] })); assert.ok(!('error' in r)); return r.plugin?.contributes?.menuBar ?? r.contributes?.menuBar ?? []; };

test('a plugin menu cannot take File, View or Menu in any language', () => {
  for (const name of ['File', 'ファイル', '表示', '파일', '보기', 'Archivo', 'Vista', '檔案', '视图', 'Menu', 'メニュー', '메뉴', 'Menú', '菜单', '選單', 'Ｆｉｌｅ', 'Fi\u200ble', ' VIEW '])
    assert.equal(menuOf({ en: 'Tools', ja: name }).length + menuOf({ en: name }).length, 0, name);
  assert.equal(menuOf({ en: 'Tools' }).length, 1);
});

test('a theme accent must keep white text readable', () => {
  assert.equal(C.cleanColors({ accent: '#ffff00', nightAccent: '#000000' })?.accent, undefined);
  assert.equal(C.cleanColors({ accent: '#1d5fa8' })?.accent, '#1d5fa8');
  assert.equal(C.cleanColors({ nightAccent: '#ffffff', accent: '#2f6b3a' })?.nightAccent, undefined);
});

test('frames act on the workbench only while the creator is in them; toasts are paced', () => {
  assert.match(frame, /const engaged = \(\) => document\.activeElement === el/);
  assert.match(frame, /x\.type === 'compose' && text\.trim\(\)\) \{ if \(engaged\(\)\)/);
  assert.match(frame, /\(cNow\.v\.slot === 'page' \|\| cNow\.v\.slot === 'side'\) && engaged\(\)\) openPage/);
  assert.match(frame, /if \(toastOk\(\)\) cNow\.toast/);
});

test('plugin status items cannot crowd out the agent status', () => {
  assert.match(plugins, /className="wb-plg-statuses"/);
  assert.match(read('web/src/workbench/workbench.css'), /\.wb-plg-statuses \{[^}]*max-width: 50%/);
});

// ----- edges (2026-12-19, third pass) -----
test('a plugin\'s Environment line carries the plugin\'s name on the line itself', () => {
  assert.match(plugins, /<dt className="wb-env-plgk"[^>]*><span className="clip">\{viewTitle\(v\)\}<\/span><span className="wb-tag">\{v\.pluginName\}<\/span><\/dt>/);
});
test('a page closes the plugin drawer; switching agents leaves a plugin page that is not on there', () => {
  assert.match(bench, /setPage\(p\); if \(p\) \{ setDrawer\(false\); openDrawer\(null\); \}/);
  assert.match(bench, /if \(pagePlace\.current === at\) return;/);
});
test('the bottom strip takes at most 40% of the window', () => {
  assert.match(plugins, /Math\.round\(innerHeight \* 0\.4\)/);
  assert.doesNotMatch(plugins, /innerHeight \* 0\.6/);
});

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
  assert.match(bench, /setAccountLayout\(\{ \.\.\.lay, rail: \{ \.\.\.lay\.rail, hidden:/);
});

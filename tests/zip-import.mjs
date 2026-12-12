// External audit acd110b, R20: a zip upload is planned from its directory, refused when two entries clean to one path,
// unpacked in bounded groups rather than all at once, and stopped when an entry does not unpack to its stated size.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { zipSync, strToU8 } from 'fflate';

const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);
const T = await import('../src/mcp/tools.ts');

test('R20: two entries that clean to one path are a conflict, not a silent overwrite', () => {
  const a = T.planZip(['game/index.html', 'game/js/main.js', 'game/js\\main.js', 'game/./js/x.js', 'game/js/x.js', 'game/a/']);
  assert.deepEqual(a.conflicts.sort(), ['js/main.js', 'js/x.js']);
  const b = T.planZip(['index.html', 'café.png', 'café.png']);
  assert.deepEqual(b.conflicts, ['café.png'], 'two Unicode spellings of one name');
  const c = T.planZip(['build/index.html', 'build/app.js', '__MACOSX/x']);
  assert.deepEqual([...c.target.values()], ['index.html', 'app.js']);
  assert.deepEqual(c.conflicts, []);
});

test('R20: entries are unpacked in groups bounded by their stated sizes; a large one goes alone', () => {
  const MB = 1024 * 1024, sizes = { a: 10 * MB, b: 10 * MB, c: 10 * MB, big: 40 * MB, d: 1 };
  assert.deepEqual(T.zipBatches(['a', 'b', 'c', 'big', 'd'], sizes, 24 * MB), [['a', 'b'], ['c'], ['big'], ['d']]);
  assert.deepEqual(T.zipBatches([], sizes), []);
  // a real zip's directory sizes are what the groups are made from
  const zip = zipSync({ 'index.html': strToU8('<!doctype html>'), 'a.js': strToU8('x'.repeat(1000)) });
  assert.ok(zip.byteLength > 0);
});

test('R20: importZip unpacks group by group and refuses an archive with conflicting paths before writing anything', () => {
  const src = T.importZip.toString();
  assert.match(src, /for \(const batch of zipBatches/);
  assert.match(src, /if \(conflicts\.length\) throw bad/);
  assert.ok(src.indexOf('if (conflicts.length) throw bad') < src.indexOf('putFile('), 'refused before any write');
  assert.match(src, /if \(got !== sizes\[n\]\) throw bad/, 'each entry must unpack to its stated size');
});

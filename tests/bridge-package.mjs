// The bridge as it ships (acp-bridge/package.json "files", what scripts/prepare.mjs packs): every module a shipped
// module imports by a relative path ships too. A file left out of the list breaks every install (2.9.0 shipped without
// plugins.mjs and could not start).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { dirname, join, normalize, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'acp-bridge');
const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
const walk = (d) => readdirSync(d).flatMap((n) => { const p = join(d, n); return statSync(p).isDirectory() ? walk(p) : [p]; });

test('every module a shipped bridge module imports is in the package', () => {
  const shipped = new Set(pkg.files.flatMap((f) => { const p = join(dir, f); return !existsSync(p) ? [] : statSync(p).isDirectory() ? walk(p) : [p]; }).map((p) => normalize(relative(dir, p))));
  const missing = [];
  for (const f of shipped) {
    if (!/\.m?js$/.test(f)) continue;
    const src = readFileSync(join(dir, f), 'utf8');
    for (const m of src.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"](\.{1,2}\/[^'"]+)['"]/g)) {
      const target = normalize(join(dirname(f), m[1]));
      if (target.startsWith('..')) continue;   // outside the package: checked where it is used
      if (!shipped.has(target)) missing.push(`${f} imports ${m[1]}`);
    }
  }
  assert.deepEqual(missing, [], 'add these to "files" in acp-bridge/package.json');
});

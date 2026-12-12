// Design rule (CLAUDE.md "Shared surfaces and pills", the 2026-12-12 layout review G1): the creator site's page styles
// use three corner sizes only, from the tokens: --r-card for an outer box (a card or panel, the same as .surface),
// --r-ctrl for a box or control inside one, --r-pill for pills and round marks. Small marks (legend dots, meters, inline
// code) may keep a few pixels, and the preview's device frames and the install prompt's app icon draw hardware shapes.
// This test reads web/src/app.css so a 28px panel next to a 16px table cannot come back unnoticed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const FILE = fileURLToPath(new URL('../web/src/app.css', import.meta.url));
const HARDWARE = /^\s*\.(pv|ip)-/; // preview device bezels and icons, the install prompt's app icon and steps
const OK_VAR = /^(?:calc\()?var\(--r-(?:card|ctrl|pill|xs|sm)\b/;

test('creator page styles use the card, control and pill radii only', () => {
  const src = fs.readFileSync(FILE, 'utf8').replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' '));
  const bad = [], re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(src))) {
    const sel = m[1].trim(), line = src.slice(0, m.index + m[1].length).split('\n').length;
    for (const r of m[2].matchAll(/border-radius:\s*([^;]+)/g)) {
      const v = r[1].trim();
      if (OK_VAR.test(v) || v === '0' || v === 'inherit' || v === '50%') continue;
      const n = /^(\d+(?:\.\d+)?)px$/.exec(v);
      if (n && Number(n[1]) <= 9) continue;          // small marks: dots, meters, inline code
      if (HARDWARE.test(sel.split(',').pop())) continue;
      bad.push(`app.css:${line} ${sel.slice(0, 60)} { border-radius: ${v} }`);
    }
  }
  assert.deepEqual(bad, [], 'use var(--r-card), var(--r-ctrl) or var(--r-pill) instead:\n' + bad.join('\n'));
});

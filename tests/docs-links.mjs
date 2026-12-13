// Every "Read the … guide" link in the creator docs opens a guide inside the docs (/docs/guide/<name>), and the guide
// and the section it names exist. The docs once linked raw .md files in a new tab, which the installed app never opened.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';

const read = (f) => readFileSync(new URL('../' + f, import.meta.url), 'utf8');
// pages/DocsGuide.tsx slugOf: GitHub-style heading anchors
const slugOf = (s) => s.toLowerCase().replace(/[`*_]/g, '').replace(/[^\p{L}\p{N}\s-]/gu, '').trim().replace(/\s/g, '-');
const anchors = (md) => { const seen = new Map(); return md.split('\n').filter((l) => /^#{1,6}\s/.test(l)).map((l) => { let id = slugOf(l.replace(/^#+\s+/, '').replace(/\s*#*\s*$/, '')); const n = seen.get(id) || 0; seen.set(id, n + 1); return n ? `${id}-${n}` : id; }); };

const SOURCES = ['web/src/pages/Docs.tsx', 'web/src/upload-build.tsx'];

test('docs links go to guides inside the docs, never to raw files in a new tab', () => {
  for (const f of SOURCES) {
    const src = read(f);
    assert.doesNotMatch(src, /href="\/(guides|cli)\//, `${f} links a raw guide file`);
  }
  assert.doesNotMatch(read('web/src/pages/Docs.tsx'), /target="_blank"/);
});

test('every guide the docs link to exists, with the section named', () => {
  const links = SOURCES.flatMap((f) => [...read(f).matchAll(/to="\/docs\/guide\/([a-z0-9-]+)(?:#([\w-]+))?"/g)]);
  assert.ok(links.length >= 10, 'docs guide links found');
  for (const [, name, hash] of links) {
    if (name === 'github-action') { assert.ok(existsSync(new URL('../web/public/cli/github-action.yml', import.meta.url))); assert.equal(hash, undefined); continue; }
    const md = read(`web/public/guides/${name}.md`);
    if (hash) assert.ok(anchors(md).includes(hash), `${name}.md has no section #${hash}`);
  }
});

test('the guide page route and its slug rule match this test', () => {
  assert.match(read('web/src/main.tsx'), /\\\/docs\\\/guide\\\/\(\[a-z0-9-\]\{1,60\}\)\$/);
  assert.ok(read('web/src/pages/DocsGuide.tsx').includes(".replace(/[^\\p{L}\\p{N}\\s-]/gu, '')"));
});

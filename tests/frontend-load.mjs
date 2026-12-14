// What a first visit downloads (the front-end performance review of 2026-12-13): the first file holds no page of any
// site, no regular expression stops old Safari from reading a file, build files are cached for good, and each site
// loads only its own part of a language file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { splitDict, siteFiles } from '../scripts/i18n-sites.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = (f) => readFileSync(join(ROOT, f), 'utf8');
const staticImports = (src) => [...src.matchAll(/(?:^|\n)import\s+(?!type\b)[^'"]*?from\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);

test('the shell and the route outlines load pages on demand, never in the first file', () => {
  for (const f of ['web/src/main.tsx', 'web/src/route-skeleton.tsx']) {
    const pages = staticImports(read(f)).filter((p) => /^\.\/pages\//.test(p) && p !== './pages/admin-tabs');
    assert.deepEqual(pages, [], `${f} imports pages directly: ${pages.join(', ')}`);
  }
  assert.ok(!staticImports(read('web/src/pages/Project.tsx')).includes('./Game'), 'the project page loads the game player only for a preview');
});

test('no regular expression literal with a lookbehind (Safari before 16.4 refuses the whole file)', () => {
  const files = (d) => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? files(p) : /\.tsx?$/.test(f) ? [p] : []; });
  const bad = [];
  for (const f of files(join(ROOT, 'web/src'))) {
    if (f.endsWith('gamemeta.ts')) continue;   // built with new RegExp at run time: only that check fails there, not the file
    readFileSync(f, 'utf8').split('\n').forEach((l, i) => { if (/\(\?<[!=]/.test(l)) bad.push(`${f.slice(ROOT.length)}:${i + 1}`); });
  }
  assert.deepEqual(bad, []);
  assert.match(read('vite.config.ts'), /safari16/);
});

test('hashed build files are cached for a year', () => {
  assert.match(read('web/public/_headers'), /\/assets\/\*\n\s+Cache-Control: public, max-age=31536000, immutable/);
});

test('each site loads its own part of a language file', () => {
  const ja = JSON.parse(read('web/src/i18n/ja.json')), zh = JSON.parse(read('web/src/i18n/zh.json'));
  const d = splitDict(ja, 'ja');
  const home = 'Trending this week', creator = 'Your games, recent performance, and connected agents.', admin = 'Platform administration, moderation, payments, and system settings.';
  assert.ok(home in d.play && !(home in d.admin), 'a store string is in the store part only');
  assert.ok(creator in d.creator && !(creator in d.play), 'a console string is in the Creator part only');
  assert.ok(admin in d.admin && !(admin in d.play) && !(admin in d.creator), 'an admin string is in the admin part only');
  for (const k of ['Sign in', 'Privacy policy']) for (const s of ['play', 'creator', 'admin']) assert.ok(k in d[s], `${k} in ${s}`);
  const size = (x) => Buffer.byteLength(JSON.stringify(x));
  assert.ok(size(d.play) < size(ja) * 0.45 && size(d.creator) < size(ja) * 0.7, 'a real cut for the store and the Creator site');
  const z = splitDict(zh, 'zh');
  assert.deepEqual([Object.keys(z.play).length, Object.keys(z.creator).length], [0, 0], '简体中文 is in the code itself');
  assert.equal(Object.keys(z.admin).length, Object.keys(zh).length);
  assert.ok(siteFiles('creator').has('web/src/pages/Game.tsx'), "the Creator site's preview uses the game page's words");
});

test('covers come in the size the screen needs, and fall back to the cover itself', () => {
  const lib = read('web/src/lib.tsx');
  assert.match(lib, /\/cdn-cgi\/image\/width=\$\{width\},fit=scale-down,format=auto/);
  assert.match(lib, /srcSet: set/);
  assert.match(lib, /el\.removeAttribute\('srcset'\); el\.src = src;/, 'a size that fails loads the original');
  assert.match(lib, /\\\.\(\?:jpe\?g\|png\|webp\)\$/, 'never a moving cover');
});

test('mobile game detail and store scrolling stay off layout transitions and eager clip downloads', () => {
  const player = read('web/src/player.tsx');
  assert.match(player, /className="poster-img"[^>]*coverProps\(poster/);
  assert.match(player, /fetchPriority="high"/);
  assert.doesNotMatch(player, /backgroundImage:\s*`url\(\$\{poster\}\)`/);

  const css = read('web/src/store.css');
  assert.doesNotMatch(css, /:root:has\(\.pl-top/);
  assert.doesNotMatch(css, /100vmax/);
  assert.match(css, /@media\s*\(hover:\s*none\)\s*and\s*\(pointer:\s*coarse\)[\s\S]*\.pl-stage[\s\S]*animation:\s*none/);

  const clips = read('web/src/clip-ui.tsx');
  assert.match(clips, /IntersectionObserver/);
  assert.match(clips, /\(hover:\s*none\)\s*and\s*\(pointer:\s*coarse\)/);

  const community = read('web/src/community-ui.tsx');
  assert.doesNotMatch(community, /id="community"/);

  const main = read('web/src/main.tsx');
  assert.ok(!staticImports(main).includes('./bigscreen'), 'main entry does not pull bigscreen into the first chunk');
});

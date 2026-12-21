// Splits the language files by site (run by scripts/prepare.mjs, so before every build and test). Each site's pages are
// only a part of the app, and a reader of 日本語 on the store should not wait for the Creator and admin sites' words
// too: web/src/i18n/sites/<lang>.<site>.json holds the strings of the files that site can load, and web/src/lib.tsx
// loads that one (the whole file when the split is missing).
//
// Which files a site can load: everything web/src/main.tsx reaches, where the page modules named below for one site
// only count for that site. A module not named here counts for every site, so a page left off the lists costs a bigger
// file, never a missing word. 简体中文 is written into the code; its file only translates the admin settings (tr()).
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { scan } from './i18n-scan.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SRC = join(ROOT, 'web/src');
export const SITES = ['play', 'creator', 'admin'];
/** Modules only one site's routes load (from main.tsx and route-skeleton.tsx). */
export const ONLY = {
  play: ['pages/Home', 'pages/Game', 'pages/Browse', 'pages/Categories', 'pages/Queue', 'pages/Library', 'pages/Purchases', 'pages/Gifts', 'pages/Download', 'pages/Creator', 'pages/Profile', 'playtest-ui', 'coupon-ui', 'bundle-ui', 'collection-ui', 'clip-ui', 'jam-ui', 'bigscreen'],
  creator: ['pages/Console', 'pages/Creators', 'pages/License', 'pages/Project', 'pages/Analytics', 'pages/Revenue', 'pages/Team', 'pages/Earnings', 'pages/Settle', 'pages/Workbench', 'pages/Bench', 'pages/CreatorStore', 'pages/Docs', 'pages/DocsGuide', 'pages/DocsSkeleton'],
  admin: ['pages/Admin', 'pages/violations'],
};
const ROUTERS = ['main.tsx', 'route-skeleton.tsx'].map((f) => join(SRC, f));

const resolveImport = (from, spec) => {
  const b = join(dirname(from), spec);
  for (const c of [b, `${b}.ts`, `${b}.tsx`, join(b, 'index.ts'), join(b, 'index.tsx')]) if (existsSync(c) && statSync(c).isFile()) return c;
  return null;
};
const edges = new Map();
function importsOf(f) {
  if (edges.has(f)) return edges.get(f);
  const src = readFileSync(f, 'utf8'), out = { static: [], dynamic: [] };
  for (const m of src.matchAll(/(?:^|\n)\s*(?:import|export)\s([^'"]*?)from\s*['"](\.[^'"]+)['"]/g)) if (!/^type\b/.test(m[1].trim())) out.static.push(m[2]);
  for (const m of src.matchAll(/(?:^|\n)\s*import\s*['"](\.[^'"]+)['"]/g)) out.static.push(m[1]);
  for (const m of src.matchAll(/import\(\s*['"](\.[^'"]+)['"]\s*\)/g)) out.dynamic.push(m[1]);
  const r = { static: out.static.map((x) => resolveImport(f, x)).filter(Boolean), dynamic: out.dynamic.map((x) => resolveImport(f, x)).filter(Boolean) };
  edges.set(f, r);
  return r;
}
const norm = (p) => p.replace(/\\/g, '/');
const owner = (f) => { const rel = norm(relative(SRC, f)).replace(/\.tsx?$/, ''); return SITES.find((s) => ONLY[s].includes(rel)) || null; };

/** The files (relative to the repository) one site can load. */
export function siteFiles(site) {
  const seen = new Set(), queue = [join(SRC, 'main.tsx')];
  while (queue.length) {
    const f = queue.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    const { static: st, dynamic: dy } = importsOf(f);
    queue.push(...st, ...dy.filter((d) => !ROUTERS.includes(f) || !owner(d) || owner(d) === site));
  }
  return new Set([...seen].map((f) => norm(relative(ROOT, f))));
}

function webFiles(dir = SRC) {
  return readdirSync(dir).flatMap((f) => { const p = join(dir, f); return statSync(p).isDirectory() ? (f === 'i18n' ? [] : webFiles(p)) : /\.tsx?$/.test(f) ? [p] : []; });
}
let sources;
/** The files whose text holds a string (as written, or quoted with escapes), for one the scanner does not see (passed
 *  through a helper of the file's own): the web app's files and the Worker's files the web app imports. */
function filesHolding(en, reached) {
  sources ||= [...new Set([...webFiles().map((f) => norm(relative(ROOT, f))), ...reached])].filter((f) => /\.(tsx?|js)$/.test(f) && !f.startsWith('web/src/i18n/')).map((f) => [f, readFileSync(join(ROOT, f), 'utf8')]);
  const forms = [en, en.replace(/'/g, "\\'"), en.replace(/"/g, '\\"'), en.replace(/\n/g, '\\n')];
  return sources.filter(([, src]) => forms.some((x) => src.includes(x))).map(([f]) => f);
}

/** Each site's part of one language's dictionary. A string goes to every site that can load a file using it. One that
 *  no file of the web app holds is left out: the Worker's own words (it reads the whole files itself) and strings whose
 *  code is gone. A file the routes never reach counts for every site. */
export function splitDict(dict, lang, { keys, server } = scan()) {
  const reach = Object.fromEntries(SITES.map((s) => [s, siteFiles(s)]));
  const all = new Set(SITES.flatMap((s) => [...reach[s]]));
  const out = Object.fromEntries(SITES.map((s) => [s, {}]));
  for (const [k, v] of Object.entries(dict)) {
    const en = k.split('|')[0];
    const files = keys.get(en)?.files ? [...keys.get(en).files].map(norm) : filesHolding(en, all);
    for (const site of SITES) {
      const want = lang === 'zh' ? site === 'admin'
        : server.has(en) ? site === 'admin' || files.some((f) => reach[site].has(f))
        : files.some((f) => reach[site].has(f) || !all.has(f));
      if (want) out[site][k] = v;
    }
  }
  return out;
}

export function writeSiteDicts() {
  const dir = join(SRC, 'i18n/sites'), found = scan();
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const sizes = [];
  for (const lang of ['zh', 'zh-TW', 'ja', 'ko', 'es']) {
    const dict = JSON.parse(readFileSync(join(SRC, `i18n/${lang}.json`), 'utf8'));
    for (const [site, d] of Object.entries(splitDict(dict, lang, found))) {
      if (lang === 'zh' && site !== 'admin') continue;   // the code carries 简体中文 itself
      const text = JSON.stringify(d);
      writeFileSync(join(dir, `${lang}.${site}.json`), text);
      sizes.push(`${lang}.${site} ${Math.round(text.length / 1024)} kB`);
    }
  }
  return sizes;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) console.log(writeSiteDicts().join('\n'));

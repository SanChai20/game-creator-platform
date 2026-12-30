// Error messages (src/error-catalog.js): every message a player, creator or admin can meet has a key, the Worker sends
// that key with the values in the message, and the web app translates every key (web/src/errors.ts, and through the i18n
// test every language). Messages built from lists or conditions reach the reader in English; agent-only areas are left out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ERRORS, describeError } from '../src/error-catalog.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url)), SRC = join(ROOT, 'src');
// read by agents, not people: the MCP tools, the game runtime and its data API, uploads, debugging and the version store
const AGENT_ONLY = new Set(['routes/rt.ts', 'player-data.js', 'server-services.js', 'storage.ts', 'routes/upload.ts', 'upload-sync.ts', 'debug.ts', 'version-store.ts', 'deploy.ts', 'db-guard.ts', 'sandbox/ai.ts', 'sandbox/norulo.ts']);
const files = (d) => readdirSync(d, { withFileTypes: true }).flatMap((f) => f.isDirectory() ? (['mcp', 'runtime', 'generated'].includes(f.name) ? [] : files(join(d, f.name))) : /\.(ts|js)$/.test(f.name) ? [join(d, f.name)] : []);

function readStr(s, i, q) {
  let out = '';
  for (let j = i; j < s.length; j++) {
    const c = s[j];
    if (c === '\\') { out += s[j + 1]; j++; continue; }
    if (c === q) return out;
    if (q === '`' && c === '$' && s[j + 1] === '{') { let d = 0, k = j + 1; for (; k < s.length; k++) { if (s[k] === '{') d++; else if (s[k] === '}' && !--d) break; } out += s.slice(j, k + 1); j = k; continue; }
    out += c;
  }
  return out;
}
/** Every message thrown with a literal text in the areas people see: { where, text }. */
function thrown() {
  const out = [], RE = /\b(bad|forbidden|notFound|new\s+[A-Z][A-Za-z]*Error)\(\s*(?:\d{3}\s*,\s*)?(['"`])/g;
  for (const f of files(SRC)) {
    const rel = relative(SRC, f).replace(/\\/g, '/'); if (AGENT_ONLY.has(rel) || rel === 'error-catalog.js') continue;
    const s = readFileSync(f, 'utf8');
    for (const m of s.matchAll(RE)) if (!/^new\s+Error$/.test(m[1])) out.push({ where: `${rel}:${s.slice(0, m.index).split('\n').length}`, text: readStr(s, m.index + m[0].length, m[2]) });
  }
  return out;
}

test('every message people can meet has a key', () => {
  const missing = [];
  for (const { where, text } of thrown()) {
    const holes = [...text.matchAll(/\$\{([^}]*)\}/g)].map((h) => h[1]);
    if (holes.some((h) => /[?`]|=>/.test(h))) continue;   // built from conditions or lists: shown in English
    if (text.replace(/\$\{[^}]*\}/g, '').replace(/[^A-Za-z]/g, '').length < 4) continue;   // only values, nothing to translate
    if (!describeError(text.replace(/\$\{[^}]*\}/g, '7'))) missing.push(`${where} ${text}`);
  }
  assert.deepEqual(missing, [], 'add these to src/error-catalog.js and web/src/errors.ts');
});

test('a message is matched with its values', () => {
  assert.deepEqual(describeError('Project limit reached (12).'), { key: 'projects.project_limit_reached', params: { projects_per_user: '12' } });
  assert.deepEqual(describeError('Score every criterion from 1 to 5 (missing: Fun, Theme).'), { key: 'jams.score_every_criterion_from', params: { c: 'Fun, Theme' } });
  assert.equal(describeError('Something nobody wrote.'), null);
});

test('the web app translates every key, with the same placeholders', () => {
  const web = readFileSync(join(ROOT, 'web/src/errors.ts'), 'utf8');
  const entries = new Map([...web.matchAll(/^ {2}("[^"]+"): \(p\) => t\(("(?:[^"\\]|\\.)*")/gm)].map((m) => [JSON.parse(m[1]), JSON.parse(m[2])]));
  assert.deepEqual([...entries.keys()].sort(), Object.keys(ERRORS).sort());
  for (const [k, en] of Object.entries(ERRORS)) assert.equal(entries.get(k), en, `web/src/errors.ts has another English text for ${k}`);
  const texts = Object.values(ERRORS);
  assert.equal(new Set(texts).size, texts.length, 'two keys share a message');
});

// Runs the game's own tests: `npm test` in the game folder, when its package.json has a "test" script. Shared by the
// check hook (run-tests.mjs) and the tool server (server.mjs). No dependencies.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// the last run of each game folder, kept outside this plugin's folder (a file changed in it would have to be confirmed
// again): the view (server.mjs test_status) reads it
const lastFile = (folder) => join(tmpdir(), 'hearthcade-test-on-submit', createHash('sha256').update(folder).digest('hex').slice(0, 16) + '.json');
/** The last run in a game folder, or null: { ok, ran, text, at, by }. */
export function lastRun(folder) { try { return JSON.parse(readFileSync(lastFile(folder), 'utf8')); } catch { return null; } }
function keep(folder, r, by) { try { mkdirSync(join(tmpdir(), 'hearthcade-test-on-submit'), { recursive: true }); writeFileSync(lastFile(folder), JSON.stringify({ ...r, at: Date.now(), by })); } catch { /* only the view misses it */ } }

const MAX = 1800;

/** { ran, ok, text }: ran false when the folder has no test script (nothing to run counts as passing). */
export function runTests(folder, timeoutSec = 170, by = 'a run') {
  const r = run(folder, timeoutSec);
  keep(folder, r, by);
  return r;
}
function run(folder, timeoutSec) {
  let pkg = null;
  try { pkg = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8')); } catch { /* none, or not JSON */ }
  const script = pkg?.scripts?.test;
  if (!script || /no test specified/.test(script)) return { ran: false, ok: true, text: 'No "test" script in package.json: nothing to run.' };
  if (!existsSync(join(folder, 'node_modules')) && Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).length) {
    return { ran: false, ok: false, text: 'The game\'s dependencies are not installed (no node_modules): run npm install first.' };
  }
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const r = spawnSync(npm, ['test', '--silent'], { cwd: folder, encoding: 'utf8', timeout: timeoutSec * 1000, shell: process.platform === 'win32', env: { ...process.env, CI: '1', FORCE_COLOR: '0' } });
  const out = `${r.stdout || ''}${r.stderr || ''}`.trim();
  if (r.error) return { ran: true, ok: false, text: `npm test did not finish: ${r.error.message}` };
  const tail = out.length > MAX ? '…' + out.slice(-MAX) : out;
  return { ran: true, ok: r.status === 0, text: `${r.status === 0 ? 'npm test passed' : `npm test failed (exit ${r.status})`}${tail ? `\n${tail}` : ''}` };
}

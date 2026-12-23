// Runs every test that needs nothing but Node: all of tests/*.mjs except the helpers and the ones that need a browser
// (*-browser.mjs) or a running site (*-live.mjs and SITE below). A new test file runs without being listed anywhere.
//   npm test                          everything
//   npm test -- tests/jams.mjs        only these files
//   npm test -- --test-shard=1/4      any node --test option
// Two files are loaded first: tests/d1-limits.mjs, because node:sqlite does not have D1's limits, so it refuses what D1
// would refuse, and tests/fast-migrations.mjs, which gives a test its database without running every migration again.
import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
export const HELPERS = ['audit-harness.mjs', 'ts-hook.mjs', 'live-auth.mjs', 'live-creator.mjs', 'd1-limits.mjs', 'fast-migrations.mjs'];
export const SITE = ['e2e.mjs', 'live-smoke.mjs'];
export const unitTests = () => readdirSync(join(root, 'tests')).filter((f) => f.endsWith('.mjs') && !/-(browser|live)\.mjs$/.test(f) && !HELPERS.includes(f) && !SITE.includes(f)).sort().map((f) => `tests/${f}`);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), opts = args.filter((a) => a.startsWith('-')), files = args.filter((a) => !a.startsWith('-'));
  const r = spawnSync(process.execPath, ['--import', './tests/fast-migrations.mjs', '--import', './tests/d1-limits.mjs', '--test', ...opts, ...(files.length ? files : unitTests())], { cwd: root, stdio: 'inherit' });
  process.exit(r.status ?? 1);
}

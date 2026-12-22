// Runs the tests that need a browser and no running site (npm run test:browser), one after another, and lists what
// failed. Left out: feedback-attach needs a running platform; the others in ELSEWHERE have workflows of
// their own (ad-prompt.yml, scroll-keys.yml, capture.yml), which run when their files change.
import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const ELSEWHERE = ['feedback-attach-browser.mjs', 'ad-prompt-browser.mjs', 'scroll-keys-browser.mjs', 'sdk-capture-browser.mjs', 'capture-contract-browser.mjs', 'player-copies-browser.mjs', 'token-renew-browser.mjs'];
const files = process.argv.length > 2 ? process.argv.slice(2) : readdirSync(`${root}/tests`).filter((f) => f.endsWith('-browser.mjs') && !ELSEWHERE.includes(f)).map((f) => `tests/${f}`);
const failed = [];
for (const f of files) {
  const t = Date.now();
  console.log(`\n=== ${f}`);
  if (spawnSync(process.execPath, [f], { cwd: root, stdio: 'inherit' }).status !== 0) failed.push(f);
  console.log(`=== ${f}: ${failed.includes(f) ? 'FAILED' : 'ok'} in ${Math.round((Date.now() - t) / 1000)} s`);
}
if (failed.length) { console.error(`\nFailed: ${failed.join(', ')}`); process.exit(1); }

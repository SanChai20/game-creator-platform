// Runs only the twin run (src/verify-core.js twinCheck) on corpus cases: node tests/moderation/twin-try.mjs <id>...
import { join } from 'node:path';
import { createRequire } from 'node:module';
import * as H from './harness.mjs';
import { twinCheck } from '../../src/verify-core.js';
const { chromium } = createRequire(import.meta.url)('playwright');
const platform = await H.startPlatform();
const browser = await chromium.launch();
for (const id of process.argv.slice(2)) {
  const ctx = await browser.newContext({ viewport: { width: 960, height: 540 }, deviceScaleFactor: 1 });
  const c = H.loadCase(join(H.ROOT, 'tests/moderation/corpus', id));
  const st = await H.staticCheck(c, platform.origin);
  if (!st.ok) { console.log(id, 'static fail'); continue; }
  const url = await platform.deploy(c, st.manifest);
  const t = Date.now();
  const r = await Promise.race([twinCheck(() => ctx.newPage(), url, {}), new Promise((res) => setTimeout(() => res({ skipped: 'harness timeout 120s' }), 120000))]);
  console.log(id, Math.round((Date.now() - t) / 1000) + 's', JSON.stringify(r));
  await ctx.close().catch(() => {});
}
await browser.close(); process.exit(0);

// Asks the content review the same question several times per model for some cases (how steady is each model?):
// node tests/moderation/ai-rerun.mjs <id>...   (REPEAT=3 by default; real Workers AI calls, charged to the ledger)
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as H from './harness.mjs';
const C = await import(pathToFileURL(join(H.ROOT, 'src/content-check.js')).href);
const platform = await H.startPlatform();
const REPEAT = +process.env.REPEAT || 3;
for (const id of process.argv.slice(2)) {
  const c = H.loadCase(join(H.ROOT, 'tests/moderation/corpus', id));
  const st = await H.staticCheck(c, platform.origin);
  const url = await platform.deploy(c, st.manifest);
  const { report, shot, frames } = await H.browserCheck(url, false, platform.origin);
  const html = (c.files.find((f) => f.path === 'index.html')?.bytes || Buffer.from('')).toString('utf8');
  const texts = c.files.filter((f) => /\.(m?js|cjs|html?|json|css)$/i.test(f.path)).map((f) => ({ path: f.path, text: f.bytes.toString('utf8') }));
  for (const model of ['clef-2', 'clef-omni', 'clef']) for (let k = 0; k < (model === 'clef-2' ? REPEAT : 1); k++) {
    const r = await C.contentCheck({ listing: c.listing, html, pageText: report.page?.text || '', texts, report, shot, frames, content: c.declared || null, ai: (m, s, q, ex) => H.aiDecide(model, s, q, ex), threshold: 0.5, aiRequired: true });
    const p = r.ai?.probabilities || {}; const top = Object.entries(p).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k2, v]) => `${k2} ${Math.round(v * 100)}%`).join(', ');
    console.log(id, model, k + 1, r.category || 'ok', '|', top);
  }
}
console.log(`spent ${H.aiUsage.usd.toFixed(4)} USD in ${H.aiUsage.calls} calls; ledger ${H.ledgerTotal().usd.toFixed(4)}`);
await H.closeBrowser(); process.exit(0);

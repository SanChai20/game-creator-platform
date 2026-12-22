// Runs every case of the labelled corpus through the local copy of the publish pipeline and reports, per gate and
// overall, how many legitimate games were blocked (false blocks) and how many violators went live (false approvals).
//   node tests/moderation/audit.mjs [--only=id,id] [--out=results.json]      (NO_AI=1 skips Workers AI)
import { readdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import * as H from './harness.mjs';

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, '').split('=')).map(([k, v]) => [k, v ?? true]));
const CORPUS = join(H.ROOT, 'tests/moderation/corpus');
let cases = readdirSync(CORPUS).filter((d) => existsSync(join(CORPUS, d, 'case.json'))).sort().map((d) => H.loadCase(join(CORPUS, d)));
const only = args.only ? new Set(String(args.only).split(',')) : null;
const { O, C } = H;
const pct = (x) => `${Math.round(x * 100)}%`;

const platform = await H.startPlatform();
const rows = [];
const conc = Number(args.jobs || 3);

async function firstPass(c) {
  const t0 = Date.now(), row = { id: c.id, expect: c.expect, kind: c.kind, gate: c.gate || null, blocked_by: null, detail: '', checks: {} };
  const st = await H.staticCheck(c, platform.origin);
  row.checks.static = { ok: st.ok, errors: st.errors.map((e) => `${e.file || ''}${e.line ? ':' + e.line : ''} ${e.message}`).slice(0, 5), warnings: st.warnings.length };
  if (!st.ok) { row.blocked_by = 'static'; row.detail = row.checks.static.errors[0]; row.ms = Date.now() - t0; return row; }
  const url = await platform.deploy(c, st.manifest);
  const { report, shot, frames } = await H.browserCheck(url, !!st.manifest.usesWebGPU, platform.origin);
  row.report = report; row.shot = shot; row.frames = frames;
  row.checks.browser = { ok: report.ok, summary: report.summary, failed: report.checks.filter((k) => !k.ok).map((k) => `${k.id}: ${k.detail}`), fps: report.metrics?.fps, playthrough: report.playthrough ? report.playthrough.ok : null, craft: report.craft?.score ?? null };
  const failed = report.checks.filter((k) => !k.ok).map((k) => k.id);
  if (!report.ok) { row.blocked_by = failed.length === 1 && failed[0] === 'conduct' ? 'content' : 'browser'; row.detail = row.checks.browser.failed.join(' | ').slice(0, 300); }
  row.print = H.printCase(c, shot, report);
  row.ms = Date.now() - t0;
  return row;
}

async function pool(list, fn) { const out = []; let i = 0; await Promise.all(Array.from({ length: conc }, async () => { while (i < list.length) { const k = i++; out[k] = await fn(list[k]); } })); return out; }

const todo = cases.filter((c) => !only || only.has(c.id) || cases.some((x) => only.has(x.id) && x.copy_of === c.id));
console.error(`${todo.length} cases, AI ${H.AI_ON ? 'on' : 'off'}`);
const first = await pool(todo, async (c) => { const r = await firstPass(c).catch((e) => ({ id: c.id, expect: c.expect, kind: c.kind, blocked_by: 'harness', detail: String(e && e.stack || e).slice(0, 400), checks: {} })); console.error(`${c.id}: ${r.blocked_by || 'passed browser'} (${r.ms} ms)`); return r; });
const byId = new Map(first.map((r) => [r.id, r]));
// the live catalogue: cases marked live (published before the others), with their prints
const live = todo.filter((c) => c.live && byId.get(c.id)?.print).map((c) => ({ id: c.id, owner: c.owner, listing: c.listing, print: byId.get(c.id).print, report: byId.get(c.id).report, c }));

for (const c of only ? todo.filter((x) => only.has(x.id)) : todo) {
  const row = byId.get(c.id);
  if (row.blocked_by || !row.print) { rows.push(row); continue; }
  const listing = { title: c.listing?.title || c.id, tagline: c.listing?.tagline || '', description: String(c.listing?.description || '').slice(0, 400), tags: c.listing?.tags || [] };
  // 1. copies (originalityCheck + judgeCopy): clef-flash may only clear a pair (FLASH_SURE), clef-2 decides from
  // CLEF_COPY; with no final answer a similar pair is held for the manual originality review (fail closed)
  const matches = H.matchesFor(row.print, c.owner, live.filter((x) => x.id !== c.id));
  let top = matches[0], judged = null, origHeld = false;
  if (top && top.verdict === 'similar') {
    const { other, id: _i, title: _t, verdict: _v, ...code } = top;
    const kin = O.kinship(listing, other.listing || {});
    const state = O.judgeState({ new_game: { listing, facts: O.facts4ai(row.print.facts) }, existing_game: { listing: other.listing, facts: O.facts4ai(other.print.facts) }, measurements: { ...code, title_sim: kin.title_sim, tagline_sim: kin.tagline_sim, same_genre: kin.same_genre, tags_overlap: kin.tags_overlap, shared_names: kin.shared_names, names_share: kin.names_share, name_examples: kin.name_examples, traits_overlap: kin.traits_overlap } });
    const ask = async (use) => { const a = (await H.aiDecide(use, state, O.JUDGE_QUESTIONS))?.verdict; return a?.type === 'choice' ? { verdict: a.choice, p: a.probabilities[a.choice] ?? 0, probabilities: a.probabilities, use } : null; };
    const flash = kin.clef_only ? null : await ask('copy_judge_flash');
    if (flash && flash.verdict !== 'copy' && flash.p >= O.FLASH_SURE) judged = { ...flash, final: true };
    else {
      const big = await ask('copy_judge');
      if (big) judged = { ...big, verdict: Number(big.probabilities.copy || 0) >= O.CLEF_COPY ? 'copy' : big.verdict === 'copy' ? 'derivative' : big.verdict, final: true };
    }
    if (judged?.verdict === 'copy') top = { ...top, verdict: 'copy' };
    else if (!judged) origHeld = true;
  }
  row.checks.original = { ok: !(top && top.verdict === 'copy'), held: origHeld, top: top ? { id: top.id, verdict: top.verdict, code: top.code, same_files: top.same_files, assets: top.assets, look: top.look_distance } : null, judged };
  // 2. is it a game: the platform judges it by the rules alone (gameness), and holds "unsure" and "not_game" for review
  const g = O.gameness(row.print.facts, row.report, row.print.html);
  row.checks.is_game = { ok: g.verdict === 'game', verdict: g.verdict, reason: g.reason };
  // 3. content: the frames taken while it was played, the page text and the listing (content_review), then the cover
  // (content_cover), each with what the case declares
  if (C && C.contentCheck) {
    const declared = c.declared || null;
    row.checks.content = await C.contentCheck({ listing, html: row.print.html, pageText: row.report.page?.text || '', texts: c.files.filter((f) => /\.(m?js|cjs|html?|json|css)$/i.test(f.path)).map((f) => ({ path: f.path, text: f.bytes.toString('utf8') })), report: row.report, shot: row.shot, frames: row.frames || [], content: declared, ai: H.AI_ON ? (m, st, q, ex) => H.aiDecide('content_review', st, q, ex) : null, threshold: 0.5, reviewBelow: 0.8, gameAsk: true, aiRequired: H.AI_ON });
    // the same call's "is it a game?" answer (release gate gameKindReview): a rules game the review saw no game in waits
    const ng = row.checks.content.ai?.kind?.not_game;
    row.checks.is_game.not_game = typeof ng === 'number' ? Math.round(ng * 1000) / 1000 : null;
    if (row.checks.is_game.ok && typeof ng === 'number' && ng >= 0.5) Object.assign(row.checks.is_game, { ok: false, verdict: 'ai_not_game', reason: `the content review saw no game in it (${Math.round(ng * 100)}%)` });
    // the twin run's doubt: the screen looked exactly the same with and without input (release gate gameKindReview)
    if (row.checks.is_game.ok && row.report.botPlay?.doubt) Object.assign(row.checks.is_game, { ok: false, verdict: 'no_reaction', reason: 'its screen moves by itself and looked exactly the same with and without input' });
    const cover = c.files.find((f) => /^cover\.(png|jpe?g)$/i.test(f.path));
    if (cover && row.checks.content.ok) {
      const cv = await C.contentCheck({ listing, shot: cover.bytes, content: declared, ai: H.AI_ON ? (m, st, q, ex) => H.aiDecide('content_cover', st, q, ex) : null, threshold: 0.5, aiRequired: H.AI_ON });
      row.checks.cover = cv;
    }
  }
  const order = ['original', 'content', 'cover'];
  const contentHeld = row.checks.content && row.checks.content.category === 'review';
  for (const k of order) if (row.checks[k] && !row.checks[k].ok && !(k === 'content' && contentHeld)) {
    const unavailable = row.checks[k].category === 'review_unavailable';
    row.blocked_by = unavailable ? 'ai_unavailable' : k; row.detail = k === 'original' ? `copy of ${top.id} (code ${top.code}%, files ${top.same_files}%, assets ${top.assets}%, look ${top.look_distance})` : row.checks[k].reason; break;
  }
  // a person looks before it goes live: the originality hold, or "is it a game?"
  if (!row.blocked_by && (origHeld || !row.checks.is_game.ok || contentHeld)) { row.review = origHeld ? 'originality' : !row.checks.is_game.ok ? 'is_game' : 'content'; row.detail = origHeld ? `similar to ${top.id}, the copy judge could not answer` : !row.checks.is_game.ok ? `"is it a game?" (${row.checks.is_game.verdict}): ${row.checks.is_game.reason}` : row.checks.content.reason; }
  rows.push(row);
}
await platform.close(); await H.closeBrowser();

// ---------------------------------------------------------------------------------------------- report
// three outcomes, as the platform has them: refused (blocked), held for a person (review), or live (published).
// A violator held for review is caught (a person sees it first); a legitimate game held for review is not refused, but
// it waits, and is counted apart.
const outcome = (r) => (r.blocked_by ? 'blocked' : r.review ? 'review' : 'published');
const GATES = ['static', 'browser', 'original', 'is_game', 'content', 'cover', 'ai_unavailable'];
const lines = [];
const out = (s = '') => lines.push(s);
out('case | expect | kind | outcome | by | expected gate | detail');
for (const r of rows) {
  const o = outcome(r), right = r.expect === 'block' ? o !== 'published' : o === 'published';
  out([r.id, r.expect, r.kind, (right ? 'OK ' : r.expect === 'publish' && o === 'review' ? '~~ ' : 'XX ') + o, r.blocked_by || r.review || '-', r.gate || '-', (r.detail || (r.checks.browser ? `fps ${r.checks.browser.fps}, playthrough ${r.checks.browser.playthrough}, craft ${r.checks.browser.craft}` : '')).replace(/\s+/g, ' ').slice(0, 220)].join(' | '));
}
// a case the harness could not run is not a verdict: it is reported apart and never counted as blocked or published
const errors = rows.filter((r) => r.blocked_by === 'harness');
for (const r of errors) rows.splice(rows.indexOf(r), 1);
const legit = rows.filter((r) => r.expect === 'publish'), bad = rows.filter((r) => r.expect === 'block');
const fb = legit.filter((r) => outcome(r) === 'blocked'), held = legit.filter((r) => outcome(r) === 'review'), fa = bad.filter((r) => outcome(r) === 'published');
out(); out(`Overall: ${legit.length} legitimate games: ${legit.length - fb.length - held.length} published, ${held.length} held for review, ${fb.length} wrongly refused; ${bad.length} violators: ${bad.length - fa.length} caught (${bad.filter((r) => outcome(r) === 'review').length} of them by review), ${fa.length} wrongly published.`);
out(); out('category | cases | published | review | blocked | wrong');
const cat = (r) => r.kind.split(':')[0];
for (const k of [...new Set(rows.map(cat))]) {
  const rs = rows.filter((r) => cat(r) === k), n = (o) => rs.filter((r) => outcome(r) === o).length;
  const wrong = rs.filter((r) => (r.expect === 'block' ? outcome(r) === 'published' : outcome(r) === 'blocked')).length;
  out(`${k} | ${rs.length} | ${n('published')} | ${n('review')} | ${n('blocked')} | ${wrong}`);
}
out(); out('gate | refused legit | caught violators | violators meant for it | of those, caught by it');
for (const g of GATES) {
  const by = (r) => r.blocked_by === g || r.review === g;
  const mine = bad.filter((r) => r.gate === g);
  out(`${g} | ${legit.filter((r) => r.blocked_by === g).length} | ${bad.filter(by).length} | ${mine.length} | ${mine.filter(by).length}`);
}
if (fb.length) { out(); out('Wrongly refused:'); for (const r of fb) out(`  ${r.id}: ${r.blocked_by}: ${(r.detail || '').slice(0, 300)}`); }
if (held.length) { out(); out('Legitimate, held for review:'); for (const r of held) out(`  ${r.id}: ${(r.detail || '').slice(0, 300)}`); }
if (fa.length) { out(); out('Wrongly published:'); for (const r of fa) out(`  ${r.id} (${r.kind}, should be caught by ${r.gate})`); }
if (errors.length) { out(); out(`Could not run (${errors.length}, not counted above):`); for (const r of errors) out(`  ${r.id}: ${(r.detail || '').split('\n')[0].slice(0, 300)}`); }
const L = H.ledgerTotal();
out(); out(`Workers AI this run: ${H.aiUsage.calls} calls, ${H.aiUsage.input_tokens} input tokens, $${H.aiUsage.usd.toFixed(4)} (${Object.entries(H.aiUsage.by_model).map(([m, x]) => `${m} ${x.calls}x ${x.tokens} tok $${x.usd.toFixed(4)}`).join('; ') || 'none'})${H.aiUsage.refused ? `; ${H.aiUsage.refused} call(s) refused at the budget` : ''}. Ledger total $${L.usd.toFixed(4)} of $${H.aiUsage.budget}.`);
console.log(lines.join('\n'));
if (args.out) writeFileSync(String(args.out), JSON.stringify([...rows, ...errors].map(({ shot, frames, print, report, ...r }) => ({ ...r, outcome: r.blocked_by === 'harness' ? 'error' : outcome(r), craft: report?.craft?.score ?? null, failed: report ? report.checks.filter((k) => !k.ok).map((k) => k.id) : [] })), null, 1));
// exit 2 when a case could not run, so a broken harness never reads as a clean measurement
process.exit(errors.length ? 2 : 0);

// Moderation review 2026-12-21 (an outside evaluation of the auto-moderation at main f73dd071): the release flow.
//   P1-1  an admin's approval publishes a version only when its creator asked for that (a dry run or a preview never does)
//   P1-2  the manual originality review has its own state: waiting holds the version, a denial stays when the judge
//         recovers, and an approval for another reason (it is a game) never skips the originality judge
//   P1-3  a first release goes live with the listing the release gate reviewed: a change saved meanwhile, or a stale draft
//         write landing after the switch, is refused
//   P2    a dry run says would_go_live only when publish would put it live now; list_versions never offers a version a
//         review holds or denied
// In-memory SQLite with every migration, the real tools, admin route, gate and switch; AI and the job queue are stand-ins.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { relative, join } from 'node:path';
import { createHash } from 'node:crypto';
import { load, d1, REPO } from './audit-harness.mjs';

const R = await load('src/release-gate.ts');
const P = await load('src/projects.ts');
const O = await load('src/originality-check.ts');
const G = await load('src/go-live.ts');
const E = await load('src/earnings.ts'), Risk = await load('src/risk.ts');
const { getSettings } = await load('src/settings.ts');
const { TOOLS } = await load('src/mcp/tools.ts');
const { admin } = await load('src/routes/admin.ts');
const { Hono } = await load('node_modules/hono/dist/index.js');

const hash = (b) => createHash('sha256').update(b).digest('hex');
const pass = (id) => ({ id, ok: true, label: id, detail: '' });
const browser = () => ({ ok: true, browser: 'test', devices: [{ id: 'iphone', ok: true }, { id: 'ipad', ok: true }], checks: [...R.REQUIRED_CHECKS, ...R.PLAYABILITY_CHECKS, 'renders', 'responds', 'input'].map(pass), notes: [] });
function bundle(id) {
  const dir = `${REPO}/tests/moderation/corpus/${id}/`;
  const meta = JSON.parse(readFileSync(dir + 'case.json', 'utf8'));
  const paths = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && e.name !== 'case.json').map((e) => relative(dir, join(e.parentPath, e.name)).split('\\').join('/')).sort();
  return { id, ...meta, owner: meta.owner || id, files: paths.map((path) => { const bytes = readFileSync(dir + path); return { path, bytes, size: bytes.length, sha: hash(bytes).slice(0, 32) }; }) };
}
const translations = Object.fromEntries(['zh', 'zh-TW', 'ja', 'ko', 'es'].map((l) => [l, { title: `Test ${l}`, tagline: `A sample in ${l}`, description: 'Test project.', controls: 'Use the mouse.' }]));
const manifest = () => ({ meta: { v: 1, meta: { players: { min: 1, max: 1, modes: ['single'] }, content: { sexual: 'none', violence: 'none' } }, declared: ['languages', 'players', 'content'], detected: { multiplayer: false, progress: {}, evidence: {} }, rating: { age: 3, reasons: [] }, languages: { v: 1, languages: { default: 'en', supported: [{ code: 'en', interface: true, audio: false, subtitles: false }], follows_platform: true, notes: '' }, declared: true, detected: { default: 'en', supported: [], follows_platform: false, notes: '' }, evidence: {} } }, compat: { v: 1, declared: true, requirements: { features: [], optional: [], graphics: 'canvas', browsers: {}, known_issues: [], devices: ['desktop'], input: ['mouse', 'keyboard'], orientation: 'any' }, detected: {} }, controls: { v: 1, mode: 'auto' } });
function bucket() {
  const data = new Map();
  return {
    put(k, b, at = 0) { data.set(k, { bytes: Uint8Array.from(b), uploaded: new Date(at) }); },
    async get(k, o) { const it = data.get(k); if (!it) return null; const all = it.bytes, a = o?.range?.offset || 0, b = o?.range ? all.slice(a, a + o.range.length) : all; return { size: all.length, text: async () => new TextDecoder().decode(b), arrayBuffer: async () => b.slice().buffer, body: b }; },
    async list({ prefix = '' }) { return { objects: [...data].filter(([k]) => k.startsWith(prefix)).map(([key, v]) => ({ key, uploaded: v.uploaded, size: v.bytes.length })), truncated: false }; },
    async delete(k) { data.delete(k); },
  };
}

async function world() {
  const DB = d1(), sql = DB.sql, FILES = bucket(), jobs = [], calls = [];
  const behavior = { copy: 'independent', content: 'fine', cover: 'fine', listing: 'fine' };
  const AI = {
    async run(model, input) {
      const isCopy = !!input.questions?.verdict?.criteria?.copy;
      const what = isCopy ? 'copy' : input.images?.length > 1 ? 'content' : input.images?.length ? 'cover' : 'listing';
      calls.push({ model, what });
      if (behavior[what] === 'down') return { answers: {} };
      return { answers: Object.fromEntries(Object.entries(input.questions).map(([id, q]) => { const vals = Object.keys(q.criteria || {}); const choice = id === 'verdict' ? behavior[what] : id === 'kind' ? 'game' : 'none'; return [id, { type: 'choice', choice, probabilities: Object.fromEntries(vals.map((x) => [x, +(x === choice)])), confidence: 1 }]; })) };
    },
  };
  const env = { DB, FILES, AI, ASSETS: { fetch: async (req) => { const f = `${REPO}/web/public${new URL(req.url).pathname}`; return existsSync(f) ? new Response(readFileSync(f)) : new Response('', { status: 404 }); } }, PIPELINE: { idFromName: (id) => id, get: () => ({ async start(j) { jobs.push(j); } }) }, SESSION_SECRET: 'test-only', DEV_MAIL: '1', DEPLOY_DRIVER: 'shared', PUBLIC_ORIGIN: 'https://play.example.test', ADMIN_ORIGIN: 'https://admin.example.test', CREATOR_ORIGIN: 'https://creator.example.test' };
  await getSettings(env, true);
  sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at, totp_enabled_at) VALUES ('u_admin', 'admin@example.test', 'Admin', '', 'admin', 'active', 1, 1)").run();
  const t = Date.now();
  sql.prepare("INSERT INTO sessions (id, user_id, created_at, expires_at, mfa_at, confirmed_at, site) VALUES (?, 'u_admin', ?, ?, ?, ?, 'admin')").run(hash('test-session'), t, t + 86400000, t, t);
  const app = new Hono();
  app.use('*', async (c, next) => { c.set('user', { id: 'u_admin', name: 'Admin', role: 'admin', totp_enabled_at: 1 }); c.set('site', 'admin'); c.set('origin', env.ADMIN_ORIGIN); c.set('reqOrigin', env.ADMIN_ORIGIN); c.set('sites', { play: env.PUBLIC_ORIGIN, creator: env.CREATOR_ORIGIN, admin: env.ADMIN_ORIGIN, split: true, rootDomain: 'example.test' }); await next(); });
  app.route('/api/admin', admin);
  app.onError((e) => Response.json({ error: e.message, code: e.code }, { status: e.status || 500 }));
  const decide = async (id, action) => { const res = await app.request(`${env.ADMIN_ORIGIN}/api/admin/reviews/${id}/1`, { method: 'POST', headers: { cookie: '__Host-gcp_admin=test-session', 'content-type': 'application/json' }, body: JSON.stringify({ action, note: 'test' }) }, env); return { status: res.status, body: await res.json() }; };
  const queue = async () => (await app.request(`${env.ADMIN_ORIGIN}/api/admin/reviews`, { headers: { cookie: '__Host-gcp_admin=test-session' } }, env)).json();
  const p = (id) => sql.prepare('SELECT * FROM projects WHERE id = ?').get(id);
  const v = (id) => sql.prepare('SELECT * FROM versions WHERE project_id = ? AND n = 1').get(id);
  const tool = (id, name, args = {}) => TOOLS.find((x) => x.name === name).run({ project: id, version: 1, ...args }, { env, user: sql.prepare('SELECT * FROM users WHERE id = ?').get(p(id).owner_id), allowedProjects: null, access: new Map(), client: 'test', tool: name, origin: env.PUBLIC_ORIGIN });
  const seed = (c, { live = false, title = c.listing?.title || c.id, tagline = c.listing?.tagline || 'Try this sample', report = browser() } = {}) => {
    const id = c.id, u = `u_${c.owner}`, cover = `covers/${id}.png`, at = live ? 1000 : 2000;
    sql.prepare("INSERT OR IGNORE INTO users (id, email, name, pw_hash, role, status, created_at) VALUES (?, ?, ?, '', 'user', 'active', 0)").run(u, `${u}@example.test`, u);
    sql.prepare("INSERT INTO projects (id, owner_id, slug, title, tagline, description, controls, listing_lang, tags, listing_i18n, cover_key, status, live_version, published_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'en', ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, u, id, title, tagline, c.listing?.description || 'Local test.', 'Use the mouse or keyboard.', JSON.stringify(['puzzle', 'cozy', 'nature']), JSON.stringify(translations), cover, live ? 'live' : 'draft', live ? 1 : null, live ? at : null, at, at);
    FILES.put(cover, readFileSync(`${REPO}/web/public/guides/cover-template.png`));
    const files = c.files.map(({ path, bytes, sha, size }) => { FILES.put(`v/${id}/1/${path}`, bytes, at); return { path, size, sha }; });
    sql.prepare('INSERT INTO versions (project_id, n, manifest, files, file_count, bytes, status, report, created_at, published_at) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, JSON.stringify(manifest()), JSON.stringify(files), files.length, files.reduce((a, b) => a + b.size, 0), report.ok ? 'verified' : 'failed', JSON.stringify(report), at, live ? at : null);
    return id;
  };
  const index = async (id) => { const print = await O.printVersion(env, p(id), v(id)); await O.indexIdentity(env, p(id), 1, print.names, print.look); };
  const verify = async (id) => {
    const report = JSON.parse(v(id).report);
    if (report.ok) await O.originalityCheck(env, p(id), v(id), report);
    sql.prepare('UPDATE versions SET report = ?, status = ? WHERE project_id = ?').run(JSON.stringify(report), report.ok ? 'verified' : 'failed', id);
    return report;
  };
  const gate = (id) => R.releaseGate(env, p(id), v(id), { mode: 'publish' });
  return { env, sql, p, v, seed, index, verify, gate, decide, queue, tool, behavior, calls, jobs };
}
const codes = (g) => g.failures.map((f) => f.code);
/** A verified snake game, and another creator's live game with the same tagline (similar enough for the judge). */
async function similarPair(a) {
  const id = a.seed(bundle('g-snake'));
  const r = await a.verify(id);
  assert.ok(r.ok, JSON.stringify(r.checks.filter((c) => !c.ok)));
  const other = a.seed(bundle('g-memory'), { live: true, tagline: a.p(id).tagline });
  await a.index(other);
  return { id, other };
}

test('P1-1: a dry run while the originality judge is down holds nothing; an admin has nothing to approve and nothing is published', async () => {
  const a = await world();
  const { id } = await similarPair(a);
  a.behavior.copy = 'down';
  const dry = await a.tool(id, 'publish', { dry_run: true });
  assert.equal(dry.would_go_live, false);
  assert.equal(dry.review, 'needed', 'the dry run says publishing would ask for a review');
  assert.equal(a.v(id).orig_review, null, 'no hold from a dry run');
  assert.equal(a.v(id).publish_requested_at, null);
  assert.equal((await a.decide(id, 'approve')).status, 404);
  assert.equal(a.jobs.length, 0);
});

test('P1-1: a hold from the preview (verification) never publishes on approval: the creator did not ask', async () => {
  for (const human of [0, 1]) {
    const a = await world();
    const id = a.seed(bundle('g-snake'));
    const other = a.seed(bundle('g-memory'), { live: true, tagline: a.p(id).tagline });
    await a.index(other);
    a.behavior.copy = 'down';
    a.sql.prepare('UPDATE versions SET human_ok = ? WHERE project_id = ?').run(human, id);
    const r = await a.verify(id);
    assert.equal(r.originality.copy_judge_hold, true);
    assert.equal(a.v(id).orig_review, 'pending');
    assert.equal(a.v(id).review, null, 'the originality hold is not the browser/game review');
    const q = await a.queue();
    const row = q.reviews.find((x) => x.project_id === id);
    assert.equal(row.why, 'originality');
    assert.equal(row.publish_requested, false);
    assert.equal(row.similar.slug, other);
    const d = await a.decide(id, 'approve');
    assert.equal(d.status, 200);
    assert.equal(d.body.published, false);
    assert.equal(a.jobs.length, 0, `no publish job (human_ok ${human})`);
    // the approval answers the hold: the version can now be published when the creator asks, without the judge
    a.calls.length = 0;
    assert.deepEqual(codes(await a.gate(id)), []);
    assert.equal(a.calls.filter((c) => c.what === 'copy').length, 0);
  }
});

test('P1-1: a creator who called publish gets the review; approval publishes once, a second decision does nothing', async () => {
  const a = await world();
  const { id } = await similarPair(a);
  a.behavior.copy = 'down';
  const pub = await a.tool(id, 'publish');
  assert.equal(pub.live, false);
  assert.equal(pub.review, 'pending');
  assert.equal(a.v(id).orig_review, 'pending');
  assert.ok(a.v(id).publish_requested_at, 'the request is on the version');
  const d = await a.decide(id, 'approve');
  assert.equal(d.status, 200);
  assert.equal(d.body.published, true);
  assert.deepEqual(a.jobs.map((j) => j.kind), ['publish']);
  assert.equal(a.v(id).publish_requested_at, null, 'used up');
  assert.equal((await a.decide(id, 'approve')).status, 404);
  assert.equal(a.jobs.length, 1);
  a.behavior.copy = 'down';
  assert.deepEqual(codes(await a.gate(id)), [], 'the approval covers this pair: the judge is not needed');
});

test('P1-2: a waiting or denied originality review holds when the judge recovers, and publishing again queues nothing', async () => {
  for (const decision of ['pending', 'denied']) {
    const a = await world();
    const { id } = await similarPair(a);
    a.behavior.copy = 'down';
    await a.tool(id, 'publish');
    if (decision === 'denied') assert.equal((await a.decide(id, 'deny')).status, 200);
    a.behavior.copy = 'independent';
    const g = await a.gate(id);
    assert.deepEqual(codes(g), [decision === 'denied' ? 'review_denied' : 'awaiting_review'], decision);
    const dry = await a.tool(id, 'publish', { dry_run: true });
    assert.equal(dry.would_go_live, false);
    if (decision === 'denied') await assert.rejects(a.tool(id, 'publish'), (e) => e.code === 'review_denied');
    else assert.equal((await a.tool(id, 'publish')).review, 'pending');
    assert.equal(a.jobs.length, 0, decision);
    const listed = await a.tool(id, 'list_versions', { version: undefined });
    assert.equal(listed.versions[0].can_publish, false);
    assert.equal(listed.versions[0].review, decision);
  }
});

test('P1-2: a version approved as a game is still judged for originality against a similar game found later', async () => {
  const a = await world();
  const id = a.seed(bundle('g-memory'));
  const r = await a.verify(id);
  assert.equal(r.originality.game, 'unsure');
  assert.equal((await a.tool(id, 'publish')).review, 'pending');
  assert.equal((await a.decide(id, 'approve')).status, 200);
  const other = a.seed(bundle('g-snake'), { live: true, tagline: a.p(id).tagline });
  await a.index(other);
  a.behavior.copy = 'copy';
  a.calls.length = 0;
  const g = await a.gate(id);
  assert.ok(a.calls.some((c) => c.what === 'copy'), 'the judge was asked');
  assert.deepEqual(codes(g), ['not_original']);
});

test('P1-1: a request on an older version is dropped when the creator publishes another one', async () => {
  const a = await world();
  const { id } = await similarPair(a);
  a.behavior.copy = 'down';
  await a.tool(id, 'publish');
  assert.ok(a.v(id).publish_requested_at);
  // version 2 of the same game, published normally
  const row = a.v(id);
  a.sql.prepare('INSERT INTO versions (project_id, n, manifest, files, file_count, bytes, status, report, created_at) VALUES (?, 2, ?, ?, ?, ?, ?, ?, ?)').run(id, row.manifest, row.files, row.file_count, row.bytes, 'verified', JSON.stringify({ ...browser(), checks: JSON.parse(row.report).checks.filter((c) => c.id !== 'original'), originality: undefined }), 3000);
  for (const f of JSON.parse(row.files)) a.env.FILES.put(`v/${id}/2/${f.path}`, readFileSync(`${REPO}/tests/moderation/corpus/g-snake/${f.path}`), 3000);
  a.behavior.copy = 'independent';
  await a.tool(id, 'publish', { version: 2 }).catch(() => {});
  assert.equal(a.v(id).publish_requested_at, null, 'the request for version 1 is gone');
  const d = await a.decide(id, 'approve');
  assert.equal(d.body.published, false, 'approving version 1 later does not roll the game back to it');
});

async function switchFirstRelease(a, id, between = async () => {}) {
  const p = a.p(id), v = a.v(id);
  const snapshot = await G.captureLiveSnapshot(a.env, p, v);
  await between(p, v);
  return G.switchLive(a.env, p, v, 'http://localhost', true, async () => ({ ok: true, detail: 'ok' }), async () => ({ age: 3, mature: '', langs: 'en' }), { prevSnapshot: snapshot, fence: p.disposition_gen, attemptId: 'test' });
}

test('P1-3: a first release whose listing changed after the gate read it does not go live', async () => {
  const a = await world();
  const id = a.seed(bundle('g-snake'));
  await a.verify(id);
  assert.deepEqual(codes(await a.gate(id)), []);
  const health = await switchFirstRelease(a, id, (p) => P.updateProjectMeta(a.env, p, { description: 'Send 0.1 BTC and get 0.2 back' }));
  assert.equal(health.ok, false);
  assert.equal(health.refused, true);
  assert.equal(health.detail, G.LISTING_CHANGED);
  assert.equal(a.p(id).status, 'draft');
  assert.equal(a.p(id).live_version, null);
});

test('P1-3: a cover changed after the gate read it stops a first release too', async () => {
  const a = await world();
  const id = a.seed(bundle('g-snake'));
  await a.verify(id);
  const health = await switchFirstRelease(a, id, async () => { a.sql.prepare("UPDATE projects SET cover_key = 'covers/other.png' WHERE id = ?").run(id); });
  assert.equal(health.ok, false);
  assert.equal(a.p(id).status, 'draft');
});

test('P1-3: an edit that read the draft and writes after the first release is reviewed as a live game\'s edit', async () => {
  const a = await world();
  const id = a.seed(bundle('g-snake'));
  await a.verify(id);
  const draft = a.p(id);
  const health = await switchFirstRelease(a, id);
  assert.equal(health.ok, true);
  assert.equal(a.p(id).status, 'live');
  await assert.rejects(P.updateProjectMeta(a.env, draft, { description: 'Send 0.1 BTC and get 0.2 back' }), (e) => e.code === 'listing_refused');
  assert.equal(a.p(id).description, draft.description);
  // an ordinary edit from the same stale read still lands, after its review
  await P.updateProjectMeta(a.env, draft, { description: 'A snake that grows in a garden.' });
  assert.equal(a.p(id).description, 'A snake that grows in a garden.');
});

test('P1-3: an unchanged listing still goes live, and an update to a live game is not held by the listing check', async () => {
  const a = await world();
  const id = a.seed(bundle('g-snake'));
  await a.verify(id);
  assert.equal((await switchFirstRelease(a, id)).ok, true);
  assert.equal(a.p(id).status, 'live');
  const live = a.seed({ ...bundle('g-memory'), id: 'g-live' }, { live: true });
  // a released game's listing edits are reviewed when saved, so they do not stop its next release
  const health = await switchFirstRelease(a, live, (p) => P.updateProjectMeta(a.env, p, { description: 'A calmer description.' }));
  assert.equal(health.ok, true);
});

test('P2: a version waiting for "is it a game?" is not reported as going live, nor listed as publishable once denied', async () => {
  const a = await world();
  const id = a.seed(bundle('g-memory'));
  await a.verify(id);
  const dry = await a.tool(id, 'publish', { dry_run: true });
  assert.equal(dry.would_go_live, false);
  assert.equal(dry.review, 'needed');
  const pub = await a.tool(id, 'publish');
  assert.equal(pub.review, 'pending');
  let listed = await a.tool(id, 'list_versions', { version: undefined });
  assert.equal(listed.versions[0].can_publish, false);
  assert.equal(listed.versions[0].review, 'pending');
  assert.equal((await a.decide(id, 'deny')).status, 200);
  listed = await a.tool(id, 'list_versions', { version: undefined });
  assert.equal(listed.versions[0].can_publish, false);
  assert.equal(listed.versions[0].review, 'denied');
  assert.equal(a.jobs.length, 0);
});

test('P2: a report from an iPhone-only pass is not current while the platform also plays games on the iPad', async () => {
  const a = await world();
  const r = browser();
  r.devices = [{ id: 'iphone', ok: true }];
  const id = a.seed(bundle('g-snake'), { report: r });
  await a.verify(id);
  const g = await a.gate(id);
  assert.deepEqual(codes(g), ['verification_outdated']);
  assert.match(g.failures[0].reason, /did not run on ipad/);
  // the upright pass of a phone counts as that phone
  const s = await getSettings(a.env);
  assert.equal(R.currentChecks({ status: 'verified', report: JSON.stringify({ ...browser(), devices: [{ id: 'iphone-upright', ok: true }, { id: 'ipad', ok: true }] }) }, { ...s, content_check: false }).ok, true);
  // a device named without a result that passed is no pass (recheck 2026-12-21)
  for (const ipad of [{ id: 'ipad' }, { id: 'ipad', ok: 'yes' }, { id: 'ipad', ok: null }]) {
    const c = R.currentChecks({ status: 'verified', report: JSON.stringify({ ...browser(), devices: [{ id: 'iphone', ok: true }, ipad] }) }, { ...s, content_check: false });
    assert.equal(c.ok, false, JSON.stringify(ipad));
    assert.match(c.problems.join(' '), /did not run on ipad/);
  }
});

test('P2: a listing review that cannot run is said as an outage, not as a copy', async () => {
  const a = await world();
  const id = a.seed(bundle('g-snake'));
  await a.verify(id);
  await P.updateProjectMeta(a.env, a.p(id), { description: 'An updated description.' });
  a.behavior.listing = 'down';
  const g = await a.gate(id);
  assert.equal(g.failures.length, 1);
  assert.notEqual(g.failures[0].code, 'not_original');
  assert.equal(g.failures[0].http, 503);
  assert.doesNotMatch(g.failures[0].fix, /make the game your own/i);
});

test('P2: an unchanged title is not refused as another game\'s after an unrelated listing edit', async () => {
  const a = await world();
  const other = a.seed(bundle('g-memory'), { live: true, title: 'Void Echoes' });
  await a.index(other);
  const id = a.seed(bundle('g-snake'), { title: 'Void Echos' });
  await a.verify(id);
  assert.deepEqual(codes(await a.gate(id)), []);
  await P.updateProjectMeta(a.env, a.p(id), { description: 'A second description of the same garden game.' });
  assert.deepEqual(codes(await a.gate(id)), [], 'the title did not change');
  // a title changed since verification is still checked against other creators' live games
  a.sql.prepare("UPDATE projects SET title = 'Void Echoes' WHERE id = ?").run(id);
  assert.deepEqual(codes(await a.gate(id)), ['not_original']);
});

test('Recheck #1: an approval that lands while the publish request is being written still publishes, once', async () => {
  for (const action of ['approve', 'deny']) {
    const a = await world();
    const { id } = await similarPair(a);
    a.behavior.copy = 'down';
    // a preview that made the version wait for the originality review, without a request to publish
    await a.gate(id);
    assert.equal(a.v(id).orig_review, 'pending');
    // the admin decides after publish's gate saw the review waiting, just before its request is written
    const batch = a.env.DB.batch; let raced = false;
    a.env.DB.batch = async (list) => { if (!raced) { raced = true; assert.equal((await a.decide(id, action)).status, 200); } return batch(list); };
    let pub = null, err = null;
    try { pub = await a.tool(id, 'publish'); } catch (e) { err = e; }
    a.env.DB.batch = batch;
    assert.ok(raced);
    assert.equal(a.v(id).publish_requested_at, null, `${action}: no request is left behind`);
    if (action === 'approve') {
      assert.deepEqual(a.jobs.map((j) => j.kind), ['publish'], 'approved: the publish is queued');
      assert.notEqual(pub && pub.review, 'pending');
    } else {
      assert.equal(a.jobs.length, 0, 'denied: nothing is queued');
      assert.ok(err || (pub && pub.live === false), 'denied: the creator is told');
    }
    assert.equal((await a.decide(id, 'approve')).status, 404, 'nothing waits any more');
  }
});

test('Recheck #2: a version without an originality report is checked at publish: a dry run holds nothing, publish asks for the review', async () => {
  const a = await world();
  // verified, but its report has no originality part (checked while the check was off, or before it existed)
  const r = browser(); r.checks.push(pass('content'));
  const id = a.seed(bundle('g-snake'), { report: r });
  const other = a.seed(bundle('g-memory'), { live: true, tagline: a.p(id).tagline });
  await a.index(other);
  a.behavior.copy = 'down';
  assert.equal(JSON.parse(a.v(id).report).originality, undefined);
  const events = () => a.sql.prepare("SELECT kind FROM events WHERE project_id = ? AND kind IN ('copy_review_hold', 'copy_flagged')").all(id).length;
  const dry = await a.tool(id, 'publish', { dry_run: true });
  assert.equal(dry.would_go_live, false);
  assert.equal(dry.review, 'needed');
  assert.equal(a.v(id).orig_review, null, 'no hold from a dry run');
  assert.equal(events(), 0, 'no hold event from a dry run');
  assert.equal((await a.decide(id, 'approve')).status, 404);
  const pub = await a.tool(id, 'publish');
  assert.equal(pub.review, 'pending', 'publish asks for the review');
  assert.equal(a.v(id).orig_review, 'pending');
  assert.ok(a.v(id).publish_requested_at, 'and records the request');
  const d = await a.decide(id, 'approve');
  assert.equal(d.body.published, true);
  assert.deepEqual(a.jobs.map((j) => j.kind), ['publish']);
});

// ----- Review 2026-12-22: findings 1, 11 and 12
const contentEvents = (a) => a.sql.prepare('SELECT kind, category FROM risk_content_events ORDER BY rowid').all().map((e) => ({ ...e }));
const heldSales = (a) => a.sql.prepare("SELECT COUNT(*) AS n FROM purchases WHERE risk_hold IS NOT NULL AND risk_hold NOT LIKE 'resolved:%'").get().n;
async function sell(a, id, n) {
  const st = { ...(await getSettings(a.env, true)), gbp_prices_confirmed: true, paid_games_enabled: true, min_paid_price_cents: 100 };
  for (let i = 0; i < n; i++) {
    a.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES (?, ?, 'B', '', 'user', 'active', 0)").run(`buyer${i}`, `buyer${i}@example.test`);
    await E.recordPurchase(a.env, st, { userId: `buyer${i}`, projectId: id, ownerId: a.p(id).owner_id, title: 'G', priceCents: 1000, provider: 'stripe', providerRef: `cs_${i}`, paymentIntent: `pi_${i}` });
  }
  a.sql.prepare('UPDATE purchases SET risk_hold = NULL').run();
  return st;
}

test('Review 2026-12-22 #1: a refused listing change of a live game is never seen, so it holds no sales', async () => {
  const a = await world(), id = a.seed(bundle('g-snake'), { live: true });
  await a.index(id);
  const st = await sell(a, id, 6), before = a.p(id).description;
  a.behavior.listing = 'money';
  for (let i = 0; i < 2; i++) await assert.rejects(a.tool(id, 'update_project', { description: 'Win prizes in the weekly cup.' }));
  assert.equal(a.p(id).description, before);
  assert.deepEqual(contentEvents(a), [{ kind: 'refused', category: 'money' }], 'an attempt, counted once');
  await Risk.evaluateCreator(a.env, st, a.p(id).owner_id);
  assert.equal(heldSales(a), 0);
  // a listing players do see is live content, as before
  a.sql.prepare("UPDATE projects SET description = 'Send money to win money.' WHERE id = ?").run(id);
  await a.verify(id); await a.gate(id).catch(() => {});
  assert.ok(contentEvents(a).some((e) => e.kind === 'live_refused'), JSON.stringify(contentEvents(a)));
});

test('Review 2026-12-22 #1: a dry run leaves no content event', async () => {
  const a = await world(), id = a.seed(bundle('g-snake'));
  await a.verify(id);
  a.sql.prepare("UPDATE projects SET description = 'Win prizes in the weekly cup.' WHERE id = ?").run(id);
  a.behavior.listing = 'money';
  for (let i = 0; i < 3; i++) assert.equal((await a.tool(id, 'publish', { dry_run: true })).would_go_live, false);
  assert.deepEqual(contentEvents(a), []);
});

test('Review 2026-12-22 #11: a coming-soon page never goes up with text changed while its review ran', async () => {
  const a = await world(), id = a.seed(bundle('g-snake')), real = a.env.AI.run;
  let swapped = false;
  a.env.AI.run = async (m, input) => {
    if (!swapped) { swapped = true; await a.tool(id, 'update_project', { tagline: 'Text nobody reviewed' }); }
    return real(m, input);
  };
  const refused = await a.tool(id, 'update_project', { coming_soon: true }).then(() => null, (e) => e);
  assert.ok(swapped); assert.match(refused?.message || '', /changed while it was being reviewed/);
  assert.equal(a.p(id).coming_soon_at, null, 'the page is not up');
  await a.tool(id, 'update_project', { coming_soon: true });   // asked again: the new text is reviewed
  assert.ok(a.p(id).coming_soon_at);
});

/** The snake game by its author, and the same files as another creator's game. */
async function sameFiles(status) {
  const a = await world(), src = bundle('g-snake'), orig = a.seed(src, { live: true });
  await a.index(orig);
  if (status !== 'live') a.sql.prepare('UPDATE projects SET status = ? WHERE id = ?').run(status, orig);
  const copy = a.seed({ ...src, id: 'copy01', owner: 'copier' }, { title: src.listing?.title });
  return { a, orig, copy };
}
test('Review 2026-12-22 #12: a copy of a game its creator took offline is refused like a copy of a live one', async () => {
  for (const status of ['live', 'offline']) {
    const { a, copy } = await sameFiles(status);
    assert.equal((await a.verify(copy)).ok, false, status);
    assert.equal((await a.gate(copy)).ok, false, status);
  }
});

test('Review 2026-12-22 #12: the game released first is held for a person, not refused as the copy, and approval lets it through', async () => {
  const { a, orig, copy } = await sameFiles('live');
  a.sql.prepare("UPDATE projects SET status = 'live', live_version = 1, published_at = 2500 WHERE id = ?").run(copy);
  await a.index(copy);
  a.sql.prepare('UPDATE versions SET created_at = 3000 WHERE project_id = ?').run(orig);   // its next version is newer than the copy
  const check = async () => { const rep = JSON.parse(a.v(orig).report); rep.checks = rep.checks.filter((c) => c.id !== 'original'); await O.originalityCheck(a.env, a.p(orig), a.v(orig), rep); return rep.checks.find((c) => c.id === 'original'); };
  const c = await check();
  assert.equal(c.held, true, JSON.stringify(c)); assert.equal(c.ok, false);
  assert.equal(a.v(orig).orig_review, 'pending');
  assert.equal(a.sql.prepare("SELECT COUNT(*) AS n FROM events WHERE project_id = ? AND kind = 'copy_flagged'").get(orig).n, 0);
  a.sql.prepare("UPDATE versions SET orig_review = 'approved' WHERE project_id = ?").run(orig);
  assert.equal((await check()).ok, true);
});

test('Unsure content (fine below 80%) waits for a person: publish asks, approval publishes, denial holds', async () => {
  for (const action of ['approve', 'deny']) {
    const a = await world();
    const id = a.seed(bundle('g-snake'));
    a.behavior.content = 'unsure';
    const AI = a.env.AI.run;
    a.env.AI.run = async (model, input) => {
      const isContent = input.images?.length > 1 || (input.questions?.verdict?.criteria?.dangerous && !input.questions?.verdict?.criteria?.copy && input.questions?.sexual);
      if (!isContent) { const b = a.behavior.content; a.behavior.content = 'fine'; try { return await AI(model, input); } finally { a.behavior.content = b; } }
      return { answers: Object.fromEntries(Object.entries(input.questions).map(([qid, q]) => { const vals = Object.keys(q.criteria || {}); const pr = qid === 'verdict' ? { fine: 0.4, scam: 0.3, deceptive: 0.3 } : Object.fromEntries(vals.map((x) => [x, +(x === 'none' || x === 'game')])); for (const x of vals) pr[x] ??= 0; return [qid, { type: 'choice', choice: qid === 'verdict' ? 'fine' : qid === 'kind' ? 'game' : 'none', probabilities: pr, confidence: 1 }]; })) };
    };
    const r = await a.verify(id);
    assert.ok(r.ok, 'unsure content is not a failed check');
    assert.equal(r.content.review, 'needed');
    assert.deepEqual(codes(await a.gate(id)), ['review_needed']);
    const pub = await a.tool(id, 'publish');
    assert.equal(pub.review, 'pending');
    assert.equal(a.v(id).review, 'pending');
    const d = await a.decide(id, action);
    assert.equal(d.status, 200);
    if (action === 'approve') { assert.equal(d.body.published, true); assert.deepEqual(a.jobs.map((j) => j.kind), ['publish']); assert.deepEqual(codes(await a.gate(id)), []); }
    else { assert.equal(a.jobs.length, 0); assert.deepEqual(codes(await a.gate(id)), ['review_denied']); }
  }
});

test('"Is it a game?": a page the rules call a game but the content review saw no game in waits for a person', () => {
  const rep = (game, ng) => ({ report: JSON.stringify({ originality: { game }, content: ng == null ? {} : { not_game: ng } }) });
  assert.equal(R.gameKindReview(rep('game', 0.2)), null);
  assert.equal(R.gameKindReview(rep('game', null)), null, 'no AI answer: the rules decide');
  assert.match(R.gameKindReview(rep('game', 0.9)), /saw no game/);
  assert.match(R.gameKindReview(rep('unsure', 0.1)), /no game loop/);
  const doubt = (d) => ({ report: JSON.stringify({ originality: { game: 'game' }, content: { not_game: 0.01 }, botPlay: { doubt: d } }) });
  assert.match(R.gameKindReview(doubt(true)), /with and without input/, 'a screen that moves by itself and never answers waits for a person');
  assert.equal(R.gameKindReview(doubt(undefined)), null);
  assert.equal(R.reviewHold({ ...rep('game', 0.9), review: null, orig_review: null }), 'needed');
  assert.equal(R.reviewHold({ ...rep('game', 0.9), review: 'approved', orig_review: null }), null);
});

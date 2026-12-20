// The release gate (src/release-gate.ts): every platform requirement is checked on the server before a version goes
// live, for every path that leads there, with readable reasons, admin waivers only where a verifier can be wrong, and
// rollbacks of versions that were live before kept working. Real migrations, in-memory SQLite, an in-memory bucket.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';
import { createHash } from 'node:crypto';
import { readApiSources } from './helpers/read-api-sources.mjs';

register('./ts-hook.mjs', import.meta.url);
const { releaseGate, gateError, gateText, currentChecks, waive, unwaive, noteWaivers, recordGate, storedGate, RULES, RULESET, REQUIRED_CHECKS, PLAYABILITY_CHECKS } = await import('../src/release-gate.ts');
const { SETTING_DEFS } = await import('../src/settings.ts');

const read = (f) => readFileSync(new URL('../' + f, import.meta.url), 'utf8');
function d1() {
  const sql = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(f, dir), 'utf8'));
  const stmt = (q, args = []) => ({
    bind: (...a) => stmt(q, a),
    first: async () => sql.prepare(q).get(...args) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...args) }),
    run: async () => { const r = sql.prepare(q).run(...args); return { meta: { changes: Number(r.changes) } }; },
  });
  const batch = async (list) => { const out = []; for (const s of list) out.push(await s.run()); return out; };
  return { prepare: (q) => stmt(q), batch, sql };
}
function bucket() {
  const m = new Map();
  return {
    m,
    put: (key, data, uploaded = 1000) => {
      const bytes = data instanceof Uint8Array ? data : new TextEncoder().encode(String(data));
      m.set(key, { bytes, size: bytes.byteLength, uploaded: new Date(uploaded) });
    },
    async get(key) {
      const o = m.get(key);
      return o ? { text: async () => new TextDecoder().decode(o.bytes), arrayBuffer: async () => o.bytes.slice().buffer, body: o.bytes } : null;
    },
    async list({ prefix = '' } = {}) { return { objects: [...m.entries()].filter(([k]) => k.startsWith(prefix)).map(([key, o]) => ({ key, size: o.size, uploaded: o.uploaded })), truncated: false }; },
  };
}
const pngBytes = (w, h) => {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const dv = new DataView(b.buffer);
  dv.setUint32(16, w); dv.setUint32(20, h);
  return b;
};

const defaults = Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v]));
const S = { ...defaults, metadata_required: false };
const ok = (id) => ({ id, ok: true, label: id, detail: '' });
const FULL = { ok: true, browser: 'cloudflare-browser-rendering', devices: [{ id: 'iphone', ok: true }, { id: 'ipad', ok: true }], checks: [...REQUIRED_CHECKS, ...PLAYABILITY_CHECKS, 'renders', 'input', 'responds', 'original', 'is_game', 'content'].map(ok), originality: {} };
const sha32 = (t) => createHash('sha256').update(t).digest('hex').slice(0, 32);
const FILES = [{ path: 'index.html', size: 5, sha: sha32('<p>x<') }];
const MANIFEST = { compat: { requirements: { input: ['keyboard', 'mouse', 'touch'], devices: ['desktop', 'tablet', 'mobile'], orientation: 'landscape' } }, controls: { mode: 'auto' } };

function world({ report = FULL, status = 'verified', project = {}, user = {}, version = {} } = {}) {
  const DB = d1(), FILESB = bucket();
  const creator = user.creator ?? 1;
  const plan = user.creator_plan !== undefined ? user.creator_plan : (creator ? 'lifetime' : null);
  const until = user.creator_until ?? null;
  DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, creator, creator_plan, creator_until, status, created_at) VALUES ('u1', 'm@x', 'Maker', '', ?, ?, ?, ?, 0)").run(creator, plan, until, user.status ?? 'active');
  const p = { id: 'g1', owner_id: 'u1', slug: 'bloom', title: 'Bloom', status: 'draft', price_cents: 0, live_version: null, open_implementation: 0, tags: '["fantasy","cozy"]', ...project };
  DB.sql.prepare('INSERT INTO projects (id, owner_id, slug, title, status, price_cents, live_version, open_implementation, tags, removed_reason, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0)').run(p.id, p.owner_id, p.slug, p.title, p.status, p.price_cents, p.live_version, p.open_implementation, p.tags, p.removed_reason ?? null);
  const v = { project_id: 'g1', n: 3, manifest: JSON.stringify(MANIFEST), files: JSON.stringify(FILES), file_count: 1, bytes: 5, status, report: JSON.stringify(report), human_ok: 0, created_at: 2000, published_at: null, ...version };
  DB.sql.prepare('INSERT INTO versions (project_id, n, manifest, files, file_count, bytes, status, report, human_ok, created_at, published_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(v.project_id, v.n, v.manifest, v.files, v.file_count, v.bytes, v.status, v.report, v.human_ok, v.created_at, v.published_at);
  FILESB.put('v/g1/3/index.html', '<p>x</p>'.slice(0, 5));
  const env = { DB, FILES: FILESB };
  const row = DB.sql.prepare('SELECT * FROM projects WHERE id = ?').get('g1'), ver = DB.sql.prepare('SELECT * FROM versions WHERE project_id = ? AND n = 3').get('g1');
  return { env, p: row, v: ver, DB, FILESB };
}
const gate = (w, mode = 'publish', extra = {}) => releaseGate(w.env, w.p, w.v, { mode, deps: { settings: { ...S, ...(extra.s || {}) }, originality: extra.originality || (async () => null) }, openImplementation: extra.openImplementation });
const statusOf = (g, id) => g.rules.find((r) => r.id === id)?.status;

test('a current, verified version with nothing missing meets every rule, and the outcome names its ruleset', async () => {
  const w = world(), g = await gate(w);
  assert.equal(g.ok, true, gateText(g));
  assert.equal(g.ruleset, RULESET);
  assert.deepEqual(g.rules.map((r) => r.id), RULES.map((r) => r.id));
  await recordGate(w.env, g);
  const stored = storedGate(w.DB.sql.prepare('SELECT gate FROM versions WHERE n = 3').get());
  assert.equal(stored.ok, true);
});

test('an agent told to skip a check cannot: a report without the capture check is not current', async () => {
  const w = world({ report: { ...FULL, checks: FULL.checks.filter((c) => c.id !== 'capture') } }), g = await gate(w);
  assert.equal(g.ok, false);
  assert.equal(statusOf(g, 'current_checks'), 'fail');
  const e = gateError(g);
  assert.equal(e.code, 'verification_outdated');
  assert.match(e.message, /capture/);
  assert.match(e.message, /What to do: Call deploy_preview again/);
  assert.equal(statusOf(g, 'original'), 'skipped', 'the expensive comparison waits until the rest holds');
});

test('capture findings are advice: they never hold a release back', async () => {
  const report = { ...FULL, checks: FULL.checks.map((c) => (c.id === 'capture' ? { ...c, detail: 'Advice: it registers no GCP.test.onCapture.', soft: true } : c)) };
  const w = world({ report });
  assert.notEqual(statusOf(await gate(w), 'current_checks'), 'fail');
  assert.equal(currentChecks(w.v, S).ok, true);
});

test('the phone and tablet pass must have run on every new release, whatever devices it lists', async () => {
  const report = { ...FULL }; delete report.devices;
  const w = world({ report });
  assert.equal(currentChecks(w.v, S).ok, false);
  assert.equal(currentChecks({ ...w.v, manifest: JSON.stringify({ compat: { requirements: { devices: ['desktop'] } } }) }, S).ok, false, 'listing computers only does not skip it');
  assert.equal(currentChecks(w.v, { ...S, verify_devices: '' }).ok, true, 'not while the platform has the device pass off');
});

test('failed verification: a waiver can cover a check a verifier gets wrong, never content, conduct or boot', async () => {
  const slow = world({ status: 'failed', report: { ...FULL, ok: false, checks: FULL.checks.map((c) => (c.id === 'renders' ? { ...c, ok: false, detail: '4 frames in 9s' } : c)) } });
  let g = await gate(slow);
  const v = g.rules.find((r) => r.id === 'verified');
  assert.equal(v.status, 'fail'); assert.equal(v.waivable, true); assert.match(v.reason, /4 frames in 9s/);
  await waive(slow.env, { id: 'admin1' }, slow.p, 3, 'verified', 'Heavy scene; plays at 60 fps on a real GPU.', 3);
  g = await gate(slow);
  assert.equal(statusOf(g, 'verified'), 'waived');
  assert.equal(g.ok, true, gateText(g));
  await noteWaivers(slow.env, g, 'pipeline');
  assert.ok(slow.DB.sql.prepare("SELECT 1 FROM events WHERE kind = 'release_waived'").get(), 'the exception is on record');

  for (const id of ['content', 'conduct', 'boots', 'original', 'is_game']) {
    const w = world({ status: 'failed', report: { ...FULL, ok: false, checks: FULL.checks.map((c) => (c.id === id ? { ...c, ok: false } : c)) } });
    await waive(w.env, { id: 'admin1' }, w.p, 3, 'verified', 'Trying to wave it through anyway.', 3);
    const r = (await gate(w)).rules.find((x) => x.id === 'verified');
    assert.equal(r.status, 'fail', `${id} stands`); assert.equal(r.waivable, false);
  }
});

test('waivers: only waivable rules, a reason, bounded days; expired and removed ones do not count', async () => {
  const w = world({ report: { ...FULL, checks: FULL.checks.filter((c) => c.id !== 'capture') } });
  await assert.rejects(waive(w.env, { id: 'a' }, w.p, 3, 'original', 'It is fine, really.', 3), /cannot be waived/);
  await assert.rejects(waive(w.env, { id: 'a' }, w.p, 3, 'files_intact', 'It is fine, really.', 3), /cannot be waived/);
  await assert.rejects(waive(w.env, { id: 'a' }, w.p, 3, 'current_checks', 'short', 3), /at least 10/);
  await assert.rejects(waive(w.env, { id: 'a' }, w.p, 3, 'current_checks', 'A long enough reason.', 90), /1 to 30/);
  await assert.rejects(waive(w.env, { id: 'a' }, w.p, 3, 'nope', 'A long enough reason.', 3), /No rule/);
  await waive(w.env, { id: 'a' }, w.p, 3, 'current_checks', 'A long enough reason.', 3);
  assert.equal((await gate(w)).ok, true);
  w.DB.sql.exec('UPDATE release_waivers SET expires_at = 1');
  assert.equal((await gate(w)).ok, false, 'expired');
  await waive(w.env, { id: 'a' }, w.p, 3, 'current_checks', 'A long enough reason.', 3);
  assert.equal(await unwaive(w.env, { id: 'a' }, w.p, 3, 'current_checks'), true);
  assert.equal((await gate(w)).ok, false, 'removed');
  // a waiver is for one version only
  w.DB.sql.exec("INSERT INTO release_waivers (project_id, version, rule, reason, created_by, created_at, expires_at) VALUES ('g1', 2, 'current_checks', 'another version', 'a', 0, 9e15)");
  assert.equal((await gate(w)).ok, false);
});

test('files changed after verification can never go live', async () => {
  const w = world();
  w.FILESB.put('v/g1/3/index.html', 'rewritten later', 2000 + 3600 * 1000);
  let g = await gate(w);
  assert.equal(statusOf(g, 'files_intact'), 'fail');
  assert.equal(g.rules.find((r) => r.id === 'files_intact').waivable, false);
  const w2 = world(); w2.FILESB.m.clear();
  g = await gate(w2);
  assert.match(g.rules.find((r) => r.id === 'files_intact').reason, /index\.html: missing/);
  const w3 = world(); w3.FILESB.put('v/g1/3/extra.js', 'x');
  assert.match((await gate(w3)).rules.find((r) => r.id === 'files_intact').reason, /not part of its version/);
  // the same size and time, other bytes: a page is compared with its digest (audit 2026-12-06 L-04)
  const w4 = world(); w4.FILESB.put('v/g1/3/index.html', '<b>y<');
  assert.match((await gate(w4)).rules.find((r) => r.id === 'files_intact').reason, /index\.html: content differs/);
  // a player copy too
  const copy = { min: { at: 2000, files: [{ path: 'index.html', size: 5, sha: sha32('<p>z<') }] } };
  const w5 = world({ version: { manifest: JSON.stringify({ ...MANIFEST, ...copy }) } }); w5.FILESB.put('pv/g1/3/index.html', '<p>q<');
  assert.match((await gate(w5)).rules.find((r) => r.id === 'files_intact').reason, /player copy content differs/);
  const w6 = world({ version: { manifest: JSON.stringify({ ...MANIFEST, ...copy }) } }); w6.FILESB.put('pv/g1/3/index.html', '<p>z<');
  assert.equal(statusOf(await gate(w6), 'files_intact'), 'pass');
});

test('a branch\'s version never goes live, by any path (audit 2026-12-06 L-04)', async () => {
  for (const mode of ['publish', 'rollback', 'restore']) {
    const w = world({ version: { published_at: 5 }, project: { status: mode === 'restore' ? 'offline' : 'live', live_version: 3 } });
    w.v = { ...w.v, branch: 'alice' };
    const g = await gate(w, mode);
    assert.equal(statusOf(g, 'main_line'), 'fail', mode);
    assert.equal(g.ok, false);
  }
  assert.equal(statusOf(await gate(world()), 'main_line'), 'pass');
});

test('rollback and putting a game back online: only versions that were live, held to the rules that still matter', async () => {
  // an old live version verified before the capture check existed still rolls back; a never-live one does not
  const old = world({ report: { ...FULL, checks: FULL.checks.filter((c) => c.id !== 'capture') }, version: { published_at: 5 }, project: { status: 'live', live_version: 4 } });
  assert.equal((await gate(old, 'rollback')).ok, true, gateText(await gate(old, 'rollback')));
  assert.equal(statusOf(await gate(old, 'rollback'), 'current_checks'), 'skipped');
  const never = world({ project: { status: 'live', live_version: 4 } });
  assert.equal(statusOf(await gate(never, 'rollback'), 'release_kind'), 'fail');
  const off = world({ version: { published_at: 5 }, project: { status: 'offline', live_version: 3 } });
  assert.equal((await gate(off, 'restore')).ok, true);
  const offOther = world({ version: { published_at: 5 }, project: { status: 'offline', live_version: 2 } });
  assert.equal(statusOf(await gate(offOther, 'restore'), 'release_kind'), 'fail');
  // the copy comparison still runs for every kind of release
  const copy = await gate(off, 'restore', { originality: async () => 'Version 3 matches "Other" by another creator.' });
  assert.equal(statusOf(copy, 'original'), 'fail');
});

test('account, license, removal, storage, build skill and metadata are each enforced with their own code', async () => {
  const codes = async (w, extra) => (await gate(w, 'publish', extra)).failures.map((f) => f.code);
  assert.deepEqual(await codes(world({ project: { status: 'removed', removed_reason: 'spam' } })), ['removed']);
  assert.deepEqual(await codes(world({ user: { status: 'suspended' } })), ['account_suspended']);
  assert.deepEqual(await codes(world({ user: { creator: 0 }, project: { price_cents: 0 } })), [], 'free game publishes without a creator license');
  assert.deepEqual(await codes(world({ user: { creator: 1, creator_plan: 'term', creator_until: 1 }, project: { price_cents: 0 } })), [], 'free game publishes with an expired term license');
  assert.deepEqual(await codes(world({ user: { creator: 0 }, project: { price_cents: 499 } })), ['license_required'], 'paid game without license fails license rule');
  assert.deepEqual(await codes(world({ user: { creator: 1, creator_plan: 'term', creator_until: 1 }, project: { price_cents: 499 } })), ['license_required'], 'paid game with expired term license fails license rule');
  assert.deepEqual(await codes(world({ user: { creator: 0 }, project: { price_cents: 499 } }), { s: { creator_fee_required: false } }), [], 'paid game passes when creator_fee_required is false');
  assert.deepEqual(await codes(world({ version: { bytes: 900 * 1024 * 1024 } })), ['storage_full']);
  assert.deepEqual(await codes(world({ project: { open_implementation: 1 } })), ['skill_missing']);
  assert.deepEqual(await codes(world(), { openImplementation: true }), ['skill_missing'], 'turning sharing on in the same call');
  assert.deepEqual(await codes(world({ project: { open_implementation: 1 } }), { openImplementation: false }), []);
  const meta = await gate(world({ project: { tags: '[]' } }), 'publish', { s: { metadata_required: true } });
  assert.ok(meta.failures.some((f) => f.code === 'metadata_incomplete'));
  assert.ok(meta.failures.find((f) => f.code === 'metadata_incomplete').missing.length > 0);
  // every failure is listed at once, numbered, with the first one's code for agents that read codes
  const many = await gate(world({ project: { open_implementation: 1, tags: '[]' }, version: { bytes: 900 * 1024 * 1024 } }), 'publish', { s: { metadata_required: true } });
  const e = gateError(many);
  assert.equal(e.code, 'metadata_incomplete');
  assert.match(e.message, /\d+ platform requirements are not met/);
  assert.match(e.message, /1\. .*\n2\. .*\n3\. /s);
});

test('a version the browser could not run: everything else is checked before the review is asked for', async () => {
  const w = world({ status: 'failed', report: { ok: false, gpuLimited: true, checks: [] }, version: { human_ok: 1 } });
  const g = await gate(w, 'publish', { originality: async () => 'copy' });
  assert.equal(g.rules.find((r) => r.id === 'verified').review, 'needed');
  assert.equal(statusOf(g, 'original'), 'fail', 'originality ran: the review only sees a version that is otherwise ready');
  w.DB.sql.exec("UPDATE versions SET review = 'approved'");
  const approved = await releaseGate(w.env, w.p, w.DB.sql.prepare('SELECT * FROM versions WHERE n = 3').get(), { mode: 'publish', deps: { settings: S, originality: async () => null } });
  assert.equal(approved.ok, true, gateText(approved));
});

test('a version the verification found no game in waits for an admin, never a refusal (owner decision 2026-12-20)', async () => {
  for (const kind of ['not_game', 'unsure']) {
    const w = world({ report: { ...FULL, originality: { game: kind } } });
    const g = await gate(w, 'publish', { originality: async () => null });
    const r = g.rules.find((x) => x.id === 'game_review');
    assert.equal(r.status, 'fail', kind);
    assert.equal(r.review, 'needed');
    assert.equal(r.waivable, false);
    assert.equal(statusOf(g, 'original'), 'pass', 'the rest is checked before the review is asked for');
    assert.ok(g.failures.every((f) => f.review === 'needed'), 'publish turns it into a review request');
    w.DB.sql.exec("UPDATE versions SET review = 'pending'");
    const pending = await releaseGate(w.env, w.p, w.DB.sql.prepare('SELECT * FROM versions WHERE n = 3').get(), { mode: 'publish', deps: { settings: S, originality: async () => null } });
    assert.equal(pending.failures[0].code, 'awaiting_review');
    w.DB.sql.exec("UPDATE versions SET review = 'denied', review_note = 'an article'");
    const denied = await releaseGate(w.env, w.p, w.DB.sql.prepare('SELECT * FROM versions WHERE n = 3').get(), { mode: 'publish', deps: { settings: S, originality: async () => null } });
    assert.match(denied.failures[0].reason, /an article/);
    w.DB.sql.exec("UPDATE versions SET review = 'approved'");
    const approved = await releaseGate(w.env, w.p, w.DB.sql.prepare('SELECT * FROM versions WHERE n = 3').get(), { mode: 'publish', deps: { settings: S, originality: async () => null } });
    assert.equal(approved.ok, true, gateText(approved));
  }
  const game = await gate(world({ report: { ...FULL, originality: { game: 'game' } } }));
  assert.equal(game.ok, true, 'a game goes straight through');
  assert.equal(statusOf(await gate(world({ report: { ...FULL, originality: { game: 'not_game' } }, project: { status: 'live', live_version: 3 }, version: { published_at: 1 } }), 'rollback'), 'game_review'), 'skipped', 'a rollback to a version that was live is not held');
  const tools = read('src/mcp/tools.ts');
  assert.match(tools, /kind: 'game_review'/, 'admins are told when such a review is asked for');
});

test('every way to go live passes through the gate, and the pipeline checks it last', () => {
  const pipeline = read('src/pipeline.ts'), tools = read('src/mcp/tools.ts'), admin = read('src/routes/admin.ts'), api = readApiSources();
  const run = pipeline.slice(pipeline.indexOf('async function runPublish'));
  assert.ok(run.indexOf('releaseGate(') > 0 && run.indexOf('releaseGate(') < run.indexOf('deployGame('), 'the pipeline checks before it deploys or switches');
  assert.match(run, /if \(!gate\.ok\) \{[^}]*publish_failed[^}]*return; \}/);
  assert.doesNotMatch(tools, /publishGate\(/, 'the publish tool no longer keeps its own partial list');
  assert.match(tools, /releaseGate\(c\.env, p, v, \{ mode: rollback \? 'rollback' : 'publish'/);
  // every publish job names its kind of release; nothing else writes a live version
  for (const src of [tools, admin, api]) for (const m of src.matchAll(/enqueue\([^;]*kind: 'publish'[^;]*\)/g)) assert.match(m[0], /mode: /, m[0]);
  for (const f of readdirSync(new URL('../src/', import.meta.url), { recursive: true }).filter((f) => /\.(ts|js)$/.test(f))) {
    const s = read('src/' + f);
    if (f !== 'go-live.ts') assert.doesNotMatch(s, /UPDATE projects SET status = 'live'/, `${f} must go through switchLive`);
  }
});

test('a close duplication match never waits for a person: the AI decides and the gate has no review rule for it', async () => {
  const w = world({ report: { ...FULL, originality: { matches: [] } } });
  const g = await gate(w);
  assert.equal(g.rules.some((r) => r.id === 'original_review'), false);
  assert.equal(g.ok, true);
});

test('base listing, designed 16:9 cover, and all 6 platform language listings are required before going live', async () => {
  const langs = (supported) => ({ v: 1, languages: { default: 'en', supported: supported.map((code) => ({ code, interface: true, audio: false, subtitles: false })), follows_platform: true, notes: '' }, declared: true, detected: { default: 'en', supported: [], follows_platform: false, notes: '' }, evidence: {} });
  const manifest = (supported) => JSON.stringify({ meta: { v: 1, meta: { players: { min: 1, max: 1, modes: ['single'] }, content: {} }, declared: ['languages', 'players', 'content'], detected: { multiplayer: false, progress: {}, evidence: {} }, rating: { age: 3, reasons: [] }, languages: langs(supported) }, compat: { v: 1, declared: true, requirements: { devices: ['desktop'], input: ['keyboard'] }, detected: {} }, controls: { v: 1, mode: 'auto' } });
  const fullTranslations = {
    zh: { title: '花园', tagline: '种出你的奇幻花园', description: '选一座花园并照顾各种魔法植物。', controls: 'WASD · 移动，空格 · 浇水' },
    'zh-TW': { title: '花園', tagline: '種出你的奇幻花園', description: '選一座花園並照顧各種魔法植物。', controls: 'WASD · 移動，空白鍵 · 澆水' },
    ja: { title: '庭', tagline: '不思議な花を育てるパズル', description: '庭を選んで魔法の植物を育てよう。', controls: 'WASD · 移動、スペース · 水やり' },
    ko: { title: '정원', tagline: '신비한 꽃을 가꾸는 퍼즐', description: '정원을 골라 마법 식물을 키워보세요.', controls: 'WASD · 이동, 스페이스 · 물주기' },
    es: { title: 'Jardín', tagline: 'Cultiva flores mágicas en tu jardín', description: 'Elige un jardín y cuida plantas mágicas.', controls: 'WASD · mover, Espacio · regar' },
  };
  const baseProject = {
    title: 'Bloom',
    tagline: 'Grow a thriving pocket garden.',
    description: 'Pick a garden and tend magical plants.',
    controls: 'WASD · move, Space · water',
    listing_lang: 'en',
    tags: '["puzzle","cozy","nature"]',
    cover_key: 'covers/g1.png',
  };
  const makeWorld = ({ project = {}, i18n = fullTranslations, coverBytes = pngBytes(1920, 1080), version = {} } = {}) => {
    const w = world({ version: { manifest: manifest(['en']), screenshot_key: 'shots/g1-v3.png', ...version }, project: { ...baseProject, ...project } });
    w.DB.sql.prepare('UPDATE projects SET tagline = ?, description = ?, controls = ?, listing_lang = ?, listing_i18n = ?, cover_key = ? WHERE id = ?')
      .run(project.tagline ?? baseProject.tagline, project.description ?? baseProject.description, project.controls ?? baseProject.controls, project.listing_lang === null ? null : (project.listing_lang ?? baseProject.listing_lang), JSON.stringify(i18n), project.cover_key === null ? null : (project.cover_key ?? baseProject.cover_key), 'g1');
    if (coverBytes && (project.cover_key ?? baseProject.cover_key)) w.FILESB.put(project.cover_key ?? baseProject.cover_key, coverBytes);
    w.p = w.DB.sql.prepare('SELECT * FROM projects WHERE id = ?').get('g1');
    return w;
  };

  // Complete English-only game with valid 1920x1080 cover + base listing + all 6 platform translations passes
  const passRes = await gate(makeWorld(), 'publish', { s: { metadata_required: true } });
  assert.equal(passRes.ok, true, gateText(passRes));

  // Missing one of the 6 platform languages (even when the game only plays in English) fails listing_languages
  const { es: _dropEs, ...onlyFive } = fullTranslations;
  const missEs = await gate(makeWorld({ i18n: onlyFive }), 'publish', { s: { metadata_required: true } });
  const rLang = missEs.rules.find((x) => x.id === 'listing_languages');
  assert.equal(rLang.status, 'fail');
  assert.equal(rLang.code, 'listing_untranslated');
  assert.match(rLang.reason, /Spanish \(es\): missing title, tagline, description, controls/);

  // Markdown in a translation description fails listing_languages
  const mdTr = await gate(makeWorld({ i18n: { ...fullTranslations, ja: { ...fullTranslations.ja, description: '**太字**は禁止' } } }), 'publish', { s: { metadata_required: true } });
  assert.equal(statusOf(mdTr, 'listing_languages'), 'fail');
  assert.match(mdTr.rules.find((x) => x.id === 'listing_languages').reason, /Markdown/);

  // Missing cover, screenshot fallback, non-16:9 cover, and low-res cover fail store_cover
  assert.equal(statusOf(await gate(makeWorld({ project: { cover_key: null }, coverBytes: null }), 'publish', { s: { metadata_required: true } }), 'store_cover'), 'fail');
  assert.equal(statusOf(await gate(makeWorld({ project: { cover_key: 'shots/g1-v3.png' }, coverBytes: pngBytes(1920, 1080) }), 'publish', { s: { metadata_required: true } }), 'store_cover'), 'fail');
  assert.equal(statusOf(await gate(makeWorld({ coverBytes: pngBytes(1600, 1200) }), 'publish', { s: { metadata_required: true } }), 'store_cover'), 'fail');
  assert.equal(statusOf(await gate(makeWorld({ coverBytes: pngBytes(960, 540) }), 'publish', { s: { metadata_required: true } }), 'store_cover'), 'fail');

  // Missing listing_language, repeated tagline, or Markdown description/controls fails metadata
  assert.equal(statusOf(await gate(makeWorld({ project: { listing_lang: null } }), 'publish', { s: { metadata_required: true } }), 'metadata'), 'fail');
  assert.equal(statusOf(await gate(makeWorld({ project: { tagline: 'Bloom!' } }), 'publish', { s: { metadata_required: true } }), 'metadata'), 'fail');
  assert.equal(statusOf(await gate(makeWorld({ project: { description: '## Features\n- fun' } }), 'publish', { s: { metadata_required: true } }), 'metadata'), 'fail');
  assert.equal(statusOf(await gate(makeWorld({ project: { controls: '`WASD` to move' } }), 'publish', { s: { metadata_required: true } }), 'metadata'), 'fail');

  // Rollbacks are never blocked by the newly hardened listing/cover gates
  const rb = await gate(makeWorld({ project: { cover_key: null, tagline: '' }, coverBytes: null, i18n: {}, version: { published_at: 1 } }), 'rollback', { s: { metadata_required: true } });
  assert.equal(statusOf(rb, 'store_cover'), 'skipped');
  assert.equal(statusOf(rb, 'listing_languages'), 'skipped');
  assert.equal(statusOf(rb, 'metadata'), 'skipped');
});

const withManifest = (m) => world({ version: { manifest: JSON.stringify(m) } });
const req = (r, controls = { mode: 'auto' }) => ({ compat: { requirements: { input: ['keyboard', 'mouse', 'touch'], devices: ['desktop', 'tablet', 'mobile'], orientation: 'any', ...r } }, controls });

test('platform requirement: a game that leaves computers out cannot be published, and is told exactly what to fix', async () => {
  const g = await gate(withManifest(req({ devices: ['tablet', 'mobile'] })));
  assert.equal(g.ok, false);
  const r = g.rules.find((x) => x.id === 'every_device');
  assert.equal(r.status, 'fail'); assert.equal(r.waivable, false, 'a platform requirement cannot be waived');
  assert.match(r.reason, /leaves out computers \(desktop\)/);
  assert.match(r.fix, /compatibility \{project, action: "declare", requirements: \{devices: \["desktop"/);
  assert.match(r.fix, /deploy_preview again/);
  const e = gateError(g);
  assert.equal(e.code, 'devices_unsupported');
  assert.match(e.message, /playable on computers, and by touch on the tablets and phones it lists \[every_device\]/);
  // computers only (an engine export built for a keyboard) may go live; the store shows it only on computers
  assert.equal(statusOf(await gate(withManifest(req({ devices: ['desktop'] }))), 'every_device'), 'pass');
});

test('platform requirement: computers need a keyboard or a mouse, touch screens need touch or the platform controls', async () => {
  const touchOnly = (await gate(withManifest(req({ input: ['touch'] })))).rules.find((x) => x.id === 'every_device');
  assert.equal(touchOnly.status, 'fail'); assert.match(touchOnly.reason, /keyboard or a mouse/); assert.match(touchOnly.fix, /pointer events/);
  const keysNoOverlay = (await gate(withManifest(req({ input: ['keyboard'] }, { mode: 'none' })))).rules.find((x) => x.id === 'every_device');
  assert.equal(keysNoOverlay.status, 'fail'); assert.match(keysNoOverlay.reason, /"touch": "none"/);
  // a keyboard game with the platform's on-screen controls, or a mouse game the finger drives, is playable by touch
  assert.equal(statusOf(await gate(withManifest(req({ input: ['keyboard'] }))), 'every_device'), 'pass');
  assert.equal(statusOf(await gate(withManifest(req({ input: ['mouse'] }))), 'every_device'), 'pass');
});

test('orientation is design, never a requirement: landscape-only and portrait-only games pass', async () => {
  for (const orientation of ['landscape', 'portrait', 'any']) assert.equal(statusOf(await gate(withManifest(req({ orientation }))), 'every_device'), 'pass', orientation);
});

test('a live game is never pulled by a newly mandatory requirement: rollback and restore do not run it', async () => {
  const w = world({ project: { status: 'offline', live_version: 3 }, version: { manifest: JSON.stringify(req({ devices: ['desktop'] })), published_at: 1 } });
  for (const mode of ['rollback', 'restore']) assert.equal(statusOf(await gate(w, mode), 'every_device'), 'skipped', mode);
});

test('a failed verification check says how to fix it, not only what failed', async () => {
  const w = world({ status: 'failed', report: { ...FULL, ok: false, checks: [...FULL.checks, { id: 'device_iphone', ok: false, label: 'Plays on iPhone', detail: 'The page reloaded or navigated away when it was touched.', hint: 'Set touch-action: none on the game canvas.' }] } });
  const v = (await gate(w)).rules.find((r) => r.id === 'verified');
  assert.match(v.reason, /reloaded or navigated away.*To fix: Set touch-action: none/);
});

test('rolling back to a never-live version that failed verification says publishing it is refused too (Haiku run 2, #10)', async () => {
  const failed = world({ status: 'failed', report: { ok: false, summary: 'no', checks: [{ id: 'boots', ok: false, label: 'The game boots', detail: 'GCP.ready() was not called' }] }, project: { status: 'live', live_version: 4 } });
  const g = await gate(failed, 'rollback'), kind = g.failures.find((f) => f.id === 'release_kind');
  assert.match(kind.fix, /refused too, because it has not passed verification/);
  assert.doesNotMatch(kind.fix, /it then meets every rule/);
  const fine = world({ project: { status: 'live', live_version: 4 } }), one = await gate(fine, 'rollback');
  assert.match(one.failures.find((f) => f.id === 'release_kind').fix, /Publish version 3 as a new release instead/);
  // one failure: its fix is in the text once, not repeated as the hint
  const e = gateError(one);
  assert.equal(e.hint, undefined);
  assert.equal(e.message.split('What to do:').length - 1, 1);
});

test('store quality: the playability checks must be on every new release, and a new game over the weekly cap waits', async () => {
  for (const id of PLAYABILITY_CHECKS) {
    const g = await gate(world({ report: { ...FULL, checks: FULL.checks.filter((c) => c.id !== id) } }));
    assert.equal(statusOf(g, 'current_checks'), 'fail', id);
    const off = await gate(world({ report: { ...FULL, checks: FULL.checks.filter((c) => c.id !== id) } }), 'publish', { s: { verify_playability_required: false } });
    assert.equal(statusOf(off, 'current_checks'), 'pass', 'not while the platform has them off');
  }
  const failed = world({ status: 'failed', report: { ...FULL, ok: false, checks: FULL.checks.map((c) => (c.id === 'input_handled' ? { ...c, ok: false, hint: 'Listen for keydown or pointerdown' } : c)) } });
  const fg = await gate(failed);
  assert.equal(statusOf(fg, 'verified'), 'fail'); assert.match(gateText(fg), /keydown/);
  // a score or an ending is optional: a sandbox game without one (an advice check, or none at all) still goes live
  assert.ok(!PLAYABILITY_CHECKS.includes('score_or_end'));
  const sandbox = await gate(world({ report: { ...FULL, checks: [...FULL.checks.filter((c) => c.id !== 'score_or_end'), { id: 'score_or_end', ok: true, soft: true, label: 'Reports a score or an ending (optional)' }] } }));
  assert.equal(statusOf(sandbox, 'verified'), 'pass'); assert.equal(statusOf(sandbox, 'current_checks'), 'pass');
  // three other new games of this account went live in the last 7 days
  const w = world();
  for (let i = 0; i < 3; i++) w.DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, created_at, updated_at, published_at) VALUES (?, 'u1', ?, 'x', 'live', 0, 0, ?)").run('o' + i, 'o' + i, Date.now() - 86400000);
  const g = await gate(w);
  assert.equal(statusOf(g, 'publish_cap'), 'fail');
  assert.equal(g.failures[0].code, 'publish_cap_reached'); assert.match(gateText(g), /when a slot opens/);
  const up = world({ project: { status: 'live', live_version: 2 } });
  up.DB.sql.exec("UPDATE projects SET published_at = 1 WHERE id = 'g1'");
  for (let i = 0; i < 3; i++) up.DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, created_at, updated_at, published_at) VALUES (?, 'u1', ?, 'x', 'live', 0, 0, ?)").run('o' + i, 'o' + i, Date.now() - 86400000);
  assert.equal(statusOf(await gate({ ...up, p: up.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get() }), 'publish_cap'), 'pass', 'an update is never capped');
});

test('explicit sexual content never goes live, by any path, and cannot be waived', async () => {
  const meta = (sexual) => JSON.stringify({ ...MANIFEST, meta: { v: 1, meta: { players: { min: 1, max: 1, modes: ['single'] }, content: { sexual } }, declared: ['players', 'content'], detected: { multiplayer: false, progress: {}, evidence: {} }, rating: { age: 18, reasons: [] } } });
  const bad = world({ version: { manifest: meta('explicit'), published_at: 1500 }, project: { status: 'live', live_version: 3 } });
  for (const mode of ['publish', 'rollback']) {
    const g = await gate(bad, mode), r = g.rules.find((x) => x.id === 'allowed_content');
    assert.equal(r.status, 'fail', mode); assert.equal(r.code, 'content_not_allowed'); assert.equal(r.waivable, false);
  }
  const nude = world({ version: { manifest: meta('nudity') } });
  assert.equal(statusOf(await gate(nude), 'allowed_content'), 'pass');
});

// ---- audit R19 re-review (54b6312): an old report is current only with the evidence of today's checks ----------------
test('R19: a report whose phone and tablet pass is an empty list, or that has no content review, is not current', () => {
  const empty = world({ report: { ...FULL, devices: [] } });
  assert.equal(currentChecks(empty.v, S).ok, false, 'an empty device list is no pass');
  const noContent = world({ report: { ...FULL, checks: FULL.checks.filter((c) => c.id !== 'content') } });
  const cur = currentChecks(noContent.v, S);
  assert.equal(cur.ok, false); assert.match(cur.problems.join(' '), /content review/);
  assert.equal(currentChecks(noContent.v, { ...S, content_check: false }).ok, true, 'not while the platform has the content review off');
});

test('a paid game goes live without a payout profile or tax form; confirmed sanctions, L4 findings and suspended accounts still stop it', async () => {
  const w = world();
  assert.equal(statusOf(await gate(w), 'seller'), 'pass', 'free: nothing asked');
  w.DB.sql.exec("UPDATE projects SET price_cents = 499"); w.p.price_cents = 499;
  assert.equal(statusOf(await gate(w), 'seller'), 'pass', 'no payout profile or tax form needed to publish a paid game');
  assert.equal(statusOf(await gate(w, 'restore'), 'seller'), 'pass', 'putting it back online needs no payout profile either');
  w.DB.sql.exec("INSERT INTO payout_profiles (user_id, legal_name, country, tax_form, currency, tax_status, eligibility, tier2_status, sanctions_status, submitted_at, updated_at) VALUES ('u1', 'Maker', 'GB', 'W-8BEN', 'GBP', 'rejected', 'rejected', 'rejected', 'review', 1, 1)");
  assert.equal(statusOf(await gate(w), 'seller'), 'pass', 'rejected tax/eligibility/KYC or sanctions review holds withdrawals, not publishing or sales');
  w.DB.sql.exec("UPDATE payout_profiles SET sanctions_status = 'blocked' WHERE user_id = 'u1'");
  let g = await gate(w);
  assert.equal(g.failures.find((r) => r.id === 'seller')?.code, 'seller_barred', 'confirmed sanctions stops publishing a paid game');
  g = await gate(w, 'restore');
  assert.equal(g.failures.find((r) => r.id === 'seller')?.code, 'seller_barred', 'confirmed sanctions stops restoring a paid game');
  w.DB.sql.exec("UPDATE payout_profiles SET sanctions_status = 'clear' WHERE user_id = 'u1'");
  w.DB.sql.exec("INSERT INTO risk_cases (creator_id, level_since, finding_level, updated_at) VALUES ('u1', 1, 4, 1)");
  g = await gate(w);
  assert.equal(g.failures.find((r) => r.id === 'seller')?.code, 'seller_barred', 'L4 finding stops publishing a paid game');
  w.DB.sql.exec("UPDATE risk_cases SET finding_level = 3 WHERE creator_id = 'u1'");
  assert.equal(statusOf(await gate(w), 'seller'), 'pass', 'L3 finding only pauses withdrawals');
  w.DB.sql.exec("UPDATE users SET status = 'suspended' WHERE id = 'u1'");
  g = await gate(w);
  assert.equal(g.failures.find((r) => r.id === 'seller')?.code, 'account_suspended', 'suspended account stops publishing');
});

test('a game taken offline until fixed comes back only with a newer version (owner decision 2026-12-13)', async () => {
  const w = world({ project: { status: 'offline', live_version: 3 }, version: { published_at: 1000 } });
  w.DB.sql.exec("UPDATE projects SET violation_version = 3"); w.p.violation_version = 3;
  for (const mode of ['restore', 'rollback', 'publish']) assert.equal((await gate(w, mode)).failures.find((r) => r.id === 'violation_fixed')?.code, 'violation_not_fixed', mode);
  w.v = { ...w.v, n: 4 };
  assert.equal(statusOf(await gate(w), 'violation_fixed'), 'pass', 'a newer version may go live');
});

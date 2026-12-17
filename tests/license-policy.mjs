// Creator license, free games, Workbench, monetization, earnings & Game Jam policy (owner decisions 2026-12-17):
// - Free games (price_cents === 0): create, publish, rollback, restore without a creator license.
// - Paid games & monetization (price_cents > 0, trial_minutes > 0, sales, paid skills, bundles, coupons/keys,
//   publishing/restoring paid games): require an active creator license on the owner's account (403 license_required);
//   switching back to free / ending a sale succeeds without a license.
// - Game Jam free-only lifecycle lock: entries in active jams (entries & voting phases) cannot become paid (409
//   jam_free_only) even by a licensed creator; after voting_ends_at, cancellation, or withdrawal during entries, a
//   licensed creator may price the game (keeping existing free players via keepFreePlayers), while an unlicensed
//   creator gets 403 license_required. Festivals allow paid games and pricing.
// - Earnings & payouts: active license or prior creator_ledger/payouts history grants access (so lapsed term holders
//   keep viewing & withdrawing what they already earned), while unlicensed/lapsed users with zero history get 403
//   license_required (including delegated project payout routes).
// - Creator AI Assistant, team invitations, and hosting jams stay license-only (even with prior earnings history).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';
import { createHash } from 'node:crypto';

const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);
globalThis.Cloudflare ??= { compatibilityFlags: { global_fetch_strictly_public: true } };

const { Hono } = await import('hono');
const { api } = await import('../src/routes/api.ts');
const { assistantApi, mayUseAssistant } = await import('../src/assistant.ts');
const { createProject, updateProjectMeta } = await import('../src/projects.ts');
const { releaseGate, REQUIRED_CHECKS, PLAYABILITY_CHECKS } = await import('../src/release-gate.ts');
const { applySale, saleOf } = await import('../src/sales.ts');
const { setSkillPrice, writeSkill } = await import('../src/skills.ts');
const {
  hasEarningsAccess,
  hasEarningsAccessById,
  requireEarningsAccess,
  requireEarningsAccessById,
  withLicense,
} = await import('../src/license.ts');
const { getUserAccountMembershipFlags } = await import('../src/services/users.ts');
const { getConsoleProjectDetailData, memberView } = await import('../src/services/games.ts');
const { invite } = await import('../src/collab.ts');
const { OWNER_ACCESS, normEmail } = await import('../src/collab-core.ts');
const { TOOLS } = await import('../src/mcp/tools.ts');
const { SETTING_DEFS, getSettings, putSettings } = await import('../src/settings.ts');
const { bySlug, cancelJam, hostJam, submit, withdraw } = await import('../src/jams.js');
import { GOOD } from './fixtures/build-skill.mjs';

const DEFAULTS = Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v]));
const S = { ...DEFAULTS, metadata_required: false };
const DAY = 86_400_000;
const HOUR = 3_600_000;
const sha32 = (t) => createHash('sha256').update(t).digest('hex').slice(0, 32);
const FILES = [{ path: 'index.html', size: 5, sha: sha32('<p>x<') }];
const MANIFEST = {
  compat: { requirements: { input: ['keyboard', 'mouse', 'touch'], devices: ['desktop', 'tablet', 'mobile'], orientation: 'landscape' } },
  controls: { mode: 'auto' },
};
const ok = (id) => ({ id, ok: true, label: id, detail: '' });
const FULL_REPORT = {
  ok: true,
  browser: 'cloudflare-browser-rendering',
  devices: [{ id: 'iphone', ok: true }, { id: 'ipad', ok: true }],
  checks: [...REQUIRED_CHECKS, ...PLAYABILITY_CHECKS, 'renders', 'input', 'responds', 'original', 'is_game', 'content'].map(ok),
  originality: {},
};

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
  const batch = async (list) => {
    sql.exec('BEGIN');
    try { const out = []; for (const s of list) out.push(await s.run()); sql.exec('COMMIT'); return out; }
    catch (e) { sql.exec('ROLLBACK'); throw e; }
  };
  return { prepare: (q) => stmt(q), batch, sql };
}

function makeBucket() {
  const m = new Map();
  return {
    m,
    put(key, data, uploaded = 1000) {
      const bytes = data instanceof Uint8Array ? data : new TextEncoder().encode(String(data));
      m.set(key, { bytes, size: bytes.byteLength, uploaded: new Date(uploaded) });
    },
    async get(key) {
      const o = m.get(key);
      return o ? { text: async () => new TextDecoder().decode(o.bytes), arrayBuffer: async () => o.bytes.slice().buffer, body: o.bytes } : null;
    },
    async list({ prefix = '' } = {}) {
      return {
        objects: [...m.entries()].filter(([k]) => k.startsWith(prefix)).map(([key, o]) => ({ key, size: o.size, uploaded: o.uploaded })),
        truncated: false,
      };
    },
  };
}

async function makeWorld() {
  const DB = d1();
  const FILESB = makeBucket();
  const queued = [];
  const PIPELINE = {
    idFromName: (n) => n,
    get: () => ({
      start: async (job) => {
        queued.push(job);
        DB.sql.prepare("UPDATE pipeline_jobs SET status = 'succeeded', stage = 'live', updated_at = ? WHERE id = ?").run(Date.now(), job.id);
      },
    }),
  };
  const ASSISTANT = {
    fetch: async () => Response.json({ sessions: [] }),
  };
  const ASSETS = {
    fetch: async () => new Response(null, { status: 404 }),
  };
  const env = {
    DB,
    FILES: FILESB,
    PIPELINE,
    ASSISTANT,
    ASSETS,
    SESSION_SECRET: 'test-secret-0123456789abcdef',
    DEPLOY_DRIVER: 'local',
    PUBLIC_ORIGIN: 'https://hearthcade.test',
    CREATOR_ORIGIN: 'https://creator.hearthcade.test',
    ADMIN_ORIGIN: 'https://admin.hearthcade.test',
    DEV_MAIL: '1',
  };
  // Disable metadata_required & dup_check in D1 settings (and flush cache) so online/publish paths test license policy cleanly.
  await putSettings(env, { metadata_required: false, dup_check: false });
  return { env, DB, FILESB, queued };
}

function seedUser(DB, id, extra = {}) {
  const creator = extra.creator ?? 0;
  const plan = extra.creator_plan ?? (creator ? 'lifetime' : null);
  const until = extra.creator_until ?? null;
  const role = extra.role ?? 'user';
  const status = extra.status ?? 'active';
  const email = extra.email ?? `${id}@example.test`;
  const name = extra.name ?? id;
  const created_at = extra.created_at ?? 1000;
  DB.sql.prepare(
    "INSERT INTO users (id, email, name, pw_hash, role, status, creator, creator_plan, creator_until, created_at, email_verified_at) VALUES (?, ?, ?, '', ?, ?, ?, ?, ?, ?, 1)",
  ).run(id, email, name, role, status, creator, plan, until, created_at);
  return withLicense(DB.sql.prepare('SELECT * FROM users WHERE id = ?').get(id));
}

function seedGame(w, id, ownerId, extra = {}) {
  const status = extra.status ?? 'live';
  const price_cents = extra.price_cents ?? 0;
  const live_version = extra.live_version === undefined ? (status === 'draft' ? null : 1) : extra.live_version;
  const preview_version = extra.preview_version ?? 1;
  const created_at = extra.created_at ?? 1000;
  const published_at = extra.published_at === undefined ? (status === 'draft' ? null : created_at) : extra.published_at;
  const trial_minutes = extra.trial_minutes ?? 0;
  const open_implementation = extra.open_implementation ?? 0;
  const skill_price_cents = extra.skill_price_cents ?? 0;
  w.DB.sql.prepare(
    `INSERT INTO projects (id, owner_id, slug, title, status, price_cents, trial_minutes, live_version, preview_version, next_version, open_implementation, skill_price_cents, tags, created_at, updated_at, published_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '["puzzle","cozy"]', ?, ?, ?)`,
  ).run(
    id, ownerId, extra.slug ?? id, extra.title ?? `Game ${id}`, status, price_cents, trial_minutes,
    live_version, preview_version, (live_version || preview_version || 0) + 1, open_implementation, skill_price_cents,
    created_at, created_at, published_at,
  );
  const verN = extra.version_n ?? 1;
  const verPub = extra.version_published_at === undefined ? published_at : extra.version_published_at;
  w.DB.sql.prepare(
    `INSERT INTO versions (project_id, n, manifest, files, file_count, bytes, status, report, human_ok, created_at, published_at)
     VALUES (?, ?, ?, ?, 1, 5, 'verified', ?, 0, 2000, ?)`,
  ).run(id, verN, JSON.stringify(MANIFEST), JSON.stringify(FILES), JSON.stringify(FULL_REPORT), verPub);
  w.FILESB.put(`v/${id}/${verN}/index.html`, '<p>x<');
  return w.DB.sql.prepare('SELECT * FROM projects WHERE id = ?').get(id);
}

function mountApp(env, userRef, site = 'creator') {
  const app = new Hono();
  app.onError((e, c) => c.json({ error: e.message, code: e.code || 'error' }, e.status || 500));
  app.use('*', async (c, next) => {
    c.env = env;
    c.set('origin', env.PUBLIC_ORIGIN);
    c.set('reqOrigin', site === 'creator' ? env.CREATOR_ORIGIN : env.PUBLIC_ORIGIN);
    c.set('site', site);
    c.set('sites', { play: env.PUBLIC_ORIGIN, creator: env.CREATOR_ORIGIN, admin: env.ADMIN_ORIGIN });
    c.set('user', userRef.current);
    c.set('mfaUsed', !!userRef.mfaUsed);
    await next();
  });
  app.route('/api', api);
  app.route('/api/assistant', assistantApi);
  return app;
}

const jsonReq = (app, method, path, body) =>
  app.request(`https://creator.hearthcade.test${path}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

const mcpCtx = (env, user, extra = {}) => ({
  env,
  user,
  origin: env.CREATOR_ORIGIN,
  allowedProjects: null,
  client: 'test-mcp',
  tool: extra.tool || 'test',
  access: new Map(),
  ...extra,
});

// ============================================================================
// 1. Free games (price_cents === 0) work end-to-end WITHOUT a creator license
// ============================================================================
test('free games: create, publish, rollback, restore (HTTP /online and MCP publish/rollback) succeed without a creator license', async () => {
  const w = await makeWorld();
  const uFree = seedUser(w.DB, 'u_free', { creator: 0 });
  const uExp = seedUser(w.DB, 'u_exp', { creator: 1, creator_plan: 'term', creator_until: Date.now() - DAY });

  // Creating a project succeeds without a license (default creator_fee_for_projects: false)
  const created = await createProject(w.env, uFree, { title: 'Pocket Meadow' }, 'console');
  assert.equal(created.owner_id, 'u_free');
  assert.equal(created.price_cents, 0);
  const createdExp = await createProject(w.env, uExp, { title: 'Star Drift' }, 'console');
  assert.equal(createdExp.owner_id, 'u_exp');

  // releaseGate: publish, rollback, restore ALL pass for free games without a license (both unlicensed and expired-term)
  for (const [label, owner] of [['unlicensed', uFree], ['expired-term', uExp]]) {
    const pid = `g_free_${owner.id}`;
    seedGame(w, pid, owner.id, { status: 'draft', price_cents: 0, live_version: null, version_n: 1, version_published_at: null });
    const pDraft = w.DB.sql.prepare('SELECT * FROM projects WHERE id = ?').get(pid);
    const v1 = w.DB.sql.prepare('SELECT * FROM versions WHERE project_id = ? AND n = 1').get(pid);
    const gPub = await releaseGate(w.env, pDraft, v1, { mode: 'publish', deps: { settings: S, originality: async () => null } });
    assert.equal(gPub.ok, true, `${label} free publish must pass`);
    assert.equal(gPub.rules.find((r) => r.id === 'license')?.status, 'pass');

    // Mark v1 published & project live -> rollback passes
    w.DB.sql.prepare("UPDATE versions SET published_at = 2500 WHERE project_id = ? AND n = 1").run(pid);
    w.DB.sql.prepare("UPDATE projects SET status = 'live', live_version = 2, published_at = 2500 WHERE id = ?").run(pid);
    const pLive = w.DB.sql.prepare('SELECT * FROM projects WHERE id = ?').get(pid);
    const v1Pub = w.DB.sql.prepare('SELECT * FROM versions WHERE project_id = ? AND n = 1').get(pid);
    const gRb = await releaseGate(w.env, pLive, v1Pub, { mode: 'rollback', deps: { settings: S, originality: async () => null } });
    assert.equal(gRb.ok, true, `${label} free rollback must pass`);
    assert.equal(gRb.rules.find((r) => r.id === 'license')?.status, 'pass');

    // Take offline -> restore passes via releaseGate AND HTTP POST /api/console/projects/:id/online
    w.DB.sql.prepare("UPDATE projects SET status = 'offline', live_version = 1 WHERE id = ?").run(pid);
    const pOff = w.DB.sql.prepare('SELECT * FROM projects WHERE id = ?').get(pid);
    const gRest = await releaseGate(w.env, pOff, v1Pub, { mode: 'restore', deps: { settings: S, originality: async () => null } });
    assert.equal(gRest.ok, true, `${label} free restore must pass`);

    const userRef = { current: owner };
    const app = mountApp(w.env, userRef);
    const beforeQ = w.queued.length;
    const res = await jsonReq(app, 'POST', `/api/console/projects/${pid}/online`);
    const body = await res.json();
    assert.equal(res.status, 200, `${label} HTTP /online on free game must return 200 (got ${res.status}: ${JSON.stringify(body)})`);
    assert.equal(body.ok, true);
    assert.equal(w.queued.length, beforeQ + 1);
    assert.equal(w.queued[w.queued.length - 1].mode, 'restore');
  }

  // MCP publish, rollback, and get_started on a free game without a license
  const publishTool = TOOLS.find((t) => t.name === 'publish');
  const rollbackTool = TOOLS.find((t) => t.name === 'rollback');
  const getStartedTool = TOOLS.find((t) => t.name === 'get_started');

  const started = await getStartedTool.run({}, mcpCtx(w.env, uFree, { tool: 'get_started' }));
  assert.equal(started.account.can_publish, true);
  assert.equal(started.account.can_publish_paid, false);

  seedGame(w, 'g_mcp_free', 'u_free', { status: 'draft', price_cents: 0, live_version: null, version_n: 1, version_published_at: null });
  const dry = await publishTool.run({ project: 'g_mcp_free', version: 1, dry_run: true }, mcpCtx(w.env, uFree, { tool: 'publish' }));
  assert.equal(dry.would_go_live, true);

  const beforeMcp = w.queued.length;
  const pubRes = await publishTool.run({ project: 'g_mcp_free', version: 1 }, mcpCtx(w.env, uFree, { tool: 'publish' }));
  assert.equal(pubRes.version, 1);
  assert.equal(w.queued.length, beforeMcp + 1);
  assert.equal(w.queued[w.queued.length - 1].mode, 'publish');

  // Rollback via MCP on a free game without a license
  w.DB.sql.prepare("UPDATE versions SET published_at = 3000 WHERE project_id = 'g_mcp_free' AND n = 1").run();
  w.DB.sql.prepare("UPDATE projects SET status = 'live', live_version = 2, published_at = 3000 WHERE id = 'g_mcp_free'").run();
  const rbRes = await rollbackTool.run({ project: 'g_mcp_free', version: 1 }, mcpCtx(w.env, uFree, { tool: 'rollback' }));
  assert.equal(rbRes.version, 1);
  assert.equal(w.queued[w.queued.length - 1].mode, 'rollback');
});

// ============================================================================
// 2. Paid games & monetization reject unlicensed/expired; switching back to free succeeds
// ============================================================================
test('paid games & monetization: price, trials, sales, paid skills, bundles, coupons/keys, and paid /online reject unlicensed & expired owners with 403 license_required; reverting to free succeeds', async () => {
  const w = await makeWorld();
  const uFree = seedUser(w.DB, 'u_free', { creator: 0 });
  const uExp = seedUser(w.DB, 'u_exp', { creator: 1, creator_plan: 'term', creator_until: Date.now() - DAY });
  const uLic = seedUser(w.DB, 'u_lic', { creator: 1, creator_plan: 'lifetime' });
  const uCollab = seedUser(w.DB, 'u_collab', { creator: 1, creator_plan: 'lifetime' });

  const updateTool = TOOLS.find((t) => t.name === 'update_project');
  const bundlesTool = TOOLS.find((t) => t.name === 'bundles');
  const couponsTool = TOOLS.find((t) => t.name === 'coupons');
  const publishTool = TOOLS.find((t) => t.name === 'publish');

  // Pre-seed paid games for uFree & uExp (simulating games priced before license expired) and 2 paid games for uLic
  seedGame(w, 'g_free_0', 'u_free', { status: 'live', price_cents: 0 });
  seedGame(w, 'g_free_paid', 'u_free', { status: 'live', price_cents: 500, trial_minutes: 10, open_implementation: 1, skill_price_cents: 500 });
  seedGame(w, 'g_free_paid2', 'u_free', { status: 'live', price_cents: 600 });
  seedGame(w, 'g_exp_0', 'u_exp', { status: 'live', price_cents: 0 });
  seedGame(w, 'g_exp_paid', 'u_exp', { status: 'live', price_cents: 500, trial_minutes: 10, open_implementation: 1, skill_price_cents: 500 });
  seedGame(w, 'g_exp_paid2', 'u_exp', { status: 'live', price_cents: 600 });
  seedGame(w, 'g_lic_1', 'u_lic', { status: 'live', price_cents: 500, open_implementation: 1 });
  seedGame(w, 'g_lic_2', 'u_lic', { status: 'live', price_cents: 600 });

  // Add licensed collaborator with pricing edit to g_exp_paid to prove owner's license is what matters
  w.DB.sql.prepare(
    "INSERT INTO project_members (project_id, user_id, role, perms, added_by, created_at, updated_at) VALUES ('g_exp_paid', 'u_collab', 'member', ?, 'u_exp', 0, 0)",
  ).run(JSON.stringify({ dev: 0, store: 0, buyers: 0, data: 0, pricing: 2, finance: 0, merge: false, publish: false }));

  for (const [label, user, freeId, paidId, paidId2] of [
    ['unlicensed', uFree, 'g_free_0', 'g_free_paid', 'g_free_paid2'],
    ['expired-term', uExp, 'g_exp_0', 'g_exp_paid', 'g_exp_paid2'],
  ]) {
    const getP = (id) => w.DB.sql.prepare('SELECT * FROM projects WHERE id = ?').get(id);
    await writeSkill(w.env, getP(paidId), { version: 1, content: GOOD }, 'agent');
    const userRef = { current: user };
    const app = mountApp(w.env, userRef);

    // 2a. price_cents > 0 rejected (free -> paid AND paid -> different paid) via updateProjectMeta, HTTP PATCH, MCP update_project
    await assert.rejects(
      updateProjectMeta(w.env, getP(freeId), { price_cents: 499 }),
      (e) => e.status === 403 && e.code === 'license_required',
      `${label}: updateProjectMeta free->paid`,
    );
    await assert.rejects(
      updateProjectMeta(w.env, getP(paidId), { price_cents: 799 }),
      (e) => e.status === 403 && e.code === 'license_required',
      `${label}: updateProjectMeta paid->paid`,
    );
    let res = await jsonReq(app, 'PATCH', `/api/console/projects/${freeId}`, { price_cents: 499 });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).code, 'license_required');

    await assert.rejects(
      updateTool.run({ project: freeId, price_cents: 499 }, mcpCtx(w.env, user, { tool: 'update_project' })),
      (e) => e.status === 403 && e.code === 'license_required',
      `${label}: MCP update_project price_cents > 0`,
    );

    // 2b. trial_minutes > 0 rejected via updateProjectMeta & HTTP PATCH; trial_minutes: 0 succeeds
    await assert.rejects(
      updateProjectMeta(w.env, getP(paidId), { trial_minutes: 20 }),
      (e) => e.status === 403 && e.code === 'license_required',
      `${label}: trial_minutes > 0`,
    );
    res = await jsonReq(app, 'PATCH', `/api/console/projects/${paidId}`, { trial_minutes: 20 });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).code, 'license_required');

    res = await jsonReq(app, 'PATCH', `/api/console/projects/${paidId}`, { trial_minutes: 0 });
    assert.equal(res.status, 200, `${label}: trial_minutes -> 0 must succeed`);
    assert.equal(getP(paidId).trial_minutes, 0);

    // 2c. applySale start/edit rejected; ending running sale (null) succeeds
    await assert.rejects(
      applySale(w.env, getP(paidId), { price_cents: 300, days: 5 }, 'console'),
      (e) => e.status === 403 && e.code === 'license_required',
      `${label}: applySale start`,
    );
    res = await jsonReq(app, 'PATCH', `/api/console/projects/${paidId}`, { sale: { price_cents: 300, days: 5 } });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).code, 'license_required');

    // Simulate a sale started while licensed, now ended while unlicensed/expired
    w.DB.sql.prepare('UPDATE projects SET sale_price_cents = 300, sale_starts_at = ?, sale_ends_at = ? WHERE id = ?')
      .run(Date.now() - HOUR, Date.now() + 2 * DAY, paidId);
    res = await jsonReq(app, 'PATCH', `/api/console/projects/${paidId}`, { sale: null });
    assert.equal(res.status, 200, `${label}: ending running sale must succeed`);
    assert.equal(saleOf(getP(paidId)), null);

    // 2d. setSkillPrice(> 0) rejected; switching skill_price_cents -> 0 succeeds
    await assert.rejects(
      setSkillPrice(w.env, S, getP(paidId), 999, 'console'),
      (e) => e.status === 403 && e.code === 'license_required',
      `${label}: setSkillPrice > 0`,
    );
    res = await jsonReq(app, 'PATCH', `/api/console/projects/${paidId}`, { skill_price_cents: 999 });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).code, 'license_required');

    res = await jsonReq(app, 'PATCH', `/api/console/projects/${paidId}`, { skill_price_cents: 0 });
    assert.equal(res.status, 200, `${label}: skill_price_cents -> 0 must succeed`);
    assert.equal(getP(paidId).skill_price_cents, 0);

    // 2e. Bundles: HTTP POST/PUT and MCP create/update reject with 403 license_required
    res = await jsonReq(app, 'POST', '/api/console/bundles', { title: 'My Pack', percent_off: 20, games: [paidId, paidId2] });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).code, 'license_required');

    res = await jsonReq(app, 'PUT', '/api/console/bundles/bun_existing', { title: 'Edited Pack', percent_off: 25 });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).code, 'license_required');

    await assert.rejects(
      bundlesTool.run({ action: 'create', title: 'MCP Pack', percent_off: 20, games: [paidId, paidId2] }, mcpCtx(w.env, user, { tool: 'bundles' })),
      (e) => e.status === 403 && e.code === 'license_required',
      `${label}: MCP bundles create`,
    );
    // Insert a pre-existing bundle to test MCP bundles update (and verify remove still works!)
    const bunId = `bun_${user.id}`;
    w.DB.sql.prepare("INSERT INTO bundles (id, owner_id, slug, title, description, percent_off, created_at, updated_at) VALUES (?, ?, ?, 'Old Pack', '', 15, 1, 1)")
      .run(bunId, user.id, bunId);
    w.DB.sql.prepare('INSERT INTO bundle_games (bundle_id, project_id, position) VALUES (?, ?, 0), (?, ?, 1)')
      .run(bunId, paidId, bunId, paidId2);
    await assert.rejects(
      bundlesTool.run({ action: 'update', bundle: bunId, title: 'Renamed' }, mcpCtx(w.env, user, { tool: 'bundles' })),
      (e) => e.status === 403 && e.code === 'license_required',
      `${label}: MCP bundles update`,
    );
    const removed = await bundlesTool.run({ action: 'remove', bundle: bunId }, mcpCtx(w.env, user, { tool: 'bundles' }));
    assert.equal(removed.ok, true, `${label}: removing existing bundle stays allowed`);

    // 2f. Coupons & Keys: HTTP POST and MCP discount/keys reject with 403 license_required
    for (const payload of [{ kind: 'discount', percent_off: 20, code: 'SAVE20' }, { kind: 'keys', count: 2, note: 'press' }]) {
      res = await jsonReq(app, 'POST', `/api/console/projects/${paidId}/coupons`, payload);
      assert.equal(res.status, 403, `${label}: HTTP coupons ${payload.kind}`);
      assert.equal((await res.json()).code, 'license_required');
    }
    await assert.rejects(
      couponsTool.run({ project: paidId, action: 'discount', percent_off: 20, code: 'SAVE20' }, mcpCtx(w.env, user, { tool: 'coupons' })),
      (e) => e.status === 403 && e.code === 'license_required',
      `${label}: MCP coupons discount`,
    );
    await assert.rejects(
      couponsTool.run({ project: paidId, action: 'keys', count: 2 }, mcpCtx(w.env, user, { tool: 'coupons' })),
      (e) => e.status === 403 && e.code === 'license_required',
      `${label}: MCP coupons keys`,
    );

    // 2g. Paid game restore (/online) & MCP publish reject unlicensed/expired owners
    w.DB.sql.prepare("UPDATE projects SET status = 'offline', live_version = 1 WHERE id = ?").run(paidId);
    res = await jsonReq(app, 'POST', `/api/console/projects/${paidId}/online`);
    assert.equal(res.status, 403, `${label}: HTTP /online on paid game`);
    assert.equal((await res.json()).code, 'license_required');

    const dryPaid = await publishTool.run({ project: paidId, version: 1, dry_run: true }, mcpCtx(w.env, user, { tool: 'publish' }));
    assert.equal(dryPaid.would_go_live, false);
    const licRule = dryPaid.requirements.rules.find((r) => r.id === 'license');
    assert.equal(licRule?.status, 'fail');
    assert.match(licRule?.reason || '', /valid creator license/);
    await assert.rejects(
      publishTool.run({ project: paidId, version: 1 }, mcpCtx(w.env, user, { tool: 'publish' })),
      (e) => e.status === 403 && /valid creator license/.test(e.message),
      `${label}: MCP publish on paid game`,
    );

    // 2h. Switching paid game back to free (price_cents: 0) succeeds without a license — and then /online succeeds!
    res = await jsonReq(app, 'PATCH', `/api/console/projects/${paidId}`, { price_cents: 0 });
    assert.equal(res.status, 200, `${label}: switching paid game back to free must succeed`);
    assert.equal(getP(paidId).price_cents, 0);
    res = await jsonReq(app, 'POST', `/api/console/projects/${paidId}/online`);
    assert.equal(res.status, 200, `${label}: once switched to free, /online succeeds without a license`);
  }

  // Collaborator with their own license CANNOT create coupons on a project whose owner's license is expired
  const collabApp = mountApp(w.env, { current: uCollab });
  w.DB.sql.prepare("UPDATE projects SET status = 'live', price_cents = 500 WHERE id = 'g_exp_paid'").run();
  const collabRes = await jsonReq(collabApp, 'POST', '/api/console/projects/g_exp_paid/coupons', { kind: 'discount', percent_off: 20, code: 'COL20' });
  assert.equal(collabRes.status, 403);
  assert.equal((await collabRes.json()).code, 'license_required');

  // Licensed owner CAN create bundles, update bundles, create coupons/keys, and restore paid games
  const licApp = mountApp(w.env, { current: uLic });
  let licRes = await jsonReq(licApp, 'POST', '/api/console/bundles', { title: 'Creator Pack', percent_off: 20, games: ['g_lic_1', 'g_lic_2'] });
  assert.equal(licRes.status, 200);
  const licBun = await licRes.json();
  licRes = await jsonReq(licApp, 'PUT', `/api/console/bundles/${licBun.id}`, { title: 'Creator Pack v2', percent_off: 25 });
  assert.equal(licRes.status, 200);
  licRes = await jsonReq(licApp, 'POST', '/api/console/projects/g_lic_1/coupons', { kind: 'discount', percent_off: 20, code: 'LIC20' });
  assert.equal(licRes.status, 200);
  w.DB.sql.prepare("UPDATE projects SET status = 'offline', live_version = 1 WHERE id = 'g_lic_1'").run();
  licRes = await jsonReq(licApp, 'POST', '/api/console/projects/g_lic_1/online');
  assert.equal(licRes.status, 200);
});

// ============================================================================
// 3. Game Jam free-only lock across the entire lifecycle + keepFreePlayers + festivals
// ============================================================================
test('Game Jam free-only lock: locked during entries and voting even for licensed creators; unlocks after voting_ends_at (preserving free players), on cancel, or on withdrawal; festivals allow pricing', async () => {
  const w = await makeWorld();
  const nowMs = Date.now();
  const uHost = seedUser(w.DB, 'u_host', { creator: 1, creator_plan: 'lifetime' });
  const uLic = seedUser(w.DB, 'u_lic', { creator: 1, creator_plan: 'lifetime' });
  const uFree = seedUser(w.DB, 'u_free', { creator: 0 });
  seedUser(w.DB, 'u_player1', { creator: 0 });
  seedUser(w.DB, 'u_player2', { creator: 0 });

  // Active jam: entries currently open (started 1h ago, ends in 2 days, voting ends in 4 days)
  const jamStart = nowMs - HOUR;
  const jam = await bySlug(w.DB, (await hostJam(w.DB, uHost.id, {
    title: 'Frost Jam',
    theme: 'Ice',
    starts_at: jamStart,
    ends_at: jamStart + 2 * DAY,
    voting_ends_at: jamStart + 4 * DAY,
    criteria: ['Fun', 'Art'],
    non_monetary_pledge: true,
  }, jamStart - HOUR)).slug);

  const gLic = seedGame(w, 'g_jam_lic', uLic.id, { status: 'live', price_cents: 0, created_at: nowMs - 10_000 });
  const gFree = seedGame(w, 'g_jam_free', uFree.id, { status: 'live', price_cents: 0, created_at: nowMs - 10_000 });
  await submit(w.DB, jam, uLic.id, gLic, nowMs);
  await submit(w.DB, jam, uFree.id, gFree, nowMs);

  // Record two existing free players (one played, one added to library) to verify keepFreePlayers later
  w.DB.sql.prepare("INSERT INTO player_games (user_id, project_id, sessions, seconds, first_at, last_at) VALUES ('u_player1', 'g_jam_lic', 2, 120, 1, 1)").run();
  w.DB.sql.prepare("INSERT INTO library_games (user_id, project_id, added_at) VALUES ('u_player2', 'g_jam_lic', 1)").run();

  const getP = (id) => w.DB.sql.prepare('SELECT * FROM projects WHERE id = ?').get(id);
  const licApp = mountApp(w.env, { current: uLic });

  // Console project detail exposes active_jam & owner_licensed (and memberView preserves both)
  const detail = await getConsoleProjectDetailData(w.env, uLic, getP('g_jam_lic'), OWNER_ACCESS, w.env.CREATOR_ORIGIN);
  assert.equal(detail.owner_licensed, true);
  assert.equal(detail.active_jam?.slug, jam.slug);
  const mv = memberView(detail, { kind: 'member', perms: { dev: 0, store: 0, buyers: 0, data: 0, pricing: 2, finance: 0, merge: false, publish: false } }, 'u_lic');
  assert.equal(mv.owner_licensed, true);
  assert.equal(mv.active_jam?.slug, jam.slug);

  // Phase 1 (entries open): licensed creator CANNOT turn jam entry paid (409 jam_free_only)
  await assert.rejects(
    updateProjectMeta(w.env, getP('g_jam_lic'), { price_cents: 499 }),
    (e) => e.status === 409 && e.code === 'jam_free_only',
    'entries phase blocks pricing even for licensed creator',
  );
  let res = await jsonReq(licApp, 'PATCH', '/api/console/projects/g_jam_lic', { price_cents: 499 });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).code, 'jam_free_only');

  // Phase 2 (voting open: ends_at in past, voting_ends_at still in future): STILL locked (409 jam_free_only)
  w.DB.sql.prepare('UPDATE jams SET ends_at = ?, voting_ends_at = ? WHERE id = ?')
    .run(nowMs - HOUR, nowMs + DAY, jam.id);
  await assert.rejects(
    updateProjectMeta(w.env, getP('g_jam_lic'), { price_cents: 499 }),
    (e) => e.status === 409 && e.code === 'jam_free_only',
    'voting phase still blocks pricing',
  );

  // Phase 3 (results: voting_ends_at in past): lock lifts!
  w.DB.sql.prepare('UPDATE jams SET voting_ends_at = ? WHERE id = ?').run(nowMs - 1000, jam.id);
  // Unlicensed creator still gets 403 license_required after voting ends
  await assert.rejects(
    updateProjectMeta(w.env, getP('g_jam_free'), { price_cents: 499 }),
    (e) => e.status === 403 && e.code === 'license_required',
    'unlicensed creator still requires a creator license after jam voting ends',
  );
  // Licensed creator CAN now price the game, and existing players keep it free via keepFreePlayers
  await updateProjectMeta(w.env, getP('g_jam_lic'), { price_cents: 499 });
  assert.equal(getP('g_jam_lic').price_cents, 499);
  const kept = w.DB.sql.prepare("SELECT user_id, price_cents, provider, status FROM purchases WHERE project_id = 'g_jam_lic' ORDER BY user_id").all();
  assert.deepEqual(
    kept.map((r) => [r.user_id, r.price_cents, r.provider, r.status]),
    [['u_player1', 0, 'kept', 'paid'], ['u_player2', 0, 'kept', 'paid']],
    'keepFreePlayers preserves existing players at £0 when a jam game turns paid',
  );

  // Path B: cancelled jam lifts the lock immediately
  const jamCancel = await bySlug(w.DB, (await hostJam(w.DB, uHost.id, {
    title: 'Cancel Jam',
    theme: 'Echo',
    starts_at: jamStart,
    ends_at: jamStart + 2 * DAY,
    voting_ends_at: jamStart + 4 * DAY,
    criteria: ['Fun'],
    non_monetary_pledge: true,
  }, jamStart - HOUR)).slug);
  const gCancel = seedGame(w, 'g_jam_cancel', uLic.id, { status: 'live', price_cents: 0, created_at: nowMs - 10_000 });
  await submit(w.DB, jamCancel, uLic.id, gCancel, nowMs);
  await assert.rejects(updateProjectMeta(w.env, getP('g_jam_cancel'), { price_cents: 299 }), (e) => e.status === 409 && e.code === 'jam_free_only');
  await cancelJam(w.DB, jamCancel, { id: uHost.id, role: 'user' }, nowMs);
  await updateProjectMeta(w.env, getP('g_jam_cancel'), { price_cents: 299 });
  assert.equal(getP('g_jam_cancel').price_cents, 299, 'cancelling jam lifts the free-only lock');

  // Path C: withdrawing during entries lifts the lock immediately
  const jamWithdraw = await bySlug(w.DB, (await hostJam(w.DB, uHost.id, {
    title: 'Withdraw Jam',
    theme: 'Spark',
    starts_at: jamStart,
    ends_at: jamStart + 2 * DAY,
    voting_ends_at: jamStart + 4 * DAY,
    criteria: ['Fun'],
    non_monetary_pledge: true,
  }, jamStart - HOUR)).slug);
  const gWd = seedGame(w, 'g_jam_wd', uLic.id, { status: 'live', price_cents: 0, created_at: nowMs - 10_000 });
  await submit(w.DB, jamWithdraw, uLic.id, gWd, nowMs);
  await assert.rejects(updateProjectMeta(w.env, getP('g_jam_wd'), { price_cents: 299 }), (e) => e.status === 409 && e.code === 'jam_free_only');
  await withdraw(w.DB, jamWithdraw, uLic.id, 'g_jam_wd', nowMs);
  await updateProjectMeta(w.env, getP('g_jam_wd'), { price_cents: 299 });
  assert.equal(getP('g_jam_wd').price_cents, 299, 'withdrawing during entries lifts the free-only lock');

  // Path D: festival (kind = 'festival') NEVER locks pricing — licensed creator can price freely
  const fest = await bySlug(w.DB, (await hostJam(w.DB, uHost.id, {
    kind: 'festival',
    title: 'Winter Showcase',
    starts_at: jamStart,
    ends_at: jamStart + 5 * DAY,
    non_monetary_pledge: true,
  }, jamStart - HOUR)).slug);
  const gFest = seedGame(w, 'g_fest_free', uLic.id, { status: 'live', price_cents: 0, created_at: nowMs - 10_000 });
  await submit(w.DB, fest, uLic.id, gFest, nowMs);
  await updateProjectMeta(w.env, getP('g_fest_free'), { price_cents: 799 });
  assert.equal(getP('g_fest_free').price_cents, 799, 'games in a festival can be priced');
});

// ============================================================================
// 4. Earnings & Payouts access (including lapsed term with history & delegation)
// ============================================================================
test('earnings & payouts: unlicensed & lapsed-without-history blocked (403 license_required); active & lapsed-with-ledger/payouts allowed; delegation checks owner access', async () => {
  const w = await makeWorld();
  const nowMs = Date.now();
  const uNone = seedUser(w.DB, 'u_none', { creator: 0 });
  const uActive = seedUser(w.DB, 'u_active', { creator: 1, creator_plan: 'term', creator_until: nowMs + 30 * DAY });
  const uExpZero = seedUser(w.DB, 'u_exp_zero', { creator: 1, creator_plan: 'term', creator_until: nowMs - DAY });
  const uExpLedger = seedUser(w.DB, 'u_exp_ledger', { creator: 1, creator_plan: 'term', creator_until: nowMs - DAY });
  const uExpPayout = seedUser(w.DB, 'u_exp_payout', { creator: 1, creator_plan: 'term', creator_until: nowMs - DAY });
  const uFin = seedUser(w.DB, 'u_fin', { creator: 0 });

  // Give uExpLedger a creator_ledger row and uExpPayout a payouts row
  w.DB.sql.prepare(
    "INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, available_at, created_at) VALUES ('u_exp_ledger', 'sale', 850, 'pur_1', 1000, 1000)",
  ).run();
  w.DB.sql.prepare(
    "INSERT INTO payouts (id, user_id, amount_pence, withholding_pence, net_pence, status, recipient_id, target_currency, requested_at, updated_at) VALUES ('po_1', 'u_exp_payout', 5000, 0, 5000, 'delivered', 'rcpt_1', 'GBP', 1000, 1000)",
  ).run();

  // Direct helper checks + getUserAccountMembershipFlags
  assert.equal(await hasEarningsAccess(w.env, uNone), false);
  assert.equal(await hasEarningsAccessById(w.env, 'u_none'), false);
  assert.equal((await getUserAccountMembershipFlags(w.env, uNone, normEmail)).earnings_access, false);
  await assert.rejects(requireEarningsAccess(w.env, uNone), (e) => e.status === 403 && e.code === 'license_required');
  await assert.rejects(requireEarningsAccessById(w.env, 'u_none'), (e) => e.status === 403 && e.code === 'license_required');

  assert.equal(await hasEarningsAccess(w.env, uActive), true);
  assert.equal((await getUserAccountMembershipFlags(w.env, uActive, normEmail)).earnings_access, true);

  assert.equal(await hasEarningsAccess(w.env, uExpZero), false);
  assert.equal((await getUserAccountMembershipFlags(w.env, uExpZero, normEmail)).earnings_access, false);

  assert.equal(await hasEarningsAccess(w.env, uExpLedger), true);
  assert.equal(await hasEarningsAccessById(w.env, 'u_exp_ledger'), true);
  assert.equal((await getUserAccountMembershipFlags(w.env, uExpLedger, normEmail)).earnings_access, true);

  assert.equal(await hasEarningsAccess(w.env, uExpPayout), true);
  assert.equal(await hasEarningsAccessById(w.env, 'u_exp_payout'), true);
  assert.equal((await getUserAccountMembershipFlags(w.env, uExpPayout, normEmail)).earnings_access, true);

  // HTTP check: EVERY earnings, payout, identity, and payout-change endpoint rejects unlicensed & expired-without-history with 403 license_required
  const gatedEndpoints = [
    ['GET', '/api/console/earnings'],
    ['GET', '/api/console/earnings/ledger'],
    ['GET', '/api/console/earnings/withdrawals'],
    ['GET', '/api/console/earnings/withdrawals/po_x/record'],
    ['GET', '/api/console/earnings/orders'],
    ['GET', '/api/console/earnings/orders.csv'],
    ['GET', '/api/console/earnings/by-project'],
    ['GET', '/api/console/earnings/by-game'],
    ['GET', '/api/console/earnings/by-skill'],
    ['PUT', '/api/console/payout-profile', { legal_name: 'A' }],
    ['GET', '/api/console/identity'],
    ['POST', '/api/console/identity'],
    ['GET', '/api/console/payout-requirements'],
    ['POST', '/api/console/payout-requirements', {}],
    ['PUT', '/api/console/payout-recipient', {}],
    ['GET', '/api/console/payout-changes'],
    ['POST', '/api/console/payout-changes/pc_1/confirm', {}],
    ['POST', '/api/console/payout-changes/pc_1/reject'],
    ['POST', '/api/console/payouts', { amount_pence: 5000 }],
    ['POST', '/api/console/payouts/po_1/authorize', {}],
    ['POST', '/api/console/payouts/po_1/cancel'],
    ['POST', '/api/console/payouts/po_1/received'],
  ];

  for (const [label, user] of [['unlicensed', uNone], ['expired-zero-history', uExpZero]]) {
    const app = mountApp(w.env, { current: user, mfaUsed: true });
    for (const [method, path, body] of gatedEndpoints) {
      const res = await jsonReq(app, method, path, body);
      assert.equal(res.status, 403, `${label}: ${method} ${path} must return 403`);
      assert.equal((await res.json()).code, 'license_required', `${label}: ${method} ${path} must return license_required`);
    }
  }

  // Active licensed user, expired-term with creator_ledger, and expired-term with payouts ALL pass earnings access
  for (const [label, user] of [['active-term', uActive], ['expired-with-ledger', uExpLedger], ['expired-with-payout', uExpPayout]]) {
    const app = mountApp(w.env, { current: user, mfaUsed: true });
    for (const path of [
      '/api/console/earnings',
      '/api/console/earnings/ledger',
      '/api/console/earnings/withdrawals',
      '/api/console/earnings/orders',
      '/api/console/earnings/orders.csv',
      '/api/console/earnings/by-project',
      '/api/console/earnings/by-game',
      '/api/console/earnings/by-skill',
      '/api/console/identity',
      '/api/console/payout-changes',
    ]) {
      const res = await jsonReq(app, 'GET', path);
      assert.equal(res.status, 200, `${label}: GET ${path} must return 200`);
    }
    // POST /api/console/payouts is NOT rejected with license_required (passes earnings gate to downstream confirmation/payout validation)
    const payRes = await jsonReq(app, 'POST', '/api/console/payouts', { amount_pence: 5000 });
    const payJson = await payRes.json();
    assert.notEqual(payJson.code, 'license_required', `${label}: POST /api/console/payouts must pass earnings access gate`);
  }

  // Expired term user WITH earnings history is STILL blocked on paid pricing, paid publish, paid skills, sales, bundles, coupons
  seedGame(w, 'g_lapsed', 'u_exp_ledger', { status: 'live', price_cents: 0, open_implementation: 1 });
  await writeSkill(w.env, w.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g_lapsed'").get(), { version: 1, content: GOOD }, 'agent');
  await assert.rejects(
    updateProjectMeta(w.env, w.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g_lapsed'").get(), { price_cents: 499 }),
    (e) => e.status === 403 && e.code === 'license_required',
    'lapsed creator with ledger still cannot set paid game price',
  );
  await assert.rejects(
    setSkillPrice(w.env, S, w.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g_lapsed'").get(), 999, 'console'),
    (e) => e.status === 403 && e.code === 'license_required',
    'lapsed creator with ledger still cannot sell paid build skills',
  );
  seedGame(w, 'g_lapsed_paid', 'u_exp_ledger', { status: 'live', price_cents: 500 });
  await assert.rejects(
    applySale(w.env, w.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g_lapsed_paid'").get(), { price_cents: 300, days: 5 }, 'console'),
    (e) => e.status === 403 && e.code === 'license_required',
    'lapsed creator with ledger still cannot start sales',
  );
  const gLapsedGate = await releaseGate(
    w.env,
    w.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g_lapsed_paid'").get(),
    w.DB.sql.prepare("SELECT * FROM versions WHERE project_id = 'g_lapsed_paid' AND n = 1").get(),
    { mode: 'publish', deps: { settings: S, originality: async () => null } },
  );
  assert.equal(gLapsedGate.failures.find((f) => f.id === 'license')?.code, 'license_required', 'lapsed creator with ledger still cannot publish paid game');

  // Project-scoped payout delegation (/console/projects/:id/payout/* & /console/earnings/orders?project=...)
  // enforces p.owner_id earnings access
  const finPerms = JSON.stringify({ dev: 0, store: 0, buyers: 0, data: 0, pricing: 0, finance: 2, merge: false, publish: false });
  seedGame(w, 'g_del_none', 'u_none', { status: 'live', price_cents: 0 });
  seedGame(w, 'g_del_exp0', 'u_exp_zero', { status: 'live', price_cents: 0 });
  seedGame(w, 'g_del_expL', 'u_exp_ledger', { status: 'live', price_cents: 500 });
  seedGame(w, 'g_del_act', 'u_active', { status: 'live', price_cents: 500 });
  for (const [pid, owner] of [['g_del_none', 'u_none'], ['g_del_exp0', 'u_exp_zero'], ['g_del_expL', 'u_exp_ledger'], ['g_del_act', 'u_active']]) {
    w.DB.sql.prepare("INSERT INTO project_members (project_id, user_id, role, perms, added_by, created_at, updated_at) VALUES (?, 'u_fin', 'member', ?, ?, 0, 0)")
      .run(pid, finPerms, owner);
  }

  const finApp = mountApp(w.env, { current: uFin, mfaUsed: true });
  for (const pid of ['g_del_none', 'g_del_exp0']) {
    for (const [method, path, body] of [
      ['GET', `/api/console/projects/${pid}/payout/requirements`],
      ['POST', `/api/console/projects/${pid}/payout/requirements`, {}],
      ['PUT', `/api/console/projects/${pid}/payout/profile`, { legal_name: 'X' }],
      ['PUT', `/api/console/projects/${pid}/payout/account`, {}],
      ['GET', `/api/console/earnings/orders?project=${pid}`],
      ['GET', `/api/console/earnings/orders.csv?project=${pid}`],
    ]) {
      const res = await jsonReq(finApp, method, path, body);
      assert.equal(res.status, 403, `delegation ${method} ${path} must reject when owner lacks earnings access`);
      assert.equal((await res.json()).code, 'license_required');
    }
  }
  for (const pid of ['g_del_expL', 'g_del_act']) {
    assert.equal((await jsonReq(finApp, 'GET', `/api/console/earnings/orders?project=${pid}`)).status, 200);
    assert.equal((await jsonReq(finApp, 'GET', `/api/console/earnings/orders.csv?project=${pid}`)).status, 200);
    const profRes = await jsonReq(finApp, 'PUT', `/api/console/projects/${pid}/payout/profile`, { legal_name: 'X' });
    assert.notEqual((await profRes.json()).code, 'license_required', `delegated profile on ${pid} passes owner earnings access gate`);
  }

  // When creator_fee_required is off, unlicensed user gets earnings access
  await putSettings(w.env, { creator_fee_required: false });
  assert.equal(await hasEarningsAccess(w.env, uNone), true);
  assert.equal((await jsonReq(mountApp(w.env, { current: uNone }), 'GET', '/api/console/earnings')).status, 200);
  await getSettings(w.env, true);
});

// ============================================================================
// 5. Creator AI Assistant, team invitations, and hosting jams stay license-only
// ============================================================================
test('Creator AI Assistant, team invitations, and hosting jams stay license-only (even for lapsed creators with earnings history)', async () => {
  const w = await makeWorld();
  const nowMs = Date.now();
  const uFree = seedUser(w.DB, 'u_free', { creator: 0 });
  const uExpHist = seedUser(w.DB, 'u_exp_hist', { creator: 1, creator_plan: 'term', creator_until: nowMs - DAY });
  const uLic = seedUser(w.DB, 'u_lic', { creator: 1, creator_plan: 'term', creator_until: nowMs + 30 * DAY });
  const uAdmin = seedUser(w.DB, 'u_admin', { role: 'admin', creator: 0 });
  seedUser(w.DB, 'u_invitee', { email: 'invitee@example.test', creator: 0 });
  w.DB.sql.prepare("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, available_at, created_at) VALUES ('u_exp_hist', 'sale', 500, 'p_h', 1, 1)").run();

  // 5a. Creator AI Assistant (mayUseAssistant + HTTP /api/assistant/sessions)
  assert.equal(mayUseAssistant(uFree, true, nowMs), false);
  assert.equal(mayUseAssistant(uExpHist, true, nowMs), false);
  assert.equal(mayUseAssistant(uLic, true, nowMs), true);

  for (const [label, user] of [['unlicensed', uFree], ['expired-with-history', uExpHist]]) {
    const app = mountApp(w.env, { current: user }, 'creator');
    const res = await jsonReq(app, 'GET', '/api/assistant/sessions');
    assert.equal(res.status, 403, `${label}: creator assistant must reject with 403`);
    assert.equal((await res.json()).code, 'license_required');
  }
  assert.equal((await jsonReq(mountApp(w.env, { current: uLic }, 'creator'), 'GET', '/api/assistant/sessions')).status, 200);
  // Player assistant on the Play site still works without a creator license
  assert.equal((await jsonReq(mountApp(w.env, { current: uFree }, 'play'), 'GET', '/api/assistant/sessions')).status, 200);

  // 5b. Team invitations (collab.invite)
  const pFree = seedGame(w, 'g_inv_free', 'u_free', { status: 'draft', price_cents: 0 });
  const pExp = seedGame(w, 'g_inv_exp', 'u_exp_hist', { status: 'draft', price_cents: 0 });
  const pLic = seedGame(w, 'g_inv_lic', 'u_lic', { status: 'draft', price_cents: 0 });

  await assert.rejects(
    invite(w.env, uFree, OWNER_ACCESS, pFree, 'invitee@example.test', { perms: { dev: 1 } }, w.env.CREATOR_ORIGIN),
    (e) => e.status === 403 && /creator license/.test(e.message),
    'unlicensed owner cannot invite team members',
  );
  await assert.rejects(
    invite(w.env, uExpHist, OWNER_ACCESS, pExp, 'invitee@example.test', { perms: { dev: 1 } }, w.env.CREATOR_ORIGIN),
    (e) => e.status === 403 && /creator license/.test(e.message),
    'expired-term owner with earnings history still cannot invite team members',
  );
  const inv = await invite(w.env, uLic, OWNER_ACCESS, pLic, 'invitee@example.test', { perms: { dev: 1 } }, w.env.CREATOR_ORIGIN);
  assert.equal(inv.invite.email, 'invitee@example.test');

  // 5c. Hosting jams & festivals (hostJam)
  const jamSetup = {
    title: 'Autumn Jam',
    theme: 'Leaves',
    starts_at: nowMs + DAY,
    ends_at: nowMs + 3 * DAY,
    voting_ends_at: nowMs + 5 * DAY,
    criteria: ['Fun'],
    non_monetary_pledge: true,
  };
  await assert.rejects(
    hostJam(w.DB, uFree.id, jamSetup, nowMs),
    (e) => e.status === 403 && e.code === 'not_creator',
    'unlicensed user cannot host a jam',
  );
  await assert.rejects(
    hostJam(w.DB, uExpHist.id, jamSetup, nowMs),
    (e) => e.status === 403 && e.code === 'not_creator',
    'expired-term user with earnings history still cannot host a jam',
  );
  assert.ok((await hostJam(w.DB, uLic.id, jamSetup, nowMs)).id, 'active licensed creator can host a jam');
  assert.ok((await hostJam(w.DB, uAdmin.id, { ...jamSetup, title: 'Admin Jam' }, nowMs)).id, 'admin can host a jam');

  // 5d. Cash jam prize winner without a creator license gets earnings access (no license purchase required to claim/withdraw)
  const uWinner = seedUser(w.DB, 'u_cash_winner', { creator: 0 });
  assert.equal(await hasEarningsAccess(w.env, uWinner), false);
  w.DB.sql.prepare("INSERT INTO jams (id, slug, host_id, kind, title, theme, criteria, starts_at, ends_at, voting_ends_at, featured, status, created_at) VALUES ('j_cash', 'cash-jam', 'u_admin', 'jam', 'Cash Jam', 'Gold', '[\"Fun\"]', 1, 2, 3, 1, 'active', 0)").run();
  w.DB.sql.prepare("INSERT INTO jam_prizes (id, jam_id, slot_key, track, recipient_role, rank_from, rank_to, kind, label_i18n, amount_pence, created_at) VALUES ('pr_cash', 'j_cash', 'first', 'overall', 'creator', 1, 1, 'cash_gbp', '{\"en\":\"1st\"}', 25000, 0)").run();
  w.DB.sql.prepare("INSERT INTO jam_awards (id, jam_id, prize_id, project_id, user_id, recipient_role, rank, kind, amount_pence, status, created_at, updated_at) VALUES ('aw_cash', 'j_cash', 'pr_cash', 'g_inv_free', 'u_cash_winner', 'creator', 1, 'cash_gbp', 25000, 'awaiting_claim', 0, 0)").run();
  assert.equal(await hasEarningsAccess(w.env, uWinner), true, 'cash_gbp jam_awards grants earnings access without a creator license');
  assert.equal(await hasEarningsAccessById(w.env, 'u_cash_winner'), true);
});
